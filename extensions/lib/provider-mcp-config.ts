/** Private agy configuration shared by the stock and lean provider profiles. */
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getDefaultConfigPath } from "./config.js";
import { LEAN_TOOL_INFO_NAME, POLL_TOOL_NAME } from "./provider-tools.js";

const BRIDGE_MCP_KEY = "pi-agy-tools";
export const BRIDGE_TOKEN_HEADER = "x-pi-agy-token";
export const BRIDGE_MCP_PATH = "/mcp";
const LEAN_AGENT_NAME = "pi-agy-lean";

export interface LeanBridgeProfile {
  home: string;
  agent: string;
}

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
export function allocateBridgeConfigDir(): string {
  bridgeSequence += 1;
  return path.join(bridgeBaseDir(), `bridge-${process.pid}-${bridgeSequence}`);
}

/** Scope the stable dir and preferred port to the provider's Pi session. */
function workspaceKey(workspaceDir: string, sessionId?: string): string {
  const dir = path.resolve(workspaceDir);
  const key = sessionId === undefined ? dir : JSON.stringify([dir, sessionId]);
  return createHash("sha256").update(key).digest("hex");
}

/**
 * Path agy sees for this provider session's bridge config. It must be *stable across
 * processes*: every agy child receives it in `--add-dir`, so a per-process name
 * changes the workspace surface agy is given and busts the upstream prompt
 * cache on the next resumed turn. Measured on 1.5.15: a cold resume read 0
 * cached tokens with a per-process path and ~7.3k with a stable one (the port
 * inside the config file made no difference).
 */
export function stableBridgeConfigDir(workspaceDir: string, sessionId?: string): string {
  return path.join(bridgeBaseDir(), `ws-${workspaceKey(workspaceDir, sessionId).slice(0, 16)}`);
}

/**
 * Port to try first: stable per session and workspace, chosen from the
 * dynamic range. If it is taken (including a hash collision),
 * the caller falls back to a unique dir and an ephemeral port, which is the
 * case the per-process name existed for.
 */
export function preferredBridgePort(workspaceDir: string, sessionId?: string): number {
  const hash = createHash("sha256").update(workspaceKey(workspaceDir, sessionId)).digest();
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
export async function sweepStaleBridgeDirs(): Promise<void> {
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
export async function sweepStaleLeanHomes(configDir: string): Promise<void> {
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

export async function writeBridgeConfig(configDir: string, port: number, token: string): Promise<void> {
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

/** Stage only the Pi MCP bridge and lean agent; never read or copy CLI credentials. */
export async function stageLeanHome(
  configDir: string,
  port: number,
  token: string,
  userHome = os.homedir(),
): Promise<LeanBridgeProfile> {
  const appData = path.join(userHome, ".gemini", "antigravity-cli");
  // Don't launch against an empty home: agy would start an interactive login.
  const signIn = await stat(path.join(appData, "antigravity-oauth-token")).catch(() => undefined);
  if (!signIn?.isFile()) throw new Error("Lean mode requires an existing agy sign-in in the supported file-backed layout. Run /agy setup; if it reports ready, use /agy lean off.");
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
    return { home, agent: LEAN_AGENT_NAME };
  } catch {
    await rm(home, { recursive: true, force: true }).catch(() => undefined);
    // Avoid surfacing sensitive paths or config contents from staging failures.
    throw new Error("Couldn't stage the private agy lean home; refusing to run without it.");
  }
}
