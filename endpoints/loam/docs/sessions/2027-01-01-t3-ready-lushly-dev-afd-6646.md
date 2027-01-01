# Mail warns before replacing another tab's edit

- Date: 2027-01-01
- Area: phase 5, bus, copilot and mounted servers
- Branch: `t3/ready-lushly-dev-afd-6646` for [#6646](https://github.com/lushly-dev/afd/issues/6646)

When another tab changes a draft and removing a file fails, Drafts and Reply keep
unsaved writing and warn that saving or sending will replace the other change.

On January 1, both editors failed the new checks on main at `7fccbd115f`. After the fix,
`vitest run test/drafts-send.test.ts test/reply.test.ts` passed all 100 cases
in the Mail app with synthetic mail. The warning stays beside Save and Send
after another removal attempt, until the writing is saved or replaced.
