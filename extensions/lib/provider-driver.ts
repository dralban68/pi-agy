/**
 * Persistent agy driver for provider turns.
 *
 * One long-lived `agy --input-format stream-json --output-format stream-json`
 * child per profile (working directory + model + effort + permissions).
 * Turns serialize through a per-driver queue; each turn is one
 * `{"event":"user",...}` stdin line, and stdout NDJSON (`init` / `step_update`
 * / `result`) is routed to the active turn.
 *
 * Reuse rules: a turn reuses the live child when the profile matches and the
 * requested conversation matches the bound one (including both unset — agy
 * keeps the conversation natively, so follow-ups skip cold start and OAuth
 * refresh). Anything else recycles the child (kill + respawn) with a recorded
 * reason. Abort/timeout kills the child — a single turn cannot be cancelled
 * reliably headless — and partial text settles with an explicit flag, never
 * as a clean stop. Idle children are reaped; `close()` disposes everything
 * (wire to `session_shutdown`).
 *
 * Terminal envelopes fail closed, mirroring the per-turn runner this
 * replaces: only SUCCESS/OK statuses are accepted, and a denied run with no
 * response rejects instead of answering empty.
 */

import { StringDecoder } from "node:string_decoder";

import type { ChildProcess } from "node:child_process";
import { attachAgentStdio, type AgentStdio } from "@juanbenjumea/pi-agent-runtime";

import { getSpawn, killProcessTree } from "./spawn.js";
import { collectAgyWarnings } from "./stderr.js";
import { AGY_AUTH_PROGRESS, AGY_AUTH_RECOVERY, isAgyAuthFailure } from "./auth.js";
import {
  formatSubagentCounts,
  summarizeObservedSubagents,
  type AgySubagentSummary as SubagentSummary,
} from "./subagents.js";
import {
  accumulateRunResult,
  appendStreamChunk,
  formatStepProgress,
  parseStreamLine,
  type AgyRunResult,
} from "./stream.js";
import type {
  AgyProviderEffort,
} from "./provider-models.js";
import {
  diffAgyUsage,
  normalizeAgyUsage,
  validateAgyUsage,
  ZERO_USAGE_BASELINE,
  type NormalizedProviderUsage,
  type ValidatedAgyUsage,
} from "./provider-usage.js";

export interface ProviderDriverProfile {
  dir: string;
  fullModel: string;
  effort?: AgyProviderEffort;
  skipPermissions: boolean;
  /** Bridge config dir for an extra `--add-dir` (MCP tool discovery). */
  bridgeDir?: string;
  /** In-memory identity: a restarted bridge can reuse the same path and port. */
  bridgeInstance?: symbol;
  /** Image staging root for an extra `--add-dir` (sandboxed file reads). */
  imageRoot?: string;
  /** Fingerprint of the bridged Pi-tool catalog; changes recycle (fresh ListTools). */
  bridgeTools?: string;
  /** Session-only `--settings` JSON (e.g. denying shadowed built-in tools). */
  settingsJson?: string;
  /** Private agy home and the staged agent to select; never used for stock turns. */
  lean?: { home: string; agent: string };
}

export interface ProviderDriverTurn {
  /** Stable across phases, even when Pi replaces the abort signal. */
  owner?: symbol;
  prompt: string;
  resumeConversationId?: string;
  /**
   * Cumulative usage snapshot this process has not seen yet (it comes from the
   * session store after a restart). Used only when this driver remembers
   * nothing about the conversation, so a recycled child still reports the
   * turn's own tokens instead of a blank row.
   */
  usageBaseline?: ValidatedAgyUsage;
  signal: AbortSignal;
  timeoutMs: number;
  onText?: (delta: string) => void;
  onThinking?: (delta: string) => void;
  onActivity?: (label: string) => void;
}

export interface ProviderDriverOutcome {
  text: string;
  truncated: boolean;
  aborted?: boolean;
  timedOut?: boolean;
  conversationId?: string;
  activity: string[];
  deniedActions?: Array<{ action?: string; display_name?: string }>;
  /** Native tool calls refused by agy's permission check during this phase. */
  nativeDenials?: Array<{ action?: string; display_name?: string }>;
  /** Validated per-turn native usage delta, when a same-generation baseline is known. */
  usage?: NormalizedProviderUsage;
  /** Cumulative conversation usage after this turn, for the session store. */
  usageSnapshot?: ValidatedAgyUsage;
}

/** A bridged Pi-tool call parked mid-turn: agy waits on the MCP response. */
export interface DriverPark {
  callId: string;
  toolName: string;
  args: Record<string, unknown>;
}

/**
 * One phase of a driver turn ends parked (resume with continueTurn after
 * delivering tool results) or done (terminal outcome).
 */
export type DriverTurnEnd =
  | { kind: "done"; outcome: ProviderDriverOutcome }
  | { kind: "parked"; park: DriverPark; parks: DriverPark[]; usage?: NormalizedProviderUsage };

export interface ProviderDriverStats {
  spawns: number;
  turns: number;
  reuses: number;
  recycles: number;
  lastRecycleReason?: string;
}

export interface ProviderDriverSnapshot {
  state: "idle" | "running" | "dead";
  pid?: number;
  /** Aggregate of the live turn's subagent observations; absent when none. */
  subagents?: SubagentSummary;
  boundConversationId?: string;
  stats: ProviderDriverStats;
  lifecycle: string[];
}

