---
"lushly-botcore": minor
---

### Added

- **`botcore-factory` knows `status:parked`, the owner's "parked" signal** (lushly-dev/afd#4773). It is a status label like the others, so an issue carrying it beside another status label breaks the one-status rule, and `issue-check` and cell registration never offer or take a parked issue: only `status:planned` is dispatchable. A parked issue may keep its execution profile and an assigned `needs:decision`. The rule and its messages match `scripts/issue-labels.mjs` word for word.
- **The factory gateway holds a parked issue for the owner.** `issue-claim` refuses one as `NOT_DISPATCHABLE`, a renewal included; `issue-release` and a dropped cell leave `status:parked` on an issue the owner parked while it was claimed, instead of restoring `status:planned`; and `issue-label` and `issue-create` refuse to add or remove `status:parked` (`FORBIDDEN`) on every route but `owner`. `owner-queue` and `lane-status`'s `waitingOnOwner` leave out a parked issue's `needs:decision` or `needs:operator`, so it raises no question until the owner unparks it. The label is unrelated to a parked cell (`cell-park`).
