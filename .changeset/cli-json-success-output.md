---
"@lushly-dev/afd-cli": minor
---

Add `-f, --format <format>` (`json` or `text`, defaulting to `text` or `AFD_FORMAT`) and JSON `CommandResult` output to `afd connect`, `afd disconnect`, `afd status` and `afd validate` ([#4204](https://github.com/lushly-dev/afd/issues/4204)):

- `afd connect` and `afd status` return a `CommandResult` on stdout with the redacted URL, transport and server info (and any credential/header warnings in `warnings` for `connect`, or disconnected status/error for `status`).
- `afd disconnect` returns a `CommandResult` with `{ disconnected, url? }`.
- `afd validate` (both per-command and `--surface`) returns its validation report in `CommandResult.data` on success, or in `CommandResult.error.details` with code `VALIDATION_FAILED` and exit code 1 when validation fails; usage, connection and unexpected errors keep the `#1751` JSON shape and exit codes, with spinners silent in JSON mode.

**Coming in 4.0** — Piped CLI output will default to JSON and exit codes will change. For all planned changes, see the [afd-npm 4.0 migration guide](https://github.com/lushly-dev/afd/blob/main/docs/migration/afd-npm-4.md).
