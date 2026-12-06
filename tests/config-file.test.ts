import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { describe, it } from "node:test";
import { loadAgyConfig, loadAgyConfigState, saveAgyConfig } from "../extensions/lib/config.js";

const execAsync = promisify(execFile);

function saveConfigInChild(file: string, patch: Record<string, unknown>) {
  const hook = new URL("./resolve-hook.mjs", import.meta.url).href;
  const configModule = new URL("../extensions/lib/config.ts", import.meta.url).href;
  return execAsync(process.execPath, [
    "--import", hook, "--input-type=module", "--eval",
    `import { saveAgyConfig } from ${JSON.stringify(configModule)};
     const [file, patch] = process.argv.slice(1);
     await saveAgyConfig(JSON.parse(patch), file);`,
    file, JSON.stringify(patch),
  ], { timeout: 30_000 });
}

describe("agy config", () => {
  it("fails closed when the config cannot be read at all", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-config-"));
    const file = path.join(tmp, "agy-config.json");
    // A truncated write is the reachable case: saveAgyConfig used to write in
    // place, so an interrupted save produced exactly this file.
    await writeFile(file, '{"skipPermissions": false, "defaultMo');
    assert.deepEqual(await loadAgyConfig(file), {
      skipPermissions: false,
      providerBridge: false,
    });
    // chmod does not revoke read access on Windows, and root can read mode 000.
    if (process.getuid && process.getuid() !== 0) {
      await chmod(file, 0o000);
      assert.deepEqual(await loadAgyConfig(file), {
        skipPermissions: false,
        providerBridge: false,
      });
      await chmod(file, 0o600);
    }
  });

  it("keeps the documented defaults when the config is absent", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-config-"));
    assert.deepEqual(await loadAgyConfig(path.join(tmp, "agy-config.json")), {});
  });

  it("refuses to overwrite a config it cannot parse", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-config-"));
    const file = path.join(tmp, "agy-config.json");
    // Overwriting would drop skipPermissions: false, so a harmless bridge
    // toggle would silently re-enable the approval bypass.
    await writeFile(file, '{"skipPermissions": false, "providerBrid');
    await assert.rejects(
      saveAgyConfig({ providerBridge: true }, file),
      /is not valid JSON.*discard its other settings/s,
    );
    assert.equal(await readFile(file, "utf8"), '{"skipPermissions": false, "providerBrid');
    assert.deepEqual(await readdir(tmp), ["agy-config.json"]);
  });

  it("refuses oversized config files without parsing or overwriting them", async (t) => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-config-large-"));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const file = path.join(tmp, "agy-config.json");
    const contents = JSON.stringify({ providerBridge: true, extra: "x".repeat(1024 * 1024) });
    await writeFile(file, contents);
    assert.equal((await loadAgyConfigState(file)).bridgePolicy, "invalid");
    await assert.rejects(saveAgyConfig({ providerLean: false }, file), /exceeds .*byte limit/);
    assert.ok((await readFile(file, "utf8")) === contents, "oversized config must be unchanged");
    assert.deepEqual(await readdir(tmp), ["agy-config.json"]);
  });

  it("refuses to rewrite a config as a file too large to read back", async (t) => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-config-large-write-"));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const file = path.join(tmp, "agy-config.json");
    const contents = '{"providerBridge":true}';
    await writeFile(file, contents);
    await assert.rejects(saveAgyConfig({ defaultModelCommand: "x".repeat(1024 * 1024) }, file), /exceeds .*byte limit/);
    assert.equal(await readFile(file, "utf8"), contents);
    assert.deepEqual(await readdir(tmp), ["agy-config.json"]);
  });

  it("rejects FIFO configs promptly without replacing the pipe", { skip: process.platform === "win32" }, async (t) => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-config-pipe-"));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const file = path.join(tmp, "agy-config.json");
    await execAsync("mkfifo", [file], { timeout: 5_000 });
    const hook = new URL("./resolve-hook.mjs", import.meta.url).href;
    const configModule = new URL("../extensions/lib/config.ts", import.meta.url).href;
    await execAsync(process.execPath, ["--import", hook, "--input-type=module", "--eval", `
      import assert from "node:assert/strict";
      import { loadAgyConfigState, saveAgyConfig } from ${JSON.stringify(configModule)};
      const file = process.argv[1];
      assert.equal((await loadAgyConfigState(file)).bridgePolicy, "invalid");
      await assert.rejects(saveAgyConfig({ providerLean: false }, file), /not a regular file/);
    `, file], { timeout: 5_000 });
    assert.equal((await fs.stat(file)).isFIFO(), true);
    assert.deepEqual(await readdir(tmp), ["agy-config.json"]);
  });

  it("still creates the config when none exists", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-config-"));
    const file = path.join(tmp, "agy-config.json");
    await saveAgyConfig({ providerBridge: false }, file);
    assert.deepEqual(await loadAgyConfig(file), { providerBridge: false });
  });

  it("creates a private config and preserves existing POSIX permission bits", { skip: process.platform === "win32" }, async (t) => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-config-mode-"));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const fresh = path.join(tmp, "new.json");
    const existing = path.join(tmp, "existing.json");
    await writeFile(existing, '{"providerBridge":true}');
    await chmod(existing, 0o640);
    // Force a permissive umask so the regression cannot pass by environment alone.
    const mask = process.umask(0o022);
    try {
      await saveAgyConfig({ providerLean: false }, fresh);
      await saveAgyConfig({ providerLean: true }, existing);
    } finally {
      process.umask(mask);
    }
    assert.equal((await fs.stat(fresh)).mode & 0o777, 0o600);
    assert.equal((await fs.stat(existing)).mode & 0o777, 0o640);
    assert.deepEqual(await loadAgyConfig(existing), { providerBridge: true, providerLean: true });
  });

  it("saves by rename so a reader never sees a partial file", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-config-"));
    const file = path.join(tmp, "agy-config.json");
    await saveAgyConfig({ skipPermissions: false }, file);
    await saveAgyConfig({ defaultModel: "sonnet" }, file);
    assert.deepEqual(await loadAgyConfig(file), {
      skipPermissions: false,
      defaultModel: "sonnet",
    });
    assert.deepEqual(await readdir(tmp), ["agy-config.json"]);
  });

  it("retries a transient rename denial without dropping the write lock", async (t) => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-config-rename-"));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const file = path.join(tmp, "agy-config.json");
    await writeFile(file, '{"providerBridge":true}');
    const rename = fs.rename;
    const canonicalFile = await fs.realpath(file);
    let attempts = 0;
    const stub = t.mock.method(fs, "rename", async (source: string, dest: string) => {
      assert.equal(dest, canonicalFile);
      assert.ok((await fs.stat(`${file}.lock`)).isDirectory());
      assert.deepEqual(await loadAgyConfig(file), { providerBridge: true });
      if (++attempts === 1) throw Object.assign(new Error("fixture sharing violation"), { code: "EPERM" });
      await rename(source, dest);
    });
    syncBuiltinESMExports();
    try {
      await saveAgyConfig({ providerLean: true }, file);
    } finally {
      stub.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(attempts, 2);
    assert.deepEqual(await loadAgyConfig(file), { providerBridge: true, providerLean: true });
    assert.deepEqual(await readdir(tmp), ["agy-config.json"]);
  });

  it("merges disjoint patches from simultaneous writers without dropping existing settings", async (t) => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-config-concurrent-"));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const file = path.join(tmp, "agy-config.json");
    await writeFile(file, '{"skipPermissions":false,"unrecognized":"keep"}');
    const writes = await Promise.allSettled([
      saveAgyConfig({ defaultModel: "sonnet" }, file),
      saveAgyConfig({ quotaBalancing: true }, file),
      saveConfigInChild(file, { providerBridge: false }),
      saveConfigInChild(file, { providerLean: false }),
    ]);
    for (const write of writes) if (write.status === "rejected") throw write.reason;
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {
      skipPermissions: false,
      unrecognized: "keep",
      defaultModel: "sonnet",
      quotaBalancing: true,
      providerBridge: false,
      providerLean: false,
    });
    assert.deepEqual(await readdir(tmp), ["agy-config.json"]);
  });

  it("updates a linked config in place and shares its target's lock", { skip: process.platform === "win32" }, async (t) => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-config-link-"));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const target = path.join(tmp, "shared.json");
    const link = path.join(tmp, "agy-config.json");
    await writeFile(target, '{"skipPermissions":false}');
    await symlink("shared.json", link);

    const rename = fs.rename;
    const canonicalTarget = await fs.realpath(target);
    const stub = t.mock.method(fs, "rename", async (source: string, dest: string) => {
      assert.equal(dest, canonicalTarget);
      assert.ok((await fs.stat(`${target}.lock`)).isDirectory());
      await rename(source, dest);
    });
    syncBuiltinESMExports();
    try {
      await saveAgyConfig({ providerLean: true }, link);
    } finally {
      stub.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(await fs.readlink(link), "shared.json");
    assert.deepEqual(await loadAgyConfig(target), { skipPermissions: false, providerLean: true });
    assert.deepEqual((await readdir(tmp)).sort(), ["agy-config.json", "shared.json"]);
  });

  it("leaves a dangling config symlink untouched", { skip: process.platform === "win32" }, async (t) => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-config-dangling-"));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const link = path.join(tmp, "agy-config.json");
    await symlink("missing.json", link);
    assert.deepEqual(await loadAgyConfigState(link), {
      config: { skipPermissions: false, providerBridge: false }, status: "unreadable", bridgePolicy: "invalid",
    });
    await assert.rejects(saveAgyConfig({ providerLean: true }, link), /symlink target.*missing/);
    assert.equal(await fs.readlink(link), "missing.json");
    assert.deepEqual(await readdir(tmp), ["agy-config.json"]);
  });

  it("leaves a held lock and existing config intact when a child writer times out", async (t) => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-config-busy-"));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const physical = path.join(tmp, "physical");
    const alias = path.join(tmp, "alias");
    await mkdir(physical);
    await symlink(physical, alias, "junction");
    const file = path.join(physical, "agy-config.json");
    const lock = `${file}.lock`;
    await writeFile(file, '{"skipPermissions":false}');
    await mkdir(lock);
    const aliasedFile = path.join(alias, "agy-config.json");
    await assert.rejects(saveConfigInChild(aliasedFile, { providerLean: true }), (error: unknown) => {
      assert.match((error as { stderr: string }).stderr, /Timed out waiting for the agy config write lock/);
      return true;
    });
    assert.deepEqual((await readdir(physical)).sort(), ["agy-config.json", "agy-config.json.lock"]);
    assert.deepEqual(await loadAgyConfig(file), { skipPermissions: false });
    await rmdir(lock);
    await saveConfigInChild(aliasedFile, { providerLean: true });
    assert.deepEqual(await loadAgyConfig(file), { skipPermissions: false, providerLean: true });
  });

  it("reads optional overrides from the agent config", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-config-"));
    const file = path.join(tmp, "agy-config.json");
    await writeFile(
      file,
      JSON.stringify({ skipPermissions: false, defaultModel: "sonnet", quotaBalancing: true }),
    );
    const config = await loadAgyConfig(file);
    assert.equal(config.skipPermissions, false);
    assert.equal(config.defaultModel, "sonnet");
    assert.equal(config.quotaBalancing, true);
  });

  it("distinguishes a missing config from an unreadable one", async () => {
    assert.deepEqual(await loadAgyConfig(path.join(os.tmpdir(), "missing-agy-config.json")), {});
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-config-"));
    const file = path.join(tmp, "agy-config.json");
    // Present but unparseable is not the same as absent: absent means "use the
    // documented defaults", which are permissive.
    await writeFile(file, "not json");
    assert.deepEqual(await loadAgyConfig(file), { skipPermissions: false, providerBridge: false });
  });

  it("fails closed on malformed permission settings", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-config-"));
    const file = path.join(tmp, "agy-config.json");
    await writeFile(
      file,
      JSON.stringify({ skipPermissions: "false", defaultModel: 42, defaultModelCommand: 7 }),
    );
    assert.deepEqual(await loadAgyConfig(file), { skipPermissions: false });
  });

  it("persists overrides while preserving unknown keys", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agy-config-"));
    const file = path.join(tmp, "agy-config.json");
    await saveAgyConfig({ providerBridge: false }, file);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { providerBridge: false });
    await saveAgyConfig({ skipPermissions: false }, file);
    const raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    assert.equal(raw.providerBridge, false);
    assert.equal(raw.skipPermissions, false);
    assert.deepEqual(await loadAgyConfig(file), { providerBridge: false, skipPermissions: false });
  });

});
