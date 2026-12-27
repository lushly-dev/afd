# Menus' direction and notifications to another person

- Date: 2026-12-27
- Area: every other area
- Pull request: on `docs/loam-2094-notifications-policy`

The session started from T3 Code's suggested move for #1541: settle the menus' design and an
approach for notifications to another person, so both could start.

Menus were already settled. The specification merged in #5197 and the owner approved it on
2026-12-14 (D245 to D249), so #2095 lost its leftover `needs:ux` label and closed. The build had
no issue, so it is now #6136, a standalone step under #3396. That issue asks the builder to check
the places against #5509's reworked sidebar and tabs, and against the shell items D262 (the tab
menu) and D265 (the row and tab menus) have added to those menus since, and to use manifest
version 6 only if it is still free.

For #2094, the 2026-12-14 branch `t3/loam-phase4-recipient-matrix` was never pushed and was not
found on Hero, the shadows or Ghostwheel. The approach was written again from `main` at
`160718dc` (`kernel/src/settings/notifications.ts`, phase 4's section 10, the membership settle)
and posted on the issue. The owner accepted it on 2026-12-27 (D268) and held the build until the
hosted Loam is scheduled (D269), as recorded in
[their decision comment](https://github.com/lushly-dev/afd/issues/2094#issuecomment-8131076387).
Review found that the approach's "the shell already sends notices to other people" is true only
on the local Loam: in `provider` mode those notices wait on the owner roster becoming a server
record. D268 carries that correction; the policy is unchanged.

Verified 2026-12-27: `node scripts/check-doc-lines.mjs` passes, and D268 and D269 are free on
`main` and in the 150 most recently updated branches. First numbered D266 and D267, they moved
when #6255 took D267 and another branch was found holding D266.

Nothing in the code changed. Left: #6136, planned and not started; #2094, held by D269.
