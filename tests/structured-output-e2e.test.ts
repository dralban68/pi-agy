import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { executeAgyTask } from "../extensions/lib/execute.js";
import { validateAgyModelId } from "../extensions/lib/provider-models.js";
import { getBackgroundRunner, registerAgyTools } from "../extensions/tools.js";
import { hasFlagPair, readFakeAgyArgs, withFakeAgy } from "./helpers.js";

it("returns agy's schema-validated value separately from prose and metadata", async () => {
  const json_schema = '{"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"]}';
  const envelope = { status: "SUCCESS", response: "Raw answer", conversation_id: "conv-structured" };
  for (const { stream, data } of [{ stream: true, data: { answer: "hello" } }, { stream: false, data: undefined }]) {
    const terminal = { ...envelope, structured_output: data };
    const frame = stream ? { event: "result", result: terminal } : terminal;
    await withFakeAgy(`${JSON.stringify(frame)}\n`, async (bin) => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-structured-work-"));
      const result = await executeAgyTask({
        prompt: "return data", model_id: validateAgyModelId("gemini-4-neon-low"),
        mode: "plan", dir, timeout_ms: 60_000, stream, json_schema,
      }, undefined);
      assert.match(result.text, /Raw answer/);
      assert.equal(result.details.conversation_id, "conv-structured");
      assert.deepEqual(result.details.structured_output, data);
      if (data === undefined) {
        assert.match(result.text, /^Structured output unavailable/);
        assert.match(result.details.structured_output_error ?? "", /did not return/);
      } else {
        assert.equal(result.details.structured_output_error, undefined);
      }
      assert.ok((await readFakeAgyArgs(bin)).some((argv) => hasFlagPair(argv, "--json-schema", json_schema)));
    });
  }
});


it("fails a schema request without discarding the reply or background receipt", async () => {
  interface CapturedTool {
    name: string;
    execute(id: string, params: object, signal: undefined, update: undefined, ctx: { cwd: string }): Promise<{
      content: Array<{ text: string }>;
      details: { handle: string; task: { state: string; details: { structured_output_error: string } } };
    }>;
  }
  const raw = JSON.stringify({ event: "result", result: {
    status: "SUCCESS", response: "RAW-REPLY-MARKER", conversation_id: "conv-missing-data",
  } });
  await withFakeAgy(`${raw}\n`, async () => {
    const tools = new Map<string, CapturedTool>();
    registerAgyTools({ registerTool: (tool: CapturedTool) => tools.set(tool.name, tool) } as unknown as ExtensionAPI);
    const execute = tools.get("agy_execute");
    const tasks = tools.get("agy_tasks");
    assert.ok(execute && tasks);
    const ctx = { cwd: await mkdtemp(path.join(os.tmpdir(), "pi-agy-structured-tools-")) };
    const params = { prompt: "return data", mode: "plan", json_schema: '{"type":"object"}' };
    const runner = getBackgroundRunner();
    try {
      await assert.rejects(execute.execute("fg", params, undefined, undefined, ctx),
        /Structured output unavailable[\s\S]*RAW-REPLY-MARKER[\s\S]*conv-missing-data/);
      const started = await execute.execute("bg", { ...params, background: true }, undefined, undefined, ctx);
      const handle = started.details.handle;
      const deadline = performance.now() + 5_000;
      while (runner.get(handle)?.state === "running" && performance.now() < deadline) await sleep(20);
      const status = await tasks.execute("status", { action: "status", handle }, undefined, undefined, ctx);
      assert.equal(status.details.task.state, "error");
      assert.doesNotMatch(status.content[0].text, /RAW-REPLY-MARKER/);
      const outcome = await tasks.execute("collect", { action: "collect", handle }, undefined, undefined, ctx);
      assert.equal(outcome.details.task.state, "error");
      assert.match(outcome.content[0].text, /RAW-REPLY-MARKER/);
      assert.match(outcome.details.task.details.structured_output_error, /did not return/);
    } finally {
      await runner.shutdown();
    }
  });
});
