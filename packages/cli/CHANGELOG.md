# @lushly-dev/afd-cli

## 3.4.0

### Minor Changes

- [#5674](https://github.com/lushly-dev/afd/pull/5674) [`42932e3`](https://github.com/lushly-dev/afd/commit/42932e33289e1900a6e6f05cb5400b0f0e6e2e68) Thanks [@Falkicon](https://github.com/Falkicon)! - Add opt-in atomic batch execution (`options.atomic: true`, CLI `afd batch --atomic`, `atomic-batch` 1.0 contract profile, and `afd-batch` schema support) per `spec/atomic-batch.md` ([#276](https://github.com/lushly-dev/afd/issues/276)).

  - Validates all entries up front before executing sequentially (effective concurrency 1 even if `parallelism` > 1).
  - On first failure, rolls back completed mutating entries in reverse order via `undoCommand`/`undoArgs` as ordinary calls (never bypassing approval, confirmation, scope, exposure, `allow`, or context checks), skipping only entries explicitly marked read-only (`mutation: false`), stopping at the first failed or missing undo, and reporting optional `summary.atomic`, `summary.rolledBack`, and `summary.notRolledBack`.
  - Preserves timed-out or cancelled forward entries' own errors (`BATCH_TIMEOUT`/`COMMAND_CANCELLED`) while noting that the failed entry may still have taken effect (`retryable: false`).
  - Node servers (`createMcpServer` and `createMcpHandler`) support `options.atomic: true` by default across the execution engine, `afd-batch`, and `POST /batch`, advertising `"atomic-batch": { "version": "1.0" }` and `options.properties.atomic`. In-process `@lushly-dev/afd-server/direct` registries omit `atomic` from `afd-batch` and refuse `options.atomic: true` with `INVALID_BATCH_REQUEST` before any entry runs.
  - `McpClient`, `BrowserMcpClient`, and `afd batch --atomic` check host support before sending `atomic: true` and refuse locally with `UNSUPPORTED_OPTION` on older hosts.
  - Ordinary batches remain backwards-compatible, including unknown batch options and identical result shapes.

- [#6020](https://github.com/lushly-dev/afd/pull/6020) [`c2cd870`](https://github.com/lushly-dev/afd/commit/c2cd870ac7df24337f8988790f885cefe3469c27) Thanks [@Falkicon](https://github.com/Falkicon)! - `afd scenario run` adds `--fail-on-parse-error` to exit non-zero when any scenario file fails to parse while still running and reporting the scenarios that do parse ([#5925](https://github.com/lushly-dev/afd/issues/5925)). The default is unchanged. With `--json`, an empty or unmatched scenario path now prints a `NOT_FOUND` JSON failure with a suggestion and exits 1 instead of printing text to stderr.

### Patch Changes

- [#6124](https://github.com/lushly-dev/afd/pull/6124) [`1878c9f`](https://github.com/lushly-dev/afd/commit/1878c9fcdda7962cb8a5cd8b87efe5e86c838677) Thanks [@Falkicon](https://github.com/Falkicon)! - `CliWrapper` and `ScenarioExecutor` now omit `--transport` by default instead of forcing `--transport http`: the AFD CLI now decides the transport from `serverUrl` (connecting over Streamable HTTP for `/mcp`, `sse` for `/sse`, `http` for `/message`, and letting the CLI choose for any URL that isn't `/mcp` or `/sse`). Explicit `transport: 'http'` and `'sse'` values continue to pass through, and passing `{ transport: undefined }` to `configure()` clears an explicit override back to CLI inference. Updated `afd-context-enter` / `afd-context-exit` `SESSION_REQUIRED` recovery advice to point at MCP 2026-07-28 on `/mcp` and `stdio` instead of `/message`, and updated CLI shell usage text and examples to `/mcp` ([#6119](https://github.com/lushly-dev/afd/issues/6119)).

- [#5829](https://github.com/lushly-dev/afd/pull/5829) [`23434d5`](https://github.com/lushly-dev/afd/commit/23434d5cc77879c8b7e6c64f3abfa2af9e45bad9) Thanks [@Falkicon](https://github.com/Falkicon)! - Move the `glob` runtime dependency from 14 to 15. The CLI uses only its promise API to find scenario files, which glob 15 keeps, so `afd scenario` finds the same files.

- [#6892](https://github.com/lushly-dev/afd/pull/6892) [`011b85b`](https://github.com/lushly-dev/afd/commit/011b85b99ddf00cb41bf363c389ddf0e7c837ad4) Thanks [@Falkicon](https://github.com/Falkicon)! - The CLI now finishes writing errors for long malformed arguments before exiting, so slow pipe readers receive complete JSON.

- [#6181](https://github.com/lushly-dev/afd/pull/6181) [`b773b69`](https://github.com/lushly-dev/afd/commit/b773b697dec1926829a1202c547fbbb5c74fd67c) Thanks [@Falkicon](https://github.com/Falkicon)! - Cancel terminal confirmation prompts immediately when input ends or is destroyed instead of hanging, validate numeric CLI options (`--timeout`, `--parallel`, `--redirect-port`, `--similarity-threshold`, and `afd replay`'s `--from`, `--to`, `--max-entries`, and `--max-line-bytes`) with one shared strict decimal parser that rejects trailing text, negatives, values above Node's 32-bit timer limit on `--timeout` (keeping `afd stream --timeout 0` for no deadline), and fractions where whole numbers are required, and read OAuth-backed tool-call replies through `@lushly-dev/afd-client`'s `callResult` so `structuredContent` is preserved ([#6072](https://github.com/lushly-dev/afd/issues/6072)).

- [#5945](https://github.com/lushly-dev/afd/pull/5945) [`52143f4`](https://github.com/lushly-dev/afd/commit/52143f486ac51299a56925d8b1f34e76e508fa6d) Thanks [@Falkicon](https://github.com/Falkicon)! - The `afd scenario` commands follow `AFD_FORMAT=json`, as the README says every command does ([#5905](https://github.com/lushly-dev/afd/issues/5905)). `run`, `validate`, `coverage` and `init` each print one `CommandResult`, with the report in `data`, or in `error.details` when the command does not pass, and use the shared exit codes. `--json` still prints the bare report and wins when both are set. With `AFD_FORMAT` set, a failed `scenario init` also carries a suggestion, including when a parent of the path is a file. `AFD_FORMAT=text` turns on the shared exit codes here too: a `--commands` list that cannot be read exits 2, and a server that `scenario coverage` cannot reach exits 3. Without `AFD_FORMAT`, output and exit codes are unchanged.

- [#5883](https://github.com/lushly-dev/afd/pull/5883) [`ef55275`](https://github.com/lushly-dev/afd/commit/ef55275536dc9b6599f2bf75d0cd4d49e6305065) Thanks [@Falkicon](https://github.com/Falkicon)! - `afd scenario init` no longer writes its sample over a file already at the output path. It leaves the file as it is, says that it exists, suggests another `--output` and exits with code 1 ([#5719](https://github.com/lushly-dev/afd/issues/5719)).

- [#5904](https://github.com/lushly-dev/afd/pull/5904) [`c663774`](https://github.com/lushly-dev/afd/commit/c66377414c440015288be30d9ddd4be63ada2a35) Thanks [@Falkicon](https://github.com/Falkicon)! - `afd scenario run --json` prints only JSON when a scenario file does not parse. The report lists such files in `parseErrors`, each with its `path` and `error`, instead of a warning line ahead of the JSON. When no file parses, the output is a `PARSE_ERROR` failure with the same list in `error.details` ([#5720](https://github.com/lushly-dev/afd/issues/5720)).

- [#6595](https://github.com/lushly-dev/afd/pull/6595) [`056875e`](https://github.com/lushly-dev/afd/commit/056875eddb43b3d0a15c156df00c9e7ab036fce7) Thanks [@Falkicon](https://github.com/Falkicon)! - Surface validation can recognize a declared output schema even when a server omits its contents. The CLI now asks for compact `afd-detail` replies and reports `missing-output-schema` only for commands without a declaration ([#6447](https://github.com/lushly-dev/afd/issues/6447)).
- Updated dependencies [[`f3b581a`](https://github.com/lushly-dev/afd/commit/f3b581a2b5060d2498eb81a621cc67723bf6aa9e), [`1c921cc`](https://github.com/lushly-dev/afd/commit/1c921cca2cd7657044e1e40316704b5d14cd50c4), [`1d2066b`](https://github.com/lushly-dev/afd/commit/1d2066bb1d5e3201343b8f8536dbac7ea3cd07f7), [`6ce5f46`](https://github.com/lushly-dev/afd/commit/6ce5f46d06559ce4d1046451ff649adb11fbee30), [`709d67e`](https://github.com/lushly-dev/afd/commit/709d67ec4758ca967e58e9a623e2c23278c2666a), [`c6a7cf0`](https://github.com/lushly-dev/afd/commit/c6a7cf05dcb2dc750cf83a530155387700becea4), [`c1fbe99`](https://github.com/lushly-dev/afd/commit/c1fbe99a2f9b5b1ab6742bb5f2ecab323882f052), [`1878c9f`](https://github.com/lushly-dev/afd/commit/1878c9fcdda7962cb8a5cd8b87efe5e86c838677), [`a5ebb87`](https://github.com/lushly-dev/afd/commit/a5ebb87e978a474cfdc601ab40aedfd98d4eb50e), [`64c2b0a`](https://github.com/lushly-dev/afd/commit/64c2b0a2d6f5684e70923178cc046d1fff5b298c), [`9dd1d70`](https://github.com/lushly-dev/afd/commit/9dd1d706786816e3f7e256ad4a6bc22c85041c69), [`b293aa6`](https://github.com/lushly-dev/afd/commit/b293aa6433acd7c3dda318f8255143eefa5373d8), [`42932e3`](https://github.com/lushly-dev/afd/commit/42932e33289e1900a6e6f05cb5400b0f0e6e2e68), [`c430f7e`](https://github.com/lushly-dev/afd/commit/c430f7e8909fc5734ff5bb1a54b431a91800ec9e), [`de7b2b1`](https://github.com/lushly-dev/afd/commit/de7b2b109388d5f16e37a9cebd4e32e3ed7b5bf4), [`8156749`](https://github.com/lushly-dev/afd/commit/8156749c4e07517d1ced526c9b9508eba3c9f7ce), [`b773b69`](https://github.com/lushly-dev/afd/commit/b773b697dec1926829a1202c547fbbb5c74fd67c), [`8641b89`](https://github.com/lushly-dev/afd/commit/8641b89a75b9e6814efde090c06cfc89c2a35b59), [`56169d4`](https://github.com/lushly-dev/afd/commit/56169d4769a8f3df324bd498675aaedcce183f17), [`f3c5107`](https://github.com/lushly-dev/afd/commit/f3c5107c3e25abe4591f51d6720ad63d37743a59), [`de7b2b1`](https://github.com/lushly-dev/afd/commit/de7b2b109388d5f16e37a9cebd4e32e3ed7b5bf4), [`14a3cb3`](https://github.com/lushly-dev/afd/commit/14a3cb3678b9a3e777a1d2e64efbabc285d6293f), [`056875e`](https://github.com/lushly-dev/afd/commit/056875eddb43b3d0a15c156df00c9e7ab036fce7), [`5b9767f`](https://github.com/lushly-dev/afd/commit/5b9767f0f8305a3db3e97336e3bcc617ec511954), [`013b1c5`](https://github.com/lushly-dev/afd/commit/013b1c55705b965444a06a91c9b53d576b98017e), [`bcdfc22`](https://github.com/lushly-dev/afd/commit/bcdfc220d655a54988cc3cba8e8645dc67b27dcc), [`f22adad`](https://github.com/lushly-dev/afd/commit/f22adad5e55028ee98d75900b95903f260348eb4), [`bde68cf`](https://github.com/lushly-dev/afd/commit/bde68cfea4ad3af85c048fa31f914a559d36d6ec), [`a75ab9c`](https://github.com/lushly-dev/afd/commit/a75ab9ceab0807beef4e9b1bc94e74c2f9fe280e), [`127c8ed`](https://github.com/lushly-dev/afd/commit/127c8edb4a3fa36af0d7c5e2fbfd08c577668327), [`355688d`](https://github.com/lushly-dev/afd/commit/355688d332db255b61eef097c4ddbe5bd2bc3e2b), [`089c9e3`](https://github.com/lushly-dev/afd/commit/089c9e35d6a3f5f388b5d0b126b2127713c80f9d), [`29b9153`](https://github.com/lushly-dev/afd/commit/29b9153883ea6d60dbab94ddeff0cbc3f535cd9c), [`733f9f2`](https://github.com/lushly-dev/afd/commit/733f9f2fa48cdfcc523f3fd18f5028aca7febd89), [`5dcf3c8`](https://github.com/lushly-dev/afd/commit/5dcf3c85a265e7b584cefcc47eead3ae8b220333), [`a64aade`](https://github.com/lushly-dev/afd/commit/a64aade1144c7fb6a31429e7ec486d2861e00881), [`c44cb38`](https://github.com/lushly-dev/afd/commit/c44cb3834f2b15258963297bce7ab87f24ee0808), [`b277c81`](https://github.com/lushly-dev/afd/commit/b277c812689d3aaaeff21150558e4b9d969c1232), [`8c707a9`](https://github.com/lushly-dev/afd/commit/8c707a9e04c5bc57b4dc130042653373a75e2779), [`56169d4`](https://github.com/lushly-dev/afd/commit/56169d4769a8f3df324bd498675aaedcce183f17), [`182b253`](https://github.com/lushly-dev/afd/commit/182b253f0263e01df7a4e8182cb77f174a905c4d), [`c2618a6`](https://github.com/lushly-dev/afd/commit/c2618a6e1f0e84c89b1c8df41fca54ada6c6d62f), [`f3c5107`](https://github.com/lushly-dev/afd/commit/f3c5107c3e25abe4591f51d6720ad63d37743a59), [`062f142`](https://github.com/lushly-dev/afd/commit/062f1426ed06b21a2600d0b3a6ad66063ae17caa), [`9a7adb9`](https://github.com/lushly-dev/afd/commit/9a7adb93a6157f8a300cb0fbee824c6ae1ab89c0), [`6eb26bc`](https://github.com/lushly-dev/afd/commit/6eb26bc3ec3eadb2c862051bc5cade8ae44d380a), [`490f7a8`](https://github.com/lushly-dev/afd/commit/490f7a84ba70e20eb09d8f6f86d8de972f8a9a30), [`1ba2af9`](https://github.com/lushly-dev/afd/commit/1ba2af91e160e9017f3cc163f17ce2adfeb1765c), [`057771b`](https://github.com/lushly-dev/afd/commit/057771bcc5c9ce4e4b74c7f5d5702606c990e3a8)]:
  - @lushly-dev/afd-server@3.4.0
  - @lushly-dev/afd-testing@3.4.0
  - @lushly-dev/afd-core@3.4.0
  - @lushly-dev/afd-client@3.4.0

## 3.3.0

### Minor Changes

- [#5024](https://github.com/lushly-dev/afd/pull/5024) [`815624d`](https://github.com/lushly-dev/afd/commit/815624d7b042f8f93b609361fb75a724df53939c) Thanks [@Falkicon](https://github.com/Falkicon)! - Add `-f, --format <format>` (`json` or `text`, defaulting to `text` or `AFD_FORMAT`) and JSON `CommandResult` output to `afd connect`, `afd disconnect`, `afd status` and `afd validate` ([#4204](https://github.com/lushly-dev/afd/issues/4204)):

  - `afd connect` and `afd status` return a `CommandResult` on stdout with the redacted URL, transport and server info (and any credential/header warnings in `warnings` for `connect`, or disconnected status/error for `status`).
  - `afd disconnect` returns a `CommandResult` with `{ disconnected, url? }`.
  - `afd validate` (both per-command and `--surface`) returns its validation report in `CommandResult.data` on success, or in `CommandResult.error.details` with code `VALIDATION_FAILED` and exit code 1 when validation fails; usage, connection and unexpected errors keep the `[#1751](https://github.com/lushly-dev/afd/issues/1751)` JSON shape and exit codes, with spinners silent in JSON mode.

  **Coming in 4.0** — Piped CLI output will default to JSON and exit codes will change. For all planned changes, see the [afd-npm 4.0 migration guide](https://github.com/lushly-dev/afd/blob/main/docs/migration/afd-npm-4.md).

### Patch Changes

- [#5245](https://github.com/lushly-dev/afd/pull/5245) [`ff72e1e`](https://github.com/lushly-dev/afd/commit/ff72e1ec57644bf96f6859bc9d2a6b6b75b05d02) Thanks [@Falkicon](https://github.com/Falkicon)! - Omit JavaScript and declaration maps that pointed to TypeScript sources missing from the npm packages. JavaScript, type declarations and public entry points stay the same.

- [#5290](https://github.com/lushly-dev/afd/pull/5290) [`e32944b`](https://github.com/lushly-dev/afd/commit/e32944b4f872507cc7ecc68c1509a1285d53d292) Thanks [@Falkicon](https://github.com/Falkicon)! - Reject server URLs carrying embedded userinfo (`http://user:pass@host`) up front as `INVALID_COMMAND_ARGS` with the URL redacted and a suggestion to pass `--header` or `AFD_HEADERS`, before making any network request or writing `config.json` ([#5275](https://github.com/lushly-dev/afd/issues/5275)). Because `fetch` refuses URLs with credentials, previously these URLs failed mid-connect with `CONNECTION_ERROR`. Normal URLs and query-parameter credentials (which warn `URL_CONTAINS_CREDENTIALS`) are unchanged, and `afd status` reports a hand-edited saved URL with userinfo as `INVALID_COMMAND_ARGS` in `data.error` without connecting.

- [#5131](https://github.com/lushly-dev/afd/pull/5131) [`63071b1`](https://github.com/lushly-dev/afd/commit/63071b1d752602e77945bfc93eba842e17f61701) Thanks [@Falkicon](https://github.com/Falkicon)! - Escape DEL (`0x7f`) and C1 (`0x80`–`0x9f`) control characters as `\u00xx` in `afd batch`, `afd stream`, `afd scenario`, `afd replay` and `afd auth` JSON output via shared `safeJson`, preventing raw 8-bit terminal escape sequences while preserving exact values for `JSON.parse` ([#5110](https://github.com/lushly-dev/afd/issues/5110)).

- [#5113](https://github.com/lushly-dev/afd/pull/5113) [`beb8bab`](https://github.com/lushly-dev/afd/commit/beb8baba7b525867e66b2c7bfb66e2b5a9fe1ae3) Thanks [@Falkicon](https://github.com/Falkicon)! - `afd status -f json` now puts a recovery `suggestion` and `retryable` on `data.error` when the saved server cannot be reached, with the same `code` (`CONNECTION_ERROR` or `UNAUTHORIZED`) and `retryable` that `afd connect` fails with ([#5029](https://github.com/lushly-dev/afd/issues/5029)). It still exits 0 with `success: true`, as text mode does. The README now documents that behaviour, `afd validate`'s `VALIDATION_FAILED` and the JSON shapes of `connect`, `disconnect`, `status` and `validate`.
- Updated dependencies [[`b658ac7`](https://github.com/lushly-dev/afd/commit/b658ac78c51a5c4ce7c7e43fa84a657422a897f5), [`ff72e1e`](https://github.com/lushly-dev/afd/commit/ff72e1ec57644bf96f6859bc9d2a6b6b75b05d02), [`2673424`](https://github.com/lushly-dev/afd/commit/26734242f2550099b4caf3b2c89281be2e0d3c48), [`c592845`](https://github.com/lushly-dev/afd/commit/c592845957d90cd0a92ee446038e7dea90fac059), [`ced9c3f`](https://github.com/lushly-dev/afd/commit/ced9c3f845bb8f3f3c16f386372e240a073963dc), [`4003e33`](https://github.com/lushly-dev/afd/commit/4003e334a67679cbe344be8d9a77dcb42a9d6c51), [`9cae4cf`](https://github.com/lushly-dev/afd/commit/9cae4cfa2d539911379fa5125ec4e4c787e6753e), [`d60e252`](https://github.com/lushly-dev/afd/commit/d60e2523ecc3293d7ad47c08439d00ad25d02c57), [`1385e23`](https://github.com/lushly-dev/afd/commit/1385e237dd8be8f8a16f332b4c89a42502d4af03), [`460328c`](https://github.com/lushly-dev/afd/commit/460328c3c424a0522fd9cda4ee9d4acac912355e)]:
  - @lushly-dev/afd-testing@3.3.0
  - @lushly-dev/afd-server@3.3.0
  - @lushly-dev/afd-client@3.3.0
  - @lushly-dev/afd-core@3.3.0

## 3.2.0

### Minor Changes

- [#4424](https://github.com/lushly-dev/afd/pull/4424) [`6330f04`](https://github.com/lushly-dev/afd/commit/6330f04bd81221fd879fcb78b0a4984eef166632) Thanks [@Falkicon](https://github.com/Falkicon)! - Let an agent read the CLI's output and exit codes, opt-in through `AFD_FORMAT` until the next major release ([#1751](https://github.com/lushly-dev/afd/issues/1751)):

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

- [#4385](https://github.com/lushly-dev/afd/pull/4385) [`8dede7f`](https://github.com/lushly-dev/afd/commit/8dede7f1b133eac201e86720350fbdd2af1a8bd8) Thanks [@Falkicon](https://github.com/Falkicon)! - Reach the TypeScript server's request features from the reference client and the CLI ([#1749](https://github.com/lushly-dev/afd/issues/1749)):

  - `@lushly-dev/afd-client`: `McpClientConfig.authProvider` (the MCP SDK's `AuthProvider` shape) supplies a bearer token before every `streamable-http` request and `stream()`, so a refreshed token needs no new client; on a 401 the client awaits `onUnauthorized` and retries once. The constructor refuses `authProvider` with the `sse` and `http` transports, which take only static headers. `McpClientConfig.fetch` carries `streamable-http` requests and `stream()`. `stream()` takes `meta` (sent as the body's `_meta`) and `confirm` (sent as `Afd-Confirm`). `meta["dev.afd/context"]` runs that one stream in the named context when it has no MCP session ([#4184](https://github.com/lushly-dev/afd/issues/4184)). With `transport: 'direct'` it refuses both options instead of dropping them.
  - `@lushly-dev/afd-cli`: `afd call` takes `--meta key=value` (repeatable) and `--context <name>`; `afd stream` takes `--meta`, `--context <name>` and `--confirm <command>`.

### Patch Changes

- Updated dependencies [[`9981f79`](https://github.com/lushly-dev/afd/commit/9981f79e7d4f124bee7505670c16853d455e227f), [`6330f04`](https://github.com/lushly-dev/afd/commit/6330f04bd81221fd879fcb78b0a4984eef166632), [`8dede7f`](https://github.com/lushly-dev/afd/commit/8dede7f1b133eac201e86720350fbdd2af1a8bd8), [`157bcd0`](https://github.com/lushly-dev/afd/commit/157bcd0786590325272143788a0fb767914c81bb), [`24dd4e7`](https://github.com/lushly-dev/afd/commit/24dd4e74090096b199633eda4c740c3c4248d2c1), [`82c23f1`](https://github.com/lushly-dev/afd/commit/82c23f1f83de1290c4fbbbc72480868d57a224e0), [`224e5f2`](https://github.com/lushly-dev/afd/commit/224e5f2a1cbfd300490d454ad18558d74956560b), [`224e5f2`](https://github.com/lushly-dev/afd/commit/224e5f2a1cbfd300490d454ad18558d74956560b), [`c5c7fcd`](https://github.com/lushly-dev/afd/commit/c5c7fcdd177421b41a0ca2bffc6a694cc73d0161), [`2d7083a`](https://github.com/lushly-dev/afd/commit/2d7083a7b8d727b993fbaa1bfa635966a4c7e927), [`df2b754`](https://github.com/lushly-dev/afd/commit/df2b754aaaf2106615fd4fdcbc4967d35fbe96d7), [`0dfa26f`](https://github.com/lushly-dev/afd/commit/0dfa26f97cf6b1577fcf6741e396c3ed66cc1b5c), [`3e069d5`](https://github.com/lushly-dev/afd/commit/3e069d520bb07a0e928a4874923c3ba625ef37b9), [`144d622`](https://github.com/lushly-dev/afd/commit/144d62267b4390d5388f705d665c2c978d5f1b87)]:
  - @lushly-dev/afd-client@3.2.0
  - @lushly-dev/afd-server@3.2.0
  - @lushly-dev/afd-core@3.2.0
  - @lushly-dev/afd-testing@3.2.0

## 3.1.1

### Patch Changes

- Updated dependencies [[`da7f53f`](https://github.com/lushly-dev/afd/commit/da7f53ff69b1a5ac9564a81743535688500a7d05), [`3a2a3ea`](https://github.com/lushly-dev/afd/commit/3a2a3ea829b6b759dd6ff0e61ddad62f3b0d5dbb)]:
  - @lushly-dev/afd-core@3.1.1
  - @lushly-dev/afd-server@3.1.1
  - @lushly-dev/afd-client@3.1.1
  - @lushly-dev/afd-testing@3.1.1

## 3.1.0

### Minor Changes

- [#3444](https://github.com/lushly-dev/afd/pull/3444) [`dfd4e2e`](https://github.com/lushly-dev/afd/commit/dfd4e2e7a23d18b85ac08f28611f331bc62e3971) Thanks [@Falkicon](https://github.com/Falkicon)! - A scenario step can send `_meta`, so a job can repeat a keyed call ([#3198](https://github.com/lushly-dev/afd/issues/3198)). A step's `meta` holds the `_meta` values for its call, such as `{ dev.afd/idempotencyKey: k1 }`, and step references resolve in it. `afd scenario run` sends it as the request's `_meta`. `InProcessExecutor` passes it to the handler as a fourth argument and sets `context.idempotencyKey` from `dev.afd/idempotencyKey`. A `retry` or `thenRetry` follow-up sends it again. `ScenarioExecutor` refuses a step that has it, because the subprocess CLI cannot send `_meta`. `expect.metadata` checks `result.metadata` the way `data` checks `result.data`, on a success or a failure, so a scenario can assert `metadata.idempotentReplay: true`. `McpClient`'s request options take `meta`, the `_meta` values a `tools/call` sends alongside `idempotencyKey`.

### Patch Changes

- [#3388](https://github.com/lushly-dev/afd/pull/3388) [`0c404cb`](https://github.com/lushly-dev/afd/commit/0c404cbde23537f1759ec1202fb0b87bb1815b64) Thanks [@Falkicon](https://github.com/Falkicon)! - Harden Windows token-store DACL replacement in `restrictWindowsAcl` to atomically replace the full protected DACL (stripping pre-existing explicit grants to unauthorized trustees) and accept the Windows SDDL `LA` alias strictly when the current account SID ends with `-500` ([#3178](https://github.com/lushly-dev/afd/issues/3178)).
- Updated dependencies [[`53ffe30`](https://github.com/lushly-dev/afd/commit/53ffe3022518aeb711c0f1b7dc07eea6730e2ed5), [`5a244ef`](https://github.com/lushly-dev/afd/commit/5a244ef25d3dee303f31c3495fd93c45de347893), [`073973b`](https://github.com/lushly-dev/afd/commit/073973b328982f528bd4a0b8cea7ce848c5e0f64), [`4834325`](https://github.com/lushly-dev/afd/commit/4834325382d56dd5f9451cd0ace290fb30edad0a), [`049479c`](https://github.com/lushly-dev/afd/commit/049479c36547d0f7f96a2562bbab32d8816fa01c), [`bdbe2e9`](https://github.com/lushly-dev/afd/commit/bdbe2e9b1b11a5b8ffbadc38dfbd8a489ec2227f), [`1f8b4bf`](https://github.com/lushly-dev/afd/commit/1f8b4bfc4c2cd72a5eb89917e84e0890021dc88f), [`60b6422`](https://github.com/lushly-dev/afd/commit/60b6422fda4598caebdbd4da387178376138d3a3), [`a46da02`](https://github.com/lushly-dev/afd/commit/a46da02bc6a15996747f6533233748c5ebdbaf52), [`dfd4e2e`](https://github.com/lushly-dev/afd/commit/dfd4e2e7a23d18b85ac08f28611f331bc62e3971), [`897e5a4`](https://github.com/lushly-dev/afd/commit/897e5a4560ffa0412263a5053d22c2b2fc1bafcd), [`e97e410`](https://github.com/lushly-dev/afd/commit/e97e4105f1de740b55fbfc4b36a225a6573180ce), [`253975c`](https://github.com/lushly-dev/afd/commit/253975c2ee392241a531bfcc3f0633b0df119e42), [`a1b5852`](https://github.com/lushly-dev/afd/commit/a1b58525c95dc80e133120c2205faa7b4b5df80f), [`00fd48a`](https://github.com/lushly-dev/afd/commit/00fd48a4d93c2c9a6018e12d9ebc07796cfb3f2c), [`cf48e3c`](https://github.com/lushly-dev/afd/commit/cf48e3c89f2333bd69ac4b8dc4beb11cc9bdf1a4)]:
  - @lushly-dev/afd-server@3.1.0
  - @lushly-dev/afd-core@3.1.0
  - @lushly-dev/afd-client@3.1.0
  - @lushly-dev/afd-testing@3.1.0

## 3.0.0

### Major Changes

- [#2645](https://github.com/lushly-dev/afd/pull/2645) [`f01f103`](https://github.com/lushly-dev/afd/commit/f01f1033dd68f240aea655705f5e0d5fd9c76543) Thanks [@Falkicon](https://github.com/Falkicon)! - `zod` is now a peer dependency (`^4.6.6`) of `@lushly-dev/afd-server`, `@lushly-dev/afd-testing` and `@lushly-dev/afd-view-state` instead of a dependency, so an application's command schemas and the server use one copy of Zod. With two copies the schemas still validated, but TypeScript can reject an application's schema passed to `defineCommand`, because the two copies' types do not unify. `@lushly-dev/afd-cli` now depends on `zod` itself, since it runs the server, and `@lushly-dev/afd-auth`'s optional `zod` peer rises from `^4.0.0` to `^4.6.6` to match the server it runs on. Shape detection for a `VALIDATION_ERROR`'s `expectedFields`, `unexpectedFields` and `missingFields`, and `isObjectSchema()`, now read a schema's `_zod.def.type` instead of using `instanceof` against afd-server's own Zod classes, so they do not depend on which copy of Zod built the schema.

  This is a breaking install change, so it is a major. npm 7 or later, pnpm and Bun install a missing peer themselves, but these applications need a change:

  - One that depends on a `zod` outside `^4.6.6`, such as 3.25 (whose `zod/v4` entry it may have used for its commands): npm stops with `ERESOLVE` where it used to nest a second copy, and pnpm warns and then links the server to that `zod`, which it cannot run on. Upgrade the application to `zod@^4.6.6`.
  - One that never depended on `zod`, for example one that uses only `@lushly-dev/afd-view-state` or `@lushly-dev/afd-testing`, where peers are not installed automatically (Yarn, npm's `legacy-peer-deps`, or pnpm with `auto-install-peers=false`): the install warns, and the server may fail to import `zod` or find another package's copy. Add `zod@^4.6.6` to its dependencies.

### Minor Changes

- [#2528](https://github.com/lushly-dev/afd/pull/2528) [`3403a6e`](https://github.com/lushly-dev/afd/commit/3403a6e023bf1bde31301d19bf7e02363a44fff7) Thanks [@Falkicon](https://github.com/Falkicon)! - Add an OAuth 2.1 client (`afd auth login`, `status`, `refresh`, `logout`) implementing `spec/authorization.md` M9: RFC 9728 protected-resource and RFC 8414 / OIDC Discovery authorization-server metadata discovery, Client ID Metadata Document (CIMD) and pre-registered client flows, authorization code flow with PKCE (`S256`) and loopback redirect, separate owner-only token storage (`tokens.json`) outside `config.json` with automatic expiry refresh, and URL/header/token redaction ([#912](https://github.com/lushly-dev/afd/issues/912)).

- [#2864](https://github.com/lushly-dev/afd/pull/2864) [`b96288b`](https://github.com/lushly-dev/afd/commit/b96288b7e861937029f14f295c6c1484e51ee0e7) Thanks [@Falkicon](https://github.com/Falkicon)! - **Idempotency keys: a mutation a caller can safely send twice** ([#2675](https://github.com/lushly-dev/afd/issues/2675), `spec/idempotency.md`). A command declares `idempotency: 'natural'` (a repeat leaves the same state; reported as the MCP annotation `idempotentHint: true`) or `'keyed'` (a repeat with the same key and input is safe), in `_meta.idempotency`, `afd-detail` and `afd-help` (`full`). A caller sends a key in `_meta["dev.afd/idempotencyKey"]`, a meta-tool's `meta` argument, `context.idempotencyKey` in process, DirectClient's and `McpClient`'s `idempotencyKey` call option, or `afd call --idempotency-key`. Every engine validates it (1 to 200 of `A-Z a-z 0-9 . _ ~ -`, else `VALIDATION_ERROR` before confirmation, middleware or handler) and delivers it to the handler; batch items and pipeline steps run under `<key>:<i>` and `<key>:step:<i>`; a command a handler runs through the registry does not inherit it; the journal records it in `idempotencyKey` and replay restores it. `createMcpServer({ idempotency: { store, ttlMs, leaseMs } })` adds the engine's step, between the approval admission check and the handler: a repeat of a `keyed` call with a key is answered from the store with `metadata.idempotentReplay: true`, or refused with the new `IDEMPOTENCY_KEY_REUSED` (another input), `IDEMPOTENCY_IN_PROGRESS` (still running) or `OUTCOME_UNKNOWN` (the first call returned `TIMEOUT`, threw, or outlived its lease), and a `TIMEOUT` on such a call carries `recovery: { kind: 'retry' }`. A server that cannot tell its HTTP callers apart refuses such a call with `UNAUTHORIZED`, anonymous stdio connections never share keys, and `instances: 'multiple'` needs a shared `store`. A direct registry takes a step built with `createIdempotencyStep(options, { clock })`, so a host without one does not bundle it. **Behaviour changes:** the retry middleware now follows the declaration: it repeats a `natural` command, a `keyed` one only when the call carries a key, and any other unless it declares `mutation: true`; `retryMutations: true` still restores retrying everything. `idempotencyKey` is a reserved context name, so declaring a context field of that name now fails at startup, and a `context.idempotencyKey` that host code or `createContext` sets is now validated like a caller's, so a malformed one fails every call with `VALIDATION_ERROR`. A journal entry whose call carried a key hashes it as a member of `contextDigest` instead of listing its name in `keys`, so its hash differs from a recording made before. `afd validate --surface` gains `missing-idempotency`, an info finding for a `mutation: true` command that declares neither value. The three codes join the shared catalog in an `idempotency` profile.

- [#3117](https://github.com/lushly-dev/afd/pull/3117) [`a0fc4ec`](https://github.com/lushly-dev/afd/commit/a0fc4ec0b5d86456a8a1e41d3c5806777d106079) Thanks [@Falkicon](https://github.com/Falkicon)! - Fuller AFD scenario runner for command coverage, expectations, actors, clocks, and fixtures ([#2009](https://github.com/lushly-dev/afd/issues/2009)):

  - **`@lushly-dev/afd-testing`**:
    - Added `checkScenarioCoverage(scenarios, commands)` reporting covered, uncovered, and unknown commands, coverage percentage, and per-command step counts.
    - Resolved `${{ steps[i]... }}` references recursively inside `step.expect`, `step.follow.expect`, and `step.follow.retry` before evaluation.
    - Added expectation support for `alternatives`, `warnings`, `sources`, and `error.details` in types, YAML parsing, and `evaluateResult`.
    - Added scenario `clock`, per-step `actor`, and per-step `advanceClockMs` propagated into `CommandContext` by `runScenario` and `InProcessExecutor`.
    - Extended `FixtureData`, `applyFixture`, and `genericAdapter` to support `pluginRecords` and workspace `collections` via optional seeding hooks or command-handler fallback.
  - **`@lushly-dev/afd-cli`**:
    - Enhanced `afd scenario validate <path>` with `--commands <list-or-file>`, `--require-coverage`, and `--json`.
    - Added `afd scenario coverage <path>` with `--commands <list-or-file>`, `--server <url>`, `--json`, `--fail-under <pct>`, and `--require-full`.

- [#2641](https://github.com/lushly-dev/afd/pull/2641) [`cae3ac1`](https://github.com/lushly-dev/afd/commit/cae3ac179a4ba563024f90dfb29f55748677041d) Thanks [@Falkicon](https://github.com/Falkicon)! - `afd validate --surface` now checks a server's skill catalog against Claude Code's limits when the server declares `io.modelcontextprotocol/skills`. It warns about a catalog of more than 100 skills, which Claude Code applies to every server, and, for the skills Claude Code scans (claude.ai Directory connectors and connectors with organization scanning), about a text file over 100 KB, a skill whose text files total over 400 KB, and a skill it would not load because it holds an archive, another binary file (such as WebP or OTF) or text under `dist/`. Each warning names the skill, the limit and Claude Code. Images, fonts, media and dependency lock files are not counted, and a KB is taken as 1,000 bytes. The check follows `skills/list` pages, counts dynamic skills toward the 100, and reports an entry or file it could not read as not checked; that, too, is a warning. The findings never fail the run unless `--strict` is set, and `--suppress <rule>` or `--suppress <rule>:<skill>` turns one off. `@lushly-dev/afd-testing` exports the check as `checkClaudeCodeSkillLimits`, with `CLAUDE_CODE_SKILL_LIMITS`. `McpClient.request` over `streamable-http` now forwards `skills/list` and `skills/get` instead of answering that the transport does not support them.

### Patch Changes

- [#3150](https://github.com/lushly-dev/afd/pull/3150) [`4add1fc`](https://github.com/lushly-dev/afd/commit/4add1fcdc3dacfd490161fd88abb4be31d5a8daa) Thanks [@Falkicon](https://github.com/Falkicon)! - Behaviour change: engine-emitted `VALIDATION_ERROR`, `OUTPUT_BUDGET_EXCEEDED`, `TIMEOUT`, `BATCH_TIMEOUT`, `PIPELINE_TIMEOUT`, `STREAM_TIMEOUT`, `STREAM_ERROR`, `STREAM_ENDED_UNEXPECTEDLY`, `INSUFFICIENT_SCOPE`, `UNAUTHORIZED`, and `TASK_TOKEN_EXPIRED` refusals now carry structured `error.recovery` values matching `spec/recovery.md` ([#2612](https://github.com/lushly-dev/afd/issues/2612)).

  - **Contract advertisement ([#1927](https://github.com/lushly-dev/afd/issues/1927)):** `@lushly-dev/afd-core` exports `AFD_CONTRACT_META_KEY`, `TS_SUPPORTED_PROFILES`, `buildServerContract`, `parseServerContract`, `ServerContract`, and `ServerContractProfile`. `@lushly-dev/afd-server` attaches `_meta["dev.afd/contract"]` (core version and active profiles for the serving transport/instance) to both `server/discover` (2026-07-28) and `initialize` (2025). `@lushly-dev/afd-client` exposes `getServerContract()` on `McpClient` and `StreamableHttpTransport`.
  - **Remaining engine error recoveries ([#2612](https://github.com/lushly-dev/afd/issues/2612)):** Schema `VALIDATION_ERROR` carries `fix-input` with `needs` listing failing top-level fields (or `external` for root-only / unexpected-field / `_meta` validation failures), `OUTPUT_BUDGET_EXCEEDED` / `INSUFFICIENT_SCOPE` / `UNAUTHORIZED` / `TASK_TOKEN_EXPIRED` carry `external`, `TIMEOUT` carries `retry` for keyed R3 or `not-started` task deadlines and `external` for unkeyed / started deadlines, and `BATCH_TIMEOUT` / `PIPELINE_TIMEOUT` / `STREAM_TIMEOUT` / `STREAM_ERROR` / `STREAM_ENDED_UNEXPECTEDLY` carry `external`.
  - **HTTP and streaming profile vectors ([#2905](https://github.com/lushly-dev/afd/issues/2905)):** Added shared vector suites for `spec/http.json` and `spec/vectors/streaming.json`, and normalized absent command `data` to `null` in `executeStream` data chunks (S1).
  - **Scenario evaluator matchers and step context ([#2096](https://github.com/lushly-dev/afd/issues/2096)):** `@lushly-dev/afd-testing` adds `containsMatch`, `containsAll` (order-independent distinct-element matching), `notContainsMatch`, `every`, `minLength`, and `maxLength` matchers (counting Unicode code points on strings), unified bracket/dot array path lookup (`items[0].name` and `items.0.name`), and step-level `actor` and `scope` overrides with `${{ steps[...] }}` resolution, per-step isolation, and `follow` inheritance; subprocess/remote CLI executors reject unsupported per-step overrides explicitly.

- Updated dependencies [[`4add1fc`](https://github.com/lushly-dev/afd/commit/4add1fcdc3dacfd490161fd88abb4be31d5a8daa), [`3f13a98`](https://github.com/lushly-dev/afd/commit/3f13a984e9857444a3ebb1bd5f58299d14050924), [`c8fb751`](https://github.com/lushly-dev/afd/commit/c8fb75129572e6292584e7e9a0e62764d7bb2846), [`612c0cb`](https://github.com/lushly-dev/afd/commit/612c0cb29ed8de62850dcd2db0e18dc365523c9f), [`e0dbde6`](https://github.com/lushly-dev/afd/commit/e0dbde69123eff2c7ff8372705dd05410701855e), [`bb791f8`](https://github.com/lushly-dev/afd/commit/bb791f81fa5b2aaf9cdf9f79c910eae0d4ff0f75), [`e179b98`](https://github.com/lushly-dev/afd/commit/e179b98aff85f0ee7d17e55cdc4fca6cb13d85bc), [`2f91ebc`](https://github.com/lushly-dev/afd/commit/2f91ebc786a4fa0cf5b3cee956ccb4a574efa576), [`b96288b`](https://github.com/lushly-dev/afd/commit/b96288b7e861937029f14f295c6c1484e51ee0e7), [`ea0155f`](https://github.com/lushly-dev/afd/commit/ea0155f120f98cb23757da697d3dd00456e77422), [`7f994c7`](https://github.com/lushly-dev/afd/commit/7f994c7e4e32c94a210e90669e59824cac0b4221), [`c48e925`](https://github.com/lushly-dev/afd/commit/c48e92584f2472f4d2ab3a5c3f200dd14160aaca), [`0bb74cc`](https://github.com/lushly-dev/afd/commit/0bb74cc86269a6b17400a30f0aabc2142a936967), [`b2fa476`](https://github.com/lushly-dev/afd/commit/b2fa4767043a672767d3b02d6c9e113e2808425b), [`e7f7b64`](https://github.com/lushly-dev/afd/commit/e7f7b64667544c05392367f2b1dc8692a8dc3b10), [`5e33124`](https://github.com/lushly-dev/afd/commit/5e33124bc3d6d698192741dc38bfbe43186fd7f1), [`ca7326e`](https://github.com/lushly-dev/afd/commit/ca7326effcfd756493344e40564772aa43e3cc81), [`3917a96`](https://github.com/lushly-dev/afd/commit/3917a966cff1cdef93dde68b9cef3ace0d676c19), [`0dc9bde`](https://github.com/lushly-dev/afd/commit/0dc9bde2e8da5670ce24b5b8f87d00a5a636f68f), [`c8fb751`](https://github.com/lushly-dev/afd/commit/c8fb75129572e6292584e7e9a0e62764d7bb2846), [`a0fc4ec`](https://github.com/lushly-dev/afd/commit/a0fc4ec0b5d86456a8a1e41d3c5806777d106079), [`67f32e8`](https://github.com/lushly-dev/afd/commit/67f32e875872c6da44205e6170bc5dd2d392a609), [`64247b5`](https://github.com/lushly-dev/afd/commit/64247b51e9f959be7d795708d07c145456a89e10), [`3d9ab45`](https://github.com/lushly-dev/afd/commit/3d9ab45bde620af5ebe982073089c81bf47a841e), [`cae3ac1`](https://github.com/lushly-dev/afd/commit/cae3ac179a4ba563024f90dfb29f55748677041d), [`a19b708`](https://github.com/lushly-dev/afd/commit/a19b708e138c07af7c82b0113cb2ecbf0b104281), [`989f34f`](https://github.com/lushly-dev/afd/commit/989f34fbafeb19fe7ce3175e73c3cc0d89257cb6), [`64f1aa0`](https://github.com/lushly-dev/afd/commit/64f1aa013cfb7dce02b7e4dece3cfc201d611e6a), [`be12d09`](https://github.com/lushly-dev/afd/commit/be12d098a66416639485d5219ecd316f62a93897), [`a91e0ea`](https://github.com/lushly-dev/afd/commit/a91e0ea58d150cb3cd04df8d34fb474e50f3a83f), [`5c9ebec`](https://github.com/lushly-dev/afd/commit/5c9ebec174e8cad39e15ef4f1d99e966bbca38a8), [`c8fb751`](https://github.com/lushly-dev/afd/commit/c8fb75129572e6292584e7e9a0e62764d7bb2846), [`dc0edcf`](https://github.com/lushly-dev/afd/commit/dc0edcfcdbb276bdadeeeee46926c347b5019f34), [`f01f103`](https://github.com/lushly-dev/afd/commit/f01f1033dd68f240aea655705f5e0d5fd9c76543)]:
  - @lushly-dev/afd-core@3.0.0
  - @lushly-dev/afd-server@3.0.0
  - @lushly-dev/afd-client@3.0.0
  - @lushly-dev/afd-testing@3.0.0

## 2.5.0

### Minor Changes

- [#2308](https://github.com/lushly-dev/afd/pull/2308) [`e2766fc`](https://github.com/lushly-dev/afd/commit/e2766fc2769b331bf18f6d0233b1c56f31e9bffa) Thanks [@Falkicon](https://github.com/Falkicon)! - Fail closed on unannotated tools in `McpClient.call()` and `afd validate --execute` ([#1750](https://github.com/lushly-dev/afd/issues/1750), [#1755](https://github.com/lushly-dev/afd/issues/1755)).

  - `@lushly-dev/afd-client`: `McpClient.call()` now returns `OUTCOME_UNKNOWN` with `retryable: false` (and the underlying code in `details.cause`) when a timeout, dropped connection, HTTP 5xx, JSON-RPC `-32603`, or failed task poll leaves the outcome unknown for any tool not positively declared `_meta.mutation === false` before dispatch (without contradicting destructive or non-read-only markers). Tools declared `_meta.mutation === false` continue to return retryable `TIMEOUT`, `CONNECTION_ERROR`, `HTTP_5xx`, and `INTERNAL_ERROR` failures.
  - `@lushly-dev/afd-cli`: `afd validate --execute` now calls only tools positively marked read-only (`annotations.readOnlyHint === true` or `_meta.mutation === false`, without mutation/destructive/non-read-only markers). Tools without read-only metadata are skipped and reported as `skipped (not marked read-only)`, and combining `--surface` with `--execute` is rejected before connecting.

### Patch Changes

- [#1885](https://github.com/lushly-dev/afd/pull/1885) [`a9ac0fc`](https://github.com/lushly-dev/afd/commit/a9ac0fc3a57e98ac83ff6ea01c5fae5de6c6c280) Thanks [@Falkicon](https://github.com/Falkicon)! - A malformed request header is never repeated in an error, since it may hold a credential ([#1836](https://github.com/lushly-dev/afd/issues/1836)). A mistyped `-H "Authorization Bearer sk-..."` or `AFD_HEADERS` line used to print the whole header, token included, through `parseHeader` or Commander's own "argument '...' is invalid" message. The error now names only where the header came from (`--header 2`, or `AFD_HEADERS line 3`, counting blank lines) and exits 1. A header's name and value are trimmed of spaces and tabs only (`trim()` used to drop a trailing vertical tab or U+2028, and a no-break space that belonged to the value), and the value is then limited to the characters HTTP allows (tab, visible ASCII, space and 0x80–0xFF), so a control character is refused before any request. A line of `AFD_HEADERS` is blank only when it holds nothing but spaces and tabs. `-H` is now checked when the command runs rather than while Commander parses the command line: by `requireClient` for a server, before `call --module` loads its module, and before `scenario run` looks for scenarios.

- [#1518](https://github.com/lushly-dev/afd/pull/1518) [`e96c2f0`](https://github.com/lushly-dev/afd/commit/e96c2f0022745190659d9ef1eff4e024b69ce5ae) Thanks [@Falkicon](https://github.com/Falkicon)! - `afd validate --surface` says "Commands listed with afd-discover and afd-detail" only when discovery found commands the listing did not show, now that every tool strategy lists `afd-discover` ([#533](https://github.com/lushly-dev/afd/issues/533)).

- [#1813](https://github.com/lushly-dev/afd/pull/1813) [`902e5ee`](https://github.com/lushly-dev/afd/commit/902e5ee2cb711bc9f45bf4ffa1b74dc248a0d1eb) Thanks [@Falkicon](https://github.com/Falkicon)! - Fix P0/P1 security, reliability, and Windows compatibility bugs across TypeScript AFD packages:

  - Fail closed with `TOKEN_EXPIRED` in `createAuthMiddleware` when `afd-server`-branded credentials expire instead of falling through to the local `AuthAdapter` session, and propagate admission clock skew on the brand ([#1701](https://github.com/lushly-dev/afd/issues/1701)).
  - Enforce `requiredScopes` on `GET /sse` and post-routing on `resources/*` and `skills/*` handlers ([#1702](https://github.com/lushly-dev/afd/issues/1702)).
  - Guard `handler.admit()` and `handler.preDispatchCheck().decide()` against protocol-relative and malformed `req.url` values ([#1703](https://github.com/lushly-dev/afd/issues/1703)).
  - Bound `$input`/variable expansion nodes, characters, and combined nesting depth in `resolveVariables()` and map limit violations to `VALIDATION_ERROR` in `executePipeline()` ([#1704](https://github.com/lushly-dev/afd/issues/1704)).
  - Defer `FileJournalSink.lastSeq` assignment until `appendFile()` succeeds so failed first appends preserve unterminated/torn tail recovery ([#1705](https://github.com/lushly-dev/afd/issues/1705)).
  - Translate MCP SDK `SdkHttpError` into `HttpStatusError` in `McpClient.request()` so `call()`, `batch()`, and `pipe()` classify HTTP 4xx/5xx responses accurately ([#1706](https://github.com/lushly-dev/afd/issues/1706)).
  - Frame `PipelineResult` `isError` from step failures in `DirectTransport` on tool-surface registries ([#1707](https://github.com/lushly-dev/afd/issues/1707)).
  - Use `cwd` and normalized separators in `findScenarioFiles()` so `afd scenario run`/`validate` work on Windows and directories with glob metacharacters ([#1708](https://github.com/lushly-dev/afd/issues/1708)).

- [#1005](https://github.com/lushly-dev/afd/pull/1005) [`4eadf72`](https://github.com/lushly-dev/afd/commit/4eadf727a0a8c5ce930f7462228ad417f2bd83e6) Thanks [@Falkicon](https://github.com/Falkicon)! - `afd scenario run` and afd-testing's `TerminalReporter` color human output only when it goes to a terminal, so piped or redirected output carries no ANSI codes ([#909](https://github.com/lushly-dev/afd/issues/909)). `NO_COLOR` or `TERM=dumb` turns color off, and `FORCE_COLOR` turns it on, or off with `0` or `false`, as chalk reads it; set `FORCE_COLOR=1` to color a pipe. `--no-color` and an explicit `colors` option still win.
- Updated dependencies [[`5962565`](https://github.com/lushly-dev/afd/commit/5962565062f2f34331f4c5e1f14b132700736959), [`274fcca`](https://github.com/lushly-dev/afd/commit/274fcca21fdeebb344a19873cea5b37a41cf80ff), [`709e64f`](https://github.com/lushly-dev/afd/commit/709e64f88733aa9879d007efe5654733f3dbd840), [`ea0cd02`](https://github.com/lushly-dev/afd/commit/ea0cd0276bc784c31f9bf923a7c67a97a06cf3dd), [`010b87a`](https://github.com/lushly-dev/afd/commit/010b87a94b39c9ae25985fdb83b3c1aec0825780), [`d676427`](https://github.com/lushly-dev/afd/commit/d6764276fdabede07f7f9eaf33785e046829a7d4), [`67ca558`](https://github.com/lushly-dev/afd/commit/67ca558ab822145a3ec2f5403b4dc94e1425cc4d), [`8c3425d`](https://github.com/lushly-dev/afd/commit/8c3425d880a4894255264a742dc57f447e6fef49), [`f1b4e51`](https://github.com/lushly-dev/afd/commit/f1b4e51fe863dcd3ba8dab509b9e9a1af390b4ce), [`8f58c33`](https://github.com/lushly-dev/afd/commit/8f58c33e2639aeebff0081921637548e9e73d12b), [`e2766fc`](https://github.com/lushly-dev/afd/commit/e2766fc2769b331bf18f6d0233b1c56f31e9bffa), [`eb33657`](https://github.com/lushly-dev/afd/commit/eb33657896346ece72368a362ded232abae08e36), [`0928fc9`](https://github.com/lushly-dev/afd/commit/0928fc99fa557b4e5dc5b52f25e560c096a2a61a), [`902e5ee`](https://github.com/lushly-dev/afd/commit/902e5ee2cb711bc9f45bf4ffa1b74dc248a0d1eb), [`bb6a71b`](https://github.com/lushly-dev/afd/commit/bb6a71b4b37084b94d52d90c659358afac9389fc), [`68b0024`](https://github.com/lushly-dev/afd/commit/68b002499c6ccd9194f48e77d5e0046fd8a1b377), [`dcabc87`](https://github.com/lushly-dev/afd/commit/dcabc87a4384dc6229608837f1fcdb1dc502773f), [`7ab1d60`](https://github.com/lushly-dev/afd/commit/7ab1d60a5cdfc6f2b0bc97c59cf6bdd0e966dd83), [`eb45732`](https://github.com/lushly-dev/afd/commit/eb4573252a377e92bcef3ffa7de3e7c38696c876), [`67bfdaa`](https://github.com/lushly-dev/afd/commit/67bfdaaef1cd56f30531c66597c950cfb8127eb1), [`7aacc49`](https://github.com/lushly-dev/afd/commit/7aacc498709944a0eef463ef3a10ba7930ce7184), [`c6e2586`](https://github.com/lushly-dev/afd/commit/c6e2586e9253f42fcf5c0f98ee369859791cc2de), [`4eadf72`](https://github.com/lushly-dev/afd/commit/4eadf727a0a8c5ce930f7462228ad417f2bd83e6), [`e28d562`](https://github.com/lushly-dev/afd/commit/e28d56294dc9f917e4e2a8e91c76baeb8fd67e1c), [`4da865f`](https://github.com/lushly-dev/afd/commit/4da865ffd7b7d7717e77b7ab83b9101b11ed8019), [`93fe92c`](https://github.com/lushly-dev/afd/commit/93fe92ccbab0660bc4e51bf78004ad0890d55418), [`c9c03be`](https://github.com/lushly-dev/afd/commit/c9c03befb0576648fcabd1ffd29717f41c0293d1), [`29d5a2f`](https://github.com/lushly-dev/afd/commit/29d5a2fa7721f1491dd923633abbbc67e9e08d95), [`9298052`](https://github.com/lushly-dev/afd/commit/9298052861aa917fa858cedd8f6f782cb20e6381), [`e96c2f0`](https://github.com/lushly-dev/afd/commit/e96c2f0022745190659d9ef1eff4e024b69ce5ae), [`641faba`](https://github.com/lushly-dev/afd/commit/641fabaa659ff9fd5eca6e2229e4eb404bd341de), [`619909a`](https://github.com/lushly-dev/afd/commit/619909adbb14f7bb3115ce4e6c6ee485676d069e), [`9c3f9f2`](https://github.com/lushly-dev/afd/commit/9c3f9f24c59c50dcd81298545f133825af2c2554), [`076b364`](https://github.com/lushly-dev/afd/commit/076b3643552fe7bac71b81f78843dc5a973f8772)]:
  - @lushly-dev/afd-server@2.5.0
  - @lushly-dev/afd-core@2.5.0
  - @lushly-dev/afd-client@2.5.0
  - @lushly-dev/afd-testing@2.5.0

## 2.4.0

### Patch Changes

- [#920](https://github.com/lushly-dev/afd/pull/920) [`5961e81`](https://github.com/lushly-dev/afd/commit/5961e81d1f4deece28360842d32a024a1cc56688) Thanks [@Falkicon](https://github.com/Falkicon)! - `@lushly-dev/afd-cli` moves its runtime dependencies to their current majors: `commander` 15, `chalk` 6, `conf` 16, `glob` 14 and `ora` 10. Each requires Node 22 or later (`commander` 22.12.0), which the CLI already requires, and none changes a command, flag or output. The saved configuration stays at the same path, so existing connections carry over. `setConfig()` no longer accepts `undefined` as a value in its types; Conf already threw on it at runtime, and `deleteConfig()` clears a value.
- Updated dependencies [[`eba33ef`](https://github.com/lushly-dev/afd/commit/eba33efa826865dabd1770941f61e1f9e86ce544), [`7aebc3f`](https://github.com/lushly-dev/afd/commit/7aebc3f5dd9cdb730f34af0d8c2620fdc1324663)]:
  - @lushly-dev/afd-server@2.4.0
  - @lushly-dev/afd-client@2.4.0
  - @lushly-dev/afd-core@2.4.0
  - @lushly-dev/afd-testing@2.4.0

## 2.3.0

### Minor Changes

- [#556](https://github.com/lushly-dev/afd/pull/556) [`0d9720a`](https://github.com/lushly-dev/afd/commit/0d9720a152313e5fdee4a19fde78da70f4d05d6f) Thanks [@Falkicon](https://github.com/Falkicon)! - Add the `hybrid` tool strategy ([`spec/tool-strategies.md`](https://github.com/lushly-dev/afd/blob/main/spec/tool-strategies.md#hybrid)).

  `createMcpServer` and `createMcpHandler` take `toolStrategy: 'hybrid'` with `firstClassTools`, an ordered list of at most 8 commands. `tools/list` is the five meta-tools (`afd-discover`, `afd-detail`, `afd-call`, `afd-batch`, `afd-pipe`), then the `afd-context-*` tools when `contexts` are configured, then the first-class commands as individual tools. The list never varies by the active context, so `ttlMs` keeps its 300,000 default under `contexts`; a first-class command called outside its context answers `COMMAND_NOT_IN_CONTEXT`. Server creation throws, naming the entry, for an entry that is unregistered, not MCP-exposed, a meta-tool or context tool, repeated or beyond the cap, and for `firstClassTools` with any other strategy. Commands outside the set run by name and through `afd-call`, `afd-batch` and `afd-pipe`.

  `afd-help` now reports `toolStrategy` on every strategy and, on hybrid servers, `firstClassTools` and `firstClass: true`. The server also exports `ToolStrategy` and `MAX_FIRST_CLASS_TOOLS`.

  `afd validate --surface` completes a hybrid listing with `afd-discover` and `afd-detail`, and warns about a first-class command that declares `contexts`.

### Patch Changes

- Updated dependencies [[`dc3e085`](https://github.com/lushly-dev/afd/commit/dc3e085a51e2a8a2e1b8b693f1ed1de69d949d65), [`5917cf5`](https://github.com/lushly-dev/afd/commit/5917cf5625b316c5c67ab5941321267d1de7f01d), [`6c2390e`](https://github.com/lushly-dev/afd/commit/6c2390e33b45a4df11c47f8f9fc7daa9c80a4891), [`8e2e46f`](https://github.com/lushly-dev/afd/commit/8e2e46f4283d7c9fb3cafbfd0006efbe09495c42), [`8f8f94b`](https://github.com/lushly-dev/afd/commit/8f8f94b412f4304e61d0a15d7e65ffcbab4c95b9), [`5f11192`](https://github.com/lushly-dev/afd/commit/5f111922eee6240e116cbb267bc4d410ba2f2743), [`560c603`](https://github.com/lushly-dev/afd/commit/560c6033cc32d1b2b6f18e3329c057466175b4c7), [`2ab549a`](https://github.com/lushly-dev/afd/commit/2ab549a40614f998c9004fe8a103c62e8a8597c2), [`43c6fc7`](https://github.com/lushly-dev/afd/commit/43c6fc79e71c17eae2ed3286b1756f6543b4694d), [`0d9720a`](https://github.com/lushly-dev/afd/commit/0d9720a152313e5fdee4a19fde78da70f4d05d6f), [`0c9192f`](https://github.com/lushly-dev/afd/commit/0c9192feaa7db53cb57f9be72041e784eed09007), [`c80a9b4`](https://github.com/lushly-dev/afd/commit/c80a9b4dc9078f408876ab0250d8d82c40653dc2), [`550bf0c`](https://github.com/lushly-dev/afd/commit/550bf0ce016c00ad8b67ad62799444ec4e79fe78), [`13c2a8f`](https://github.com/lushly-dev/afd/commit/13c2a8f4294518e4f9b2587206f82a88700a2303), [`0e8fbcf`](https://github.com/lushly-dev/afd/commit/0e8fbcffc9838e7f90817fdf65bf57562e201b31), [`c329e9d`](https://github.com/lushly-dev/afd/commit/c329e9d15c60b14bc874ad6e08b6d4fe5ec2d4e2), [`280f65f`](https://github.com/lushly-dev/afd/commit/280f65f4a488139eb7f80d2e5347d3a16f9b9957), [`7ae2bc2`](https://github.com/lushly-dev/afd/commit/7ae2bc2c08932c3fe074dd3620b53b34326cb291)]:
  - @lushly-dev/afd-core@2.3.0
  - @lushly-dev/afd-client@2.3.0
  - @lushly-dev/afd-server@2.3.0
  - @lushly-dev/afd-testing@2.3.0

## 2.2.1

### Patch Changes

- [#479](https://github.com/lushly-dev/afd/pull/479) [`2f90983`](https://github.com/lushly-dev/afd/commit/2f90983dfc41d3b302d0254a02e38b1c297b4b1e) Thanks [@Falkicon](https://github.com/Falkicon)! - Keep DirectClient approval credentials in a private exchange instead of returning them to the gated caller. Public call, pipe and DirectRegistry contexts discard caller-supplied approval evidence; only an affirmative trusted hook enables one verified retry. Preserve in-process CLI approval through the same exchange.

  Use matching client, core and server versions. Applications that submitted approval tokens directly through createDirectRegistry must migrate to DirectClient's onApprovalNeeded hook. Custom registries must support the private exchange; legacy token-in-result failures remain held and are returned without their token.

- Updated dependencies [[`2f90983`](https://github.com/lushly-dev/afd/commit/2f90983dfc41d3b302d0254a02e38b1c297b4b1e)]:
  - @lushly-dev/afd-core@2.2.1
  - @lushly-dev/afd-client@2.2.1
  - @lushly-dev/afd-server@2.2.1
  - @lushly-dev/afd-testing@2.2.1

## 2.2.0

### Minor Changes

- [#432](https://github.com/lushly-dev/afd/pull/432) [`03e4c37`](https://github.com/lushly-dev/afd/commit/03e4c374618d5e9ebe05af96c712d5aa2b7dbef0) Thanks [@Falkicon](https://github.com/Falkicon)! - Pre-execution approvals ([#272](https://github.com/lushly-dev/afd/issues/272)): a command can be held for a human's sign-off before its handler runs.

  - `@lushly-dev/afd-core`: `CommandDefinition` gains `approval` (`'required'`, `'not-required'` or a function of the validated input and context; `ApprovalPolicy`, `ApprovalDecision`), and `CommandContext` gains `approval`, the approval token. `ErrorCodes.APPROVAL_REQUIRED` joins the shared catalog (45 codes). Tool `_meta` reports `approval` as `'required'`, `'not-required'` or `'conditional'` (a function; `approvalMode()`).
  - `@lushly-dev/afd-server`: `defineCommand` accepts `approval` and keeps it through `toCommandDefinition()`; afd-detail and afd-docs report it. New `createApprovalMiddleware({ secret, commands })` returns `APPROVAL_REQUIRED` before the handler when a call needs approval and `context.approval` holds no valid token. `details` carries `approvalToken`, `expiresAt`, `summary` and, for a rejected token, `reason`. Tokens are HMAC-SHA256-signed with an app-supplied secret (required, at least 32 bytes, rotatable), bound to the command, the canonical validated input and the actor, short-lived (5 minutes by default) and single-use by default (`replay: 'within-ttl'` to allow reuse; `nonceStore` for several instances). Options `summarize`, `includeToken`, `onApprovalRequired` and `clock`.
  - `@lushly-dev/afd-cli`: `afd validate` warns (`MISSING_APPROVAL_POLICY`) about `mutation` or `destructive` tools, and grouped-tool actions, whose `_meta` declares no approval policy.

- [#446](https://github.com/lushly-dev/afd/pull/446) [`99fa015`](https://github.com/lushly-dev/afd/commit/99fa01517754c8b123cdca535f58cdf0a77977d9) Thanks [@Falkicon](https://github.com/Falkicon)! - `afd call` approval flow ([#417](https://github.com/lushly-dev/afd/issues/417)). New `--module <path>` (with `--export`) runs a call in-process on the registry a module exports. When such a call fails with `APPROVAL_REQUIRED`, the CLI prints the summary and expiry, asks `Approve? [y/N]` on a terminal, and on yes retries the same command and input with the server's `details.approvalToken` as `context.approval`. `--approve` approves without asking, once, and only with a token the server returned for this call; the CLI never makes one. With no terminal and no `--approve`, the `APPROVAL_REQUIRED` result is printed unchanged with exit code 1. Over MCP the CLI cannot deliver approval evidence (tool arguments never carry it and MCP has no trusted channel yet), so `--approve` is rejected there and the result is returned unchanged.

- [#438](https://github.com/lushly-dev/afd/pull/438) [`439cd60`](https://github.com/lushly-dev/afd/commit/439cd6015542bd3be405728140506cd14aba1611) Thanks [@Falkicon](https://github.com/Falkicon)! - Add `afd replay <file> --module <path>` ([#423](https://github.com/lushly-dev/afd/issues/423)): replay a JSON Lines command journal against a fresh in-process registry with `replayJournal` and print each entry as `same`, `different` (with the changed paths) or `error`. Exits 1 on any divergence and 2 when the journal or module cannot be loaded, so it works as a CI regression check. Options: `--export`, `--ignore`, `--seed`, `--stop-on-divergence`, `--from`/`--to`, `--format json` and `--verbose`. The journal is bounded (64 MiB file, `--max-line-bytes` 1 MiB, `--max-entries` 10,000) before parsing. Replay over MCP is not supported, because a remote server cannot be given the recorded clock and random values. `@lushly-dev/afd-server` is now a runtime dependency of the CLI.

- [#392](https://github.com/lushly-dev/afd/pull/392) [`cf7fc58`](https://github.com/lushly-dev/afd/commit/cf7fc58dddd8b7005b50cd3a038e49849351eb63) Thanks [@Falkicon](https://github.com/Falkicon)! - Talk MCP 2026-07-28 from the client, CLI and testing tools.

  - `@lushly-dev/afd-client`: new `streamable-http` transport, built on the official MCP TypeScript SDK v2 client. It speaks MCP 2026-07-28 when the server offers it and falls back to the 2025 `initialize` handshake, so `McpClient` now talks to an AFD server's `/mcp` endpoint, the Python and Rust AFD servers, and any official MCP SDK server. It is the default for URLs that do not end in `/sse`; `protocolMode: 'auto' | 'legacy' | 'modern'` controls negotiation. `stream()` on a `/mcp` URL uses the sibling `/stream` path. The `sse` and `http` transports are deprecated and removed in 3.0.
  - `@lushly-dev/afd-cli`: `--transport` accepts `streamable-http`, and `connect`, `call --connect`, `shell` and `scenario run` infer the transport from the URL (`sse` for `/sse`, `http` for `/message`, `streamable-http` otherwise) instead of defaulting to `sse` or `http`.
  - `@lushly-dev/afd-testing`: the mock MCP servers are dual-era. `initialize` echoes a supported requested version (the newest legacy revision otherwise, instead of always `2024-11-05`), and requests carrying MCP 2026-07-28 `_meta` get `server/discover`, `resultType`, `serverInfo`, cache fields and `-32022` for unsupported versions.

- [#435](https://github.com/lushly-dev/afd/pull/435) [`0e66fdb`](https://github.com/lushly-dev/afd/commit/0e66fdb5e666f7c36037a4d126374161f563807f) Thanks [@Falkicon](https://github.com/Falkicon)! - Enforce `confirmPrompt` (`spec/command-metadata.md`, "Confirmations").

  - **Server:** `createMcpServer` and `createMcpHandler` take `confirmations` (`'off'` by default, `'enforce'` or `'require-human'`) and `confirmationKey`. A call that reaches a command with `confirmPrompt` runs only after the user accepts an MCP elicitation, through an `input_required` result on `/mcp` or a server-side elicitation on a 2025 stdio connection. Under `'enforce'` the caller can instead acknowledge: `confirm: true` on the tool, `afd-call` or a grouped tool, `confirm: [names]` on `afd-batch` and `afd-pipe`, `_meta["dev.afd/confirm"]`, or the `Afd-Confirm` header on `/rpc`, `/batch` and `/stream`. Otherwise the call fails with `CONFIRMATION_REQUIRED` or `CONFIRMATION_DECLINED` before the handler runs. Gated tools advertise the optional `confirm` argument.
  - **Client:** `McpClient` takes `onElicitation` to answer servers' form elicitations on the `streamable-http` transport. Without it, an `input_required` result becomes an `INPUT_REQUIRED` failure carrying the server's `inputRequests`.
  - **CLI:** at a terminal, the CLI asks a server's yes/no elicitation (`[y/N]`) on stderr; otherwise it declares no elicitation, so the server's error explains how to acknowledge.

### Patch Changes

- Updated dependencies [[`03e4c37`](https://github.com/lushly-dev/afd/commit/03e4c374618d5e9ebe05af96c712d5aa2b7dbef0), [`51f6f73`](https://github.com/lushly-dev/afd/commit/51f6f737cefcc5f4b818e40b39dc675811a81a60), [`f152bb9`](https://github.com/lushly-dev/afd/commit/f152bb93c62a3fe06162705b37abcd0ddfc29fc9), [`9b79b8e`](https://github.com/lushly-dev/afd/commit/9b79b8eac07b10080a0f3b411e79ffffc56219cd), [`50e17b6`](https://github.com/lushly-dev/afd/commit/50e17b60e3334b8d8ae314719e417002aa35bfd3), [`99fa015`](https://github.com/lushly-dev/afd/commit/99fa01517754c8b123cdca535f58cdf0a77977d9), [`cf7fc58`](https://github.com/lushly-dev/afd/commit/cf7fc58dddd8b7005b50cd3a038e49849351eb63), [`2e10d29`](https://github.com/lushly-dev/afd/commit/2e10d299627da1286b14052d7ec073ba8d652f3d), [`d225fee`](https://github.com/lushly-dev/afd/commit/d225fee04831ce8c4404ce2f322a67b639efb1cd), [`a73a6b9`](https://github.com/lushly-dev/afd/commit/a73a6b9399154796b15c1a3d8359d755b3c7a761), [`0e66fdb`](https://github.com/lushly-dev/afd/commit/0e66fdb5e666f7c36037a4d126374161f563807f), [`ac87f87`](https://github.com/lushly-dev/afd/commit/ac87f879217c1af4f4536eeaf8f7e6613f47eea4)]:
  - @lushly-dev/afd-core@2.2.0
  - @lushly-dev/afd-server@2.2.0
  - @lushly-dev/afd-client@2.2.0
  - @lushly-dev/afd-testing@2.2.0

## 2.1.0

### Minor Changes

- [#308](https://github.com/lushly-dev/afd/pull/308) [`b38a9b8`](https://github.com/lushly-dev/afd/commit/b38a9b880058fa5f310005c96593e8ecab107e95) Thanks [@Falkicon](https://github.com/Falkicon)! - Commands carry `destructive`, `confirmPrompt` and `undoable` in both definitions, and every surface reports them consistently ([#275](https://github.com/lushly-dev/afd/issues/275)). The canonical field list is in `spec/command-metadata.md`.

  - `@lushly-dev/afd-core`: `CommandDefinition` gains `destructive` and `confirmPrompt`, which only the Zod definitions had. `McpToolCommandMeta` gains `undoable`.
  - `@lushly-dev/afd-server`: `defineCommand` accepts `undoable`, and `toCommandDefinition()` now keeps `destructive`, `confirmPrompt` and `undoable` instead of dropping the first two. `undoable` is reported in the tool `_meta` (and in each grouped `_meta.actions` entry) when set, like `destructive`. It is also reported by `afd-detail`, `afd-help` with `format: 'full'` and `DirectRegistry.listCommands()`. `afd-help` full also reports `destructive`. `afd-docs` documents all three.
  - `@lushly-dev/afd-cli`: `afd tools` marks tools whose `_meta` sets `destructive` or `undoable`, for example `todo-delete (destructive, undoable)`.
  - `@lushly-dev/afd-client`: `createReconnectingHandoff` falls back to core's `defaultReconnectPolicy` (3 attempts, 1000 ms) when neither the options nor the handoff's `metadata.reconnect` set `maxAttempts` or `backoffMs`. It used to fall back to 5 attempts.

### Patch Changes

- [#367](https://github.com/lushly-dev/afd/pull/367) [`f19257e`](https://github.com/lushly-dev/afd/commit/f19257e404f69061149c5ed51a30a622a4450568) Thanks [@Falkicon](https://github.com/Falkicon)! - Return a failing exit status for unsuccessful streams and validate record IDs consistently in the memory adapter.

- [#292](https://github.com/lushly-dev/afd/pull/292) [`e136261`](https://github.com/lushly-dev/afd/commit/e1362612f12648a0ec6ab0793075f694a0b3e422) Thanks [@Falkicon](https://github.com/Falkicon)! - `afd validate --surface` now validates the server's commands whatever its `toolStrategy`. Against the default `grouped` strategy it used to validate the grouped tools themselves, so a two-command `todo` server failed with a `naming-convention` error for the tool `todo` and reported schema-complexity and missing-category findings for `todo`, `afd-batch`, `afd-pipe`, `afd-call` and `afd-detail`. Now:

  - grouped tools are expanded into one command per `_meta.actions` entry, with that command's name, description, input schema and metadata;
  - lazy servers, which list no command tools, are enumerated with `afd-discover` and `afd-detail`; so are grouped tools that do not list their actions;
  - the tools AFD provides itself (`afd-call`, `afd-batch`, `afd-pipe`, `afd-discover`, `afd-detail`, `afd-help`, `afd-docs`, `afd-schema`, `afd-context-*`) are skipped in every strategy.

  The output says which grouped tools were expanded and which built-in tools were skipped. If discovery fails, the listed tools are validated as before and a warning says why.

  `@lushly-dev/afd-core` exports the built-in names as `AFD_META_TOOL_NAMES`, `AFD_BOOTSTRAP_COMMAND_NAMES`, `AFD_CONTEXT_COMMAND_NAMES`, `AFD_BUILTIN_TOOL_NAMES` and `isAfdBuiltinName()`, which the server now uses for its reserved names. `McpTool['_meta']` now types a grouped tool's `actions`.

- Updated dependencies [[`7277d79`](https://github.com/lushly-dev/afd/commit/7277d79b9c5c999fb0411b1f58909a3e4d721eb3), [`b38a9b8`](https://github.com/lushly-dev/afd/commit/b38a9b880058fa5f310005c96593e8ecab107e95), [`7e56bd0`](https://github.com/lushly-dev/afd/commit/7e56bd09a8ee50ec4e1a72f5a8d337eddb4d9b98), [`f19257e`](https://github.com/lushly-dev/afd/commit/f19257e404f69061149c5ed51a30a622a4450568), [`f19257e`](https://github.com/lushly-dev/afd/commit/f19257e404f69061149c5ed51a30a622a4450568), [`e136261`](https://github.com/lushly-dev/afd/commit/e1362612f12648a0ec6ab0793075f694a0b3e422)]:
  - @lushly-dev/afd-core@2.1.0
  - @lushly-dev/afd-client@2.1.0
  - @lushly-dev/afd-testing@2.1.0

## 2.0.0

### Minor Changes

- [#251](https://github.com/lushly-dev/afd/pull/251) [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a) Thanks [@Falkicon](https://github.com/Falkicon)! - Harden CLI output and credentials, and fix the shell, scenario runner and tool listing.

  - **Security:** text output no longer passes server escape sequences to the terminal. Error messages, suggestions, warnings, reasoning, sources, data strings, tool names and descriptions, stream data, validation and scenario output go through a new `sanitizeForTerminal()`, which strips C0/C1 control characters and ESC sequences (OSC title/hyperlink/clipboard, CSI cursor movement, DCS/APC strings) but keeps newlines and tabs. JSON output is unchanged.
  - **Security:** the config file is written with mode `0600` (an older, wider file is narrowed on the next run). Printed URLs have their userinfo and token-like query parameters (`token`, `key`, `secret`, `auth`, `password`, ...) replaced with `***`, and `afd connect` warns when it saves a URL that carries credentials.
  - **New:** `-H, --header "Name: value"` (repeatable) on `connect`, `status`, `tools`, `call`, `batch`, `stream`, `validate`, `shell` and `scenario run`, plus the `AFD_HEADERS` environment variable (one header per line). Headers are sent on every request, including SSE and `/stream`, and are never saved. A failed connection now names the (redacted) URL and the reason, and suggests `--header`/`AFD_HEADERS`.
  - **New:** `afd scenario run --no-stop-on-failure` runs every scenario; stopping at the first failure stays the default and now also stops on a `partial` scenario. Step progress is attributed to the running scenario instead of the first one that uses the same command name, and scenario files run in sorted path order.
  - **New:** `afd shell --transport`, `--timeout` and `--no-reconnect`. The shell uses the saved transport and timeout (it used the client defaults), infers SSE/HTTP from a `--url`/`connect <url> [sse|http]`, and saves the URL together with its transport, timeout and reconnect choice. `afd connect --no-reconnect` is saved for the shell instead of being ignored.
  - **Behaviour change:** tool arguments (`call`, `stream`, shell) are parsed by one shared parser. The shell splits off only the command name, so whitespace inside JSON strings survives; `key="quoted value"` and `key=["json", "array"]` keep their spaces; and a word without `=` is now an error instead of being dropped silently.
  - **Behaviour change:** shell shorthand (`todo-create {...}`) works for kebab-case names that are in the tool list or look like AFD command names, not only dotted names. `exit` closes the input, lets queued commands finish and disconnects, instead of calling `process.exit`; lines after `exit` are ignored.
  - **Behaviour change:** `afd tools` groups by `_meta.category`, falling back to the kebab-case prefix before the first `-`, and shows full tool names. `--category` matches the same grouping.
  - `--transport` values are validated (`sse`, `http`). The CLI e2e tests rebuild `dist` in a Vitest global setup when it is older than `src`, and fail with a clear message if a workspace package they run on is stale.

### Patch Changes

- [#232](https://github.com/lushly-dev/afd/pull/232) [`389b351`](https://github.com/lushly-dev/afd/commit/389b35181238d23dc6857f7ca3d2398340e009b1) Thanks [@Falkicon](https://github.com/Falkicon)! - Make `afd validate` safe by default and stop CLI commands hanging over SSE.

  - **Behaviour change:** `afd validate` no longer executes tools. By default it checks only the `tools/list` entries: names, descriptions, input schemas, and `_meta.examples`. Pass `--execute` to call tools as before. Even then, tools marked `_meta.mutation: true` or `_meta.destructive: true` are skipped and reported per tool. Each call uses `_meta.examples[0].input` when the server provides one, otherwise `{}`.
  - `connect`, `call`, `status`, `tools`, `batch`, `stream` and `validate` now exit after printing their result over SSE. The CLI disconnects its client when a command finishes, and one-shot commands no longer auto-reconnect. `shell` finishes queued input before it disconnects.
  - `--category` on `validate` and `tools` (and `tools <category>` in `shell`) now matches `_meta.category`. Tools without a category match on the kebab-case `<category>-` name prefix instead of `<category>.`.
  - Confidence and progress bars no longer throw `RangeError` for values outside 0–1.

- [#251](https://github.com/lushly-dev/afd/pull/251) [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a) Thanks [@Falkicon](https://github.com/Falkicon)! - `afd scenario init` writes a sample that the stricter scenario parser accepts: `todo-toggle` instead of the nonexistent `todo-complete`, a numeric `gte` check on `total`, and no unsupported `verify` block.

- Updated dependencies [[`389b351`](https://github.com/lushly-dev/afd/commit/389b35181238d23dc6857f7ca3d2398340e009b1), [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a), [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a), [`77a829c`](https://github.com/lushly-dev/afd/commit/77a829c531edf4ba352bd570da8ea12bed0cb92b), [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a), [`d091ef3`](https://github.com/lushly-dev/afd/commit/d091ef386cbbf141022b805f5382e47fcf94c95c), [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a), [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470), [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a), [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a), [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470), [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a), [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a), [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470), [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470), [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470), [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470), [`77a829c`](https://github.com/lushly-dev/afd/commit/77a829c531edf4ba352bd570da8ea12bed0cb92b), [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a), [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470), [`f943a5c`](https://github.com/lushly-dev/afd/commit/f943a5c55edfe16cc5b5e66ef1ec4948cd8cbdcc), [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470), [`31ab538`](https://github.com/lushly-dev/afd/commit/31ab5388f0e88e59f41b972daedf8c6fe12b0470), [`f8a9d85`](https://github.com/lushly-dev/afd/commit/f8a9d851531bf2c2edea7284f031c68d7b22a455), [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a), [`389b351`](https://github.com/lushly-dev/afd/commit/389b35181238d23dc6857f7ca3d2398340e009b1)]:
  - @lushly-dev/afd-core@2.0.0
  - @lushly-dev/afd-client@2.0.0
  - @lushly-dev/afd-testing@2.0.0

## 1.0.0

### Patch Changes

- Updated dependencies []:
  - @lushly-dev/afd-client@1.0.0
  - @lushly-dev/afd-core@1.0.0
  - @lushly-dev/afd-testing@1.0.0

## 1.0.0

### Minor Changes

- ### Breaking Changes
  - **Node.js 22+ required** — dropped Node 20 support, CI tests on 22.x and 24.x
  - **Zod 4** — upgraded from Zod 3. `zod-to-json-schema` replaced with built-in `z.toJSONSchema()`. `ZodEffects` replaced by `ZodPipe` for transforms. Schema introspection uses `.unwrap()`/`.removeDefault()` instead of `._def.innerType`.
  - **eventsource 4** — named import (`{ EventSource }` instead of default), custom `fetch` option for headers instead of `EventSourceInitDict`. `@types/eventsource` removed (types now bundled).

  ### Other Updates
  - TypeScript target bumped to ES2024
  - All dependencies updated to latest: commander 14, conf 15, glob 13, ora 9, jsdom 28, dotenv 17, vite 8, commitlint 20
  - Replaced custom `scripts/release.mjs` with `@changesets/cli` for versioning and changelogs
  - Removed redundant eslint from React example (biome covers React hooks rules)
  - Refactored `direct.ts` — extracted `unknown-tool.ts` and `direct-validation.ts`
  - Refactored `executor.ts` — extracted `validator.ts`
  - CI now runs `pnpm check` (lefthook quality gate) to prevent local/CI desync

### Patch Changes

- Updated dependencies []:
  - @lushly-dev/afd-core@1.0.0
  - @lushly-dev/afd-client@1.0.0
  - @lushly-dev/afd-testing@1.0.0
