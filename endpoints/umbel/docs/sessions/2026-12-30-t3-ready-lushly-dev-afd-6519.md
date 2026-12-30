# Restore warnings before workspace migration

- Date: 2026-12-30
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6519` ([#6519](https://github.com/lushly-dev/afd/issues/6519))

`workspace-restore` warns first that a space needs migration, then reports an unused memory key
or a retired index through the same helper as `store-restore`. Until migration, the space has
empty checks and no health verdict.

On 2026-12-30 the extended `a_pre_collapse_workspace_backup_is_restored_then_migrated` test
on `c44cb3834` returned only the migration warning for all three temporary workspaces.
It checks the current index, a retired index and a retired index with keys but no memory.
