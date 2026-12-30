# Distinguish documents made from New

- Date: 2026-12-29
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-6404` for [#6404](https://github.com/lushly-dev/afd/issues/6404)

New picks the first free title for the type in the project's active documents.
It leaves existing titles alone. For a connected app, Loam keeps the chosen
title with the unanswered request so another press can recover the document
even after a sync lists it (D271).

On December 29 the Chromium cases for three notes and three connected labels
failed before the fix and passed afterwards. The two lost-answer cases also
passed. The kernel's document, New, connected creation and connected agent
suites passed 226 tests, including overlapping presses and reusing a title
after moving a document to the trash.

After merging main on December 30, the web budget measured the same sizes
as on December 29. The owner approved the [change to the late chunk's
limit](../phases/2-documents/spec.md#122-numbering-documents-in-new) on December 30.
