# Mail Screening keeps refreshed mail and the latest inbox decision

- Date: 2027-01-02
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-6765` for [#6765](https://github.com/lushly-dev/afd/issues/6765)

A refresh invalidates an older page, including its loading indicator and any error.
Screening shows a decision that arrived while closed once on reopening. On January 2,
three new cases failed on main and all seven cases in `screening-races.test.ts` passed
with the fix using the scripted Mail client.
