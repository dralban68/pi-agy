/**
 * Real-Pi integration check for agy usage accounting.
 *
 * Pi decides threshold compaction from the *last assistant message's* usage:
 * `calculateContextTokens(usage) > contextWindow - reserveTokens`. agy reports
 * conversation-cumulative counters, so a provider that forwards the cumulative
 * snapshot as this turn's usage makes a short multi-call session look like it
 * filled the window the reserve leaves. This test runs Pi itself against the
 * real provider stream
 * and a fake `agy` whose cumulative counters grow with every call, then asks
 * Pi's own decision functions what they make of what Pi recorded.
 *
 * It is the port of pi-vibe-acp's `tests/pi-context.test.ts` for the agy
 * provider, with agy's separate cache counters kept intact (cacheRead is not
 * folded into input and not zeroed).
 *
 * Pi's non-interactive mode never completed an automatic compaction in this
 * fixture, so the event assertion alone would prove little. The load-bearing
 * assertion therefore feeds the session Pi actually wrote back into Pi's own
 * exported decision functions: the recorded reading must stay under the
 * threshold, while the same session's multi-call spend must not.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  calculateContextTokens,
  getLastAssistantUsage,
  parseSessionEntries,
  shouldCompact,
  type SessionEntry,
  type SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";

import { CATALOG, MODEL } from "./fixtures/pi-context-extension.js";
import { toProviderModelDef } from "../extensions/lib/provider-models.js";

// The package's declared `pi` bin, not a guessed path: the bundle lives under
// dist/bundle today, and a renamed artifact must not look like a broken test.
const piCli = (() => {
  const manifest = fileURLToPath(
    new URL("../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url),
  );
  const bin = (JSON.parse(readFileSync(manifest, "utf8")) as { bin?: string | Record<string, string> }).bin;
  const relative = typeof bin === "string" ? bin : bin?.pi;
  assert.ok(relative, "pi-coding-agent declares no `pi` bin to drive");
  return fileURLToPath(new URL(relative, `file://${manifest}`));
})();
const extension = fileURLToPath(new URL("./fixtures/pi-context-extension.ts", import.meta.url));

/** One agy turn, as reported natively: cache reads stay their own counter. */
const PER_TURN = { input: 1_000, output: 1_000, cacheRead: 30_000, totalTokens: 32_000 };
const CALLS = 3;
/**
 * Pi compacts above `contextWindow - reserveTokens`. Production runs the full
 * 1M window with a 16K reserve, where the same relationship needs ~31 calls; a
 * tight reserve makes it reachable in three while keeping every individual
 * turn's reading comfortably under the line.
 */
const COMPACTION = { enabled: true, reserveTokens: 950_000, keepRecentTokens: 64 };
const THRESHOLD = toProviderModelDef(CATALOG[0]).contextWindow - COMPACTION.reserveTokens;

interface PiEvent {
  type: string;
  reason?: string;
  message?: AssistantMessage | { role: string };
}

/**
 * Persistent fake agy: one result envelope per stdin line, with counters that
 * accumulate per conversation exactly like the real CLI's `result.usage`.
 */
