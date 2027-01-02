# Restore Gmail categories when moving from Trash to All Mail

- Date: 2027-01-02
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-6757` for [#6757](https://github.com/lushly-dev/afd/issues/6757)

The Mail store now uses the last ended All Mail observation to find when a message left
its categories. The new All Mail observation already exists when the store restores them.

On January 2, the scripted Gmail test failed on `8641b89a7` because Updates lacked the
message before sync. With the fix, `cargo test --locked --test gmail_changes trash_then_`
passed for both the direct move to All Mail and the route through Spam to Inbox.
