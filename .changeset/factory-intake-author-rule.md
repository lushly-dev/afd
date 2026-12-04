---
"lushly-botcore": minor
---

### Added

- **`botcore-factory` holds an issue from an account outside a trusted-author list** (lushly-dev/afd#4149). A repository whose `[plugins.factory]` names `trusted_authors` (a JSON file: `{"schemaVersion": 1, "issues": [{"kind": "user" | "app", "login": ...}]}`) gets an author rule in `issue-check`, `cell-register`, the lane's dispatch, `lane-enqueue` and `lane-handoff` (which refuse a branch that closes such an issue, whatever its status, as `NOT_DISPATCHABLE`; the lane host judges a hand-off from another machine again when it ingests it): an issue from an account not on the list, or whose author cannot be read, is a violation while it is `status:planned` or `status:in-progress` without `intake:accepted`, and is not dispatchable. A list that is missing or misshapen, gives a key twice or holds a backslash trusts no one, and `issue-check` says why in `trustedAuthors.problem`. Read by number through the gateway, an acceptance older than the issue's last title or body edit, or one the gateway cannot date, does not count. `issue-check` lists deferred issues the owner has since accepted in `accepted`. An author is a kind and a login, so an App and a user of the same name differ. A repository that names no list has no author rule.
- **The factory gateway refuses `intake:accepted` on every route but `owner`** (`FORBIDDEN`, on `issue-label` and `issue-create`), since the label is the owner's acceptance of such an issue. Taking it off is allowed on any route.
- **The factory gateway's `issue-get` returns the author's actor `type`, and `accepted {at, editedAt}`** when an issue carries `intake:accepted`.

### Changed

- **The factory gateway's `issue-label` writes only the labels it adds and removes** (GitHub's add and remove endpoints) instead of replacing the whole set it read, so a label changed on GitHub meanwhile stays as it was left.
