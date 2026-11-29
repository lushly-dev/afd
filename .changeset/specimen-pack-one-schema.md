---
"@lushly-dev/specimen": patch
---

**`checkPack` reports a map key or a qualified pattern that fails its identifier rule as `IDENTIFIER_INVALID`** ([#1788](https://github.com/lushly-dev/afd/issues/1788)), as the pack format says of every identifier and as Umbel's Rust reader already did. A facet key, setup, gate, target alias, `derivedFrom` statement id or pattern binding that failed its pattern was `SCHEMA_INVALID`, and so was a qualified pattern whose pattern segment ran past 64 characters; a qualified pattern that failed both its pattern and that rule now has one problem, not two. The `pack/*.schema.json` files are written exactly as `packJsonSchemas` returns them (the same schemas, laid out one key and one item a line), and the pack format's new conformance corpus, generated from the Zod schemas, holds every reader of the format to `checkPack`.
