---
'@lushly-dev/specimen': patch
---

A captured value gives JavaScript `undefined` as `{ $undefined: true }` instead of the text `[undefined]`, so in `component-state@1` a property or event detail whose real value is that text no longer compares equal to `undefined`, and a field holding `undefined` stays present when the record crosses JSON (#4359). A real object key of one or more `$` and `undefined` gains a `$` (`{ $undefined: true }` is captured as `{ $$undefined: true }`), so no real value takes the tag's form. The same form shows in the events channel's `detail` and a story's captured `args`, `globals` and `parameters`.
