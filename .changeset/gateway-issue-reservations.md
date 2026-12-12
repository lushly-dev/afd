---
"lushly-botcore": minor
---

### Added

- **Factory gateway pre-start issue reservations (`issue-reserve`, `issue-reservation-get`, `issue-reservation-verify`, `issue-reservation-release`)**: atomically reserve one open repository issue for an exact scope without claiming the issue or mutating GitHub, return an HMAC-SHA256 authenticated receipt bound to repository, issue number, scope, authenticated holder, monotonic generation and expiry, and verify admission against authoritative reservation state and live GitHub ownership (#4976).
