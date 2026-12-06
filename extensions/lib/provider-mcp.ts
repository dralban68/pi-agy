/**
 * Localhost MCP bridge: exposes Pi-side read-only context to agy turns.
 *
 * agy reads `.agents/mcp_config.json` from its `--add-dir` directories, so
 * the provider passes a bridge-controlled dir as an extra `--add-dir` — the
 * user's global agy config is never touched. Each Pi process owns one
 * config dir (`pi-agy-bridge-<pid>`); stale dirs from crashed sessions are
 * swept on start.
 *
 * Phase 1 tools are all read-only and served synchronously (no Pi-turn
 * round-trip needed): recorded sessions, quota report, model catalog. They
 * let an agy agent inspect Pi-side state itself instead of guessing.
 * Mutating Pi-tool bridging (park + shadow toolUse + approval gates) builds
 * on this transport later.
 *
 * Hardening: 127.0.0.1 only, per-process shared-secret header (blocks
 * browser CSRF — a simple cross-origin POST cannot set a custom header),
 * 1 MiB body cap, atomic config writes with restrictive modes, and a
 * request handler that degrades to error results instead of ever crashing
 * Pi. Startup never throws: failure returns `undefined` and turns proceed
 * without `--add-dir`.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import {
  McpServer,
  StreamableHTTPServerTransport,
} from "./mcp-transport.js";

import { getDefaultConfigPath } from "./config.js";
import { truncate } from "./output.js";
import { loadProviderCatalogCache } from "./provider-catalog-store.js";
import { isBridgeInputWithinBudget } from "./bridge-input-budget.js";
import { LEAN_TOOL_INFO_NAME, type BridgeToolDef } from "./provider-tools.js";
import { checkAgyUsage, formatAgyUsage } from "./cli.js";
import {
  FALLBACK_PROVIDER_MODELS,
  parseProviderCatalog,
  type AgyProviderModelEntry,
} from "./provider-models.js";
import { getHistory } from "./sessions.js";
import {
  ACTIVATE_SKILL_TOOL_NAME,
  formatSkillsSummary,
  readSkillContent,
  scanSkills,
  type SkillEntry,
} from "./skills.js";
import { runPreflightCommand } from "./spawn.js";

export const BRIDGE_MCP_KEY = "pi-agy-tools";
/** Built-in read-only tools (sessions, quota, catalog, activate_skill, bridge_poll_result), plus dynamic bridged Pi tools. */
const BUILTIN_TOOL_COUNT = 5;
export const BRIDGE_TOKEN_HEADER = "x-pi-agy-token";
export const POLL_TOOL_NAME = "bridge_poll_result";

export { BUILTIN_BRIDGE_TOOL_NAMES } from "./provider-tools.js";
/** Async escalation threshold: park requests longer than this early-ack so agy's 180s timeout is avoided. */
export const DEFAULT_PARK_ESCALATE_MS = 20_000;
/** Leave headroom under agy’s 180s MCP deadline. */
const DEFAULT_POLL_WAIT_MS = 110_000;
const MAX_LEAN_TOOL_INFO_CHARS = 12_000;
const LEAN_AGENT_NAME = "pi-agy-lean";
const BRIDGE_MCP_PATH = "/mcp";
const MAX_BODY_BYTES = 1024 * 1024;

/**
 * Bridge tools that shell out to `agy` are capped and collapsed.
 *
 * The session cap bounds how many sessions exist, not how much work one can
 * ask for. `agy_quota_report` and `agy_model_catalog` each launch an `agy`
 * subprocess, and a burst of concurrent cache misses used to launch one per
 * request — a local client with a valid bridge token could fill the process
 * table before the individual probe timeouts expired.
 *
 * Beyond the cap the call fails fast instead of queueing: a queue would let a
 * hung probe stall everyone behind it, and "retry shortly" is the honest
 * answer for a client that asked for more than the bridge runs at once.
 */
const MAX_CONCURRENT_PROBES = 2;
let activeProbes = 0;

const inflightProbes = new Map<string, Promise<unknown>>();

/** Collapse identical concurrent probes; every caller sees the same answer. */
function singleFlight<T>(key: string, run: () => Promise<T>): Promise<T> {
  const existing = inflightProbes.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const promise = run();
  inflightProbes.set(key, promise);
  void promise
    .catch(() => undefined)
    .finally(() => {
      if (inflightProbes.get(key) === promise) inflightProbes.delete(key);
    });
  return promise;
}

async function withProbeSlot<T>(run: () => Promise<T>): Promise<T> {
  if (activeProbes >= MAX_CONCURRENT_PROBES) {
    throw new Error(
      `bridge is running ${MAX_CONCURRENT_PROBES} agy probes already; retry this call shortly`,
    );
  }
  activeProbes += 1;
  try {
    return await run();
  } finally {
    activeProbes -= 1;
  }
}
/**
 * Characters of a Pi tool result relayed to agy. The bridge bounds what agy
 * sends in, so it bounds what it hands back: a tool that returns megabytes
 * would otherwise land whole in agy's context (and in the driver's stream).
 * `truncate` keeps head and tail and names how much it dropped, so an agent
 * can narrow the call instead of silently reading a cut payload.
 */
