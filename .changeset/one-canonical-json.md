---
"@lushly-dev/afd-core": patch
"@lushly-dev/afd-server": patch
---

One canonical JSON (#1745). The journal's context digest and its declared-context-field cap now use the same canonical JSON as approval tokens and confirmation bindings, instead of encoders of their own, so a fix or a new value type is made once. Canonical JSON now visits an array's holes as `null` and passes `toJSON` its key, as `JSON.stringify` does (a sparse array used to encode as invalid JSON). A declared context field whose value has no canonical form (a cycle, a bigint, a function, a `Map`, `Set` or class instance, which only trusted code can set, or a non-finite number, which a caller's `1e400` becomes under a schema that does not check numbers), is now left out of the journal entry and named in `contextOmitted`, instead of the entry going unrecorded (reported to `onError`) or being recorded as `{}` or `null`. `createContextDigest` now throws for a `journaled.context` that is not JSON (one holding `NaN` or a `Map`, say), which it used to hash as `null` or `{}`; pass what `journalContextFields` returns. Canonical JSON's errors no longer say "approval", since every digest uses it.
