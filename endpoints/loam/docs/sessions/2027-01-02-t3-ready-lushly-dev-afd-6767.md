# Loam Mail records proposals approved outside Mail for Undo

- Date: 2027-01-02
- Area: phase 5, bus, copilot and mounted servers
- Pull request: on `t3/ready-lushly-dev-afd-6767`, for [#6767](https://github.com/lushly-dev/afd/issues/6767)

A Mail proposal approved in Loam's own question (observed on `Changes.refresh()` via `#ended`)
wrote the "Approved" outcome without adding the operation id to `Changes.last`, so Mail showed
no Undo button.

- **Shared approval predicate in `plugins/mail/app/src/changes.ts`:** extracted
  `isUndoableApproval` and used it across `settle`, `#answered`, and `#ended` so any approved
  non-undo operation without `undoneBy` joins `last` without duplicates, while dismissed, expired,
  still-proposed, unapproved-resume (`state: 'stopped'` with `proposal.approvedAt: null`), undo,
  and already-undone operations add nothing.
- **Dismissal and repeated settlement in `plugins/mail/app/src/changes.ts`:** normalized
  successful `mail-operation-dismiss` responses to `state: 'dismissed'` before `#ended`, added
  an `'info'` outcome for unapproved stopped resumes in `#ended`, and made `settle()` idempotent
  on `this.#settled` so a V6 refresh following `Changes.refresh()` never drops sibling operations
  from `last`.
- **Regression tests in `plugins/mail/app/test/changes-settle-last.test.ts`:** added 6 cases
  covering Loam-approved refresh + Undo (including retryable `WORK_RUNNING`), dismissed/expired/
  approved-undo exclusion, deduplication across pre-existing `last` and racing `offer`/`refresh`,
  V6 + `Changes` refresh ordering, already-undone refresh, and dismissed/expired vs approved
  stopped resumes.

Verified on 2027-01-02 on Linux by `pnpm check`, `@lushly-dev/loam-app-mail` build, typecheck,
token lint, full test suite (167 Vitest files, 1,048 tests, plus scenario-runner tests), and
`loam app pack`; downstream `loam-desktop.yml` checks deferred to the pull request.
