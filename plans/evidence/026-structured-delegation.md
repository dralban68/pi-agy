# Structured delegation (agy 1.5.25)

Four short probes used a disposable working directory, a low-effort Gemini model from the live roster, harmless prompts, and native shell/write deny rules. No provider or live Pi configuration changed.

- A simple required-string object schema in plan mode produced a `structured_output` JSON object and echoed `json_schema` in both `stream-json`'s terminal `result` and the non-streaming JSON envelope. `response` was prose plus JSON, not a pure JSON payload. The non-streaming value matched the shape but the model filled the string with the plan rather than the requested marker: a schema does not enforce the task's semantics.
- An unsatisfiable object schema (`{"type":"object","not":{}}`) produced `SUCCESS` and prose but **omitted** `structured_output`. A successful CLI exit is not proof that the structured request succeeded.
- For a valid inline schema that was also the name of a different schema file in the working directory, agy selected the inline schema and returned the expected field. The wrapper rejects user-supplied paths and external schema references rather than depending on that behavior for non-JSON input.

The delegation result uses agy's own validated field; pi-agy does not implement a second schema evaluator or infer success from JSON-looking prose. This was not a dialect/keyword conformance audit. Automated tests replay synthetic envelopes, including missing structured output, without agy or inference.
