/**
 * Live capture for the protocol corpus.
 *
 * `capture` runs a handful of cheap, real `agy` turns, redacts machine-local
 * details, and writes them to `tests/fixtures/agy-corpus/`. `surface` records
 * the CLI's documented flag inventory and, with `--check`, reports drift
 * against the checked-in copy.
 *
 * Live capture needs a signed-in `agy` and can spend quota. Corpus tests
 * either replay files or exercise this command with a fake CLI.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { buildAgyArgs } from "../extensions/lib/args.js";
import { validateAgyModelId } from "../extensions/lib/provider-models.js";
import { parseStreamLine } from "../extensions/lib/stream.js";
import { redactCorpusAccountFields } from "./corpus-redaction.js";

const execAsync = promisify(execFile);

const CORPUS_DIR = fileURLToPath(new URL("./fixtures/agy-corpus/", import.meta.url));
const INDEX_FILE = path.join(CORPUS_DIR, "index.json");
const SURFACE_FILE = path.join(CORPUS_DIR, "cli-surface.json");
const SCRIPT_TIMEOUT_MS = 200_000;
const PRINT_TIMEOUT_MS = 120_000;
const MAX_FIXTURE_BYTES = 256 * 1024;

/** A prompt must never be able to edit the checkout: every scenario runs in a scratch workspace. */
const WORKSPACE_FILES: Record<string, string> = {
  "notes.md": "# Scratch notes\n\nThe corpus runs here, never in a checkout.\n",
};

interface Scenario {
  id: string;
  note: string;
  prompt: string;
  stream?: boolean;
  mode?: "plan" | "accept-edits" | "sandbox";
  skipPermissions?: boolean;
  /** `fast` picks the cheapest available Gemini id; `thinking` prefers a reasoning id. */
  model?: "fast" | "thinking";
  /** An exact id used verbatim, for failure-shaped captures. */
  modelId?: string;
  expectedExitCode?: number;
  /** Session-only `--settings` JSON, as the provider sends its deny rules. */
  settings?: string;
}

const SCENARIOS: readonly Scenario[] = [
  {
    id: "json-envelope",
    note: "Non-stream `--output-format json`: one envelope, no step updates.",
    prompt: "Reply with exactly CORPUS-JSON-OK and nothing else.",
    stream: false,
    mode: "plan",
  },
  {
    id: "stream-turn",
    note: "Streamed single-step turn: init, step updates, terminal result.",
    prompt: "Reply with exactly CORPUS-STREAM-OK and nothing else.",
    stream: true,
  },
  {
    id: "stream-tool-loop",
    note: "A native tool call and its result between the narration steps.",
    prompt:
      "Run the shell command `printf CORPUS-TOOL-OK` and reply with its stdout only. Do not edit any file.",
    stream: true,
  },
  {
    id: "stream-reasoning",
    note: "A reasoning-tier model: thinking tokens in usage, reasoning narrated as steps.",
    prompt: "Think briefly about 17*23, then reply with exactly CORPUS-THINK-OK and nothing else.",
    stream: true,
    modelId: "gemini-4-neon-high",
  },
  {
    id: "stream-plan",
    note: "Plan mode: no writes, plan-shaped reply.",
    prompt: "Produce a two-line plan for renaming notes.md to archive.md. Do not run commands or edit files.",
    stream: true,
    mode: "plan",
  },
  {
    id: "stream-denied-write",
    note: "`skipPermissions: false` denies writes for the session: print mode cannot prompt, so the deny rule is the barrier.",
    prompt: "Create a file named denied.txt containing the word x.",
    stream: true,
    mode: "accept-edits",
    skipPermissions: false,
  },
  {
    id: "stream-denied-command",
    note: "`skipPermissions: false` denies agy's native shell for the session, and the reply reports it.",
    prompt: "Run the shell command `printf CORPUS-DENIED-OK` and reply with its stdout only.",
    stream: true,
    mode: "accept-edits",
    skipPermissions: false,
  },
  {
    id: "stream-deny-rule",
    note: "The provider's own deny rule blocks a native shell call even under the approval bypass.",
    prompt: "Run the shell command `printf CORPUS-DENY-RULE-OK` and reply with its stdout only.",
    stream: true,
    settings: JSON.stringify({ permissions: { deny: ["command(*)", "write_file(*)"] } }),
  },
  {
    id: "stream-subagent",
    note: "A subagent call: `subagent_info` records and the observer's progress label.",
    prompt:
      "Use a subagent to list the files in the current directory, then reply with just the file names.",
    stream: true,
  },
  {
    id: "usage-command",
    note: "A print-mode slash command: no conversation and zero usage.",
    prompt: "/usage",
    stream: true,
  },
  {
    id: "invalid-model",
    note: "An unknown model id: agy's own failure envelope.",
    prompt: "Reply with OK.",
    stream: true,
    modelId: "corpus-not-a-real-model-low",
    expectedExitCode: 1,
  },
];

