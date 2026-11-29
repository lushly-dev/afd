# A connected agent's update when its conditional write matches no row (#3066)

- Date: 2026-11-28
- Area: phase 3, identity
- Pull request: [#3112](https://github.com/lushly-dev/afd/pull/3112), on `lush/loam-connected-agent-no-row-tests`, for [#3066](https://github.com/lushly-dev/afd/issues/3066)

Tests only; no product code changed. #3059 left one path of `POST /loam/connected-agents/update`
that no test drove: its write is conditional on the record as read, and when a disconnect, an
owner's removal or another change lands in between, the write matches no row and the endpoint
reads again to say which. A unit in `identity/src/mcp-identity.test.ts` now lands each of those
three changes between the endpoint's read and its write, by wrapping the provider adapter's
`update` for that one call, and checks the answer: `AGENT_MEMBER_NOT_FOUND` (404),
`AGENT_DISCONNECTED_BY_OWNER` (403) and `AGENT_ACCESS_CHANGED` (409), with the racing change left
standing each time. Seen failing: with the re-read's not-found answer turned into
`AGENT_ACCESS_CHANGED`, the unit fails on its first case.

The review's optional tightening of `web/test/browser/identity/oauth.test.ts` is done too: the
agents tab's Save after an owner's removal (written to the row while the dialog is open) is
refused with the kernel's exact message and focus on `account-heading`, and the disconnected
case now checks its exact message and the heading's id rather than the tag.

Verified on 2026-11-28 on the Windows machine: both files pass alone
(`vitest run src/mcp-identity.test.ts`, 31 tests;
`vitest run --config vitest.browser.config.ts test/browser/identity/oauth.test.ts`, 11 tests).
The `pnpm verify` result is in the pull request.
