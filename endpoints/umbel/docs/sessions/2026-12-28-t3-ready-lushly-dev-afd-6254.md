# Resolve pattern links in `components-open`

- Date: 2026-12-28
- Area: the components plugin
- Branch: `t3/ready-lushly-dev-afd-6254`

For [#6254](https://github.com/lushly-dev/afd/issues/6254), found by study #6233.
`components-open` previously served raw `record.patterns` links without filtering
`approvalStatus` or applying catalog `patternBindings`, so it returned `proposed`
and `deprecated` patterns (which `components-pattern-open` hides), kept upstream
names for replaced patterns, and leaked `proposed` `keep` entries.

`components-open` now calls the shared `collect_pattern_bindings` and
`resolve_entry_patterns` (extracted from `brief.rs` into `brief_patterns.rs`)
whenever the requested sections include `"patterns"` and the component carries
pattern links, with `include_proposed = false` and no change to inputs or output
shape. When `library` is set and pattern resolution is needed, `pack::read_other_servable`
loads valid sibling libraries without re-reading the named library and skips
invalid siblings so section 9.1 recovery still works; if sibling reads exceed
the 16 MiB host limit, `PACK_TOO_LARGE` advises omitting `"patterns"` from
`sections`. `skip` validation runs before sibling reads so malformed `skip`
calls return `COMPONENTS_INVALID`.

Updated `README.md` (Limits) and `endpoints/umbel/docs/plugins/components/spec.md`
(sections 3.1, 8.2 and 9). Verified on 2026-12-28 with `cargo test --locked -p
umbel-plugin-components` (45 unit, 221 integration), `cargo clippy` (native and
`wasm32-wasip2`), `cargo build --release --target wasm32-wasip2 -p
umbel-plugin-components --features component`, and `pnpm check`.
