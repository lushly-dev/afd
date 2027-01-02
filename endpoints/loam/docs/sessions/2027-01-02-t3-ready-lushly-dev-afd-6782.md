# Mail keeps unacted choices and drops stale reply-set failures

- Date: 2027-01-02
- Area: phase 5, bus, copilot and mounted servers
- Branch: `t3/ready-lushly-dev-afd-6782` for [#6782](https://github.com/lushly-dev/afd/issues/6782)

`MailReply.change()` now clears the active choice only when the same view and
explicit selection generation (`Changes.selection`) are still on screen, while
`Changes.prune()` preserves pre-dispatch cancellation on refresh without
treating pruned picks as a new explicit choice. `MailReply.startReplySet()`
now suppresses failure notices when the view or visit (`#visit`) has changed.

Point 2 of #6782 (Archive while Screening or Stories is sending an answer)
already passed on `main` at `d506917421fa` after #6734 (`3fa4e00c`) and was
left out. Verified with synthetic data via `@lushly-dev/loam-app-mail` unit
tests, typecheck, token lint, build, pack, and `pnpm check`.
