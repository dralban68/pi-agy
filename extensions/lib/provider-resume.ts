/** Conversation continuity and full-versus-delta decisions, without I/O. */
import { transcriptFingerprint, type ProviderTranscriptMessage } from "./provider-prompt.js";
import type { ValidatedAgyUsage } from "./provider-usage.js";
import {
  anchorUsageSnapshot,
  normalizeTranscriptAnchor,
  snapshotFromAnchor,
  type AgySessionRecord,
  type TranscriptAnchor,
} from "./sessions.js";

/**
 * Whether the persisted conversation is a continuation of *this* transcript.
 *
 * `last_conversation_id` is per directory, so it answers "newest in this
 * workspace" — not "mine". Resuming on that alone let a second Pi session in
 * the same checkout, or a transcript that came from another provider, inherit
 * and append to a conversation it never took part in. The stored anchor makes
 * the claim checkable: the transcript must still start with exactly the
 * messages that conversation consumed, and must have grown past them.
 *
 * A record written before anchors existed cannot prove anything, so it is not
 * resumed; a transcript that has not grown past the anchor is not a
 * continuation either.
 */
export function transcriptContinuesConversation(
  anchor: { count: number; fingerprint: string } | undefined,
  messages: readonly ProviderTranscriptMessage[],
): boolean {
  if (!anchor || !Number.isInteger(anchor.count) || anchor.count <= 0) return false;
  if (typeof anchor.fingerprint !== "string" || anchor.fingerprint.length === 0) return false;
  const conversational = messages.filter((message) => message.role !== "system");
  if (conversational.length <= anchor.count) return false;
  return transcriptFingerprint(conversational.slice(0, anchor.count)) === anchor.fingerprint;
}

/** Anchor for the messages an agy turn just consumed. */
export function transcriptAnchor(
  messages: readonly ProviderTranscriptMessage[],
): { count: number; fingerprint: string } {
  // System messages carry Pi's tool catalog and prompt deltas, which change
  // mid-session for reasons unrelated to the conversation. Excluding them keeps
  // the anchor about the exchange, not about the tool list.
  const conversational = messages.filter((message) => message.role !== "system");
  return { count: conversational.length, fingerprint: transcriptFingerprint(conversational) };
}

export interface ConversationSyncState {
  conversationId: string;
  /** Fingerprint of the system prompt in force; never the prompt itself. */
  systemPromptHash: string;
  bridgeToolsKey: string;
  syncedInputCount: number;
  syncedInputFingerprint: string;
  syncedAssistantFingerprint: string;
  /** Cumulative usage the conversation had reached, for a cold resume. */
  usageSnapshot?: ValidatedAgyUsage;
}

/**
 * Rebuild the delta decision from the record an earlier process wrote. Every
 * field is compared again by the ladder below, so a stale record degrades to a
 * full prompt and never to a wrong delta.
 */
function syncFromAnchor(
  conversationId: string,
  anchor: TranscriptAnchor | undefined,
): ConversationSyncState | undefined {
  if (!anchor?.assistant_fingerprint || !anchor.system_prompt_hash || !anchor.bridge_tools_key) {
    return undefined;
  }
  return {
    conversationId,
    systemPromptHash: anchor.system_prompt_hash,
    bridgeToolsKey: anchor.bridge_tools_key,
    syncedInputCount: anchor.count,
    syncedInputFingerprint: anchor.fingerprint,
    syncedAssistantFingerprint: anchor.assistant_fingerprint,
    ...(anchor.usage_snapshot ? { usageSnapshot: snapshotFromAnchor(anchor.usage_snapshot) } : {}),
  };
}

/** The anchor filed for the messages a turn consumed. */
export function anchorForTurn(
  consumed: Pick<TranscriptAnchor, "count" | "fingerprint">,
  turn: { assistantFingerprint: string; systemPromptHash: string; bridgeToolsKey: string; lean: boolean; usageSnapshot?: ValidatedAgyUsage },
): TranscriptAnchor {
  return {
    ...consumed,
    assistant_fingerprint: turn.assistantFingerprint,
    system_prompt_hash: turn.systemPromptHash,
    bridge_tools_key: turn.bridgeToolsKey,
    ...(turn.lean ? { provider_lean: true } : {}),
    ...(turn.usageSnapshot ? { usage_snapshot: anchorUsageSnapshot(turn.usageSnapshot) } : {}),
  };
}

