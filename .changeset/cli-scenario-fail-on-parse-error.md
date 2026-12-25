---
"@lushly-dev/afd-cli": minor
---

`afd scenario run` adds `--fail-on-parse-error` to exit non-zero when any scenario file fails to parse while still running and reporting the scenarios that do parse (#5925). The default is unchanged. With `--json`, an empty or unmatched scenario path now prints a `NOT_FOUND` JSON failure with a suggestion and exits 1 instead of printing text to stderr.
