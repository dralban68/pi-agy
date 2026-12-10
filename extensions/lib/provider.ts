/**
 * Antigravity provider turn runtime (`antigravity/*` models in `/model`).
 *
 * Each Pi turn runs on a persistent agy driver process (see
 * provider-driver.ts) with full transcript rendering on cold start and delta
 * prompts on synced resumed conversations. Response text and real model
 * thinking stream into Pi's TUI, while agy step/tool progress routes to Pi's
 * live status bar. By default, a loopback MCP bridge parks agy's Pi-tool
 * calls (micro-batched for parallel calls) for execution by Pi, so its normal
 * permissions, approvals, and diff review apply. The bridge is separate from
 * agy's own tools and can be disabled with `providerBridge: false`.
 */

import { randomBytes } from "node:crypto";
import * as path from "node:path";

import { loadAgyConfigState } from "./config.js";
import {
  BUILTIN_BRIDGE_TOOL_NAMES,
  LEAN_RESERVED_TOOL_NAMES,
  projectBridgeTools,
  bridgeToolsFingerprint,
  type ProviderToolSource,
} from "./provider-tools.js";
export { projectBridgeTools, bridgeToolsFingerprint, type ProviderToolSource } from "./provider-tools.js";

import {
  clearImageStaging,
  collectImageBlocks,
  ensureImageStagingRoot,
  getLiveImageStagingCount,
  resetImageStagingRoot,
  renderProviderDeltaPrompt,
  renderProviderPrompt,
  stageImages,
  textFingerprint,
  textOfContent,
  transcriptFingerprint,
  type ProviderTranscriptMessage,
} from "./provider-prompt.js";
export {
  clearImageStaging,
  collectImageBlocks,
  ensureImageStagingRoot,
  imageExtension,
  resetImageStagingRoot,
  renderProviderDeltaPrompt,
  renderProviderPrompt,
  stageImages,
  textFingerprint,
  transcriptFingerprint,
  MAX_ENCODED_IMAGE_CHARS,
  MAX_IMAGE_BYTES,
  MAX_STAGED_IMAGES,
  decodedImageBytes,
  type PromptImageBlock,
  type ProviderTranscriptMessage,
  type RenderProviderPromptOptions,
  type StagedImages,
} from "./provider-prompt.js";

import { withDirLock } from "./lock.js";
import { buildAgyDenySettings, agySettingsPath, readAgyUserPermissions } from "./permissions.js";
import type { McpBridgeHandle } from "./provider-mcp.js";
import type { BridgeToolDef } from "./provider-tools.js";
import {
  getProviderResume,
  getSession,
  providerSessionKey,
  saveSession,
  type AgySessionRecord,
} from "./sessions.js";
import { AgyProviderDriver, PROVIDER_DRIVER_IDLE_MS, PROVIDER_TURN_TIMEOUT_MS } from "./provider-driver.js";
import { recentProviderQuota } from "./provider-quota.js";
import { anchorForTurn, planProviderResume, transcriptAnchor, type ConversationSyncState, type ProviderResumeBinding } from "./provider-resume.js";
export { transcriptContinuesConversation } from "./provider-resume.js";
import type { AgySubagentSummary } from "./subagents.js";
import type { NormalizedProviderUsage, ValidatedAgyUsage } from "./provider-usage.js";
export {
  diffAgyUsage,
  normalizeAgyUsage,
  validateAgyUsage,
  ZERO_USAGE_BASELINE,
  type NormalizedProviderUsage,
  type ValidatedAgyUsage,
} from "./provider-usage.js";
import {
  toProviderEffort,
  validateAgyModelId,
  type AgyModelId,
  type AgyProviderEffort,
  type AgyProviderModelEntry,
  type AgyThinkingLevel,
} from "./provider-models.js";

/** Provider id registered with Pi. Collides with the bridge package — do not install both. */
export const AGY_PROVIDER_ID = "antigravity";

/** Custom API sentinel; no built-in provider claims it. */
export const AGY_PROVIDER_API = "agy-provider";


export interface ProviderTurnCallbacks {
  onText?: (delta: string) => void;
  onThinking?: (delta: string) => void;
  onActivity?: (label: string) => void;
}

/**
 * Session-only `agy --settings` JSON for a bridged turn: always deny agy's
 * built-in shell and file-write tools.
 *
 * This used to deny a native tool only when Pi bridged its equivalent, which
 * inverted the policy: a Pi session with a restricted allowlist (no `bash`, no
 * `write`) got *no* deny rules, so agy's own shell stayed reachable under the
 * default `--dangerously-skip-permissions`. The two cases are the same rule
 * from opposite sides — capabilities come only from bridged Pi tools, which
 * carry Pi's approvals and diffs:
 *
 * - equivalent bridged: the native tool would shadow Pi's approval path;
 * - equivalent absent: Pi does not grant that capability at all, so the native
 *   tool would act outside the allowlist the user configured.
 *
 * Intentionally emits only `deny` rules (no blanket `allow`) so other MCP
 * servers keep the user's configured permission policy. Verified against agy
 * 1.5.14 by `npm run test:bridge`: agy reports the request as "blocked by a
 * permission check matching a user-configured deny rule", the file is never
 * created, and the same request without the document does run. The rules
 * themselves are shared with the delegation path (`skipPermissions: false`),
 * so both surfaces deny the same two capabilities. Because agy replaces the
 * whole `permissions` block with the one in this document, the user's own
 * rules are re-sent beside ours (`readAgyUserPermissions`) rather than
 * dropped for the turn.
 */
export function buildProviderPermissionSettings(userPermissions?: unknown): string {
  return buildAgyDenySettings(userPermissions);
}

export interface ProviderTurnRequest {
  /** Exact agy `--model` value (base or qualified slug). */
  fullModel: string;
  /** Pass `--effort` (effort-driven bases only). */
  effort?: AgyProviderEffort;
  prompt: string;
  dir: string;
  signal: AbortSignal;
  timeoutMs: number;
  /** Resume this agy conversation instead of starting a new one. */
  resumeConversationId?: string;
  /** Cumulative usage snapshot an earlier process recorded for that conversation. */
  usageBaseline?: ValidatedAgyUsage;
  skipPermissions: boolean;
  lean?: boolean;
  /** The bridge setting used to prepare the prompt, when planned by the stream. */
  plannedBridgeEnabled?: boolean;
  /** Pi tools projected for this turn (refreshed per turn). */
  bridgedTools: BridgeToolDef[];
  callbacks?: ProviderTurnCallbacks;
}

/** A bridged Pi-tool call parked mid-turn; agy waits on the MCP response. */
export interface ProviderToolPark {
  callId: string;
  /** Real Pi tool name. */
  toolName: string;
  args: Record<string, unknown>;
}

/** A parked phase may publish only while its originating operation still owns it. */
export interface ProviderTurnOwnership {
  assertValid: () => void;
}

export type ProviderRunEnd =
  | { kind: "done"; result: ProviderTurnResult }
  | {
      kind: "parked";
      park: ProviderToolPark;
      parks?: ProviderToolPark[];
      ownership?: ProviderTurnOwnership;
      usage?: NormalizedProviderUsage;
    };

export interface ProviderToolDelivery {
  callId: string;
  text: string;
  isError: boolean;
}

/**
 * Round-trip runner: `run` starts a driver turn (first phase end),
 * `resume` delivers Pi tool results and waits for the next end, `cancel`
 * abandons a suspended turn. One Pi turn maps to one call.
 */
export interface ProviderTurnRunner {
  run: (request: ProviderTurnRequest) => Promise<ProviderRunEnd>;
  resume: (
    deliveries: ProviderToolDelivery[],
    callbacks?: ProviderTurnCallbacks,
    signal?: AbortSignal,
    timeoutMs?: number,
  ) => Promise<ProviderRunEnd>;
  cancel: (ownership?: ProviderTurnOwnership) => void;
}

