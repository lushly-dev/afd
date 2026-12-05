---
"@lushly-dev/violet-cli": patch
---

`violet token copy` no longer declares a `--from` alias for its source node: the global `--from <dirs>` option always captured it, so the alias never worked. Name the source node with `--from-node` or `-f`; `token copy --from <x>` without a source node is now refused with `INVALID_INPUT` and a suggestion naming `--from-node`, instead of `MUTATION_REQUIRES_PERSISTENT_DATABASE` (#3820).
