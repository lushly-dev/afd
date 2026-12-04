---
"afd-spec": patch
---

Skill frontmatter refuses a byte order mark that starts a line inside the document before its first content, after a `--- ` line or a directive, as YAML 1.2 forbids it there ([`spec/mcp-resources.md`](https://github.com/lushly-dev/afd/blob/main/spec/mcp-resources.md), S2, [#4082](https://github.com/lushly-dev/afd/issues/4082)). `spec/vectors/mcp-resources.json`'s `catalogFailures` gains a case for each.
