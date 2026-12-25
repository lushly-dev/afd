# A comment after a value in pack frontmatter is not part of the value

- Date: 2026-12-25
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-5746`, for [#5746](https://github.com/lushly-dev/afd/issues/5746)

`loam pack check` read `name: notes # the folder name` as the whole text, so a description carried its comment into the
pack and a name was refused for its pattern.

- **A comment ends a value.** A `#` after a space or tab starts one. A `#` inside quotes, or with no space before it
  (`C#`), stays.
- **Only a comment may follow a closed quote or bracket.** `"a" b`, which YAML refuses and the reader took as text, is
  now refused. So is a list item with a quoted key (`- "b": c`): YAML allows it, but the reader never supported it and
  took it as text.
- **A line that starts with `#` inside a `|` or `>` block is text.**
- **`|-` and `>-` are read.** The reader already trimmed every block, so they give the same text as `|` and `>`.
- **A comma inside a quoted list element does not split it.**

Left as it was: a `>` block joins every line with a space, where YAML keeps the breaks around blank and further indented
lines, and a `#` inside `[...]` (`[b, c # d]`) stays part of its element, where YAML refuses the line.

Verified on 2026-12-25 on Linux by `packages/deployment/src/pack-frontmatter-comment.test.ts` and the rest of the
package's suite, and by comparing 20,000 generated headers with PyYAML.
