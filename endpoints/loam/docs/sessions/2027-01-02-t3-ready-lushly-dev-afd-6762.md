# Allow repairing broken Violet token aliases in the inspector

- Date: 2027-01-02
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-6762` for [#6762](https://github.com/lushly-dev/afd/issues/6762)

When `violet-token-lineage` fails with a reference error and returns `details.stored`, the
inspector derives `holdsNumber` from the stored type and lineage history instead of leaving it
`undefined`. Scalar values such as `{color.missing}` remain editable and stageable, typed number
tokens and tokens with a numeric lineage keep numeric edits as numbers, untyped broken aliases
still refuse ambiguous bare numbers, and composite values stay read-only with their reason.

On January 2 the new Chromium cases in `inspector-number.test.ts` failed on `main` and passed
with the fix.
