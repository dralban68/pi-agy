import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it, mock } from "node:test";

import { withTimingFakeAgy, awaitWithWatchdog, nativeSetTimeout, nativeClearTimeout } from "./timing-helpers.js";
import {
  AgyProviderDriver,
  SUSPENDED_TURN_MAX_MS,
  type DriverTurnEnd,
  type ProviderDriverOutcome,
  type ProviderDriverProfile,
} from "../extensions/lib/provider-driver.js";

const profile: ProviderDriverProfile = {
  dir: "",
  fullModel: "gemini-3.8-flash",
  effort: "medium",
  skipPermissions: false,
};

function turnOptions(overrides: Record<string, unknown> = {}) {
  return {
    prompt: "hello",
    signal: new AbortController().signal,
    timeoutMs: 15_000,
    ...overrides,
  };
}

interface FakeControls {
  bin: string;
  setMode: (mode: string) => Promise<void>;
  setResponse: (text: string) => Promise<void>;
  setStatus: (status: string) => Promise<void>;
  setStartupDelay: (seconds: string) => Promise<void>;
  spawnCount: () => Promise<number>;
}

/**
 * Persistent fake agy: stays alive across stdin lines, answering every turn
 * with a result envelope. Behavior scripts via control files:
 * mode=normal|hang|crash|ready-empty|ready-text, response=text, status=SUCCESS|FAILED.
 */
async function withPersistentFakeAgy<T>(fn: (controls: FakeControls) => Promise<T>): Promise<T> {
  const bin = await mkdtemp(path.join(os.tmpdir(), "pi-agy-driver-bin-"));
  await writeFile(
    path.join(bin, "agy"),
    `#!/usr/bin/env bash
set -eu
dir="$(cd "$(dirname "$0")" && pwd)"
printf '%s\\n' "$@" > "$dir/args-$(date +%s%N)-$$"
resume=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--conversation" ]; then resume="$a"; fi
  prev="$a"
done
startup_delay=$(cat "$dir/startup-delay" 2>/dev/null || echo 0)
if [ "$startup_delay" != 0 ]; then sleep "$startup_delay"; fi
count=$(cat "$dir/spawns" 2>/dev/null || echo 0)
echo $((count + 1)) > "$dir/spawns"
mode=$(cat "$dir/mode" 2>/dev/null || echo normal)
if [ "$mode" = "crash" ]; then echo "fake agy crashed" >&2; exit 3; fi
n=0
while IFS= read -r _line; do
  n=$((n + 1))
  if [ "$mode" = "record-input" ]; then printf '%s\\n' "$_line" >> "$dir/input.ndjson"; fi
  printf '%s\\n' '{"event":"init","init":{"model":"fake"}}'
  if [ "$mode" = "hang" ] || [ "$mode" = "ready-empty" ]; then continue; fi
  if [ "$mode" = "ready-text" ]; then
    printf '%s\\n' "{\\"event\\":\\"step_update\\",\\"step_update\\":{\\"step_type\\":\\"agent_response\\",\\"text_delta\\":\\"live-$n \\"}}"
    continue
  fi
  if [ "$mode" = "slow" ]; then sleep 2; fi
  printf '%s\\n' "{\\"event\\":\\"step_update\\",\\"step_update\\":{\\"step_type\\":\\"agent_response\\",\\"text_delta\\":\\"live-$n \\"}}"
  text=$(cat "$dir/response" 2>/dev/null || echo "turn-response")
  status=$(cat "$dir/status" 2>/dev/null || echo SUCCESS)
  if [ -n "$resume" ]; then cid="$resume"; else cid="conv-$n"; fi
  printf '%s\\n' "{\\"event\\":\\"result\\",\\"result\\":{\\"status\\":\\"$status\\",\\"response\\":\\"$text\\",\\"conversation_id\\":\\"$cid\\"}}"
done
`,
  );
  await chmod(path.join(bin, "agy"), 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
  const controls: FakeControls = {
    bin,
    setMode: (mode) => writeFile(path.join(bin, "mode"), mode),
    setResponse: (text) => writeFile(path.join(bin, "response"), text),
    setStatus: (status) => writeFile(path.join(bin, "status"), status),
    setStartupDelay: (seconds) => writeFile(path.join(bin, "startup-delay"), seconds),
    spawnCount: async () => Number(await readFile(path.join(bin, "spawns"), "utf8").catch(() => "0")),
  };
  try {
    return await fn(controls);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
}

const drivers: AgyProviderDriver[] = [];
afterEach(async () => {
  while (drivers.length > 0) await drivers.pop()!.close();
});

function track(driver: AgyProviderDriver): AgyProviderDriver {
  drivers.push(driver);
  return driver;
}

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "pi-agy-driver-dir-"));
}

function expectDone(end: DriverTurnEnd): ProviderDriverOutcome {
  assert.equal(end.kind, "done");
  if (end.kind !== "done") throw new Error("expected done");
  return end.outcome;
}

it("writes prompt text as one agy user frame without changing its bytes", async () => {
  await withPersistentFakeAgy(async ({ bin, setMode }) => {
    await setMode("record-input");
    const driver = track(new AgyProviderDriver());
    const dir = await tempDir();
    const prompt = '/help\n雪 🦊 "literal"';
    const result = await driver.turn({ ...profile, dir }, turnOptions({ prompt }));
    assert.equal(result.kind, "done");
    const lines = (await readFile(path.join(bin, "input.ndjson"), "utf8")).trimEnd().split("\n");
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]!), { event: "user", message: { role: "user", content: prompt } });
  });
});

