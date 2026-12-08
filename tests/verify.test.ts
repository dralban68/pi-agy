import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  stat as statFile,
  symlink,
  writeFile,
} from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { describe, it } from "node:test";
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
import { resolveAgyMode, truncate } from "../extensions/index.js";
import piAgyExtension from "../extensions/index.js";
import { registerAgyCommand } from "../extensions/commands.js";
import { executeAgyTask } from "../extensions/lib/execute.js";
import { resetPreflightCache } from "../extensions/lib/preflight.js";
import { withDirLock } from "../extensions/lib/lock.js";
import {
  detectVerifyCommand,
  detectVerifyCommandSource,
  formatVerifyCommand,
  resetVerifyDetectionCache,
} from "../extensions/lib/verify.js";
import { summarizeGitDiff } from "../extensions/lib/postflight.js";
import { loadAgyConfig, resetDefaultModelCache, resolveDefaultModel } from "../extensions/lib/config.js";
import {
  accumulateRunResult,
  finalizeRunResult,
  formatStepProgress,
  parseStreamLine,
} from "../extensions/lib/stream.js";
import { parseJsonResponse } from "../extensions/lib/parse.js";
import { parseAgyCommandArgs } from "../extensions/commands.js";
import { createSessionStore, getDefaultStorePath } from "../extensions/lib/sessions.js";
describe("verify discovery across symlinks and ancestors", () => {
  it("inspects the physical checkout when the workspace is a symlink", async () => {
    const repo = await mkdtemp(path.join(os.tmpdir(), "pi-agy-verify-repo-"));
    await mkdir(path.join(repo, "deep", "sub"), { recursive: true });
    await writeFile(path.join(repo, "justfile"), "ci:\n\techo ok\n");
    await mkdir(path.join(repo, ".git"));
    const outside = await mkdtemp(path.join(os.tmpdir(), "pi-agy-verify-link-"));
    const link = path.join(outside, "workspace");
    await symlink(path.join(repo, "deep", "sub"), link);

    // Lexical parents of the symlink lead nowhere near the checkout; only the
    // physical path reaches the justfile and the .git boundary.
    assert.equal(
      await detectVerifyCommand(link, { justAvailable: async () => true }),
      "just ci",
    );
  });

  it("names the directory that defines a gate found above the workspace", () => {
    assert.equal(formatVerifyCommand({ command: "pnpm run ci", definedIn: "package.json" }), "pnpm run ci");
    assert.match(
      formatVerifyCommand({ command: "pnpm run ci", definedIn: "../../package.json" }),
      /defined in \.\.\/\.\.\/package\.json; run it from that directory/,
    );
  });
});

