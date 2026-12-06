import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));

async function withFakeCorpus(run: (fixture: {
  capture: (args: string[], overrides?: Record<string, string>) => Promise<{ stdout: string; stderr: string }>;
  snapshot: () => Promise<Record<string, string>>;
  invocations: () => Promise<string>;
}) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-agy-capture-test-"));
  const bin = path.join(dir, "bin");
  const corpus = path.join(dir, "tests", "fixtures", "agy-corpus");
  const log = path.join(dir, "invocations");
  try {
    await mkdir(bin);
    await mkdir(corpus, { recursive: true });
    await cp(path.join(root, "tests", "agy-corpus.ts"), path.join(dir, "tests", "agy-corpus.ts"));
    await cp(path.join(root, "tests", "corpus-redaction.ts"), path.join(dir, "tests", "corpus-redaction.ts"));
    await cp(path.join(root, "tests", "fixtures", "agy-corpus"), corpus, { recursive: true });
    await symlink(path.join(root, "extensions"), path.join(dir, "extensions"), "dir");
    await writeFile(log, "");
    await writeFile(path.join(bin, "agy"), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(args) + '\\n');
if (args[0] === '--version') {
  const invocationCount = fs.readFileSync(process.env.FAKE_LOG, 'utf8').trim().split('\\n').length;
  console.log(process.env.FAKE_VERSION || (process.env.FAKE_SWITCH_VERSION && invocationCount > 1 ? '1.5.26' : '1.5.25'));
  return;
}
if (args[0] === 'models') { console.log('gemini-4-neon-low\\tGemini Low'); return; }
const prompt = args.at(-1);
if (process.env.FAKE_FAILURE === 'blank' && prompt.includes('CORPUS-STREAM-OK')) return;
if (process.env.FAKE_FAILURE === 'oversized') {
  console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'é'.repeat(140 * 1024) } }));
  return;
}
if (process.env.FAKE_FAILURE === 'no-terminal') { console.log(JSON.stringify({ event: 'init' })); return; }
if (process.env.FAKE_PRIVATE === 'usage') {
  const command = { name: 'usage', data: { groups: [{ buckets: [{
    description: 'private-reset-in-3-hours', reset_time: '2088-01-01T04:05:06Z', remaining_fraction: 0.13
  }] }] } };
  console.log(JSON.stringify({ event: 'command_result', command }));
  console.log(JSON.stringify({ event: 'result', result: {
    status: 'SUCCESS', response: 'Gemini\\tWeekly Limit Remaining\\t13%\\t2088-01-01T04:05:06Z\\n', command,
  } }));
  return;
}
if (process.env.FAKE_PRIVATE === 'subagent') {
  const step_update = { subagent_info: { subagents: [{ log_uri: 'file:///user/private/opaque-id/log.jsonl' }] } };
  console.log(JSON.stringify({ event: 'step_update', step_update }));
}
const bad = args.includes('corpus-not-a-real-model-low');
console.log(JSON.stringify({ event: 'result', result: { status: bad ? 'ERROR' : 'SUCCESS', response: 'replacement' } }));
process.exitCode = bad ? 1 : 0;
`, { mode: 0o755 });
    await run({
      capture: (args, overrides) => exec(process.execPath, ["--import", path.join(root, "tests", "resolve-hook.mjs"), "tests/agy-corpus.ts", "capture", ...args], {
        cwd: dir, timeout: 15_000,
        env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`, FAKE_LOG: log, ...overrides },
      }),
      snapshot: async () => Object.fromEntries(await Promise.all((await readdir(corpus)).map(async (name) => [name, await readFile(path.join(corpus, name), "utf8")]))),
      invocations: () => readFile(log, "utf8"),
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it("does not replace any fixture when a later capture returns no records", async () => {
  await withFakeCorpus(async ({ capture, snapshot, invocations }) => {
    const before = await snapshot();
    await assert.rejects(capture([], { FAKE_FAILURE: "blank" }), /empty stdout/);
    assert.match(await invocations(), /CORPUS-JSON-OK/);
    assert.deepEqual(await snapshot(), before);
  });
});

