# A renamed file that keeps its document id

- Date: 2026-12-25
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-5709` for [#5709](https://github.com/lushly-dev/afd/issues/5709)

In a markdown collection that takes files without an extension, `README` and `README.md` have one
document id. Renaming one to the other made `sources-sync` store the new file and then delete the
document as the old path's, and later syncs did not bring it back. The new file now takes the
document over: it is written even when its text is the same, so the document carries its path and
access, it counts as `updated`, and the old path is forgotten in the same step, so a run that stops
early leaves nothing stale. When the new file is skipped, the document is still deleted. The tests
are in `plugins/sources-filesystem/tests/it/rename_to_md.rs`.
