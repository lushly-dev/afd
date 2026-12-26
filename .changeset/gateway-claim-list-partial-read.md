---
"lushly-botcore": patch
---

### Changed

- **The factory gateway's `claim-list` refreshes expired issue scans incrementally** (lushly-dev/afd#6096). When the shared issue scan ages past `cache.graphqlSeconds` (15 s) within `cache.fullScanSeconds` (300 s), `CachedGitHub` now queries `issues_since` (`filterBy: {since: $since}`, ordered `UPDATED_AT ASC` with a 30 s overlap) and merges updated open and closed issues into the cached copy instead of rereading every open issue and 100 closed issues on every expiry. Full scans still run on cold cache, after scan-dropping writes, once `cache.fullScanSeconds` (300 s) has elapsed since the last full scan started (bounding outside changes that do not advance `updatedAt`, such as deleted comments or deleted/transferred issues, and host-to-GitHub clock skew past the 30 s overlap to at most `cache.fullScanSeconds` plus an in-flight scan's duration), and as an automatic fallback on any failed or incomplete partial read.
