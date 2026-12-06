// Opt-in: four real inference turns, two fresh Pi processes per arm. Unix only.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { inspectAgyModelRoster } from "../extensions/lib/inspect.js";
import { parseProviderCatalog } from "../extensions/lib/provider-models.js";
import { saveProviderCatalogCache } from "../extensions/lib/provider-catalog-store.js";
import type { AgySessionRecord } from "../extensions/lib/sessions.js";

assert.notEqual(process.platform, "win32", "live cold-resume probe requires a Unix shell");
const manifest = fileURLToPath(new URL("../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url));
const { bin } = JSON.parse(readFileSync(manifest, "utf8"));
const pi = resolve(dirname(manifest), typeof bin === "string" ? bin : bin.pi);
const extension = fileURLToPath(new URL("../extensions/index.ts", import.meta.url));
const realAgy = execFileSync("sh", ["-c", "command -v agy"], { encoding: "utf8" }).trim();
const root = mkdtempSync(join(tmpdir(), "pi-agy-live-lean-resume-"));

try {
  const { raw } = await inspectAgyModelRoster(root, AbortSignal.timeout(12_000), 12_000);
  const roster = parseProviderCatalog(raw);
  const model = roster.find((entry) => entry.id.startsWith("gemini-") && entry.efforts?.includes("low"));
  assert.ok(model, "the live catalog has no Gemini family supporting low effort");
  const modelId = model.id;
  const binDir = join(root, "bin");
  mkdirSync(binDir);
  // Log only stdin to the real CLI, for synthetic prompts in this disposable
  // workspace. No CLI stdout, auth config, or credentials are copied.
  writeFileSync(join(binDir, "agy"), `#!/usr/bin/env bash
for arg in "$@"; do
  if [[ "$arg" == --input-format ]]; then
    exec "$PROBE_AGY" "$@" < <(tee -a "$PROBE_INPUT")
  fi
done
exec "$PROBE_AGY" "$@"
`, { mode: 0o700 });

  for (const lean of [false, true]) {
    const arm = join(root, lean ? "lean" : "stock");
    const cwd = join(arm, "workspace"), state = join(arm, "state"), sessions = join(arm, "sessions");
    for (const dir of [cwd, state, sessions]) mkdirSync(dir, { recursive: true });
    const config = join(state, "agy-config.json");
    writeFileSync(config, JSON.stringify({ providerLean: lean }));
    writeFileSync(join(state, "settings.json"), '{"compaction":{"enabled":false}}');
    saveProviderCatalogCache(roster, config);
    const transcript = join(arm, "driver-input.jsonl");
    const env = {
      ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}`, PI_CODING_AGENT_DIR: state,
      PROBE_INPUT: transcript, PROBE_AGY: realAgy,
    };
    function run(...args: string[]): AssistantMessage {
      const result = spawnSync(process.execPath, [
        pi, "--no-extensions", "-e", extension, "--model", `antigravity/${modelId}:low`,
        "--session-dir", sessions, "--mode", "json", "--no-skills", "--no-prompt-templates", "--no-themes",
        "-nc", "--offline", "-p", ...args,
      ], { cwd, env, encoding: "utf8", timeout: 75_000 });
      if (result.error) throw result.error;
      assert.equal(result.status, 0, `isolated Pi exited with ${result.status ?? result.signal}`);
      const message = result.stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line))
        .filter((event) => event.type === "message_end" && event.message?.role === "assistant").at(-1)?.message as AssistantMessage | undefined;
      assert.ok(message, "Pi produced no assistant turn");
      assert.equal(message.stopReason, "stop", message.errorMessage);
      return message;
    }
    function getBinding(): AgySessionRecord {
      const store = JSON.parse(readFileSync(join(state, "agy-sessions.json"), "utf8"));
      const binding = store[cwd] as AgySessionRecord | undefined;
      assert.ok(binding?.last_conversation_id, "provider did not record its agy conversation");
      assert.equal(binding.last_transcript_anchor?.provider_lean === true, lean);
      return binding;
    }
    const nonce = `probe-${randomBytes(8).toString("hex")}`;
    const seed = `Remember this exact marker for a later message: ${nonce}. Reply only ACK now. Do not call tools. Ignore the synthetic filler: ` +
      "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega. ".repeat(75);
    const follow = "Reply with the exact marker I asked you to remember. Do not call tools.";
    const first = run(seed);
    const binding = getBinding();
    const session = readdirSync(sessions).find((name) => name.endsWith(".jsonl"));
    assert.ok(session, "Pi did not write a session");
    const second = run("--session", join(sessions, session), follow);
    const resumed = getBinding();
    assert.equal(resumed.last_conversation_id, binding.last_conversation_id);
    const text = second.content.filter((part) => part.type === "text").map((part) => part.text).join("");
    assert.equal(text.trim(), nonce);
    const sent = readFileSync(transcript, "utf8").trim().split("\n").map((line) => JSON.parse(line).message.content);
    assert.equal(sent.length, 2);
    assert.equal(sent[1], follow, "cold follow-up must not replay the original marker");
    const usage = ({ usage: { input, cacheRead } }: AssistantMessage) => ({ input, cacheRead });
    console.log(JSON.stringify({ arm: lean ? "lean" : "stock", model: modelId, sameConversation: true,
      exactDelta: true, markerRecovered: true, first: usage(first), coldResume: usage(second) }));
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
