---
"lushly-botcore": patch
---

### Fixed

- **`botcore-factory`**'s `gate-allow` records an allowance only for a commit the named branch holds, in the lane's checkout or on origin. It refuses a missing, ambiguous or unrelated commit, and one it cannot check, and keeps any earlier allowance. A diagnosed commit stays valid after the branch moves on (#2611).
