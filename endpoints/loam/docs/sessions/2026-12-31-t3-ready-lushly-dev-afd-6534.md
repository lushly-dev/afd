# Numbering connected documents from templates

- Date: 2026-12-31
- Area: every other area
- Issue: [#6534](https://github.com/lushly-dev/afd/issues/6534) on `t3/ready-lushly-dev-afd-6534`

While choosing a title under the project lock, New now counts unanswered requests for the
same document type until they expire. Two windows used to get Postcard 2. The second now
gets Postcard 3 and can reuse Postcard 2 after ten minutes if Loam still has no record of it.

The regression failed on main at `f129e382`. All 102 tests in `connected-make.test.ts`
passed with the fix on December 31.
