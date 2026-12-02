# Wiring umbel-hook into a harness, in a README section a test walks

- Date: 2026-12-01
- Area: every other area
- Issue: [#3699](https://github.com/lushly-dev/afd/issues/3699)
- Pull request: [#3704](https://github.com/lushly-dev/afd/pull/3704), on `t3/document-umbel-hook-harness`

Umbel's README has a section, "Capture sessions with umbel-hook", for a deployer wiring the phase 3
adapter into a harness: installing both binaries, the workspace with `memory` and `context`, what
`print-settings claude-code` prints and where it goes, `UMBEL_WORKSPACE`, `UMBEL_BIN`, `UMBEL_TASK`
and `XDG_STATE_HOME`, what the session start adds and what is captured and never captured, how a
failure shows (`umbel-hook status` and the doctor's `stores.capture`), turning capture off,
forgetting, and the `generic` profile. The Ideas README's local instance links it.

Found while writing it: the default session-start bundle never carries captured episodes, since
`context-bundle` runs its `episodic` section only when a request names it. The section says so, and
shows a fact remembered at a terminal as what the session start adds.

`first-party/tests/it/hook_readme.rs` walks the section: the printed settings against
`print-settings`, the instance without `context` (session start fails open with
`COMMAND_NOT_FOUND`, seen by `status` and the doctor, and cleared by the next capture), then as
written (the remembered fact at session start, the synthetic fixture through every hook the settings
name, `memory-recall` of private transcript episodes, both forgets), and every `umbel-first-party`,
`umbel-hook` and `cargo install` line in its `sh` blocks. The README shell-word reader moved from
`ideas_first_use.rs` to `first-party/tests/support/readme.rs` for both tests.

Verified 2026-12-01 with `cargo test --locked -p umbel-first-party --test it -- hook_readme::
ideas_first_use::`, and by mutation: a changed timeout, a misspelt `status`, `workspace doctr`, an
unknown flag on `memory-forget`, a wrong failure code in the prose, a changed `status` key, a
shared remembered fact, `context` dropped and the grant's space changed each fail the test. One
follow-up is in the every-other-area table: the Ideas README's parse check cannot see a misspelt
verb.
