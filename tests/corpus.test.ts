/**
 * Replays the captured agy protocol corpus (tests/fixtures/agy-corpus).
 *
 * Hermetic by design: this file never runs `agy`. The fixtures are real
 * transcripts, redacted, captured by `npm run corpus:capture`. Three kinds of
 * check live here:
 *
 * 1. replay — a real transcript still yields the facts the capture pinned;
 * 2. drift — a record, event, or field the parser does not model fails loudly,
 *    so an agy upgrade becomes a test failure instead of silent degradation;
 * 3. end-to-end — the real transcript drives the delegation path unchanged.
 */
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  accumulateRunResult,
  appendStreamChunk,
  finalizeRunResult,
  MAX_STREAM_LINE_BYTES,
  nativeDenialFromStep,
  parseStreamLine,
  type AgyRunResult,
  type AgyStreamLine,
} from "../extensions/lib/stream.js";

import { redactCorpusAccountFields } from "./corpus-redaction.js";

const CORPUS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "agy-corpus",
);

interface ScenarioExpect {
  /** `--output-format json` style: one record, no step updates. */
  envelope?: boolean;
  terminalStatus?: string;
  responseIncludes?: string;
  errorIncludes?: string;
  minSteps?: number;
  stepTypes?: string[];
  toolNames?: string[];
  subagentsAtLeast?: number;
  usage?: "positive" | "zero";
  /** Exact token total, for the scenarios the end-to-end replay drives. */
  usageTotalTokens?: number;
  thinkingTokensAtLeast?: number;
  conversation?: "present" | "absent";
  deniedActions?: "absent";
  exitCode?: number;
  stderrIncludes?: string;
  commandResult?: boolean;
}

interface IndexScenario {
  id: string;
  note: string;
  file: string;
  stderrFile?: string;
  argv: string[];
  exitCode: number;
  stdoutBytes: number;
  capturedAt: string;
  expect: ScenarioExpect;
}

interface CorpusIndex {
  agyVersion: string;
  capturedAt: string;
  capturedOn: string;
  notes: string;
  scenarios: IndexScenario[];
}

interface CliSurface {
  version: string;
  capturedAt: string;
  flags: string[];
  subcommands: string[];
  subcommandFlags: Record<string, string[]>;
}

const KNOWN_EXPECT_KEYS = new Set<keyof ScenarioExpect>([
  "envelope",
  "terminalStatus",
  "responseIncludes",
  "errorIncludes",
  "minSteps",
  "stepTypes",
  "toolNames",
  "subagentsAtLeast",
  "usage",
  "usageTotalTokens",
  "thinkingTokensAtLeast",
  "conversation",
  "deniedActions",
  "exitCode",
  "stderrIncludes",
  "commandResult",
]);

/**
 * Fields the parser reads. Everything else in a transcript must be listed as
 * ignored below, with the reason it is safe to drop: a new agy field then
 * fails this test until someone decides what it means.
 */
const MODELED_LINE_KEYS = new Set([
  "event",
  "conversation_id",
  "status",
  "response",
  "error",
  "denied_actions",
  "duration_seconds",
  "usage",
  "init",
  "step_update",
  "result",
  // `--output-format json` puts the schema-validated value beside `status`.
  "structured_output",
]);
const IGNORED_LINE_KEYS = new Map<string, string>([
  [
    "command",
    "the `/usage` structured payload; the rendered text also arrives in the result envelope, and checkAgyUsage parses that",
  ],
  ["num_turns", "turn accounting only; terminal_status is authoritative"],
  ["finished_reason", "duplicates terminal_status on the error envelope"],
]);
const MODELED_INIT_KEYS = new Set([
  "model",
  "cwd",
  "permission_mode",
  "tools",
  "expanded_commands",
]);
const IGNORED_INIT_KEYS = new Map<string, string>();
const MODELED_STEP_KEYS = new Set([
  "conversation_id",
  "step_index",
  "state",
  "step_type",
  "text_delta",
  "thinking_delta",
  "thought_delta",
  "duration_seconds",
  "usage",
  "tool_name",
  "tool_info",
  "subagent_info",
  "error",
]);
const MODELED_RESULT_KEYS = new Set([
  "conversation_id",
  "status",
  "response",
  "error",
  "denied_actions",
  "duration_seconds",
  "usage",
  "structured_output",
]);
const IGNORED_RESULT_KEYS = new Map<string, string>([
  ["num_turns", "turn accounting only; terminal_status is authoritative"],
  ["finished_reason", "duplicates terminal_status on the error envelope"],
  ["command", "same `/usage` payload as the top-level record"],
]);
const KNOWN_EVENTS = new Set(["init", "step_update", "result"]);
const IGNORED_EVENTS = new Map<string, string>([
  ["command_result", "a print-mode slash command's structured reply; the text follows in the result event"],
]);