it("uses a buffered terminal result even when the input pipe is already closed", async () => {
  await withTimingFakeAgy({
    onSpawn: (_args, child) => {
      const stdin = new PassThrough();
      stdin.destroy();
      Object.assign(child, { stdin });
    },
    taskOutput: '{"event":"result","result":{"status":"SUCCESS","response":"buffered"}}\n',
  }, async () => {
    const driver = track(new AgyProviderDriver());
    const result = await awaitWithWatchdog(driver.turn(profile, turnOptions()), "buffered terminal result");
    assert.equal(expectDone(result).text, "buffered");
    await driver.close();
  });
});

it("does not carry a truncated UTF-8 character into the replacement worker", async () => {
  let first = true;
  await withTimingFakeAgy({
    onSpawn: (args, child) => {
      if (!args.includes("--input-format")) return;
      Object.assign(child, { stdin: new PassThrough() });
      queueMicrotask(() => {
        if (first) {
          first = false;
          child.stdout.write(Buffer.from([0xe2]));
          child.close(3);
        } else {
          child.stdout.write('{"event":"result","result":{"status":"SUCCESS","response":"replacement"}}\n');
          child.close();
        }
      });
    },
  }, async () => {
    const driver = track(new AgyProviderDriver());
    await assert.rejects(awaitWithWatchdog(driver.turn(profile, turnOptions()), "first worker exit"), /exited mid-turn/);
    const result = await awaitWithWatchdog(driver.turn(profile, turnOptions()), "replacement worker result");
    assert.equal(expectDone(result).text, "replacement");
  });
});

describe("provider cancelled resume settlement", () => {
  it("rejects an empty pre-aborted resume promptly", async () => {
    await withPersistentFakeAgy(async (controls) => {
      await controls.setMode("ready-empty");
      const driver = track(new AgyProviderDriver());
      const dir = await tempDir();
      let ready!: () => void;
      const readySignal = new Promise<void>((resolve) => { ready = resolve; });
      const pending = driver.turn(
        { ...profile, dir },
        turnOptions({ onActivity: (label: string) => label === "agy: session started (fake)" && ready() }),
      );
      void pending.catch(() => undefined);
      await awaitWithWatchdog(readySignal, "empty resume readiness");
      assert.equal(driver.notifyPark({ callId: "empty", toolName: "read", args: {} }), true);
      const parked = await pending;
      assert.equal(parked.kind, "parked");
      const resumed = driver.continueTurn({ signal: AbortSignal.abort(), timeoutMs: 100 });
      await assert.rejects(awaitWithWatchdog(resumed, "empty pre-aborted resume"), /cancelled/);
    });
  });

  it("ignores an obsolete previous-phase signal after rebinding", async () => {
    await withPersistentFakeAgy(async (controls) => {
      await controls.setMode("ready-text");
      const driver = track(new AgyProviderDriver());
      const dir = await tempDir();
      const oldSignal = new AbortController();
      let firstText!: () => void;
      const firstReady = new Promise<void>((resolve) => { firstText = resolve; });
      const pending = driver.turn(
        { ...profile, dir },
        turnOptions({ signal: oldSignal.signal, onText: () => firstText() }),
      );
      void pending.catch(() => undefined);
      await awaitWithWatchdog(firstReady, "initial text readiness");
      assert.equal(driver.notifyPark({ callId: "stale", toolName: "read", args: {} }), true);
      await pending;
      const newSignal = new AbortController();
      const resumed = driver.continueTurn({ signal: newSignal.signal });
      oldSignal.abort();
      assert.equal(driver.snapshot().state, "running");
      newSignal.abort();
      const end = await awaitWithWatchdog(resumed, "rebinding cancellation");
      assert.equal(expectDone(end).aborted, true);
    });
  });

  it("settles partial text for a pre-aborted resume and keeps later turns usable", async () => {
    await withPersistentFakeAgy(async (controls) => {
      await controls.setMode("ready-text");
      const driver = track(new AgyProviderDriver());
      const dir = await tempDir();
      let textReady!: () => void;
      const text = new Promise<void>((resolve) => { textReady = resolve; });
      const pending = driver.turn(
        { ...profile, dir },
        turnOptions({ onText: () => textReady() }),
      );
      void pending.catch(() => undefined);
      await awaitWithWatchdog(text, "partial resume text readiness");
      assert.equal(driver.notifyPark({ callId: "partial", toolName: "read", args: {} }), true);
      await pending;
      const resumed = driver.continueTurn({ signal: AbortSignal.abort(), timeoutMs: 100 });
      const partial = await awaitWithWatchdog(resumed, "partial pre-aborted resume");
      assert.equal(partial.kind, "done");
      if (partial.kind !== "done") throw new Error("expected partial completion");
      assert.equal(partial.outcome.aborted, true);
      assert.equal(partial.outcome.text, "live-1 ");
      await controls.setMode("normal");
      const next = await awaitWithWatchdog(driver.turn({ ...profile, dir }, turnOptions()), "post-cancel fresh turn");
      const nextOutcome = expectDone(next);
      assert.equal(nextOutcome.text, "turn-response");
      const nextConversationId = nextOutcome.conversationId;
      const nextPid = driver.snapshot().pid;
      assert.equal(driver.snapshot().state, "idle");
      assert.ok(nextPid !== undefined);
      assert.equal(await controls.spawnCount(), 2);
      await awaitWithWatchdog(new Promise<void>((resolve) => nativeSetTimeout(resolve, 150)), "cancelled resume late-timeout observation", 500);
      assert.equal(driver.snapshot().state, "idle");
      assert.equal(driver.snapshot().pid, nextPid);
      const reused = await awaitWithWatchdog(
        driver.turn({ ...profile, dir }, turnOptions({ resumeConversationId: nextConversationId })),
        "bound conversation reuse after late timeout",
      );
      assert.equal(expectDone(reused).text, "turn-response");
      assert.equal(await controls.spawnCount(), 2);
    });
  });
});

