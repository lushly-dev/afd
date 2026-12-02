---
"@lushly-dev/violet-cli": minor
"@lushly-dev/violet-afd": patch
"@lushly-dev/violet-core": patch
---

`violet --service <url>` sends a command to a hosted Violet service's command route (`POST /api/v1/command`) instead of opening a database, so an author or an agent changes a hosted tree, an `import.tree` included, with an API key and no database credential (#3715). Every command generated from the registry, and `violet call`, go to the service; the offline `apikeys` commands stay local, and a command that needs a local database (`init`, `demo seed`, `cicd export`) is refused with `UNSUPPORTED_OPTION`. The key comes from `VIOLET_API_KEY` or `--api-key-file <path>` (`-` for stdin), never from a flag's value, and is never printed. `--service` must be https except to localhost, and must not carry credentials. The service's CommandResult is printed as it came, `suggestion` included; when no answer arrives the CLI reports `CONNECTION_ERROR`, or `OUTCOME_UNKNOWN` for a write that may have applied. `violet call` with `-i` that is not JSON now answers `INVALID_INPUT` instead of a stack trace.

`import.json`, and so `import.tree`, records a `token_created` or `token_updated` audit event for each token it imports, as `token.add` and `token.override` do. Failures that came back with only a code and a message (a deleted node in the token commands, an inheritance loop in `token.add`, `token.override` and `token.subtract`, a missing ancestor in `analyze.deviations`, and the resolution failures of `compare.nodes` and `analyze.compliance`) now carry a `suggestion`.

The hosted OpenAPI document (`buildOpenApiSpec`, `violet api spec`) describes `POST /api/v1/command` and `GET /api/v1/commands`, and lists `INSUFFICIENT_SCOPE`, `COMMAND_NOT_ALLOWED` and `PAYLOAD_TOO_LARGE` among the error codes in place of `FORBIDDEN`.
