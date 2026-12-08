# Phase 7 step 15, the document type kit

- Date: 2026-12-08
- Area: phase 7, builder
- Pull request: on `t3/loam-p7-step15-doctype`, issue [#4704](https://github.com/lushly-dev/afd/issues/4704), epic [#4314](https://github.com/lushly-dev/afd/issues/4314)

The registry serves 13.1's kit types, and `document_content` holds each kit document's content
beside its record: `document-content-get` and `-set` (`kernel/src/documents/kit-content.ts`, the
lazily loaded `kit-content` chunk) with `expectedRevision`, undo as a new revision, the row and
size limits, the `documents` grant for an app's own types, export and import in the envelope, the
trash's expiry, the journal's digest of the content and the copilot's taint by an artifact's
write. The chrome's `kit-editors` chunk draws the text editor on `violet-text-area` and the table
editor on `violet-data-grid`'s own cell editors, saves 1,000 ms after the last change, shows a
stale save's stored content beside the person's, and opens a gone or changed type's content
read-only. `p7-doctype` is registered and `declared-document-type` passes. The decisions made
while building, and what was not built, are in spec 14.15.

Verified on Hero (Windows) on 2026-12-08: `kit-content.test.ts` (14 tests) and the kernel's
suite, `web/test/browser/documents/kit-editors.test.ts` (over Hello's new `manifests/kit.toml`),
the Specimen captures `editor-kit-text` and `editor-kit-table` in three themes, and the budget.

Review: Opus 5.5 (asked for high, reported low) and GPT-6.2 Astra (high) reviewed the first commit.
Astra found nine blockers, one of which Opus also found (a reinstall's columns); Opus found one more
blocker's worth of issue (writes over `inputBytes`) and smaller ones. All are fixed with tests and
listed in spec 14.15's "What the review changed". Astra's second round, on the fixes, found five more
(a save that waited past several writes, two writes between a read and its taint, a dropped column's
value and its undo, an undo over `inputBytes`, an `enum` new row), all fixed with tests. Its third round found two narrower ones (a dropped column's value copied to
another row; an undo the current schema refuses after a reinstall), and its fourth and a confirming
pass two more about an undo's dropped values (counted twice; a reinstall between save and undo),
closed by keeping the replaced content's SHA-256 so an exact restore keeps its own fields.

Sizes: `kit-content` (8,370 bytes, ceiling 8,540) and `kit-editors` (228,383, ceiling 232,560; the
grid is most of it) are new rows at their measurement plus about 2%; `late-documents` rises from
14,060 to 14,190 (measured 14,154) and `editor` from 42,500 to 42,620 (measured 42,540), each
with a coordinator entry (spec 14.15).

Left: three rows in the specification's follow-ups, the grid's `style` attributes under the
shell's CSP, its cell editor's target size, and a kit editor's `pendingSave`.