describe("persistent provider driver", () => {
  it("reuses one process when resuming the bound conversation", async () => {
    await withPersistentFakeAgy(async (controls) => {
      const driver = track(new AgyProviderDriver());
      const dir = await tempDir();
      const first = await driver.turn({ ...profile, dir }, turnOptions({ prompt: "one" }));
      assert.deepEqual([expectDone(first).text, expectDone(first).conversationId], ["turn-response", "conv-1"]);
      assert.equal(driver.snapshot().boundConversationId, "conv-1");
      const second = await driver.turn(
        { ...profile, dir },
        turnOptions({ prompt: "two", resumeConversationId: "conv-1" }),
      );
      assert.equal(expectDone(second).text, "turn-response");
      // Same process continues natively; the script fake numbers the
      // continuation conv-2 (a real agy would keep conv-1).
      assert.equal(expectDone(second).conversationId, "conv-2");
      assert.equal(await controls.spawnCount(), 1);
      const snapshot = driver.snapshot();
      assert.equal(snapshot.stats.spawns, 1);
      assert.equal(snapshot.stats.turns, 2);
      assert.equal(snapshot.stats.reuses, 1);
    });
  });

  it("starts a new process for a fresh turn after a bound conversation", async () => {
    await withPersistentFakeAgy(async (controls) => {
      const driver = track(new AgyProviderDriver());
      const dir = await tempDir();
      await driver.turn({ ...profile, dir }, turnOptions({ prompt: "one" }));
      // A fresh turn must not inherit the previous agy-side conversation.
      await driver.turn({ ...profile, dir }, turnOptions({ prompt: "two" }));
      assert.equal(await controls.spawnCount(), 2);
      assert.equal(driver.snapshot().stats.lastRecycleReason, "conversation-changed");
    });
  });

  it("recycles when the model changes", async () => {
    await withPersistentFakeAgy(async (controls) => {
      const driver = track(new AgyProviderDriver());
      const dir = await tempDir();
      await driver.turn({ ...profile, dir }, turnOptions());
      await driver.turn({ ...profile, dir, fullModel: "claude-sonnet-4-6", effort: undefined }, turnOptions());
      assert.equal(await controls.spawnCount(), 2);
      assert.equal(driver.snapshot().stats.lastRecycleReason, "model-changed");
    });
  });

  it("recycles when the requested conversation changes, reuses when it matches", async () => {
    await withPersistentFakeAgy(async (controls) => {
      const driver = track(new AgyProviderDriver());
      const dir = await tempDir();
      await driver.turn({ ...profile, dir }, turnOptions({ resumeConversationId: "conv-9" }));
      assert.equal(driver.snapshot().boundConversationId, "conv-9");
      await driver.turn({ ...profile, dir }, turnOptions({ resumeConversationId: "conv-9" }));
      assert.equal(await controls.spawnCount(), 1);
      await driver.turn({ ...profile, dir }, turnOptions({ resumeConversationId: "conv-other" }));
      assert.equal(await controls.spawnCount(), 2);
      assert.equal(driver.snapshot().stats.lastRecycleReason, "conversation-changed");
    });
  });

  it("serializes concurrent turns in order", async () => {
    await withPersistentFakeAgy(async (controls) => {
      const driver = track(new AgyProviderDriver());
      const dir = await tempDir();
      const [first, second] = await Promise.all([
        driver.turn({ ...profile, dir }, turnOptions({ prompt: "first" })),
        driver.turn({ ...profile, dir }, turnOptions({ prompt: "second", resumeConversationId: "conv-1" })),
      ]);
      assert.equal(expectDone(first).conversationId, "conv-1");
      assert.equal(expectDone(second).conversationId, "conv-2");
      assert.equal(await controls.spawnCount(), 1);
    });
  });

  it("close() rejects the active turn and queued turns", async () => {
    await withPersistentFakeAgy(async (controls) => {
      await controls.setMode("hang");
      const driver = track(new AgyProviderDriver());
      const dir = await tempDir();
      const hanging = driver.turn({ ...profile, dir }, turnOptions({ prompt: "stuck" }));
      const queued = driver.turn({ ...profile, dir }, turnOptions({ prompt: "queued" }));
      await new Promise((resolve) => setTimeout(resolve, 200));
      await driver.close();
      await assert.rejects(hanging, /driver was closed/);
      await assert.rejects(queued, /driver was closed/);
      assert.equal(driver.snapshot().state, "dead");
    });
  });

  it("treats an empty terminal response with denied actions as a failure", async () => {
    const bin = await mkdtemp(path.join(os.tmpdir(), "pi-agy-denied-bin-"));
    await writeFile(
      path.join(bin, "agy"),
      `#!/usr/bin/env bash
set -eu
printf '%s\n' '{"event":"init","init":{"model":"fake"}}'
while IFS= read -r _line; do
  printf '%s\n' '{"event":"result","result":{"status":"SUCCESS","response":"","denied_actions":[{"action":"write"}],"conversation_id":"conv-denied"}}'
done
`,
    );
    await chmod(path.join(bin, "agy"), 0o755);
    const originalPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
    try {
      const driver = track(new AgyProviderDriver());
      const dir = await tempDir();
      // The envelope is complete (`response` is a string), so a completeness
      // check treated this as a successful empty turn while agy had denied
      // every action.
      await assert.rejects(
        driver.turn({ ...profile, dir }, turnOptions()),
        /denied all actions for this turn/,
      );
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

  it("streams live text deltas during the turn", async () => {
    await withPersistentFakeAgy(async () => {
      const driver = track(new AgyProviderDriver());
      const dir = await tempDir();
      const seen: string[] = [];
      const outcome = await driver.turn(
        { ...profile, dir },
        turnOptions({ onText: (delta: string) => seen.push(delta) }),
      );
      // Live agent_response deltas stream first; the terminal response stays
      // authoritative for the final text.
      assert.deepEqual(seen, ["live-1 "]);
      assert.equal(expectDone(outcome).text, "turn-response");
    });
  });

  it("caps an oversized authoritative terminal response", async () => {
    await withPersistentFakeAgy(async (controls) => {
      await controls.setResponse("x".repeat(512_001));
      const driver = track(new AgyProviderDriver());
      const outcome = expectDone(await driver.turn({ ...profile, dir: await tempDir() }, turnOptions()));
      assert.equal(outcome.text.length, 512_000);
      assert.equal(outcome.truncated, true);
    });
  });

  it("abort kills the child and the next turn respawns", async () => {
    await withPersistentFakeAgy(async (controls) => {
      await controls.setMode("hang");
      // Delay launch enough to prove a wall-clock abort can precede the fake's
      // spawn counter; cancellation is gated on the driver's init activity.
      await controls.setStartupDelay("0.6");
      const driver = track(new AgyProviderDriver());
      const dir = await tempDir();
      const controller = new AbortController();
      let initReady!: () => void;
      const init = new Promise<void>((resolve) => { initReady = resolve; });
      try {
        const pending = driver.turn(
          { ...profile, dir },
          turnOptions({
            signal: controller.signal,
            onActivity: (label: string) => {
              if (label === "agy: session started (fake)") initReady();
            },
          }),
        );
        // Attach rejection handling before waiting for readiness so an early
        // driver failure cannot become an unhandled rejection.
        const cancelled = assert.rejects(pending, /cancelled/);
        await awaitWithWatchdog(init, "driver init readiness", 5_000);
        controller.abort();
        await cancelled;
        await controls.setMode("normal");
        const next = await driver.turn({ ...profile, dir }, turnOptions());
        assert.equal(expectDone(next).text, "turn-response");
        assert.equal(await controls.spawnCount(), 2);
      } finally {
        controller.abort();
        await driver.close();
      }
    });
  });

  it("timeout kills a hung turn with a clear error", async () => {
    await withPersistentFakeAgy(async (controls) => {
      await controls.setMode("hang");
      const driver = track(new AgyProviderDriver({ idleMs: 60_000 }));
      const dir = await tempDir();
      await assert.rejects(
        driver.turn({ ...profile, dir }, turnOptions({ timeoutMs: 400 })),
        /timed out/,
      );
      assert.equal(driver.snapshot().state, "dead");
    });
  });

  it("fails a quiet phase on silence instead of waiting for the ceiling", async () => {
    await withPersistentFakeAgy(async (controls) => {
      // Emits its init line, then nothing: the shape of a wedged child.
      await controls.setMode("hang");
      const driver = track(new AgyProviderDriver({ inactivityMs: 150 }));
      const dir = await tempDir();
      const started = Date.now();
      await assert.rejects(
        driver.turn({ ...profile, dir }, turnOptions({ timeoutMs: 30_000 })),
        /went quiet for 150ms with no stream activity/,
      );
      assert.ok(Date.now() - started < 5_000, "silence must fail long before the ceiling");
      assert.equal(driver.snapshot().state, "dead");
    });
  });

  it("keeps a phase alive while stream activity keeps arriving", async () => {
    await withTimingFakeAgy(
      { onSpawn: (_args, child) => { Object.assign(child, { stdin: new PassThrough() }); } },
      async (children) => {
        // Wide margin on purpose: a 4x scheduler stall must not turn a tick
        // into the silence this test is proving is tolerated.
        const driver = track(new AgyProviderDriver({ inactivityMs: 400 }));
        const pending = driver.turn(profile, turnOptions({ timeoutMs: 30_000 }));
        await Promise.resolve();
        const child = [...children][0]!;
        child.stdout.write('{"event":"init","init":{"model":"fake"}}\n');
        // Each tick lands inside the silence window, so a watchdog that never
        // re-armed would already have killed this turn.
        for (let i = 0; i < 6; i++) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          assert.equal(driver.snapshot().state, "running");
          child.stdout.write(
            '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"tick"}}\n',
          );
        }
        child.stdout.write(
          '{"event":"result","result":{"status":"SUCCESS","response":"kept alive"}}\n',
        );
        const end = expectDone(await awaitWithWatchdog(pending, "activity-kept turn"));
        assert.match(end.text, /kept alive/);
      },
    );
  });

  it("a crashing child fails the turn instead of hanging", async () => {
    await withPersistentFakeAgy(async (controls) => {
      await controls.setMode("crash");
      const driver = track(new AgyProviderDriver());
      const dir = await tempDir();
      await assert.rejects(driver.turn({ ...profile, dir }, turnOptions()), /crashed|exited mid-turn/);
      assert.equal(driver.snapshot().state, "dead");
    });
  });

  it("rejects terminal failure envelopes", async () => {
    await withPersistentFakeAgy(async (controls) => {
      await controls.setStatus("FAILED");
      const driver = track(new AgyProviderDriver());
      const dir = await tempDir();
      await assert.rejects(driver.turn({ ...profile, dir }, turnOptions()), /FAILED/);
    });
  });

  it("suspends on park and resumes with rebound callbacks", async () => {
    await withPersistentFakeAgy(async (controls) => {
      await controls.setMode("slow");
      const driver = track(new AgyProviderDriver());
      const dir = await tempDir();
      const seen: string[] = [];
      const pending = driver.turn(
        { ...profile, dir },
        turnOptions({ onText: (delta: string) => seen.push(`a:${delta}`) }),
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(driver.notifyPark({ callId: "c1", toolName: "read", args: {} }), true);
      const parked = await pending;
      assert.equal(parked.kind, "parked");
      if (parked.kind !== "parked") throw new Error("expected parked");
      assert.equal(parked.park.callId, "c1");
      // Second park while suspended is refused.
      assert.equal(driver.notifyPark({ callId: "c2", toolName: "read", args: {} }), false);
      // Resume rebinds callbacks to the new turn: deltas after the park
      // reach the new consumer, not the dead stream.
      const resumed = driver.continueTurn({ onText: (delta: string) => seen.push(`b:${delta}`) });
      const end = await resumed;
      assert.equal(end.kind, "done");
      assert.deepEqual(seen, ["b:live-1 "]);
      if (end.kind !== "done") throw new Error("expected done");
      assert.equal(end.outcome.text, "turn-response");
    });
  });

  it("refuses fresh turns while suspended", async () => {
    await withPersistentFakeAgy(async (controls) => {
      await controls.setMode("hang");
      const driver = track(new AgyProviderDriver());
      const dir = await tempDir();
      const pending = driver.turn({ ...profile, dir }, turnOptions());
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(driver.notifyPark({ callId: "c1", toolName: "read", args: {} }), true);
      await pending;
      await assert.rejects(
        driver.turn({ ...profile, dir }, turnOptions()),
        /suspended awaiting Pi tools/,
      );
      driver.cancelSuspended("test over");
      await controls.setMode("normal");
    });
  });

  it("recycles when the bridged tool catalog changes", async () => {
    await withPersistentFakeAgy(async (controls) => {
      const driver = track(new AgyProviderDriver());
      const dir = await tempDir();
      await driver.turn({ ...profile, dir, bridgeDir: "/tmp/bridge-a" }, turnOptions());
      await driver.turn({ ...profile, dir, bridgeDir: "/tmp/bridge-a", bridgeTools: "n2-h9" }, turnOptions());
      assert.equal(await controls.spawnCount(), 2);
      assert.equal(driver.snapshot().stats.lastRecycleReason, "tools-changed");
    });
  });

  it("reaps idle processes", async () => {
    await withPersistentFakeAgy(async (controls) => {
      const driver = track(new AgyProviderDriver({ idleMs: 150 }));
      const dir = await tempDir();
      await driver.turn({ ...profile, dir }, turnOptions());
      assert.equal(driver.snapshot().state, "idle");
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.equal(driver.snapshot().state, "dead");
      await driver.turn({ ...profile, dir }, turnOptions());
      assert.equal(await controls.spawnCount(), 2);
    });
  });

  it("does not cancel the active turn on behalf of a queued owner", async () => {
    await withTimingFakeAgy({ onSpawn: (_args, child) => { Object.assign(child, { stdin: new PassThrough() }); } }, async (children, signal, trackTurn) => {
      const driver = track(new AgyProviderDriver());
      const running = trackTurn(driver.turn(profile, turnOptions({ owner: Symbol(), signal })));
      await Promise.resolve();
      const [child] = children;
      assert.ok(child);
      const owner = Symbol();
      const controller = new AbortController();
      const queued = trackTurn(driver.turn(profile, turnOptions({ owner, signal: controller.signal })));
      const queuedRejected = assert.rejects(queued, /turn was cancelled/);
      driver.cancelSuspended("bridge reset", owner);
      controller.abort();
      assert.equal(child.killRequested, false);
      child.stdout.write('{"event":"result","result":{"status":"SUCCESS","response":"kept running"}}\n');
      const result = await awaitWithWatchdog(running, "unrelated active turn completes");
      assert.equal(result.kind, "done");
      if (result.kind === "done") assert.equal(result.outcome.text, "kept running");
      await awaitWithWatchdog(queuedRejected, "retired queued turn is cancelled");
      assert.equal(driver.snapshot().stats.turns, 1);
    });
  });

  it("micro-batches parallel parks into one parked phase", async () => {
    await withTimingFakeAgy({ onSpawn: (_args, child) => { Object.assign(child, { stdin: new PassThrough() }); } }, async () => {
      const driver = track(new AgyProviderDriver({ parkBatchMs: 15 }));
      const pending = driver.turn(profile, turnOptions({ timeoutMs: 1000 }));
      await Promise.resolve();
      assert.equal(driver.notifyPark({ callId: "p1", toolName: "read", args: { path: "a" } }), true);
      assert.equal(driver.notifyPark({ callId: "p2", toolName: "read", args: { path: "b" } }), true);
      assert.equal(driver.notifyPark({ callId: "p3", toolName: "grep", args: { q: "x" } }), true);
      const parked = await awaitWithWatchdog(pending, "batched parks");
      assert.equal(parked.kind, "parked");
      if (parked.kind !== "parked") throw new Error("expected parked");
      assert.equal(parked.park.callId, "p1");
      assert.deepEqual(parked.parks.map((p) => p.callId), ["p1", "p2", "p3"]);
      // Once suspended after flush, a late park is still refused.
      assert.equal(driver.notifyPark({ callId: "p4", toolName: "read", args: {} }), false);
    });
  });

  it("forwards thinking deltas separately from activity and passes --settings when configured", async () => {
    let seenArgs: readonly string[] = [];
    await withTimingFakeAgy({
      onSpawn: (args, child) => {
        seenArgs = args;
        Object.assign(child, { stdin: new PassThrough() });
      },
    }, async (children) => {
      const driver = track(new AgyProviderDriver());
      const thinking: string[] = [];
      const activity: string[] = [];
      const settingsJson = JSON.stringify({ permissions: { deny: ["command(*)"], allow: ["mcp(*)"] } });
      const pending = driver.turn(
        { ...profile, settingsJson },
        turnOptions({
          onThinking: (delta: string) => thinking.push(delta),
          onActivity: (label: string) => activity.push(label),
        }),
      );
      await Promise.resolve();
      const child = [...children][0];
      child.stdout.write(JSON.stringify({ event: "init", init: { model: "fake" } }) + "\n");
      child.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_type: "thinking", text_delta: "plan " } }) + "\n");
      child.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", thinking_delta: "more", text_delta: "hi" } }) + "\n");
      child.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "hi" } }) + "\n");
      const end = await awaitWithWatchdog(pending, "thinking separation");
      assert.equal(expectDone(end).text, "hi");
      assert.deepEqual(thinking, ["plan ", "more"]);
      assert.ok(activity.includes("agy: session started (fake)"));
      const idx = seenArgs.indexOf("--settings");
      assert.ok(idx !== -1 && seenArgs[idx + 1] === settingsJson);
    });
  });

  it("orphans pending micro-batch parks on abort during parkBatchMs and recycles on settings-changed", async () => {
    await withTimingFakeAgy({ onSpawn: (_args, child) => { Object.assign(child, { stdin: new PassThrough() }); } }, async (children) => {
      const driver = track(new AgyProviderDriver({ parkBatchMs: 50 }));
      let orphans = 0;
      driver.onParksOrphaned = () => { orphans++; };
      const controller = new AbortController();
      const pending = driver.turn(profile, turnOptions({ signal: controller.signal, timeoutMs: 1000 }));
      await Promise.resolve();
      assert.equal(driver.notifyPark({ callId: "pending-1", toolName: "read", args: {} }), true);
      controller.abort();
      await assert.rejects(awaitWithWatchdog(pending, "aborted during batch window"), /cancelled/);
      assert.equal(orphans, 1);

      const t1 = driver.turn({ ...profile, settingsJson: '{"permissions":{"deny":["command(*)"]}}' }, turnOptions());
      await Promise.resolve();
      const child1 = [...children][children.size - 1];
      child1.stdout.write('{"event":"result","result":{"status":"SUCCESS","response":"r1","conversation_id":"c1"}}\n');
      assert.equal(expectDone(await awaitWithWatchdog(t1, "settings first")).text, "r1");

      const t2 = driver.turn(
        { ...profile, settingsJson: '{"permissions":{"deny":["command(*)","write_file(*)"]}}' },
        turnOptions({ resumeConversationId: "c1" }),
      );
      await Promise.resolve();
      const child2 = [...children][children.size - 1];
      child2.stdout.write('{"event":"result","result":{"status":"SUCCESS","response":"r2","conversation_id":"c1"}}\n');
      assert.equal(expectDone(await awaitWithWatchdog(t2, "settings second")).text, "r2");
      assert.equal(driver.snapshot().stats.lastRecycleReason, "settings-changed");
    });
  });
});

