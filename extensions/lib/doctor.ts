import { readFile, stat as statFile } from "node:fs/promises";
import * as path from "node:path";

import {
  checkAgyUsage,
  inspectAgyAgents,
  inspectAgyVersion,
  isAgyModel,
  isAgyQuotaExhausted,
  type AgyUsageSnapshot,
} from "./cli.js";
import { getDefaultConfigPath, loadAgyConfigState, readAgyConfigFile } from "./config.js";
import { inspectAgyModelRoster } from "./inspect.js";
import { getProviderCatalogProvenance } from "./provider-catalog-store.js";
import { parseProviderCatalog, slugifyProviderId } from "./provider-models.js";
import { canonicalDir, getDirLockPath } from "./lock.js";
import { AGY_PROVIDER_ID, describeBridgeListings, getProviderStatus } from "./provider.js";
import { getDefaultStorePath, getHistory } from "./sessions.js";
import { formatSubagentCounts } from "./subagents.js";
import { detectVerifyCommandSource } from "./verify.js";

export type AgyDoctorStatus = "ok" | "info" | "warn" | "error";

export interface AgyDoctorCheck {
  name: string;
  status: AgyDoctorStatus;
  detail: string;
}

export interface AgyDoctorReport {
  cwd: string;
  checks: AgyDoctorCheck[];
  text: string;
  status: "ok" | "warn" | "error";
}

const DOCTOR_TIMEOUT_MS = 10_000;

/** Inspect agy and local extension state without starting a model turn. */
export async function runAgyDoctor(
  cwd: string,
  signal?: AbortSignal,
): Promise<AgyDoctorReport> {
  const resolvedCwd = path.resolve(cwd);
  const checks: AgyDoctorCheck[] = [];

  throwIfCancelled(signal);
  let cliAvailable = false;
  let liveModelRoster: string | undefined;
  try {
    const version = await inspectAgyVersion(resolvedCwd, signal, DOCTOR_TIMEOUT_MS);
    checks.push({
      name: "CLI",
      status: "ok",
      detail: version ? `agy ${version.replace(/^agy\s*/i, "")}` : "agy responded",
    });
    cliAvailable = true;
  } catch (error) {
    throwIfCancelled(signal);
    checks.push({ name: "CLI", status: "error", detail: withSetupHint(errorMessage(error)) });
  }

  if (cliAvailable) {
    const [modelsResult, agentsResult, usageResult] = await Promise.allSettled([
      inspectAgyModelRoster(resolvedCwd, signal, DOCTOR_TIMEOUT_MS),
      inspectAgyAgents(resolvedCwd, signal, DOCTOR_TIMEOUT_MS),
      checkAgyUsage(resolvedCwd, signal, DOCTOR_TIMEOUT_MS),
    ]);

    throwIfCancelled(signal);
    if (modelsResult.status === "fulfilled") {
      liveModelRoster = modelsResult.value.raw;
      const entries = Object.entries(modelsResult.value.aliases);
      checks.push({
        name: "Models",
        status: entries.length ? "ok" : "warn",
        detail: entries.length
          ? `${entries.length} aliases discovered (${entries.map(([alias]) => alias).join(", ")})`
          : "agy models returned no supported stable model aliases",
      });
    } else {
      checks.push({ name: "Models", status: "error", detail: withSetupHint(errorMessage(modelsResult.reason)) });
    }

    if (agentsResult.status === "fulfilled") {
      const agents = agentsResult.value;
      const shown = agents.slice(0, 8);
      checks.push({
        name: "Custom agents",
        status: agents.length ? "ok" : "info",
        detail: agents.length
          ? `${agents.length} configured (${shown.join(", ")}${agents.length > shown.length ? `, +${agents.length - shown.length} more` : ""})`
          : "none configured",
      });
    } else {
      checks.push({
        name: "Custom agents",
        status: "warn",
        detail: errorMessage(agentsResult.reason),
      });
    }

    if (usageResult.status === "fulfilled") {
      checks.push(quotaCheck(usageResult.value));
    } else {
      checks.push({ name: "Quota", status: "warn", detail: errorMessage(usageResult.reason) });
    }
  } else {
    checks.push({ name: "Models", status: "info", detail: "skipped because the CLI check failed" });
    checks.push({ name: "Custom agents", status: "info", detail: "skipped because the CLI check failed" });
    checks.push({ name: "Quota", status: "info", detail: "skipped because the CLI check failed" });
  }

  const modelScope = await userModelScopeCheck(liveModelRoster, signal);
  if (modelScope) checks.push(modelScope);
  throwIfCancelled(signal);
  checks.push(await configCheck(signal));
  throwIfCancelled(signal);
  checks.push(await providerCheck(resolvedCwd, signal));
  throwIfCancelled(signal);
  checks.push(await sessionsCheck(resolvedCwd, signal));
  throwIfCancelled(signal);
  checks.push(await lockCheck(resolvedCwd));
  throwIfCancelled(signal);

  try {
    const verify = await detectVerifyCommandSource(resolvedCwd);
    checks.push({
      name: "Verify",
      status: verify ? "ok" : "info",
      // Name the defining file: the command is injected into agy's prompt, so
      // what it runs is the checkout's code, not the command string.
      detail: verify
        ? `${verify.command} (${verify.definedIn})`
        : "no supported repository gate detected",
    });
  } catch (error) {
    checks.push({ name: "Verify", status: "warn", detail: errorMessage(error) });
  }

  const status = checks.some((check) => check.status === "error")
    ? "error"
    : checks.some((check) => check.status === "warn")
      ? "warn"
      : "ok";
  return {
    cwd: resolvedCwd,
    checks,
    status,
    text: formatAgyDoctorReport(resolvedCwd, checks),
  };
}

