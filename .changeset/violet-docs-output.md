---
"@lushly-dev/violet-cli": patch
---

`violet docs --output` now writes the file with `--json` and `--agent` and reports its path in `data.outputPath`. It creates missing parent directories and exits with an error if the write fails.
