---
"@lushly-dev/afd-testing": patch
---

Todo fixtures now reject non-Boolean values for `clearFirst` and `todos[].completed` before running any command (#6518). Previously, the text `"false"` could clear all todos or mark one complete. Omitted and null flags keep their defaults.
