# Check space moves before opening embedded stores

- Date: 2026-12-28
- Area: phase 6, backends
- Branch: `t3/ready-lushly-dev-afd-6274`

For [#6274](https://github.com/lushly-dev/afd/issues/6274), a build without PostgreSQL refuses
an empty embedded space when another backend could hold it. Reconciliation also checks legacy
retirements and memory-only freezes. A missing database stops a switch before SQLite can create
one. Repeating an abort resumes retirement and reports the aborted target as unsynced.
The standalone doctor check leaves workspace keys alone and fails when it cannot open a workspace
with move marks.

On December 28, seven library regression cases reproduced the faults on `55a1f8951` with
`store-embedded` alone and with `store-postgres` enabled. They use temporary local workspaces.