const index = JSON.parse(await readFile(path.join(CORPUS_DIR, "index.json"), "utf8")) as CorpusIndex;
const surface = JSON.parse(
  await readFile(path.join(CORPUS_DIR, "cli-surface.json"), "utf8"),
) as CliSurface;

interface ReplayFacts {
  parsed: AgyStreamLine[];
  result: AgyRunResult;
  steps: number;
  stepTypes: Set<string>;
  toolNames: Set<string>;
  commandResults: number;
}

function replay(raw: string): ReplayFacts {
  const parsed: AgyStreamLine[] = [];
  let result: AgyRunResult = { response: "" };
  const stepTypes = new Set<string>();
  const toolNames = new Set<string>();
  let steps = 0;
  let commandResults = 0;

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const record = parseStreamLine(line);
    assert.ok(record, `corpus line did not parse as a stream record: ${line.slice(0, 120)}`);
    parsed.push(record);
    result = accumulateRunResult(record, result);

    if (record.event === "command_result") commandResults += 1;
    const step = record.step_update;
    if (!step) continue;
    steps += 1;
    if (step.step_type) stepTypes.add(step.step_type);
    const tool = step.tool_info?.name ?? step.tool_name;
    if (tool) toolNames.add(tool);
    if (Array.isArray(step.subagent_info?.subagents)) {
      // observeAgySubagents already ran inside accumulateRunResult; its bound
      // is what the caller sees.
    }
  }

  return {
    parsed,
    result: finalizeRunResult(raw, result),
    steps,
    stepTypes,
    toolNames,
    commandResults,
  };
}

/** Chunk without splitting a surrogate pair: the frame parser sees strings. */
function chunks(raw: string, sizes: readonly number[]): string[] {
  const codePoints = [...raw];
  const out: string[] = [];
  let offset = 0;
  let sizeIndex = 0;
  while (offset < codePoints.length) {
    const size = sizes[sizeIndex % sizes.length] ?? 4096;
    out.push(codePoints.slice(offset, offset + size).join(""));
    offset += size;
    sizeIndex += 1;
  }
  return out;
}

function assertKnownKeys(
  where: string,
  keys: string[],
  modeled: ReadonlySet<string>,
  ignored: ReadonlyMap<string, string>,
): void {
  const unknown = keys.filter((key) => !modeled.has(key) && !ignored.has(key));
  assert.deepEqual(
    unknown,
    [],
    `${where}: unmodeled field(s) ${unknown.join(", ")}. Model them in extensions/lib/stream.ts, or add an entry to the ignored map in this test with the reason the field is safe to drop.`,
  );
}

