# An outline page that holds only reserved files

- Date: 2026-12-25
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-5860` for [#5860](https://github.com/lushly-dev/afd/issues/5860)

`knowledge-outline` over a collection reads at most 1000 entries and then drops the reserved
`index.md` and `log.md` files. When all it read were reserved, `truncatedAt` was null, which reads
as the end, or the caller's own cursor, which repeats the page forever. It is now the last id read,
which the caller can read, so a page can have `count: 0` and still say there is more. Which
documents are listed is unchanged, and so is a page the output budget cut to nothing: it keeps the
caller's cursor. The phase 2 specification (8.5) says so. The tests are in
`plugins/knowledge/tests/it/outline_cursor.rs`.

Verified 2026-12-25 on Linux: three of the four new tests failed on the base source and pass with
the fix (the fourth pins that reserved files after the last document end the outline), and
`cargo test --locked --no-fail-fast -p umbel-plugin-knowledge` passed.
