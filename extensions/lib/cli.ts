import type { AgyModelSelector } from "./model-selection.js";
export {
  detectVerifyCommand,
  detectVerifyCommandFromPackageJson,
  detectVerifyCommandSource,
  formatVerifyCommand,
  type VerifyCommandSource,
} from "./verify.js";
export { parseJsonResponse } from "./parse.js";

export const AGY_MODEL_ALIASES = [
  "flash-low",
  "flash-medium",
  "flash-high",
  "pro-low",
  "pro-high",
  "sonnet",
  "opus",
  "gpt-oss",
] as const;

export type AgyModel = typeof AGY_MODEL_ALIASES[number];

export function isAgyModel(value: unknown): value is AgyModel {
  return typeof value === "string" && (AGY_MODEL_ALIASES as readonly string[]).includes(value);
}

/** Reasoning-effort values `agy --effort` documents. */
export type AgyEffort = "low" | "medium" | "high" | "xhigh" | "max";

export type { AgyQuotaEntry, AgyUsageSnapshot } from "./usage.js";

export type AgyOptions = AgyModelSelector & {
  prompt: string;
  effort?: AgyEffort;
  /** Optional custom agent name passed to `agy --agent`. */
  agent?: string;
  mode?: "plan" | "accept-edits" | "sandbox";
  dir: string;
  timeout_ms: number;
  conversation_id?: string;
  continue?: boolean;
  stream?: boolean;
  skipPermissions?: boolean;
  /** Session deny document; built with the user's own rules merged in when known. */
  session_settings?: string;
  json_schema?: string;
}

export type { AgyModelCatalog } from "./inspect.js";
export {
  checkAgyConnectivity,
  checkAgyHealth,
  checkAgyUsage,
  effortTiersForModelId,
  getModelCatalog,
  inspectAgyAgents,
  inspectAgyModelIds,
  inspectAgyModels,
  inspectAgyVersion,
  isStableModelId,
  namesEffortTierInId,
  normalizeAgyAgentName,
  parseAgyAgents,
  parseModelCatalog,
  resetModelCatalog,
  updateModelCatalog,
} from "./inspect.js";
export { isTransientAgyFailure } from "./retry.js";
export {
  buildAgyArgs,
  buildAgyPrompt,
  requireAgyModelId,
  resolveAgyModelAlias,
  resolveAgyModelId,
  supportsAgyEffort,
  supportsAgyEffortId,
} from "./args.js";

export { findAgyQuotaEntries, formatAgyUsage, isAgyQuotaExhausted, parseAgyUsage } from "./usage.js";

export { killProcessTree } from "./spawn.js";

export function getAgyConversationId(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const conversationId = (error as { conversation_id?: unknown }).conversation_id;
  return typeof conversationId === "string" ? conversationId : undefined;
}

export { spawnAgy, spawnAgyStream } from "./spawn.js";
