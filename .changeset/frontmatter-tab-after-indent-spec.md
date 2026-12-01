---
"afd-spec": patch
---

The catalog skill `acme/lint-rules` in [`vectors/mcp-resources.json`](./vectors/mcp-resources.json) gains two fields its frontmatter writes after a tab that follows the line's indentation: `owners` (a plain scalar, `"lint-team"`) and `example`, a block scalar whose `|2` header comes after the tab and whose content keeps one leading space (`" keep this line indented\n"`), so its `SKILL.md` digest and size change ([#3644](https://github.com/lushly-dev/afd/issues/3644)). C++ had refused both forms, which S2's YAML 1.2 rule allows and the other three languages accept. The block scalar pins that its indentation counts from the node it belongs to, not from the header's line.
