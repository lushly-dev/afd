# Memory hygiene masks GitHub's stateless installation tokens

- Date: 2026-12-04
- Area: the `memory` plugin's `hygiene` pack, and the loam-os example configuration
- Branch: `t3/github-token-format-umbel`

GitHub now issues App installation tokens, Actions' `GITHUB_TOKEN` among them, in a stateless
form: `ghs_` and a JWT, about 520 characters with two dots, underscores and dashes. A classic
token is 40 characters: the prefix, its underscore and 36 alphanumerics. The `github-token`
pattern in `plugins/memory/packs/hygiene/data/secrets.toml` asked for 36 to 255 alphanumerics
after the prefix and a closing `\b`, so the underscore after the token's app id ended it and
nothing matched. A memory write holding a bare stateless token stored it whole. In a remote URL
(`https://x-access-token:<token>@...`) the later `credential-assignment` rule masked it, and
took the host and path with it.

The pattern now has a branch of its own for the stateless form, which asks for the two dots and
has no upper bound; the classic branch is unchanged. Widening the classic branch to dots and
dashes instead would have masked names such as `ghp_build-and-release-notes`, which a review
caught. A space that overrides the pack whole keeps its own pattern and should take the same
branch. `a_stateless_installation_token_is_masked_whole` and
`a_name_with_a_token_prefix_and_no_dots_is_kept` in `plugins/memory/src/hygiene.rs` cover it;
the first fails on the old pack.

The loam-os example configuration (`endpoints/loam-os/examples/umbel.toml`) took the same
branch as a `secret_patterns` entry of its own, written with `[.]` so the TOML string needs no
escape. `the_example_refuses_a_stateless_installation_token_and_not_a_name_like_one` in
`endpoints/loam-os/tests/it/host_status.rs` reads the example's patterns and fails without that
entry.

The Botcore factory gateway's patterns had the same gap and are fixed in their own pull
request, on branch `t3/github-app-token-format-compat`.
