# General `init` options, so the setup skill appends no TOML

- Date: 2026-12-04
- Area: every other area
- Pull request: [#4127](https://github.com/lushly-dev/afd/pull/4127), on `t3/umbel-init-options` ([#4023](https://github.com/lushly-dev/afd/issues/4023), part of [#3700](https://github.com/lushly-dev/afd/issues/3700))

The owner chose [option 2](https://github.com/lushly-dev/afd/issues/4023) on 2026-12-04: general
`init` options, so the host knows nothing of any one plugin. `init` now takes
`--grant-access <plugin>.<grant>=<access>` (repeatable), `--person <principal>`,
`--person-page <bind>`, `--decision-ttl-s <n>` and `--first-class-tools <list>`. Each is written
into the table it names (`default_access` in `[plugins.<plugin>.grants.<grant>]`,
`[spaces.main] person`, `[person.local] enabled` and `bind`, `[person] decision_ttl_s`,
`[mcp] first_class_tools`), so the order of `--plugins` no longer matters and the hazard slice 4
recorded ([session](2026-12-03-t3-umbel-ideas-setup-skill.md)) is gone. The configuration version
stays 9, no hosted mode is written, `--dry-run` prints the result, the text still goes through the
parser before it is written, and an existing `umbel.toml` is still refused.

Each option is checked before anything is written and refused with `INVALID_INPUT` and a
suggestion. The checks share the parser's rules rather than copy them: `local_page_bind` (the
bind's spelling and loopback), `is_space_person` (`human:<id>`), `takes_default_access` (the grant
keys of the version `init` writes, so `memory_write` and `records_write`) and
`DefaultAccess::parse` were drawn out of the parser for both to call. `--grant-access` needs the
plugin in `--plugins` and a write grant its manifest declares; `--first-class-tools` takes at most
eight, each a command or pipeline that a plugin in `--plugins` exposes to MCP in its manifest, or
one the host itself exposes to MCP (`local_mcp_builtins`, which a unit test holds to a sealed
host with no plugin). `--person-page` is refused in a build without the `auth` feature.

[The setup skill](../../src/skills/setup-umbel/SKILL.md)'s Ideas step is now one command, its dry run
first, with each part's explanation on its flag; the TOML block and the "named last" check are
gone. `first-party/tests/it/setup_skill.rs` walks it: the exact options, the file equal to the dry
run, `default_access` in ideas' grant and none in memory's, a healthy doctor and an
`ideas-capture` whose records carry `space`. Its capture walk now finds commands by whole words,
since the Ideas line names `memory-remember` among its tools. The README command reader follows a
line ending in ` \`. `init_plugins.rs` checks `--plugins context,ideas,memory`, and
`tests/it/init_options.rs` covers every option and twenty refusals with two compiled fixtures.

Left: the [Ideas README](../../plugins/ideas/README.md)'s "A local instance" still says the
skill appends the lines `init` does not write. It is under `plugins/`, which the plugin isolation
gate keeps out of this host change, so it is corrected in a pull request of its own.

Verified 2026-12-04 on Linux: `cargo fmt --all --check`; `cargo clippy --locked -p umbel
-p umbel-first-party --all-targets -- -D warnings`, and `-p umbel --lib --no-default-features`
alone, with `--features cli` and with `--features store-postgres`, all clean; `cargo test
--locked -p umbel --lib` (487 passed);
`cargo test --locked -p umbel --test it` (1,340 passed, with the wasm components and `hello-mcp`
built first as `umbel.yml` builds them); `cargo test --locked -p umbel-first-party` (79 passed);
`node scripts/check-doc-lines.mjs`, `node scripts/check-doc-scenarios.mjs` and `pnpm check`
green. Not run here: the PostgreSQL test legs, the wasm32 clippy leg, Windows and macOS.

Two independent reviews (Opus 5.5 and Gemini 4 Neon, both high) found one blocker: a pipeline was
admitted to `--first-class-tools` whatever its steps needed, so `--plugins knowledge
--first-class-tools knowledge-refresh` wrote a workspace that did not open (`knowledge-refresh`
runs `sources-sync`). `init` now admits a pipeline only when every step is a command of a plugin
`--plugins` names; a pipeline with a host step is not offered, since `init` cannot tell that it
registers. Also fixed: an empty access in `--grant-access`, the refusal for a meta-tool such as
`afd-call`, and the suggestion for an existing workspace, which named only plugins. A test of
`--person-page` in a build without `auth` was not added: every test build of `umbel` gets `auth`
through its dev-dependencies, so it would never run. The Ideas README follow-up is
[#4092](https://github.com/lushly-dev/afd/issues/4092).