// Deterministic driver probes: no real process, pid, credentials, or inference.
describe("parked turn ownership and abandonment", () => {
  for (const differentProfile of [false, true]) {
    it(`rejects fresh turns during resumed running (different profile: ${differentProfile})`, { timeout: 5000 }, async () => {
      await withTimingFakeAgy({ onSpawn: (_args, child) => { Object.assign(child, { stdin: new PassThrough() }); } }, async (children) => {
        const driver = track(new AgyProviderDriver());
        const first = driver.turn(profile, turnOptions({ timeoutMs: 500 }));
        await Promise.resolve();
        const child = [...children][0];
        assert.equal(driver.notifyPark({ callId: "a", toolName: "read", args: {} }), true);
        await awaitWithWatchdog(first, "first parked phase");
        const resumed = driver.continueTurn();
        void resumed.catch(() => undefined);
        const competing = driver.turn(differentProfile ? { ...profile, fullModel: "other" } : profile, turnOptions({ timeoutMs: 500 }));
        // Observe the rejection without leaving an unhandled promise on failure.
        const rejected = assert.rejects(awaitWithWatchdog(competing, "competing turn", 100), /another agy turn/);
        void rejected.catch(() => undefined);
        await Promise.resolve();
        await Promise.resolve();
        child.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "owned A" } }) + "\n");
        await rejected;
        assert.equal(expectDone(await awaitWithWatchdog(resumed, "original resume")).text, "owned A");
      });
    });
  }

  for (const status of ["SUCCESS", "FAILED"]) {
    it(`retains parked terminal ${status} for exactly one continuation`, { timeout: 5000 }, async () => {
      await withTimingFakeAgy({ onSpawn: (_args, child) => { Object.assign(child, { stdin: new PassThrough() }); } }, async (children) => {
        const driver = track(new AgyProviderDriver());
        let orphans = 0;
        driver.onParksOrphaned = () => { orphans++; };
        const first = driver.turn(profile, turnOptions({ timeoutMs: 500 }));
        await Promise.resolve();
        const child = [...children][0];
        driver.notifyPark({ callId: "a", toolName: "read", args: {} });
        await awaitWithWatchdog(first, "first parked phase");
        child.stdout.write(JSON.stringify({ event: "result", result: { status, response: "authoritative", error: "failure" } }) + "\n");
        // Child close after a terminal envelope must not orphan its owned result.
        child.close();
        await assert.rejects(awaitWithWatchdog(driver.turn(profile, turnOptions({ timeoutMs: 500 })), "pending terminal ownership", 100), /another agy turn/);
        const resumed = Promise.resolve().then(() => driver.continueTurn({ signal: AbortSignal.abort() }));
        if (status === "SUCCESS") assert.equal(expectDone(await awaitWithWatchdog(resumed, "retained driver result")).text, "authoritative");
        else await assert.rejects(awaitWithWatchdog(resumed, "retained failure"), /FAILED/);
        assert.equal(orphans, 0);
        assert.throws(() => driver.continueTurn(), /no suspended turn/);
      });
    });
  }

  for (const subsequent of [false, true]) {
    for (const failure of ["abort", "close", "error", "cancel", "shutdown"]) {
      it(`orphans ${subsequent ? "subsequent" : "first"} park exactly once on ${failure}`, { timeout: 5000 }, async () => {
        await withTimingFakeAgy({ onSpawn: (_args, child) => { Object.assign(child, { stdin: new PassThrough() }); } }, async (children) => {
          const driver = track(new AgyProviderDriver());
          let orphans = 0;
          driver.onParksOrphaned = () => { orphans++; };
          const old = new AbortController();
          const current = new AbortController();
          const first = driver.turn(profile, turnOptions({ signal: old.signal, timeoutMs: 20 }));
          await Promise.resolve();
          const child = [...children][0];
          child.stdout.write('{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"partial"}}\n');
          driver.notifyPark({ callId: "a", toolName: "read", args: {} });
          await awaitWithWatchdog(first, "first parked phase");
          if (subsequent) {
            const next = driver.continueTurn({ signal: current.signal, timeoutMs: 20 });
            driver.notifyPark({ callId: "b", toolName: "read", args: {} });
            await awaitWithWatchdog(next, "next driver phase");
            old.abort();
            assert.equal(orphans, 0);
          }
          if (failure === "abort") (subsequent ? current : old).abort();
          if (failure === "close") child.close(3);
          if (failure === "error") child.emit("error", new Error("fake failure"));
          if (failure === "cancel") driver.cancelSuspended("cancelled");
          if (failure === "shutdown") await driver.close();
          assert.equal(orphans, 1);
          assert.throws(() => driver.continueTurn(), /no suspended turn|closed/);
          driver.cancelSuspended("again");
          if (failure !== "shutdown") {
            const next = driver.turn(profile, turnOptions({ timeoutMs: 500 }));
            await Promise.resolve();
            old.abort(); current.abort();
            await new Promise((resolve) => nativeSetTimeout(resolve, 35));
            const fresh = [...children].find((item) => item !== child)!;
            assert.equal(fresh.killRequested, false);
            fresh.stdout.write('{"event":"result","result":{"status":"SUCCESS","response":"later"}}\n');
            assert.equal(expectDone(await awaitWithWatchdog(next, "later driver turn")).text, "later");
          }
          await driver.close();
          assert.equal(orphans, 1);
        });
      });
    }
  }
});


