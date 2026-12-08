# Processes on one workspace share the store lock timeout

- Date: 2026-12-08
- Area: phase 6, backends
- Pull request: [#4665](https://github.com/lushly-dev/afd/pull/4665), on `t3/umbel-lock-timeout-doc-4578`

[#4578](https://github.com/lushly-dev/afd/issues/4578) found that on Windows, since #4520, a step that deletes a
store's files can answer `Busy` beside another process whose idle time (500 ms, or a quarter of its own timeout if
less) is longer than the deleting process's `store.lock_timeout_ms`. The
owner chose the issue's third option on 2026-12-07: document that processes on one workspace share the timeout, and
change no code. This session records that as [D246](../decisions.md), adds the rule to the `[store]` key in the
[phase 2 specification](../phases/2-knowledge/spec.md#41-umbeltoml-version-3-d52), and marks the follow-up row of
2026-12-07 decided. `store-embedded/src/idle.rs` already states the assumption in its module documentation.

Documents only, so nothing was built. On 2026-12-08 `node scripts/check-doc-lines.mjs` and
`node scripts/check-doc-links.mjs` passed, and `pnpm verify --list` named no suite for these files.
