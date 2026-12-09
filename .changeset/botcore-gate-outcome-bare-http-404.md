---
"lushly-botcore": patch
---

### Fixed

- `gate-outcome-collect` reads a bare `gh: HTTP 404` as GitHub's answer. A failed job's log that is gone, which `gh` reports that way with no message, is now recorded as gone and the collection goes on, instead of ending the whole `ci` source at the first such job on every run (lushly-dev/afd#4769).
