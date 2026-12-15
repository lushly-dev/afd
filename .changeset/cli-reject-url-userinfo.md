---
"@lushly-dev/afd-cli": patch
---

Reject server URLs carrying embedded userinfo (`http://user:pass@host`) up front as `INVALID_COMMAND_ARGS` with the URL redacted and a suggestion to pass `--header` or `AFD_HEADERS`, before making any network request or writing `config.json` ([#5275](https://github.com/lushly-dev/afd/issues/5275)). Because `fetch` refuses URLs with credentials, previously these URLs failed mid-connect with `CONNECTION_ERROR`. Normal URLs and query-parameter credentials (which warn `URL_CONTAINS_CREDENTIALS`) are unchanged, and `afd status` reports a hand-edited saved URL with userinfo as `INVALID_COMMAND_ARGS` in `data.error` without connecting.
