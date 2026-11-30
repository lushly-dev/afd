---
"afd-rust": patch
---

### Changed

- **The `frontmatter` feature reads YAML with `saphyr-parser` 0.4.1**, up from 0.3, and requires 0.4.1: 0.4.0 has only the block-scalar line change below, not the YAML 1.2 fixes. The reader now accepts three forms of valid YAML 1.2 that 0.3 refused as syntax errors: a tab between `:` and a plain scalar (`a:\tb`, `{a:\tb}`), a tab after `?` in a flow mapping, and a plain scalar ending in ` -` inside a flow collection (`[a -]`). A repeated key whose value is a `|` or `>` block scalar is now reported on the line of its `|` or `>` indicator (normally the key's line), not on the scalar's first content line.
