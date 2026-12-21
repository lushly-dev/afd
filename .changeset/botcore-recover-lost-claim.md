---
"lushly-botcore": minor
---

### Added

- **The gateway's operator can free a claim GitHub never recorded** ([#5501](https://github.com/lushly-dev/afd/issues/5501)). When GitHub loses a claim comment and its answer, `issue-claim` keeps the attempt and its issues held (`CLAIM_UNCERTAIN`), past the lease and across restarts. On the owner route, `issue-claim-pending` shows the attempt's exact identity and `issue-claim-recover` frees it in two calls at least 90 minutes apart. It needs a later comment by the App, whole fresh reads without the attempt's marker or a deleted comment that may have held it, and no other holder. It writes nothing to GitHub, keeps the decision, and a marker that turns up afterwards grants no claim. A claim whose comment arrived is still finished by its caller's own retry.