describe("detectVerifyCommand", () => {
  it("prefers just ci when justfile has ci recipe", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-verify-"));
    await writeFile(path.join(tmp, "justfile"), "ci:\n  echo ok\n");
    assert.equal(await detectVerifyCommand(tmp, { justAvailable: async () => true }), "just ci");
  });

  it("falls back to npm test", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-verify-"));
    await writeFile(
      path.join(tmp, "package.json"),
      JSON.stringify({ scripts: { test: "node --test" } }),
    );
    assert.equal(await detectVerifyCommand(tmp), "npm test");
  });

  it("prefers a package ci script and package manager", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-verify-"));
    await writeFile(
      path.join(tmp, "package.json"),
      JSON.stringify({ packageManager: "pnpm@9", scripts: { ci: "pnpm lint && pnpm test" } }),
    );
    assert.equal(await detectVerifyCommand(tmp), "pnpm run ci");
  });

  it("recognizes uppercase Justfile aliases", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-verify-"));
    await writeFile(path.join(tmp, "Justfile"), "alias ci := check\n");
    assert.equal(await detectVerifyCommand(tmp, { justAvailable: async () => true }), "just ci");
  });

  it("finds verification commands in a repository ancestor", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-agy-verify-"));
    const nested = path.join(root, "packages", "app");
    await mkdir(nested, { recursive: true });
    await writeFile(path.join(root, "justfile"), "ci:\n  echo ok\n");
    assert.equal(await detectVerifyCommand(nested, { justAvailable: async () => true }), "just ci");
  });

  it("recognizes hidden .justfile", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-verify-"));
    await writeFile(path.join(tmp, ".justfile"), "ci:\n  echo ok\n");
    assert.equal(await detectVerifyCommand(tmp, { justAvailable: async () => true }), "just ci");
  });

  it("stops at the repository boundary", async () => {
    const outer = await mkdtemp(path.join(os.tmpdir(), "pi-agy-verify-"));
    await writeFile(path.join(outer, "justfile"), "ci:\n  echo ok\n");
    const repo = path.join(outer, "repo");
    await mkdir(repo, { recursive: true });
    await execAsync("git", ["init", "-q"], { cwd: repo });
    const nested = path.join(repo, "packages", "app");
    await mkdir(nested, { recursive: true });
    assert.equal(await detectVerifyCommand(nested), null);
  });

  it("falls back to npm test when just is not installed", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-verify-"));
    await writeFile(path.join(tmp, "justfile"), "ci:\n  echo ok\n");
    await writeFile(
      path.join(tmp, "package.json"),
      JSON.stringify({ scripts: { test: "node --test" } }),
    );
    assert.equal(
      await detectVerifyCommand(tmp, { justAvailable: async () => false }),
      "npm test",
    );
  });

  it("caches detections per directory until reset", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-verify-"));
    resetVerifyDetectionCache();
    await writeFile(
      path.join(tmp, "package.json"),
      JSON.stringify({ scripts: { test: "node --test" } }),
    );
    assert.equal(await detectVerifyCommand(tmp), "npm test");
    // Changed on disk but served stale from the cache.
    await writeFile(
      path.join(tmp, "package.json"),
      JSON.stringify({ scripts: { ci: "node --test" } }),
    );
    assert.equal(await detectVerifyCommand(tmp), "npm test");
    resetVerifyDetectionCache();
    assert.equal(await detectVerifyCommand(tmp), "npm run ci");
  });

  it("detects uv run pytest for Python projects", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-verify-"));
    await writeFile(
      path.join(tmp, "pyproject.toml"),
      "[project]\nname = 'x'\n[dependency-groups]\ndev = ['pytest']\n",
    );
    await writeFile(path.join(tmp, "uv.lock"), "");
    assert.equal(await detectVerifyCommand(tmp), "uv run pytest");
  });
});

describe("detectVerifyCommandSource", () => {
  // The approval dialog has to name the file that defines the command: the
  // command string is allowlisted, the code it runs is whatever the checkout
  // says. These assertions are what the dialog renders.
  it("names the justfile that defines just ci", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-verify-"));
    await writeFile(path.join(tmp, "Justfile"), "alias ci := check\n");
    assert.deepEqual(await detectVerifyCommandSource(tmp, { justAvailable: async () => true }), {
      command: "just ci",
      definedIn: "Justfile",
    });
  });

  it("names the Justfile symlink rather than its differently named target", { skip: process.platform === "win32" }, async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-verify-"));
    await writeFile(path.join(tmp, "recipes.just"), "ci:\n");
    await symlink("recipes.just", path.join(tmp, "Justfile"));
    assert.deepEqual(await detectVerifyCommandSource(tmp, { justAvailable: async () => true }), {
      command: "just ci",
      definedIn: "Justfile",
    });
  });

  it("names package.json for a package script", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-verify-"));
    await writeFile(
      path.join(tmp, "package.json"),
      JSON.stringify({ scripts: { ci: "npm run lint && npm test" } }),
    );
    assert.deepEqual(await detectVerifyCommandSource(tmp), {
      command: "npm run ci",
      definedIn: "package.json",
    });
  });

  it("names pyproject.toml for uv pytest", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-verify-"));
    await writeFile(
      path.join(tmp, "pyproject.toml"),
      "[tool.uv]\n[dependency-groups]\ndev = ['pytest']\n",
    );
    await writeFile(path.join(tmp, "uv.lock"), "");
    assert.deepEqual(await detectVerifyCommandSource(tmp), {
      command: "uv run pytest",
      definedIn: "pyproject.toml",
    });
  });

  it("expresses a defining file above the workspace relative to it", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-verify-"));
    await execAsync("git", ["init", "-q"], { cwd: tmp });
    await writeFile(path.join(tmp, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
    const nested = path.join(tmp, "packages", "inner");
    await mkdir(nested, { recursive: true });
    assert.deepEqual(await detectVerifyCommandSource(nested), {
      command: "npm test",
      definedIn: path.join("..", "..", "package.json"),
    });
  });

  it("returns null when the workspace defines no verify loop", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-verify-"));
    assert.equal(await detectVerifyCommandSource(tmp), null);
  });
});