export interface ProviderTurnResult {
  text: string;
  truncated: boolean;
  /** True when the text below is partial because the turn was cancelled. */
  aborted?: boolean;
  /** True when the text below is partial because the turn hit its deadline. */
  timedOut?: boolean;
  conversationId?: string;
  /** Bounded agy tool-activity labels observed during the turn. */
  activity: string[];
  deniedActions?: Array<{ action?: string; display_name?: string }>;
  /** Native tool calls agy's permission check refused during the turn. */
  nativeDenials?: Array<{ action?: string; display_name?: string }>;
  /** Degradations the user must know about, shown after the answer. */
  warnings?: string[];
  /** Validated per-turn native usage delta, when available. */
  usage?: NormalizedProviderUsage;
  /** Cumulative conversation usage after this turn, for the session store. */
  usageSnapshot?: ValidatedAgyUsage;
}

/**
 * One runner per Pi session and directory, so a parked turn resumes on the
 * same driver. Initial phases still take the directory lock (shared with
 * delegation runs); waits count against the turn timeout.
 */
export function getProviderRunner(dir: string, sessionId?: string): ProviderTurnRunner {
  const key = providerSessionKey(dir, sessionId);
  const workspace = ensureProviderWorkspace(dir, sessionId);
  if (workspace.runner) return workspace.runner;
  const driver = getProviderDriver(dir, sessionId);
  interface Operation extends ProviderTurnOwnership {
    driverOwner: symbol;
    failure?: Error;
    parks: Set<string>;
    bridge?: McpBridgeHandle;
    /** User-visible degradation note for this turn, when the bridge was unusable. */
    warning?: string;
    detachBridgeRetirement?: () => void;
  }
  let operation: Operation | undefined;
  let starting = 0;
  const scheduleIdleCleanup = () => {
    if (sessionId === undefined || operation || starting || workspace.idleTimer || providerWorkspaces.get(key) !== workspace) return;
    // Bare SDK sessions can dispose without emitting session_shutdown.
    workspace.idleTimer = setTimeout(() => {
      void closeProviderWorkspace(key, workspace).catch((error) => console.warn("agy provider idle cleanup failed", error));
    }, PROVIDER_DRIVER_IDLE_MS);
    workspace.idleTimer.unref?.();
  };
  const release = (owned: Operation, error: Error): void => {
    owned.failure ??= error;
    owned.detachBridgeRetirement?.();
    if (operation === owned) operation = undefined;
    owned.bridge?.discardParks(owned.parks);
    owned.parks.clear();
    const current = providerWorkspaces.get(key);
    const stale = current?.suspended;
    if (current && stale?.ownership === owned) {
      delete current.suspended;
      pruneProviderWorkspace(key, current);
      void runImageCleanups(stale.imageCleanups);
    }
    scheduleIdleCleanup();
  };
  const finishPhase = (owned: Operation, end: Parameters<typeof toRunEnd>[0]): ProviderRunEnd => {
    owned.assertValid();
    const result = toRunEnd(end);
    if (result.kind === "parked") return { ...result, ownership: owned };
    release(owned, new Error("agy provider operation completed"));
    if (owned.warning) result.result.warnings = [...(result.result.warnings ?? []), owned.warning];
    // A refused native call is the failure mode this policy exists to avoid
    // producing silently: agy's own result envelope reports SUCCESS for it, so
    // the only evidence is the step error. Name the path out of it.
    const nativeDenials = result.result.nativeDenials;
    if (nativeDenials?.length) {
      result.result.warnings = [
        ...(result.result.warnings ?? []),
        nativeDenialNote({ denials: nativeDenials, bridge: owned.bridge?.describe() }),
      ];
    }
    return result;
  };
  const runner: ProviderTurnRunner = {
    run: (request) => {
      const lockStart = Date.now();
      starting += 1;
      clearTimeout(workspace.idleTimer);
      delete workspace.idleTimer;
      return withDirLock(request.dir, async () => {
        // Reserve before any await or bridge mutation. Resumes stay lock-free,
        // so the workspace lock alone cannot protect this operation's catalog.
        if (operation) throw new Error("another agy turn owns this driver (running or suspended awaiting Pi tools)");
        const owned: Operation = {
          driverOwner: Symbol(),
          parks: new Set(),
          assertValid: () => { if (owned.failure) throw owned.failure; },
        };
        operation = owned;
        try {
          const waited = Date.now() - lockStart;
          const remaining = Math.max(5_000, request.timeoutMs - waited);
          const config = await loadProviderConfig(request.signal);
          if (request.plannedBridgeEnabled !== undefined &&
              (request.plannedBridgeEnabled !== config.bridgeEnabled || (request.lean === true) !== config.lean)) {
            throw new Error("The agy provider profile changed while preparing the turn. Retry the turn.");
          }
          if (providerWorkspaces.get(key)?.runner !== runner) throw new Error("agy provider driver was closed");
          const bridgeState = config.bridgeEnabled ? await ensureProviderBridge(workspace) : undefined;
          // A bridge that cannot advertise its catalog is not a bridge. Using
          // it anyway is how a broken import became "the model has no shell":
          // the deny rules applied while the MCP server exposed nothing.
          const readyBridge = bridgeState?.kind === "ready" ? bridgeState.handle : undefined;
          const bridgeHealth = readyBridge?.health();
          const bridge = readyBridge && bridgeHealth?.ok ? readyBridge : undefined;
          let bridgeNote: string | undefined;
          if (bridgeState?.kind === "failed") {
            bridgeNote = bridgeUnavailableNote({ dir: request.dir, reason: `it failed to start: ${bridgeState.reason}` });
          } else if (readyBridge && !bridgeHealth?.ok) {
            bridgeNote = bridgeUnavailableNote({
              dir: request.dir,
              reason: `its tool catalog is unusable: ${bridgeHealth?.error ?? "unknown error"}`,
            });
          }
          if (request.lean && !bridge) {
            // Lean needs the bridge for on-demand tool schemas; that is a mode
            // choice, so name the way out instead of a bare refusal.
            throw new Error(
              `Lean mode needs a working Pi tool bridge and none is available for ${request.dir}. ` +
                "Run /agy lean off to continue with agy's own tools, or run /agy doctor and restart Pi after an update.",
            );
          }
          owned.bridge = bridge;
          owned.warning = bridgeNote;
          const lean = request.lean ? await bridge!.stageLeanHome() : undefined;
          // Workspace-scoped: this child may read its own workspace's staged
          // attachments, never another workspace's.
          const imageRoot = await ensureImageStagingRoot(request.dir).catch(() => undefined);
          owned.assertValid();
          if (providerWorkspaces.get(key)?.runner !== runner) throw new Error("agy provider driver was closed");
          if (bridgeState && workspace.bridge?.state !== bridgeState) {
            throw bridgeResetError();
          }
          const fingerprint = bridgeToolsFingerprint(request.bridgedTools);
          driver.onParksOrphaned = (message) => {
            bridge?.failAllParks(message);
            // The latch also survives the gap before the stream publishes a
            // suspension: a resolved parked phase cannot resurrect an orphan.
            release(owned, new Error(message));
          };
          if (bridge) {
            bridge.setTools(request.bridgedTools, { lean: !!lean });
            bridge.setParkHandler((park) => {
              if (owned.failure) return false;
              owned.parks.add(park.callId);
              const accepted = driver.notifyPark(park);
              if (!accepted) owned.parks.delete(park.callId);
              return accepted;
            });
          }
          let turnSignal = request.signal;
          if (bridgeState?.kind === "ready") {
            const retirement = new AbortController();
            turnSignal = AbortSignal.any([request.signal, retirement.signal]);
            const retireTurn = () => {
              const error = new Error("The Pi tool bridge was reset during the provider turn. Retry the turn.");
              driver.cancelSuspended(error.message, owned.driverOwner);
              // Also prevent a submitted turn that has not entered the driver yet.
              retirement.abort();
              release(owned, error);
            };
            bridgeState.retireTurn = retireTurn;
            owned.detachBridgeRetirement = () => {
              if (bridgeState.retireTurn === retireTurn) delete bridgeState.retireTurn;
              delete owned.detachBridgeRetirement;
            };
          }
          const end = await driver.turn({
            dir: request.dir, fullModel: request.fullModel, effort: request.effort,
            skipPermissions: request.skipPermissions, bridgeDir: lean ? undefined : bridge?.configDir,
            bridgeInstance: bridgeState?.kind === "ready" ? bridgeState.instance : undefined,
            lean,
            bridgeTools: bridge ? fingerprint : undefined, imageRoot,
            settingsJson: bridge
              // Stock turns read the real home; lean turns read the staged one.
              ? buildProviderPermissionSettings(readAgyUserPermissions(agySettingsPath(lean?.home)))
              : undefined,
          }, {
            prompt: request.prompt, resumeConversationId: request.resumeConversationId,
            usageBaseline: request.usageBaseline,
            owner: owned.driverOwner, signal: turnSignal, timeoutMs: remaining,
            onText: request.callbacks?.onText, onThinking: request.callbacks?.onThinking,
            onActivity: request.callbacks?.onActivity,
          });
          return finishPhase(owned, end);
        } catch (error) {
          release(owned, error instanceof Error ? error : new Error(String(error)));
          throw error;
        }
      }, request.signal, request.timeoutMs).finally(() => {
        starting -= 1;
        scheduleIdleCleanup();
      });
    },
    resume: async (deliveries, callbacks, resumeSignal, resumeTimeoutMs) => {
      // Deliberately lock-free: a parked Pi tool may itself hold the workspace
      // lock. Taking it here would wait on the work this resume must complete.
      const owned = operation;
      if (!owned) throw new Error("agy provider driver has no suspended operation");
      owned.assertValid();
      const bridge = owned.bridge;
      if (!bridge) throw new Error("agy provider turn has no bridge to resume on");
      if (!deliveries.length || deliveries.some((delivery) => !owned.parks.has(delivery.callId))) {
        throw new Error("agy provider tool delivery does not belong to the suspended operation");
      }
      try {
        for (const delivery of deliveries) {
          bridge.completePark(delivery.callId, { text: delivery.text, isError: delivery.isError });
        }
        const end = await driver.continueTurn({
          signal: resumeSignal, timeoutMs: resumeTimeoutMs,
          onText: callbacks?.onText, onThinking: callbacks?.onThinking,
          onActivity: callbacks?.onActivity,
        });
        return finishPhase(owned, end);
      } catch (error) {
        release(owned, error instanceof Error ? error : new Error(String(error)));
        throw error;
      }
    },
    cancel: (ownership) => {
      const owned = operation;
      if (!owned || (ownership && ownership !== owned)) return;
      driver.cancelSuspended("agy provider turn was cancelled", owned.driverOwner);
      owned.bridge?.failAllParks("agy provider turn was cancelled");
      release(owned, new Error("agy provider turn was cancelled"));
    },
  };
  workspace.runner = runner;
  return runner;
}

