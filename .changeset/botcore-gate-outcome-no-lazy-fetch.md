---
"lushly-botcore": patch
---

### Fixed

- **Gate-outcome pairing no longer fetches commits a checkout lacks.** A record holds heads from every collecting machine, so a checkout often lacks some. In a partial clone, git fetched each missing object from the promisor remote when pairing asked whether it was there: one network request per head, sending the commit id to that remote. On a checkout whose promisor is another repository, the first collection on 0.19.0 took about a second per missing head. Pairing's git calls now set `GIT_NO_LAZY_FETCH`, so a missing commit reads as missing, as it does in a full clone, and a diff git cannot read for want of its blobs falls back as unreadable rather than reading as no test change.
