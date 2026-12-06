import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

import { runAgyDoctor } from "../extensions/lib/doctor.js";
import { withFakeAgy } from "./helpers.js";

const liveRoster = [
  "gemini-4-neon-low\tGemini 4 Neon (Low)",
  "gemini-4-neon-high\tGemini 4 Neon (High)",
  "gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)",
  "gemini-pro-orchestrator-argon\tOrchestrator (Argon)",
].join("\n");
const doctorUsage = JSON.stringify({
  groups: [{ name: "Gemini Models", buckets: [{ remainingFraction: 0.5 }] }],
});

async function writeUserModelScopes(bin: string, enabledModels: unknown[]) {
  const agentDir = path.join(bin, "agent");
  // withFakeAgy restores the original environment when the test ends.
  process.env.PI_CODING_AGENT_DIR = agentDir;
  await mkdir(agentDir, { recursive: true });
  const settingsPath = path.join(agentDir, "settings.json");
  await writeFile(settingsPath, JSON.stringify({ enabledModels }));
  return settingsPath;
}

describe("agy doctor", () => {
  it("reports CLI, models, quota, local state, and the repository gate", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-agy-doctor-project-"));
    const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-doctor-agent-"));
    await writeFile(
      path.join(cwd, "package.json"),
      JSON.stringify({ scripts: { test: "node --test" } }),
    );
    await writeFile(
      path.join(agentDir, "agy-sessions.json"),
      JSON.stringify({
        [cwd]: {
          history: [
            {
              conversation_id: "doctor-conversation",
              model: "flash-medium",
              updated_at: new Date().toISOString(),
            },
          ],
        },
      }),
    );

    const usage = JSON.stringify({
      groups: [
        {
          name: "Gemini Models",
          buckets: [{ window: "5h", remainingFraction: 0.75 }],
        },
      ],
    });
    await withFakeAgy("", async () => {
      const previousDir = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      try {
        const report = await runAgyDoctor(cwd);
        assert.equal(report.status, "ok");
        assert.match(report.text, /✓ CLI: agy 1\.2\.0/);
        assert.match(report.text, /✓ Models: 1 aliases discovered \(flash-medium\)/);
        assert.match(report.text, /✓ Custom agents: 1 configured \(fake-agent\)/);
        assert.match(report.text, /✓ Quota: 1 windows across 1 model groups/);
        assert.match(report.text, /• Config: defaults/);
        assert.match(report.text, /✓ Sessions: 1 recorded for this workspace/);
        assert.match(report.text, /✓ Workspace lock: free/);
        assert.match(report.text, /✓ Verify: npm test \(package\.json\)/);
        assert.match(report.text, /• Provider: driver idle \(no provider turns yet\) · bridge configured, not started · catalog empty/);
      } finally {
        if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previousDir;
      }
    }, 0, 0, "", "", usage, 0, "gemini-3.8-flash-medium");
  });

  it("explains exact user model references without editing them or probing twice", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-agy-doctor-model-scope-"));
    const scopes = [
      "antigravity/gemini-4-argon",
      "antigravity/gemini-3-8-flash",
      "antigravity/gemini-4-neon-low",
      "antigravity/gemini-4-neon-low:high",
      "Antigravity/Gemini-4-Neon:high",
      "antigravity/gemini-4-hydrogen-low",
      "antigravity/gemini-pro-orchestrator-argon",
      "antigravity/gemini-4-*-high",
      "another-provider/gemini-4-argon",
      null,
    ];
    await withFakeAgy("", async (bin) => {
      const settingsPath = await writeUserModelScopes(bin, scopes);
      const report = await runAgyDoctor(cwd);
      const check = report.checks.find(({ name }) => name === "User enabledModels");
      assert.deepEqual(check, {
        name: "User enabledModels",
        status: "warn",
        detail: "antigravity/gemini-4-argon: not listed in the live catalog; "
          + "antigravity/gemini-3-8-flash: not listed in the live catalog; "
          + "antigravity/gemini-4-neon-low: use antigravity/gemini-4-neon:low; "
          + "antigravity/gemini-4-neon-low:high: use antigravity/gemini-4-neon:high. See /model for available choices.",
      });
      assert.equal(await readFile(settingsPath, "utf8"), JSON.stringify({ enabledModels: scopes }));
      assert.equal(await readFile(path.join(bin, "model-invocations"), "utf8"), "models\n");
    }, 0, 0, "", "", doctorUsage, 0, liveRoster);
  });

  for (const [label, raw, failure] of [
    ["failed discovery with partial stdout", liveRoster, "temporarily unavailable"],
    ["empty discovery", "", ""],
  ]) {
    it(`does not diagnose stale IDs after ${label}`, async () => {
      const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-agy-doctor-no-catalog-"));
      await withFakeAgy("", async (bin) => {
        await writeUserModelScopes(bin, ["antigravity/gemini-4-argon"]);
        const report = await runAgyDoctor(cwd);
        assert.match(report.text, /• User enabledModels: not checked: live agy catalog unavailable/);
        assert.doesNotMatch(report.text, /gemini-4-argon|not listed in the live catalog/);
        if (failure) assert.match(report.text, /✗ Models: .*temporarily unavailable/);
      }, 0, 0, "", "", doctorUsage, 0, raw, "fake-agent", "", failure);
    });
  }

  it("keeps provider runtime state when the config file is unreadable", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-agy-doctor-bad-config-"));
    const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-doctor-agent-"));
    await writeFile(path.join(agentDir, "agy-config.json"), "{ not json");
    const usage = JSON.stringify({
      groups: [{ name: "Gemini Models", buckets: [{ remainingFraction: 0.5 }] }],
    });
    await withFakeAgy("", async () => {
      const previousDir = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      try {
        const report = await runAgyDoctor(cwd);
        // Runtime state survives the bad file, and the bridge clause says it
        // does not know rather than claiming the bridge was turned off.
        assert.match(report.text, /• Provider: driver idle \(no provider turns yet\) · bridge state unknown \(config unreadable\) · catalog empty/);
      } finally {
        if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previousDir;
      }
    }, 0, 0, "", "", usage, 0, "gemini-3.8-flash-medium");
  });

  it("reports an explicitly disabled provider bridge without starting it", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-agy-doctor-bridge-off-"));
    const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-doctor-agent-"));
    await writeFile(path.join(agentDir, "agy-config.json"), JSON.stringify({ providerBridge: false }));
    const usage = JSON.stringify({
      groups: [{ name: "Gemini Models", buckets: [{ remainingFraction: 0.5 }] }],
    });
    await withFakeAgy("", async () => {
      const previousDir = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      try {
        const report = await runAgyDoctor(cwd);
        assert.equal(report.status, "ok");
        assert.match(report.text, /bridge disabled by configuration · catalog empty/);
      } finally {
        if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previousDir;
      }
    }, 0, 0, "", "", usage, 0, "gemini-3.8-flash-medium");
  });

  it("treats an empty custom-agent roster as healthy information", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-agy-doctor-no-agents-"));
    const usage = JSON.stringify({
      groups: [{ name: "Gemini Models", buckets: [{ remainingFraction: 0.5 }] }],
    });
    await withFakeAgy("", async () => {
      const report = await runAgyDoctor(cwd);
      assert.equal(report.status, "ok");
      assert.match(report.text, /• Custom agents: none configured/);
    }, 0, 0, "", "", usage, 0, "gemini-3.8-flash-medium", "");
  });

  it("warns when optional custom-agent discovery fails without failing the CLI", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-agy-doctor-agents-fail-"));
    const usage = JSON.stringify({
      groups: [{ name: "Gemini Models", buckets: [{ remainingFraction: 0.5 }] }],
    });
    await withFakeAgy("", async () => {
      const report = await runAgyDoctor(cwd);
      assert.equal(report.status, "warn");
      assert.match(report.text, /✓ CLI: agy 1\.2\.0/);
      assert.match(report.text, /! Custom agents: agy agents check failed \(exit 1\)\. unavailable/);
    }, 0, 0, "", "", usage, 0, "gemini-3.8-flash-medium", "", "unavailable");
  });

  it("reports exhausted quota as unhealthy", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-agy-doctor-quota-"));
    const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-doctor-agent-"));
    const usage = JSON.stringify({
      groups: [
        {
          name: "Gemini Models",
          buckets: [{ window: "weekly", remainingFraction: 0, resetAt: "tomorrow" }],
        },
      ],
    });
    await withFakeAgy("", async () => {
      const previousDir = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      try {
        const report = await runAgyDoctor(cwd);
        assert.equal(report.status, "error");
        assert.match(report.text, /✗ Quota: exhausted: Gemini Models weekly; resets tomorrow/);
      } finally {
        if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previousDir;
      }
    }, 0, 0, "", "", usage, 0, "gemini-3.8-flash-medium");
  });

  it("warns about invalid config and a corrupt session store", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-agy-doctor-state-"));
    const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-doctor-agent-"));
    await writeFile(
      path.join(agentDir, "agy-config.json"),
      JSON.stringify({ defaultModel: "not-a-model", skipPermissions: "yes", providerBridge: "no", providerLean: "yes" }),
    );
    await writeFile(path.join(agentDir, "agy-sessions.json"), "{broken");
    const usage = JSON.stringify({
      groups: [{ name: "Gemini Models", buckets: [{ remainingFraction: 0.5 }] }],
    });

    await withFakeAgy("", async () => {
      const previousDir = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      try {
        const report = await runAgyDoctor(cwd);
        assert.equal(report.status, "warn");
        assert.match(report.text, /! Config: .*unknown defaultModel 'not-a-model'/);
        assert.match(report.text, /skipPermissions must be boolean/);
        assert.match(report.text, /providerBridge must be boolean \(fails closed\)/);
        assert.match(report.text, /bridge state unknown \(providerBridge must be boolean\)/);
        assert.match(report.text, /providerLean must be boolean/);
        assert.match(report.text, /! Sessions: .*contains invalid JSON/);
      } finally {
        if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previousDir;
      }
    }, 0, 0, "", "", usage, 0, "gemini-3.8-flash-medium");
  });

  it("warns when lean is enabled with the bridge disabled", async (t) => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-agy-doctor-lean-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    await withFakeAgy("", async (bin) => {
      const agentDir = path.join(bin, "agent");
      process.env.PI_CODING_AGENT_DIR = agentDir;
      await mkdir(agentDir);
      const configPath = path.join(agentDir, "agy-config.json");
      await writeFile(configPath, '{"providerLean":true,"providerBridge":false}');
      const report = await runAgyDoctor(cwd);
      assert.match(report.text, /! Config: .*providerLean requires providerBridge/);
      await writeFile(configPath, '{"providerLean":true}');
      const ready = await runAgyDoctor(cwd);
      assert.match(ready.text, /✓ Config: .*provider bridge on · lean on/);
      await writeFile(configPath, JSON.stringify({ extra: "x".repeat(1024 * 1024) }));
      const oversized = await runAgyDoctor(cwd);
      assert.match(oversized.text, /! Config: .*exceeds the 1048576-byte limit/);
      assert.match(oversized.text, /bridge state unknown \(config unreadable\)/);
    }, 0, 0, "", "", doctorUsage, 0, liveRoster);
  });

  it("propagates cancellation instead of reporting environmental failures", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-agy-doctor-cancel-"));
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(runAgyDoctor(cwd, controller.signal), /agy doctor was cancelled/);
  });

  it("returns an actionable error report when agy is unavailable", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-agy-doctor-missing-"));
    const previousPath = process.env.PATH;
    const previousDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PATH = cwd;
    process.env.PI_CODING_AGENT_DIR = cwd;
    try {
      const report = await runAgyDoctor(cwd);
      assert.equal(report.status, "error");
      assert.match(report.text, /✗ CLI: Antigravity CLI is not installed/);
      assert.match(report.text, /• Models: skipped because the CLI check failed/);
      assert.match(report.text, /• Custom agents: skipped because the CLI check failed/);
      assert.match(report.text, /• Quota: skipped because the CLI check failed/);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousDir;
    }
  });
});