describe("pending terminal abandonment deadline", () => {
  for (const status of ["SUCCESS", "FAILED"]) {
    for (const reason of ["deadline", "close"]) {
      it(`releases unconsumed ${status} on ${reason} exactly once`, { timeout: 5000 }, async () => {
        let expire!: () => void;
        let deadlineHandle: unknown;
        let deadlineCleared = false;
        const clearStub = mock.method(globalThis, "clearTimeout", ((handle: ReturnType<typeof setTimeout>) => {
          if (handle === deadlineHandle) deadlineCleared = true;
          nativeClearTimeout(handle);
        }) as typeof clearTimeout);
        // Capture only the suspension deadline; invoke it deterministically.
        // Keep its real handle so production cleanup still clears a real timer.
        const timerStub = mock.method(globalThis, "setTimeout", ((callback: () => void, ms?: number, ...args: unknown[]) => {
          const handle = nativeSetTimeout(callback, ms, ...args);
          if (ms === SUSPENDED_TURN_MAX_MS) {
            deadlineHandle = handle;
            expire = () => { nativeClearTimeout(handle); callback(); };
          }
          return handle;
        }) as typeof setTimeout);
        try {
          await withTimingFakeAgy({ onSpawn: (_args, child) => { Object.assign(child, { stdin: new PassThrough() }); } }, async (children) => {
            const driver = track(new AgyProviderDriver());
            let orphans = 0;
            driver.onParksOrphaned = () => { orphans++; };
            const first = driver.turn(profile, turnOptions({ timeoutMs: 500 }));
            await Promise.resolve();
            const child = [...children][0];
            driver.notifyPark({ callId: "a", toolName: "read", args: {} });
            await awaitWithWatchdog(first, "first parked phase");
            child.stdout.write(JSON.stringify({ event: "result", result: { status, response: "owned" } }) + "\n");
            assert.equal(orphans, 0);
            assert.equal(deadlineCleared, false, "pending terminal must retain its abandonment deadline");
            if (reason === "close") await driver.close();
            else expire();
            assert.equal(orphans, 1);
            assert.throws(() => driver.continueTurn(), /no suspended turn|closed/);
            if (reason === "deadline") {
              const next = driver.turn(profile, turnOptions({ timeoutMs: 500 }));
              await Promise.resolve();
              const fresh = [...children].find((item) => item !== child)!;
              expire(); // An already queued obsolete deadline cannot kill its successor.
              assert.equal(fresh.killRequested, false);
              fresh.stdout.write('{"event":"result","result":{"status":"SUCCESS","response":"next"}}\n');
              await awaitWithWatchdog(next, "next driver phase");
            }
            await driver.close();
            assert.equal(orphans, 1);
          });
        } finally {
          timerStub.mock.restore();
          clearStub.mock.restore();
        }
      });
    }
  }
});


