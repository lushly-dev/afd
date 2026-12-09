---
"@lushly-dev/fast-element": patch
"@lushly-dev/violet-elements": patch
---

Optimize `<violet-data-grid>` wide-grid virtualization, cell rendering, and `@lushly-dev/fast-element` high-fanout subscriptions and view recycling:

- **`@lushly-dev/fast-element`**: upgrade `SubscriberSet` spillover to `O(1)` `Set` membership with snapshot-safe `notify()`, and fix `repeat` multi-splice leftover accounting with two-pass view recycling across both forward and reverse window shifts.
- **`@lushly-dev/violet-elements`**: add fixed-width 2D horizontal column virtualization with RTL support, in-place sliding-window column/cell patching, a stateless diffing `<td>` directive that preserves custom `cellTemplate` views across fill-handle toggles, lazy class-based row cell materialization, and cached sort/interaction snapshots.
