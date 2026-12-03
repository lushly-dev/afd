# Desktop child environment keeps SystemDrive and ProgramData (#3947)

- Date: 2026-12-03
- Area: phase 6, hosts and distribution (after its exit); phase 5's no-terminal-install amendment
- Pull request: [#3970](https://github.com/lushly-dev/afd/pull/3970), on `lush/loam-3947-child-env-systemdrive`

Fixed [#3947](https://github.com/lushly-dev/afd/issues/3947). `loam-desktop.yml`'s **Desktop on Windows** job
failed after every test passed: the run left an untracked `src-tauri/%SystemDrive%/` folder holding the shell's
cache (`ProgramData/Microsoft/Windows/Caches/*.db`). The stdio-mount job-object tests start PowerShell children
whose `Start-Process` goes through the shell. Neither the mount's clean environment (`mounts.rs`'s `spawn`) nor an
engine's (`plugins_engine.rs`'s `apply_clean_env`) kept `SystemDrive`, so the shell expanded
`%SystemDrive%\ProgramData` literally, as a path relative to the working directory.

Three allow lists now keep `SystemDrive` and `ProgramData` on Windows alone: the mount's (`child_env()`), the
engine's, and `loam`'s discovery of a stdio mount (`stdioEnvKeys()` in `deployment/src/discover-approvals.ts`), which
the review found spawns the same command with a copy of the mount's list. Linux and macOS keep their lists as
before. The phase 6 specification's `mount_open` row spells out the platform minimum, and the amendment's section 5
lists the two variables.

New tests, each failing before the change:

- `stdio_mount_child_keeps_system_drive_and_program_data` (Windows): a stdio mount's PowerShell child reports both
  values and leaves no `%SystemDrive%` folder in its `cwd`;
- `clean_env_keeps_system_drive_and_program_data` (Windows): an engine's environment, through `cmd.exe /u`;
- `child_env_keeps_system_drive_and_program_data_only_on_windows` (every platform) and the deployment package's
  `stdioEnvKeys` case: the two keys on Windows alone.

The pull request widens what a child process inherits by two non-secret system paths. The coordinator asked for it
to wait for the owner's review before it merges.