describe("retained terminal consumption reuse", () => {
  for (const status of ["SUCCESS", "FAILED"]) {
    it(`clears the old deadline and reuses the live child after ${status}`, { timeout: 5000 }, async () => {
      let obsoleteDeadline!: () => void;
      let deadlineHandle: unknown;
      let deadlineCleared = false;
      const clearStub = mock.method(globalThis, "clearTimeout", ((handle: ReturnType<typeof setTimeout>) => {
        if (handle === deadlineHandle) deadlineCleared = true;
        nativeClearTimeout(handle);
      }) as typeof clearTimeout);
      const timerStub = mock.method(globalThis, "setTimeout", ((callback: () => void, ms?: number, ...args: unknown[]) => {
        const handle = nativeSetTimeout(callback, ms, ...args);
        if (ms === SUSPENDED_TURN_MAX_MS) { obsoleteDeadline = callback; deadlineHandle = handle; }
        return handle;
      }) as typeof setTimeout);
      try {
        await withTimingFakeAgy({ onSpawn: (_args, child) => { Object.assign(child, { stdin: new PassThrough() }); } }, async (children) => {
          const driver = track(new AgyProviderDriver());
          let orphans = 0;
          driver.onParksOrphaned = () => { orphans++; };
          const oldSignal = new AbortController();
          const first = driver.turn(profile, turnOptions({ signal: oldSignal.signal }));
          await Promise.resolve();
          const child = [...children][0];
          driver.notifyPark({ callId: "a", toolName: "read", args: {} });
          await awaitWithWatchdog(first, "reuse first park");
          child.stdout.write(JSON.stringify({ event: "result", result: { status, response: "terminal A",
            ...(status === "SUCCESS" ? { conversation_id: "owned-conversation" } : {}),
          } }) + "\n");
          const consumed = Promise.resolve().then(() => driver.continueTurn());
          if (status === "SUCCESS") assert.equal(expectDone(await awaitWithWatchdog(consumed, "reuse terminal")).text, "terminal A");
          else await assert.rejects(awaitWithWatchdog(consumed, "reuse error"), /FAILED/);
          assert.equal(deadlineCleared, true, "terminal consumption clears its abandonment timer");
          const next = driver.turn(profile, turnOptions({ resumeConversationId: status === "SUCCESS" ? "owned-conversation" : undefined }));
          await Promise.resolve();
          obsoleteDeadline();
          oldSignal.abort();
          assert.equal(child.killRequested, false);
          assert.equal(driver.snapshot().stats.spawns, 1);
          assert.equal(driver.snapshot().stats.reuses, 1);
          child.stdout.write('{"event":"result","result":{"status":"SUCCESS","response":"terminal B"}}\n');
          assert.equal(expectDone(await awaitWithWatchdog(next, "same live child reuse")).text, "terminal B");
          assert.equal(orphans, 0);
        });
      } finally { timerStub.mock.restore(); clearStub.mock.restore(); }
    });
  }
});

