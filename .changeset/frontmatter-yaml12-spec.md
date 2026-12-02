---
"afd-spec": patch
---

[`vectors/mcp-resources.json`](./vectors/mcp-resources.json) pins three more of S2's YAML 1.2 rules, which all four languages now follow ([#3644](https://github.com/lushly-dev/afd/issues/3644)). The catalog skill `acme/lint-rules` gains `when: {?ci: always}`, whose key is `?ci` because `?` is an indicator only before whitespace (Python read it as `ci`), so its `SKILL.md` digest and size change. Two `catalogFailures` cases are new: a tab as a block scalar's indentation (YAML test suite Y79Y/000), and a block scalar header at its parent's indentation, which Python accepted.
