---
"afd-spec": patch
---

[`spec/mcp-resources.md`](./mcp-resources.md) R5 specifies resource templates ([#4892](https://github.com/lushly-dev/afd/issues/4892)): a resource provider may declare RFC 6570 `uriTemplate`s, checked when the server is built, the same for every caller, and answered in order by `resources/templates/list`. A server that declares none still answers an empty list, so the change is additive. [`vectors/mcp-resources.json`](./vectors/mcp-resources.json) adds `resourceTemplates` cases, which TypeScript runs; Python, Rust and C++ follow in #4940, #4941 and #4942, and the `resources-and-skills` profile stays at 1.0 until they do.
