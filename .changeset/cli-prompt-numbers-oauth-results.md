---
"@lushly-dev/afd-cli": patch
---

Cancel terminal confirmation prompts immediately when input ends or is destroyed instead of hanging, validate numeric CLI options (`--timeout`, `--parallel`, `--redirect-port`, `--similarity-threshold`, and `afd replay`'s `--from`, `--to`, `--max-entries`, and `--max-line-bytes`) with one shared strict decimal parser that rejects trailing text, negatives, values above Node's 32-bit timer limit on `--timeout` (keeping `afd stream --timeout 0` for no deadline), and fractions where whole numbers are required, and read OAuth-backed tool-call replies through `@lushly-dev/afd-client`'s `callResult` so `structuredContent` is preserved (#6072).
