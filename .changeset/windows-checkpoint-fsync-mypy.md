---
"lushly-botcore": patch
---

### Fixed

- **`recovery_checkpoint._sync`** now resolves `os.O_DIRECTORY` via `getattr(os, "O_DIRECTORY", 0)`, matching `lock.fsync_dir`, so `mypy src` passes on Windows while preserving POSIX directory fsync and Windows no-op behavior (#5219).
