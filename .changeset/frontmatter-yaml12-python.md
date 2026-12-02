---
"afd-python": patch
---

### Fixed

- **Skill frontmatter is read as YAML 1.2 where PyYAML follows YAML 1.1 or is lenient** ([#3644](https://github.com/lushly-dev/afd/issues/3644), `spec/mcp-resources.md`, S2), as Rust and TypeScript read it.
  - **Now refused:** a flow collection's line (`a: {` then `x: 2}`), a quoted scalar's line (`h: 'i` then `j'`) or a block scalar's header (`a:` then `|`) that is not indented past the block it is in; a block scalar's leading empty line with more spaces than its content; and a comment with no whitespace between it and the value before it (`a: []#x`; `a: x#y` is still the text `x#y`). A line that closes the outermost flow collection may still sit at its block's indentation.
  - **Now accepted:** in a flow collection, `?` and `:` are indicators only where YAML 1.2 has them, so `{?name: v}` has the key `?name` (it was read as `name`) and `[x?y, :z]` is two strings; and a key in a flow mapping may run over lines.
  - **Now read as text:** U+0085, U+2028 and U+2029, which YAML 1.1 takes for line breaks.
  - **Errors:** an escape past U+10FFFF (`"\U00110000"`) is a `FrontmatterError`, so a catalog names the skill; it was a `ValueError`.
  - **Known difference:** where Rust and TypeScript each refuse an input for a different reason, Python may accept it. For example, `{a:[],x: ?y` then `#` then `}` was refused and is now read: Rust refuses `:[`, and TypeScript the comment.
