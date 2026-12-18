# Tighten the desktop store budget

- Date: 2026-12-17
- Area: phase 7, builder
- Pull request: [#5377](https://github.com/lushly-dev/afd/pull/5377), on `t3/loam-desktop-store-budget` (Refs [#4668](https://github.com/lushly-dev/afd/issues/4668))

On Node 26.14.0, the production web build at `569ebcbc6` measured `desktopStoreMinified` at 11,369 bytes. That already beats the 11,385-byte target, 1% below the original 11,500-byte ceiling. Adding 2% to the measurement and rounding up to ten lowers the ceiling from 11,720 to 11,600 bytes.

All 55 measurements stayed the same. The other 54 ceilings and the desktop store implementation are unchanged.
