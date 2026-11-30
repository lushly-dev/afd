---
"afd-spec": patch
---

Align Python, Rust and C++ with TypeScript's tri-state `mutation` metadata (`true`, `false`, or unset) so `mutation: false` advertises `readOnlyHint: true` on MCP tools across all four languages, update `spec/command-metadata.md` and `spec/capabilities/{python,rust,cpp}.json`, and verify both `readOnlyHint` and the typed `error` member in every tool's `outputSchema` in the shared MCP conformance suite (#1741).
