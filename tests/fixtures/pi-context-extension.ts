/**
 * Pi-side fixture for tests/pi-context.test.ts: the real agy provider stream
 * (usage validation, cumulative differencing, Pi `Usage` normalization) wired
 * to a fake `agy` binary on PATH. Only the catalog is test-owned, and the
 * bridged tool list is empty, so each turn is pure model output.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

import {
  AGY_PROVIDER_API,
  AGY_PROVIDER_ID,
  closeProviderDrivers,
  createAgyStreamSimple,
} from "../../extensions/lib/provider.js";
import {
  toProviderModelDef,
  type AgyProviderModelEntry,
} from "../../extensions/lib/provider-models.js";

/** Test-local catalog: production ships no builtin model ids. */
export const CATALOG: AgyProviderModelEntry[] = [
  { full: "gemini-3.8-flash", id: "gemini-3-8-flash" },
];
export const MODEL = "gemini-3-8-flash";

export default function (pi: ExtensionAPI): void {
  const streamSimple = createAgyStreamSimple(
    {
      createStream: () => {
        const real = createAssistantMessageEventStream();
        const push = real.push.bind(real);
        return Object.assign(real, {
          push: (event: Record<string, unknown>) => push(event as never),
        });
      },
      getSystemPrompt: () => "Fixture system prompt.",
    },
    // No bridged tools: this fixture measures reported usage, not the bridge.
    { entries: CATALOG, tools: [], skipPermissions: true },
  );
  const baseUrl = "agy-provider://antigravity";
  const models = CATALOG.map((entry) => ({
    ...toProviderModelDef(entry),
    api: AGY_PROVIDER_API,
    provider: AGY_PROVIDER_ID,
    baseUrl,
  }));
  const turn = (model: { id: string }, context: { messages: unknown }) =>
    streamSimple({ id: model.id }, context.messages as never, {}) as never;
  pi.registerProvider({
    id: AGY_PROVIDER_ID,
    name: "Antigravity (agy) fixture",
    baseUrl,
    auth: {
      apiKey: {
        name: "Antigravity CLI (fixture)",
        resolve: async () => ({ auth: { apiKey: "not-used" } }),
      },
    },
    getModels: () => models,
    stream: turn,
    streamSimple: turn,
  });
  pi.on?.("session_shutdown", async () => {
    await closeProviderDrivers();
  });
}
