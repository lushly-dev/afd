---
"afd-python": patch
---

### Security

- **`afd` CLI JSON output** now escapes DEL (`0x7f`) and C1 control characters (`0x80`–`0x9f`) as `\u00xx` on every JSON stdout path, including `afd batch`, `afd stream` and failure results, through the shared `afd.cli.terminal.safe_json`. A server can no longer get raw 8-bit CSI or OSC sequences to a terminal, and `json.loads` still restores the exact strings, as the TypeScript CLI's `safeJson` does (#5124).
