---
"@lushly-dev/afd-cli": patch
"@lushly-dev/afd-testing": minor
---

Surface validation can recognize a declared output schema even when a server omits its contents. The CLI now asks for compact `afd-detail` replies and reports `missing-output-schema` only for commands without a declaration (#6447).
