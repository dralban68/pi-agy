/**
 * Localhost MCP bridge: exposes Pi-side read-only context to agy turns.
 *
 * agy reads `.agents/mcp_config.json` from its `--add-dir` directories, so
 * the provider passes a bridge-controlled dir as an extra `--add-dir` — the
 * user's global agy config is never touched. A bridge normally uses a stable
 * directory for its Pi session and workspace; if its preferred port is taken, it uses an
 * instance-specific directory and an ephemeral port.
 *
 * Phase 1 tools are all read-only and served synchronously (no Pi-turn
 * round-trip needed): recorded sessions, quota report, model catalog. They
 * let an agy agent inspect Pi-side state itself instead of guessing.
 * Mutating Pi-tool bridging (park + shadow toolUse + approval gates) builds
 * on this transport later.
 *
 * Hardening: 127.0.0.1 only, per-bridge shared-secret header (blocks
 * browser CSRF — a simple cross-origin POST cannot set a custom header),
 * 1 MiB body cap, atomic config writes with restrictive modes, and a
 * request handler that degrades to error results instead of ever crashing
 * Pi. On startup failure the bridge returns `undefined`; the provider decides
 * whether its tool policy allows a turn to proceed without the bridge.
 */

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  McpServer,
  StreamableHTTPServerTransport,
} from "./mcp-transport.js";

import {
  BRIDGE_MCP_PATH,
  BRIDGE_TOKEN_HEADER,
  allocateBridgeConfigDir,
  preferredBridgePort,
  stableBridgeConfigDir,
  stageLeanHome,
  sweepStaleBridgeDirs,
  sweepStaleLeanHomes,
  writeBridgeConfig,
  type LeanBridgeProfile,
} from "./provider-mcp-config.js";
import { truncate } from "./output.js";
import { isBridgeInputWithinBudget } from "./bridge-input-budget.js";
import { createReadOnlyBridgeTools, stringArg, toolText } from "./provider-mcp-tools.js";
import { BUILTIN_BRIDGE_TOOL_NAMES, LEAN_TOOL_INFO_NAME, POLL_TOOL_NAME, type BridgeToolDef } from "./provider-tools.js";

export { BRIDGE_TOKEN_HEADER } from "./provider-mcp-config.js";

export { BUILTIN_BRIDGE_TOOL_NAMES } from "./provider-tools.js";
/** Async escalation threshold: park requests longer than this early-ack so agy's 180s timeout is avoided. */
export const DEFAULT_PARK_ESCALATE_MS = 20_000;
/** Leave headroom under agy’s 180s MCP deadline. */
const DEFAULT_POLL_WAIT_MS = 110_000;
const MAX_LEAN_TOOL_INFO_CHARS = 12_000;
const MAX_BODY_BYTES = 1024 * 1024;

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
/** What the bridge can actually advertise, as agy would see it. */
export interface McpBridgeHealth {
  /** True when every built-in bridge tool is in the advertised catalog. */
  ok: boolean;
  /** Advertised tool count: bridged Pi tools plus built-ins. */
  toolCount: number;
  /** Why the catalog is unusable; absent when `ok`. */
  error?: string;
}

