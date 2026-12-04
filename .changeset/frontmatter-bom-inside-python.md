---
"afd-python": patch
---

### Fixed

- **Skill frontmatter refuses a byte order mark inside the document before its content** ([`spec/mcp-resources.md`](https://github.com/lushly-dev/afd/blob/main/spec/mcp-resources.md), S2, [#4082](https://github.com/lushly-dev/afd/issues/4082)): a mark that starts a line after a `--- ` line, before the first content, is refused with "a byte order mark is not allowed inside a YAML document" instead of being read into the next key, as Rust and C++ refuse it. One after a directive was already refused; it now gives the same reason.
