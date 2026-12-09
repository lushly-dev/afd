---
"lushly-botcore": patch
---

### Fixed

- **`gate-outcome-collect`** holds the `main` source to half the request limit when `reviews` is collected too, so a small limit that `main` would spend on commits GitHub answers null for still leaves `reviews` enough to finish a pull request it left pending (#4528).
