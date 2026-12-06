export const MAX_AGY_SCHEMA_BYTES = 8 * 1024;
const MAX_STRUCTURED_OUTPUT_BYTES = 256 * 1024;
const MAX_SCHEMA_DEPTH = 32;
const SCHEMA_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"]);
const LITERAL_KEYWORDS = new Set(["const", "enum", "default", "examples", "dependentRequired"]);
const NON_INLINE_KEYWORDS = new Set(["$ref", "$dynamicRef", "$recursiveRef", "$id", "$schema"]);

/** Never let the tool's input select a schema file or reference an external document. */
export function normalizeAgyOutputSchema(input: unknown): string {
  if (typeof input !== "string" || Buffer.byteLength(input, "utf8") > MAX_AGY_SCHEMA_BYTES) {
    throw new Error("agy json_schema must be an inline JSON object of at most 8 KiB");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    throw new Error("agy json_schema must be an inline JSON object, not a path");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("agy json_schema must be an inline JSON object");
  }
  assertInlineSchema(parsed, 0);
  // `JSON.parse` cannot produce a non-finite number, so re-encoding is only a
  // size check on the canonical form.
  const normalized = JSON.stringify(parsed);
  if (Buffer.byteLength(normalized, "utf8") > MAX_AGY_SCHEMA_BYTES) {
    throw new Error("agy json_schema must fit within 8 KiB after encoding");
  }
  return normalized;
}

function assertInlineSchema(node: unknown, depth: number, position: "schema" | "map" | "literal" = "schema"): void {
  if (node === null || typeof node !== "object") return;
  if (depth >= MAX_SCHEMA_DEPTH) throw new Error("agy json_schema is nested too deeply");
  for (const [key, value] of Object.entries(node)) {
    if (position === "schema" && NON_INLINE_KEYWORDS.has(key)) {
      throw new Error("agy json_schema cannot contain references, $id or $schema");
    }
    const childPosition = position === "literal" || (position === "schema" && LITERAL_KEYWORDS.has(key))
      ? "literal"
      : position === "schema" && SCHEMA_MAPS.has(key) ? "map" : "schema";
    assertInlineSchema(value, depth + 1, childPosition);
  }
}

export type AgyStructuredOutputDetails =
  | { structured_output: unknown; structured_output_error?: never }
  | { structured_output?: never; structured_output_error: string };

/** agy emits this terminal field only when it has validated a result against the schema. */
export function readAgyStructuredOutput(value: unknown): AgyStructuredOutputDetails {
  if (value === undefined) {
    return { structured_output_error: "agy did not return a schema-validated result" };
  }
  try {
    const encoded = JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === "number" && !Number.isFinite(item)) throw new Error("Non-finite number");
      return item;
    });
    if (Buffer.byteLength(encoded, "utf8") > MAX_STRUCTURED_OUTPUT_BYTES) {
      return { structured_output_error: "agy structured output exceeded 256 KiB" };
    }
    return { structured_output: value };
  } catch {
    return { structured_output_error: "agy structured output could not be represented as JSON" };
  }
}
