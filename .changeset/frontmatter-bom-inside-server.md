---
"@lushly-dev/afd-server": patch
---

Skill frontmatter refuses a byte order mark that starts a line inside the document before its first content, after a `--- ` line or a `%` directive (`spec/mcp-resources.md`, S2, #4082). TypeScript read the first into the next key and accepted the second; Rust, C++ and Python refuse both.
