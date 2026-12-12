# Owner decision for Umbel live workspace backups (#4251, D270)

- Date: 2026-12-12
- Area: phase 5, auth and hosted
- Pull request: [#4984](https://github.com/lushly-dev/afd/pull/4984), on `t3/workspace-backup-live-writes`

Recorded the owner's 2026-12-12 decision on [#4251](https://github.com/lushly-dev/afd/issues/4251) (under epic [#4913](https://github.com/lushly-dev/afd/issues/4913)) as [D270](../decisions.md) (amending D214):

- `workspace backup` and `store backup` keep allowing live backups by default, reporting `live` in the command result only (published v1 manifests stay closed, and `ArchiveManifest` enforces `deny_unknown_fields`) alongside warnings, with opt-in `requireQuiet: true` failing with retryable `WORKSPACE_LIVE` when a server is present or unjournaled changes are counted.
- `workspace migrate` (`src/commands/workspace_migrate.rs:226`), which landed after the initial design in `#4836`/`#4869`, passes `requireQuiet: true` when taking its pre-migration backup so the backup refuses if its probes detect a live server or unjournaled writes occur during the copy (operators must still stop older pre-`#4251` servers and keep servers stopped through migration).
- Updated [live-backup.spec.md](../live-backup.spec.md) (approval status, `NotFound` at any of `state/`, `state/locks/`, or `state/locks/serve/` returning `none` so config-only and pre-`locks` workspaces pass strict mode, `workspace migrate` quiet enforcement and Test 1 coverage, `store-check` trace-id/retention qualification, JSON example consistency, unlock-before-close on Unix matching `lock_guards.rs`, and refreshed source/workflow line references verified against `origin/main` at `819893c2e`), [STATUS.md](../STATUS.md), and [first-hosted-install-plan.md](../first-hosted-install-plan.md).
- Re-triaged [#4251](https://github.com/lushly-dev/afd/issues/4251) on GitHub from `status:deferred` + `needs:decision` (assigned to `Falkicon`) to `status:planned`, `execution:integrative` (score 4: scope 2, ambiguity 0, consequence 1, oracle 1), `risk:medium`, unassigned (factory-dispatchable).
- Verified 2026-12-12: `node scripts/issue-labels.mjs check 4251` (0 violations, 0 untriaged), `node scripts/check-doc-lines.mjs`, and `fnm exec --using "$(cat .nvmrc)" -- pnpm verify`.
