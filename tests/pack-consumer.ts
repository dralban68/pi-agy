import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// Run through npm so we use the same CLI for packing and the consumer install.
const npmCli = process.env.npm_execpath;
assert.ok(npmCli, "run npm run test:pack-consumer to select the npm CLI");
const exec = promisify(execFile);
// Exercise paths containing spaces as found in some home and temp directories.
const root = await mkdtemp(path.join(os.tmpdir(), "pi-agy pack consumer "));
const repo = fileURLToPath(new URL("../", import.meta.url));
const consumer = path.join(root, "consumer");
const agentDir = path.join(root, "agent");
const npmConfig = path.join(root, "npmrc");
const environment = { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", HOME: root, USERPROFILE: root };
const previous = Object.entries(environment).map(([key]) => [key, process.env[key]] as const);

async function npm(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec(process.execPath, [npmCli!, ...args, "--offline", "--ignore-scripts",
    "--userconfig", npmConfig, "--cache", path.join(root, "npm-cache"),
  ], { cwd, timeout: 60_000 });
  return stdout;
}

try {
  await mkdir(consumer);
  await mkdir(agentDir);
  await writeFile(npmConfig, "");
  await writeFile(path.join(consumer, "package.json"), '{"private":true}\n');
  Object.assign(process.env, environment);

  const [artifact] = JSON.parse(await npm(repo, ["pack", "--json", "--pack-destination", root])) as Array<{
    name: string; filename: string; files: Array<{ path: string }>;
  }>;
  assert.ok(artifact?.filename);
  const topLevelFiles = new Set(["package.json", "README.md", "CHANGELOG.md", "LICENSE"]);
  for (const { path: file } of artifact.files) {
    assert.ok(topLevelFiles.has(file) || /^(?:extensions|skills)\//.test(file), `unexpected file in npm tarball: ${file}`);
  }
  // Pi supplies the peers. Repack the runtime installed by npm ci, then
  // install the two artifacts offline with an otherwise empty cache.
  const runtimePackage = "@juanbenjumea/pi-agent-runtime";
  const manifest = JSON.parse(await readFile(path.join(repo, "package.json"), "utf8"));
  const pin = manifest.dependencies[runtimePackage];
  assert.match(pin, /^\d+\.\d+\.\d+$/u);
  const runtimeDir = path.join(repo, "node_modules", runtimePackage);
  const installed = JSON.parse(await readFile(path.join(runtimeDir, "package.json"), "utf8"));
  assert.equal(installed.version, pin);
  const [runtimeArtifact] = JSON.parse(await npm(runtimeDir, ["pack", "--json", "--pack-destination", root])) as Array<{ filename: string }>;
  assert.ok(runtimeArtifact?.filename);
  await npm(consumer, ["install", "--no-audit", "--no-fund", "--legacy-peer-deps", "--package-lock",
    path.join(root, artifact.filename), path.join(root, runtimeArtifact.filename)]);
  const lock = JSON.parse(await readFile(path.join(consumer, "package-lock.json"), "utf8"));
  assert.deepEqual(Object.keys(lock.packages).sort(), ["", `node_modules/${artifact.name}`, `node_modules/${runtimePackage}`].sort());
  assert.equal(lock.packages[`node_modules/${runtimePackage}`].version, pin);
  const packageDir = await realpath(path.join(consumer, "node_modules", artifact.name));

  // Let Pi resolve both resources from the installed manifest, not from this
  // checkout's source tree. No agent session or inference turn is started.
  const { DefaultResourceLoader, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const settingsManager = SettingsManager.inMemory({ packages: [packageDir] });
  // The host's TMPDIR may be below a checkout or home with ancestor skills.
  settingsManager.setProjectTrusted(false);
  const loader = new DefaultResourceLoader({
    cwd: consumer, agentDir, settingsManager,
    noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  const { extensions, errors, runtime } = loader.getExtensions();
  assert.deepEqual(errors, [], "Pi could not load the packaged extension");
  assert.equal(extensions.length, 1);
  const [extension] = extensions;
  assert.equal(await realpath(extension.resolvedPath), path.join(packageDir, "extensions", "index.ts"));
  assert.ok(extension.commands.has("agy"));
  assert.ok(extension.tools.has("agy_execute"));
  assert.deepEqual(runtime.pendingNativeProviderRegistrations.map(({ provider }) => provider.id), ["antigravity"]);
  const { skills, diagnostics } = loader.getSkills();
  assert.deepEqual(diagnostics, [], "Pi found invalid packaged skill metadata");
  assert.equal(skills.length, 1);
  assert.equal(skills[0].name, "agy-delegate");
  assert.equal(await realpath(skills[0].filePath), path.join(packageDir, "skills", "agy", "SKILL.md"));
  console.log("packaged Pi extension, provider, commands, and skill verified (offline)");
} finally {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
}
