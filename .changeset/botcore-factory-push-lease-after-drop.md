---
"lushly-botcore": patch
---

### Fixed

- **`botcore-factory`'s lane keeps its push lease across `lane-drop` and re-register when a gateway PR stays open** (lushly-dev/afd#4864). `cells.drop` preserves the dropped cell's (or queued/held entry's) `pushedHead` with its drop timestamp in `lane.pushedHeads` (retaining still-open PRs and active cells across `StateStore` `sort_keys=True` persistence and pruning only oldest closed branches past 50, without overwriting an earlier lease on double-drop). `Merging._push_lease` resolves the lease for both `push_head` and machine-mode `_verify_machine_before_push`: returning `None` whenever no gateway PR is open (including live-cell repairs after a closed PR and deleted branch, so the gateway does not refuse `HEAD_MOVED`), and otherwise preferring the live cell's `pushedHead`, then the saved drop lease, and falling back to the open PR's head via `merge_progress` when no local record remains. Successful pushes and landings clear the saved lease.
