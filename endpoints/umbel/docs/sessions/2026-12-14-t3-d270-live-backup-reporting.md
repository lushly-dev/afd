# Live backup reporting and `requireQuiet: true` (D270, #4251)

- Date: 2026-12-14
- Area: phase 5, auth and hosted
- Branch: `t3/d270-live-backup-reporting`
- Pull request: [#5204](https://github.com/lushly-dev/afd/pull/5204)

Implements [D270](../decisions.md) and [`live-backup.spec.md`](../live-backup.spec.md) for
[#4251](https://github.com/lushly-dev/afd/issues/4251):

- **Per-process server presence (`store-embedded/src/state/presence.rs`, `windows/src/delete.rs`):**
  Each process holding one or more `SingleServeGuard`s for a `state_dir` maintains one exclusively
  locked `<pid>-<random>.lock` file under `state/locks/serve/`, created via `.tmp` locked before
  rename, swept only by starting servers after their own file is in place, and cleaned up on drop
  (unlink-while-locked on Unix; unlock + `FILE_DISPOSITION_FLAG_POSIX_SEMANTICS` with fallback on
  Windows). `probe_servers` traverses without following symlinks, opens existing regular files
  read-only (`O_NOFOLLOW | O_NONBLOCK`), takes only non-blocking shared locks (never touching
  `single-serve.lock`), and fails closed to `Unknown(reason)`.
- **Copy ordering and ahead trimming (`src/commands/workspace_backup.rs`):** Copies cut C, then
  `shared/limits` and `usage/usage`, then each space's stores, then `shared/person`, `shared/tasks`,
  `shared/nonces`, and last `journal.ahead.jsonl` (truncated at its last newline, dropping outcomes
  past pre-store length `L` so those calls restore unsettled).
- **Unjournaled count and result reporting (`src/commands/backup_live.rs`, `src/archive/backup.rs`,
  `src/commands/store_backup.rs`, `src/commands/workspace_migrate.rs`):** Adds `live` to command
  results only (leaving closed `workspace-backup.v1` and `space-archive.v1` manifests unchanged),
  emits `BACKUP_SERVERS_RUNNING`, `BACKUP_CHANGES_UNJOURNALED`, and `BACKUP_PRESENCE_UNKNOWN`,
  enforces opt-in `requireQuiet: true` with retryable `WORKSPACE_LIVE` (removing any backup
  directory on end failure and used by `workspace migrate` for its pre-migration backup), and
  explicitly refuses `workspace-backup` and `workspace-restore` on shared deployments.
- **Tests:** Covers all nine test groups from `live-backup.spec.md` (`store-embedded` presence
  unit tests for tests 5–6; `tests/it/backup.rs` for tests 1–4 and 6–9, including PostgreSQL 16 +
  SoftHSM2 shared deployment wired into `umbel.yml`'s `backends` job).