/**
 * Idle children are reaped so stale auth/processes never linger. The window
 * matches the upstream prompt-cache lifetime, so a pause inside it keeps the
 * warm child instead of paying a cold start and a re-primed usage baseline for
 * a turn whose prefix is still cached server-side.
 */
export const PROVIDER_DRIVER_IDLE_MS = 15 * 60_000;
/**
 * How many conversations keep a committed usage baseline across recycles.
 * agy reports conversation-cumulative usage (verified live across processes),
 * so a bounded map lets a respawned driver still report the real delta.
 */
const USAGE_BASELINE_LIMIT = 8;
/** Cap streamed response text per turn. */
const MAX_TURN_TEXT_CHARS = 512_000;
const MAX_ACTIVITY_ENTRIES = 32;
const MAX_STDERR_TAIL_BYTES = 8_000;
const LIFECYCLE_LIMIT = 24;
const QUOTA_REJECTION_STATUSES = new Set(["RESOURCE_EXHAUSTED", "RATE_LIMITED", "429"]);
const QUOTA_REJECTION_DETAIL = /\b(?:resource[_ -]exhausted|rate[_ -]limit(?:ed| exceeded)?|quota[_ ](?:has been )?(?:exhausted|exceeded|reached)|insufficient[_ ]quota|exceed(?:ed|s|ing)? (?:your |the )?quota|(?:http|status(?: code)?|error)[: ]+429)\b/i;

interface TurnPhase {
  resolve: (end: DriverTurnEnd) => void;
  reject: (error: Error) => void;
}

/** Wall-clock cap for a suspended (parked) turn without Pi progress. */
export const SUSPENDED_TURN_MAX_MS = 30 * 60_000;
/**
 * Silence tolerance for a live provider phase. This is not a step timeout:
 * agy can legitimately emit nothing while one shell tool or one large edit
 * runs, and the old flat ten-minute cap killed those turns while they were
 * still working. A phase now fails on silence, so productive work survives.
 */
export const PROVIDER_TURN_INACTIVITY_MS = 15 * 60_000;
/** Micro-batch window for collecting parallel bridged MCP tool calls into one Pi turn. */
export const PROVIDER_PARK_BATCH_MS = 15;

interface ActiveTurn {
  owner?: symbol;
  signal: AbortSignal;
  timeoutMs: number;
  onText?: (delta: string) => void;
  onThinking?: (delta: string) => void;
  onActivity?: (label: string) => void;
  text: string;
  truncated: boolean;
  activity: string[];
  seenActivity: Set<string>;
  runResult: AgyRunResult;
  /** Most recent validated single-step agent_response usage seen in the current phase. */
  lastStepUsage?: NormalizedProviderUsage;
  /** Process outcome is final; pendingTerminal may still own continuation delivery. */
  settled: boolean;
  /** Suspended mid-turn on a parked bridge call: child alive, timers off. */
  suspended: boolean;
  /** Parks collected in the current micro-batch before flushing to Pi. */
  pendingParks: DriverPark[];
  /** Micro-batch flush timer. */
  parkBatchTimer?: NodeJS.Timeout;
  /** Live waiter for the current phase (turn() or continueTurn()). */
  phase?: TurnPhase;
  /** Terminal envelope received during a park; owned until consumed or abandoned. */
  pendingTerminal?: { kind: "done"; end: DriverTurnEnd } | { kind: "error"; error: Error };
  timer?: NodeJS.Timeout;
  /** Re-armed on every stream line: fires only on silence. */
  inactivityTimer?: NodeJS.Timeout;
  suspendedTimer?: NodeJS.Timeout;
  onAbort?: () => void;
  writeError?: string;
}

function profileKey(profile: ProviderDriverProfile): string {
  return `${profile.dir}::${profile.fullModel}::${profile.effort ?? ""}::${profile.skipPermissions ? "skip" : "ask"}::${profile.bridgeDir ?? ""}::${profile.bridgeTools ?? ""}::${profile.imageRoot ?? ""}::${profile.settingsJson ?? ""}::${profile.lean?.home ?? ""}::${profile.lean?.agent ?? ""}`;
}

export class AgyProviderDriver {
  private worker?: { child: ChildProcess; stdio: AgentStdio };
  private generation = 0;
  private profile?: ProviderDriverProfile;
  private boundConversationId?: string;
  /** Committed cumulative usage snapshot for the live child's bound conversation. */
  private usageBaseline?: ValidatedAgyUsage;
  /**
   * Last committed cumulative snapshot per conversation id, so a recycled child
   * that resumes the same conversation keeps differing instead of re-priming and
   * reporting an empty usage row. Insertion order is recency.
   */
  private readonly usageByConversation = new Map<string, ValidatedAgyUsage>();
  private active?: ActiveTurn;
  private queue: Promise<void> = Promise.resolve();
  private idleTimer?: NodeJS.Timeout;
  private readonly idleMs: number;
  private readonly parkBatchMs: number;
  private readonly inactivityMs: number;
  private lineBuffer = "";
  /** A discarded oversized record is still arriving: skip to the next newline. */
  private discardingRecord = false;
  /**
   * Stdout lines that arrived with no turn to route to (startup chatter,
   * eager single-shot processes). Replayed into the first turn on this
   * process incarnation, then dropped — late lines between settled turns
   * belong to no turn and must never leak into the next one.
   */
  private pendingLines: string[] = [];
  private primed = false;
  private static readonly MAX_PENDING_LINES = 64;
  private stderrWarningBuffer = "";
  private readonly stderrWarnings = new Set<string>();
  private stats: ProviderDriverStats = { spawns: 0, turns: 0, reuses: 0, recycles: 0 };
  private lifecycle: string[] = [];
  private closed = false;

