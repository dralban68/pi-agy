/** Read-only workspace tools served by the Pi bridge, independent of transport sessions. */
import * as path from "node:path";
import { checkAgyUsage, formatAgyUsage } from "./cli.js";
import type { CallToolResult, ToolDefinition } from "./mcp-transport.js";
import { loadProviderCatalogCache } from "./provider-catalog-store.js";
import { FALLBACK_PROVIDER_MODELS, parseProviderCatalog, type AgyProviderModelEntry } from "./provider-models.js";
import { READ_ONLY_BRIDGE_TOOL_NAMES } from "./provider-tools.js";
import { getHistory } from "./sessions.js";
import { ACTIVATE_SKILL_TOOL_NAME, formatSkillsSummary, readSkillContent, scanSkills } from "./skills.js";
import { runPreflightCommand } from "./spawn.js";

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

const CATALOG_TTL_MS = 5 * 60_000;
const HISTORY_LIMIT = 10;

interface CatalogCache {
  raw: string;
  at: number;
}

export function toolText(text: string, isError = false): CallToolResult {
  return isError ? { content: [{ type: "text", text }], isError } : { content: [{ type: "text", text }] };
}

export function stringArg(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

type ToolHandler = (args: Record<string, unknown>) => CallToolResult | Promise<CallToolResult>;
type ReadOnlyToolName = (typeof READ_ONLY_BRIDGE_TOOL_NAMES)[number];
interface ReadOnlyTool {
  description: string | (() => string);
  inputSchema: ToolDefinition["inputSchema"];
  call: ToolHandler;
}

/** Each bridge owns its catalog cache; identical probes still share the process-wide cap. */
export function createReadOnlyBridgeTools(dir: string) {
  let catalogCache: CatalogCache | undefined;
  const tools: Record<ReadOnlyToolName, ReadOnlyTool> = {
    "agy_sessions_list": {
      description:
        "List recorded agy conversations for a directory (ids, models, ages, summaries) to find a conversation to resume. Read-only.",
      inputSchema: {
        type: "object",
        properties: {
          dir: { type: "string", description: "Directory to list. Defaults to the current workspace." },
          limit: { type: "number", description: "Maximum entries (default 10, max 10)." },
        },
      },
      call: async (args) => {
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
      },
    },
    "agy_quota_report": {
      description:
        "Read current Antigravity model quotas and reset times without spending a model turn. Read-only.",
      inputSchema: {
        type: "object",
        properties: {
          model: { type: "string", description: "Optional agy model slug to focus the report." },
        },
      },
      call: async (args) => {
        const model = stringArg(args.model);
        const quota = await singleFlight(`quota:${dir}`, () =>
          withProbeSlot(() => checkAgyUsage(dir, undefined)),
        );
        const report = formatAgyUsage(quota, model) ?? "agy quota information is unavailable";
        return toolText(report);
      },
    },
    "agy_model_catalog": {
      description:
        "List agy models available to this workspace as Pi picker entries (id, agy --model value, effort tiers). Read-only.",
      inputSchema: { type: "object", properties: {} },
      call: async () => {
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
      },
    },
    [ACTIVATE_SKILL_TOOL_NAME]: {
      description: () => `Activate a Pi Agent Skill to read its full instructions (SKILL.md). Available skills:\n${formatSkillsSummary(scanSkills(dir))}`,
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
      call: (args) => {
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
      },
    },
  };
  return {
    list: (): ToolDefinition[] => READ_ONLY_BRIDGE_TOOL_NAMES.map((name) => {
      const { description, inputSchema } = tools[name];
      return { name, description: typeof description === "string" ? description : description(), inputSchema };
    }),
    handler: (name: string): ToolHandler | undefined => {
      const key = READ_ONLY_BRIDGE_TOOL_NAMES.find((candidate) => candidate === name);
      return key === undefined ? undefined : tools[key].call;
    },
  };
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