function toRunEnd(
  end:
    | { kind: "done"; outcome: ProviderTurnResult }
    | {
        kind: "parked";
        park: { callId: string; toolName: string; args: Record<string, unknown> };
        parks?: Array<{ callId: string; toolName: string; args: Record<string, unknown> }>;
        usage?: NormalizedProviderUsage;
      },
): ProviderRunEnd {
  if (end.kind === "parked") {
    const parks = (end.parks && end.parks.length > 0 ? end.parks : [end.park]).map((park) => ({
      callId: park.callId,
      toolName: park.toolName,
      args: park.args,
    }));
    return { kind: "parked", park: parks[0], parks, ...(end.usage ? { usage: end.usage } : {}) };
  }
  return { kind: "done", result: end.outcome };
}

function applyNormalizedUsage(
  target: NormalizedProviderUsage,
  usage: NormalizedProviderUsage | undefined,
): void {
  if (usage) {
    target.input = usage.input;
    target.output = usage.output;
    target.cacheRead = usage.cacheRead;
    target.cacheWrite = usage.cacheWrite;
    if (usage.reasoning !== undefined) {
      target.reasoning = usage.reasoning;
    }
    target.totalTokens = usage.totalTokens;
  } else {
    target.totalTokens = target.input + target.output + target.cacheRead + target.cacheWrite;
  }
}

interface ProviderDiagnostics {
  promptMode?: "full" | "delta";
  promptFallbackReason?: string;
  /** The fallback started a fresh agy conversation because the transcript diverged. */
  conversationRestarted?: boolean;
  /** Positive native per-turn cache reads; absent if none were reported. */
  cacheReadTokens?: number;
  /** Structured denial count only; undefined when the CLI did not report it. */
  deniedActions?: number;
  /** Native tools agy's own policy refused last turn, by tool name. */
  nativeDenials?: string[];
}

/** Runtime startup result, separate from the current configured bridge policy. */
type ProviderBridgeState =
  | { kind: "ready"; handle: McpBridgeHandle; instance: symbol; retireTurn?: () => void }
  | { kind: "failed"; reason: string };

/** Owns the startup promise; passive status reads only the published result. */
interface ProviderBridgeStartup {
  ready: Promise<ProviderBridgeState>;
  state?: ProviderBridgeState;
}

interface ProviderWorkspace {
  dir: string;
  sessionId?: string;
  driver?: AgyProviderDriver;
  runner?: ProviderTurnRunner;
  bridge?: ProviderBridgeStartup;
  idleTimer?: NodeJS.Timeout;
  diagnostics?: ProviderDiagnostics;
  /** Owned by the operation awaiting the matching Pi tool results. */
  suspended?: SuspendedTurn;
}

// Resolve spelling variants (./, ../) before lookup. Symlink aliases remain
// separate provider workspaces; the directory lock owns full canonicalization.
const providerWorkspaces = new Map<string, ProviderWorkspace>();
const closingProviderWorkspaces = new Map<string, Promise<void>>();
let bridgeReset: Promise<void> | undefined;

function ensureProviderWorkspace(dir: string, sessionId?: string): ProviderWorkspace {
  const key = providerSessionKey(dir, sessionId);
  let workspace = providerWorkspaces.get(key);
  if (!workspace) {
    workspace = { dir: path.resolve(dir), sessionId };
    providerWorkspaces.set(key, workspace);
  }
  return workspace;
}

/** Keep status-only and retired workspaces out of the registry. */
function pruneProviderWorkspace(key: string, workspace: ProviderWorkspace): void {
  if (!workspace.driver && !workspace.runner && !workspace.bridge && !workspace.diagnostics && !workspace.suspended) {
    providerWorkspaces.delete(key);
  }
}

export function getProviderDriver(dir: string, sessionId?: string): AgyProviderDriver {
  const workspace = ensureProviderWorkspace(dir, sessionId);
  return (workspace.driver ??= new AgyProviderDriver());
}

async function loadProviderConfig(signal?: AbortSignal) {
  const { config, status, bridgePolicy } = await loadAgyConfigState(undefined, signal);
  if (bridgePolicy === "invalid") {
    const reason = status === "unreadable" ? "could not read agy-config.json" : "providerBridge must be boolean";
    throw new Error(`agy provider: ${reason}. Fix the config before starting a turn; see /agy doctor.`);
  }
  return { lean: config.providerLean === true, bridgeEnabled: bridgePolicy === "enabled" };
}