describe("agy protocol corpus: index and provenance", () => {
  it("pins a reviewed expectation for every scenario", () => {
    assert.ok(index.scenarios.length >= 5, "the corpus must cover more than one transcript");
    const ids = new Set<string>();
    for (const scenario of index.scenarios) {
      assert.ok(!ids.has(scenario.id), `duplicate scenario id ${scenario.id}`);
      ids.add(scenario.id);
      for (const key of Object.keys(scenario.expect)) {
        assert.ok(
          KNOWN_EXPECT_KEYS.has(key as keyof ScenarioExpect),
          `${scenario.id}: unknown expectation key ${key}`,
        );
      }
      assert.ok(
        !Object.hasOwn(scenario.expect, "TODO"),
        `${scenario.id}: capture left the expectation unreviewed`,
      );
      assert.ok(scenario.note.trim().length > 0, `${scenario.id}: scenario needs a note`);
    }
  });

  it("captured the corpus and the CLI surface from the same agy version", () => {
    assert.equal(index.agyVersion, surface.version);
    assert.match(index.agyVersion, /\d+\.\d+\.\d+/);
  });

  it("only emits flags the captured CLI surface documents", () => {
    const known = new Set(surface.flags);
    for (const scenario of index.scenarios) {
      for (const flag of scenario.argv.filter((value) => value.startsWith("--"))) {
        assert.ok(
          known.has(flag),
          `${scenario.id} passes ${flag}, which agy ${surface.version} does not document`,
        );
      }
    }
  });

  it("contains no machine-local detail and no stray capture file", async () => {
    const files = (await readdir(CORPUS_DIR)).sort();
    const allowed = new Set(["index.json", "cli-surface.json", "README.md"]);
    for (const file of files) {
      if (file.endsWith(".jsonl") || file.endsWith(".stderr.txt")) continue;
      assert.ok(allowed.has(file), `unexpected file in the corpus: ${file}`);
    }
    // Both halves are fixtures: an unindexed `.stderr.txt` is exactly what the
    // recovery flow leaves behind when a recapture has no stderr to write.
    const named = new Set(
      index.scenarios.flatMap((scenario) => [scenario.file, scenario.stderrFile])
        .filter((name): name is string => Boolean(name)),
    );
    for (const file of files.filter((name) => name.endsWith(".jsonl") || name.endsWith(".stderr.txt"))) {
      assert.ok(named.has(file), `fixture ${file} is not named by the index`);
    }
  });
});

describe("agy protocol corpus: redaction", () => {
  it("leaves no home directory or scratch path in any fixture", async () => {
    for (const scenario of index.scenarios) {
      const files = [scenario.file, scenario.stderrFile].filter((name): name is string => Boolean(name));
      for (const file of files) {
        const text = await readFile(path.join(CORPUS_DIR, file), "utf8");
        assert.ok(!text.includes(os.homedir()), `${file} still contains the home directory`);
        assert.ok(!text.includes("agy-corpus-ws-"), `${file} still contains the scratch workspace name`);
        for (const match of text.matchAll(/"conversation_id"\s*:\s*"([^"]*)"/g)) {
          const id = match[1] ?? "";
          assert.ok(
            id === "" || /^conv-corpus-\d+$/.test(id),
            `${file} still contains a real conversation id: ${id}`,
          );
        }
      }
    }
  });

  it("keeps account quota values and subagent log paths out of recorded stdout", async () => {
    for (const { file, id } of index.scenarios) {
      const stdout = await readFile(path.join(CORPUS_DIR, file), "utf8");
      assert.equal(redactCorpusAccountFields(stdout, id === "usage-command"), stdout, `${file} has unsanitized account fields`);
    }
  });

  it("keeps every fixture small enough to review and records the actual size", async () => {
    for (const scenario of index.scenarios) {
      const stdout = await readFile(path.join(CORPUS_DIR, scenario.file));
      assert.equal(scenario.stdoutBytes, stdout.byteLength, `${scenario.id}: wrong stored byte count`);
      assert.ok(stdout.byteLength <= 256 * 1024, `${scenario.id} captured ${stdout.byteLength} bytes`);
      if (scenario.stderrFile) {
        const stderr = await readFile(path.join(CORPUS_DIR, scenario.stderrFile));
        assert.ok(stderr.byteLength <= 256 * 1024, `${scenario.id} stderr exceeds the fixture limit`);
      }
    }
  });
});