export const MAX_BRIDGED_RESULT_CHARS = 64_000;

/** Relay-bound a Pi tool result; the marker distinguishes a cut payload from real content. */
function boundedResultText(text: string): string {
  return truncate(text, MAX_BRIDGED_RESULT_CHARS);
}
const CATALOG_TTL_MS = 5 * 60_000;
const HISTORY_LIMIT = 10;

function agentDir(): string {
  // Mirror getDefaultConfigPath(): $PI_CODING_AGENT_DIR/agy-config.json.
  return path.dirname(getDefaultConfigPath());
}

function bridgeBaseDir(): string {
  return path.join(agentDir(), "pi-agy-bridge");
}

let bridgeSequence = 0;

/**
 * Unique config dir per bridge instance. Per-pid alone collides: one Pi
 * process serves many workspace dirs, and the second bridge would overwrite
 * the first bridge's port/token (and stop() would delete both).
 */
function allocateBridgeConfigDir(): string {
  bridgeSequence += 1;
  return path.join(bridgeBaseDir(), `bridge-${process.pid}-${bridgeSequence}`);
}

/** Workspace hash used for the stable dir and the preferred port. */
function workspaceKey(workspaceDir: string): string {
  return createHash("sha256").update(path.resolve(workspaceDir)).digest("hex");
}

/**
 * Path agy sees for this workspace's bridge config. It must be *stable across
 * processes*: every agy child receives it in `--add-dir`, so a per-process name
 * changes the workspace surface agy is given and busts the upstream prompt
 * cache on the next resumed turn. Measured on 1.5.15: a cold resume read 0
 * cached tokens with a per-process path and ~7.3k with a stable one (the port
 * inside the config file made no difference).
 */
function stableBridgeConfigDir(workspaceDir: string): string {
  return path.join(bridgeBaseDir(), `ws-${workspaceKey(workspaceDir).slice(0, 16)}`);
}

/**
 * Port to try first: stable per workspace for the same reason, chosen from the
 * dynamic range. If it is taken — another Pi process serving this workspace —
 * the caller falls back to a unique dir and an ephemeral port, which is the
 * case the per-process name existed for.
 */
function preferredBridgePort(workspaceDir: string): number {
  const hash = createHash("sha256").update(workspaceKey(workspaceDir)).digest();
  return 49_152 + (hash.readUInt32BE(0) % 16_000);
}

