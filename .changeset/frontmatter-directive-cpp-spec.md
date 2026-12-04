---
"afd-spec": patch
---

[`vectors/mcp-resources.json`](./vectors/mcp-resources.json) pins S2's YAML directives, which C++ now reads as the other three languages did ([#3644](https://github.com/lushly-dev/afd/issues/3644)). The catalog skill `acme/lint-rules` starts its YAML with `%YAML 1.2` and a `--- ` line, so its `SKILL.md` digest and size change. A new `catalogFailures` case refuses a directive with no `--- ` line after it.
