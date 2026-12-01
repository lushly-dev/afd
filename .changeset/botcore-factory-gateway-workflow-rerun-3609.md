---
"lushly-botcore": minor
---

### Added

- Add `/lane` and `/owner`-only `workflow-rerun` command to the Factory Gateway (restricted to open bot-authored pull request heads and cancelled or sibling-cancelled `pull_request` workflow runs) and route `botcore-factory`'s `GitHubRerunMixin._post_reruns` through `GatewayBridge` without local `gh` write fallback (`lushly-dev/afd#3609`).
