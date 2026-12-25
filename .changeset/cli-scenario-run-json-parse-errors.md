---
"@lushly-dev/afd-cli": patch
---

`afd scenario run --json` prints only JSON when a scenario file does not parse. The report lists such files in `parseErrors`, each with its `path` and `error`, instead of a warning line ahead of the JSON. When no file parses, the output is a `PARSE_ERROR` failure with the same list in `error.details` (#5720).
