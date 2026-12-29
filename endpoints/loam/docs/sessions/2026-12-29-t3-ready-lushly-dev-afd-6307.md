# The start page of an empty project

- Date: 2026-12-29
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6307`, for [#6307](https://github.com/lushly-dev/afd/issues/6307)

In a project with no document, main said "Choose a document" beside a panel that said there was none. Main now
says what the panel says: "No documents yet. Press New to make the first one.", or for an archived project the
panel's words about that. A project that has folders and no document in them gets the same heading, though the
panel, which has folders to show, says nothing.

The panel gives the words to `RailBands`, which owns main's heading, and takes them back when the project or the
person changes, when the list cannot be read and when the project has a document. Where its list has nothing to
show, it asks `document-list` once more whether the project has any document at all, since one may be in a closed
folder or the filter may not find it. "Choose an app" and "No apps yet" are as before. Until the panel has read
the project, main still says "Choose a document" for a moment.

No size limit was raised. The two sentences moved from the `documents` chunk to `bands.ts`, beside main's other
headings, because that chunk had 133 bytes left. First paint is 102,056 of 102,330 bytes gzip (101,923 before)
and the `documents` chunk is 73,905 of 73,980 minified (73,847 before).

Verified on 2026-12-29 with `rail-bands.test.ts`, `folders.test.ts` and `folders-late.test.ts`, whose added cases
failed before the fix, `connected-rail.test.ts`, whose expectation in an empty project changed with the rule, and
`pnpm -F @lushly-dev/loam-web budget`.
