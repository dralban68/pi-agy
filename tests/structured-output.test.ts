import assert from "node:assert/strict";
import { it } from "node:test";

import { buildAgyArgs } from "../extensions/lib/args.js";
import { validateAgyModelId } from "../extensions/lib/provider-models.js";
import { accumulateRunResult, finalizeRunResult, parseStreamLine } from "../extensions/lib/stream.js";
import { normalizeAgyOutputSchema, readAgyStructuredOutput } from "../extensions/lib/structured-output.js";

it("normalizes a bounded inline schema and rejects paths, references, and oversized input", () => {
  assert.equal(normalizeAgyOutputSchema(' { "type": "object" } '), '{"type":"object"}');
  for (const input of ["/workspace/schema.json", '"schema.json"', "true", "[]", "null", "{", {}]) {
    assert.throws(() => normalizeAgyOutputSchema(input), /inline JSON object/);
  }
  for (const keyword of ["$ref", "$dynamicRef", "$recursiveRef", "$schema", "$id"]) {
    const input = JSON.stringify({ properties: { value: { [keyword]: "https://example.invalid/schema" } } });
    assert.throws(() => normalizeAgyOutputSchema(input), /cannot contain references/);
  }
  const literalNames = { properties: { $id: { const: { $ref: "a literal" } } } };
  assert.deepEqual(JSON.parse(normalizeAgyOutputSchema(JSON.stringify(literalNames))), literalNames);
  assert.throws(() => normalizeAgyOutputSchema('{"properties":{"$id":{"$ref":"external"}}}'), /cannot contain references/);
  assert.throws(() => normalizeAgyOutputSchema(JSON.stringify({ description: "é".repeat(4096) })), /8 KiB/);
  assert.throws(() => normalizeAgyOutputSchema('{"items":'.repeat(40) + '{}' + '}'.repeat(40)), /deeply/);
});

it("selects a machine-readable envelope even for non-streamed accept-edits", () => {
  const options = {
    model_id: validateAgyModelId("gemini-4-neon-low"), prompt: "Return data", dir: ".",
    timeout_ms: 60_000, json_schema: '{"type":"object"}', stream: false,
  };
  const args = buildAgyArgs(options);
  assert.deepEqual(args.slice(-6), ["--output-format", "json", "--json-schema", options.json_schema, "-p", options.prompt]);
  assert.throws(() => buildAgyArgs({ ...options, prompt: "/usage" }), /not agy slash commands/);
});

it("reads structured data only from the successful terminal envelope", () => {
  const result = { status: "SUCCESS", response: "Prose", structured_output: null };
  const current = accumulateRunResult({ event: "result", result }, { response: "" });
  assert.equal(current.structured_output, null);
  assert.equal(finalizeRunResult(JSON.stringify(result, null, 2), { response: "" }).structured_output, null);
  assert.equal(accumulateRunResult({ event: "step_update", ...result }, { response: "" }).structured_output, undefined);
  assert.equal(accumulateRunResult({ event: "result", result: { status: "SUCCESS", response: "No data" } }, current).structured_output, undefined);
  assert.equal(accumulateRunResult({ event: "result", result: { ...result, status: "ERROR" } }, current).structured_output, undefined);
  const parsed = parseStreamLine('{"status":"SUCCESS","response":"answer", "structured_output":false}');
  assert.ok(parsed);
  assert.equal(accumulateRunResult(parsed, { response: "" }).structured_output, false);
});

it("reports missing or oversized results without truncating them into valid data", () => {
  assert.deepEqual(readAgyStructuredOutput(false), { structured_output: false });
  assert.match(readAgyStructuredOutput(undefined).structured_output_error ?? "", /did not return/);
  assert.match(readAgyStructuredOutput("x".repeat(256 * 1024)).structured_output_error ?? "", /256 KiB/);
  assert.match(readAgyStructuredOutput([Infinity]).structured_output_error ?? "", /represented as JSON/);
});
