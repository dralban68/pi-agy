import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, rmdir, unlink } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

import { isAgyModel, type AgyModel } from "./cli.js";
import { readRegularFileBounded } from "./safe-read.js";
import { getDefaultStorePath } from "./sessions.js";

const execFileAsync = promisify(execFile);

const COMMAND_TTL_MS = 5 * 60 * 1000;
const COMMAND_TIMEOUT_MS = 5_000;
const CONFIG_WRITE_WAIT_MS = 3_000;
const CONFIG_WRITE_RETRY_MS = 25;
const CONFIG_RENAME_MAX_ATTEMPTS = 5;
const MAX_CONFIG_BYTES = 1024 * 1024;

// Opening or resolving a dangling link produces the same ENOENT as an
// absent config. Only actual absence should enable defaults or creation.
async function rethrowUnlessConfigAbsent(configPath: string, error: unknown): Promise<void> {
  if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  try {
    if (!(await lstat(configPath)).isSymbolicLink()) return;
  } catch (statError) {
    if ((statError as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw statError;
  }
  throw new Error(`${configPath} could not be resolved: its symlink target is missing.`, { cause: error });
}

export async function readAgyConfigFile(configPath: string, signal?: AbortSignal) {
  try {
    return await readRegularFileBounded(configPath, { maxBytes: MAX_CONFIG_BYTES }, signal);
  } catch (error) {
    signal?.throwIfAborted();
    await rethrowUnlessConfigAbsent(configPath, error);
    throw error;
  }
}

/**
 * Optional overrides loaded from `$PI_CODING_AGENT_DIR/agy-config.json`
 * (default `~/.pi/agent/agy-config.json`). A missing file uses defaults;
 * an unreadable or malformed file disables permission-sensitive options.
 */
export interface AgyConfig {
  /**
   * Auto-approve agy tool permission requests for accept-edits runs
   * (`--dangerously-skip-permissions`). Default `true`. When `false`, the run
   * omits the bypass and denies agy's own shell and write tools for the
   * session, because agy's print mode has no interactive approval path and
   * proceeds regardless of the flag. Reads and replies still work. agy
   * replaces a whole `permissions` block when the session document carries
   * one, so your own rules are re-sent with the two deny rules appended.
   */
  skipPermissions?: boolean;
  /** Default model alias when agy_execute omits model/tier (e.g. "flash-medium"). */
  defaultModel?: string;
  /**
   * Steer the default by recent usage balance when no explicit
   * `defaultModel`/`defaultModelCommand` is set: when the Gemini group
   * (flash/pro) carried `AGY_DEFAULT_MODEL_GEMINI_SHARE`% (default 75) of
   * the last `AGY_DEFAULT_MODEL_WINDOW_HOURS`h (default 24) of recorded
   * conversations (minimum `AGY_DEFAULT_MODEL_MIN_SESSIONS`, default 3),
   * the default flips to `sonnet` so routine delegation rests the hot
   * quota group. Missing/corrupt stores mean no signal (built-in default).
   */
  quotaBalancing?: boolean;
  /**
   * Shell command whose stdout is used as the default model alias when
   * `defaultModel` is unset — e.g. a quota-aware resolver. Must print a
   * single valid alias; failures and invalid output fall back to the
   * built-in default. Result cached for a few minutes per process.
   *
   * Trust boundary: executed verbatim via `sh -c`. Only point this at a
   * command you control — the config file is user-owned.
   */
  defaultModelCommand?: string;
  /**
   * Expose Pi-side read-only context (sessions, quota, model catalog) to
   * provider agy turns over a localhost MCP bridge injected via an extra
   * `--add-dir`. Default `true`. Set `false` to run provider turns plain.
   */
  providerBridge?: boolean;
  /** Experimental: load a Pi-tool-only agent for stream-json provider turns. */
  providerLean?: boolean;
}

export function getDefaultConfigPath(): string {
  const agentDir =
    process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
  return path.join(agentDir, "agy-config.json");
}

export type AgyConfigStatus = "ok" | "missing" | "unreadable";

export interface AgyConfigLoad {
  config: AgyConfig;
  status: AgyConfigStatus;
  /** Only a valid, explicit false opts out of Pi tool mediation. */
  bridgePolicy: "enabled" | "disabled" | "invalid";
}

/**
 * Read the config and say how the read went.
 *
 * Callers that only need normalized values use `loadAgyConfig`. Diagnostics
 * and provider policy also need to distinguish explicit opt-out from an
 * unreadable file or invalid setting, even when both normalize to false.
 */
export async function loadAgyConfigState(
  configPath = getDefaultConfigPath(),
  signal?: AbortSignal,
): Promise<AgyConfigLoad> {
  let text: string;
  try {
    ({ text } = await readAgyConfigFile(configPath, signal));
  } catch (error) {
    signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { config: {}, status: "missing", bridgePolicy: "enabled" };
    }
    return { config: { skipPermissions: false, providerBridge: false }, status: "unreadable", bridgePolicy: "invalid" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  // A missing file is the documented default. Anything else — truncated JSON
  // from an interrupted write, a permissions error, a bad manual edit, or a
  // top-level value that is not an object — must not fall back to those
  // defaults: they are permissive (skipPermissions defaults true), so doing so
  // would silently restore the bypass the file was written to remove.
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { config: { skipPermissions: false, providerBridge: false }, status: "unreadable", bridgePolicy: "invalid" };
  }

  const record = parsed as Record<string, unknown>;
  const config: AgyConfig = {};
  if (typeof record.defaultModel === "string") config.defaultModel = record.defaultModel;
  if (typeof record.defaultModelCommand === "string") {
    config.defaultModelCommand = record.defaultModelCommand;
  }
  if (typeof record.quotaBalancing === "boolean") {
    config.quotaBalancing = record.quotaBalancing;
  }
  if (typeof record.skipPermissions === "boolean") {
    config.skipPermissions = record.skipPermissions;
  } else if ("skipPermissions" in record) {
    // A malformed permission setting must never silently enable bypasses.
    config.skipPermissions = false;
  }
  let bridgePolicy: AgyConfigLoad["bridgePolicy"] = "enabled";
  if (typeof record.providerBridge === "boolean") {
    config.providerBridge = record.providerBridge;
    if (!record.providerBridge) bridgePolicy = "disabled";
  } else if ("providerBridge" in record) {
    // A malformed bridge setting must never silently open new surface.
    config.providerBridge = false;
    bridgePolicy = "invalid";
  }
  if (typeof record.providerLean === "boolean") config.providerLean = record.providerLean;
  return { config, status: "ok", bridgePolicy };
}

export async function loadAgyConfig(
  configPath = getDefaultConfigPath(),
  signal?: AbortSignal,
): Promise<AgyConfig> {
  return (await loadAgyConfigState(configPath, signal)).config;
}

/** Lock only cooperative writers; readers always see the last complete file. */
async function withConfigWriteLock(configPath: string, write: () => Promise<void>): Promise<void> {
  const lockPath = `${configPath}.lock`;
  await mkdir(path.dirname(configPath), { recursive: true });
  const deadline = performance.now() + CONFIG_WRITE_WAIT_MS;
  while (true) {
    try {
      await mkdir(lockPath, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (performance.now() >= deadline) {
        throw new Error(
          `Timed out waiting for the agy config write lock: ${lockPath}. ` +
          "Retry, or if a writer crashed, close all Pi sessions using this config before removing the empty lock directory.",
        );
      }
      // Never steal based on age. A suspended writer could wake up and
      // publish an old snapshot over a setting another writer just saved.
      await delay(CONFIG_WRITE_RETRY_MS);
    }
  }
  try {
    await write();
  } finally {
    // Non-recursive: the lock is empty; never delete accompanying user data.
    await rmdir(lockPath).catch(() => undefined);
  }
}

/**
 * Persist config overrides, preserving unknown keys.
 *
 * A config that exists but cannot be parsed is an error, not a blank slate:
 * writing `{ ...patch }` over it would drop every other setting, including the
 * `skipPermissions: false` that keeps the approval bypass off — turning a
 * harmless bridge toggle into a silent policy change. The caller reports the
 * error and the user fixes or removes the file.
 */
export async function saveAgyConfig(
  patch: Partial<AgyConfig>,
  configPath = getDefaultConfigPath(),
): Promise<void> {
  const requested = path.resolve(configPath);
  let target: string;
  try {
    target = await realpath(requested);
  } catch (error) {
    await rethrowUnlessConfigAbsent(requested, error);
    target = requested;
  }
  await withConfigWriteLock(target, () => patchConfigFile(target, patch));
}

async function patchConfigFile(configPath: string, patch: Partial<AgyConfig>): Promise<void> {
  let base: Record<string, unknown> = {};
  let text: string | undefined;
  let existingMode: number | undefined;
  try {
    const existing = await readAgyConfigFile(configPath);
    text = existing.text;
    if (process.platform !== "win32") existingMode = existing.mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw new Error(
        `Cannot update agy config: ${configPath} could not be read ` +
          `(${(error as Error).message}). Fix or remove the file first.`,
      );
    }
  }
  if (text !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(
        `Cannot update agy config: ${configPath} is not valid JSON. ` +
          "Fix or remove the file first — overwriting it would discard its other settings.",
      );
    }
    base = parsed as Record<string, unknown>;
  }
  const payload = JSON.stringify({ ...base, ...patch }, null, 2) + "\n";
  if (Buffer.byteLength(payload) > MAX_CONFIG_BYTES) {
    throw new Error(`Cannot update agy config: the new file exceeds the ${MAX_CONFIG_BYTES}-byte limit.`);
  }
  // Write-then-rename: an in-place write interrupted mid-stream leaves
  // truncated JSON, which loadAgyConfig now treats as a permission-relevant
  // failure. rename is atomic within a filesystem, so readers see either the
  // old file or the complete new one.
  const staged = `${configPath}.${process.pid}.${randomUUID()}.tmp`;
  const file = await open(staged, "wx", 0o600);
  try {
    try {
      await file.writeFile(payload, "utf8");
      // Preserve the mode of the same inode we read, not a later path lookup.
      if (existingMode !== undefined) await file.chmod(existingMode);
    } finally {
      await file.close();
    }
    await replaceConfigFile(staged, configPath);
  } finally {
    await unlink(staged).catch(() => undefined);
  }
}

/** A Windows reader or filesystem scanner can briefly block replacement. */
async function replaceConfigFile(staged: string, target: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(staged, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= CONFIG_RENAME_MAX_ATTEMPTS || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw error;
      await delay(CONFIG_WRITE_RETRY_MS);
    }
  }
}

