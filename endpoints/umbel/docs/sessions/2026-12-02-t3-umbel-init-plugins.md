# Set up a local instance, slice 1: `init --plugins`

- Date: 2026-12-02
- Area: every other area
- Pull request: [#3869](https://github.com/lushly-dev/afd/pull/3869), on `t3/umbel-init-plugins` (part of [#3700](https://github.com/lushly-dev/afd/issues/3700))

Slice 1 of the [approach](https://github.com/lushly-dev/afd/issues/3700#issuecomment-7339151451)
as the [owner decided it](https://github.com/lushly-dev/afd/issues/3700#issuecomment-7356587287).
`init` gains `--plugins <list>` and `--dry-run`. It stays a CLI verb (`RESERVED_VERBS`), never a
registry command: it runs before a workspace exists and writes a file at a path the caller names,
which stays off MCP as `skill-export` does. Every binary built on `cli::run_as` gets the option,
and each resolves the names against the plugins it compiles in: `umbel` has none and refuses any,
pointing at `umbel-first-party`; `umbel-first-party`, `umbel-memory` and `umbel-knowledge` take the
plugins they have. Each named plugin is enabled as `source = "compiled:<id>"`, and every write grant
its manifest declares (those that need an allow list) is allowed for `main`, or `main/*` for the
grants that list collections (`content_write`, `documents_write`): decision 4, for a local
single-person workspace. Each of `umbel-first-party`'s seven plugins, enabled alone this way, opens
healthy; `ideas` still needs a space person, the page and `first_class_tools` for its own walk
(slice 4). A binary that passes no name of its own (`umbel-memory`, `loam-os`) names itself in the
suggestion, from its path. `configure` now also runs on a workspace held only in memory, to read
the compiled plugins, so `cli::run` and `HostBuilder::workspace` say it must open nothing there.
A plain `init`'s result gains `"plugins": []`, an added key. `init` writes no hosted mode, and it never changes an existing
`umbel.toml`, hosted or local: with `--plugins` or `--dry-run` a directory that holds one is refused
`ALREADY_EXISTS` before anything is written, with a suggestion to run the doctor and edit
`[plugins]` by hand. Refusing beats a merge: a TOML rewrite drops the person's comments and layout,
a merge would reach hosted workspaces' grants that decision 4 leaves alone, and the setup skill keeps
an existing workspace anyway. An unknown name is `PLUGIN_NOT_FOUND` with the compiled plugins in its
suggestion, and a name given twice `INVALID_INPUT`. The job is
[`docs/setup/scenarios/01-start-a-capture-instance.scenario.yaml`](../setup/scenarios/01-start-a-capture-instance.scenario.yaml),
whose header says what a scenario cannot express: the `init` step itself.

Umbel's README section "Capture sessions with umbel-hook" now runs `init --plugins memory,context`
(with `--dry-run` first) instead of a hand-written file, and `hook_readme.rs` checks that the file
it shows is byte for byte what the dry run prints and the run writes, that the workspace opens
healthy with both plugins loaded, that a second run leaves it unchanged, and the refusals. The Ideas
README's local instance stays hand-written, since `init` writes no space person, page or
`first_class_tools` yet (slice 4). Its note on `init --plugins` follows in a separate pull request,
because the plugin isolation gate refuses one that changes both a plugin and host code;
`ideas_first_use.rs` checks that its plugin tables
agree with `init --plugins memory,ideas --dry-run` apart from the space name, and that the context
table its capture paragraph names is the one `init --plugins context` writes.

Verified 2026-12-02: `cargo test -p umbel-first-party --test it -- hook_readme ideas_first_use`
(12 passed) and `cargo test -p umbel --test it -- cli::init` (2 passed); `cargo fmt --all --check`
and `cargo clippy -p umbel -p umbel-first-party --all-targets -- -D warnings` clean;
`scripts/check-doc-scenarios.mjs` validates the scenario. Each new test was seen red first: with
the write grants dropped, the README init test and the Ideas tables test failed; with the duplicate
check removed, the refusal test got `WORKSPACE_CONFIG_INVALID`; with `--dry-run`'s existing-file
check removed, the stock CLI test failed.
