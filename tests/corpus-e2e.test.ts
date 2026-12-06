/**
 * The corpus through the delegation path.
 *
 * Split from `corpus.test.ts` because these cases drive a fake POSIX `agy`
 * child, which the portable gate (`gate:portable`) deliberately excludes.
 * The replay half is cross-platform; this half is not.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { executeAgyTask } from "../extensions/lib/execute.js";
import { resetPreflightCache } from "../extensions/lib/preflight.js";
import { validateAgyModelId } from "../extensions/lib/provider-models.js";
import { hasFlagPair, readFakeAgyArgs, withFakeAgy } from "./helpers.js";

const CORPUS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "agy-corpus",
);

/**
 * Pinned facts live in the corpus index, where a recapture starts as an
 * unreviewed `TODO` rather than a literal buried in this file.
 */
const index = JSON.parse(await readFile(path.join(CORPUS_DIR, "index.json"), "utf8")) as {
  scenarios: Array<{ id: string; expect: { usageTotalTokens?: number } }>;
};
function pinnedTotalTokens(id: string): number {
  const entry = index.scenarios.find((scenario) => scenario.id === id);
  const total = entry?.expect.usageTotalTokens;
  assert.equal(typeof total, "number", `${id} has no pinned usage total in the corpus index`);
  return total as number;
}

describe("agy protocol corpus: end to end", () => {
  it("drives a captured streamed turn through the delegation path", async () => {
    const raw = await readFile(path.join(CORPUS_DIR, "stream-turn.jsonl"), "utf8");
    await withFakeAgy(raw, async (bin) => {
      resetPreflightCache();
      const dir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-corpus-work-"));
      const result = await executeAgyTask(
        {
          prompt: "corpus replay",
          model_id: validateAgyModelId("gemini-4-neon-low"),
          mode: "plan",
          dir,
          timeout_ms: 60_000,
          new_session: true,
          stream: true,
        },
        undefined,
      );
      assert.match(result.text, /CORPUS-STREAM-OK/);
      assert.match(result.details.conversation_id ?? "", /^conv-corpus-\d+$/);
      assert.equal(result.details.usage?.total_tokens, pinnedTotalTokens("stream-turn"));
      const args = await readFakeAgyArgs(bin);
      assert.ok(args.some((argv) => hasFlagPair(argv, "--output-format", "stream-json")));
    });
  });

  it("drives a captured JSON envelope through the non-streaming path", async () => {
    const raw = await readFile(path.join(CORPUS_DIR, "json-envelope.jsonl"), "utf8");
    await withFakeAgy(raw, async (bin) => {
      resetPreflightCache();
      const dir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-corpus-work-"));
      const result = await executeAgyTask(
        {
          prompt: "corpus replay",
          model_id: validateAgyModelId("gemini-4-neon-low"),
          mode: "plan",
          dir,
          timeout_ms: 60_000,
          new_session: true,
          stream: false,
        },
        undefined,
      );
      assert.match(result.text, /CORPUS-JSON-OK/);
      assert.equal(result.details.usage?.total_tokens, pinnedTotalTokens("json-envelope"));
      const args = await readFakeAgyArgs(bin);
      assert.ok(args.some((argv) => hasFlagPair(argv, "--output-format", "json")));
    });
  });

  it("carries a no-bypass config into the run as a real restriction", async () => {
    // The corpus capture showed print mode proceeding regardless of the flag;
    // the deny rules, not the omitted flag, are what stop the command.
    const raw = await readFile(path.join(CORPUS_DIR, "stream-denied-command.jsonl"), "utf8");
    await withFakeAgy(raw, async (bin) => {
      resetPreflightCache();
      // A dedicated agent dir: writing the config into a directory another
      // test created would leak `skipPermissions: false` past this case.
      // The home is isolated too: the session document carries the user's own
      // permission rules, so a real settings.json would decide the assertion.
      const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
      const previousHome = process.env.HOME;
      const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-corpus-agent-"));
      const home = await mkdtemp(path.join(os.tmpdir(), "pi-agy-corpus-home-"));
      process.env.PI_CODING_AGENT_DIR = agentDir;
      process.env.HOME = home;
      try {
        await mkdir(agentDir, { recursive: true });
        await writeFile(
          path.join(agentDir, "agy-config.json"),
          JSON.stringify({ skipPermissions: false }),
        );
        const userSettings = path.join(home, ".gemini", "antigravity-cli");
        await mkdir(userSettings, { recursive: true });
        await writeFile(
          path.join(userSettings, "settings.json"),
          JSON.stringify({ permissions: { allow: ["command(printf CORPUS-DENIED-OK)"] } }),
        );
        const dir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-corpus-work-"));
        const result = await executeAgyTask(
          {
            prompt: "corpus replay",
            model_id: validateAgyModelId("gemini-4-neon-low"),
            mode: "accept-edits",
            dir,
            timeout_ms: 60_000,
            new_session: true,
            stream: true,
          },
          undefined,
        );
        assert.match(result.text, /permission denied/);
        assert.equal(result.details.permissions_skipped, false);
        const args = await readFakeAgyArgs(bin);
        const invocation = args.at(-1) ?? [];
        assert.ok(!invocation.includes("--dangerously-skip-permissions"));
        assert.deepEqual(JSON.parse(invocation[invocation.indexOf("--settings") + 1] ?? "{}"), {
          permissions: {
            allow: ["command(printf CORPUS-DENIED-OK)"],
            deny: ["command(*)", "write_file(*)"],
          },
        });
      } finally {
        if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
        if (previousHome === undefined) delete process.env.HOME;
        else process.env.HOME = previousHome;
      }
    });
  });
});
