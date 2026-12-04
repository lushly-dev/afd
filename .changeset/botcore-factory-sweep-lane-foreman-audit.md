---
"lushly-botcore": patch
---

### Fixed

- **The factory lane runs its own Node commands on the checkout's `.nvmrc` Node** (the review verifier, `test_changes`, the pull request body check, `units` and `regenerate`), with that Node's bin directory first on `PATH` as validation jobs have it, so a lane host whose own `PATH` has no `node` no longer pauses on every queued branch; that Node missing is `NODE_MISSING` lane trouble (#4009).
- **`foreman_handoff(session, to)`** gives the lane back to a named session by clearing its supersession (only the session that holds the lane, or held it last, may name `to`), so the webhook wake's bound thread is accepted again after an interactive foreman hands the lane back, without rebinding the task (#4004).
- **`cell-register` takes back a stranded fleet branch**: an issue whose only open closing pull request is one the lane updates for the cell's branch (that branch in this repository, into the lane's base, opened by the gateway's bot), and whose claim is missing or lapsed, is claimed for it, and every other hold still applies (#4003).
- **`gateway-audit`** lists every target of each write (`targets`, an `issue-create`'s new issue included); `outside` compares an issue while a gateway claim held it, from the claim and release markers on the issue, so a claim released before the audit still shows what was written during it; it says what `outside` never compares (`notCovered`), and from when it is whole when GitHub's feeds cut the window (`outsideFrom`) (#3964).