  constructor(options?: { idleMs?: number; parkBatchMs?: number; inactivityMs?: number }) {
    this.idleMs = options?.idleMs ?? PROVIDER_DRIVER_IDLE_MS;
    this.parkBatchMs = options?.parkBatchMs ?? PROVIDER_PARK_BATCH_MS;
    this.inactivityMs = options?.inactivityMs ?? PROVIDER_TURN_INACTIVITY_MS;
  }

  private clearInactivityTimer(turn: ActiveTurn): void {
    if (turn.inactivityTimer) {
      clearTimeout(turn.inactivityTimer);
      turn.inactivityTimer = undefined;
    }
  }

  /**
   * Arm the silence watchdog for the current phase. Every parsed stream line
   * re-arms it; a parked phase clears it because agy is waiting on Pi, not on
   * itself.
   */
  private armInactivityTimer(turn: ActiveTurn): void {
    this.clearInactivityTimer(turn);
    if (this.closed) return;
    const limit = Math.max(1, this.inactivityMs);
    turn.inactivityTimer = setTimeout(() => {
      turn.inactivityTimer = undefined;
      if (this.active !== turn || turn.settled || turn.suspended) return;
      const quiet = limit >= 60_000 ? `${Math.round(limit / 60_000)}m` : `${limit}ms`;
      this.interruptTurn(
        turn,
        "timedOut",
        `agy provider turn went quiet for ${quiet} with no stream activity; the child was stopped${turn.writeError ? ` (stdin: ${turn.writeError})` : ""}`,
      );
    }, limit);
    (turn.inactivityTimer as unknown as { unref?: () => void }).unref?.();
  }

