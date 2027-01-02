# Mail sync continues past a message without headers

- Date: 2027-01-02
- Area: every other area
- Pull request: `t3/ready-lushly-dev-afd-6775` for [#6775](https://github.com/lushly-dev/afd/issues/6775)

When the store cannot create a message because it has no headers, sync retries the batch one
message at a time and counts the rejected message as set aside. The scripted IMAP tests in
`cargo test --locked --test sync header_batch_` cover the other messages, mail arriving on the
next pass and a database failure that must still stop the account.
