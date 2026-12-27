# An unchanged trust-record refresh answers with its generation alone

- Date: 2026-12-27
- Area: phase 6, hosts and distribution
- Pull request: on `t3/ready-lushly-dev-afd-5992`, for [#5992](https://github.com/lushly-dev/afd/issues/5992)

Every 60-second refresh of a visible hosted tab was sent the whole `trust-record-snapshot`, which `late-hosted` dropped when its `generation` was the one it held.

- **The question:** `trust-record-snapshot` takes `known`, the generation the page holds, and answers `{ generation, unchanged: true }` when it is still the one. Every read, access check, expiry and 24-hour clean-up runs first, so a change arrives at the same refresh as before.
- **When it is asked:** only on an ordinary refresh of a copy the page settled, or found the same, since it loaded. The page keeps that snapshot, as the copy holds it, in memory and takes `unchanged` as it sent again, so what follows an answer has one path. A server from before refuses `known`, and one with a small `request_body_bytes` may refuse the longer request; the page asks again at once without it, and not again until it reloads.
- **Size:** `late-hosted` had 5 bytes left under its ceiling, not the 104 last recorded. The settle's three copies of the same scoped table replacement now share one function: 16,445 to 16,304 bytes with this change in, the ceiling untouched.
- **Measured on real `loam-host` (`runDev`, `SqliteAdapter`, 60 synthetic projects), a browser kernel over the shell's own `server-call.ts`:** each unchanged refresh 26,846 to 313 bytes; ten idle minutes 268,460 to 3,130 bytes received and 880 to 1,700 sent. The server's store reads stay 6 for each refresh.
- **Test harness:** `scenarios/team-harness.ts` hands a unit's `answer` hook the whole snapshot, as those units fake a change in what the server says.

The issue's estimate of about 213 bytes left out the answer's `metadata` (`traceId`, `executionTimeMs`, `actorKind`).