describe("agy protocol corpus: framing", () => {
  it("reassembles real transcripts byte-for-byte through the chunk parser", async () => {
    for (const scenario of index.scenarios) {
      const raw = await readFile(path.join(CORPUS_DIR, scenario.file), "utf8");
      const expected = raw.split("\n").filter((line) => line !== "");

      let lineBuffer = "";
      let discarding: boolean | undefined;
      const lines: string[] = [];
      for (const chunk of chunks(raw, [1, 7, 64, 3, 512, 11, 2048])) {
        const step = appendStreamChunk(lineBuffer, chunk, undefined, discarding);
        lines.push(...step.lines);
        lineBuffer = step.lineBuffer;
        discarding = step.discarding;
      }
      assert.equal(discarding, undefined, `${scenario.id} discarded a record`);
      assert.deepEqual(lines, expected, `${scenario.id} did not reassemble`);
      assert.equal(
        expected.filter((line) => Buffer.byteLength(line) > MAX_STREAM_LINE_BYTES).length,
        0,
        `${scenario.id} has an oversized record`,
      );
    }
  });
});

describe("agy protocol corpus: replay", () => {
  for (const scenario of index.scenarios) {
    it(`replays ${scenario.id} to its pinned facts`, async () => {
      const raw = await readFile(path.join(CORPUS_DIR, scenario.file), "utf8");
      const facts = replay(raw);
      const expect = scenario.expect;

      assert.equal(index.scenarios.find((entry) => entry.id === scenario.id)?.exitCode, expect.exitCode ?? scenario.exitCode);

      if (expect.envelope) assert.equal(facts.steps, 0, `${scenario.id} unexpectedly carried steps`);
      else assert.ok(facts.steps >= (expect.minSteps ?? 1), `${scenario.id} produced ${facts.steps} steps`);

      if (expect.terminalStatus) {
        assert.equal(facts.result.terminal_status, expect.terminalStatus);
      }
      assert.equal(facts.result.response_complete, true, `${scenario.id} has no terminal response`);

      if (expect.responseIncludes) {
        assert.ok(
          facts.result.response.includes(expect.responseIncludes),
          `${scenario.id} response lost ${JSON.stringify(expect.responseIncludes)}: ${facts.result.response.slice(0, 160)}`,
        );
      }
      if (expect.errorIncludes) {
        assert.ok(
          (facts.result.terminal_error ?? "").includes(expect.errorIncludes),
          `${scenario.id} terminal error lost ${JSON.stringify(expect.errorIncludes)}`,
        );
      }
      for (const type of expect.stepTypes ?? []) {
        assert.ok(facts.stepTypes.has(type), `${scenario.id} lost a ${type} step`);
      }
      for (const tool of expect.toolNames ?? []) {
        assert.ok(facts.toolNames.has(tool), `${scenario.id} lost the ${tool} tool call`);
      }
      if (expect.subagentsAtLeast !== undefined) {
        assert.ok(
          (facts.result.subagents?.length ?? 0) >= expect.subagentsAtLeast,
          `${scenario.id} observed ${facts.result.subagents?.length ?? 0} subagents`,
        );
      }
      if (expect.usage === "positive") {
        assert.ok((facts.result.usage?.total_tokens ?? 0) > 0, `${scenario.id} reported no usage`);
      } else if (expect.usage === "zero") {
        assert.equal(facts.result.usage?.total_tokens, 0, `${scenario.id} reported usage`);
      }
      if (expect.usageTotalTokens !== undefined) {
        // The delegation path's end-to-end replay waits for recapture review by
        // reading this instead of holding a literal of its own.
        assert.equal(
          facts.result.usage?.total_tokens,
          expect.usageTotalTokens,
          `${scenario.id} reported ${facts.result.usage?.total_tokens} tokens`,
        );
      }
      if (expect.thinkingTokensAtLeast !== undefined) {
        assert.ok(
          (facts.result.usage?.thinking_tokens ?? 0) >= expect.thinkingTokensAtLeast,
          `${scenario.id} reported no thinking tokens`,
        );
      }
      if (expect.conversation === "present") {
        assert.match(facts.result.conversation_id ?? "", /^conv-corpus-\d+$/);
      } else if (expect.conversation === "absent") {
        assert.ok(!facts.result.conversation_id, `${scenario.id} started a conversation`);
      }
      if (expect.deniedActions === "absent") {
        assert.equal(facts.result.denied_actions, undefined, `${scenario.id} grew denied_actions`);
      }
      if (expect.commandResult) {
        assert.ok(facts.commandResults > 0, `${scenario.id} lost its command_result record`);
      }
      if (expect.stderrIncludes) {
        assert.ok(scenario.stderrFile, `${scenario.id} expects stderr but captured none`);
        const stderr = await readFile(path.join(CORPUS_DIR, scenario.stderrFile), "utf8");
        assert.ok(
          stderr.includes(expect.stderrIncludes),
          `${scenario.id} stderr lost ${JSON.stringify(expect.stderrIncludes)}`,
        );
      }
    });
  }
});

