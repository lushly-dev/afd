---
"lushly-botcore": minor
---

### Changed

- The factory gateway's `writer-issue` takes an `instance`, one per session worktree, so two sessions on one machine, which share its session token, no longer take turns on one branch: a session replaces only its own instance's writer, and a second session is refused `WRITER_ACTIVE` with the writer and instance it holds. With `writers.required`, a session's queue push or inbox hand-off made with no writer is refused `WRITER_REQUIRED`. `factory-cell` keeps the instance in `.factory/session-instance` and raises `WRITER_ACTIVE` instead of writing with the machine's token (lushly-dev/afd#4829).