function formatAgyDoctorReport(cwd: string, checks: AgyDoctorCheck[]): string {
  const icon: Record<AgyDoctorStatus, string> = {
    ok: "✓",
    info: "•",
    warn: "!",
    error: "✗",
  };
  return [
    `agy doctor — ${cwd}`,
    ...checks.map((check) => `${icon[check.status]} ${check.name}: ${check.detail}`),
  ].join("\n");
}

// Diagnose only concrete provider-qualified references. Pi owns glob/fuzzy
// resolution and effective scope (project trust, overrides, and --models).
const EXACT_MODEL_SCOPE = /^antigravity\s*\/\s*([a-z0-9][a-z0-9._-]*)(?::(off|minimal|low|medium|high|xhigh|max))?$/i;
const MODEL_SCOPE_CHECK = "User enabledModels";

async function userModelScopeCheck(raw: string | undefined, signal?: AbortSignal): Promise<AgyDoctorCheck | undefined> {
  const settingsPath = path.join(path.dirname(getDefaultConfigPath()), "settings.json");
  let scopes: unknown;
  try {
    const settings = await readFile(settingsPath, { encoding: "utf8", signal });
    scopes = JSON.parse(settings.replace(/^\uFEFF/, ""))?.enabledModels;
  } catch (error) {
    throwIfCancelled(signal);
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    return { name: MODEL_SCOPE_CHECK, status: "info", detail: "not checked: user settings.json could not be read as JSON" };
  }
  if (!Array.isArray(scopes)) return;
  const refs = new Set<string>();
  for (const scope of scopes) {
    const match = typeof scope === "string" && EXACT_MODEL_SCOPE.exec(scope.trim());
    if (match) refs.add(match.slice(1).filter(Boolean).join(":").toLowerCase());
  }
  if (!refs.size) return;

  const live = raw === undefined ? [] : parseProviderCatalog(raw);
  if (!live.length) return { name: MODEL_SCOPE_CHECK, status: "info", detail: "not checked: live agy catalog unavailable" };

  const ids = new Set(live.map((entry) => entry.id));
  const tiers = new Map<string, { id: string; effort: string }>();
  for (const entry of live) {
    for (const effort of entry.efforts ?? []) {
      const slug = `${entry.full}-${effort}`.toLowerCase();
      const target = { id: entry.id, effort };
      tiers.set(slug, target);
      tiers.set(slugifyProviderId(slug), target);
    }
  }
  const issues: string[] = [];
  for (const ref of refs) {
    const [id, override] = ref.split(":");
    if (ids.has(id)) continue;
    const reference = `${AGY_PROVIDER_ID}/${ref}`;
    const tier = tiers.get(id);
    issues.push(tier
      ? `${reference}: use ${AGY_PROVIDER_ID}/${tier.id}:${override ?? tier.effort}`
      : `${reference}: not listed in the live catalog`);
  }
  if (!issues.length) {
    return { name: MODEL_SCOPE_CHECK, status: "ok", detail: "all exact Antigravity model references are listed in the live catalog" };
  }
  return {
    name: MODEL_SCOPE_CHECK,
    status: "warn",
    detail: `${issues.slice(0, 8).join("; ")}${issues.length > 8 ? `; +${issues.length - 8} more` : ""}. See /model for available choices.`,
  };
}

