---
"@lushly-dev/violet-cli": patch
---

Fix four CLI bugs in `@lushly-dev/violet-cli` (#6795):

- `violet --json export ...` and `violet --agent export ...` without `-o` now emit a JSON `CommandResult` instead of raw exported content.
- `violet import json --mode` now rejects values other than `merge` and `replace` with `VALIDATION_ERROR` instead of silently falling back to `merge: false`.
- `violet cicd export` now rejects empty `--formats` segments with `VALIDATION_ERROR`, buffers all format exports before writing so a failed format leaves no partial files, and avoids resolving `Object.prototype` property names as export filenames.
- `violet api spec -o` now creates missing parent directories before writing, matching `export -o` and `docs -o`.
