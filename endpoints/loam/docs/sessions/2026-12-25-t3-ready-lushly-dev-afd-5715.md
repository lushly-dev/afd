# A client call whose input cannot be copied answers a failure

- Date: 2026-12-25
- Area: every other area
- Pull request: from `t3/ready-lushly-dev-afd-5715`

In a sandboxed view, or a handler of either kind, `client.call()` with an input that holds a function or another value
that does not copy now answers `VALIDATION_ERROR` with a suggestion. Before, it rejected with a raw `DataCloneError`, so
code that reads `result.success` never ran ([#5715](https://github.com/lushly-dev/afd/issues/5715)). Worker views
already answered this way, and both now share one answer.

The JSON-RPC peer also forgets a request it could not send, and stops listening to its abort signal. A store or publish
request that cannot be sent still rejects, as before.

Verified on 2026-12-25 on Linux by `packages/sdk/src/call-uncloneable.test.ts`, over a real message port and a stand-in
parent window. No browser frame was tried.
