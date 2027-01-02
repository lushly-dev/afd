# Preserve trailing blank lines in knowledge-open windows

- Date: 2027-01-01
- Area: knowledge plugin
- Pull request: [Find by branch](https://github.com/lushly-dev/afd/pulls?q=head%3At3%2Fready-lushly-dev-afd-6815), on `t3/ready-lushly-dev-afd-6815`

For [#6815](https://github.com/lushly-dev/afd/issues/6815), `Loaded::lines` in
`endpoints/umbel/plugins/knowledge/src/doc.rs` now strips only a single final CRLF or LF
instead of calling `trim_end_matches(['\n', '\r'])`, preserving requested blank lines at the
end of a `knowledge-open` window so the returned text agrees with the window range and locator.

On January 1, `open_find::windows_preserve_trailing_blank_lines_and_match_locators` failed on
`main` (`3fa4e00c9fce`), then passed after the fix along with `cargo fmt --all --check`,
`cargo clippy --locked -p umbel-plugin-knowledge --all-targets -- -D warnings`,
`cargo test --locked --no-fail-fast -p umbel-plugin-knowledge` (327 passed),
`cargo test --locked -p umbel-first-party --test it -- guide_walk::` (9 passed), and `pnpm check`.
