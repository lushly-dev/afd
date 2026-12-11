---
"afd-spec": patch
---

[`spec/mcp-resources.md`](./mcp-resources.md) R5 specifies resource templates ([#4892](https://github.com/lushly-dev/afd/issues/4892), [#4940](https://github.com/lushly-dev/afd/issues/4940), [#4941](https://github.com/lushly-dev/afd/issues/4941), [#4942](https://github.com/lushly-dev/afd/issues/4942)): a resource provider may declare RFC 6570 `uriTemplate`s, checked when the server is built, the same for every caller, and answered in order by `resources/templates/list`. A server that declares none still answers an empty list, so the change is additive. [`vectors/mcp-resources.json`](./vectors/mcp-resources.json) adds `resourceTemplates` cases, run by all four languages. [`registry.json`](./registry.json) moves `mcp.resource-templates` into the `resources-and-skills` profile and out of `outsideContract`, bumping `resources-and-skills` from `1.0` to `1.1`; the core `VERSION` is unchanged.
