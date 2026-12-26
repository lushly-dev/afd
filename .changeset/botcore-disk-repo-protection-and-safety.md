---
"lushly-botcore": patch
---

### Fixed

- **`disk-report`** and **`disk-reclaim`** now keep every registered repository, its worktrees and its shared pnpm stores protected even when `--repo` narrows the run to one repository, refuse relative `..` / `.` paths in `remove_inside`, plan every hard-linked pnpm store rather than only the first, avoid letting a partial strip's directory mtime block later strips in the same worktree, sanitize `..` in tier-2 removal pin refs, skip aged planning and `--unclassified` scans on unverified watched volumes and blocked repositories, resolve symlinks in `mount_point`, and pass `long_path` when scanning subfolders in `newest_mtime` (#6032).
