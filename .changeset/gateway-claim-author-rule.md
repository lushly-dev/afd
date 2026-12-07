---
"lushly-botcore": minor
---

### Added

- **The factory gateway's `issue-claim` holds an outside account's issue** (lushly-dev/afd#4343). A gateway whose configuration names a repository's trusted-author list (`trustedAuthors`: `{"<owner>/<repo>": "<path>"}`, read from the repository's default branch) refuses to claim an issue from an account off it that the owner has not accepted, or accepted before its last title or body edit (`NOT_DISPATCHABLE`, before any write, all or none). `issue-label` refuses the same when it adds `status:planned` or `status:in-progress`, unless the owner adds `intake:accepted` in the same call to an issue that did not have it. A list missing from the default branch, not a file, over GitHub's 1 MB content limit, not UTF-8 or misshapen trusts no one, so only an issue the owner has accepted goes ahead, and the refusal says why in `trustedAuthors.problem`. An outage or a refusal by GitHub still fails the call as itself. A repository the configuration does not name has no author rule.

### Changed

- **`intake:accepted` counts only when the owner or the gateway's App added it last** (lushly-dev/afd#4343). The one-issue read now asks who added the label. It counts the owner only as a `User` and the App only as a `Bot`. When anyone else added it last, such as a collaborator with triage permission on GitHub, or another actor added it in the same second, `issue-get`'s `accepted.at` is null and the issue stays held. `GitHubApp` takes the owner's login (`owner`), which `serve` passes from the configuration.
