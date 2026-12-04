# Phase 6 follow-ups #3831 and #3827: the bin's lazy bootstrap, and the server's own backups

- Date: 2026-12-03
- Area: phase 6, hosts and distribution
- Pull request: [#4077](https://github.com/lushly-dev/afd/pull/4077)

- **#3831:** `host-bootstrap` imports `bootstrap.ts` when it runs, so `loam-host dev` of a `local`
  deployment no longer loads `loam-identity` and Better Auth. On a shared Linux machine (Node 26)
  importing the bin's `cli.js` took 0.54 to 0.66 s, down from 2.5 to 3.4 s: 252 modules, down from
  1,464. P6-H1's case for the bin now records every module it loads, fails if one is the provider's,
  and logs the bin's cold start (1,033 ms there, with the recording on).
- **#3827:** `start` backs up `loam.sqlite` and `auth.sqlite` on a schedule with a retention
  ([4.1](../phases/6-hosts/spec.md#41-the-servers-own-backups-3827-amended-2026-12-03), and
  [the guide](../guides/deploy.md#backups-and-restore) for restoring). Found while testing it:
  `integrity_check` on a read-only connection passes a row its table's `CHECK` refuses, so the copy
  is opened for writing to be checked.
- **The review** found that a backup could fill a volume the live databases share, that `doctor` could
  fail while one was made, that a set dated ahead hid the stale warning, and that the default
  directory was not checked. All are fixed, with a test for each.

Verified 2026-12-03 on Linux: `loam-host`'s units, `loam-manifest`'s, the hosted criterion's
`profile.test.ts` and `production/tls-profile.test.ts`, whose real `start` makes a set that `doctor`
reports. Not run on Windows: the copying process, its rename and the directory's ACL there are
covered by `backup.test.ts` only where that suite runs.
