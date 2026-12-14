---
"@lushly-dev/afd-cli": patch
---

Escape DEL (`0x7f`) and C1 (`0x80`–`0x9f`) control characters as `\u00xx` in `afd batch`, `afd stream`, `afd scenario`, `afd replay` and `afd auth` JSON output via shared `safeJson`, preventing raw 8-bit terminal escape sequences while preserving exact values for `JSON.parse` ([#5110](https://github.com/lushly-dev/afd/issues/5110)).
