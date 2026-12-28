# The person page: a sign-in refused as too old was used again

- Date: 2026-12-28
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6353` ([#6353](https://github.com/lushly-dev/afd/issues/6353))

An approval refused because its sign-in was too old told the person to open the link again, but left
that sign-in's cookie, so the link rendered for it and the next approval was refused too. A test
reproduced it on `main` at `b8c75489f`. The refusal now clears that cookie, so the link starts a
fresh sign-in. How old a sign-in may be is unchanged. The rule is A61 of the
[host-review specification](../plugins/ideas/host-review.spec.md).

Verified on 2026-12-28 with `cargo test --locked -p umbel --test it -- person_`, and with the new
test on the base, where it fails. Left as A61 says: two sign-ins to one request can briefly both be
too old and still live, which costs one more refusal.
