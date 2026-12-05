/**
 * Retry policy: which agy failures are retryable, and when a retry is safe.
 *
 * Two separate questions, pinned separately. Classification (`isTransientAgyFailure`)
 * says whether the failure *kind* is worth another attempt; the retry guard in
 * `runWithTransientRetry` decides whether another attempt is *safe* — it is not
 * once agy has reported any work, because replaying a turn that already edited
 * files would repeat a non-idempotent side effect.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { runWithTransientRetry } from "../extensions/lib/execute.js";
import { isTransientAgyFailure } from "../extensions/lib/retry.js";

describe("isTransientAgyFailure", () => {
  it("classifies quota, transport, and server failures as retryable", () => {
    for (const message of [
      "agy exited with code 1:\nrate limit exceeded",
      "RESOURCE_EXHAUSTED (code 429): quota exceeded",
      "resource-exhausted: daily limit",
      "503 overloaded, try again",
      "500 internal error",
      "502 bad gateway",
      "network error: ECONNRESET",
      "fetch failed: socket hang up",
      "connection refused",
      "temporarily unavailable",
      'AGY_ERROR: {"status":"UNKNOWN","code":14,"retryable":true,"error_id":"abc"}',
    ]) {
      assert.equal(isTransientAgyFailure(message), true, message);
    }
  });

  it("keeps cancellations, argument errors, and missing-CLI failures out of the retry path", () => {
    for (const message of [
      "agy was cancelled (timeout)",
      "agy exited with code 2:\nunknown flag",
      "permission denied: cannot write file",
      "Antigravity CLI not found in PATH.",
      "model gemini-9.9-flash is not in the discovered catalog",
    ]) {
      assert.equal(isTransientAgyFailure(message), false, message);
    }
  });

  it("lets agy's structured verdict override text that looks transient", () => {
    // The same 429 text: only the structured diagnosis decides.
    const text = "RESOURCE_EXHAUSTED (code 429): quota exceeded";
    assert.equal(isTransientAgyFailure(`${text}\nAGY_ERROR: {"retryable":false}`), false);
    assert.equal(isTransientAgyFailure(text), true);
  });

  it("lets a structured retryable verdict promote an otherwise unclassified failure", () => {
    const text = "agy exited with code 1:\nupstream returned no content";
    assert.equal(isTransientAgyFailure(text), false);
    assert.equal(isTransientAgyFailure(`${text}\nAGY_ERROR: {"retryable":true}`), true);
  });

  it("only reads a structured verdict from its own line prefix", () => {
    // Prose or tool payloads that merely mention the field are not diagnoses.
    assert.equal(isTransientAgyFailure('tool rejected input {"retryable":true}'), false);
    assert.equal(isTransientAgyFailure('AGY_ERROR: not-json {"retryable":true}'), false);
    assert.equal(isTransientAgyFailure('AGY_ERROR: {"retryable":"true"}'), false);
  });
});

describe("runWithTransientRetry safety guard", () => {
  interface Attempt {
    /** Recorded progress lines, in the order the runner reported them. */
    messages: string[];
  }

  function attemptOf(
    failures: string[],
    options: { stepsBeforeFailure?: boolean } = {},
  ): { runs: number; run: Parameters<typeof runWithTransientRetry>[0] } {
    let runs = 0;
    return {
      get runs() {
        return runs;
      },
      run: async (trackProgress) => {
        const failure = failures[runs];
        runs += 1;
        if (options.stepsBeforeFailure) {
          trackProgress("agy: edit_file src/app.ts", "activity");
        }
        if (failure !== undefined) throw new Error(failure);
        return "ok";
      },
    };
  }

  function progressSink(): Attempt {
    return { messages: [] };
  }

  it("retries a transient failure once when agy reported no work", async () => {
    const tracked = attemptOf(["rate limit exceeded"]);
    const sink = progressSink();
    const result = await runWithTransientRetry(tracked.run, (message) => sink.messages.push(message));
    assert.equal(result, "ok");
    assert.equal(tracked.runs, 2);
    assert.ok(sink.messages.some((message) => message.includes("retrying once")));
  });

  it("refuses to replay a turn that already reported a tool step", async () => {
    const tracked = attemptOf(["rate limit exceeded"], { stepsBeforeFailure: true });
    const sink = progressSink();
    await assert.rejects(
      runWithTransientRetry(tracked.run, (message) => sink.messages.push(message)),
      /rate limit exceeded/,
    );
    // One attempt: replaying would repeat whatever that step already did.
    assert.equal(tracked.runs, 1);
    assert.ok(!sink.messages.some((message) => message.includes("retrying")));
  });

  it("refuses to retry a run that cannot report structured activity", async () => {
    const tracked = attemptOf(["rate limit exceeded"]);
    const sink = progressSink();
    await assert.rejects(
      runWithTransientRetry(tracked.run, (message) => sink.messages.push(message), undefined, {
        structuredActivity: false,
      }),
      /rate limit exceeded/,
    );
    // Absence of step events proves nothing when the run emits none at all.
    assert.equal(tracked.runs, 1);
  });

  it("refuses to retry a timeout, which cannot prove agy stopped working", async () => {
    for (const message of [
      "fetch failed: ETIMEDOUT",
      "agy provider turn timed out",
    ]) {
      const tracked = attemptOf([message]);
      await assert.rejects(runWithTransientRetry(tracked.run), new RegExp(message.slice(0, 12)));
      assert.equal(tracked.runs, 1, message);
    }
  });

  it("does not retry a failure agy itself marks non-retryable", async () => {
    const tracked = attemptOf([
      'RESOURCE_EXHAUSTED (code 429): quota exceeded\nAGY_ERROR: {"retryable":false}',
    ]);
    await assert.rejects(runWithTransientRetry(tracked.run), /RESOURCE_EXHAUSTED/);
    assert.equal(tracked.runs, 1);
  });

  it("labels a quota rejection as a quota refresh and a blip as a plain retry", async () => {
    const quota = progressSink();
    await runWithTransientRetry(attemptOf(["RESOURCE_EXHAUSTED (code 429)"]).run, (message) =>
      quota.messages.push(message),
    );
    assert.ok(
      quota.messages.some((message) => message.includes("refreshing quota and retrying once")),
      quota.messages.join("\n"),
    );

    const blip = progressSink();
    await runWithTransientRetry(attemptOf(["socket hang up"]).run, (message) =>
      blip.messages.push(message),
    );
    assert.ok(
      blip.messages.some((message) => message.includes("transient failure before any work")),
      blip.messages.join("\n"),
    );
  });

  it("gives up after one retry and surfaces the retry's own failure", async () => {
    const tracked = attemptOf(["rate limit exceeded", "rate limit exceeded again"]);
    await assert.rejects(runWithTransientRetry(tracked.run), /rate limit exceeded again/);
    assert.equal(tracked.runs, 2);
  });
});
