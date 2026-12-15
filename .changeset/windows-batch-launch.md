---
"@lushly-dev/afd-core": patch
---

On Windows, normalize quoted command names and trailing dots or spaces before
lookup. Use the resolved path and preserve literal percent signs and exclamation
marks through cmd.exe. Batch shims now forward quoted arguments intact.
