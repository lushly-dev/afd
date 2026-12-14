---
"afd-rust": patch
---

### Fixed

- **`afd::frontmatter::parse` refuses every byte order mark YAML 1.2 forbids** ([`spec/mcp-resources.md`](https://github.com/lushly-dev/afd/blob/main/spec/mcp-resources.md), S2, [#4118](https://github.com/lushly-dev/afd/issues/4118)): `saphyr-parser` dropped one that starts a line inside the document before a comment or nothing, and every one that starts the first content's line. These are now `FrontmatterError::Syntax`, as its other marks inside the document were, and every refused mark gives the reason the other three languages give: "a byte order mark is not allowed in YAML except inside a quoted scalar or at the start of a line outside the document". A mark in a quoted scalar is still text, and one that starts a line outside the document is still dropped.
