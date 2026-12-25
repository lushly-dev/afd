# Tasks changes only tasks

- Date: 2026-12-25
- Area: every other area
- Pull request: on `t3/tasks-private-followup`

`tasks-rename` and `tasks-complete` took any key in the app's store, so `next`, the key of the counter that numbers
tasks, was overwritten with a task's fields and the next added task got a broken id.

- **A key that does not start with `t-` is now refused** with `TASK_NOT_FOUND`, and nothing is written. A key that only
  another project's store holds still answers `SCOPE_MISMATCH`, from the kernel, before the app is called.

Verified on 2026-12-25 on Linux by a case in `apps/tasks/test/app.test.ts`, which failed before the change, and the
rest of the app's unit suite.