async function startProviderBridge({ dir, sessionId }: ProviderWorkspace): Promise<ProviderBridgeState> {
  try {
    // Keep the bridge and its MCP SDK off the extension startup path.
    const { startMcpBridge } = await import("./provider-mcp.js");
    const handle = await startMcpBridge(dir, { sessionId });
    // The bridge cleans up expected startup errors and returns no handle.
    // That is a failure, not another way to opt out of tool policy.
    return handle
      ? { kind: "ready", handle, instance: Symbol() }
      : { kind: "failed", reason: "could not start the loopback server or write its private configuration" };
  } catch (error) {
    return { kind: "failed", reason: error instanceof Error ? error.message : String(error) };
  }
}

function bridgeResetError(): Error {
  return new Error("The Pi tool bridge was reset while preparing the provider turn. Retry the turn.");
}

async function ensureProviderBridge(workspace: ProviderWorkspace): Promise<ProviderBridgeState> {
  // A retired server can still own the next server's stable config path.
  const key = providerSessionKey(workspace.dir, workspace.sessionId);
  const closing = closingProviderWorkspaces.get(key);
  if (closing) await closing;
  if (bridgeReset || providerWorkspaces.get(key) !== workspace) throw bridgeResetError();
  const startup = (workspace.bridge ??= { ready: startProviderBridge(workspace) });
  const state = await startup.ready;
  // Reset detached this startup and now owns disposing of its result.
  if (workspace.bridge !== startup) throw bridgeResetError();
  startup.state = state;
  return state;
}

/**
 * What the user is told when the bridge cannot serve tools for a turn.
 *
 * An unusable bridge used to refuse the turn outright ("Refusing to run with
 * the permission bypass and no Pi tool policy"). That turned a bridge defect
 * into a dead end: with the native shell denied and no bridged tools, the model
 * could only report that it was blocked. A turn now proceeds with agy's own
 * file and shell tools and says so, because a visible degradation is better
 * than a stalled agent.
 */
export function bridgeUnavailableNote(input: {
  dir: string;
  reason: string;
}): string {
  return (
    `the Pi tool bridge is unusable for ${input.dir} (${input.reason}), so this turn ran with ` +
    "agy's own file and shell tools and Pi's approvals and diffs did not apply to them. " +
    "Run /agy doctor; after an extension update, restarting Pi reloads the bridge."
  );
}

/**
 * What the user is told when agy's own `run_command`/`write_file` was refused
 * during a bridged turn.
 *
 * The refusal itself is invisible to Pi otherwise. agy ends such a run with
 * `status: SUCCESS` and no `denied_actions` (captured in
 * `tests/fixtures/agy-corpus/stream-denied-command.jsonl`), so the model's own
 * "I am blocked" prose was the only trace, and it named neither the deny rule
 * nor the bridge. The bridge's catalog count decides which of the two states
 * the turn was in: agy attached and lost the work, or agy never attached and
 * had nothing to run the step with.
 */
export function nativeDenialNote(input: {
  denials: Array<{ action?: string; display_name?: string }>;
  bridge?: { toolCount: number; toolsListed: number };
}): string {
  const names = [...new Set(input.denials.map((denial) => denial.action ?? "a native tool"))];
  const refused = names.length === 1 ? names[0] : names.join(", ");
  const head = `agy's native ${refused} was refused by this turn's Pi tool policy (a bridged turn denies agy's own shell and write tools)`;
  if (!input.bridge) return `${head}. Run /agy doctor.`;
  if (input.bridge.toolsListed > 0) {
    return (
      `${head}, so the step has to run through a bridged Pi tool. ` +
      `The pi-agy-tools bridge is serving its ${input.bridge.toolCount}-tool catalog; check that the model can call it before retrying.`
    );
  }
  return (
    `${head}, and the pi-agy-tools bridge never served its catalog (0 tools/list requests), so agy had no tool to run the step with. ` +
    "Run /agy doctor; /agy bridge off runs the turn on agy's own tools instead, without Pi's approvals and diffs."
  );
}

/**
 * Whether agy ever fetched the bridge catalog, in words a status line can use.
 *
 * A listening bridge with a tool count is not the same as a bridge agy
 * attached to: the catalog only reaches agy when its MCP client asks for it,
 * and that request is what the deny policy depends on.
 */
export function describeBridgeListings(toolsListed: number | undefined): string {
  if (toolsListed === undefined) return "agy listing state unknown";
  if (toolsListed === 0) return "agy has not listed its tools";
  return `agy listed its tools ${toolsListed} time${toolsListed === 1 ? "" : "s"}`;
}

/** Retire memoized and in-flight bridges before letting new bridges start. */
export function resetProviderBridges(): Promise<void> {
  if (bridgeReset) return bridgeReset;
  const retiring: ProviderBridgeStartup[] = [];
  for (const [key, workspace] of providerWorkspaces) {
    if (workspace.bridge) retiring.push(workspace.bridge);
    delete workspace.bridge;
    pruneProviderWorkspace(key, workspace);
  }
  if (!retiring.length) return Promise.resolve();
  bridgeReset = Promise.all(retiring.map(async ({ ready }) => {
    const state = await ready;
    if (state.kind === "ready") {
      try {
        state.retireTurn?.();
      } finally {
        await state.handle.stop().catch(() => undefined);
      }
    }
  })).then(() => undefined).finally(() => { bridgeReset = undefined; });
  return bridgeReset;
}

export interface ProviderBridgeStatus {
  dir: string;
  sessionId?: string;
  running: boolean;
  toolCount?: number;
  /** How many times agy fetched the catalog; 0 means it never attached. */
  toolsListed?: number;
  /** Set when the running bridge cannot advertise its built-in tool catalog. */
  catalogError?: string;
}

/** Point-in-time bridge states for status surfaces. Never throws. */
export function describeProviderBridges(): ProviderBridgeStatus[] {
  const out: ProviderBridgeStatus[] = [];
  try {
    for (const { dir, sessionId, bridge } of providerWorkspaces.values()) {
      const state = bridge?.state;
      if (!state) continue;
      const description = state.kind === "ready" ? state.handle.describe() : undefined;
      out.push({
        dir,
        sessionId,
        running: description?.listening ?? false,
        toolCount: description?.toolCount,
        toolsListed: description?.toolsListed,
        ...(description?.catalogError === undefined ? {} : { catalogError: description.catalogError }),
      });
    }
  } catch {
    // Status surfaces must never break callers.
  }
  return out;
}

export interface ProviderStatusSuspended {
  toolCallId: string;
  toolName: string;
  modelId: string;
}

interface ProviderSessionStatus {
  sessionId?: string;
  /** Driver snapshot, when a driver exists for this session. */
  driver?: {
    state: string;
    turns: number;
    reuses: number;
    recycles: number;
    lastRecycleReason?: string;
    boundConversationId?: string;
    /** Live aggregate of the active turn's subagents, when any launched. */
    subagents?: AgySubagentSummary;
  };
  /** Bridge description, when a bridge is running for the directory. */
  bridge?: { toolCount: number; toolsListed: number; pendingResults: number; listening: boolean; catalogError?: string };
  /** Why the bridge failed to start for this directory, when it did. */
  bridgeFailure?: string;
  /** Suspended turns awaiting Pi tool results. */
  suspended: ProviderStatusSuspended[];
  /** Most recent prompt construction and denied-action observations for this session. */
  diagnostics?: ProviderDiagnostics;
}

