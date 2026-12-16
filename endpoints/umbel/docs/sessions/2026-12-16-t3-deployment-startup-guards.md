# Shared deployment refuses a damaged stored cursor

- Date: 2026-12-16
- Area: phase 6, backends
- Branch: `t3/deployment-startup-guards`

For #5360, event-list and event-ack report WORKSPACE_UNHEALTHY when a shared stored
cursor is damaged. Only an operator can repair it. A sealed caller sees no path,
position or authentication details. Invalid caller input and replaceable local
cursor files keep their existing handling.

On 2026-12-16 the PostgreSQL 16 startup test failed on main at b658ac78c with
INVALID_CURSOR. The test now checks both commands after mirror tampering, including
their recovery guidance, error privacy and preservation of the damaged bytes.
The backends job omits deployment tests. The factory manager has the coverage report.
