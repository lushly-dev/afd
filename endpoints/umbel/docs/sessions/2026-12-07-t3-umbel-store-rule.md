# The store rule and change checklist, and the review's steps filed

- Date: 2026-12-07
- Area: phase 6, backends
- Pull request: [#4553](https://github.com/lushly-dev/afd/pull/4553), on `t3/umbel-store-rule`

The owner read the [store backends review](../review-store-backends-2026-12-06.md) and answered its three
questions on 2026-12-07: file the work, record the rule, and remove the "not supported" default bodies with
the next suite version. This session carries those answers out. It changes documents and issues only.

**Recorded.** [D245](../decisions.md): a rule whose answer should not depend on the storage engine is a pure
function in `umbel-store` with a test against both backends; a backend owns storage, encryption and atomicity;
a five-point checklist for a change to a store operation; and the existing "not supported" default bodies go
with conformance suite version 5. The checklist is also in the [architecture](../architecture.md)'s
cross-cutting rules, so an agent changing or reviewing the store crates reads it there. This is the review's
step 1.

**Filed,** as sub-issues of the Umbel epic ([#1546](https://github.com/lushly-dev/afd/issues/1546)), each
classified with the triage rules and read back with `node scripts/issue-labels.mjs check` (0 violations,
2026-12-07):

| Review step | Issue | State |
| --- | --- | --- |
| 2, capability register and default-body check | [#4547](https://github.com/lushly-dev/afd/issues/4547) | Planned |
| 3, settle the 26 reported differences | [#4539](https://github.com/lushly-dev/afd/issues/4539) | Planned; it posts its intended answers first |
| 4, move the shared rules into `umbel-store` | [#4540](https://github.com/lushly-dev/afd/issues/4540) | Blocked on #4539 |
| 5, fold PostgreSQL's own copies | [#4541](https://github.com/lushly-dev/afd/issues/4541) | Planned |
| 6, widen the differential test | [#4542](https://github.com/lushly-dev/afd/issues/4542) | Planned |
| 7, suite version 5 | [#4543](https://github.com/lushly-dev/afd/issues/4543) | Blocked on #4539, and on the owner's decision below |
| 8, PostgreSQL's task input | [#4544](https://github.com/lushly-dev/afd/issues/4544) | Blocked on #4543 |
| 9, shared-rule report | [#4545](https://github.com/lushly-dev/afd/issues/4545) | Planned |
| 10, repeat the read | [#4546](https://github.com/lushly-dev/afd/issues/4546) | Blocked on #4539, #4540 and #4541 |
| The `store-check` gap on PostgreSQL | [#4548](https://github.com/lushly-dev/afd/issues/4548) | Planned |

The three follow-up rows these issues replace now name them: the two this review raised, and the row of
2026-12-03 that asks for a task's input cases in the next suite version (#4543).

**Left open, the owner's.** Whether removing the default bodies also raises `STORE_TRAITS_VERSION`. The owner
agreed to the removal and its timing; the version was not decided. It is written down in #4543 with both
sides. One fact found while filing, and corrected by this change's review: the traits version is held in
the manifest of a space archive, in the embedded store's `meta` table and in every certification
report, which must match it exactly. PostgreSQL keeps no traits version of its own: it holds it only
inside the certification reports it stores. A store or workspace backup's manifest does not record it.
Restore already refuses a space archive whose manifest names a traits version below 3. So a bump may
need a migration of embedded stores and a rule for older archives. That was read by search, not worked
through.

**Not done.** No Rust was built or run. No issue was started. The epic now holds 94 sub-issues of the 100 a
parent may have, so it will need thinning or a child epic before much more is filed under it.