describe("agy protocol corpus: native tool denials", () => {
  // agy reports a refused native tool in the step error and then ends the run
  // as SUCCESS with no `denied_actions`, so a bridged turn lost the only
  // evidence that its deny policy fired and the model reported being blocked.
  it("records a refused run_command that the result envelope calls a success", async () => {
    const raw = await readFile(path.join(CORPUS_DIR, "stream-denied-command.jsonl"), "utf8");
    const facts = replay(raw);
    assert.equal(facts.result.terminal_status, "SUCCESS");
    assert.equal(facts.result.denied_actions, undefined, "the envelope carries no denied_actions");
    assert.deepEqual(facts.result.native_denials, [
      { action: "run_command", display_name: "printf CORPUS-DENIED-OK" },
    ]);
  });

  it("records a refused write_file with its target", async () => {
    const raw = await readFile(path.join(CORPUS_DIR, "stream-denied-write.jsonl"), "utf8");
    const facts = replay(raw);
    assert.deepEqual(facts.result.native_denials, [
      { action: "write_file", display_name: "/workspace/denied.txt" },
    ]);
  });

  it("keeps other tool errors and duplicate refusals out of the list", () => {
    const failed = nativeDenialFromStep({
      state: "ERROR",
      step_type: "tool",
      tool_name: "run_command",
      tool_info: { error: { message: "command exited with status 1" } },
    });
    assert.equal(failed, undefined);
    const active = nativeDenialFromStep({
      state: "ACTIVE",
      step_type: "tool",
      tool_name: "run_command",
      tool_info: { error: { message: "Permission denied for unsandboxed(x). Matches user-configured deny rule." } },
    });
    assert.equal(active, undefined, "only a finished step carries a verdict");
    const denial: AgyStreamLine = {
      event: "step_update",
      step_update: {
        state: "ERROR",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: {
          parameters: { CommandLine: "printf twice" },
          error: { message: "Permission denied for unsandboxed(printf twice). Matches user-configured deny rule." },
        },
      },
    };
    const once = accumulateRunResult(denial, { response: "" });
    const twice = accumulateRunResult(denial, once);
    assert.equal(twice.native_denials?.length, 1);
  });
});

describe("agy protocol corpus: unmodeled protocol surface", () => {
  it("has no record, event, or field the parser silently drops", async () => {
    for (const scenario of index.scenarios) {
      const raw = await readFile(path.join(CORPUS_DIR, scenario.file), "utf8");
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        const record = parseStreamLine(line);
        assert.ok(record);
        const where = `${scenario.id} ${record.event ?? "(envelope)"}`;

        assertKnownKeys(
          where,
          Object.keys(record),
          MODELED_LINE_KEYS,
          IGNORED_LINE_KEYS,
        );
        if (record.event) {
          assert.ok(
            KNOWN_EVENTS.has(record.event) || IGNORED_EVENTS.has(record.event),
            `${where}: unknown event ${record.event}; model it in stream.ts or ignore it here with a reason`,
          );
        }
        if (record.init) {
          assertKnownKeys(`${where} init`, Object.keys(record.init), MODELED_INIT_KEYS, IGNORED_INIT_KEYS);
        }
        if (record.step_update) {
          assertKnownKeys(
            `${where} step_update`,
            Object.keys(record.step_update),
            MODELED_STEP_KEYS,
            new Map(),
          );
        }
        if (record.result) {
          assertKnownKeys(
            `${where} result`,
            Object.keys(record.result),
            MODELED_RESULT_KEYS,
            IGNORED_RESULT_KEYS,
          );
        }
      }
    }
  });
});
