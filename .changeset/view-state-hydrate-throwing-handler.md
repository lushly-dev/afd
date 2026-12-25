---
"@lushly-dev/afd-view-state": patch
---

`ViewStateRegistry.hydrate()` restores the other handlers when one throws while its saved state is applied (#5712). It stopped at the first error, so every handler whose record came later kept its default state. Each failure is now logged with the handler's ID.
