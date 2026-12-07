# Ideas capture at scale, on an idle run machine

- Date: 2026-12-07
- Area: the Ideas plugin, the records host
- Pull request: [#4589](https://github.com/lushly-dev/afd/pull/4589), on `t3/umbel-ideas-capture-idle-runs`

[#4567](https://github.com/lushly-dev/afd/pull/4567) added cases that time a whole 64-item `ideas-capture` through the
host at 25 000, 100 000 and 400 000 ideas (`capture_scale::capture_at_*`), beside the store-level
`records_scale::ideas_capture_at_*`. Its figures came from a busy Windows machine. This session ran those six cases
again on shadow-3, which was idle (1-minute load 1.0 to 3.7), at `92bdfa09d`, and recorded the figures in the
[host records specification](../plugins/ideas/host-records.spec.md#amendments-from-4022-capture-at-scale)
("On an idle run machine"). That closes [#4369](https://github.com/lushly-dev/afd/issues/4369).

**Measured.** On this 2013 processor a whole capture, words alone, took a median of 15.9 s at 25 000 ideas and
21.8 s at 100 000, against the 25-second deadline. At 400 000 the host's `ideas-match` alone passed the deadline.

**Found, for [#4534](https://github.com/lushly-dev/afd/issues/4534).** A test making one unkeyed 64-item capture into
an empty store, a refused call and a guide took 5.2 s of wall time, fixture included, but only 1.1 s of processor
time. Most of the rest is `fsync`: in a separate run of that test under `strace`, 149 of them took about 3.9 s. The store's connections run `synchronous=FULL`, so each committed write
syncs. Most of the processor time goes to opening new read-only SQLite connections, each of which parses the schema,
to read `meta`: twice in the host's per-call move probe, and once in the gate's handle binding. The gate's other
checks are small on Linux. The host's match stays about 2 s slower than the store's, which this does not explain.
The timing in `move_gate` and the frame-pointer build were made only on shadow-3 and are not in this pull request.

**Left.** In #4534: whether to sync less often (a durability decision), whether to reuse a connection for the
`meta` reads without weakening D240's checks, and whether capture gets a size limit with a clear refusal.
