# Gmail daily limits during reads and changes

- Date: 2027-01-02
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-6758` for [#6758](https://github.com/lushly-dev/afd/issues/6758)

The shared Gmail request loop reports the daily limit before returning a response to each
operation. Temporary rate limits still use bounded backoff. On 2027-01-02 the mail engine's
`cargo test --locked --test gmail gmail_403` reproduced both failures on `9a5daa4a` and passed
after the fix. The loopback server also confirmed that an ordinary refusal stays a refusal.
