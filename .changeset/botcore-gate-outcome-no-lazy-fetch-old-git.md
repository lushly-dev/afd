---
"lushly-botcore": patch
---

### Fixed

- Gate-outcome pairing no longer fetches a commit it lacks from a partial clone's promisor remote on a git that ignores `GIT_NO_LAZY_FETCH` (upstream git before 2.44, unless the distribution backported it). The git it runs now has `GIT_ALLOW_PROTOCOL` set to no real transport, so a fetch git starts for a missing object fails at once without contacting the remote, whatever the machine's `protocol.*.allow` settings say, and the commit reads as missing (#4643).
