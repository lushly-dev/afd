---
"lushly-botcore": patch
---

### Fixed

- **A GitHub secondary rate limit without `Retry-After` is reported as a rate limit** ([#5873](https://github.com/lushly-dev/afd/issues/5873)). When GitHub refused a call with a 403 whose message named a secondary rate limit but gave no wait, `GitHubConnector` returned `FORBIDDEN` and told the caller to check permissions. It now returns `GITHUB_RATE_LIMITED` and says to wait 60 seconds, the minimum GitHub asks for. The connector still doesn't retry a 403 itself.