function bridgeConfigPath(configDir: string): string {
  return path.join(configDir, ".agents", "mcp_config.json");
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: alive but not ours to signal. ESRCH: no such process.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Best-effort sweep of config dirs left by crashed sessions. */
async function sweepStaleBridgeDirs(): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(bridgeBaseDir());
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith("bridge-")) continue;
    // bridge-<pid>[-<seq>]: only the leading segment is the owner pid.
    // pid 0 is never a real owner (kill(0) tests the process group).
    const pid = Number(name.slice("bridge-".length).split("-", 1)[0]);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
    if (isPidAlive(pid)) continue;
    try {
      await rm(path.join(bridgeBaseDir(), name), { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  }
}

/** Sweep only after binding the stable port, before this owner stages a home. */
async function sweepStaleLeanHomes(configDir: string): Promise<void> {
  const entries = await readdir(configDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isDirectory() && /^lean-[a-zA-Z0-9]{6}$/.test(entry.name)) {
      await rm(path.join(configDir, entry.name), { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

function bridgeConfig(port: number, token: string) {
  return {
    mcpServers: {
      [BRIDGE_MCP_KEY]: {
        serverUrl: `http://127.0.0.1:${port}${BRIDGE_MCP_PATH}`,
        headers: { [BRIDGE_TOKEN_HEADER]: token },
      },
    },
  };
}

async function writeBridgeConfig(configDir: string, port: number, token: string): Promise<void> {
  const configPath = bridgeConfigPath(configDir);
  await mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
  // Unique dir per bridge instance: no tmp-name contention, and `wx` fails
  // closed instead of following a planted symlink.
  const tmp = `${configPath}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(bridgeConfig(port, token), null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await chmod(tmp, 0o600);
    await rename(tmp, configPath);
  } catch (error) {
    try {
      await rm(tmp, { force: true });
    } catch {
      // Best effort.
    }
    throw error;
  }
}

async function stageLeanHome(configDir: string, port: number, token: string): Promise<string> {
  const appData = path.join(os.homedir(), ".gemini", "antigravity-cli");
  // Don't launch against an empty home: agy would start an interactive login.
  const signIn = await stat(path.join(appData, "antigravity-oauth-token")).catch(() => undefined);
  if (!signIn?.isFile()) throw new Error("Lean mode requires an existing agy sign-in. Run /agy setup first.");
  const home = await mkdtemp(path.join(configDir, "lean-"));
  try {
    const config = path.join(home, "config");
    const agentDir = path.join(config, "agents", LEAN_AGENT_NAME);
    await mkdir(agentDir, { recursive: true, mode: 0o700 });
    await symlink(appData, path.join(home, "antigravity-cli"), "junction");
    await writeFile(path.join(config, "mcp_config.json"), JSON.stringify(bridgeConfig(port, token)), { flag: "wx", mode: 0o600 });
    await writeFile(path.join(agentDir, "agent.md"), [
      "---", `name: ${LEAN_AGENT_NAME}`, "description: Use the active Pi tools", "mainAgent: true",
      "model: inherit", "subagent: false", "agents: []", "excludeDefaultComponents: true",
      "inheritCustomizations: false", "mcpServers:", `  - name: ${BRIDGE_MCP_KEY}`, "---", "",
      `Use call_mcp_tool with ServerName ${BRIDGE_MCP_KEY}, ToolName set to a Pi tool, and Arguments set to its arguments.`,
      `First look up unfamiliar tools: call ${LEAN_TOOL_INFO_NAME} with {"name":"the MCP tool name"} for its required arguments and schema.`,
      `When a Pi tool replies STILL RUNNING with a callId, call ${POLL_TOOL_NAME} with that callId until it finishes.`,
    ].join("\n"), { flag: "wx", mode: 0o600 });
    return home;
  } catch {
    await rm(home, { recursive: true, force: true }).catch(() => undefined);
    // Avoid surfacing sensitive paths or config contents from staging failures.
    throw new Error("Couldn't stage the private agy lean home; refusing to run without it.");
  }
}

function toolText(text: string, isError = false): {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
} {
  return isError ? { content: [{ type: "text", text }], isError } : { content: [{ type: "text", text }] };
}

function stringArg(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export interface McpBridgeHandle {
  /** Directory to pass as extra agy `--add-dir`. */
  configDir: string;
  /** Local server URL (debugging only; agy reads it from the config file). */
  url: string;
  stop: () => Promise<void>;
  /** Stage a private agy home containing just this bridge and the lean agent. */
  stageLeanHome: () => Promise<{ home: string; agent: string }>;
  /** Replace the bridged Pi-tool catalog (refreshed per turn). */
  setTools: (tools: BridgeToolDef[], options?: { lean?: boolean }) => void;
  /** Parked-call handler: return true to hold the MCP response open. */
  setParkHandler: (handler: BridgeParkHandler | undefined) => void;
  /** Deliver a Pi tool result to a parked call. False when unknown. */
  completePark: (callId: string, result: BridgeToolResult) => boolean;
  /** Fail every parked call (teardown, cancelled turns). */
  failAllParks: (message: string) => void;
  /** Release call IDs whose owning provider operation can no longer poll them. */
  discardParks: (callIds: Iterable<string>) => void;
  /** Close sessions idle past `sessionIdleMs`; also runs on a timer unless `idleSweep: "manual"`. */
  reapIdleSessions: () => Promise<void>;
  /** Point-in-time description for status surfaces. */
  describe: () => { configDir: string; url: string; toolCount: number; pendingResults: number; waitingPolls: number; listening: boolean };
}

export interface BridgePark {
  callId: string;
  /** Real Pi tool name. */
  toolName: string;
  args: Record<string, unknown>;
}

export interface BridgeToolResult {
  text: string;
  isError: boolean;
}

export type BridgeParkHandler = (park: BridgePark) => boolean;

interface CatalogCache {
  raw: string;
  at: number;
}

export interface StartMcpBridgeOptions {
  escalateAfterMs?: number;
  pollWaitMs?: number;
  sessionCap?: number;
  sessionIdleMs?: number;
  /**
   * `"manual"` leaves idle reclamation to `reapIdleSessions()` instead of the
   * timer. A millisecond `sessionIdleMs` otherwise races a handshake's several
   * requests — `active` returns to zero between them — and closes a session the
   * caller is still establishing.
   */
  idleSweep?: "auto" | "manual";
}

/**
 * Start the bridge for a workspace directory. Never throws: any failure
 * cleans up and resolves `undefined` so provider turns proceed plain.
 */
export async function startMcpBridge(
  dir: string,
  options?: StartMcpBridgeOptions,
): Promise<McpBridgeHandle | undefined> {
  const token = randomBytes(32).toString("hex");
  const escalateAfterMs = options?.escalateAfterMs ?? DEFAULT_PARK_ESCALATE_MS;
  const pollWaitMs = options?.pollWaitMs ?? DEFAULT_POLL_WAIT_MS;
  let catalogCache: CatalogCache | undefined;
  let bridgedTools: BridgeToolDef[] = [];
  let leanDiscovery = false;
  let parkHandler: BridgeParkHandler | undefined;
  const parks = new Map<string, (result: BridgeToolResult) => void>();
  const escalations = new Map<
    string,
    { name: string; result?: BridgeToolResult; wakePoll?: () => void }
  >();

  interface BridgeSession {
    transport: StreamableHTTPServerTransport;
    mcp: McpServer;
    last: number;
    active: number;
    parks: number;
    closing: boolean;
  }
  const sessions = new Map<string, BridgeSession>();
  const pendingSessions = new Set<BridgeSession>();
  const parkOwners = new Map<string, BridgeSession>();

  const createMcpServer = (session: BridgeSession): McpServer => {
    const mcp = new McpServer(
      { name: "pi-agy-bridge", version: "1" },
      { capabilities: { tools: {} } },
    );

    mcp.setToolListHandler(() => {
    const skills = scanSkills(dir);
    return {
      tools: [
        ...(leanDiscovery ? [{
          name: LEAN_TOOL_INFO_NAME,
          description: "Return the exact argument schema for one active Pi tool by its MCP name. Does not execute the tool.",
          inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
        }] : []),
        ...bridgedTools.map((tool) => ({
          name: tool.name,
          description: `${tool.description} (Pi tool: runs with Pi permissions and review. Long calls over 20s report STILL RUNNING; fetch via ${POLL_TOOL_NAME}.)`,
          inputSchema: tool.inputSchema,
        })),
        {
          name: "agy_sessions_list",
          description:
            "List recorded agy conversations for a directory (ids, models, ages, summaries) to find a conversation to resume. Read-only.",
          inputSchema: {
            type: "object",
            properties: {
              dir: { type: "string", description: "Directory to list. Defaults to the current workspace." },
              limit: { type: "number", description: "Maximum entries (default 10, max 10)." },
            },
          },
        },
        {
          name: "agy_quota_report",
          description:
            "Read current Antigravity model quotas and reset times without spending a model turn. Read-only.",
          inputSchema: {
            type: "object",
            properties: {
              model: { type: "string", description: "Optional agy model slug to focus the report." },
            },
          },
        },
        {
          name: "agy_model_catalog",
          description:
            "List agy models available to this workspace as Pi picker entries (id, agy --model value, effort tiers). Read-only.",
          inputSchema: { type: "object", properties: {} },
        },
        {
          name: ACTIVATE_SKILL_TOOL_NAME,
          description: `Activate a Pi Agent Skill to read its full instructions (SKILL.md). Available skills:\n${formatSkillsSummary(skills)}`,
          inputSchema: {
            type: "object",
            properties: {
              name: {
                type: "string",
                description: "Skill name to activate from the catalog.",
              },
            },
            required: ["name"],
          },
        },
        {
          name: POLL_TOOL_NAME,
          description:
            "Wait briefly for the result of a bridged Pi tool call that returned STILL RUNNING.",
          inputSchema: {
            type: "object",
            properties: {
              callId: { type: "string", description: "Call ID returned in the STILL RUNNING message." },
            },
            required: ["callId"],
          },
        },
      ],
    };
  });

  mcp.setToolCallHandler(async (request, signal) => {
    try {
      const name = request.params.name;
      const args = (request.params.arguments ?? {}) as Record<string, unknown>;
      if (leanDiscovery && name === LEAN_TOOL_INFO_NAME) {
        const target = stringArg(args.name);
        if (!target) return toolText("A Pi tool name is required.", true);
        const tool = bridgedTools.find((tool) => tool.name === target);
        if (!tool) return toolText("No active Pi tool with that MCP name.", true);
        const info = JSON.stringify({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema });
        if (info.length > MAX_LEAN_TOOL_INFO_CHARS) return toolText("The tool schema is too large for lean lookup.", true);
        return toolText(info);
      }
      if (name === "agy_sessions_list") {
        // Constrain overrides to the bound workspace: session summaries
        // must not wander across directories on an agent's say-so.
        const requested = path.resolve(stringArg(args.dir) ?? dir);
        const root = path.resolve(dir);
        if (requested !== root && !requested.startsWith(root + path.sep)) {
          return toolText(`Access denied: sessions outside the workspace (${dir}) are not visible.`, true);
        }
        const target = requested;
        const limit = Math.min(Math.max(Math.floor(Number(args.limit) || HISTORY_LIMIT), 1), HISTORY_LIMIT);
        const history = (await getHistory(target)).slice(0, limit);
        if (history.length === 0) return toolText(`No agy conversations recorded for ${target} yet.`);
        const lines = history.map(
          (entry) =>
            `- ${entry.conversation_id} · ${entry.model ?? "unknown model"}${entry.agent ? ` · agent ${entry.agent}` : ""} · ${entry.updated_at}${entry.summary ? ` · ${entry.summary}` : ""}`,
        );
        return toolText(`agy conversations for ${target} (most recent first):\n${lines.join("\n")}`);
      }
      if (name === "agy_quota_report") {
        const model = stringArg(args.model);
        const quota = await singleFlight(`quota:${dir}`, () =>
          withProbeSlot(() => checkAgyUsage(dir, undefined)),
        );
        const report = formatAgyUsage(quota, model) ?? "agy quota information is unavailable";
        return toolText(report);
      }
      if (name === "agy_model_catalog") {
        const entries = await singleFlight(`catalog:${dir}`, () =>
          withProbeSlot(() => readCatalog(dir, catalogCache)),
        );
        catalogCache = entries.cache;
        // Never name models from memory: a retired id would look selectable
        // here and then fail at launch.
        if (entries.models.length === 0) {
          return toolText(
            "no agy models resolved: live discovery (agy models) is unavailable. Sign in to agy, then retry; this bridge will not guess model ids.",
            true,
          );
        }
        const lines = entries.models.map(
          (entry) =>
            `- ${entry.id} (--model ${entry.full}${entry.efforts ? `; effort: ${entry.efforts.join("/")}` : "; fixed thinking"})`,
        );
        return toolText(`agy models:\n${lines.join("\n")}`);
      }
      if (name === ACTIVATE_SKILL_TOOL_NAME) {
        const skillName = stringArg(args.name);
        if (!skillName) {
          return toolText("Error: skill 'name' argument is required.", true);
        }
        const skills = scanSkills(dir);
        const found = skills.find((s) => s.name === skillName);
        if (!found) {
          return toolText(`Unknown skill: "${skillName}". Available skills:\n${formatSkillsSummary(skills)}`, true);
        }
        const body = readSkillContent(found);
        return toolText(body);
      }
      if (name === POLL_TOOL_NAME) {
        const callId = stringArg(args.callId);
        if (!callId) {
          return toolText("Error: 'callId' argument is required.", true);
        }
        const record = escalations.get(callId);
        if (!record) {
          return toolText(
            `Error: no escalated bridge call "${callId}". It either finished synchronously or the callId is invalid.`,
            true,
          );
        }
        if (record.wakePoll) {
          return toolText(`A poll for callId ${callId} is already waiting.`, true);
        }
        if (!record.result) {
          await new Promise<void>((resolve) => {
            const wake = () => {
              clearTimeout(timer);
              signal.removeEventListener("abort", wake);
              resolve();
            };
            const timer = setTimeout(wake, pollWaitMs);
            record.wakePoll = wake;
            signal.addEventListener("abort", wake, { once: true });
            if (signal.aborted) wake();
          });
          record.wakePoll = undefined;
        }
        // An abandoned poll must not consume a result that a retry could fetch.
        if (signal.aborted) return toolText("MCP poll closed.", true);
        if (!record.result) {
          return toolText(
            `STILL RUNNING: Pi tool "${record.name}" (callId ${callId}) has not finished yet. Poll again.`,
            false,
          );
        }
        // A terminal result is delivered once, even if the original park was discarded.
        escalations.delete(callId);
        return toolText(boundedResultText(record.result.text), record.result.isError);
      }
      const bridged = bridgedTools.find((tool) => tool.name === name);
      if (bridged) {
        const callArgs =
          args && typeof args === "object" && !Array.isArray(args)
            ? (args as Record<string, unknown>)
            : {};
        const callId = randomUUID();
        const handler = parkHandler;
        if (!handler) {
          return toolText("Pi tool bridge is not awaiting calls right now; retry shortly.", true);
        }
        let escalateTimer: NodeJS.Timeout | undefined;
        let didEscalate = false;
        let settled = false;
        const parked = await new Promise<BridgeToolResult | undefined>((resolve) => {
          parks.set(callId, (res) => {
            settled = true;
            if (escalateTimer) clearTimeout(escalateTimer);
            if (didEscalate) {
              const record = escalations.get(callId);
              if (record) {
                record.result = res;
                record.wakePoll?.();
              }
            } else {
              resolve(res);
            }
          });
          session.parks += 1;
          parkOwners.set(callId, session);
          let accepted = false;
          try {
            accepted = handler({ callId, toolName: bridged.piName, args: callArgs });
          } catch {
            accepted = false;
          }
          if (!accepted) {
            parks.delete(callId);
            if (parkOwners.get(callId) === session) {
              parkOwners.delete(callId);
              session.parks = Math.max(0, session.parks - 1);
            }
            resolve(undefined);
            return;
          }
          if (settled) return;
          // Early-ack escalation: if the tool runs longer than escalateAfterMs,
          // settle the MCP request with STILL RUNNING so agy avoids its 180s timeout.
          escalateTimer = setTimeout(() => {
            didEscalate = true;
            escalations.set(callId, { name: bridged.piName });
            resolve({
              text: [
                `STILL RUNNING: the Pi tool "${bridged.piName}" has not finished yet.`,
                `Call ${POLL_TOOL_NAME} with callId "${callId}" to fetch the result. Poll again if it is still running; you may perform other tasks in between.`,
              ].join("\n"),
              isError: false,
            });
          }, escalateAfterMs);
          (escalateTimer as unknown as { unref?: () => void }).unref?.();
        });
        if (!parked) {
          return toolText("Pi turn is not awaiting tool calls; the call was not executed.", true);
        }
        return {
          content: [{ type: "text" as const, text: boundedResultText(parked.text) }],
          ...(parked.isError ? { isError: true as const } : {}),
        };
      }
      return toolText(`Unknown tool: ${name}`, true);
    } catch (error) {
      // Tool failures degrade to error results; the transport stays up.
      return toolText(
        `Bridge tool failed: ${error instanceof Error ? error.message : String(error)}`,
        true,
      );
    }
  });

    return mcp;
  };

  let leanHome: Promise<string> | undefined;
  let stopping = false;
  const sessionCap = Number.isFinite(options?.sessionCap) && (options?.sessionCap ?? 16) > 0 ? Math.floor(options?.sessionCap ?? 16) : 16;
  const sessionIdleMs = Number.isFinite(options?.sessionIdleMs) && (options?.sessionIdleMs ?? 300_000) > 0 ? options?.sessionIdleMs ?? 300_000 : 300_000;
  const closeSession = async (id: string, session: BridgeSession) => {
    if (sessions.get(id) !== session) return;
    sessions.delete(id);
    session.closing = true;
    for (const [callId, owner] of parkOwners) {
      if (owner !== session) continue;
      parkOwners.delete(callId);
      session.parks = Math.max(0, session.parks - 1);
      const resolve = parks.get(callId);
      parks.delete(callId);
      resolve?.({ text: "MCP session closed.", isError: true });
    }
    await session.transport.close().catch(() => undefined);
    await session.mcp.close().catch(() => undefined);
  };
  const reapIdleSessions = async (): Promise<void> => {
    const now = Date.now();
    const idle: Array<[string, BridgeSession]> = [];
    for (const [id, session] of sessions) {
      if (session.active === 0 && session.parks === 0 && now - session.last >= sessionIdleMs) idle.push([id, session]);
    }
    await Promise.all(idle.map(([id, session]) => closeSession(id, session)));
  };
  const sweep =
    options?.idleSweep === "manual"
      ? undefined
      : setInterval(() => {
          void reapIdleSessions();
        }, Math.max(50, Math.min(sessionIdleMs, 60_000)));
  sweep?.unref();

  // Chosen once the bind succeeds: the stable dir only when its port was free.
  let configDir = "";
  // Filled after bind; the request handler validates Host against it
  // (defense-in-depth against DNS rebinding past the loopback bind).
  const bound = { port: 0 };
  const http = createServer((req, res) => {
    void handleBridgeRequest(req, res, token, bound.port, async (request, body) => {
      const requested = request.headers["mcp-session-id"];
      if (typeof requested === "string") {
        const session = sessions.get(requested);
        if (!session) return undefined;
        session.last = Date.now();
        session.active += 1;
        return { transport: session.transport, session };
      }
      if (!body || typeof body !== "object" || (body as { method?: string }).method !== "initialize") return undefined;
      if (stopping || sessions.size + pendingSessions.size >= sessionCap) return undefined;
      let removeSession = (): void => undefined;
      let session!: BridgeSession;
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          pendingSessions.delete(session);
          if (!stopping && !session.closing) sessions.set(id, session);
        },
        onsessionclosed: () => removeSession(),
      });
      session = { transport, mcp: undefined as never, last: Date.now(), active: 1, parks: 0, closing: false };
      session.mcp = createMcpServer(session);
      pendingSessions.add(session);
      removeSession = () => {
        const id = session.transport.sessionId;
        if (id) void closeSession(id, session);
        else {
          pendingSessions.delete(session);
          session.closing = true;
          void session.transport.close().catch(() => undefined);
          void session.mcp.close().catch(() => undefined);
        }
      };
      session.transport.onclose = removeSession;
      try {
        await session.mcp.connect(session.transport);
        return { transport: session.transport, session };
      } catch {
        await session.transport.close().catch(() => undefined);
        await session.mcp.close().catch(() => undefined);
        return undefined;
      }
    }, (session) => {
      const id = session.transport.sessionId;
      if (id && sessions.get(id) === session) return;
      pendingSessions.delete(session);
      if (id && !session.closing && !stopping) {
        sessions.set(id, session);
      } else if (!session.closing) {
        session.closing = true;
        void session.transport.close().catch(() => undefined);
        void session.mcp.close().catch(() => undefined);
      }
    }).catch(() => {
      // handleBridgeRequest guards every response path; this is unreachable
      // belt-and-braces so a client error can never crash Pi.
      if (!res.headersSent) {
        try {
          res.writeHead(500).end();
        } catch {
          // Ignore.
        }
      }
    });
  });

  // A server with zero error listeners throws uncaught on socket-level
  // failures and kills Pi; per-request paths already settle themselves.
  http.on("error", () => {
    // Never crash the host on loopback transport noise.
  });
  http.on("clientError", (_error, socket) => {
    try {
      socket.destroy();
    } catch {
      // Ignore.
    }
  });

  const failAllParks = (message: string): void => {
    if (parks.size === 0) return;
    const pending = [...parks.entries()];
    parks.clear();
    for (const [callId, resolve] of pending) {
      const owner = parkOwners.get(callId);
      if (owner) {
        parkOwners.delete(callId);
        owner.parks = Math.max(0, owner.parks - 1);
      }
      try {
        resolve({ text: message, isError: true });
      } catch {
        // Ignore settle races.
      }
    }
  };

  const completePark = (callId: string, result: BridgeToolResult): boolean => {
    const owner = parkOwners.get(callId);
    if (owner) {
      parkOwners.delete(callId);
      owner.parks = Math.max(0, owner.parks - 1);
      owner.last = Date.now();
    }
    const resolve = parks.get(callId);
    if (!resolve) return false;
    parks.delete(callId);
    try {
      resolve(result);
    } catch {
      // Ignore settle races.
    }
    return true;
  };

  const discardParks = (callIds: Iterable<string>): void => {
    for (const callId of callIds) {
      const resolve = parks.get(callId);
      parks.delete(callId);
      const owner = parkOwners.get(callId);
      if (owner) {
        parkOwners.delete(callId);
        owner.parks = Math.max(0, owner.parks - 1);
      }
      // Settle any outstanding HTTP request, then drop its poll payload too.
      resolve?.({ text: "Pi provider operation completed.", isError: true });
      escalations.delete(callId);
    }
  };

  const stop = async (): Promise<void> => {
    stopping = true;
    failAllParks("Pi tool bridge stopped.");
    clearInterval(sweep);
    await Promise.all([...sessions].map(([id, session]) => closeSession(id, session)));
    for (const session of pendingSessions) {
      session.closing = true;
      await session.transport.close().catch(() => undefined);
      await session.mcp.close().catch(() => undefined);
    }
    pendingSessions.clear();
    // close() alone waits out keep-alive/SSE sockets; destroy them and
    // bound the wait so session shutdown can never hang on a lingerer.
    try {
      http.closeAllConnections?.();
    } catch {
      // Best effort (older Node typings).
    }
    await Promise.race([
      new Promise<void>((resolve) => http.close(() => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 2000)),
    ]);
    await leanHome?.catch(() => undefined);
    try {
      await rm(configDir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  };

  const bind = (port: number): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        http.off("error", onError);
        reject(error);
      };
      http.once("error", onError);
      http.listen(port, "127.0.0.1", () => {
        http.off("error", onError);
        resolve();
      });
    });

  try {
    await sweepStaleBridgeDirs();
    const stableDir = stableBridgeConfigDir(dir);
    try {
      await bind(preferredBridgePort(dir));
      configDir = stableDir;
    } catch {
      // Preferred port is taken (another live session for this workspace) or
      // unusable: keep the collision-proof per-process dir instead. The path
      // changes, which costs a prompt-cache re-read rather than correctness.
      configDir = allocateBridgeConfigDir();
      await bind(0);
    }
    const address = http.address();
    const port = typeof address === "object" && address ? address.port : 0;
    if (!port) throw new Error("bridge bound no port");
    if (configDir === stableDir) await sweepStaleLeanHomes(configDir);
    await writeBridgeConfig(configDir, port, token);
    bound.port = port;
    return {
      configDir,
      url: `http://127.0.0.1:${port}${BRIDGE_MCP_PATH}`,
      stop,
      stageLeanHome: () => {
        if (stopping) return Promise.reject(new Error("The Pi bridge is stopping."));
        leanHome ??= stageLeanHome(configDir, port, token).catch((error) => {
          leanHome = undefined;
          throw error;
        });
        return leanHome.then((home) => {
          if (stopping) throw new Error("The Pi bridge is stopping.");
          return { home, agent: LEAN_AGENT_NAME };
        });
      },
      describe: () => {
        let waitingPolls = 0;
        for (const record of escalations.values()) {
          if (record.wakePoll) waitingPolls += 1;
        }
        return {
          configDir,
          url: `http://127.0.0.1:${port}${BRIDGE_MCP_PATH}`,
          toolCount: bridgedTools.length + BUILTIN_TOOL_COUNT + Number(leanDiscovery),
          pendingResults: escalations.size,
          waitingPolls,
          listening: http.listening,
        };
      },
      setTools: (tools, options) => {
        bridgedTools = tools;
        leanDiscovery = options?.lean === true;
      },
      setParkHandler: (handler: BridgeParkHandler | undefined) => {
        parkHandler = handler;
      },
      completePark,
      failAllParks,
      discardParks,
      reapIdleSessions,
    };
  } catch {
    try {
      await stop();
    } catch {
      // Best effort.
    }
    return undefined;
  }
}

async function readCatalog(
  dir: string,
  cache: CatalogCache | undefined,
): Promise<{ models: AgyProviderModelEntry[]; fallback: boolean; cache: CatalogCache | undefined }> {
  if (cache && Date.now() - cache.at < CATALOG_TTL_MS) {
    const models = parseProviderCatalog(cache.raw);
    if (models.length > 0) return { models, fallback: false, cache };
  }
  try {
    const raw = await runPreflightCommand(["models"], dir, undefined, "agy bridge model catalog", true);
    const models = parseProviderCatalog(raw);
    if (models.length > 0) return { models, fallback: false, cache: { raw, at: Date.now() } };
  } catch {
    // Fall through to the last roster this machine observed.
  }
  // The provider persists the roster it discovered, so a discovery failure
  // here degrades to those real, previously observed ids instead of an empty
  // list that reads as "this workspace has no models".
  const observed = loadProviderCatalogCache();
  return {
    models: observed.length > 0 ? observed : [...FALLBACK_PROVIDER_MODELS],
    fallback: true,
    cache,
  };
}

async function readBody(req: IncomingMessage): Promise<{ body?: unknown; tooLarge: boolean }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) return { body: undefined, tooLarge: true };
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return { body: undefined, tooLarge: false };
  try {
    return { body: JSON.parse(text), tooLarge: false };
  } catch {
    return { body: undefined, tooLarge: false };
  }
}

async function handleBridgeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
  port: number,
  resolveTransport: (req: IncomingMessage, body?: unknown) => Promise<{ transport: StreamableHTTPServerTransport; session: { transport: StreamableHTTPServerTransport; mcp: McpServer; last: number; active: number; parks: number; closing: boolean } } | undefined>,
  registerSession: (session: { transport: StreamableHTTPServerTransport; mcp: McpServer; last: number; active: number; parks: number; closing: boolean }) => void,
): Promise<void> {
  try {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== BRIDGE_MCP_PATH) {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== "POST" && req.method !== "GET" && req.method !== "DELETE") {
      res.writeHead(405).end();
      return;
    }
    // Shared secret: exact match only (duplicated headers parse as arrays
    // and never equal the token). Compared in constant time.
    const presented = req.headers[BRIDGE_TOKEN_HEADER];
    const expected = Buffer.from(token);
    const actual = typeof presented === "string" ? Buffer.from(presented) : undefined;
    if (!actual || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      res.writeHead(403).end();
      return;
    }
    // Defense-in-depth against DNS rebinding past the loopback bind.
    const host = req.headers.host ?? "";
    if (port > 0 && host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      res.writeHead(403).end();
      return;
    }
    if (req.method === "POST") {
      const { body, tooLarge } = await readBody(req);
      if (tooLarge) {
        try {
          req.destroy();
        } catch {
          // Ignore.
        }
        try {
          res.writeHead(413, { Connection: "close" }).end();
        } catch {
          // Socket already gone.
        }
        return;
      }
      if (body === undefined) {
        res.writeHead(400).end();
        return;
      }
      // The SDK receives a pre-parsed body, bypassing its own body reader.
      // Bound structure before even resolving/allocating an MCP session.
      if (!isBridgeInputWithinBudget(body)) {
        res.writeHead(413, { "Content-Type": "application/json" }).end(JSON.stringify({
          error: "Request structure exceeds bridge limits",
        }));
        return;
      }
      const resolved = await resolveTransport(req, body);
      if (!resolved) {
        res.writeHead(req.headers["mcp-session-id"] ? 404 : 503).end();
        return;
      }
      try {
        await resolved.transport.handleRequest(req, res, body);
      } finally {
        resolved.session.active -= 1;
        resolved.session.last = Date.now();
        const id = resolved.transport.sessionId;
        registerSession(resolved.session as { transport: StreamableHTTPServerTransport; mcp: McpServer; last: number; active: number; parks: number; closing: boolean });
      }
      return;
    }
    const resolved = await resolveTransport(req);
    if (!resolved) {
      res.writeHead(req.headers["mcp-session-id"] ? 404 : 400).end();
      return;
    }
    try {
      await resolved.transport.handleRequest(req, res);
    } finally {
      resolved.session.active -= 1;
      resolved.session.last = Date.now();
    }
  } catch {
    if (!res.headersSent) {
      try {
        res.writeHead(500).end();
      } catch {
        // Ignore.
      }
    }
  }
}