export interface ProviderResumeBinding {
  id: string;
  lean: boolean;
}

interface ResumePlan {
  resumeConversationId?: string;
  usageBaseline?: ValidatedAgyUsage;
  /** Optional cold sync to publish in the caller's per-session cache. */
  restoredSync?: ConversationSyncState;
  conversationRestarted: boolean;
  prompt: { kind: "full"; reason: string } | { kind: "delta"; messages: ProviderTranscriptMessage[] };
}

/** Select which conversation and which part of Pi's transcript may be sent. */
export function planProviderResume(input: {
  messages: readonly ProviderTranscriptMessage[];
  modelId: string;
  lean: boolean;
  previousResume?: ProviderResumeBinding;
  stored?: AgySessionRecord;
  cachedSync?: ConversationSyncState;
  systemPromptHash: string;
  bridgeToolsKey: string;
}): ResumePlan {
  const { messages, modelId, lean, stored, cachedSync } = input;
  const hasAssistant = messages.some((message) => message.role === "assistant");
  const previous = hasAssistant ? input.previousResume : undefined;
  const modeChanged = previous !== undefined && previous.lean !== lean;
  let resume = previous?.lean === lean ? previous.id : undefined;
  let rejectedSavedConversation = false;
  if (hasAssistant && !resume && !modeChanged && stored?.last_conversation_id && stored.last_model === modelId &&
    (stored.last_transcript_anchor?.provider_lean === true) === lean) {
    if (transcriptContinuesConversation(stored.last_transcript_anchor, messages)) {
      resume = stored.last_conversation_id;
    } else {
      rejectedSavedConversation = true;
    }
  }

  // A fresh process can recover a delta baseline from the matching record.
  const restoredSync = resume && cachedSync?.conversationId !== resume && stored?.last_conversation_id === resume
    ? syncFromAnchor(resume, normalizeTranscriptAnchor(stored.last_transcript_anchor))
    : undefined;
  const sync = resume ? (restoredSync ?? cachedSync) : undefined;
  const conversational = messages.filter((message) => message.role !== "system");
  const anchorMessage = sync ? conversational[sync.syncedInputCount] : undefined;
  const prefixDiverged = !!sync &&
    transcriptFingerprint(conversational.slice(0, sync.syncedInputCount)) !== sync.syncedInputFingerprint;
  const anchorDiverged = !!sync && !prefixDiverged && anchorMessage?.role === "assistant" &&
    transcriptFingerprint([anchorMessage]) !== sync.syncedAssistantFingerprint;

  // Keep the diagnostic order stable even if multiple conditions changed.
  const full = (reason: string): ResumePlan["prompt"] => ({ kind: "full", reason });
  let prompt: ResumePlan["prompt"];
  if (!resume) {
    prompt = full(rejectedSavedConversation
      ? "saved conversation could not be matched to this transcript; started fresh"
      : "no conversation to resume");
  } else if (!sync) prompt = full("no synchronized prompt record");
  else if (sync.conversationId !== resume) prompt = full("conversation changed");
  else if (sync.systemPromptHash !== input.systemPromptHash) prompt = full("system prompt changed");
  else if (sync.bridgeToolsKey !== input.bridgeToolsKey) prompt = full("tool catalog changed");
  else if (prefixDiverged) prompt = full("earlier transcript changed");
  else if (conversational.length <= sync.syncedInputCount) prompt = full("no new messages");
  else if (anchorMessage?.role !== "assistant") prompt = full("assistant anchor missing");
  else if (anchorDiverged) prompt = full("assistant anchor changed");
  else prompt = { kind: "delta", messages: conversational.slice(sync.syncedInputCount + 1) };

  // Replaying history into a diverged conversation would preserve abandoned
  // messages and duplicate the rest. Prompt or catalog changes alone are not divergence.
  const conversationRestarted = prompt.kind === "full" && (prefixDiverged || anchorDiverged);
  return {
    resumeConversationId: conversationRestarted ? undefined : resume,
    usageBaseline: sync?.usageSnapshot,
    restoredSync,
    conversationRestarted,
    prompt,
  };
}
