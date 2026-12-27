# Replay spends a copilot suggestion when its fill is answered from the record

- Date: 2026-12-27
- Area: phase 5, copilot and replay
- Branch: `t3/ready-lushly-dev-afd-6163` for [#6163](https://github.com/lushly-dev/afd/issues/6163)

Fixed a replay divergence where a copilot suggestion for a mounted command (inline or run as a
background task via `task-start`) remained runnable after its `palette-run` fill was answered
from its journal record.

- Exposed `recordedSuggestion` on `palette-run` / `Confirmations` / `KernelPartsInternals`
  (cleared via `clearReplayInternals` on replay teardown, with per-page prompt state cleared on
  `confirmations.reset()`).
- In `testing-running.ts` (`spendSuggestionAtSettle`), replay spends the suggestion right after
  the fill's successful `prompt-settle` (`reason: 'user' | 'replaced'`) executes when a matching
  same-page human `palette-run` fill and child entry (`command` or `task-start`) follow in the
  journal, using the fill's recorded clock and actor.
- Refused fills (schema validation, wrong command, forged `NOTIFICATION_NOT_FOUND` with no
  `prompt-settle`) leave the suggestion unspent. Live behaviour and the journal format are
  unchanged.
- Added seven replay tests in `endpoints/loam/packages/kernel/src/copilot/replay-gates.test.ts`
  covering mounted commands, background tasks (`asTask`), refused fills, failed mounted runs,
  in-flight retries and approval-health reads, concurrent second suggestion opens, and forged
  unsettled `NOTIFICATION_NOT_FOUND` fills.
