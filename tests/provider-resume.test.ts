import assert from "node:assert/strict";
import { it } from "node:test";
import { transcriptFingerprint, type ProviderTranscriptMessage } from "../extensions/lib/provider-prompt.js";
import { anchorForTurn, planProviderResume, transcriptAnchor } from "../extensions/lib/provider-resume.js";

const user: ProviderTranscriptMessage = { role: "user", content: "first" };
const assistant: ProviderTranscriptMessage = { role: "assistant", content: "reply" };
const next: ProviderTranscriptMessage = { role: "user", content: "follow-up" };
const system: ProviderTranscriptMessage = { role: "system", content: "context" };
const modelId = "fixture-model";
const stored = {
  last_conversation_id: "fixture-conversation",
  last_model: modelId,
  last_transcript_anchor: anchorForTurn(transcriptAnchor([system, user]), {
    assistantFingerprint: transcriptFingerprint([assistant]),
    systemPromptHash: "system-hash",
    bridgeToolsKey: "tool-hash",
    lean: false,
    usageSnapshot: { input: 20, output: 4, cacheRead: 6 },
  }),
};
const cold = {
  modelId,
  lean: false,
  stored,
  messages: [user, system, assistant, system, next],
  systemPromptHash: "system-hash",
  bridgeToolsKey: "tool-hash",
};

it("restores a cold delta and usage baseline without sending system frames or the old reply", () => {
  const plan = planProviderResume(cold);
  assert.equal(plan.resumeConversationId, stored.last_conversation_id);
  assert.deepEqual(plan.prompt, { kind: "delta", messages: [next] });
  assert.deepEqual(plan.usageBaseline, { input: 20, output: 4, cacheRead: 6 });
  assert.equal(plan.restoredSync?.conversationId, stored.last_conversation_id);
  assert.equal(plan.conversationRestarted, false);
});

it("does not claim another transcript or resume a transcript without an assistant", () => {
  const foreign = planProviderResume({ ...cold, messages: [next, assistant, user] });
  assert.equal(foreign.resumeConversationId, undefined);
  assert.deepEqual(foreign.prompt, {
    kind: "full", reason: "saved conversation could not be matched to this transcript; started fresh",
  });
  const fresh = planProviderResume({
    ...cold, messages: [user, next], previousResume: { id: stored.last_conversation_id, lean: false },
  });
  assert.equal(fresh.resumeConversationId, undefined);
  assert.deepEqual(fresh.prompt, { kind: "full", reason: "no conversation to resume" });
});

it("keeps stock and lean conversation bindings separate", () => {
  assert.equal(planProviderResume({ ...cold, lean: true }).resumeConversationId, undefined);
  const switchToStock = planProviderResume({ ...cold, previousResume: { id: "old-lean-id", lean: true } });
  assert.equal(switchToStock.resumeConversationId, undefined, "a profile switch must not pick up a saved binding");
});

it("retains conversation identity for full prompts after prompt or tool changes", () => {
  for (const [changes, reason] of [
    [{ systemPromptHash: "new-system" }, "system prompt changed"],
    [{ bridgeToolsKey: "new-tools" }, "tool catalog changed"],
  ] as const) {
    const plan = planProviderResume({ ...cold, ...changes });
    assert.equal(plan.resumeConversationId, stored.last_conversation_id);
    assert.deepEqual(plan.prompt, { kind: "full", reason });
    assert.equal(plan.conversationRestarted, false);
  }
});

it("restarts an in-memory conversation when its earlier transcript or reply changes", () => {
  const { restoredSync } = planProviderResume(cold);
  assert.ok(restoredSync);
  const warm = { ...cold, stored: undefined, cachedSync: restoredSync, previousResume: { id: stored.last_conversation_id, lean: false } };
  for (const [messages, reason] of [
    [[next, assistant, user], "earlier transcript changed"],
    [[user, { role: "assistant", content: "edited reply" }, next], "assistant anchor changed"],
  ] as const) {
    const plan = planProviderResume({ ...warm, messages });
    assert.equal(plan.resumeConversationId, undefined);
    assert.deepEqual(plan.prompt, { kind: "full", reason });
    assert.equal(plan.conversationRestarted, true);
  }
});
