---
"afd-python": patch
---

### Fixed

- **Skill frontmatter follows YAML 1.2's tab rule** ([#3484](https://github.com/lushly-dev/afd/issues/3484), `spec/mcp-resources.md`, S2). PyYAML follows YAML 1.1 and refused every tab between tokens, so `severity:<TAB>error`, `{?<TAB>key: value}`, `note: fix<TAB>every error` and `>-<TAB># comment` failed the catalog where Rust and TypeScript accept them. `parse_frontmatter` now lets a tab separate tokens, follow a line's indentation and sit inside a plain scalar. It still refuses a tab that stands in for indentation, including in a block scalar and in a flow collection's lines, and one before a block mapping key or sequence entry. In flow context, `-` no longer starts a scalar before a flow indicator, so `{? -}` and `[-]` are refused.
- **A repeated key's error names its line**: `the frontmatter repeats the key "a" (line 3)`, the line of `SKILL.md` where the key is.
