---
"afd-spec": patch
---

`spec/vectors/canonical-json.json` pins the canonical JSON of approvals' rule 3, TypeScript's one implementation behind every digest and binding and the journal's context cap, and all four languages load it (#1745): key order by UTF-16 code units, number spelling and escapes on JSON inputs, and dates, `toJSON` and its key, sparse arrays, `undefined`, bigints, exact integers, non-finite numbers, cycles, shared objects and class instances as host values, each language skipping the kinds it cannot hold. Rule 3 now says that `toJSON` is applied once, with the member's key, as `JSON.stringify` applies it, so a `toJSON` returning a date fails too, and that an array's hole is `null`, and the journal says a declared context field's value with no canonical form is left out like an oversized one, so recording never fails the call.