describe("provider quota rejection guidance", () => {
  const hint = /Check \/agy usage.*\/model/;
  const cases = [
    { status: "RESOURCE_EXHAUSTED", error: "", expected: true },
    { status: "ERROR", error: "upstream RESOURCE_EXHAUSTED", expected: true },
    { status: "ERROR", error: "upstream HTTP 429", expected: true },
    { status: "ERROR", error: "Rate limit exceeded", expected: true },
    { status: "ERROR", error: "Quota exceeded for gemini-4-neon-low", expected: true },
    { status: "ERROR", error: "You have exceeded your quota", expected: true },
    { status: "ERROR", error: "insufficient_quota", expected: true },
    { status: "ERROR", error: "upstream QUOTA_EXHAUSTED", expected: true },
    { status: "ERROR", error: "missing file on line 429", expected: false },
    { status: "UNAVAILABLE", error: "upstream unavailable", expected: false },
    { status: "ERROR", error: "authentication required (HTTP 429)", auth: true, expected: false },
    { status: "SUCCESS", error: "", response: "Example HTTP 429 response", expected: false },
  ];
  for (const { status, error, response, auth, expected } of cases) {
    it(`handles ${status}: ${error || response || "no details"} without resubmitting`, async () => {
      let writes = 0;
      await withTimingFakeAgy({
        onSpawn: (_args, child) => {
          const stdin = new PassThrough();
          Object.assign(child, { stdin });
          stdin.on("data", () => {
            writes++;
            const event = { event: "result", result: { status, error, response } };
            queueMicrotask(() => child.stdout.write(`${JSON.stringify(event)}\n`));
          });
        },
      }, async () => {
        const driver = track(new AgyProviderDriver());
        const pending = awaitWithWatchdog(driver.turn(profile, turnOptions()), "provider result");
        if (status === "SUCCESS") {
          assert.equal(expectDone(await pending).text, response);
        } else {
          await assert.rejects(pending, (failure: Error) => {
            if (auth) assert.match(failure.message, /agy is not signed in/);
            else assert.ok(failure.message.includes(`(${status})`));
            if (error) assert.ok(failure.message.includes(error));
            assert.equal(hint.test(failure.message), expected);
            return true;
          });
        }
        assert.equal(writes, 1);
        assert.equal(driver.snapshot().stats.spawns, 1);
      });
    });
  }
});