export interface ProviderStatus extends ProviderSessionStatus {
  dir: string;
  /** All session states for the directory. */
  sessions: ProviderSessionStatus[];
  /** Live image staging dirs process-wide. */
  stagedImages: number;
}

/** Non-creating driver lookup (status surfaces must not spawn state). */
export function peekProviderDriver(dir: string, sessionId?: string): AgyProviderDriver | undefined {
  return providerWorkspaces.get(providerSessionKey(dir, sessionId))?.driver;
}

function describeProviderSession(workspace: ProviderWorkspace): ProviderSessionStatus {
  const { sessionId, suspended: pending } = workspace;
  const suspended: ProviderStatusSuspended[] = pending?.calls.map((call) => ({
    toolCallId: call.toolCallId,
    toolName: call.park.toolName,
    modelId: pending.modelId,
  })) ?? [];
  try {
    const snapshot = workspace.driver?.snapshot();
    const bridgeState = workspace.bridge?.state;
    const description = bridgeState?.kind === "ready" ? bridgeState.handle.describe() : undefined;
    return {
      sessionId,
      driver: snapshot
        ? {
            state: snapshot.state,
            turns: snapshot.stats.turns,
            reuses: snapshot.stats.reuses,
            recycles: snapshot.stats.recycles,
            lastRecycleReason: snapshot.stats.lastRecycleReason,
            boundConversationId: snapshot.boundConversationId,
            subagents: snapshot.subagents,
          }
        : undefined,
      bridge: description
        ? {
            toolCount: description.toolCount,
            toolsListed: description.toolsListed,
            pendingResults: description.pendingResults,
            listening: description.listening,
            ...(description.catalogError === undefined ? {} : { catalogError: description.catalogError }),
          }
        : undefined,
      bridgeFailure: bridgeState?.kind === "failed" ? bridgeState.reason : undefined,
      diagnostics: workspace.diagnostics,
      suspended,
    };
  } catch {
    return { sessionId, suspended };
  }
}

/** Point-in-time provider status for doctor and debugging. Never throws. */
export function getProviderStatus(dir: string): ProviderStatus {
  const key = path.resolve(dir);
  const sessions = [...providerWorkspaces.values()]
    .filter((workspace) => workspace.dir === key)
    .map(describeProviderSession);
  return {
    ...(sessions.find((session) => session.sessionId === undefined) ?? sessions[0]),
    dir: key,
    sessions,
    suspended: sessions.flatMap((session) => session.suspended),
    stagedImages: getLiveImageStagingCount(),
  };
}

async function closeProviderWorkspace(key: string, workspace: ProviderWorkspace): Promise<void> {
  if (providerWorkspaces.get(key) !== workspace) return;
  providerWorkspaces.delete(key);
  clearTimeout(workspace.idleTimer);
  const { bridge, driver, suspended } = workspace;
  delete workspace.bridge;
  // A second retirement can overtake a replacement that never got to start.
  const previous = closingProviderWorkspaces.get(key);
  const closing = (async () => {
    await driver?.close();
    if (suspended) await runImageCleanups(suspended.imageCleanups);
    const state = await bridge?.ready;
    if (state?.kind === "ready") await state.handle.stop();
  })();
  const tracked = Promise.all([previous, closing]).then(() => undefined);
  closingProviderWorkspaces.set(key, tracked);
  try {
    await tracked;
  } finally {
    if (closingProviderWorkspaces.get(key) === tracked) closingProviderWorkspaces.delete(key);
  }
}

/** Close only an outgoing Pi session's work, including its private bridges. */
export async function closeProviderSession(sessionId?: string): Promise<void> {
  const closing: Promise<void>[] = [];
  for (const [key, workspace] of providerWorkspaces) {
    if (workspace.sessionId === sessionId) closing.push(closeProviderWorkspace(key, workspace));
  }
  await Promise.all(closing);
}

/** Kill all driver processes and drop them; the next turn respawns lazily. */
export async function closeProviderDrivers(): Promise<void> {
  const drivers: AgyProviderDriver[] = [];
  for (const [key, workspace] of providerWorkspaces) {
    if (workspace.driver) drivers.push(workspace.driver);
    clearTimeout(workspace.idleTimer);
    delete workspace.idleTimer;
    delete workspace.driver;
    delete workspace.runner;
    delete workspace.suspended;
    delete workspace.diagnostics;
    // Drivers must finish before the bridge servers are stopped.
    pruneProviderWorkspace(key, workspace);
  }
  await clearImageStaging();
  await Promise.all(drivers.map((driver) => driver.close()));
  await Promise.all([resetProviderBridges(), ...closingProviderWorkspaces.values()]);
}

export interface AgyProviderStreamDeps {
  entries: AgyProviderModelEntry[];
  runner?: ProviderTurnRunner;
  /** Working directory for agy turns. Defaults to process.cwd() at turn time. */
  dir?: string;
  skipPermissions?: boolean;
  timeoutMs?: number;
  /** Pi tools to bridge into agy turns (projected per turn by the caller). */
  tools?: ProviderToolSource[];
  /** Live status callback for agy step/tool progress (undefined clears status). */
  onActivity?: (label: string | undefined) => void;
}

export interface AgyStreamSimpleModel {
  id: string;
}

export interface AgyStreamSimpleOptions {
  sessionId?: string;
  signal?: AbortSignal;
  reasoning?: AgyThinkingLevel;
  /** Active Pi tools for this turn (bridged into agy). */
  tools?: ProviderToolSource[];
}

/**
 * Minimal event-stream + message types (structural subset of Pi's pi-ai
 * types) so this module is unit-testable with fakes. The extension entry
 * passes the real `createAssistantMessageEventStream` from pi-ai.
 */
export interface AgyEventStream {
  push: (event: Record<string, unknown>) => void;
  end: () => void;
}

export interface AgyStreamFactory {
  createStream: () => AgyEventStream;
  getSystemPrompt: (messages: ProviderTranscriptMessage[]) => string;
}

/** Resolve the catalog entry + effort for a selected provider model id. */
export function resolveProviderTurnModel(
  entries: AgyProviderModelEntry[],
  modelId: string,
  reasoning?: AgyThinkingLevel,
): { full: string; effort?: AgyProviderEffort } {
  const entry = entries.find((candidate) => candidate.id === modelId);
  if (!entry) {
    throw new Error(
      `Unknown ${AGY_PROVIDER_ID} model '${modelId}'; pick another via /model (the agy catalog may have changed — reopen /model to refresh).`,
    );
  }
  const effort =
    entry.efforts && entry.efforts.length > 0
      ? toProviderEffort(reasoning, entry.efforts)
      : undefined;
  return { full: entry.full, effort };
}

/**
 * Collect Pi tool result bodies addressed to a suspended shadow tool call.
 * The bridge call id comes from the suspension itself: the shadow id only
 * exists in Pi's transcript, while agy waits on the bridge's park id.
 * Mixing them up strands agy on an uncompletable call.
 */
export function collectParkedDeliveries(
  messages: ProviderTranscriptMessage[],
  toolCallId: string,
): Array<{ text: string; isError: boolean }> {
  const deliveries: Array<{ text: string; isError: boolean }> = [];
  for (const message of messages) {
    if (message.role !== "toolResult" || message.toolCallId !== toolCallId) continue;
    deliveries.push({
      text: textOfContent(message.content).trim(),
      isError: message.isError === true,
    });
  }
  return deliveries;
}

/** Does the transcript hold our shadow toolCall (same or later, any result)? */
function transcriptHasToolCall(messages: ProviderTranscriptMessage[], toolCallId: string): boolean {
  return messages.some((message) => {
    const content = message.content;
    if (!Array.isArray(content)) return false;
    return content.some(
      (block) =>
        typeof block === "object" &&
        block !== null &&
        (block as Record<string, unknown>).type === "toolCall" &&
        (block as Record<string, unknown>).id === toolCallId,
    );
  });
}

