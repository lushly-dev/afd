---
"afd-spec": patch
---

The journal's context digest says which names enter `keys` ([`spec/journal.md`](https://github.com/lushly-dev/afd/blob/main/spec/journal.md#context-digest-no-secrets), [#3169](https://github.com/lushly-dev/afd/issues/3169)): a key holding `null` has no value, declared as a context field or not, so its name stays out, and every language names the timeout `timeout` and approval evidence `approval`. `spec/vectors/journal-seams.json`'s `contextDigest` gains a case for each, with an optional `members` object for the context's own members. `spec/vectors/mcp-resources.json`'s catalog gains a skill whose frontmatter has a byte order mark after a comment and after a `...` line, which every reader drops ([#4046](https://github.com/lushly-dev/afd/issues/4046)).
