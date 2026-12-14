---
"afd-python": patch
---

### Fixed

- **Skill frontmatter refuses a byte order mark outside a quoted scalar** ([`spec/mcp-resources.md`](https://github.com/lushly-dev/afd/blob/main/spec/mcp-resources.md), S2, [#4118](https://github.com/lushly-dev/afd/issues/4118)): a literal byte order mark (U+FEFF) is refused anywhere but inside a quoted scalar or at the start of a line outside the document, where it is still dropped. Python kept one after the document's first content, in a key, a plain or block scalar or a comment, as text, a second one at the start of the first content's line, and one in the middle of a comment outside the document, before it, after a `...` line or on a directive line; Rust refuses them, as YAML 1.2 does. A skill whose `SKILL.md` frontmatter holds such a mark now fails its catalog check.