/** Is there a non-empty user message after our shadow toolCall? */
function hasUserMessageAfterToolCall(messages: ProviderTranscriptMessage[], toolCallId: string): boolean {
  let seenCall = false;
  for (const message of messages) {
    if (!seenCall) {
      if (transcriptHasToolCall([message], toolCallId)) seenCall = true;
      continue;
    }
    if (message.role === "user" && textOfContent(message.content).trim()) return true;
  }
  return false;
}

interface SuspendedToolCall {
  toolCallId: string;
  park: ProviderToolPark;
}

interface SuspendedTurn {
  /** Original executed selector, retained across reasoning/catalog changes and re-parks. */
  rawModelId: AgyModelId;
  runner: ProviderTurnRunner;
  ownership?: ProviderTurnOwnership;
  calls: SuspendedToolCall[];
  modelId: string;
  /** System prompt actually sent on the originating turn, preserved for delta sync. */
  systemPrompt: string;
  /** Bridged tool catalog fingerprint sent on the originating turn. */
  bridgeToolsKey: string;
  lean: boolean;
  /** Image staging cleanups owned by the suspended turn. */
  imageCleanups: Array<() => Promise<void>>;
  diagnostics?: ProviderDiagnostics;
}

/** Run cleanups sequentially, never throwing. */
async function runImageCleanups(cleanups: Array<() => Promise<void>>): Promise<void> {
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch {
      // Best effort per handle.
    }
  }
}

/** Remove a consumed suspension without creating or retaining an empty workspace. */
function dropWorkspaceSuspension(key: string): void {
  const workspace = providerWorkspaces.get(key);
  if (!workspace) return;
  delete workspace.suspended;
  pruneProviderWorkspace(key, workspace);
}

/**
 * Build a `streamSimple` handler for the registered provider. Conversation
 * continuity: resume the in-memory conversation for this model when present,
 * else the session store's provider-recorded conversation, else start fresh.
 * Completed conversations are recorded to the session store so `/agy
 * sessions` can resume them.
 *
 * Bridged Pi tools round-trip through suspended turns: when agy calls one,
 * this emits a real shadow `toolCall` (Pi executes it with normal
 * permissions and review) and ends with `toolUse`; the Pi turn whose
 * transcript delivers the matching `toolResult` resumes the driver turn.
 */
