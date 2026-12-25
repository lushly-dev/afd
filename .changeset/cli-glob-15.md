---
"@lushly-dev/afd-cli": patch
---

Move the `glob` runtime dependency from 14 to 15. The CLI uses only its promise API to find scenario files, which glob 15 keeps, so `afd scenario` finds the same files.
