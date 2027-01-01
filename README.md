# Violet inspector recovery for #6639

Can you tell that the edit is still available after the error and that you can retry?

Chromium at 300 CSS pixels with synthetic tokens in the Loam test kernel.
Each row shows a conflict, a failed load after another writer removed color.extra,
and a retry after that writer restored it as #333333.

| Edit | Conflict | Failed load | Retry |
| --- | --- | --- | --- |
| Draft | ![](draft-1.png) | ![](draft-2.png) | ![](draft-3.png) |
| Staged | ![](staged-1.png) | ![](staged-2.png) | ![](staged-3.png) |
| Another row | ![](pending-1.png) | ![](pending-2.png) | ![](pending-3.png) |

The inspector tests check that Apply stays disabled and the live region gives no success
announcement on failure. The last row leaves color.text.primary selected throughout.
