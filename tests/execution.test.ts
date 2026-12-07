import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { chmod, mkdir, mkdtemp, readdir, readFile, stat as statFile, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { describe, it, mock } from "node:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";

const execAsync = promisify(execFile);

import {
  buildAgyArgs,
  buildAgyPrompt,
  isAgyModel,
  isTransientAgyFailure,
  parseModelCatalog,
  resetModelCatalog,
  resolveAgyModelId,
  updateModelCatalog,
} from "../extensions/lib/cli.js";
import { validateAgyModelId } from "../extensions/lib/provider-models.js";
import { resolveAgyMode, truncate } from "../extensions/index.js";
import piAgyExtension from "../extensions/index.js";
import { registerAgyCommand } from "../extensions/commands.js";
import { executeConfirmedRun } from "../extensions/command-run.js";
import { executeAgyTask } from "../extensions/lib/execute.js";
import { resetPreflightCache } from "../extensions/lib/preflight.js";
import { withDirLock } from "../extensions/lib/lock.js";
import { detectVerifyCommand } from "../extensions/lib/verify.js";
import { summarizeGitDiff } from "../extensions/lib/postflight.js";
import { loadAgyConfig, resetDefaultModelCache, resolveDefaultModel } from "../extensions/lib/config.js";
import {
  accumulateRunResult,
  finalizeRunResult,
  formatStepProgress,
  parseStreamLine,
} from "../extensions/lib/stream.js";
import { parseJsonResponse } from "../extensions/lib/parse.js";
import { SUMMARY_CONTEXT_MAX_CHARS } from "../extensions/lib/context.js";
import { parseAgyCommandArgs } from "../extensions/commands.js";
import { createSessionStore, getDefaultStorePath } from "../extensions/lib/sessions.js";
import { hasFlagPair, readFakeAgyArgs, withFakeAgy } from "./helpers.js";
import { awaitNativeTurn, awaitWithWatchdog, withTimingFakeAgy } from "./timing-helpers.js";
describe("resolveAgyMode", () => {
  it("defaults direct tool calls to accept-edits", () => {
    assert.equal(resolveAgyMode(), "accept-edits");
    assert.equal(resolveAgyMode("plan"), "plan");
  });
});

describe("extension registration", () => {
  it("registers the /agy command and the agy_execute tool", () => {
    const commands: string[] = [];
    const tools: Array<{ name: string; parameters?: unknown }> = [];
    const fakePi = {
      registerCommand: (name: string) => commands.push(name),
      registerTool: (tool: { name: string; parameters?: unknown }) => tools.push(tool),
    };
    piAgyExtension(fakePi as unknown as ExtensionAPI);
    assert.deepEqual(commands, ["agy"]);
    assert.equal(tools.length, 5);
    assert.equal(tools[0].name, "agy_execute");
    assert.equal(tools[1].name, "agy_agents");
    assert.equal(tools[2].name, "agy_history");
    assert.equal(tools[3].name, "agy_tasks");
    assert.equal(tools[4].name, "agy_usage");
    for (const tool of tools) assert.ok(tool.parameters);
  });

  it("lists recorded conversations through agy_history", async () => {
    type HistoryTool = {
      execute: (...args: any[]) => Promise<{
        content: Array<{ text: string }>;
        details: { dir: string; conversations: Array<{ conversation_id: string; summary?: string }> };
      }>;
    };
    let historyTool: HistoryTool | undefined;
    const fakePi = {
      registerCommand: () => {},
      registerTool: (tool: { name: string; execute?: (...args: any[]) => Promise<any> }) => {
        if (tool.name === "agy_history" && tool.execute) {
          historyTool = tool as unknown as HistoryTool;
        }
      },
    };
    piAgyExtension(fakePi as unknown as ExtensionAPI);
    assert.ok(historyTool);

    const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-agentdir-"));
    const previousDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const workDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-workdir-"));
    await writeFile(
      path.join(agentDir, "agy-sessions.json"),
      JSON.stringify({
        [path.resolve(workDir)]: {
          last_conversation_id: "conv-1",
          last_model: "flash-low",
          updated_at: new Date().toISOString(),
          history: [
            {
              conversation_id: "conv-1",
              model: "flash-low",
              agent: "gsd-debugger",
              updated_at: new Date().toISOString(),
              summary: "fix git conflicts",
            },
            {
              conversation_id: "conv-2",
              model: "sonnet",
              updated_at: new Date(Date.now() - 3_600_000).toISOString(),
              summary: "review the auth diff",
            },
          ],
        },
      }),
    );
    try {
      const result = await historyTool!.execute("hist-1", {}, undefined, undefined, {
        cwd: workDir,
      });
      assert.match(result.content[0].text, new RegExp(`agy conversations for .*${workDir}`));
      assert.match(result.content[0].text, /conv-1/);
      assert.match(result.content[0].text, /flash-low · agent gsd-debugger · just now/);
      assert.match(result.content[0].text, /fix git conflicts/);
      assert.match(result.content[0].text, /sonnet · 1h ago/);
      assert.match(result.content[0].text, /review the auth diff/);
      assert.match(result.content[0].text, /Resume with agy_execute conversation_id/);
      assert.equal(result.details.conversations.length, 2);

      const limited = await historyTool!.execute("hist-2", { limit: 1 }, undefined, undefined, {
        cwd: workDir,
      });
      assert.equal(limited.details.conversations.length, 1);
      assert.equal(limited.details.conversations[0].conversation_id, "conv-1");

      const empty = await historyTool!.execute("hist-3", {}, undefined, undefined, {
        cwd: path.join(workDir, "subdir"),
      });
      assert.match(empty.content[0].text, /No agy conversations are recorded/);
    } finally {
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousDir;
    }
  });

  it("lists configured custom agents through agy_agents", async () => {
    type AgentsTool = {
      execute: (...args: any[]) => Promise<{
        content: Array<{ text: string }>;
        details: { agents: string[] };
      }>;
    };
    let agentsTool: AgentsTool | undefined;
    piAgyExtension({
      registerCommand: () => {},
      registerTool: (tool: { name: string; execute?: (...args: any[]) => Promise<any> }) => {
        if (tool.name === "agy_agents" && tool.execute) agentsTool = tool as AgentsTool;
      },
    } as unknown as ExtensionAPI);

    await withFakeAgy("", async () => {
      const result = await agentsTool!.execute(
        "agents-1",
        {},
        undefined,
        undefined,
        { cwd: process.cwd() },
      );
      assert.deepEqual(result.details.agents, ["fake-agent"]);
      assert.match(result.content[0].text, /configured agy agents:\n- fake-agent/);
    });
  });

  it("reports targeted quota status through agy_usage", async () => {
    type UsageTool = {
      execute: (...args: any[]) => Promise<{
        content: Array<{ text: string }>;
        details: { quota_status?: string };
      }>;
    };
    let usageTool: UsageTool | undefined;
    const fakePi = {
      registerCommand: () => {},
      registerTool: (tool: { name: string; execute?: (...args: any[]) => Promise<any> }) => {
        if (tool.name === "agy_usage" && tool.execute) {
          usageTool = tool as unknown as UsageTool;
        }
      },
    };
    piAgyExtension(fakePi as unknown as ExtensionAPI);
    const usage = JSON.stringify({
      quotas: [{ model: "claude-sonnet-4-6", remainingPercent: 0 }],
    });
    await withFakeAgy("{}", async () => {
      resetPreflightCache();
      const result = await usageTool!.execute(
        "usage-1",
        { model: "sonnet" },
        undefined,
        undefined,
        { cwd: process.cwd() },
      );
      assert.equal(result.details.quota_status, "exhausted");
      assert.match(result.content[0].text, /selected model .*exhausted/);
    }, 0, 0, "", "", usage);
  });

  it("tells the agent to run an ancestor-defined gate from its own directory", async () => {
    const repo = await mkdtemp(path.join(os.tmpdir(), "pi-agy-verify-ancestor-"));
    await writeFile(
      path.join(repo, "package.json"),
      JSON.stringify({ scripts: { ci: "echo gate" } }),
    );
    const workspace = path.join(repo, "nested", "workspace");
    await mkdir(workspace, { recursive: true });
    // A nearer manifest without a `ci` script: running the discovered command
    // here would resolve this one instead of the gate's.
    await writeFile(path.join(workspace, "package.json"), JSON.stringify({ scripts: {} }));
    const raw =
      JSON.stringify({ event: "result", result: { response: "done", status: "SUCCESS" } }) + "\n";
    await withFakeAgy(raw, async (bin) => {
      resetPreflightCache();
      await executeAgyTask(
        {
          prompt: "edit the file",
          mode: "accept-edits",
          dir: workspace,
          timeout_ms: 60_000,
          new_session: true,
          stream: true,
        },
        undefined,
      );
      const printArgs = (await readFakeAgyArgs(bin)).find(
        (argv) => argv.includes("-p") && !argv.includes("/usage"),
      )!;
      // The fake writes one argv per line, so a multi-line prompt spans entries.
      const prompt = printArgs.slice(printArgs.indexOf("-p") + 1).join("\n");
      assert.match(prompt, /npm run ci \(defined in \.\.\/\.\.\/package\.json; run it from that directory\)/);
    });
  });

  it("gates accept-edits behind the TUI confirmation dialog", async () => {
    type ExecuteTool = {
      execute: (...args: any[]) => Promise<any>;
    };
    let executeTool: ExecuteTool | undefined;
    const fakePi = {
      registerCommand: () => {},
      registerTool: (tool: { name: string; execute?: (...args: any[]) => Promise<any> }) => {
        if (tool.name === "agy_execute" && tool.execute) {
          executeTool = tool as unknown as ExecuteTool;
        }
      },
    };
    piAgyExtension(fakePi as unknown as ExtensionAPI);
    assert.ok(executeTool);

    const params = {
      prompt: "write things",
      mode: "accept-edits",
      timeout_ms: 60_000,
    };

    // Headless runs must never reach agy with write permissions.
    await assert.rejects(
      executeTool!.execute("gate-1", params, undefined, undefined, {
        cwd: process.cwd(),
        hasUI: false,
      }),
      /accept-edits requires interactive confirmation/,
    );

    // A declined confirmation stops the run before spawning.
    await assert.rejects(
      executeTool!.execute("gate-2", params, undefined, undefined, {
        cwd: process.cwd(),
        hasUI: true,
        ui: { confirm: async () => false },
      }),
      /cancelled by user/,
    );
  });

  it("hands opted-in Pi context to agy without system or tool-result content", async () => {
    type ExecuteTool = { execute: (...args: any[]) => Promise<any> };
    let executeTool: ExecuteTool | undefined;
    const fakePi = {
      registerCommand: () => {},
      registerTool: (tool: { name: string; execute?: (...args: any[]) => Promise<any> }) => {
        if (tool.name === "agy_execute" && tool.execute) executeTool = tool as ExecuteTool;
      },
    };
    piAgyExtension(fakePi as unknown as ExtensionAPI);
    const raw =
      JSON.stringify({ event: "result", result: { response: "context received", status: "SUCCESS" } }) +
      "\n";

    await withFakeAgy(raw, async (bin) => {
      resetPreflightCache();
      const workDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-context-work-"));
      const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-context-agent-"));
      const previousDir = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      try {
        const result = await executeTool!.execute(
          "context-1",
          {
            prompt: "Review the compatibility decision",
            model: "flash-medium",
            mode: "plan",
            context: "recent",
            timeout_ms: 60_000,
          },
          undefined,
          undefined,
          {
            cwd: workDir,
            // `plan` writes nothing, so the accept-edits approval does not
            // apply; forwarding transcript text still asks, because the text
            // reaches agy and its provider.
            hasUI: true,
            ui: { confirm: async () => true },
            sessionManager: {
              buildContextEntries: () => [
                { type: "message", message: { role: "system", content: "SYSTEM_SECRET" } },
                {
                  type: "message",
                  message: { role: "user", content: "Keep the public API stable" },
                },
                {
                  type: "message",
                  message: {
                    role: "toolResult",
                    content: [{ type: "text", text: "TOOL_SECRET" }],
                  },
                },
              ],
            },
          },
        );

        const invocations = await readFakeAgyArgs(bin);
        const printArgs = invocations.find(
          (argv) => argv.includes("-p") && !argv.includes("/usage"),
        )!;
        const recordedInvocation = printArgs.join("\n");
        assert.match(recordedInvocation, /Keep the public API stable/);
        assert.match(recordedInvocation, /Review the compatibility decision/);
        assert.ok(!recordedInvocation.includes("SYSTEM_SECRET"));
        assert.ok(!recordedInvocation.includes("TOOL_SECRET"));
        assert.equal(result.details.context_mode, "recent");
        assert.ok(result.details.context_chars > 0);
      } finally {
        if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previousDir;
      }
    });
  });

  it("caps recent context to summary when resuming a conversation", async () => {
    type ExecuteTool = { execute: (...args: any[]) => Promise<any> };
    let executeTool: ExecuteTool | undefined;
    const fakePi = {
      registerCommand: () => {},
      registerTool: (tool: { name: string; execute?: (...args: any[]) => Promise<any> }) => {
        if (tool.name === "agy_execute" && tool.execute) executeTool = tool as ExecuteTool;
      },
    };
    piAgyExtension(fakePi as unknown as ExtensionAPI);
    const raw =
      JSON.stringify({ event: "result", result: { response: "resumed", status: "SUCCESS" } }) +
      "\n";

    await withFakeAgy(raw, async (bin) => {
      resetPreflightCache();
      const workDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-resume-ctx-work-"));
      const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-resume-ctx-agent-"));
      const previousDir = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      try {
        const entries = Array.from({ length: 6 }, (_, index) => ({
          type: "message",
          message: { role: "user", content: `resume-marker-${index}` },
        }));
        const result = await executeTool!.execute(
          "context-resume-1",
          {
            prompt: "Continue the approved change",
            model: "flash-medium",
            mode: "plan",
            context: "recent",
            conversation_id: "conv-resume-1",
            timeout_ms: 60_000,
          },
          undefined,
          undefined,
          {
            cwd: workDir,
            hasUI: true,
            ui: { confirm: async () => true },
            sessionManager: { buildContextEntries: () => entries },
          },
        );

        const invocations = await readFakeAgyArgs(bin);
        const printArgs = invocations.find(
          (argv) => argv.includes("-p") && !argv.includes("/usage"),
        )!;
        const recordedInvocation = printArgs.join("\n");
        // Summary keeps the latest messages: the tail survives, the head is cut.
        assert.match(recordedInvocation, /resume-marker-5/);
        assert.ok(!recordedInvocation.includes("resume-marker-0"));
        assert.equal(result.details.context_mode, "summary");
        assert.ok(result.details.context_chars > 0);
        assert.ok(result.details.context_chars <= SUMMARY_CONTEXT_MAX_CHARS);
      } finally {
        if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previousDir;
      }
    });
  });

  it("validates the agy_usage working directory before spawning", async () => {
    type UsageTool = {
      execute: (...args: any[]) => Promise<unknown>;
    };
    let usageTool: UsageTool | undefined;
    const fakePi = {
      registerCommand: () => {},
      registerTool: (tool: { name: string; execute?: (...args: any[]) => Promise<any> }) => {
        if (tool.name === "agy_usage" && tool.execute) {
          usageTool = tool as unknown as UsageTool;
        }
      },
    };
    piAgyExtension(fakePi as unknown as ExtensionAPI);
    assert.ok(usageTool);

    // A missing dir must not be misreported as a missing CLI installation.
    await assert.rejects(
      usageTool!.execute(
        "usage-dir-1",
        { dir: "/nonexistent/pi-agy-missing-dir" },
        undefined,
        undefined,
        { cwd: process.cwd() },
      ),
      /Working directory does not exist: /,
    );
    await assert.rejects(
      usageTool!.execute(
        "usage-dir-2",
        { dir: "package.json" },
        undefined,
        undefined,
        { cwd: process.cwd() },
      ),
      /Working directory is not a directory: /,
    );
  });
});


describe("shared executor", () => {
  it("resolves stderr text when stdout carries no response on success", async () => {
    const bin = await mkdtemp(path.join(os.tmpdir(), "pi-agy-stderr-bin-"));
    await writeFile(
      path.join(bin, "agy"),
      "#!/usr/bin/env bash\nset -eu\nif [ \"$1\" = \"--version\" ]; then echo \"agy 1.2.0\"; exit 0; fi\nprintf '   \\n'\necho \"the real message\" >&2\nexit 0\n",
    );
    await chmod(path.join(bin, "agy"), 0o755);
    const { spawnAgy } = await import("../extensions/lib/cli.js");
    const originalPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
    try {
      const dir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-stderr-fallback-"));
      const response = await spawnAgy(
        { prompt: "say something", dir, timeout_ms: 30_000 },
        new AbortController().signal,
      );
      assert.match(response, /the real message/);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

  it("prefers stdout responses over stderr diagnostics on success", async () => {
    const bin = await mkdtemp(path.join(os.tmpdir(), "pi-agy-stdout-bin-"));
    await writeFile(
      path.join(bin, "agy"),
      "#!/usr/bin/env bash\nset -eu\nprintf '%s\\n' '{\"event\":\"result\",\"result\":{\"status\":\"SUCCESS\",\"response\":\"stdout wins\"}}'\necho \"noisy diagnostic\" >&2\nexit 0\n",
    );
    await chmod(path.join(bin, "agy"), 0o755);
    const { spawnAgy } = await import("../extensions/lib/cli.js");
    const originalPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
    try {
      const dir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-stdout-wins-"));
      const response = await spawnAgy(
        { prompt: "say something", dir, timeout_ms: 30_000 },
        new AbortController().signal,
      );
      assert.equal(response, "stdout wins");
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

  it("inherits the recorded custom agent for an explicit conversation resume", async () => {
    const raw =
      JSON.stringify({ event: "result", result: { response: "resumed", status: "SUCCESS" } }) +
      "\n";
    await withFakeAgy(raw, async (bin) => {
      resetPreflightCache();
      const workDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-agent-resume-work-"));
      const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-agent-resume-store-"));
      const previousDir = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      await writeFile(
        path.join(agentDir, "agy-sessions.json"),
        JSON.stringify({
          [path.resolve(workDir)]: {
            history: [{
              conversation_id: "conv-agent",
              model: "flash-medium",
              agent: "gsd-debugger",
              updated_at: new Date().toISOString(),
            }],
          },
        }),
      );
      try {
        const result = await executeAgyTask(
          {
            prompt: "continue debugging",
            model: "flash-medium",
            mode: "plan",
            dir: workDir,
            timeout_ms: 60_000,
            conversation_id: "conv-agent",
            stream: true,
          },
          undefined,
        );
        assert.equal(result.details.agent, "gsd-debugger");
        const args = await readFakeAgyArgs(bin);
        assert.ok(args.some((argv) => hasFlagPair(argv, "--agent", "gsd-debugger")));
      } finally {
        if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previousDir;
      }
    });
  });

  it("includes refreshed model quota in the result", async () => {
    const raw =
      JSON.stringify({ event: "result", result: { response: "quota-aware", status: "SUCCESS" } }) +
      "\n";
    const usage = JSON.stringify({
      quotas: [
        {
          model: "gemini-3.8-flash-medium",
          remainingFraction: 0.42,
          resetTime: "2030-01-02T03:04:05Z",
        },
      ],
    });
    await withFakeAgy(raw, async () => {
      resetPreflightCache();
      const result = await executeAgyTask(
        {
          prompt: "inspect quota before working",
          model: "flash-medium",
          mode: "plan",
          dir: process.cwd(),
          timeout_ms: 60_000,
          new_session: true,
          stream: true,
        },
        undefined,
      );

      assert.equal(result.details.quota?.models[0]?.remaining_fraction, 0.42);
      assert.equal(result.details.quota_status, "available");
      assert.match(result.text, /agy quota snapshot/);
      assert.match(result.text, /42% remaining/);
    }, 0, 0, "", "", usage);
  });

  it("fails clearly when the selected model quota is exhausted", async () => {
    const usage = JSON.stringify({
      quotas: [
        { model: "gemini-3.8-flash-medium", window: "five-hour", remainingFraction: 0.5 },
        { model: "gemini-3.8-flash-medium", window: "weekly", remainingFraction: 0, resetTime: 1_900_000_000 },
        { model: "claude-sonnet-4-6", window: "five-hour", remainingFraction: 0.8 },
      ],
    });
    await withFakeAgy("", async (bin) => {
      resetPreflightCache();
      await assert.rejects(
        executeAgyTask(
          {
            prompt: "do not spend quota",
            model: "flash-medium",
            mode: "plan",
            dir: process.cwd(),
            timeout_ms: 60_000,
            new_session: true,
            stream: true,
          },
          undefined,
        ),
        /quota exhausted.*gemini-3\.8-flash-medium.*alternatives: claude-sonnet-4-6/s,
      );
      const args = await readFakeAgyArgs(bin);
      assert.equal(args.filter((argv) => argv[0] === "-p").length, 0);
    }, 0, 0, "", "", usage);
  });

  it("falls back from an exhausted quota-balanced default", async () => {
    const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-agentdir-"));
    const workDir = path.resolve(process.cwd());
    const now = new Date().toISOString();
    await writeFile(path.join(agentDir, "agy-config.json"), JSON.stringify({ quotaBalancing: true }));
    await writeFile(
      path.join(agentDir, "agy-sessions.json"),
      JSON.stringify({
        [workDir]: {
          history: [
            { conversation_id: "g-1", model: "flash-medium", updated_at: now },
            { conversation_id: "g-2", model: "flash-medium", updated_at: now },
            { conversation_id: "g-3", model: "flash-medium", updated_at: now },
          ],
        },
      }),
    );
    const usage = JSON.stringify({
      command: {
        data: {
          groups: [
            {
              name: "Claude and GPT models",
              buckets: [{ window: "weekly", remaining_fraction: 0, reset_time: "later" }],
            },
            {
              name: "Gemini Models",
              buckets: [{ window: "weekly", remaining_fraction: 0.5, reset_time: "later" }],
            },
          ],
        },
      },
    });
    const previousDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      await withFakeAgy("{}", async (bin) => {
        resetPreflightCache();
        const progress: string[] = [];
        const result = await executeAgyTask(
          {
            prompt: "use the available model",
            mode: "plan",
            dir: workDir,
            timeout_ms: 60_000,
            new_session: true,
            stream: true,
          },
          undefined,
          (message) => progress.push(message),
        );
        assert.equal(result.details.model, "flash-medium");
        assert.ok(progress.some((message) => message.includes("falling back")));
        const args = await readFakeAgyArgs(bin);
        assert.ok(args.some((argv) => hasFlagPair(argv, "--model", "gemini-3.8-flash-medium")));
      }, 0, 0, "", "", usage);
    } finally {
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousDir;
    }
  });

  it("runs agy directly and returns progress plus structured details", async () => {
    const raw =
      JSON.stringify({ event: "result", result: { response: "plan complete", status: "SUCCESS" } }) +
      "\n";
    await withFakeAgy(raw, async () => {
      resetPreflightCache();
      const progress: string[] = [];
      const result = await executeAgyTask(
        {
          prompt: "inspect the project",
          model: "flash-low",
          mode: "plan",
          dir: process.cwd(),
          timeout_ms: 60_000,
          new_session: true,
          stream: true,
        },
        undefined,
        (message) => progress.push(message),
      );

      assert.equal(result.text, "plan complete");
      assert.equal(result.details.mode, "plan");
      assert.equal(result.details.model, "flash-low");
      assert.equal(result.details.verify_cmd, null);
      assert.ok(progress.some((message) => message.includes("SUCCESS")));
    });
  });

  it("returns bounded observed subagent diagnostics without live-state claims", async () => {
    const raw = [
      {
        event: "step_update",
        step_update: {
          step_index: 2,
          step_type: "subagent",
          state: "ACTIVE",
          tool_name: "invoke_subagent",
          subagent_info: {
            subagents: [{ role: "Reviewer", type_name: "code", initial_prompt: "Review auth" }],
          },
        },
      },
      {
        event: "step_update",
        step_update: {
          step_index: 2,
          step_type: "subagent",
          state: "DONE",
          tool_name: "invoke_subagent",
          duration_seconds: 2.5,
          subagent_info: { subagents: [] },
        },
      },
      { event: "result", result: { response: "review complete", status: "SUCCESS" } },
    ].map((value) => JSON.stringify(value)).join("\n") + "\n";

    await withFakeAgy(raw, async () => {
      resetPreflightCache();
      const progress: string[] = [];
      const result = await executeAgyTask(
        {
          prompt: "delegate review",
          model: "flash-medium",
          mode: "plan",
          dir: process.cwd(),
          timeout_ms: 60_000,
          new_session: true,
          stream: true,
        },
        undefined,
        (message) => progress.push(message),
      );
      assert.match(result.text, /## agy subagents observed: 1/);
      assert.match(result.text, /Reviewer · done · 2\.5s/);
      assert.equal(result.details.subagents?.[0]?.status, "done");
      assert.ok(progress.some((message) => message.includes("subagent Reviewer")));
      assert.ok(!result.text.includes("running"));
    });
  });

  it("persists the effective fallback model for resumed sessions", async () => {
    const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-agentdir-"));
    const previousDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const raw = JSON.stringify({
      event: "result",
      result: { conversation_id: "fallback-conv", response: "done", status: "SUCCESS" },
    });
    try {
      await withFakeAgy(raw, async () => {
        resetPreflightCache();
        const result = await executeAgyTask(
          {
            prompt: "inspect the project",
            mode: "plan",
            dir: process.cwd(),
            timeout_ms: 60_000,
            new_session: true,
            stream: true,
          },
          undefined,
        );
        assert.equal(result.details.model, "flash-medium");
        const store = JSON.parse(await readFile(path.join(agentDir, "agy-sessions.json"), "utf8"));
        assert.equal(store[path.resolve(process.cwd())].last_model, "flash-medium");
        assert.equal(
          store[path.resolve(process.cwd())].history[0].summary,
          "inspect the project",
        );
      });
    } finally {
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousDir;
    }
  });

  it("preserves JSON-shaped response text", async () => {
    const response = JSON.stringify({ response: "literal content", kind: "report" });
    const raw = JSON.stringify({
      event: "result",
      result: { response, status: "SUCCESS" },
    });
    await withFakeAgy(raw, async () => {
      resetPreflightCache();
      const result = await executeAgyTask(
        {
          prompt: "inspect the project",
          mode: "plan",
          dir: process.cwd(),
          timeout_ms: 60_000,
          new_session: true,
          stream: true,
        },
        undefined,
      );
      assert.equal(result.text, response);
    });
  });

  it("marks responses served from a truncated raw stdout capture", async () => {
    // No result record and more than the raw capture bound: the verbatim
    // fallback must disclose the truncation instead of serving silently
    // cut text.
    const raw = "x".repeat(1_100_000) + "\n";
    await withFakeAgy(raw, async () => {
      resetPreflightCache();
      const result = await executeAgyTask(
        {
          prompt: "emit plain text",
          mode: "plan",
          dir: process.cwd(),
          timeout_ms: 60_000,
          new_session: true,
          stream: true,
        },
        undefined,
      );
      assert.match(result.text, /\(raw stdout capture was truncated at the 1024 KB fallback bound\)$/);
    });
  });

  it("returns full json envelopes beyond the raw capture when stream is disabled", async () => {
    // --output-format json emits one top-level envelope record; it must
    // accumulate in-stream (uncapped by the raw fallback) no matter its size.
    const bigResponse = "y".repeat(100_000);
    const raw =
      JSON.stringify({
        response: bigResponse,
        conversation_id: "json-conv",
        duration_seconds: 3,
      }) + "\n";
    await withFakeAgy(raw, async () => {
      resetPreflightCache();
      const result = await executeAgyTask(
        {
          prompt: "emit one big json envelope",
          mode: "plan",
          dir: process.cwd(),
          timeout_ms: 60_000,
          new_session: true,
          stream: false,
        },
        undefined,
      );
      assert.equal(result.text, bigResponse);
      assert.equal(result.details.conversation_id, "json-conv");
      assert.equal(result.details.duration_seconds, 3);
    });
  });

  it("parses an unterminated final stream record", async () => {
    const raw = JSON.stringify({
      event: "result",
      result: { response: "complete", status: "SUCCESS" },
    });
    await withFakeAgy(raw, async () => {
      resetPreflightCache();
      const progress: string[] = [];
      const result = await executeAgyTask(
        {
          prompt: "inspect the project",
          model: "flash-low",
          mode: "plan",
          dir: process.cwd(),
          timeout_ms: 60_000,
          new_session: true,
          stream: true,
        },
        undefined,
        (message) => progress.push(message),
      );

      assert.equal(result.text, "complete");
      assert.ok(progress.some((message) => message.includes("SUCCESS")));
    });
  });

  it("accepts the alternate successful OK terminal status", async () => {
    const raw = JSON.stringify({
      event: "result",
      result: { response: "complete", status: "OK" },
    });
    await withFakeAgy(raw, async () => {
      resetPreflightCache();
      const result = await executeAgyTask(
        {
          prompt: "accept OK",
          mode: "plan",
          dir: process.cwd(),
          timeout_ms: 60_000,
          new_session: true,
          stream: true,
        },
        undefined,
      );
      assert.equal(result.text, "complete");
    });
  });

  it("rejects an empty successful response when tool actions were denied", async () => {
    const raw = JSON.stringify({
      event: "result",
      result: {
        conversation_id: "denied-empty",
        response: "",
        status: "SUCCESS",
        denied_actions: [{ action: "command", display_name: "Run Command" }],
      },
    });
    await withFakeAgy(raw, async () => {
      resetPreflightCache();
      await assert.rejects(
        executeAgyTask(
          {
            prompt: "run a command",
            mode: "plan",
            dir: process.cwd(),
            timeout_ms: 60_000,
            new_session: true,
            stream: true,
          },
          undefined,
        ),
        (error: unknown) => {
          assert.match(String(error), /denied tool actions: Run Command \(command\)/);
          assert.equal((error as { conversation_id?: string }).conversation_id, "denied-empty");
          return true;
        },
      );
    });
  });

  it("surfaces denied actions when agy also returns an explanatory response", async () => {
    const raw = JSON.stringify({
      status: "SUCCESS",
      response: "I could not run the requested command.",
      denied_actions: [{ action: "command", display_name: "Run Command" }],
    });
    await withFakeAgy(raw, async () => {
      resetPreflightCache();
      const result = await executeAgyTask(
        {
          prompt: "run a command",
          mode: "plan",
          dir: process.cwd(),
          timeout_ms: 60_000,
          new_session: true,
          stream: false,
        },
        undefined,
      );
      assert.match(result.text, /I could not run the requested command\./);
      assert.match(result.text, /## agy denied actions\nRun Command \(command\)/);
      assert.deepEqual(result.details.denied_actions, [
        { action: "command", display_name: "Run Command" },
      ]);
    });
  });

  it("surfaces a native tool that a deny rule refused", async () => {
    // The captured turn: agy refuses run_command under the deny document and
    // still ends as SUCCESS, so `denied_actions` stays empty.
    const raw = await readFile(
      path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "agy-corpus", "stream-denied-command.jsonl"),
      "utf8",
    );
    await withFakeAgy(raw, async () => {
      resetPreflightCache();
      const result = await executeAgyTask(
        {
          prompt: "run a command",
          mode: "plan",
          dir: process.cwd(),
          timeout_ms: 60_000,
          new_session: true,
          stream: true,
        },
        undefined,
      );
      assert.match(result.text, /Unable to run/);
      assert.match(result.text, /## agy refused native tools\nprintf CORPUS-DENIED-OK \(run_command\)/);
    });
  });

  it("fails closed on failed and unknown terminal statuses even with exit zero", async () => {
    for (const status of ["ERROR", "FAILURE", "CANCELLED", "TIMEOUT", "MYSTERY"]) {
      const raw = JSON.stringify({
        event: "result",
        result: { conversation_id: `id-${status}`, response: "", status },
      });
      await withFakeAgy(raw, async () => {
        resetPreflightCache();
        await assert.rejects(
          executeAgyTask(
            {
              prompt: `reject ${status}`,
              mode: "plan",
              dir: process.cwd(),
              timeout_ms: 60_000,
              new_session: true,
              stream: true,
            },
            undefined,
          ),
          (error: unknown) => {
            assert.match(String(error), new RegExp(`terminal status ${status}`));
            assert.equal((error as { conversation_id?: string }).conversation_id, `id-${status}`);
            return true;
          },
        );
      });
    }
  });

  it("fails closed on empty and malformed terminal statuses", async () => {
    for (const status of ["", 42]) {
      const raw = JSON.stringify({ event: "result", result: { response: "", status } });
      await withFakeAgy(raw, async () => {
        resetPreflightCache();
        await assert.rejects(
          executeAgyTask(
            {
              prompt: "reject invalid status",
              mode: "plan",
              dir: process.cwd(),
              timeout_ms: 60_000,
              new_session: true,
              stream: true,
            },
            undefined,
          ),
          /terminal status (?:\(empty\)|\(invalid\))/,
        );
      });
    }
  });

  it("fails closed on compact and multiline top-level JSON error envelopes", async () => {
    for (const spacing of [undefined, 2]) {
      const raw = JSON.stringify(
        {
          conversation_id: "top-level-error",
          status: "ERROR",
          response: "",
          error: "model failed",
        },
        null,
        spacing,
      );
      await withFakeAgy(raw, async () => {
        resetPreflightCache();
        await assert.rejects(
          executeAgyTask(
            {
              prompt: "reject top-level error",
              mode: "plan",
              dir: process.cwd(),
              timeout_ms: 60_000,
              new_session: true,
              stream: false,
            },
            undefined,
          ),
          /terminal status ERROR: model failed/,
        );
      });
    }
  });

  it("persists the conversation when a run times out, keeping it resumable", async () => {
    const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-agentdir-"));
    const previousDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const raw = JSON.stringify({
      event: "init",
      conversation_id: "timeout-conv",
      init: { model: "fake" },
    });
    mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
    let pending: Promise<unknown> | undefined;
    let taskChild: import("./timing-helpers.js").FakeChild | undefined;
    try {
      let outputReady!: () => void;
      const ready = new Promise<void>((resolve) => { outputReady = resolve; });
      await withTimingFakeAgy({ taskOutput: `${raw}\n`, onSpawn: (args, child) => { if (!args.includes("models") && args[0] !== "--version" && args[0] !== "--output-format") taskChild = child; }, onTaskOutput: outputReady }, async (_children, signal, track) => {
        resetPreflightCache();
        pending = track(executeAgyTask(
          {
            prompt: "hang after starting",
            mode: "plan",
            dir: process.cwd(),
            timeout_ms: 3_000,
            new_session: true,
            stream: true,
          },
          signal,
        ));
        const rejected = assert.rejects(
          pending,
          /timed out.*conversation "timeout-conv" was recorded.*resume with conversation_id.*\/agy continue.*\/agy sessions/s,
        );
        await awaitWithWatchdog(ready, "conversation init");
        let settled = false;
        pending.then(() => { settled = true; }, () => { settled = true; });
        mock.timers.tick(2_999);
        await awaitNativeTurn("post-init pending turn");
        assert.equal(settled, false, "post-init run must remain pending before its deadline");
        assert.equal(taskChild?.killRequested, false);
        mock.timers.tick(1);
        assert.equal(taskChild?.killRequested, true);
        await awaitWithWatchdog(rejected, "timeout persistence");
        const store = JSON.parse(await readFile(path.join(agentDir, "agy-sessions.json"), "utf8"));
        const record = store[path.resolve(process.cwd())];
        assert.ok(record, "session store has a record for the directory");
        assert.equal(record.last_conversation_id, "timeout-conv");
      });
    } catch (error) {
      if (pending) await pending.catch(() => undefined);
      throw error;
    } finally {
      mock.timers.reset();
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousDir;
    }
  });

  it("reports an observed id when timeout persistence fails", async () => {
    const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-agentdir-"));
    await writeFile(path.join(agentDir, "agy-sessions.json"), "{broken");
    const previousDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const raw = JSON.stringify({
      event: "init",
      conversation_id: "observed-conv",
      init: { model: "fake" },
    });
    mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
    let pending: Promise<unknown> | undefined;
    let taskChild: import("./timing-helpers.js").FakeChild | undefined;
    try {
      let outputReady!: () => void;
      const ready = new Promise<void>((resolve) => { outputReady = resolve; });
      await withTimingFakeAgy({ taskOutput: `${raw}\n`, onSpawn: (args, child) => { if (!args.includes("models") && args[0] !== "--version" && args[0] !== "--output-format") taskChild = child; }, onTaskOutput: outputReady }, async (_children, signal, track) => {
        resetPreflightCache();
        pending = track(executeAgyTask(
          {
            prompt: "hang with a corrupt store",
            mode: "plan",
            dir: process.cwd(),
            timeout_ms: 1_000,
            new_session: true,
            stream: true,
          },
          signal,
        ));
        const rejected = assert.rejects(
          pending,
          /conversation "observed-conv" was observed — resume with conversation_id/,
        );
        await awaitWithWatchdog(ready, "observed conversation init");
        let settled = false;
        pending.then(() => { settled = true; }, () => { settled = true; });
        mock.timers.tick(999);
        await awaitNativeTurn("corrupt-store pending turn");
        assert.equal(settled, false, "corrupt-store run must remain pending before its deadline");
        assert.equal(taskChild?.killRequested, false);
        mock.timers.tick(1);
        assert.equal(taskChild?.killRequested, true);
        await awaitWithWatchdog(rejected, "observed-id timeout");
      });
    } catch (error) {
      if (pending) await pending.catch(() => undefined);
      throw error;
    } finally {
      mock.timers.reset();
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousDir;
    }
  });

  it("does not claim a conversation when the deadline precedes initialization", async () => {
    const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-preinit-agent-"));
    const previousDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
    let pending: Promise<unknown> | undefined;
    try {
      let initReady!: () => void;
      const ready = new Promise<void>((resolve) => { initReady = resolve; });
      await withTimingFakeAgy({ onTaskOutput: initReady }, async (_children, signal, track) => {
        resetPreflightCache();
        pending = track(executeAgyTask(
          {
            prompt: "hang before starting",
            mode: "plan",
            dir: process.cwd(),
            timeout_ms: 1_000,
            new_session: true,
            stream: true,
          },
          signal,
        ));
        const outcome = pending.catch((error: unknown) => error);
        await awaitWithWatchdog(ready, "id-less initialization");
        mock.timers.tick(999);
        await awaitNativeTurn("pre-init pending turn");
        mock.timers.tick(1);
        const error = await awaitWithWatchdog(outcome, "pre-init timeout");
        assert.ok(error instanceof Error);
        assert.equal(error.message, "agy timed out after 1000ms");
      });
    } catch (error) {
      if (pending) await pending.catch(() => undefined);
      throw error;
    } finally {
      mock.timers.reset();
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousDir;
    }
  });

  it("cancels withheld readiness after the native watchdog and restores the spawn hook", async () => {
    const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-watchdog-agent-"));
    const previousDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
    const cp = createRequire(import.meta.url)("node:child_process") as {
      spawn: (...args: unknown[]) => unknown;
    };
    const originalSpawn = cp.spawn;
    let fallbackCalls = 0;
    const fence = (..._args: unknown[]): never => {
      fallbackCalls++;
      throw new Error("unexpected native agy fallback");
    };
    cp.spawn = fence;
    let fixtureSignal!: AbortSignal;
    let fixtureChildren!: Set<import("./timing-helpers.js").FakeChild>;
    let modelChild: import("./timing-helpers.js").FakeChild | undefined;
    let modelsClosed = 0;
    let modelsStarted!: () => void;
    const started = new Promise<void>((resolve) => { modelsStarted = resolve; });
    let settled = false;
    try {
      const failed = withTimingFakeAgy({
        hangModels: true,
        onSpawn: (args, child) => {
          if (args[0] === "models") {
            modelChild = child;
            modelsStarted();
          }
        },
        onClose: (args) => {
          if (args[0] === "models") modelsClosed++;
        },
      }, async (children, signal, track) => {
        fixtureSignal = signal;
        fixtureChildren = children;
        resetPreflightCache();
        const pending = track(executeAgyTask(
          {
            prompt: "wait for withheld initialization",
            mode: "plan",
            dir: process.cwd(),
            timeout_ms: 60_000,
            new_session: true,
            stream: true,
          },
          signal,
        ));
        pending.then(() => { settled = true; }, () => { settled = true; });
        await awaitWithWatchdog(started, "models readiness", 1_000);
        // The helper owns cancellation: the deliberate watchdog escapes this
        // callback without manually aborting the fixture signal.
        await awaitWithWatchdog(new Promise<void>(() => {}), "withheld readiness", 20);
      });
      await assert.rejects(failed, /withheld readiness watchdog expired/);
      assert.ok(modelChild, "hanging preflight must create a real models child");
      assert.equal(modelsClosed, 1, "fixture cleanup must close the models child");
      assert.equal(fixtureChildren.size, 0, "fixture cleanup must empty its owned children");
      assert.equal(settled, true, "tracked execute promise must settle during cleanup");
      assert.equal(fixtureSignal.aborted, true, "fixture cleanup must abort its owned signal");
      assert.equal(Date.now(), 1_000, "native watchdog cleanup must not advance virtual time");
      assert.equal(fallbackCalls, 0, "no late retry may reach the native spawn fence");
      assert.equal(cp.spawn, fence, "helper cleanup must restore the outer public fence");
    } finally {
      cp.spawn = originalSpawn;
      mock.timers.reset();
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousDir;
      resetPreflightCache();
    }
  });

  it("rejects cleanup when tracked work never settles", async () => {
    await assert.rejects(
      withTimingFakeAgy({ cleanupTimeoutMs: 20 }, async (_children, _signal, track) => {
        track(new Promise<void>(() => {}));
        return "callback success";
      }),
      /timing fixture cleanup watchdog expired/,
    );
  });

  it("returns a completed response even when the run is cancelled after delivery", async () => {
    const raw =
      JSON.stringify({
        event: "result",
        result: { conversation_id: "late-conv", response: "late but complete", status: "SUCCESS" },
      }) + "\n";
    const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-agentdir-"));
    const previousDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      await withFakeAgy(
        raw,
        async () => {
          resetPreflightCache();
          const controller = new AbortController();
          // Abort only once the result record has actually been delivered —
          // a fixed wall-clock delay races preflight on slow CI runners.
          const onProgress = (message: string) => {
            if (!controller.signal.aborted && message.includes("SUCCESS")) {
              controller.abort();
            }
          };
          const result = await executeAgyTask(
            {
              prompt: "finish then hang",
              mode: "plan",
              dir: process.cwd(),
              timeout_ms: 60_000,
              new_session: true,
              stream: true,
            },
            controller.signal,
            onProgress,
          );
          assert.match(result.text, /late but complete/);
          assert.match(result.text, /was cancelled; the completed result is preserved/);
          assert.equal(result.details.conversation_id, "late-conv");
          const store = JSON.parse(
            await readFile(path.join(agentDir, "agy-sessions.json"), "utf8"),
          );
          assert.equal(store[path.resolve(process.cwd())].last_conversation_id, "late-conv");
        },
        0, // failures
        0, // delayMs
        "", // failureOutput
        "", // failureConversationId
        "{}", // usageOutput
        60_000, // hangAfterOutputMs — the result arrives, then agy hangs
      );
    } finally {
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousDir;
    }
  });

  it("returns a completed response when the budget expires after delivery", async () => {
    const raw =
      JSON.stringify({
        event: "result",
        result: { conversation_id: "deadline-conv", response: "done at the wire", status: "SUCCESS" },
      }) + "\n";
    const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-agentdir-"));
    const previousDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      await withFakeAgy(
        raw,
        async () => {
          resetPreflightCache();
          const result = await executeAgyTask(
            {
              prompt: "finish then hang",
              mode: "plan",
              dir: process.cwd(),
              timeout_ms: 3_000,
              new_session: true,
              stream: true,
            },
            undefined,
          );
          assert.match(result.text, /done at the wire/);
          assert.match(result.text, /was timing out; the completed result is preserved/);
          assert.equal(result.details.conversation_id, "deadline-conv");
        },
        0, 0, "", "", "{}", 60_000,
      );
    } finally {
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousDir;
    }
  });

  it("reports user cancellation, not deadline expiry, when postflight is cut short", async () => {
    const raw =
      JSON.stringify({
        event: "result",
        result: { conversation_id: "postflight-conv", response: "edits complete", status: "SUCCESS" },
      }) + "\n";
    const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-agentdir-"));
    const previousDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      await withFakeAgy(
        raw,
        async () => {
          resetPreflightCache();
          const controller = new AbortController();
          // Event-driven abort (see the plan-mode variant above): the fixed
          // delay raced preflight on slow CI runners.
          const onProgress = (message: string) => {
            if (!controller.signal.aborted && message.includes("SUCCESS")) {
              controller.abort();
            }
          };
          const result = await executeAgyTask(
            {
              prompt: "finish then hang",
              mode: "accept-edits",
              dir: process.cwd(),
              timeout_ms: 60_000,
              new_session: true,
              stream: true,
            },
            controller.signal,
            onProgress,
          );
          assert.match(result.text, /edits complete/);
          assert.match(result.text, /diff summary skipped: the run was cancelled as agy finished/);
          assert.doesNotMatch(result.text, /reaching its deadline/);
          assert.match(result.text, /was cancelled; the completed result is preserved/);
          assert.equal(result.details.changed_files, undefined);
        },
        0, 0, "", "", "{}", 60_000,
      );
    } finally {
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousDir;
    }
  });

  it("reports the install hint when agy is missing from PATH", async () => {
    const emptyPath = await mkdtemp(path.join(os.tmpdir(), "pi-agy-nopath-"));
    const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-agentdir-"));
    const previousPath = process.env.PATH;
    const previousDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PATH = emptyPath;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      await assert.rejects(
        executeAgyTask(
          {
            prompt: "needs agy",
            mode: "plan",
            dir: process.cwd(),
            timeout_ms: 30_000,
            new_session: true,
          },
          undefined,
        ),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          return /not installed/.test(message) && /Install agy:/.test(message);
        },
      );
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousDir;
      resetPreflightCache();
    }
  });

  it("rejects invalid session and timeout inputs before spawning agy", async () => {
    await assert.rejects(
      executeAgyTask(
        {
          prompt: "   ",
          mode: "plan",
          dir: process.cwd(),
          timeout_ms: 60_000,
        },
        undefined,
      ),
      /prompt must not be empty/,
    );
    await assert.rejects(
      executeAgyTask(
        {
          prompt: "inspect",
          mode: "plan",
          dir: process.cwd(),
          timeout_ms: 0,
        },
        undefined,
      ),
      /timeout_ms must be a positive finite number/,
    );
    await assert.rejects(
      executeAgyTask(
        {
          prompt: "inspect",
          mode: "plan",
          dir: process.cwd(),
          timeout_ms: 60_000,
          conversation_id: "conv-1",
          new_session: true,
        },
        undefined,
      ),
      /new_session cannot be combined/,
    );
    await assert.rejects(
      executeAgyTask(
        {
          prompt: "inspect",
          mode: "plan",
          dir: process.cwd(),
          timeout_ms: 60_000,
          conversation_id: "conv-1",
          continue: true,
        },
        undefined,
      ),
      /--continue and --conversation together/,
    );
  });

  it("persists a conversation discovered before process failure", async () => {
    const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-agentdir-"));
    const previousDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      await withFakeAgy(
        "",
        async () => {
          resetPreflightCache();
          await assert.rejects(
            executeAgyTask(
              {
                prompt: "edit the file",
                mode: "plan",
                dir: process.cwd(),
                timeout_ms: 60_000,
                new_session: true,
                stream: true,
              },
              undefined,
            ),
            /rate limit exceeded/,
          );
          const store = JSON.parse(await readFile(path.join(agentDir, "agy-sessions.json"), "utf8"));
          assert.equal(store[path.resolve(process.cwd())].last_conversation_id, "failed-conv");
        },
        2,
        0,
        "",
        "failed-conv",
      );
    } finally {
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousDir;
    }
  });

  it("does not retry after an unterminated tool activity record", async () => {
    const failureOutput = JSON.stringify({
      event: "step_update",
      step_update: { step_type: "tool", state: "COMPLETED", tool_name: "edit_file" }
    });
    await withFakeAgy("", async () => {
      resetPreflightCache();
      const progress: string[] = [];
      await assert.rejects(
        executeAgyTask(
          {
            prompt: "edit the file",
            mode: "plan",
            dir: process.cwd(),
            timeout_ms: 60_000,
            new_session: true,
            stream: true,
          },
          undefined,
          (message) => progress.push(message),
        ),
        /rate limit exceeded/,
      );
      assert.ok(progress.some((message) => message.includes("working")));
      assert.ok(!progress.some((message) => message.includes("retrying")));
    }, 1, 0, failureOutput);
  });

  it("retries once after a transient failure before any work", async () => {
    const raw =
      JSON.stringify({ event: "result", result: { response: "recovered", status: "SUCCESS" } }) +
      "\n";
    await withFakeAgy(
      raw,
      async () => {
        resetPreflightCache();
        const progress: string[] = [];
        const result = await executeAgyTask(
          {
            prompt: "inspect the project",
            mode: "plan",
            dir: process.cwd(),
            timeout_ms: 60_000,
            new_session: true,
            stream: true,
          },
          undefined,
          (message) => progress.push(message),
        );

        assert.equal(result.text, "recovered");
        assert.ok(progress.some((message) => message.includes("retrying")));
      },
      1,
    );
  });

  it("does not retry a non-streaming run, which cannot prove no work happened", async () => {
    const raw =
      JSON.stringify({ event: "result", result: { response: "recovered", status: "SUCCESS" } }) +
      "\n";
    await withFakeAgy(
      raw,
      async (bin) => {
        resetPreflightCache();
        const progress: string[] = [];
        // Plain-text output has no tool-step events, so "no activity seen" says
        // nothing about whether agy already edited files. Replaying such a run
        // can repeat a non-idempotent edit, so it must surface the failure.
        await assert.rejects(
          executeAgyTask(
            {
              prompt: "edit the file",
              mode: "accept-edits",
              dir: process.cwd(),
              timeout_ms: 60_000,
              new_session: true,
              stream: false,
            },
            undefined,
            (message) => progress.push(message),
          ),
          /rate limit exceeded/,
        );
        assert.ok(!progress.some((message) => message.includes("retrying")));
        const attempts = (await readFile(path.join(bin, "print-invocations"), "utf8")).trim();
        assert.equal(attempts, "1");
      },
      1,
    );
  });

  it("honors the legacy tier over a configured default", async () => {
    const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-agentdir-"));
    await writeFile(
      path.join(agentDir, "agy-config.json"),
      JSON.stringify({ defaultModel: "sonnet" }),
    );
    const previousDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const raw =
        JSON.stringify({ event: "result", result: { response: "ok", status: "SUCCESS" } }) +
        "\n";
      await withFakeAgy(raw, async (bin) => {
        resetPreflightCache();
        const result = await executeAgyTask(
          {
            prompt: "inspect the project",
            tier: "pro",
            mode: "plan",
            dir: process.cwd(),
            timeout_ms: 60_000,
            new_session: true,
            stream: true,
          },
          undefined,
        );

        assert.equal(result.details.model, "pro-high");
        const args = await readFakeAgyArgs(bin);
        assert.ok(args.some((argv) => hasFlagPair(argv, "--model", "gemini-3.1-pro-high")));
      });
    } finally {
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousDir;
    }
  });

  it("resolves the default model from the configured command", async () => {
    const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-agentdir-"));
    await writeFile(
      path.join(agentDir, "agy-config.json"),
      JSON.stringify({ defaultModelCommand: "echo sonnet" }),
    );

    const raw =
      JSON.stringify({ event: "result", result: { response: "ok", status: "SUCCESS" } }) + "\n";
    await withFakeAgy(raw, async (bin) => {
      resetPreflightCache();
      resetDefaultModelCache();
      const previousDir = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      try {
        const result = await executeAgyTask(
          {
            prompt: "inspect the project",
            mode: "plan",
            dir: process.cwd(),
            timeout_ms: 60_000,
            new_session: true,
            stream: true,
          },
          undefined,
        );

        assert.equal(result.details.model, "sonnet");
        const args = await readFakeAgyArgs(bin);
        assert.ok(args.some((argv) => hasFlagPair(argv, "--model", "claude-sonnet-4-6")));
      } finally {
        if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previousDir;
        resetDefaultModelCache();
      }
    });
  });

  it("enforces the timeout on the agy process", async () => {
    const raw =
      JSON.stringify({ event: "result", result: { response: "too late", status: "SUCCESS" } }) +
      "\n";
    await withFakeAgy(
      raw,
      async () => {
        resetPreflightCache();
        await assert.rejects(
          executeAgyTask(
            {
              prompt: "inspect the project",
              mode: "plan",
              dir: process.cwd(),
              timeout_ms: 100,
              new_session: true,
              stream: true,
            },
            undefined,
          ),
          /timed out after 100ms/,
        );
      },
      0,
      500,
    );
  });

  it("passes effort and disables slash expansion end to end", async () => {
    const raw =
      JSON.stringify({ event: "result", result: { response: "done", status: "SUCCESS" } }) + "\n";
    await withFakeAgy(raw, async (bin) => {
      resetPreflightCache();
      await executeAgyTask(
        {
          prompt: "/review then implement",
          // A base slug whose catalog lists `high`. A tier-qualified id such as
          // `gpt-oss-120b-medium` would make agy reject the flag as a conflict.
          model_id: validateAgyModelId("gemini-3.8-flash"),
          effort: "high",
          // Not plan: agy ignores --mode plan while slash expansion is disabled,
          // and this test pins the flag that keeps task text literal.
          mode: "accept-edits",
          dir: process.cwd(),
          timeout_ms: 60_000,
          new_session: true,
          stream: true,
        },
        undefined,
      );

      const args = await readFakeAgyArgs(bin);
      assert.ok(args.some((argv) => hasFlagPair(argv, "--effort", "high")));
      assert.ok(args.some((argv) => hasFlagPair(argv, "--model", "gemini-3.8-flash")));
      assert.ok(args.some((argv) => argv.includes("--disable-slash-commands")));
    });
  });

  it("never attaches --effort to a tier-qualified id", async () => {
    const raw =
      JSON.stringify({ event: "result", result: { response: "done", status: "SUCCESS" } }) + "\n";
    await withFakeAgy(raw, async (bin) => {
      resetPreflightCache();
      await executeAgyTask(
        {
          prompt: "t",
          model_id: validateAgyModelId("gpt-oss-120b-medium"),
          effort: "high",
          mode: "plan",
          dir: process.cwd(),
          timeout_ms: 60_000,
          new_session: true,
          stream: true,
        },
        undefined,
      );

      const args = await readFakeAgyArgs(bin);
      assert.equal(
        args.some((argv) => argv.includes("--effort")),
        false,
        "agy rejects --effort alongside a tier-qualified --model",
      );
    });
  });

  it("omits effort for Claude thinking models", async () => {
    const raw =
      JSON.stringify({ event: "result", result: { response: "done", status: "SUCCESS" } }) + "\n";
    await withFakeAgy(raw, async (bin) => {
      resetPreflightCache();
      await executeAgyTask(
        {
          prompt: "review the diff",
          model: "sonnet",
          effort: "high",
          mode: "plan",
          dir: process.cwd(),
          timeout_ms: 60_000,
          new_session: true,
          stream: true,
        },
        undefined,
      );

      const args = await readFakeAgyArgs(bin);
      assert.ok(args.some((argv) => hasFlagPair(argv, "--model", "claude-sonnet-4-6")));
      assert.ok(!args.some((argv) => hasFlagPair(argv, "--effort", "high")));
    });
  });
});

describe("conversation flag characterization", () => {
  const cases: Array<{
    name: string;
    flags: { conversation_id?: string; continue?: boolean; new_session?: boolean };
    stored?: boolean;
    id?: string;
    cli?: boolean;
    agent?: string;
    error?: string;
  }> = [
    { name: "absent", flags: {} },
    { name: "new true", flags: { new_session: true } },
    { name: "false continue", flags: { continue: false } },
    { name: "empty id", flags: { conversation_id: "" } },
    { name: "empty id is compatible with new", flags: { conversation_id: "", new_session: true } },
    { name: "recorded without history", flags: { new_session: false } },
    { name: "recorded with history", flags: { new_session: false }, stored: true, id: "stored-id", agent: "stored-agent" },
    { name: "empty id selects recorded", flags: { conversation_id: "", continue: false, new_session: false }, stored: true, id: "stored-id", agent: "stored-agent" },
    { name: "CLI latest keeps CLI continue", flags: { continue: true }, stored: true, cli: true, agent: "stored-agent" },
    { name: "CLI latest without history", flags: { continue: true }, cli: true },
    { name: "CLI latest wins over recorded", flags: { continue: true, new_session: false, conversation_id: "" }, stored: true, cli: true, agent: "stored-agent" },
    { name: "explicit id", flags: { conversation_id: "explicit-id", continue: false }, stored: true, id: "explicit-id", agent: "history-agent" },
    { name: "explicit id with false new retains latest agent policy", flags: { conversation_id: "explicit-id", new_session: false }, stored: true, id: "explicit-id", agent: "stored-agent" },
    { name: "id and continue conflict", flags: { conversation_id: "explicit-id", continue: true }, error: "agy cannot use --continue and --conversation together" },
    { name: "new and id conflict", flags: { conversation_id: "explicit-id", new_session: true }, error: "agy new_session cannot be combined with a conversation to resume" },
    { name: "new and continue conflict", flags: { conversation_id: "", continue: true, new_session: true }, error: "agy new_session cannot be combined with a conversation to resume" },
    { name: "all conflicting flags retain error precedence", flags: { conversation_id: "explicit-id", continue: true, new_session: true }, error: "agy cannot use --continue and --conversation together" },
  ];
  for (const testCase of cases) {
    it(testCase.name, async () => {
      const raw = JSON.stringify({ event: "result", result: { response: "done", status: "SUCCESS" } }) + "\n";
      await withFakeAgy(raw, async (bin) => {
        const dir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-selection-"));
        if (testCase.stored) {
          await mkdir(process.env.PI_CODING_AGENT_DIR!, { recursive: true });
          await writeFile(path.join(process.env.PI_CODING_AGENT_DIR!, "agy-sessions.json"), JSON.stringify({
            [dir]: {
              last_conversation_id: "stored-id", last_agent: "stored-agent",
              history: [{ conversation_id: "explicit-id", agent: "history-agent", updated_at: new Date().toISOString() }],
            },
          }));
        }
        const run = () => executeAgyTask({ prompt: "selection", mode: "plan", model: "flash-medium", dir, timeout_ms: 60_000, ...testCase.flags }, undefined);
        if (testCase.error) {
          await assert.rejects(run(), { message: testCase.error });
          assert.deepEqual(await readFakeAgyArgs(bin), []);
          return;
        }
        const result = await run();
        const args = (await readFakeAgyArgs(bin)).find((argv) => argv.includes("-p") && !argv.includes("/usage"));
        assert.ok(args);
        assert.equal(args.includes("--continue"), testCase.cli ?? false);
        assert.equal(args.includes("--conversation"), Boolean(testCase.id));
        if (testCase.id) assert.ok(hasFlagPair(args, "--conversation", testCase.id));
        assert.equal(result.details.agent, testCase.agent);
        assert.equal(args.includes("--agent"), Boolean(testCase.agent));
        if (testCase.agent) assert.ok(hasFlagPair(args, "--agent", testCase.agent));
      });
    });
  }
});

describe("conversation selection entrypoint parity", () => {
  for (const flags of [{}, { conversation_id: "" }, { conversation_id: "saved-id" }, { continue: true }]) {
    for (const context of ["none", "recent"] as const) {
      it(`${JSON.stringify(flags)} context=${context}`, async () => {
        const raw = JSON.stringify({ event: "result", result: { response: "done", status: "SUCCESS" } }) + "\n";
        await withFakeAgy(raw, async (bin) => {
          const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-agy-parity-"));
          await mkdir(process.env.PI_CODING_AGENT_DIR!, { recursive: true });
          await writeFile(path.join(process.env.PI_CODING_AGENT_DIR!, "agy-sessions.json"), JSON.stringify({
            [cwd]: {
              last_conversation_id: "saved-id", last_agent: "saved-agent",
              history: [{ conversation_id: "saved-id", agent: "saved-agent", updated_at: new Date().toISOString() }],
            },
          }));
          const asks: string[] = [];
          const ctx = {
            cwd, hasUI: true, waitForIdle: async () => {},
            ui: {
              setStatus: () => {},
              notify: (message: string) => assert.fail(message),
              // Only the tool asks: `/agy` was typed by the user, so consent
              // for forwarding context is already explicit there. Counting the
              // asks pins that difference between the two entrypoints.
              confirm: async (title: string) => {
                asks.push(title);
                return true;
              },
            },
            sessionManager: { buildContextEntries: () => [{ type: "message", message: { role: "user", content: "parity context" } }] },
          };
          const receipts: any[] = [];
          await executeConfirmedRun({ appendEntry: (_type: string, data: unknown) => receipts.push(data) } as unknown as ExtensionAPI,
            ctx as unknown as ExtensionCommandContext,
            { prompt: "parity task", mode: "plan", model: "flash-medium", context, ...flags });
          let tool: { execute: (...args: any[]) => Promise<any> } | undefined;
          piAgyExtension({ registerCommand: () => {}, registerTool: (candidate: { name: string; execute: (...args: any[]) => Promise<any> }) => {
            if (candidate.name === "agy_execute") tool = candidate;
          } } as unknown as ExtensionAPI);
          const result = await tool!.execute("parity", { prompt: "parity task", mode: "plan", model: "flash-medium", context, ...flags }, undefined, undefined, ctx);
          const prints = (await readFakeAgyArgs(bin)).filter((argv) => argv.includes("-p") && !argv.includes("/usage"));
          assert.equal(prints.length, 2);
          assert.equal(receipts.length, 1);
          const resume = Boolean(flags.conversation_id || flags.continue);
          const expectedContext = context === "recent" && resume ? "summary" : context;
          assert.equal(result.details.context_mode, expectedContext);
          assert.equal(receipts[0].details.context_mode, expectedContext);
          assert.equal(result.details.agent, resume ? "saved-agent" : undefined);
          assert.equal(receipts[0].details.agent, result.details.agent);
          for (const flag of ["--continue", "--conversation", "--agent"]) {
            assert.equal(prints[0].includes(flag), prints[1].includes(flag));
            if (prints[0].includes(flag)) assert.equal(prints[0][prints[0].indexOf(flag) + 1], prints[1][prints[1].indexOf(flag) + 1]);
          }
          assert.equal(prints[0][prints[0].indexOf("-p") + 1], prints[1][prints[1].indexOf("-p") + 1]);
          assert.equal(result.details.context_chars, receipts[0].details.context_chars);
          // The command forwards context silently; the tool shows what leaves.
          assert.deepEqual(
            asks,
            context === "recent" ? ["Forward Pi transcript to agy (plan)?"] : [],
          );
        });
      });
    }
  }

  it("rejects tool conflicts before context, approval, or spawning", async () => {
    await withFakeAgy("", async (bin) => {
      let tool: { execute: (...args: any[]) => Promise<any> } | undefined;
      piAgyExtension({ registerCommand: () => {}, registerTool: (candidate: { name: string; execute: (...args: any[]) => Promise<any> }) => {
        if (candidate.name === "agy_execute") tool = candidate;
      } } as unknown as ExtensionAPI);
      for (const flags of [
        { conversation_id: "id", continue: true },
        { conversation_id: "id", new_session: true },
        { conversation_id: "", continue: true, new_session: true },
      ]) {
        await assert.rejects(tool!.execute("conflict", { prompt: "task", mode: "accept-edits", context: "recent", ...flags }, undefined, undefined, {
          cwd: "/nonexistent-014", hasUI: true,
          ui: { confirm: () => assert.fail("must not confirm conflicting flags") },
          sessionManager: { buildContextEntries: () => assert.fail("must not build context for conflicting flags") },
        }), /agy (cannot use --continue and --conversation together|new_session cannot be combined with a conversation to resume)/);
      }
      assert.deepEqual(await readFakeAgyArgs(bin), []);
    });
  });

  it("resolves recorded latest again after approval instead of caching the preview", async () => {
    const raw = JSON.stringify({ event: "result", result: { response: "done", status: "SUCCESS" } }) + "\n";
    await withFakeAgy(raw, async (bin) => {
      const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-agy-approval-history-"));
      await mkdir(process.env.PI_CODING_AGENT_DIR!, { recursive: true });
      const storePath = path.join(process.env.PI_CODING_AGENT_DIR!, "agy-sessions.json");
      await writeFile(storePath, JSON.stringify({ [cwd]: { last_conversation_id: "preview-id" } }));
      let tool: { execute: (...args: any[]) => Promise<any> } | undefined;
      piAgyExtension({ registerCommand: () => {}, registerTool: (candidate: { name: string; execute: (...args: any[]) => Promise<any> }) => {
        if (candidate.name === "agy_execute") tool = candidate;
      } } as unknown as ExtensionAPI);
      let confirmations = 0;
      const result = await tool!.execute("temporal", { prompt: "task", mode: "accept-edits", model: "flash-medium", new_session: false }, undefined, undefined, {
        cwd, hasUI: true,
        ui: { confirm: async () => {
          confirmations++;
          await writeFile(storePath, JSON.stringify({ [cwd]: { last_conversation_id: "execution-id", last_agent: "execution-agent" } }));
          return true;
        } },
      });
      assert.equal(confirmations, 1);
      const print = (await readFakeAgyArgs(bin)).find((argv) => argv.includes("-p") && !argv.includes("/usage"));
      assert.ok(print);
      assert.ok(hasFlagPair(print, "--conversation", "execution-id"));
      assert.ok(hasFlagPair(print, "--agent", "execution-agent"));
      assert.equal(result.details.agent, "execution-agent");
    });
  });
});
