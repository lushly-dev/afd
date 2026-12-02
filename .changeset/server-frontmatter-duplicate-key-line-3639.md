---
"@lushly-dev/afd-server": patch
---

**Skill frontmatter names a repeated key and its `SKILL.md` line** ([#3639](https://github.com/lushly-dev/afd/issues/3639)): `parseFrontmatter` now reports `the frontmatter repeats the key "<name>" (line <n>)` counting from the top of `SKILL.md` (including the opening `---`), matching Rust, Python and C++.
