import assert from "node:assert/strict";
import { test } from "node:test";
import { selectLiveModel } from "./live-model.js";

test("live smoke selection uses the discovered roster without a flash alias", () => {
  const ids = ["claude-sonnet-5-5-low", "gemini-4-neon-high", "gemini-4-neon-low"];
  assert.equal(selectLiveModel(ids), "gemini-4-neon-low");
  assert.equal(selectLiveModel(ids, "gemini-4-neon-high"), "gemini-4-neon-high");
  assert.throws(() => selectLiveModel(ids, "retired"), /Unknown model retired.*gemini-4-neon-low/);
  assert.throws(() => selectLiveModel(["gemini-4-neon-high"]), /No stable low-effort model.*gemini-4-neon-high/);
});