interface IndexScenario {
  id: string;
  note: string;
  file: string;
  stderrFile?: string;
  argv: string[];
  exitCode: number;
  stdoutBytes: number;
  capturedAt: string;
  /** Hand-reviewed assertions. The replay test refuses an unreviewed scenario. */
  expect: Record<string, unknown>;
}

interface CorpusIndex {
  agyVersion: string;
  capturedAt: string;
  capturedOn: string;
  notes: string;
  scenarios: IndexScenario[];
}

interface AgyRun {
  code: number;
  stdout: string;
  stderr: string;
}

function redact(text: string, roots: { home: string; scratch: string; cwd: string }): string {
  const replacements: Array<[string, string]> = [
    [roots.scratch, "/workspace"],
    [roots.home, "/home/user"],
    [roots.cwd, "/workspace/pi-agy"],
  ].sort((a, b) => b[0].length - a[0].length) as Array<[string, string]>;

  let next = text;
  for (const [from, to] of replacements) {
    if (from && from !== "/") next = next.split(from).join(to);
  }

  // Conversation ids are opaque handles into one account's history; keep the
  // shape (a string) and drop the handle.
  let conversation = 0;
  const seen = new Map<string, string>();
  next = next.replace(
    /("(?:conversation_id)"\s*:\s*")([^"]*)(")/g,
    (_match, head: string, id: string, tail: string) => {
      if (!id) return `${head}${id}${tail}`;
      let label = seen.get(id);
      if (!label) {
        conversation += 1;
        label = `conv-corpus-${conversation}`;
        seen.set(id, label);
      }
      return `${head}${label}${tail}`;
    },
  );

  for (const [label, value] of [
    ["home directory", roots.home],
    ["checkout", roots.cwd],
    ["scratch workspace", roots.scratch],
  ] as const) {
    if (value && value !== "/" && next.includes(value)) {
      throw new Error(`redaction left the ${label} (${value}) in the transcript`);
    }
  }
  return next;
}

async function agyVersion(): Promise<string> {
  try {
    const { stdout, stderr } = await execAsync("agy", ["--version"], { timeout: 60_000 });
    return (stdout || stderr).trim();
  } catch (error) {
    throw new Error(`cannot run agy: ${(error as Error).message}`);
  }
}

async function listModels(): Promise<string[]> {
  const { stdout } = await execAsync("agy", ["models"], { timeout: 120_000 });
  return stdout
    .split("\n")
    .map((line) => line.split("\t")[0]?.trim() ?? "")
    .filter((id) => /^[a-z0-9][a-z0-9-]*$/i.test(id));
}

/**
 * Pick from the live roster instead of pinning an id: a hardcoded name goes
 * stale silently, and the corpus is about protocol shape, not one model.
 */
