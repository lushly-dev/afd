---
"@lushly-dev/afd-testing": patch
---

Escape DEL (`0x7f`) and C1 (`0x80`–`0x9f`) control characters as `\u00xx` in `TerminalReporter` JSON output (`reportScenario`, `reportAll`, `reportTestReport`), preventing raw 8-bit terminal escape sequences while preserving exact values for `JSON.parse` ([#5125](https://github.com/lushly-dev/afd/issues/5125)).
