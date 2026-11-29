---
"@lushly-dev/afd-core": patch
---

`withContextDefaults` copies the context's actor field by field, so an actor whose `kind`, `id`, `label` or `onBehalfOf` is a getter (an actor class, a session object) keeps those fields in the copy a command sees. It copied the actor with an object spread, which takes only own enumerable properties, so a getter defined on a class was dropped. Every call goes through it, a task's included. Each named field is read once, and one set to `undefined` is left out of the copy; other own enumerable fields are kept as before.