  /**
   * Submit a turn; concurrent turns queue behind the active one. Resolves
   * with the first phase end: terminal `done`, or `parked` when agy calls a
   * bridged Pi tool (resume with continueTurn after delivering results).
   */
  turn(profile: ProviderDriverProfile, turn: ProviderDriverTurn): Promise<DriverTurnEnd> {
    if (this.closed) return Promise.reject(new Error("agy provider driver is closed"));
    if (turn.signal.aborted) return Promise.reject(new Error("agy provider turn was cancelled"));
    const run = this.queue.then(() => this.runTurn(profile, turn));
    // A rejection must not break the chain for later turns.
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Called when parked bridge calls are orphaned (never completed). */
  onParksOrphaned?: (message: string) => void;

  /**
   * Accept a parked bridge call for the active turn. Collects parallel
   * calls within `parkBatchMs` into a single Pi turn, then suspends the turn
   * (timers off, child alive) and ends the current phase as parked.
   * Returns false when no turn can take the park — the caller must fail it.
   */
  notifyPark(park: DriverPark): boolean {
    const turn = this.active;
    if (!turn || turn.settled || turn.suspended || !turn.phase) return false;
    turn.pendingParks.push(park);
    if (turn.timer) {
      clearTimeout(turn.timer);
      turn.timer = undefined;
    }
    this.log(`park:${park.toolName}`);
    if (!turn.parkBatchTimer) {
      if (this.parkBatchMs <= 0) {
        this.flushParks(turn);
      } else {
        turn.parkBatchTimer = setTimeout(() => {
          turn.parkBatchTimer = undefined;
          this.flushParks(turn);
        }, this.parkBatchMs);
        (turn.parkBatchTimer as unknown as { unref?: () => void }).unref?.();
      }
    }
    return true;
  }

  private clearParkBatchTimer(turn: ActiveTurn): void {
    if (turn.parkBatchTimer) {
      clearTimeout(turn.parkBatchTimer);
      turn.parkBatchTimer = undefined;
    }
  }

  private flushParks(turn: ActiveTurn): void {
    if (this.active !== turn || turn.settled || turn.suspended || !turn.phase || turn.pendingParks.length === 0) {
      return;
    }
    const parks = turn.pendingParks;
    turn.pendingParks = [];
    turn.suspended = true;
    // Pi owns the turn now; agy waiting on a parked tool is not silence.
    this.clearInactivityTimer(turn);
    // Keep this deadline through terminal-awaiting-consumption too: a lost
    // Pi continuation must not hold the child, parks, images or driver forever.
    turn.suspendedTimer = setTimeout(() => {
      if (this.active !== turn || (!turn.pendingTerminal && (turn.settled || !turn.suspended))) return;
      turn.suspendedTimer = undefined;
      this.killChild();
      this.abandonTurn(turn, new Error("agy provider turn was abandoned while awaiting Pi tools"));
    }, SUSPENDED_TURN_MAX_MS);
    (turn.suspendedTimer as unknown as { unref?: () => void }).unref?.();
    const phase = turn.phase;
    turn.phase = undefined;
    const usage = turn.lastStepUsage;
    phase.resolve({ kind: "parked", park: parks[0], parks, ...(usage ? { usage } : {}) });
  }

  private clearSuspendedTimer(turn: ActiveTurn): void {
    if (turn.suspendedTimer) {
      clearTimeout(turn.suspendedTimer);
      turn.suspendedTimer = undefined;
    }
  }

  private failParksOrphaned(message: string): void {
    try {
      this.onParksOrphaned?.(message);
    } catch {
      // A failing orphan hook must never break turn teardown.
    }
  }

  /** Abandonment has no future consumer: orphan parks once and release ownership. */
  private abandonTurn(turn: ActiveTurn, error: Error): void {
    if (this.active !== turn) return;
    this.clearParkBatchTimer(turn);
    const parked = turn.suspended || turn.pendingParks.length > 0 || !!turn.pendingTerminal;
    // Teardown must also release a retained terminal, but must never replace it
    // with an abort/transport failure during ordinary terminal settlement.
    turn.pendingParks = [];
    turn.pendingTerminal = undefined;
    turn.suspended = false;
    if (parked) this.failParksOrphaned(error.message);
    if (turn.settled) {
      this.active = undefined;
      this.clearSuspendedTimer(turn);
      this.clearInactivityTimer(turn);
      this.armIdleTimer();
    } else {
      this.settleError(turn, error);
    }
  }

  private interruptTurn(turn: ActiveTurn, flag: "aborted" | "timedOut", message: string): void {
    if (turn.settled || this.active !== turn) return;
    this.killChild();
    if (turn.suspended || turn.pendingParks.length > 0) this.abandonTurn(turn, new Error(message));
    else if (turn.text) this.settleDone(turn, flag === "aborted" ? { aborted: true } : { timedOut: true });
    else this.settleError(turn, new Error(message));
  }

  /**
   * Resume a suspended turn after its parked calls were completed.
   * Re-arms the full turn timeout (round-trips wait on user approvals) and
   * waits for the next phase end. Signal, timeout, and callbacks rebind to
   * the current Pi turn: the previous turn's stream — and its abort signal
   * — are over, and a stale abort must never kill the resumed child.
   */
  continueTurn(options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
    onText?: (delta: string) => void;
    onThinking?: (delta: string) => void;
    onActivity?: (label: string) => void;
  }): Promise<DriverTurnEnd> {
    const turn = this.active;
    if (this.closed) throw new Error("agy provider driver was closed");
    if (turn?.pendingTerminal) {
      const terminal = turn.pendingTerminal;
      turn.pendingTerminal = undefined;
      this.clearSuspendedTimer(turn);
      this.active = undefined;
      this.armIdleTimer();
      return terminal.kind === "done" ? Promise.resolve(terminal.end) : Promise.reject(terminal.error);
    }
    if (!turn || turn.settled || !turn.suspended) {
      throw new Error("agy provider driver has no suspended turn");
    }
    if (!this.worker) throw new Error("agy provider turn lost its process while suspended");
    return new Promise<DriverTurnEnd>((resolve, reject) => {
      // Install the phase waiter before registering an abort listener: an
      // already-aborted signal may settle synchronously.
      turn.phase = { resolve, reject };
      turn.suspended = false;
      turn.lastStepUsage = undefined;
      this.clearSuspendedTimer(turn);
      if (options?.onText) turn.onText = options.onText;
      if (options?.onThinking) turn.onThinking = options.onThinking;
      if (options?.onActivity) turn.onActivity = options.onActivity;
      if (options?.timeoutMs !== undefined) turn.timeoutMs = options.timeoutMs;
      if (turn.onAbort) {
        turn.signal.removeEventListener("abort", turn.onAbort);
        turn.onAbort = undefined;
      }
      {
        if (options?.signal) turn.signal = options.signal;
        const onAbort = (): void => {
          this.interruptTurn(turn, "aborted", "agy provider turn was cancelled");
        };
        turn.onAbort = onAbort;
        turn.signal.addEventListener("abort", onAbort, { once: true });
        if (turn.signal.aborted) onAbort();
      }
      if (turn.settled) return;
      turn.timer = setTimeout(() => {
        // A resumed timeout kills the hung child like a fresh one: never
        // leave it running to be reused.
        this.interruptTurn(turn, "timedOut", "agy provider turn timed out");
      }, Math.max(1, Math.min(PROVIDER_TURN_TIMEOUT_MS, turn.timeoutMs)));
      (turn.timer as unknown as { unref?: () => void }).unref?.();
      this.armInactivityTimer(turn);
    });
  }

  /** Abandon the active turn (suspended or not): kill the child and fail loudly. */
  cancelSuspended(message: string, owner?: symbol): void {
    const turn = this.active;
    if (!turn || (owner !== undefined && turn.owner !== owner)) return;
    this.killChild();
    this.abandonTurn(turn, new Error(message));
  }

  snapshot(): ProviderDriverSnapshot {
    return {
      state: this.worker ? (this.active ? "running" : "idle") : "dead",
      pid: this.worker?.child.pid,
      subagents: summarizeObservedSubagents(this.active?.runResult.subagents),
      boundConversationId: this.boundConversationId,
      stats: { ...this.stats },
      lifecycle: [...this.lifecycle],
    };
  }

  /** Kill the child and reset; the next turn respawns lazily. */
  async close(): Promise<void> {
    this.closed = true;
    this.clearIdleTimer();
    if (this.active) {
      // Never strand a caller or an outstanding park on shutdown.
      this.abandonTurn(this.active, new Error("agy provider driver was closed"));
    }
    this.killChild();
  }

