---
"afd-spec": patch
---

[`spec/authorization.md`](./authorization.md)'s Options row for `scopeQualifier` now says what all three languages do ([#3928](https://github.com/lushly-dev/afd/issues/3928)). When the verifier says its rules, a server given no qualifier publishes the verifier's, and the server's qualifier must then equal the verifier's, absent included. An introspection verifier that says its rules must agree with the JWT verifier on the qualifier, the resource and bound tokens. Whether bound tokens are required defaults to the verifier's in the same way. No case, vector or wire field changes.
