# Renaming and completing a task at the same moment keeps both

- Date: 2026-12-25
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-5760`, for [#5760](https://github.com/lushly-dev/afd/issues/5760)

`tasks-rename` and `tasks-complete` read the task before they joined Tasks' write queue, then wrote the whole task back.
When both ran at once, each reported success and the second put back what the first had changed.

- **Both now read the task inside the queue**, as `tasks-add` already did, so the later write starts from the earlier
  one's result. An undo of a rename holds the title that rename replaced, for the same reason.

Verified on 2026-12-25 on Linux by `apps/tasks/test/at-once.test.ts`, which failed before the change, and the rest of
the app's unit suite.
