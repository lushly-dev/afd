# D200's test gaps, and an undo that drops an app's title writer

- Date: 2026-12-07
- Area: phase 5, bus, copilot and mounted servers
- Pull request: [#4555](https://github.com/lushly-dev/afd/pull/4555), on `t3/loam-d200-test-gaps`

[#4407](https://github.com/lushly-dev/afd/issues/4407) collected what the reviews of #4367 and
#4380 left untested in D200 ([phase 5's 5.3](../phases/5-copilot/spec.md#53-taint), "Shell records
an app wrote"), and one case 5.3 named as not marked.

Tests added, in `kernel/src/apps/document-calls.test.ts` unless named:

- An app's writers survive a person's `document-move` (out of the project and back),
  `document-trash` and `document-restore`, and the app's own empty tags clear its tags writer
  while its title's stays.
- An app's `document-import` is refused with `CALL_NOT_GRANTED` and writes no record: it is not
  among the six `[[calls]].documents` actions, so no app can import today. A unit in
  `documents/documents.test.ts` holds the stamp the import shares with `document-create`, through
  the handler with a caller in its context: tags and title named, or the title alone for empty
  tags, and no writer for a person's import.
- `document-link-list` and `palette-search` run through a kernel, and their real results go to
  `taint.record`: a person's document linked to an app-written one, and a palette search that
  finds the app's, mark the copilot's read from the app's held mount; the person's own document
  alone marks nothing.

Each test was seen to fail without what it covers, by breaking the code by hand and reverting:
`stampOf` keeping an app's writer for empty tags (the move test and the import unit fail); `change`
restamping title and tags on trash and restore, and `document-move` restamping the title (the move
test fails); `document-import` dropping the caller (the import unit fails); `document-import` added
to the app document actions (the refusal test fails); `heldInWords` no longer reading
`document-link-list`, or `palette-search`, or reading only an id followed by a title, and
`palette-search` giving its document rows without their `doc_` ids (the real-reads test fails each
time).

The undo case is recorded, not built, as a residual risk in 5.3. An undo is an ordinary call of
`document-rename` or `document-update` with the result's `undoArgs`, which the client holds; the
kernel keeps no undo record. 5.3 names the two sequences that reach it and three designs that
would restore the writer: a writer the call names, which any caller could set, against 5.3's rule
that taint's sources are the kernel's rows alone; a kept record per change behind an opaque id (as
`agent-member-remove` keeps one), with its own table, pruning, replay and a new input; or a bounded
list of digests of the values each app wrote, on the document's row, which `stampOf` would match.
The last fits the rule but adds a field to the SDK's `DocumentRecordV1` and needs pruning. Each is
a contract or design change rather than a small one. A person's import of an app-written
document's export is the same case and is recorded with it.

Verified 2026-12-07 on Windows, Node 26.13.1 (the pull request's test plan has the full gate results): the four new tests pass
(`pnpm exec vitest run src/apps/document-calls.test.ts src/documents/documents.test.ts -t "#4407"`
in `packages/kernel`).
