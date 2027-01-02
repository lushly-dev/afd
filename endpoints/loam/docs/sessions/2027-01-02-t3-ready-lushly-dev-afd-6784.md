# Mail reply sets after reopening the list

- Date: 2027-01-02
- Area: every other area
- Issue: [#6784](https://github.com/lushly-dev/afd/issues/6784) on `t3/ready-lushly-dev-afd-6784`

Opening the list clears its cursor so a failed first read leaves Retry available without
Show more. When a save finishes after leaving the set, drafts on the same copy and revision
advance to the saved revision. A later edit elsewhere still triggers a conflict.

On January 2, the new cases in `pnpm exec vitest run test/replysets.test.ts` in the Mail app
failed on main and passed after the fix using scripted Mail responses.
