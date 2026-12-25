---
"@lushly-dev/afd-cli": patch
---

`afd scenario init` no longer writes its sample over a file already at the output path. It leaves the file as it is, says that it exists, suggests another `--output` and exits with code 1 (#5719).
