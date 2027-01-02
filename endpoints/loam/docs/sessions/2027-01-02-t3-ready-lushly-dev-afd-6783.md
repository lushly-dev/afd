# Loam Mail Waiting for you preserves closed-view approval outcomes and reopened inbox accepts

- Date: 2027-01-02
- Area: phase 5, bus, copilot and mounted servers
- Branch: `t3/ready-lushly-dev-afd-6783` for [#6783](https://github.com/lushly-dev/afd/issues/6783)

`WaitingView` now stores settled and declined proposal approval outcomes in `#lateOutcome`
when V6 is closed so the result is shown once on the next `open()`. When an in-flight
`acceptSuggestion` moves to Loam's inbox after V6 was reopened, `#markAcceptPending` updates
the reopened suggestion row and disables Accept on sibling suggestions for the same sender
immediately, and `refresh()` clears settled inbox accepts and restores eligible siblings even
if `mail-sender-list` fails.

Verified on 2027-01-02 with `@lushly-dev/loam-app-mail` build, typecheck, `lint:tokens`,
unit tests (including four new regression tests in `waiting-reopen-notification.test.ts`),
`pack`, and `pnpm check`. Downstream `loam-desktop.yml` runs on the pull request.
