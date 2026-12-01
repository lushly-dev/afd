---
"lushly-botcore": minor
---

### Added

- Report `lane-heartbeat` from `botcore-factory`'s lane loop on the gateway's `/heartbeat` route (using `FACTORY_GATEWAY_HEARTBEAT_TOKEN_FILE` or `~/.config/factory-gateway/heartbeat.token`) and accept interactive `/session` hand-offs (`lane_handoff(..., session=True)` / `lane_enqueue(..., session=True)`) as unseated entries that land via `pr-merge(enqueue_only=True)` behind GitHub's merge queue (`lushly-dev/afd#3467`).
