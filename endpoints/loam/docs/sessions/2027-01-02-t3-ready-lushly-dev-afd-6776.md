# Recover a single draft when Mail cannot save the send result

- Date: 2027-01-02
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-6776` for [#6776](https://github.com/lushly-dev/afd/issues/6776)

Mail now leaves the send guard armed when recording acceptance or refusal fails.
It tries to mark the attempt unknown so the person can settle it without restarting Mail.
If the store also rejects that write, startup recovery still applies.

On 2027-01-02 both cases in `cargo test --locked --test send unsaved_` failed on
`ccc71f5ed` and passed with the fix. Each used scripted SMTP and IMAP and a SQLite
trigger. Each showed one SMTP attempt and preserved the command's result.
