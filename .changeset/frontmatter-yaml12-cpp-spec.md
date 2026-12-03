---
"afd-spec": patch
---

[`vectors/mcp-resources.json`](./vectors/mcp-resources.json) pins four more of S2's YAML 1.2 rules, which C++ now follows as the other three languages did ([#3644](https://github.com/lushly-dev/afd/issues/3644)). The catalog skill `acme/lint-rules` gains `checks: [? format, lint]`, an explicit key in a flow sequence, and a `steps` value whose second line starts with `- ` as text, so its `SKILL.md` digest and size change. Two `catalogFailures` cases are new: a flow collection and a quoted scalar that continue on a line not indented past their key.
