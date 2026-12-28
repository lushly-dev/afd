# Respect `asOf.recorded` in `memory-show` fallback and history

- Date: 2026-12-27
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-6261`

For [#6261](https://github.com/lushly-dev/afd/issues/6261), found in study
[#6234](https://github.com/lushly-dev/afd/issues/6234). When `memory_get` returned `None`
(either because no version existed yet at `asOf.recorded` or because the version on record
then was not valid at `asOf.valid`), `memory-show` fell back to the current open version
(`recorded_until.is_none()`) and returned the full unfiltered `memory_history` even when
`asOf.recorded` was explicitly supplied.

When the caller passes `asOf.recorded`, `memory-show` now filters `history` to versions with
`recorded_at <= asOf.recorded`, selects the fallback version covering `asOf.recorded` using
the half-open recorded interval (`recorded_at <= R < recorded_until`), and answers
`MEMORY_NOT_FOUND` (with a uniform suggestion noting `asOf.recorded` for every absence) if no
version was on record then. When `asOf.recorded` is omitted, the existing fallback and
history behavior is unchanged, preserving stale-clock compatibility
(`recorded_at_is_clamped_under_a_stale_clock`).

Verified on 2026-12-27: added `memory_show_respects_as_of_recorded_on_fallback_and_history`
in `endpoints/umbel/plugins/memory/tests/it/bitemporal.rs`, proved failing on base
`1809dbc4d037` via `report-test-changes.mjs --prove-added`, and passed `pnpm check`,
`umbel-plugin-memory` unit and integration tests, `cargo fmt`, and `clippy`.