const cachedCommandAliases = new Map<string, { at: number; alias?: AgyModel }>();

/**
 * Resolve the default model alias: an explicit `defaultModel` always wins,
 * then `defaultModelCommand` runs (cached) and its output is validated,
 * then `quotaBalancing` steers by recent usage. Returns undefined for the
 * built-in fallback.
 */
export async function resolveDefaultModel(
  config: AgyConfig,
  signal?: AbortSignal,
): Promise<AgyModel | undefined> {
  const configuredModel = normalizeConfiguredModel(config.defaultModel);
  if (configuredModel) return configuredModel;
  const command = config.defaultModelCommand?.trim();
  if (command) {
    const cached = cachedCommandAliases.get(command);
    if (cached && Date.now() - cached.at < COMMAND_TTL_MS) {
      return cached.alias;
    }

    const alias = await runDefaultModelCommand(command, signal);
    if (!signal?.aborted) {
      cachedCommandAliases.set(command, { at: Date.now(), alias });
    }
    return alias;
  }
  if (config.quotaBalancing) return resolveQuotaBalancedDefault();
  return undefined;
}

async function runDefaultModelCommand(
  command: string,
  signal?: AbortSignal,
): Promise<AgyModel | undefined> {
  try {
    const { stdout } = await execFileAsync("sh", ["-c", command], {
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: 16 * 1024,
      signal,
    });
    const alias = stdout.trim().split("\n")[0]?.trim() ?? "";
    return isAgyModel(alias) ? alias : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Native quota balancing (replaces the external agy-default-model.sh):
 * flip the default to `sonnet` when Gemini models carried nearly all
 * recent conversations. Unreadable stores mean no signal — never throw.
 */
async function resolveQuotaBalancedDefault(): Promise<AgyModel | undefined> {
  const windowHours = envNumber("AGY_DEFAULT_MODEL_WINDOW_HOURS", 24);
  const minSessions = envNumber("AGY_DEFAULT_MODEL_MIN_SESSIONS", 3);
  const geminiShare = envNumber("AGY_DEFAULT_MODEL_GEMINI_SHARE", 75);
  let gemini = 0;
  let other = 0;
  try {
    const parsed: unknown = JSON.parse(await readFile(getDefaultStorePath(), "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const cutoff = Date.now() - windowHours * 3_600_000;
    for (const record of Object.values(parsed as Record<string, unknown>)) {
      if (typeof record !== "object" || record === null) continue;
      const entry = record as {
        history?: unknown;
        last_conversation_id?: unknown;
        last_model?: unknown;
        updated_at?: unknown;
      };
      const entries: unknown[] = [
        ...(Array.isArray(entry.history) ? entry.history : []),
        ...(typeof entry.last_conversation_id === "string"
          ? [
              {
                conversation_id: entry.last_conversation_id,
                model: entry.last_model,
                updated_at: entry.updated_at,
              },
            ]
          : []),
      ];
      const seen = new Set<unknown>();
      for (const item of entries) {
        if (typeof item !== "object" || item === null) continue;
        const { conversation_id, model, updated_at } = item as {
          conversation_id?: unknown;
          model?: unknown;
          updated_at?: unknown;
        };
        if (seen.has(conversation_id)) continue;
        seen.add(conversation_id);
        const when = Date.parse(typeof updated_at === "string" ? updated_at : "");
        if (!Number.isFinite(when) || when < cutoff) continue;
        if (typeof model !== "string") continue;
        if (model.startsWith("flash") || model.startsWith("pro")) gemini++;
        else if (model === "sonnet" || model === "opus" || model === "gpt-oss") other++;
      }
    }
  } catch {
    return undefined;
  }
  const total = gemini + other;
  if (total === 0 || total < minSessions) return undefined;
  return (gemini * 100) / total >= geminiShare ? "sonnet" : undefined;
}

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

/** Test helper — drop the cached default-model command result. */
function normalizeConfiguredModel(value: unknown): AgyModel | undefined {
  if (value === "flash") return "flash-medium";
  if (value === "pro") return "pro-high";
  return isAgyModel(value) ? value : undefined;
}

export function resetDefaultModelCache(): void {
  cachedCommandAliases.clear();
}
