import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { it } from "node:test";

import {
  AGY_NATIVE_DENY_RULES,
  agySettingsPath,
  buildAgyDenySettings,
  readAgyUserPermissions,
} from "../extensions/lib/permissions.js";

it("locates the settings file below the home agy runs with", () => {
  assert.equal(agySettingsPath("/tmp/gemini"), path.join("/tmp/gemini", "antigravity-cli", "settings.json"));
});

it("sends the deny rules alone when there is no user block", () => {
  const expected = { permissions: { deny: [...AGY_NATIVE_DENY_RULES] } };
  for (const input of [undefined, null, "not an object", [], 42]) {
    assert.deepEqual(JSON.parse(buildAgyDenySettings(input)), expected);
  }
});

it("keeps the user's rules instead of replacing the permissions block", () => {
  // agy 1.5.25 replaces the whole block with the session document: sending
  // only the deny rules made `/permissions` list only them, so a user's own
  // deny vanished from a run that asked for *more* restriction, not less.
  const user = { allow: ["command(git status)"], deny: ["command(rm *)"] };
  assert.deepEqual(JSON.parse(buildAgyDenySettings(user)), {
    permissions: {
      allow: ["command(git status)"],
      deny: ["command(rm *)", ...AGY_NATIVE_DENY_RULES],
    },
  });
});

it("does not duplicate a rule the user already denies", () => {
  const merged = JSON.parse(buildAgyDenySettings({ deny: ["command(*)", "read_file(*)"], ask: ["write_file(x)"] }));
  assert.deepEqual(merged.permissions.deny, ["command(*)", "read_file(*)", "write_file(*)"]);
  assert.deepEqual(merged.permissions.ask, ["write_file(x)"]);
});

it("reads the user's block from disk and treats a bad file as absent", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-permissions-"));
  const file = path.join(dir, "settings.json");
  await writeFile(file, JSON.stringify({ model: "x", permissions: { allow: ["command(npm test)"] } }));
  assert.deepEqual(readAgyUserPermissions(file), { allow: ["command(npm test)"] });

  await writeFile(file, "{ not json");
  assert.equal(readAgyUserPermissions(file), undefined);
  await writeFile(file, "[]");
  assert.equal(readAgyUserPermissions(file), undefined);
  await writeFile(file, JSON.stringify({ permissions: null }));
  assert.equal(readAgyUserPermissions(file), undefined);
  assert.equal(readAgyUserPermissions(path.join(dir, "missing.json")), undefined);
});