function quotaCheck(snapshot: AgyUsageSnapshot | undefined): AgyDoctorCheck {
  if (!snapshot) {
    return { name: "Quota", status: "warn", detail: "usage information is unavailable" };
  }
  if (snapshot.error) {
    return { name: "Quota", status: "warn", detail: snapshot.error };
  }
  if (snapshot.models.length === 0) {
    return {
      name: "Quota",
      status: "warn",
      detail: snapshot.raw_summary
        ? "usage command responded but no quota records were recognized"
        : "usage command returned no quota records",
    };
  }
  const groups = new Set(snapshot.models.map((entry) => entry.model));
  const exhausted = snapshot.models.filter((entry) => isAgyQuotaExhausted(entry));
  if (exhausted.length) {
    const exhaustedGroups = new Set(exhausted.map((entry) => entry.model));
    const affected = exhausted
      .map((entry) => {
        const window = entry.window ? ` ${entry.window}` : "";
        const reset = entry.reset_at ? `; resets ${entry.reset_at}` : "";
        return `${entry.model}${window}${reset}`;
      })
      .join(", ");
    return {
      name: "Quota",
      status: exhaustedGroups.size === groups.size ? "error" : "warn",
      detail: `exhausted: ${affected}`,
    };
  }
  return {
    name: "Quota",
    status: "ok",
    detail: `${snapshot.models.length} windows across ${groups.size} model groups`,
  };
}

async function configCheck(signal?: AbortSignal): Promise<AgyDoctorCheck> {
  const configPath = getDefaultConfigPath();
  try {
    const { text: raw } = await readAgyConfigFile(configPath, signal);
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { name: "Config", status: "warn", detail: `${configPath} is not a JSON object` };
    }
    const record = parsed as Record<string, unknown>;
    const invalid: string[] = [];
    const rawModel = record.defaultModel;
    const validModel =
      typeof rawModel === "string" &&
      (rawModel === "flash" || rawModel === "pro" || isAgyModel(rawModel));
    if ("defaultModel" in record && typeof rawModel !== "string") {
      invalid.push("defaultModel must be a string");
    } else if (typeof rawModel === "string" && !validModel) {
      invalid.push(`unknown defaultModel '${rawModel}'`);
    }
    if (
      "defaultModelCommand" in record &&
      typeof record.defaultModelCommand !== "string"
    ) {
      invalid.push("defaultModelCommand must be a string");
    }
    if ("quotaBalancing" in record && typeof record.quotaBalancing !== "boolean") {
      invalid.push("quotaBalancing must be boolean");
    }
    if ("skipPermissions" in record && typeof record.skipPermissions !== "boolean") {
      invalid.push("skipPermissions must be boolean (fails closed)");
    }
    const invalidBridge = "providerBridge" in record && typeof record.providerBridge !== "boolean";
    if (invalidBridge) invalid.push("providerBridge must be boolean (fails closed)");
    if ("providerLean" in record && typeof record.providerLean !== "boolean") {
      invalid.push("providerLean must be boolean");
    }
    const bridgeOff = record.providerBridge === false || invalidBridge;
    const lean = record.providerLean === true;
    if (lean && bridgeOff) {
      invalid.push("providerLean requires providerBridge; run /agy bridge on or /agy lean off");
    }
    const model = validModel
      ? rawModel
      : typeof record.defaultModelCommand === "string" && record.defaultModelCommand.trim()
        ? "command"
        : record.quotaBalancing === true
          ? "quota-balanced"
          : "built-in";
    const permissions =
      record.skipPermissions === false ||
      ("skipPermissions" in record && typeof record.skipPermissions !== "boolean")
        ? "permission bypass off"
        : "permission bypass on";
    return {
      name: "Config",
      status: invalid.length ? "warn" : "ok",
      detail: invalid.length
        ? `${configPath} · ${invalid.join("; ")}`
        : `${configPath} · default ${model} · ${permissions} · provider bridge ${bridgeOff ? "off" : "on"} · lean ${lean ? "on" : "off"}`,
    };
  } catch (error) {
    throwIfCancelled(signal);
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { name: "Config", status: "info", detail: `defaults (${configPath} not present)` };
    }
    if (error instanceof SyntaxError) {
      return { name: "Config", status: "warn", detail: `${configPath} contains invalid JSON` };
    }
    return { name: "Config", status: "warn", detail: errorMessage(error) };
  }
}