function writeFakeAgy(bin: string): void {
  writeFileSync(
    join(bin, "agy"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = __dirname;
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("agy 1.2.0");
  process.exit(0);
}
let conversation = "";
for (let index = 0; index < args.length - 1; index++) {
  if (args[index] === "--conversation") conversation = args[index + 1];
}
if (!conversation) conversation = "conv-" + process.pid;
const counter = (name) => {
  try {
    return Number(fs.readFileSync(path.join(dir, conversation + "." + name), "utf8"));
  } catch {
    return 0;
  }
};
const bump = (name, delta) => {
  const next = counter(name) + delta;
  fs.writeFileSync(path.join(dir, conversation + "." + name), String(next));
  return next;
};
let turn = 0;
let buffer = "";
process.stdout.on("error", () => {});
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf("\\n")) !== -1) {
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    if (!line.trim()) continue;
    turn += 1;
    const input = bump("input", ${PER_TURN.input});
    const cache = bump("cache", ${PER_TURN.cacheRead});
    const output = bump("output", ${PER_TURN.output});
    const thinking = bump("thinking", 200);
    const text = "fixture reply " + conversation + " turn " + turn;
    fs.writeFileSync(
      path.join(dir, "last-report"),
      [conversation, input, cache, output, thinking].join(" "),
    );
    // Cumulative, conversation-scoped usage — the shape the driver must diff.
    const usage = {
      input_tokens: input,
      output_tokens: output,
      cache_read_tokens: cache,
      thinking_tokens: thinking,
      total_tokens: input + output + cache,
    };
    process.stdout.write(
      [
        JSON.stringify({ event: "init", init: { model: "gemini-3.8-flash" } }),
        JSON.stringify({
          event: "step_update",
          step_update: { step_type: "agent_response", text_delta: text },
        }),
        JSON.stringify({
          event: "result",
          result: { status: "SUCCESS", response: text, conversation_id: conversation, usage },
        }),
      ].join("\\n") + "\\n",
    );
  }
});
process.stdin.on("end", () => process.exit(0));
`,
  );
  chmodSync(join(bin, "agy"), 0o755);
}

function assistantReply(events: PiEvent[]): AssistantMessage {
  const message = events.find(
    (event) => event.type === "message_end" && event.message?.role === "assistant",
  )?.message as AssistantMessage | undefined;
  assert.ok(message, "Pi produced no assistant message");
  return message;
}

test(
  "Pi does not compact when agy's multi-call spend exceeds a healthy context",
  { timeout: 180_000 },
  () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-agy-context-"));
    try {
      const state = join(dir, "state");
      const sessions = join(dir, "sessions");
      const bin = join(dir, "bin");
      for (const directory of [state, sessions, bin]) mkdirSync(directory);
      writeFileSync(join(state, "settings.json"), JSON.stringify({ compaction: COMPACTION }));
      writeFakeAgy(bin);

      const run = (...args: string[]): PiEvent[] => {
        const result = spawnSync(
          process.execPath,
          [
            piCli,
            "--no-extensions",
            "-e",
            extension,
            "--model",
            `antigravity/${MODEL}`,
            "--session-dir",
            sessions,
            "--mode",
            "json",
            "--no-skills",
            "--no-prompt-templates",
            "--no-themes",
            "-nc",
            "--offline",
            "-p",
            ...args,
          ],
          {
            cwd: dir,
            env: {
              ...process.env,
              PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
              PI_CODING_AGENT_DIR: state,
            },
            encoding: "utf8",
            timeout: 120_000,
          },
        );
        if (result.error) throw result.error;
        assert.equal(result.status, 0, result.stderr);
        return result.stdout
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as PiEvent);
      };

      const assertHealthy = (events: PiEvent[]): void => {
        const reply = assistantReply(events);
        assert.equal(reply.stopReason, "stop", reply.errorMessage);
        assert.deepEqual(
          {
            input: reply.usage.input,
            output: reply.usage.output,
            cacheRead: reply.usage.cacheRead,
            reasoning: reply.usage.reasoning,
            totalTokens: reply.usage.totalTokens,
          },
          {
            input: PER_TURN.input,
            output: PER_TURN.output,
            cacheRead: PER_TURN.cacheRead,
            reasoning: 200,
            totalTokens: PER_TURN.totalTokens,
          },
          "Pi did not receive one turn's usage with cache reads kept separate",
        );
        assert.deepEqual(
          events.filter((event) => event.type === "compaction_start").map((event) => event.reason),
          [],
        );
      };

      // A long seed message leaves Pi a real cut point, so "no compaction" can
      // never be explained by a transcript too short to compact.
      assertHealthy(run("Seed fixture content. ".repeat(100)));
      const session = readdirSync(sessions).find((name) => name.endsWith(".jsonl"));
      assert.ok(session, "Pi wrote no session file");
      const sessionPath = join(sessions, session);
      assertHealthy(run("--session", sessionPath, "Follow-up one."));
      assertHealthy(run("--session", sessionPath, "Follow-up two."));

      // agy's own accounting for the session: CALLS turns of cumulative counters.
      const [conversation, input, cache, output] = readFileSync(
        join(bin, "last-report"),
        "utf8",
      ).split(" ");
      assert.ok(conversation.startsWith("conv-"), conversation);
      const spend = Number(input) + Number(cache) + Number(output);
      assert.equal(spend, PER_TURN.totalTokens * CALLS);
      assert.ok(
        spend > THRESHOLD,
        `multi-call spend ${spend} should exceed Pi's ${THRESHOLD}-token threshold`,
      );

      // What Pi recorded: a per-turn reading for each call, cache counters intact.
      const fileEntries = parseSessionEntries(readFileSync(sessionPath, "utf8"));
      const entries = fileEntries.filter(
        (entry): entry is SessionEntry => entry.type !== "session",
      );
      const replies = fileEntries
        .filter(
          (entry): entry is SessionMessageEntry =>
            entry.type === "message" && entry.message.role === "assistant",
        )
        .map((entry) => entry.message as AssistantMessage);
      assert.equal(replies.length, CALLS);
      assert.deepEqual(
        replies.map((reply) => ({
          input: reply.usage.input,
          cacheRead: reply.usage.cacheRead,
          reading: calculateContextTokens(reply.usage),
        })),
        Array.from({ length: CALLS }, () => ({
          input: PER_TURN.input,
          cacheRead: PER_TURN.cacheRead,
          reading: PER_TURN.totalTokens,
        })),
        "a turn was charged more than its own delta, or its cache read was folded away",
      );

      // Pi's own threshold, given the reading it will consult: clear.
      const usage = getLastAssistantUsage(entries);
      assert.ok(usage, "Pi recorded no assistant usage");
      const { contextWindow } = toProviderModelDef(CATALOG[0]);
      assert.equal(shouldCompact(calculateContextTokens(usage), contextWindow, COMPACTION), false);
      // Charging the same session's multi-call spend to one turn would not be.
      assert.equal(shouldCompact(spend, contextWindow, COMPACTION), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
