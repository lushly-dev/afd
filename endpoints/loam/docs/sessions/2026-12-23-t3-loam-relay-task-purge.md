# A deleted account's hosted task rows go with it

- Date: 2026-12-23
- Area: phase 3, identity
- Pull request: from `t3/ready-lushly-dev-afd-5678`, for
  [#5678](https://github.com/lushly-dev/afd/issues/5678)

- **What was wrong.** The hosted relay keeps a row for each task a person starts: their opaque ID, the command and its
  scope. Deleting the account left those rows in the server's store until something pruned them.
- **The purge** (`purgePersonStore`, D184) now deletes every `relay-task` row of the person, whatever its instance or
  state. Other people's rows stay.
- **A task being created during the deletion** leaves no row. The relay reads the account before it writes the row,
  and writes nothing when it is gone. It reads it again after, as it does for an engine's account ID (#5639), and removes the row if
  the deletion ended during the write. If the provider cannot be read, the creation fails as it does when the store
  cannot be written: the relay asks the engine to cancel the task, if there is time left, and the call is
  `502 MOUNT_RESULT_INVALID`.
- **An answer that lands during the deletion** no longer writes the row back. It was removed and put again; it is now an
  update, which the store refuses for a row that is gone.
- **Unchanged:** the 24-hour limit, the engine's own task when an account is deleted, and what a person sees.
- **Checked** by units in `kernel/src/identity/person-lifecycle.test.ts` and `host/src/relay/tasks-account-deleted.test.ts`,
  and on the real host in `host/src/account-lifecycle.test.ts` and `host/src/relay/host-task-account-deleted.test.ts`,
  where the whole deletion runs just before the row's write. Each race test was seen failing without its own part of
  the change.
- **Left.** One narrow case: the deletion ends while the row is being written, and the removal then fails or the server
  stops at that moment. That row stays until it expires and someone next starts a task on that instance. Closing it needs a
  lock shared by the relay and the purge, which is more than this fix. Telling an engine that an account was deleted is
  [#5675](https://github.com/lushly-dev/afd/issues/5675).