async function sessionsCheck(cwd: string, signal?: AbortSignal): Promise<AgyDoctorCheck> {
  const storePath = getDefaultStorePath();
  try {
    const parsed: unknown = JSON.parse(
      await readFile(storePath, { encoding: "utf8", signal }),
    );
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { name: "Sessions", status: "warn", detail: `${storePath} has an invalid shape` };
    }
    const history = await getHistory(cwd);
    return {
      name: "Sessions",
      status: "ok",
      detail: `${history.length} recorded for this workspace · ${storePath}`,
    };
  } catch (error) {
    throwIfCancelled(signal);
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { name: "Sessions", status: "info", detail: `none recorded (${storePath} not present)` };
    }
    if (error instanceof SyntaxError) {
      return { name: "Sessions", status: "warn", detail: `${storePath} contains invalid JSON` };
    }
    return { name: "Sessions", status: "warn", detail: errorMessage(error) };
  }
}

async function lockCheck(cwd: string): Promise<AgyDoctorCheck> {
  const canonical = await canonicalDir(cwd);
  const lockPath = getDirLockPath(canonical);
  try {
    const lock = await statFile(lockPath);
    const ageSeconds = Math.max(0, Math.round((Date.now() - lock.mtimeMs) / 1_000));
    return {
      name: "Workspace lock",
      status: "warn",
      detail:
        ageSeconds > 30
          ? `stale (${ageSeconds}s old; auto-recovers on next run) · ${lockPath}`
          : `active (${ageSeconds}s old) · ${lockPath}`,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { name: "Workspace lock", status: "ok", detail: "free" };
    }
    return { name: "Workspace lock", status: "warn", detail: errorMessage(error) };
  }
}

/** Provider runtime state and passive model-catalog provenance. Never throws. */
/**
 * Both of doctor's actionable failures — no CLI, or a CLI that cannot list
 * models because it is signed out — are exactly what `/agy setup` exists for,
 * so name it instead of leaving the user to guess the next command.
 */
function withSetupHint(detail: string): string {
  return /not installed|not authenticated|authentication required|sign in/i.test(detail)
    ? `${detail} — run /agy setup`
    : detail;
}