it("rejects mixed-version partial refreshes before querying models", async () => {
  await withFakeCorpus(async ({ capture, snapshot, invocations }) => {
    const before = await snapshot();
    await assert.rejects(capture(["--only", "stream-turn"], { FAKE_VERSION: "1.5.26" }), /recapture all scenarios/i);
    assert.equal(await invocations(), '["--version"]\n');
    assert.deepEqual(await snapshot(), before);
  });
});

it("rejects unknown or missing scenario IDs before launching agy", async () => {
  await withFakeCorpus(async ({ capture, snapshot, invocations }) => {
    const before = await snapshot();
    await assert.rejects(capture(["--only", "not-a-scenario"]), /unknown scenario/i);
    await assert.rejects(capture(["--only"]), /requires a scenario/i);
    assert.equal(await invocations(), "");
    assert.deepEqual(await snapshot(), before);
  });
});

it("enforces fixture limits in bytes and updates only the selected successful fixture", async () => {
  await withFakeCorpus(async ({ capture, snapshot }) => {
    const before = await snapshot();
    await assert.rejects(capture(["--only", "stream-turn"], { FAKE_FAILURE: "oversized" }), /exceeds .*bytes/i);
    assert.deepEqual(await snapshot(), before);
    await capture(["--only", "stream-turn", "--dry-run"]);
    assert.deepEqual(await snapshot(), before);
    await capture(["--only", "stream-turn"]);
    const after = await snapshot();
    assert.deepEqual(Object.keys(after).filter((file) => after[file] !== before[file]), ["index.json", "stream-turn.jsonl"]);
    const entry = JSON.parse(after["index.json"]).scenarios.find(({ id }: { id: string }) => id === "stream-turn");
    assert.equal(entry.stdoutBytes, Buffer.byteLength(after["stream-turn.jsonl"]));
    assert.equal(entry.expect.responseIncludes, "CORPUS-STREAM-OK");
  });
});


it("does not replace a fixture when the CLI omits the terminal envelope or changes version mid-capture", async () => {
  await withFakeCorpus(async ({ capture, snapshot }) => {
    const before = await snapshot();
    const only = ["--only", "stream-turn"];
    await assert.rejects(capture(only, { FAKE_FAILURE: "no-terminal" }), /complete result envelope/);
    assert.deepEqual(await snapshot(), before);
  });
  await withFakeCorpus(async ({ capture, snapshot }) => {
    const before = await snapshot();
    await assert.rejects(capture(["--only", "stream-turn"], { FAKE_SWITCH_VERSION: "1" }), /changed version during capture/);
    assert.deepEqual(await snapshot(), before);
  });
});


it("scrubs quota values and subagent log locations on disk while retaining their wire shape", async () => {
  await withFakeCorpus(async ({ capture, snapshot }) => {
    await capture(["--only", "usage-command"], { FAKE_PRIVATE: "usage" });
    await capture(["--only", "stream-subagent"], { FAKE_PRIVATE: "subagent" });
    const files = await snapshot();
    const usage = files["usage-command.jsonl"];
    assert.doesNotMatch(usage, /private-reset-in-3-hours|2088-01-01|13%|0\.13/);
    const [commandFrame, terminalFrame] = usage.trimEnd().split("\n").map((line) => JSON.parse(line));
    const bucket = commandFrame.command.data.groups[0].buckets[0];
    assert.equal(bucket.remaining_fraction, 0.5);
    assert.equal(bucket.reset_time, "2099-01-01T00:00:00Z");
    assert.deepEqual(terminalFrame.result.command, commandFrame.command);
    assert.match(terminalFrame.result.response, /\t50%\t2099-01-01T00:00:00Z/);
    const subagent = files["stream-subagent.jsonl"];
    assert.doesNotMatch(subagent, /opaque-id/);
    assert.equal(JSON.parse(subagent.split("\n")[0]).step_update.subagent_info.subagents[0].log_uri,
      "file:///workspace/redacted-subagent-log");
  });
});
