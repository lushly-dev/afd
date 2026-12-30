# Connected documents with an unknown kind

- Date: 2026-12-30
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-6516` for [#6516](https://github.com/lushly-dev/afd/issues/6516)

When a connected app lists a kind its manifest does not name, Loam clears
the previous kind so the document shows its type's name and icon (D271).
An omitted kind keeps the previous one, including on replay of older answers.

On December 30, the two cases that changed a known kind to an unknown one
failed before the fix. All seven sync and replay cases in
`connected-documents.test.ts` passed after it.
