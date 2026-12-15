# Memory list and purge selection use the shared store predicates

- Date: 2026-12-15
- Area: phase 6, backends
- Pull request: on `t3/align-memory-selection`

For [#4540](https://github.com/lushly-dev/afd/issues/4540), both stores check list metadata
against the requested time windows and scope. SQLite checks its SQL cursor on the bounded
page. PostgreSQL applies the same cursor to decrypted IDs within timestamp groups. Both
check purge candidates before erasing keys, using the recording time of the current
invalidation. SQL still filters candidates before limits.

The `memory_selection_windows_projects_pages_and_purge_boundaries` test compares temporary
SQLite and PostgreSQL 16 stores. It pins project matching, tied pages, half-open version
intervals and the strict retention cutoff for expiry and invalidation. It passed before and after
the refactor. The PostgreSQL memory lookup and ranking suites, embedded memory conformance,
formatting and Clippy for both stores also passed. The separate recall error difference recorded in the phase 6 follow-ups
remains outside this work.