  private log(event: string): void {
    this.lifecycle.push(`${new Date().toISOString()} ${event}`);
    if (this.lifecycle.length > LIFECYCLE_LIMIT) {
      this.lifecycle.splice(0, this.lifecycle.length - LIFECYCLE_LIMIT);
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.closed) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (!this.active && this.worker) {
        this.log("idle-reap");
        this.killChild();
        this.worker = undefined;
        this.profile = undefined;
        this.boundConversationId = undefined;
      }
    }, this.idleMs);
    (this.idleTimer as unknown as { unref?: () => void }).unref?.();
  }

  private recycleReason(profile: ProviderDriverProfile, resume?: string): string | undefined {
    if (!this.worker || !this.profile) return "no-process";
    const bridgeChanged = this.profile.bridgeInstance !== profile.bridgeInstance;
    if (bridgeChanged || profileKey(this.profile) !== profileKey(profile)) {
      if (this.profile.dir !== profile.dir) return "dir-changed";
      if (this.profile.fullModel !== profile.fullModel) return "model-changed";
      if ((this.profile.effort ?? "") !== (profile.effort ?? "")) return "effort-changed";
      if (bridgeChanged || (this.profile.bridgeDir ?? "") !== (profile.bridgeDir ?? "")) return "bridge-changed";
      if ((this.profile.imageRoot ?? "") !== (profile.imageRoot ?? "")) return "images-changed";
      if ((this.profile.bridgeTools ?? "") !== (profile.bridgeTools ?? "")) return "tools-changed";
      if ((this.profile.settingsJson ?? "") !== (profile.settingsJson ?? "")) return "settings-changed";
      if (this.profile.lean?.home !== profile.lean?.home || this.profile.lean?.agent !== profile.lean?.agent) return "lean-profile-changed";
      return "permissions-changed";
    }
    if ((resume ?? undefined) !== this.boundConversationId) return "conversation-changed";
    return undefined;
  }

  private killChild(): void {
    this.generation += 1;
    const worker = this.worker;
    this.worker = undefined;
    this.profile = undefined;
    this.boundConversationId = undefined;
    this.usageBaseline = undefined;
    // Keep agy's existing cancellation policy, which also escalates a
    // process group after its leader exits while tools are still running.
    if (worker) killProcessTree(worker.child);
  }

  private spawn(profile: ProviderDriverProfile, resume?: string, hint?: ValidatedAgyUsage): void {
    const spawn = getSpawn();
    const args = ["--add-dir", profile.dir, "--model", profile.fullModel];
    if (profile.lean) {
      if (!profile.settingsJson) throw new Error("Lean mode requires the provider deny policy.");
      args.push("--gemini_dir", profile.lean.home, "--agent", profile.lean.agent);
    }
    if (profile.effort) args.push("--effort", profile.effort);
    if (resume) args.push("--conversation", resume);
    if (profile.skipPermissions) args.push("--dangerously-skip-permissions");
    if (profile.settingsJson) args.push("--settings", profile.settingsJson);
    if (profile.bridgeDir) args.push("--add-dir", profile.bridgeDir);
    if (profile.imageRoot) args.push("--add-dir", profile.imageRoot);
    // Transcript text is data, never CLI input. Without this, a turn whose
    // message begins with one of agy's own commands fails outright: agy
    // answers "/help is answered by the CLI itself and is unavailable with
    // --input-format stream-json". With it, the text reaches the model.
    // Verified against agy 1.5.13.
    args.push("--disable-slash-commands");
    // Same flags as the former per-turn spawn, minus `-p`: turns arrive on stdin.
    args.push("--input-format", "stream-json", "--output-format", "stream-json");

    const generation = this.generation;
    const child = spawn("agy", args, {
      cwd: profile.dir,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    this.profile = profile;
    this.boundConversationId = resume ?? undefined;
    // Fresh processes start at known zero cumulative usage. A resumed
    // conversation reuses the snapshot this driver last committed for it (or the
    // one an earlier process recorded), so a recycle still reports the turn's
    // real delta; a conversation never seen here primes instead, so prior
    // session history is never charged to it.
    this.usageBaseline = resume
      ? (this.usageByConversation.get(resume) ?? hint)
      : { ...ZERO_USAGE_BASELINE };
    this.lineBuffer = "";
    this.discardingRecord = false;
    this.pendingLines = [];
    this.primed = false;
    this.stderrWarningBuffer = "";
    this.stderrWarnings.clear();
    this.stats.spawns += 1;
    this.log(`spawn:${child.pid ?? "?"}:${resume ? "resume" : "fresh"}`);

    child.stdin?.on("error", (error: Error) => {
      if (generation !== this.generation) return;
      this.log(`stdin-error:${error.message}`);
    });
    // A worker can exit mid-character; its decoder must not outlive it.
    const decoder = new StringDecoder("utf8");
    child.stdout?.on("data", (data: Buffer) => {
      if (generation !== this.generation) return;
      this.onStdout(decoder.write(data));
    });
    const stdio = attachAgentStdio(child, {
      stderrTailBytes: MAX_STDERR_TAIL_BYTES,
      onStderr: (text) => {
        if (generation !== this.generation) return;
        // agy warns on stderr when it ignores something we asked for (a mode it
        // cannot honor, a model it cannot serve). Silence there hid a real
        // divergence, so warnings become activity on the turn.
        const collected = collectAgyWarnings(this.stderrWarningBuffer + text, this.stderrWarnings);
        this.stderrWarningBuffer = collected.buffer;
        const turn = this.active;
        if (!turn || turn.settled) return;
        for (const warning of collected.warnings) this.pushActivity(turn, `agy: ${warning}`);
        if (collected.authRequired) {
          // Signed out: the child is waiting on a browser flow that cannot
          // complete here, so fail now rather than after the silence window.
          this.pushActivity(turn, AGY_AUTH_PROGRESS);
          this.killChild();
          this.abandonTurn(turn, new Error(AGY_AUTH_RECOVERY));
        }
      },
    });
    this.worker = { child, stdio };
    child.on("error", (error: Error) => {
      if (generation !== this.generation) return;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.failActive(
          "Antigravity CLI is not installed. Install agy: curl -fsSL https://antigravity.google/cli/install.sh | bash",
        );
      } else {
        this.failActive(`agy driver failed: ${error.message}`);
      }
      this.killChild();
    });
    child.on("close", (code: number | null) => {
      if (generation !== this.generation) return;
      const wasActive = this.active && !this.active.settled;
      this.worker = undefined;
      this.profile = undefined;
      this.boundConversationId = undefined;
      this.usageBaseline = undefined;
      this.log(`exit:${code ?? "signal"}`);
      // Abort/timeout paths settle the turn themselves before killing; an
      // unsettled turn here means the child died mid-turn: fail closed.
      if (wasActive) {
        const detail = stdio.stderrTail().trim().slice(0, 300) || this.active?.writeError;
        this.failActive(`agy driver exited mid-turn (code ${code ?? "signal"})${detail ? `: ${detail}` : ""}`);
      }
    });
  }

  private ensureProcess(
    profile: ProviderDriverProfile,
    resume?: string,
    hint?: ValidatedAgyUsage,
  ): void {
    const reason = this.recycleReason(profile, resume);
    if (reason === undefined && this.worker) {
      this.stats.reuses += 1;
      this.log("reuse");
      return;
    }
    if (this.worker) {
      this.stats.recycles += 1;
      this.stats.lastRecycleReason = reason ?? "unknown";
      this.log(`recycle:${reason ?? "unknown"}`);
      this.killChild();
    }
    this.spawn(profile, resume, hint);
  }

  private pushText(turn: ActiveTurn, delta: string): void {
    if (!delta || turn.settled) return;
    const remaining = MAX_TURN_TEXT_CHARS - turn.text.length;
    if (remaining <= 0) {
      turn.truncated = true;
      return;
    }
    const slice = delta.slice(0, remaining);
    turn.text += slice;
    if (slice.length < delta.length) turn.truncated = true;
    try {
      turn.onText?.(slice);
    } catch {
      // Output for a suspended turn whose Pi stream already ended must
      // never crash the driver; the text is still recorded.
    }
  }

  private pushThinking(turn: ActiveTurn, delta: string): void {
    if (!delta || turn.settled) return;
    try {
      turn.onThinking?.(delta);
    } catch {
      // Same dead-stream tolerance as text deltas.
    }
  }

  private pushActivity(turn: ActiveTurn, label: string): void {
    if (turn.settled) return;
    if (!turn.seenActivity.has(label) && turn.activity.length < MAX_ACTIVITY_ENTRIES) {
      turn.seenActivity.add(label);
      turn.activity.push(label);
    }
    try {
      turn.onActivity?.(label);
    } catch {
      // Same dead-stream tolerance as text deltas.
    }
  }

  /** Append live agent_response text, tolerating delta and cumulative shapes. */
  private pushLiveText(turn: ActiveTurn, textDelta?: string, responseText?: string): void {
    if (typeof textDelta === "string" && textDelta) {
      this.pushText(turn, textDelta);
      return;
    }
    if (typeof responseText === "string" && responseText.length > turn.text.length) {
      this.pushText(turn, responseText.slice(turn.text.length));
    }
  }

  private onStdout(text: string): void {
    const chunk = appendStreamChunk(
      this.lineBuffer,
      text,
      undefined,
      this.discardingRecord,
    );
    this.lineBuffer = chunk.lineBuffer;
    this.discardingRecord = chunk.discarding === true;
    const turn = this.active;
    if (!turn || turn.settled) {
      if (!this.primed) {
        this.pendingLines.push(...chunk.lines);
        if (this.pendingLines.length > AgyProviderDriver.MAX_PENDING_LINES) {
          this.pendingLines.splice(0, this.pendingLines.length - AgyProviderDriver.MAX_PENDING_LINES);
        }
      }
      return;
    }
    for (const line of chunk.lines) this.handleLine(turn, line);
  }

  private handleLine(turn: ActiveTurn, line: string): void {
    if (turn.settled) return;
    const parsed = parseStreamLine(line);
    if (!parsed) return;
    // Any parseable line is evidence of life; only silence is a stall.
    this.armInactivityTimer(turn);
    const step = parsed.step_update;
    if (step) {
      const thinkingDelta =
        typeof step.thinking_delta === "string" && step.thinking_delta
          ? step.thinking_delta
          : typeof step.thought_delta === "string" && step.thought_delta
            ? step.thought_delta
            : step.step_type === "thinking" && typeof step.text_delta === "string" && step.text_delta
              ? step.text_delta
              : undefined;
      if (thinkingDelta) this.pushThinking(turn, thinkingDelta);
    }
    if (step?.step_type === "agent_response") {
      this.pushLiveText(turn, step.text_delta, undefined);
      // response_text may arrive on the same record family in other builds.
      const record = step as { response_text?: string };
      if (typeof record.response_text === "string") {
        this.pushLiveText(turn, undefined, record.response_text);
      }
      if (step.state === "DONE" && step.usage !== undefined) {
        const validatedStepUsage = validateAgyUsage(step.usage);
        const normalized = validatedStepUsage ? normalizeAgyUsage(validatedStepUsage) : undefined;
        if (normalized && normalized.totalTokens > 0) {
          turn.lastStepUsage = normalized;
        }
      }
    }
    // Shared accumulator: terminal status, usage, denied actions, and
    // conversation ids track exactly like the former per-turn runner. It runs
    // before the label so a subagent's own step is already counted.
    turn.runResult = accumulateRunResult(parsed, turn.runResult);
    const progress = formatStepProgress(parsed);
    if (progress && !parsed.result) {
      // A subagent label loses its shape as a single line; the turn's own
      // observations still know how many children are in flight.
      const summary = step?.step_type === "subagent"
        ? summarizeObservedSubagents(turn.runResult.subagents)
        : undefined;
      this.pushActivity(turn, summary ? `${progress} · ${formatSubagentCounts(summary)}` : progress);
    }
    if (parsed.event === "result" || parsed.result) {
      this.settleFromResult(turn);
    }
  }

  private settleFromResult(turn: ActiveTurn): void {
    if (turn.settled) return;
    const result = turn.runResult;
    const status = result.terminal_status;
    if (status && status !== "SUCCESS" && status !== "OK") {
      const detail = result.terminal_error ? `: ${result.terminal_error}` : "";
      const quotaHint = QUOTA_REJECTION_STATUSES.has(status) ||
        QUOTA_REJECTION_DETAIL.test(result.terminal_error ?? "");
      const recovery = quotaHint
        ? "\nCheck /agy usage for quota and reset times, or select a model from a different quota family with /model."
        : "";
      this.settleError(
        turn,
        new Error(
          isAgyAuthFailure(result.terminal_error)
            ? `${AGY_AUTH_RECOVERY} (agy said: ${result.terminal_error})`
            : `agy provider turn failed (${status})${detail}${recovery}`,
        ),
      );
      return;
    }
    // The terminal response is authoritative when present (identical final
    // text to the per-turn runner); streamed deltas already reached the UI.
    // Presence, not truthiness: an explicit empty response is still an answer,
    // and `!response_complete` alone missed it because an empty string sets the
    // flag too.
    const terminalText = result.response_complete ? (result.response ?? "") : undefined;
    const text = terminalText ?? turn.text;
    // Content, not completeness — the same test the one-shot runner applies
    // (spawn.ts). A turn that denied everything and said nothing is a failure,
    // even though its envelope is complete.
    if ((result.denied_actions?.length ?? 0) > 0 && !text.trim()) {
      this.settleError(
        turn,
        new Error(
          "agy denied all actions for this turn with no response; retry with a narrower request or enable permissions",
        ),
      );
      return;
    }
    let capped = text;
    if (capped.length > MAX_TURN_TEXT_CHARS) {
      capped = capped.slice(0, MAX_TURN_TEXT_CHARS);
      turn.truncated = true;
    }
    let usage: NormalizedProviderUsage | undefined = turn.lastStepUsage;
    const validatedUsage = validateAgyUsage(result.usage);
    if (validatedUsage) {
      if (!usage && this.usageBaseline) {
        usage = diffAgyUsage(validatedUsage, this.usageBaseline);
      }
      this.usageBaseline = validatedUsage;
      this.rememberUsageBaseline(result.conversation_id, validatedUsage);
    }
    this.settleDone(turn, { text: capped, usage, usageSnapshot: validatedUsage });
  }

  /**
   * Keep the newest cumulative snapshot per conversation. agy's counters are
   * conversation-cumulative across processes, so this outlives a child; the
   * bound stops a long session from pinning every conversation it ever ran.
   */
  private rememberUsageBaseline(conversationId: string | undefined, usage: ValidatedAgyUsage): void {
    if (!conversationId) return;
    this.usageByConversation.delete(conversationId);
    this.usageByConversation.set(conversationId, usage);
    while (this.usageByConversation.size > USAGE_BASELINE_LIMIT) {
      const oldest = this.usageByConversation.keys().next();
      if (oldest.done) break;
      this.usageByConversation.delete(oldest.value);
    }
  }

  private settleDone(
    turn: ActiveTurn,
    overrides?: {
      text?: string;
      aborted?: boolean;
      timedOut?: boolean;
      usage?: NormalizedProviderUsage;
      usageSnapshot?: ValidatedAgyUsage;
    },
  ): void {
    if (turn.settled) return;
    this.clearParkBatchTimer(turn);
    turn.pendingParks = [];
    const retain = turn.suspended && !turn.phase;
    turn.settled = true;
    turn.suspended = false;
    if (!retain) this.clearSuspendedTimer(turn);
    this.clearInactivityTimer(turn);
    if (turn.timer) {
      clearTimeout(turn.timer);
      turn.timer = undefined;
    }
    if (turn.onAbort) turn.signal.removeEventListener("abort", turn.onAbort);
    if (!retain && this.active === turn) this.active = undefined;
    // Bind the conversation the turn actually produced: the next turn
    // reuses only when it asks for this exact conversation (or a fresh
    // process when none is bound). Unterminated line remnants belong to no
    // turn and must never bleed into the next one.
    if (turn.runResult.conversation_id) {
      this.boundConversationId = turn.runResult.conversation_id;
    }
    this.lineBuffer = "";
    this.discardingRecord = false;
    const phase = turn.phase;
    turn.phase = undefined;
    const end: DriverTurnEnd = {
      kind: "done",
      outcome: {
        text: overrides?.text ?? turn.text,
        truncated: turn.truncated,
        aborted: overrides?.aborted,
        timedOut: overrides?.timedOut,
        conversationId: turn.runResult.conversation_id,
        activity: turn.activity,
        deniedActions: turn.runResult.denied_actions,
        nativeDenials: turn.runResult.native_denials,
        ...(overrides?.usage ? { usage: overrides.usage } : {}),
        ...(overrides?.usageSnapshot ? { usageSnapshot: overrides.usageSnapshot } : {}),
      },
    };
    if (retain) turn.pendingTerminal = { kind: "done", end };
    else phase?.resolve(end);
    if (!retain) this.armIdleTimer();
  }

  private settleError(turn: ActiveTurn, error: Error): void {
    if (turn.settled) return;
    this.clearParkBatchTimer(turn);
    turn.pendingParks = [];
    const retain = turn.suspended && !turn.phase;
    turn.settled = true;
    turn.suspended = false;
    if (!retain) this.clearSuspendedTimer(turn);
    this.clearInactivityTimer(turn);
    if (turn.timer) {
      clearTimeout(turn.timer);
      turn.timer = undefined;
    }
    if (turn.onAbort) turn.signal.removeEventListener("abort", turn.onAbort);
    if (!retain && this.active === turn) this.active = undefined;
    const phase = turn.phase;
    turn.phase = undefined;
    if (retain) turn.pendingTerminal = { kind: "error", error };
    else phase?.reject(error);
    if (!retain) this.armIdleTimer();
  }

  private failActive(message: string): void {
    const turn = this.active;
    if (!turn || turn.settled) return;
    this.abandonTurn(turn, new Error(message));
  }

  private async runTurn(
    profile: ProviderDriverProfile,
    options: ProviderDriverTurn,
  ): Promise<DriverTurnEnd> {
    // Queued turns may run after close(): fail closed instead of spawning.
    if (this.closed) throw new Error("agy provider driver was closed");
    return new Promise<DriverTurnEnd>((resolve, reject) => {
      if (options.signal.aborted) {
        reject(new Error("agy provider turn was cancelled"));
        return;
      }
      this.clearIdleTimer();
      // A parked turn retains ownership through resumed running and terminal
      // delivery. The queue covers only its first phase; never steal its child
      // or its pending terminal result after that phase releases the queue.
      if (this.active) {
        throw new Error(
          "another agy turn owns this driver (running or suspended awaiting Pi tools)",
        );
      }
      this.ensureProcess(profile, options.resumeConversationId, options.usageBaseline);
      const worker = this.worker;
      if (!worker) {
        reject(new Error("agy provider driver has no process"));
        this.armIdleTimer();
        return;
      }
      // Replay anything the process emitted before this turn existed.
      const turn: ActiveTurn = {
        owner: options.owner,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        onText: options.onText,
        onThinking: options.onThinking,
        onActivity: options.onActivity,
        text: "",
        truncated: false,
        activity: [],
        seenActivity: new Set<string>(),
        runResult: { response: "" },
        settled: false,
        suspended: false,
        pendingParks: [],
        phase: { resolve, reject },
      };
      this.active = turn;
      this.stats.turns += 1;
      this.log(`turn:${profile.fullModel}:${options.resumeConversationId ? "resume" : "fresh"}`);
      if (!this.primed) {
        this.primed = true;
        const pending = this.pendingLines;
        this.pendingLines = [];
        for (const line of pending) this.handleLine(turn, line);
        if (turn.settled) return;
      }

      const killFor = (flag: "aborted" | "timedOut", message: string): void => {
        this.interruptTurn(turn, flag, message);
      };

      const onAbort = (): void => killFor("aborted", "agy provider turn was cancelled");
      turn.onAbort = onAbort;
      options.signal.addEventListener("abort", onAbort, { once: true });
      turn.timer = setTimeout(() => {
        killFor("timedOut", "agy provider turn timed out");
      }, Math.max(1, Math.min(PROVIDER_TURN_TIMEOUT_MS, options.timeoutMs)));
      (turn.timer as unknown as { unref?: () => void }).unref?.();
      this.armInactivityTimer(turn);

      if (!worker.child.stdin) {
        this.settleError(turn, new Error("failed to write to agy driver: agy driver stdin unavailable"));
        return;
      }
      // A terminal envelope already buffered on stdout must win over an
      // asynchronous stdin fault. close or the turn timers settle failures.
      void worker.stdio.write({
        event: "user",
        message: { role: "user", content: options.prompt },
      }, { signal: options.signal }).catch((error: unknown) => {
        if (this.worker !== worker || this.active !== turn || turn.settled) return;
        turn.writeError = (error instanceof Error ? error.message : String(error)).slice(0, 300);
      });
    });
  }
}

/**
 * Absolute ceiling for one provider phase, shared with the per-turn runner.
 * Stuck phases fail earlier on silence, so this only bounds a phase that keeps
 * emitting activity without ever finishing.
 */
export const PROVIDER_TURN_TIMEOUT_MS = 30 * 60_000;
