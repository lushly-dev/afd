---
"lushly-botcore": patch
---

### Fixed

- **The gate-discipline quarantine check finds a suppression on a parenthesized root.** `(test).only(...)`, `(describe).skip(...)` and other parentheses around `it`, `test`, `describe`, `suite` or `bench` now count like the bare root. A parenthesis that closes a call, as in `wrap(test).only(...)`, is still not a root.
