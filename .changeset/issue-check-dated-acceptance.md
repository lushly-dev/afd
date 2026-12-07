---
"lushly-botcore": patch
---

### Fixed

- **`issue-check` dates an outside issue's `intake:accepted` before listing it as dispatchable** (lushly-dev/afd#4343). The list read gives no dates, so an outside issue edited after the owner accepted it, or labelled by someone other than the owner or the App, was dispatchable in `issue-check` while `cell-register` refused it. Each open outside issue carrying the label is now read again by number through the gateway, which dates the label, and is held when that read fails. Its "accepted" list names such an issue only once its acceptance stands, the issue and pull request lists read the repository the one-issue read reads (not whatever `GH_REPO` names), and a read that names another issue fails: the gateway's `issue-get` refuses it (`GITHUB_UNAVAILABLE`), and the adapter refuses an answer without the issue's own number.
