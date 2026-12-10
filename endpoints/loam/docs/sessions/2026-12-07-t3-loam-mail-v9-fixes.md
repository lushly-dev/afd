# Confirmation list for apps, and Mail V9's follow-ups

- Date: 2026-12-07
- Area: every other area (kernel confirmations; the Mail app's V9)
- Pull request: on `t3/loam-mail-v9-fixes`, stacked on F7k ([#4498](https://github.com/lushly-dev/afd/pull/4498))

[#4358](https://github.com/lushly-dev/afd/issues/4358), D237: the kernel gains `confirmation-list {}`, which gives
the caller the confirmations it raised that still wait for the person (pending, not running), oldest first, with
command, input and expiry, by `confirmation-get`'s ownership rule and person. It is in the app port's callable list
(`apps/port-callable.ts`), `APP_CALLABLE_SHELL_COMMANDS`, `SHELL_COMMAND_NAMES` and the SDK's `ConfirmationsV1.list`.
It is `expose.agent: false`, so the agent interface never has it, and its handler refuses every caller whose bucket
is not an app's (`CALL_NOT_GRANTED`), the person's own palette included; the inbound, hosted and MCP lists do not name
it. The journal keeps each listed input as that command's own entry would (`late/journal-wrappers.ts`), and it is
one of `LATE_WRAPPED_COMMANDS`. Phase 4's 7.2 and 10.2 and `architecture.md` say so. The
Mail app's V9 asks it once when it first opens a set and keeps each waiting part send's question as its own, so after
a reload it offers Cancel and the warning beside Save again.

Verified 2026-12-07: the kernel's whole suite (116 files, 2,347 tests) before the new test; then
`settings/confirmations.test.ts -t 4358`, which fails with the ownership filter, the pending filter, the port's entry
or the refusal of non-app callers taken out, and its journal case (`every shape`), which fails without the redaction;
`sdk` `src/index.test.ts`. The first review (Opus 5.5 high and GPT-6.2 Astra high) found the agent exposure and the
journal's unredacted input, both fixed here. The Mail app's tests are recorded in the Mail status file.

Rebased 2026-12-09 onto `main` after Mail's #4453 copies and the unsaved-writing guard: a recovered question carries the
`createdAt` its held send names, so one for another copy is let go; each running action keeps its own writing
(`replyset-running.ts`), which a review of the merge asked for after a thrown Save could leave the guard waiting. The
decision is D237 (D223 was taken on `main`), and the owner's D238 raises the `late` and `apps` ceilings by this
change's growth, recorded in phase 4's "Amendment for #4358".
