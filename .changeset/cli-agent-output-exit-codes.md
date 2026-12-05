---
"@lushly-dev/afd-client": minor
"@lushly-dev/afd-cli": minor
---

Let an agent read the CLI's output and exit codes, opt-in through `AFD_FORMAT` until the next major release ([#1751](https://github.com/lushly-dev/afd/issues/1751)):

- `@lushly-dev/afd-client`: `McpClientConfig.refreshToolsOnConnect` (default `true`). Set it to `false` to skip `tools/list` on connect, for a caller that makes one call and exits. Without the tool list no tool counts as read-only, so a call whose outcome is unknown returns `OUTCOME_UNKNOWN`.
- `@lushly-dev/afd-cli`, the agent contract: `AFD_FORMAT=json` (or `text`) sets the default format and turns on exit codes that are the same for every command:
  - 0: success
  - 1: command failure
  - 2: usage
  - 3: not connected
  - 4: `OUTCOME_UNKNOWN`
  - 130: a stream stopped with Ctrl+C

  Without `AFD_FORMAT` the exit codes and the default format stay as they were: output is text, a batch with a failed command exits 2, `replay` keeps 0, 1 and 2, a stopped stream exits 130, and every other failure exits 1. The 4.0.0 release makes the new codes, and JSON when stdout is not a terminal, the default ([#4265](https://github.com/lushly-dev/afd/issues/4265)).
- `@lushly-dev/afd-cli`, small changes for everyone:
  - Error messages are reworded as a message and a suggestion, and Commander's `error:` lines read `Error:` followed by `Suggestion:`.
  - The authentication hint after a failed connection, and `afd batch`'s expected-format help, are printed to stderr rather than stdout.
- `@lushly-dev/afd-cli`, JSON failures: with `-f json`, every failure is a `CommandResult` on stdout with a `code` and a `suggestion`, including the ones the CLI raises itself:
  - `INVALID_COMMAND_ARGS` for a refused argument, option or subcommand;
  - `NOT_CONNECTED` when no server is saved;
  - `CONNECTION_ERROR` or `UNAUTHORIZED` when the server cannot be reached;
  - `INTERNAL_ERROR` for an unexpected exception.

  With `AFD_FORMAT` set, `-f` accepts only `json` or `text`. Without it, any other value still means text.
- `@lushly-dev/afd-cli`, one-shot commands: `afd call`, `afd batch` and `afd stream` skip `tools/list` when they connect. When `afd call` then loses a result it lists the tools, and a read-only tool's lost result is a retryable transport error, not `OUTCOME_UNKNOWN`.
- `@lushly-dev/afd-cli`, exports: `runCli(args)`, `EXIT_CODES`, `defaultFormat`, `requestedFormat` and `CreateCliOptions`. `createCli(args, { throwOnUsageError: true })` throws Commander's usage errors instead of printing them; without the option, `createCli()` behaves as before.
- `@lushly-dev/afd-cli`: spinners stay silent with JSON output, and a connection error's message never shows a URL's password.