async function providerCheck(cwd: string, signal?: AbortSignal): Promise<AgyDoctorCheck> {
  try {
    const runtime = getProviderStatus(cwd);
    // The Config check owns config errors; a bad file must not hide runtime state.
    const bridgeSetting = await loadAgyConfigState(undefined, signal).then(
      (loaded) => loaded.status === "unreadable" ? ("unreadable" as const) : loaded.bridgePolicy,
      () => "unreadable" as const,
    );
    throwIfCancelled(signal);
    const catalog = getProviderCatalogProvenance();
    const describeSession = (status: (typeof runtime.sessions)[number]): string => {
      const parts: string[] = [];
      if (status.driver) {
        const stats = status.driver;
        parts.push(
          `driver ${stats.state} · ${stats.turns} turn${stats.turns === 1 ? "" : "s"}` +
          ` (${stats.reuses} reuse${stats.reuses === 1 ? "" : "s"}, ${stats.recycles} recycle${stats.recycles === 1 ? "" : "s"}` +
          `${stats.lastRecycleReason ? `: ${stats.lastRecycleReason}` : ""})`,
        );
      } else {
        parts.push("driver idle (no provider turns yet)");
      }
      parts.push(bridgeSetting === "unreadable"
        ? "bridge state unknown (config unreadable)"
        : bridgeSetting === "invalid"
        ? "bridge state unknown (providerBridge must be boolean)"
        : bridgeSetting === "disabled"
        ? "bridge disabled by configuration"
        : status.bridgeFailure
        ? `bridge failed: ${status.bridgeFailure}`
        : status.bridge?.listening
          ? status.bridge.catalogError
            ? `bridge listening but unusable (${status.bridge.toolCount} tools): ${status.bridge.catalogError}`
            : `bridge listening (${status.bridge.toolCount} tools, ${describeBridgeListings(status.bridge.toolsListed)}${status.bridge.pendingResults ? `, ${status.bridge.pendingResults} pending` : ""})`
          : status.bridge
            ? "bridge started, listener unavailable"
            : "bridge configured, not started");
      if (status.driver && status.driver.turns > 0) parts.push("provider used");
      // Only while a turn is live: a finished turn's children are history.
      if (status.driver?.subagents && status.driver.state === "running") {
        parts.push(formatSubagentCounts(status.driver.subagents));
      }
      const diagnostics = status.diagnostics;
      if (diagnostics?.promptMode === "delta") {
        parts.push("last prompt: new messages only (delta)");
      } else if (diagnostics?.promptMode === "full") {
        const restarted = diagnostics.conversationRestarted ? "; started fresh" : "";
        parts.push(`last prompt: full context${diagnostics.promptFallbackReason ? ` (${diagnostics.promptFallbackReason}${restarted})` : ""}`);
      }
      if (diagnostics?.cacheReadTokens !== undefined) {
        parts.push(`last turn: ${diagnostics.cacheReadTokens} cache-read tokens`);
      }
      if (diagnostics) {
        parts.push(diagnostics.deniedActions === undefined
          ? "denied-action count not reported"
          : `${diagnostics.deniedActions} denied action(s) reported last turn`);
        // Separate from agy's own count: a refusal by pi-agy's session policy
        // does not appear there, and this is the one the user had to diagnose
        // from the model's prose alone.
        if (diagnostics.nativeDenials?.length) {
          parts.push(`policy refused ${diagnostics.nativeDenials.join(", ")} last turn`);
        }
      }
      if (status.suspended.length > 0) {
        const names = status.suspended.map((entry) => entry.toolName).join(", ");
        parts.push(`${status.suspended.length} suspended awaiting Pi tools (${names})`);
      }
      return parts.join(" · ");
    };
    const sessions = runtime.sessions.length ? runtime.sessions : [runtime];
    const parts = sessions.map((session) => {
      const detail = describeSession(session);
      return sessions.length === 1 ? detail : `${session.sessionId ?? "no session ID"}: ${detail}`;
    });
    parts.push(catalog.source === "empty"
      ? "catalog empty"
      : `catalog ${catalog.source} (${catalog.count} models${catalog.ageMs === undefined ? "" : `, observed ${Math.floor(catalog.ageMs / 60_000)}m ago`})`);
    if (runtime.stagedImages > 0) {
      parts.push(`${runtime.stagedImages} staged image dirs live`);
    }
    return {
      name: "Provider",
      status: sessions.some((session) => session.driver) ? "ok" : "info",
      detail: parts.join(" · "),
    };
  } catch (error) {
    return { name: "Provider", status: "warn", detail: errorMessage(error) };
  }
}

function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("agy doctor was cancelled");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
