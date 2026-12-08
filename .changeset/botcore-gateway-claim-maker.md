---
"lushly-botcore": patch
---

### Security

- **A factory gateway claim is bound to the token that made it** ([#4080](https://github.com/lushly-dev/afd/issues/4080)): a claim's holder (branch and machine) is public, so `issue-claim` now also keeps the actor and route of the token that made it, in the gateway's own state and never in the issue comment. Renewing or releasing the claim (`issue-claim`, `issue-release`) or publishing its evidence (`evidence-publish`) with another token refuses `CLAIM_NOT_YOURS`, with a suggestion, even when the holder is passed right. The owner route acts for any holder; the lane acts for every queued entry, so `pr-open` and `pr-merge` keep the branch-only `CLAIM_LOST` check; a cell acts on its foreman's claim only when both tokens name the same machine (`cell@<machine>`, `foreman@<machine>`), until each cell has its own token ([#4365](https://github.com/lushly-dev/afd/issues/4365)); a cell or foreman token whose actor names no machine must be issued again before a cell publishes evidence on a foreman's claim. The owner's own claims are bound to the owner, a renewal keeps the claim's maker, and the record is written before the claim's comment and dropped when a merge releases the claim. A claim made before this keeps working, unbound, until its lease runs out; renewing it binds nothing.
