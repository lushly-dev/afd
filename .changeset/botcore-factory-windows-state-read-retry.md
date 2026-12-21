---
"lushly-botcore": patch
---

### Fixed

- **`botcore-factory`'s `StateStore.read()` retries transient Windows `PermissionError` during atomic `state.json` replacement** (lushly-dev/afd#5525). On Windows NTFS, an unlocked `StateStore.read()` (such as a waiting foreman's `lane-wait` pre-check in `foreman.hold`) racing against a concurrent `atomic_write_text` (`os.replace`) could hit a transient `PermissionError` and return `STATE_UNAVAILABLE` instead of retrying to observe `FOREMAN_BUSY` or the released lease. `lock.read_atomic_text` now retries transient Windows `PermissionError` briefly while keeping persistent access denial and non-Windows permission errors failing as `StateError` / `STATE_UNAVAILABLE`.
