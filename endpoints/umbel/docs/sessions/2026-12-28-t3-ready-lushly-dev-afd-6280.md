# Report an event line without a version as damage

- Date: 2026-12-28
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6280`

`HostProjection::event` (`endpoints/umbel/src/events/projection.rs`) reported a line that is JSON but
has no whole-number `version`, such as `{}` or `{"version":"bad"}`, as written by a newer Umbel, so
the advice was to upgrade and leave the line alone. It now reports damage, whose advice is
`umbel workspace doctor` or a rebuild. A higher version still asks for the upgrade
([#6280](https://github.com/lushly-dev/afd/issues/6280)).

Verified 2026-12-28: the extended `a_line_that_is_not_an_event_is_damage_named_for_the_log` failed
on base `b8c75489f` and passes with the fix (`cargo test --locked -p umbel --lib`). The pull request
runs the full workspace and PostgreSQL suites. Nothing is left.