function pickModel(available: string[], preference: "fast" | "thinking"): string {
  // Gemini only: the Claude/GPT quota family can be exhausted while the
  // corpus still needs to be capturable.
  const gemini = available.filter((id) => id.startsWith("gemini-"));
  const thinking = gemini.find((id) => id.includes("thinking"));

  if (preference === "thinking" && thinking) return thinking;
  const low = gemini.find((id) => /-low$/.test(id));
  if (low) return low;
  if (thinking) return thinking;
  const first = gemini[0] ?? available[0];
  if (!first) throw new Error("agy reported no models");
  return first;
}

async function runAgy(argv: string[], cwd: string): Promise<AgyRun> {
  try {
    const { stdout, stderr } = await execAsync("agy", argv, {
      cwd,
      timeout: SCRIPT_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: string | number; signal?: string; stdout?: string; stderr?: string };
    if (typeof failure.code !== "number") {
      throw new Error(`agy invocation failed (${failure.signal ?? failure.code ?? "unknown process error"})`);
    }
    return { code: failure.code, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
  }
}

function parseHelpFlags(help: string): string[] {
  const flags = new Set<string>();
  for (const match of help.matchAll(/(?:^|\s)(--[a-z0-9][a-z0-9-]*)/gi)) {
    if (match[1]) flags.add(match[1]);
  }
  return [...flags].sort();
}

function parseHelpSubcommands(help: string): string[] {
  const start = help.indexOf("Available subcommands:");
  if (start < 0) return [];
  const names = new Set<string>();
  for (const line of help.slice(start).split("\n").slice(1)) {
    const match = /^\s{2}([a-z][a-z0-9-]+)\s{2,}/.exec(line);
    if (match?.[1]) names.add(match[1]);
    else if (line.trim() === "" && names.size > 0) break;
  }
  return [...names].sort();
}

async function captureSurface(): Promise<{
  version: string;
  capturedAt: string;
  flags: string[];
  subcommands: string[];
  subcommandFlags: Record<string, string[]>;
}> {
  const version = await agyVersion();
  // Help text goes to stderr on every version observed so far; read both so a
  // future stream move does not silently produce an empty inventory.
  const root = await runAgy(["--help"], process.cwd());
  const help = `${root.stdout}\n${root.stderr}`;
  const flags = parseHelpFlags(help);
  const subcommands = parseHelpSubcommands(help);
  const subcommandFlags: Record<string, string[]> = {};
  for (const subcommand of subcommands) {
    const sub = await runAgy([subcommand, "--help"], process.cwd());
    subcommandFlags[subcommand] = parseHelpFlags(`${sub.stdout}\n${sub.stderr}`);
  }
  return {
    version,
    capturedAt: new Date().toISOString(),
    flags,
    subcommands,
    subcommandFlags,
  };
}

async function surfaceCommand(args: string[]): Promise<number> {
  const check = args.includes("--check");
  const observed = await captureSurface();

  if (!check) {
    await mkdir(CORPUS_DIR, { recursive: true });
    await writeFile(SURFACE_FILE, `${JSON.stringify(observed, null, 2)}\n`);
    console.log(
      `surface: agy ${observed.version}, ${observed.flags.length} flags, ${observed.subcommands.length} subcommands`,
    );
    return 0;
  }

  const recorded = JSON.parse(await readFile(SURFACE_FILE, "utf8")) as typeof observed;
  const missing = recorded.flags.filter((flag) => !observed.flags.includes(flag));
  const added = observed.flags.filter((flag) => !recorded.flags.includes(flag));
  const droppedCommands = recorded.subcommands.filter((name) => !observed.subcommands.includes(name));
  const addedCommands = observed.subcommands.filter((name) => !recorded.subcommands.includes(name));

  if (added.length) console.log(`added flags: ${added.join(", ")}`);
  if (addedCommands.length) console.log(`added subcommands: ${addedCommands.join(", ")}`);
  if (observed.version !== recorded.version) {
    console.log(`version moved: ${recorded.version} → ${observed.version}`);
  }

  if (missing.length || droppedCommands.length) {
    if (missing.length) console.error(`removed flags: ${missing.join(", ")}`);
    if (droppedCommands.length) console.error(`removed subcommands: ${droppedCommands.join(", ")}`);
    console.error("A removed flag can break argv construction; update the code before refreshing.");
    return 1;
  }

  if (!added.length && !addedCommands.length && observed.version === recorded.version) {
    console.log(`surface matches agy ${recorded.version}`);
  }
  return 0;
}

async function readIndex(): Promise<CorpusIndex | null> {
  try {
    return JSON.parse(await readFile(INDEX_FILE, "utf8")) as CorpusIndex;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function parseCaptureOptions(args: string[]): { only?: string; dryRun: boolean } {
  let only: string | undefined;
  let dryRun = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--only" && only === undefined) {
      only = args[++i];
      if (!only || only.startsWith("--")) throw new Error("--only requires a scenario ID");
      if (!SCENARIOS.some((scenario) => scenario.id === only)) throw new Error(`Unknown scenario: ${only}`);
    } else if (flag === "--dry-run" && !dryRun) {
      dryRun = true;
    } else {
      throw new Error(`Unknown or repeated capture option: ${flag}`);
    }
  }
  return { only, dryRun };
}

function checkCapture(run: AgyRun, expectedExit: number): void {
  if (run.code !== expectedExit) throw new Error(`expected exit ${expectedExit}, got ${run.code}`);
  if (!run.stdout.trim()) throw new Error("empty stdout");
  for (const [stream, value] of [["stdout", run.stdout], ["stderr", run.stderr]] as const) {
    if (Buffer.byteLength(value) > MAX_FIXTURE_BYTES) {
      throw new Error(`${stream} exceeds ${MAX_FIXTURE_BYTES} bytes`);
    }
  }
  if (!run.stdout.endsWith("\n")) throw new Error("stdout ends with an unterminated record");
  let last: ReturnType<typeof parseStreamLine> = null;
  for (const line of run.stdout.split("\n")) {
    if (!line.trim()) continue;
    last = parseStreamLine(line);
    if (!last) throw new Error("stdout contains a record that is not a JSON object");
  }
  const terminal = last?.event === "result" ? last.result : last?.event === undefined ? last : undefined;
  if (typeof terminal?.status !== "string" || typeof terminal.response !== "string") {
    throw new Error("stdout does not end with a complete result envelope");
  }
}

async function captureCommand(args: string[]): Promise<number> {
  const { only, dryRun } = parseCaptureOptions(args);
  const previous = await readIndex();
  const version = await agyVersion();
  if (only && previous?.agyVersion !== version) {
    throw new Error(`Cannot use --only with agy ${version} against a ${previous?.agyVersion ?? "missing"} baseline; recapture all scenarios`);
  }
  const models = await listModels();
  const capturedAt = new Date().toISOString();
  const scenarios: IndexScenario[] = [];
  const files = new Map<string, string>();

  for (const scenario of SCENARIOS) {
    const kept = previous?.scenarios.find((entry) => entry.id === scenario.id);
    if (only && scenario.id !== only) {
      if (kept) scenarios.push(kept);
      continue;
    }
    const scratch = await mkdtemp(path.join(os.tmpdir(), "agy-corpus-ws-"));
    try {
      for (const [name, content] of Object.entries(WORKSPACE_FILES)) {
        await writeFile(path.join(scratch, name), content);
      }
      const modelId = scenario.modelId ?? pickModel(models, scenario.model ?? "fast");
      const argv = buildAgyArgs({
        model_id: validateAgyModelId(modelId),
        prompt: scenario.prompt,
        mode: scenario.mode ?? "accept-edits",
        dir: scratch,
        timeout_ms: PRINT_TIMEOUT_MS,
        stream: scenario.stream ?? true,
        skipPermissions: scenario.skipPermissions ?? true,
      });
      if (scenario.settings) {
        // Insert before the prompt. A silent `splice(-1, …)` would place the
        // flag after it if argv construction ever stopped ending in `-p`.
        const promptIndex = argv.indexOf("-p");
        if (promptIndex < 0) throw new Error("captured argv has no -p prompt flag");
        argv.splice(promptIndex, 0, "--settings", scenario.settings);
      }
      const run = await runAgy(argv, scratch);
      const expectedExit = typeof kept?.expect.exitCode === "number"
        ? kept.expect.exitCode
        : scenario.expectedExitCode ?? 0;
      checkCapture(run, expectedExit);
      const roots = { home: os.homedir(), scratch, cwd: process.cwd() };
      const stdout = redactCorpusAccountFields(redact(run.stdout, roots).replace(/\r\n/g, "\n"), scenario.id === "usage-command");
      const stderr = redact(run.stderr, roots).replace(/\r\n/g, "\n");
      checkCapture({ ...run, stdout, stderr }, expectedExit);
      if (kept?.stderrFile && !stderr.trim()) {
        throw new Error("previously captured stderr is now absent; review this change before replacing the fixture");
      }
      const entry: IndexScenario = {
        id: scenario.id,
        note: scenario.note,
        file: `${scenario.id}.jsonl`,
        argv: argv.map((value) => redact(value, roots)),
        exitCode: run.code,
        stdoutBytes: Buffer.byteLength(stdout),
        capturedAt,
        expect: kept?.expect ?? { TODO: "review the capture and pin expectations" },
      };
      files.set(entry.file, stdout);
      if (stderr.trim()) {
        entry.stderrFile = `${scenario.id}.stderr.txt`;
        files.set(entry.stderrFile, stderr);
      }
      scenarios.push(entry);
      console.log(`${scenario.id}: exit=${run.code} stdout=${entry.stdoutBytes}B stderr=${Buffer.byteLength(stderr)}B model=${modelId}`);
    } catch (error) {
      throw new Error(`${scenario.id}: ${(error as Error).message}`, { cause: error });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  if (await agyVersion() !== version) throw new Error("agy changed version during capture; recapture all scenarios");
  if (dryRun) {
    console.log(`dry run: checked ${files.size} files, nothing written`);
    return 0;
  }
  // Don't touch the known-good corpus until the entire capture has passed its
  // process, framing, and size checks. Behavioral review still happens in replay.
  const index: CorpusIndex = {
    agyVersion: version,
    capturedAt,
    capturedOn: `${process.platform}-${process.arch}`,
    notes:
      "Real agy output, redacted: machine-local paths, conversation ids, subagent log URIs, and account quota values are replaced. Prompts and argv are in the index; re-capture with `npm run corpus:capture` after an agy upgrade and review every expectation.",
    scenarios,
  };
  await mkdir(CORPUS_DIR, { recursive: true });
  for (const [file, contents] of files) await writeFile(path.join(CORPUS_DIR, file), contents);
  await writeFile(INDEX_FILE, `${JSON.stringify(index, null, 2)}\n`);
  console.log(`wrote ${files.size} fixture files to ${path.relative(process.cwd(), CORPUS_DIR)}`);
  return 0;
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "capture") {
    process.exitCode = await captureCommand(rest);
    return;
  }
  if (command === "surface") {
    process.exitCode = await surfaceCommand(rest);
    return;
  }
  console.error(
    [
      "usage: node --import ./tests/resolve-hook.mjs tests/agy-corpus.ts <command>",
      "",
      "  capture [--only <id>] [--dry-run]   record real turns into tests/fixtures/agy-corpus",
      "  surface [--check]                   record or check the documented CLI flag inventory",
    ].join("\n"),
  );
  process.exitCode = 2;
}

try {
  await main();
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