export function createAgyStreamSimple(
  factory: AgyStreamFactory,
  deps: AgyProviderStreamDeps,
): (
  model: AgyStreamSimpleModel,
  messages: ProviderTranscriptMessage[],
  options?: AgyStreamSimpleOptions,
) => AgyEventStream {
  const continuityBySession = new WeakMap<ProviderWorkspace, {
    resumeByModel: Map<string, ProviderResumeBinding>;
    syncByModel: Map<string, ConversationSyncState>;
  }>();
  let footerOwner: symbol | undefined;

  return (model, messages, options) => {
    const stream = factory.createStream();
    const output: {
      role: string;
      content: Array<Record<string, unknown>>;
      api: string;
      provider: string;
      model: string;
      usage: {
        input: number;
        output: number;
        cacheRead: number;
        cacheWrite: number;
        reasoning?: number;
        totalTokens: number;
        cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
      };
      stopReason: string;
      timestamp: number;
      errorMessage?: string;
    } = {
      role: "assistant",
      content: [],
      api: AGY_PROVIDER_API,
      provider: AGY_PROVIDER_ID,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "pending",
      timestamp: Date.now(),
    };

    (async () => {
      let turnModel: { full: string; effort?: AgyProviderEffort };
      try {
        turnModel = resolveProviderTurnModel(deps.entries, model.id, options?.reasoning);
      } catch (error) {
        output.stopReason = "error";
        output.errorMessage = error instanceof Error ? error.message : String(error);
        stream.push({ type: "error", reason: output.stopReason, error: output });
        stream.end();
        return;
      }

      stream.push({ type: "start", partial: output });
      const dir = deps.dir ?? process.cwd();
      const sessionId = options?.sessionId;
      const skey = providerSessionKey(dir, sessionId);
      const workspace = ensureProviderWorkspace(dir, sessionId);
      // A new turn can be preparing its prompt before runner.run clears this timer.
      workspace.idleTimer?.refresh();
      let continuity = continuityBySession.get(workspace);
      if (!continuity) {
        continuity = { resumeByModel: new Map(), syncByModel: new Map() };
        continuityBySession.set(workspace, continuity);
      }
      const { resumeByModel, syncByModel } = continuity;
      const signal = options?.signal ?? new AbortController().signal;
      // Image staging owned by this invocation until terminal settle; a
      // park transfers ownership into the suspension entry. Declared here
      // so both the try body and the catch below can clean it.
      const pendingImageCleanups: Array<() => Promise<void>> = [];
      const footerToken = Symbol();
      let footer: { mode: "lean" | "stock"; model: AgyModelId } | undefined;
      const setActivityStatus = (label: string | undefined): void => {
        if (footerOwner !== footerToken || !footer) return;
        try {
          if (label === undefined) {
            footerOwner = undefined;
            deps.onActivity?.(undefined);
          } else {
            const quota = recentProviderQuota(dir, footer.model);
            deps.onActivity?.(`agy ${footer.mode} · ${quota ? `last quota: ${quota} · ` : ""}${label}`);
          }
        } catch {
          // Live status surfaces must never disrupt a turn.
        }
      };
      const startActivity = (lean: boolean, model: AgyModelId): void => {
        if (!deps.onActivity) return;
        footer = { mode: lean ? "lean" : "stock", model };
        footerOwner = footerToken;
        setActivityStatus("working…");
      };

      try {
        const systemPrompt = factory.getSystemPrompt(messages);
        // Only resume when the transcript already holds a prior assistant
        // turn: a fresh session (user message only) must start a new agy
        // conversation instead of inheriting stale context.
        const hasPriorAssistantTurn = messages.some((message) => message.role === "assistant");

        // agy narrates a turn step by step: a thought, the reply it produced,
        // the next thought, the next reply. Each stretch keeps its own content
        // block, so reasoning stays above the text it belongs to instead of
        // every thought merging into one block and every reply into another.
        let openText = -1;
        let openThinking = -1;
        const textBlocks: number[] = [];

        const closeThinkingBlock = (): void => {
          if (openThinking === -1) return;
          const block = output.content[openThinking] as { thinking: string };
          stream.push({
            type: "thinking_end",
            contentIndex: openThinking,
            content: block.thinking,
            partial: output,
          });
          openThinking = -1;
        };
        const closeTextBlock = (): void => {
          if (openText === -1) return;
          const block = output.content[openText] as { text: string };
          stream.push({
            type: "text_end",
            contentIndex: openText,
            content: block.text,
            partial: output,
          });
          openText = -1;
        };
        const startThinkingBlock = (): number => {
          // A thought arriving after text closes that reply: it belongs to the
          // step that follows, not to the one that already answered.
          closeTextBlock();
          output.content.push({ type: "thinking", thinking: "" });
          openThinking = output.content.length - 1;
          stream.push({ type: "thinking_start", contentIndex: openThinking, partial: output });
          return openThinking;
        };
        const startTextBlock = (): number => {
          closeThinkingBlock();
          output.content.push({ type: "text", text: "" });
          openText = output.content.length - 1;
          textBlocks.push(openText);
          stream.push({ type: "text_start", contentIndex: openText, partial: output });
          return openText;
        };

        const callbacks: ProviderTurnCallbacks = {
          onText: (delta) => {
            const index = openText === -1 ? startTextBlock() : openText;
            const block = output.content[index] as { text: string };
            block.text += delta;
            stream.push({ type: "text_delta", contentIndex: index, delta, partial: output });
          },
          onThinking: (delta) => {
            const index = openThinking === -1 ? startThinkingBlock() : openThinking;
            const block = output.content[index] as { thinking: string };
            block.thinking += delta;
            stream.push({ type: "thinking_delta", contentIndex: index, delta, partial: output });
          },
          onActivity: (label) => {
            setActivityStatus(label);
          },
        };

        const runner = deps.runner ?? getProviderRunner(dir, sessionId);
        const prior = providerWorkspaces.get(skey)?.suspended;
        const deliveredByCall = prior
          ? prior.calls.map((call) => ({
              call,
              bodies: collectParkedDeliveries(messages, call.toolCallId),
            }))
          : [];
        const hasCompleteDelivery =
          !!prior &&
          deliveredByCall.length > 0 &&
          deliveredByCall.every((entry) => entry.bodies.length > 0);
        let end: ProviderRunEnd;
        let turnDiagnostics: ProviderDiagnostics | undefined;
        let executedRawModelId: AgyModelId;
        let activeSystemPrompt = systemPrompt;
        // Compared against a persisted hash, never against a stored prompt.
        let activeSystemPromptHash = textFingerprint(activeSystemPrompt ?? "");
        let activeBridgeToolsKey = "";
        let lean = false;
        if (prior && hasCompleteDelivery) {
          lean = prior.lean;
          executedRawModelId = prior.rawModelId;
          activeSystemPrompt = prior.systemPrompt;
          activeSystemPromptHash = textFingerprint(activeSystemPrompt ?? "");
          activeBridgeToolsKey = prior.bridgeToolsKey;
          prior.ownership?.assertValid();
          turnDiagnostics = prior.diagnostics;
          dropWorkspaceSuspension(skey);
          const resumeCleanups = [...prior.imageCleanups];
          // Deliver by bridge park id (what agy waits on), matched via the
          // shadow toolCall id (what Pi's transcript carries). Images riding
          // on each delivered tool result are staged per tool call.
          const deliveries: ProviderToolDelivery[] = [];
          for (const { call, bodies } of deliveredByCall) {
            const deliveryImages = await stageImages(
              collectImageBlocks(messages, call.toolCallId),
              dir,
            );
            resumeCleanups.push(deliveryImages.cleanup);
            const imageRefs = [...deliveryImages.paths.values()];
            for (const body of bodies) {
              deliveries.push({
                callId: call.park.callId,
                text:
                  body.text +
                  (imageRefs.length > 0
                    ? `\n[attached images saved at: ${imageRefs.join(", ")} — open them with your file tools to view]`
                    : ""),
                isError: body.isError,
              });
            }
          }
          try {
            startActivity(lean, executedRawModelId);
            end = await runner.resume(
              deliveries,
              callbacks,
              signal,
              deps.timeoutMs ?? PROVIDER_TURN_TIMEOUT_MS,
            );
          } catch (error) {
            // The suspended turn is gone (agy moved on without us): fail the
            // parks so nothing strands, then surface the failure loudly.
            try {
              runner.cancel(prior.ownership);
            } catch {
              // Cancel is best effort next to the real error.
            }
            await runImageCleanups(resumeCleanups);
            throw error;
          }
          // Staging ownership transfers to the shared settle below: a new
          // park carries it into the suspension, terminal settle cleans it.
          pendingImageCleanups.push(...resumeCleanups);
        } else {
          if (prior && prior.calls.some((call) => hasUserMessageAfterToolCall(messages, call.toolCallId))) {
            // Our own transcript moved on without delivering (abort, reject,
            // retry): cancel the stale suspension and start fresh instead
            // of blocking the session behind the suspended guard.
            dropWorkspaceSuspension(skey);
            try {
              runner.cancel(prior.ownership);
            } catch {
              // Cancel is best effort next to a fresh turn.
            }
            await runImageCleanups(prior.imageCleanups);
          }
          const config = await loadProviderConfig(signal);
          lean = config.lean;
          if (lean && !config.bridgeEnabled) throw new Error("Lean mode requires providerBridge to be enabled.");
          const previousResume = hasPriorAssistantTurn ? resumeByModel.get(model.id) : undefined;
          let stored: AgySessionRecord | undefined;
          if (hasPriorAssistantTurn) {
            try {
              stored = await getProviderResume(dir, sessionId);
            } catch {
              // Session-store failures must never block a turn.
            }
          }
          const bridgedTools = config.bridgeEnabled
            ? projectBridgeTools(options?.tools ?? deps.tools ?? [], {
                reserved: lean ? LEAN_RESERVED_TOOL_NAMES : BUILTIN_BRIDGE_TOOL_NAMES,
              })
            : [];
          // Distinguish an explicit opt-out from a live bridge with no projected Pi tools.
          activeBridgeToolsKey = config.bridgeEnabled ? bridgeToolsFingerprint(bridgedTools) : "bridge-off";
          const resume = planProviderResume({
            messages,
            modelId: model.id,
            lean,
            stored,
            previousResume,
            cachedSync: syncByModel.get(model.id),
            systemPromptHash: activeSystemPromptHash,
            bridgeToolsKey: activeBridgeToolsKey,
          });
          if (resume.restoredSync) syncByModel.set(model.id, resume.restoredSync);
          if (resume.conversationRestarted) resumeByModel.delete(model.id);
          let prompt: string;
          if (resume.prompt.kind === "delta") {
            const deltaMessages = resume.prompt.messages;
            const staged = await stageImages(collectImageBlocks(deltaMessages), dir);
            pendingImageCleanups.push(staged.cleanup);
            prompt = renderProviderDeltaPrompt(deltaMessages, staged.paths);
          } else {
            // Materialize attached images as files agy's tools can open;
            // paths render inline, failures degrade to omitted notes. Held
            // for the driver turn: terminal settle below cleans it, a park
            // carries it into the suspension.
            const staged = await stageImages(collectImageBlocks(messages), dir);
            pendingImageCleanups.push(staged.cleanup);
            prompt = renderProviderPrompt(messages, systemPrompt || undefined, staged.paths, {
              bridgeEnabled: config.bridgeEnabled,
              bridgedToolNames: bridgedTools.map((tool) => tool.name),
            });
          }
          turnDiagnostics = {
            promptMode: resume.prompt.kind,
            promptFallbackReason: resume.prompt.kind === "full" ? resume.prompt.reason : undefined,
            ...(resume.conversationRestarted ? { conversationRestarted: true } : {}),
            deniedActions: providerWorkspaces.get(skey)?.diagnostics?.deniedActions,
          };
          if (providerWorkspaces.get(skey) !== workspace) throw new Error("agy provider session was closed");
          workspace.diagnostics = turnDiagnostics;
          // Capture before execution: later invocations can resolve a different
          // profile while this child remains parked on its original target.
          executedRawModelId = validateAgyModelId(
            turnModel.effort ? `${turnModel.full}-${turnModel.effort}` : turnModel.full,
          );
          startActivity(lean, executedRawModelId);
          end = await runner.run({
            fullModel: turnModel.full,
            effort: turnModel.effort,
            prompt,
            dir,
            signal,
            timeoutMs: deps.timeoutMs ?? PROVIDER_TURN_TIMEOUT_MS,
            resumeConversationId: resume.resumeConversationId,
            usageBaseline: resume.usageBaseline,
            skipPermissions: deps.skipPermissions ?? true,
            lean,
            plannedBridgeEnabled: config.bridgeEnabled,
            bridgedTools,
            callbacks,
          });
        }

        if (end.kind === "parked") {
          setActivityStatus(undefined);
          // Bridged Pi tool call(s): end any open blocks, then emit REAL
          // shadow toolCall blocks so Pi executes them with normal
          // permissions, approvals, and review. The Pi turn delivering the
          // matching toolResults resumes this driver turn.
          closeThinkingBlock();
          closeTextBlock();
          const parks = end.parks && end.parks.length > 0 ? end.parks : [end.park];
          const calls: SuspendedToolCall[] = [];
          const toolCalls: Array<{
            type: "toolCall";
            id: string;
            name: string;
            arguments: Record<string, unknown>;
          }> = [];
          for (const park of parks) {
            const toolCallId = `agybridge-${randomBytes(8).toString("hex")}`;
            calls.push({ toolCallId, park });
            toolCalls.push({
              type: "toolCall",
              id: toolCallId,
              name: park.toolName,
              arguments: park.args,
            });
          }
          end.ownership?.assertValid();
          if (providerWorkspaces.get(skey) !== workspace) throw new Error("agy provider session was closed");
          workspace.suspended = {
            runner,
            ownership: end.ownership,
            calls,
            rawModelId: executedRawModelId,
            modelId: model.id,
            systemPrompt: activeSystemPrompt,
            bridgeToolsKey: activeBridgeToolsKey,
            lean,
            imageCleanups: pendingImageCleanups,
            diagnostics: turnDiagnostics,
          };
          for (const toolCall of toolCalls) {
            output.content.push(toolCall);
            const toolIndex = output.content.length - 1;
            stream.push({ type: "toolcall_start", contentIndex: toolIndex, partial: output });
            stream.push({ type: "toolcall_end", contentIndex: toolIndex, toolCall, partial: output });
          }
          applyNormalizedUsage(output.usage, end.usage);
          output.stopReason = "toolUse";
          stream.push({ type: "done", reason: output.stopReason, message: output });
          stream.end();
          return;
        }
        const result = end.result;
        // A late completion must not attach its usage to a newer prompt (or
        // recreate a diagnostic after shutdown cleared it).
        const currentWorkspace = providerWorkspaces.get(skey);
        if (currentWorkspace && turnDiagnostics && currentWorkspace.diagnostics === turnDiagnostics) {
          const cacheReadTokens = result.usage?.cacheRead;
          currentWorkspace.diagnostics = {
            ...turnDiagnostics,
            deniedActions: result.deniedActions?.length,
            ...(result.nativeDenials?.length
              ? {
                  nativeDenials: [
                    ...new Set(result.nativeDenials.map((denial) => denial.action ?? "native tool")),
                  ].slice(0, 8),
                }
              : {}),
            ...(cacheReadTokens !== undefined && cacheReadTokens > 0 ? { cacheReadTokens } : {}),
          };
        }
        setActivityStatus(undefined);

        closeThinkingBlock();
        // The terminal result is authoritative; activity and the empty-result
        // fallback supply content only when that result has no answer.
        let finalText = result.text ||
          (result.activity.length > 0 ? result.activity.join("\n") : "(agy returned no text)");
        if (result.truncated) finalText += "\n\n[truncated: agy response exceeded the provider cap]";
        if (result.deniedActions && result.deniedActions.length > 0) {
          finalText += `\n\n[warning: agy reported ${result.deniedActions.length} denied action(s) alongside this response]`;
        }
        for (const warning of result.warnings ?? []) {
          finalText += `\n\n[warning: ${warning}]`;
        }
        if (result.aborted) finalText += "\n\n[note: turn cancelled — response is partial]";
        else if (result.timedOut) finalText += "\n\n[note: turn timed out — response is partial]";
        // The terminal answer owns the last reply: it replaces that step's
        // streamed draft, while the narration of earlier steps stays where it
        // streamed. Only the tail can be authoritative, never the whole turn,
        // or the earlier steps' text would repeat inside the final block.
        const lastText = textBlocks.length > 0 ? textBlocks[textBlocks.length - 1] : -1;
        const earlierText = textBlocks
          .slice(0, -1)
          .map((index) => (output.content[index] as { text: string }).text)
          .join("");
        const answer =
          earlierText && finalText.startsWith(earlierText)
            ? finalText.slice(earlierText.length)
            : finalText;
        if (lastText === -1) {
          const index = startTextBlock();
          (output.content[index] as { text: string }).text = finalText;
          closeTextBlock();
        } else if (openText === lastText) {
          (output.content[lastText] as { text: string }).text = answer;
          closeTextBlock();
        } else if (
          answer.length > 0 &&
          answer !== (output.content[lastText] as { text: string }).text
        ) {
          // A thought closed the last reply, so appending keeps the turn's
          // order: reasoning, the reply it produced, then the final answer.
          const index = startTextBlock();
          (output.content[index] as { text: string }).text = answer;
          closeTextBlock();
        }

        applyNormalizedUsage(output.usage, result.usage);
        // Partial turns must never masquerade as clean stops: surface the
        // real terminal state so Pi retries or reports instead of accepting
        // truncated text as a complete answer.
        if (result.aborted) output.stopReason = "aborted";
        else if (result.timedOut) output.stopReason = "length";
        else output.stopReason = "stop";
        if (result.conversationId) {
          resumeByModel.set(model.id, { id: result.conversationId, lean });
          const consumed = transcriptAnchor(messages);
          const syncState: ConversationSyncState | undefined =
            result.aborted || result.timedOut
              ? undefined
              : {
                  conversationId: result.conversationId,
                  systemPromptHash: activeSystemPromptHash,
                  bridgeToolsKey: activeBridgeToolsKey,
                  syncedInputCount: consumed.count,
                  syncedInputFingerprint: consumed.fingerprint,
                  syncedAssistantFingerprint: transcriptFingerprint([output]),
                  ...(result.usageSnapshot ? { usageSnapshot: result.usageSnapshot } : {}),
                };
          if (syncState) syncByModel.set(model.id, syncState);
          else syncByModel.delete(model.id);
          const latestUser = [...messages].reverse().find((message) => message.role === "user");
          const summary = textOfContent(latestUser?.content).trim().slice(0, 80) || undefined;
          try {
            // Preserve a delegation-recorded agent: provider turns must not
            // wipe the agent that /agy continue would otherwise restore.
            const prior = await getSession(dir).catch(() => undefined);
            // Native resume still keys on model.id. Delegation needs the exact
            // CLI ID, including the concrete Gemini tier represented by the
            // catalog's base + effort pair (never the normalized Pi ID).
            await saveSession(
              dir,
              result.conversationId,
              model.id,
              undefined,
              summary,
              prior?.last_agent,
              executedRawModelId,
              syncState
                ? anchorForTurn(consumed, {
                    assistantFingerprint: syncState.syncedAssistantFingerprint,
                    systemPromptHash: syncState.systemPromptHash,
                    bridgeToolsKey: syncState.bridgeToolsKey,
                    lean,
                    ...(result.usageSnapshot ? { usageSnapshot: result.usageSnapshot } : {}),
                  })
                : { ...consumed, ...(lean ? { provider_lean: true } : {}) },
              sessionId,
            );
          } catch {
            // Recording failures must never fail a completed turn.
          }
        }
        stream.push({ type: "done", reason: output.stopReason, message: output });
        stream.end();
        await runImageCleanups(pendingImageCleanups);
      } catch (error) {
        syncByModel.delete(model.id);
        setActivityStatus(undefined);
        output.stopReason = signal.aborted ? "aborted" : "error";
        output.errorMessage = error instanceof Error ? error.message : String(error);
        stream.push({ type: "error", reason: output.stopReason, error: output });
        stream.end();
        await runImageCleanups(pendingImageCleanups);
      }
    })();

    return stream;
  };
}
