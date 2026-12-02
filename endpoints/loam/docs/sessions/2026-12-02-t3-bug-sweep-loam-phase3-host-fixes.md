# Loam bug sweep: phase 3 persona nits and phase 6 host follow-ups

- Date: 2026-12-02
- Area: every other area
- Issues: [#3844](https://github.com/lushly-dev/afd/issues/3844), [#3835](https://github.com/lushly-dev/afd/issues/3835),
  [#3834](https://github.com/lushly-dev/afd/issues/3834), [#3832](https://github.com/lushly-dev/afd/issues/3832),
  [#3823](https://github.com/lushly-dev/afd/issues/3823), on `t3/bug-sweep-loam-phase3-host-fixes`

Five bugs, each with a test that fails without its fix (checked by reverting the source and
running the test, 2026-12-02):

- **#3832:** `agent-member-settle` writes every suspension in one atomic store batch
  (`writeAll` in `agent-members.ts`). Unit: a store whose batch fails on the second agent's
  row leaves both agents active.
- **#3835:** the hosted relay keeps a set of controllers per `(person, instance, binding, id)`,
  so a request landing never drops another's entry, and a `notifications/cancelled` aborts
  every request in flight with that id. Units for both landing orders.
- **#3834:** the kernel's events gain `personChanged`, set beside `actorChanged` only when the
  person is another one (a same-person membership settle sets `actorChanged` alone). Once the
  chrome has called `startInstances`, a `personChanged` event with a person signed in runs it
  again (a sign-out runs none), so a shell whose surfaces had started discovers for the next
  person. Unit: `kernel/src/apps/rediscover.test.ts` (a sign-in, another tab's settle, a
  sign-out, a same-person settle). A shell that boots signed out already starts its surfaces on
  the sign-in's re-read since #3110, so the hosted relay suites no longer call
  `app-instance-refresh` after signing in (phase 6 step 6's deviation 8): they wait for that
  discovery. Review: Opus 5.5 high and Gemini 4 Neon high; Neon's blocker (a sign-out also
  marked `personChanged` and ran refused refreshes) is fixed; Opus's in-flight discovery across
  a change of person is #3861.
- **#3823:** `dev` draws a free port it will record from 20000 to 32767 (`DEV_PORT_RANGE`),
  below every default ephemeral range, falling back to the system's after eight taken ports.
  Unit in `dev.test.ts`.
- **#3844:** the shell clears the persona only on `leavesPerson` (`personChanged` or a
  successful `auth-*`); `RailBands.setEmphasis` skips identical apps and, from `#readPersona`
  when the caller reads the rail next, does not render; the persona sweep's `local` halves
  differ in project and landing; `persona-set` of the active persona applies an undo's
  `appearance` alone. Units in `events.test.ts`, `rail-bands.test.ts` and `persona.test.ts`,
  and a Chromium case counting the rail's renders in `persona.test.ts`.

Verified 2026-12-02: the touched kernel, chrome and host units; the Chromium persona suite;
`test/hosted/relay.test.ts`, `relay-limits.test.ts` and `identity.test.ts` (50 passed). The
full `pnpm verify` result is in the pull request.
