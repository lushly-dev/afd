---
"lushly-botcore": minor
---

### Changed

- **`botcore-factory`'s `foreman-handoff` hands a live foreman lease over only to its holder** (lushly-dev/afd#2609). The call that takes the lane's lease (`lane-wait`, `cell-register`, `dial-set`, `lane-drop`, `lane-prioritize`, `lane-revert` or `cell-park` with a `session`) now returns `foremanToken` in its successful result, and nowhere else; the lane keeps only the token's SHA-256 digest (`lane.foremanProof`), apart from the lease `lane-status` shows, and a renewal returns no token. While a lease is live, `foreman-handoff` needs the holder's `session` and that `token`: the session alone, such as one learned from `FOREMAN_BUSY`'s details, is refused `NOT_FOREMAN` (recovery `stop`, details unchanged) and changes nothing. With the new `owner` flag and no token, a person must confirm through an MCP client (`require_human`; `CONFIRMATION_REQUIRED` otherwise); the command line confirms nothing, since every foreman calls it, and no MCP server serves the factory host yet, so until one does the owner waits for a live lease to run out. The eight commands are marked `secret`, so AFD's journal never records the token. A lapsed lease still frees for any session with no token, `to`'s rules are unchanged, and a lease taken before this change frees once it lapses.
