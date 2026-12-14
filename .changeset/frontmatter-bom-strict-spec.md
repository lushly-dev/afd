---
"afd-spec": patch
---

Skill frontmatter: a literal byte order mark (U+FEFF) is refused anywhere but inside a quoted scalar or at the start of a line outside the document, where it is still dropped, as YAML 1.2 says ([`spec/mcp-resources.md`](https://github.com/lushly-dev/afd/blob/main/spec/mcp-resources.md), S2, [#4118](https://github.com/lushly-dev/afd/issues/4118)). Before, a mark after the document's first content was refused only by Rust. [`vectors/mcp-resources.json`](./vectors/mcp-resources.json)'s `catalogFailures` gains three cases (a mark that starts a line after the first content, one inside a plain scalar, one inside a block scalar), and the catalog skill `unmarked` holds one in a double-quoted scalar, so its `SKILL.md` digest and size change.
