---
"lushly-botcore": patch
---

### Changed

- **The factory gateway carries a review across a clean merge of main** (factory gateway G2, [#3470](https://github.com/lushly-dev/afd/issues/3470)): `branch-push` publishes `factory/review` on a head with no record of its own from the record of the nearest commit it was made from by clean merges of main, as a merge lane makes before it pushes. Each merge needs its second parent on `main` and the exact tree git's own merge writes, so a hand resolution, an edit in the merge or a merge of anything not on main carries nothing. `review-get` still answers only for the head recorded.
