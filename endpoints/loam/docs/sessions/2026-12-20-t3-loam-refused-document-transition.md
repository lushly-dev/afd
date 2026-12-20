# Cancel a closed editor’s missing prompt in personal scope

- Date: 2026-12-20
- Area: every other area
- Branch: `t3/loam-refused-document-transition` ([#5471](https://github.com/lushly-dev/afd/issues/5471))

A sign-out can remove a close prompt while the scope stays personal. The editor
now checks for lost prompts on identity changes. A missing prompt answers Cancel,
so a closed tab’s mark can clear once the last save finishes.

The scheduled seed 702 failure left personal tab t32 waiting. The local parent
replay passed, but a reduced Chromium case reproduced the stale mark with no
remaining save or overlay. The case passed after the change, as did the chrome
unit suite and chrome and web typechecks. The walk and its fifteen invariants
are unchanged.
