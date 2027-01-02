# Mail account removal waits for message changes

- Date: 2027-01-02
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-6778` for [#6778](https://github.com/lushly-dev/afd/issues/6778)

Removing an account returns `WORK_RUNNING` while a call changes its messages. Removal
drops queued changes whose records it deletes and requests a rebuild before the worker
can start a due sync. On January 2 all three regressions failed on `ccc71f5ed` and passed
with the fix in `cargo test --locked --lib --test remove removal_` using synthetic mail.
