import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { it, type TestContext } from "node:test";
import { stageLeanHome, writeBridgeConfig } from "../extensions/lib/provider-mcp-config.js";

async function makeFixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-agy-mcp-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configDir = path.join(root, "bridge");
  const userHome = path.join(root, "user");
  const cliState = path.join(userHome, ".gemini", "antigravity-cli");
  const signInFile = path.join(cliState, "antigravity-oauth-token");
  await mkdir(configDir);
  await mkdir(cliState, { recursive: true });
  return { configDir, userHome, cliState, signInFile };
}

it("stages the same private MCP endpoint as stock without copying CLI state", async (t) => {
  const { configDir, userHome, cliState, signInFile } = await makeFixture(t);
  await writeFile(signInFile, "fixture only");
  await writeBridgeConfig(configDir, 51234, "fixture-token");
  const { home, agent } = await stageLeanHome(configDir, 51234, "fixture-token", userHome);
  assert.equal(path.dirname(home), configDir);
  assert.deepEqual((await readdir(home)).sort(), ["antigravity-cli", "config"]);
  const stateLink = path.join(home, "antigravity-cli");
  assert.ok((await lstat(stateLink)).isSymbolicLink());
  assert.equal(await realpath(stateLink), await realpath(cliState));

  const stockPath = path.join(configDir, ".agents", "mcp_config.json");
  const leanPath = path.join(home, "config", "mcp_config.json");
  const agentPath = path.join(home, "config", "agents", agent, "agent.md");
  const stock = JSON.parse(await readFile(stockPath, "utf8"));
  assert.deepEqual(JSON.parse(await readFile(leanPath, "utf8")), stock);
  assert.deepEqual(stock, {
    mcpServers: {
      "pi-agy-tools": {
        serverUrl: "http://127.0.0.1:51234/mcp",
        headers: { "x-pi-agy-token": "fixture-token" },
      },
    },
  });
  const agentConfig = await readFile(agentPath, "utf8");
  assert.match(agentConfig, /excludeDefaultComponents: true\ninheritCustomizations: false\nmcpServers:\n  - name: pi-agy-tools/);
  assert.doesNotMatch(agentConfig, /fixture-token/);
  if (process.platform !== "win32") {
    for (const file of [stockPath, leanPath, agentPath]) assert.equal((await stat(file)).mode & 0o777, 0o600);
  }
  await rm(home, { recursive: true });
  assert.equal(await readFile(signInFile, "utf8"), "fixture only");
});

it("refuses to stage lean without a regular sign-in file and leaves no home behind", async (t) => {
  const { configDir, userHome, signInFile } = await makeFixture(t);
  const stage = () => stageLeanHome(configDir, 51234, "fixture-token", userHome);
  await assert.rejects(stage, /Lean mode requires an existing agy sign-in/);
  await mkdir(signInFile);
  await assert.rejects(stage, /Lean mode requires an existing agy sign-in/);
  assert.deepEqual(await readdir(configDir), []);
});