export interface McpBridgeHandle {
  /** Directory to pass as extra agy `--add-dir`. */
  configDir: string;
  /** Local server URL (debugging only; agy reads it from the config file). */
  url: string;
  stop: () => Promise<void>;
  /** Stage a private agy home containing just this bridge and the lean agent. */
  stageLeanHome: () => Promise<LeanBridgeProfile>;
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
  /**
   * Whether this bridge can actually advertise its built-in tools.
   *
   * Detection, not policy: `toolCount` is built from the same catalog the MCP
   * server sends agy, so a broken catalog (for example an in-place update that
   * left a lazily imported module bound to a stale `provider-tools`) reports
   * `ok: false` with the underlying error instead of silently exposing nothing.
   */
  health: () => McpBridgeHealth;
  /** Point-in-time description for status surfaces. */
  describe: () => { configDir: string; url: string; toolCount: number; toolsListed: number; catalogError?: string; pendingResults: number; waitingPolls: number; listening: boolean };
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

export interface StartMcpBridgeOptions {
  /** Pi session that owns the catalog, park handler, and pending results. */
  sessionId?: string;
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
 * Start a Pi session's bridge for a workspace directory. Bind or configuration failure
 * cleans up and resolves `undefined`; the caller enforces the tool policy.
 */
export async function startMcpBridge(
  dir: string,
  options?: StartMcpBridgeOptions,
): Promise<McpBridgeHandle | undefined> {
  const token = randomBytes(32).toString("hex");
  const escalateAfterMs = options?.escalateAfterMs ?? DEFAULT_PARK_ESCALATE_MS;
  const pollWaitMs = options?.pollWaitMs ?? DEFAULT_POLL_WAIT_MS;
  const readOnlyTools = createReadOnlyBridgeTools(dir);
  let bridgedTools: BridgeToolDef[] = [];
  let leanDiscovery = false;
  // Proof of attachment: agy fetches tools/list after connecting to the MCP
  // server, so a bridged turn with zero listings never had the toolset the
  // deny policy assumed, which is exactly the stranded case.
  let toolsListed = 0;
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

  /**
   * The exact tool list agy would receive, built defensively.
   *
   * The pieces come from separate modules, and a lazily imported bridge can
   * bind against a module instance older than the one on disk (an in-place
   * package update does this). When such a binding is `undefined`, `.map`/`.find`
   * threw inside the MCP handler, so agy got a JSON-RPC -32603 for `tools/list`
   * and no tools at all. Returning an empty catalog plus the error lets the
   * provider see that the bridge is unusable and degrade to agy's own tools,
   * instead of leaving the model with neither.
   */
  const advertisedTools = (): { tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>; error?: string } => {
    try {
      const tools = [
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
        ...readOnlyTools.list(),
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
      ];
      const names = new Set(tools.map((tool) => tool.name));
      const missing = [...BUILTIN_BRIDGE_TOOL_NAMES].filter((name) => !names.has(name));
      return missing.length === 0
        ? { tools }
        : { tools, error: `bridge catalog is missing ${missing.join(", ")}` };
    } catch (error) {
      return { tools: [], error: error instanceof Error ? error.message : String(error) };
    }
  };
  const health = (): McpBridgeHealth => {
    const catalog = advertisedTools();
    return {
      ok: catalog.error === undefined,
      toolCount: catalog.tools.length,
      ...(catalog.error === undefined ? {} : { error: catalog.error }),
    };
  };

  const createMcpServer = (session: BridgeSession): McpServer => {
    const mcp = new McpServer(
      { name: "pi-agy-bridge", version: "1" },
      { capabilities: { tools: {} } },
    );

    mcp.setToolListHandler(() => {
      toolsListed += 1;
      return { tools: advertisedTools().tools };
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
      const readOnly = readOnlyTools.handler(name);
      if (readOnly) return await readOnly(args);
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

  let leanHome: Promise<LeanBridgeProfile> | undefined;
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
        // Release the reservation even when close fails before its callbacks.
        session.closing = true;
        pendingSessions.delete(session);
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
    const stableDir = stableBridgeConfigDir(dir, options?.sessionId);
    try {
      await bind(preferredBridgePort(dir, options?.sessionId));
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
        return leanHome.then((profile) => {
          if (stopping) throw new Error("The Pi bridge is stopping.");
          return profile;
        });
      },
      describe: () => {
        let waitingPolls = 0;
        for (const record of escalations.values()) {
          if (record.wakePoll) waitingPolls += 1;
        }
        const catalog = advertisedTools();
        return {
          configDir,
          url: `http://127.0.0.1:${port}${BRIDGE_MCP_PATH}`,
          toolCount: catalog.tools.length,
          toolsListed,
          ...(catalog.error === undefined ? {} : { catalogError: catalog.error }),
          pendingResults: escalations.size,
          waitingPolls,
          listening: http.listening,
        };
      },
      setTools: (tools, options) => {
        bridgedTools = tools;
        leanDiscovery = options?.lean === true;
      },
      health,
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
