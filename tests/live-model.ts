import { inspectAgyModelIds, isStableModelId } from "../extensions/lib/inspect.js";

export function selectLiveModel(ids: readonly string[], requested?: string): string {
  const low = ids.filter((id) => id.endsWith("-low") && isStableModelId(id));
  const model = requested ?? low.find((id) => id.startsWith("gemini-")) ?? low[0];
  if (!model || !ids.includes(model)) {
    const reason = requested === undefined ? "No stable low-effort model found" : `Unknown model ${requested}`;
    throw new Error(`${reason}; pass an exact model ID after --. Available: ${ids.join(", ")}`);
  }
  return model;
}

export async function discoverLiveModel(dir: string, signal: AbortSignal, timeoutMs: number): Promise<string> {
  const model = selectLiveModel(await inspectAgyModelIds(dir, signal, timeoutMs), process.argv[2]);
  console.error(`Live test model: ${model}`);
  return model;
}
