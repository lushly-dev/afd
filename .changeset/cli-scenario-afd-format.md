---
"@lushly-dev/afd-cli": patch
---

The `afd scenario` commands follow `AFD_FORMAT=json`, as the README says every command does (#5905). `run`, `validate`, `coverage` and `init` each print one `CommandResult`, with the report in `data`, or in `error.details` when the command does not pass, and use the shared exit codes. `--json` still prints the bare report and wins when both are set. With `AFD_FORMAT` set, a failed `scenario init` also carries a suggestion, including when a parent of the path is a file. `AFD_FORMAT=text` turns on the shared exit codes here too: a `--commands` list that cannot be read exits 2, and a server that `scenario coverage` cannot reach exits 3. Without `AFD_FORMAT`, output and exit codes are unchanged.
