---
"afd-spec": patch
---

Each entry in `spec/vectors/error-codes.json` now also carries `group`, the heading it is listed under, and `summary`, a short description of the code. `code`, `retryable` and `profile` are unchanged, and a reader that ignores unknown fields reads the file as before. `scripts/generate-error-codes.mjs` writes the four implementations' error-code constants and catalogs from the file, so a new code's constant and catalog entry are written in one place; its table row in `spec/error-codes.md` and its owner in `spec/registry.json` are still added by hand.
