---
"lushly-botcore": minor
---

### Added

- Every core command now has an audited host policy. The new `TOOL_POLICIES` (exported from `botcore`) declares the effects of the 43 commands that had none: the dev analysis checks, `disk_*`, `docs_*`, `gate_outcome_*`, `pr_*`, `research_*`, `skill_*` and `undo_*`. Effects that depend on a flag say so (`disk-reclaim --apply`, `skill-seed --dry-run`, `skill-index --write`, `pr-wait --persist-state`, `disk-setup --uninstall`), and paths inside the target are confined. Like `CDP_POLICIES`, these commands are admitted only when a host names them, so `build_host`'s default catalog is unchanged. `core_commands=(*CORE_POLICIES, *TOOL_POLICIES, *CDP_POLICIES)` admits every core command.
- The `botcore` CLI is generated from a managed host's catalog (`botcore.host_cli`): each core command is a subcommand whose options come from its input schema, and every call runs through the host's policy. New subcommands include `dev-lint`, `dev-test`, `dev-build`, `dev-check-*`, `docs-lint`, `docs-preflight`, `spec-*`, `skill-adopt`, `skill-index`, `skill-lint-workspace`, `research-query`, `undo-status`, `info-catalog` and `info-docs`. Existing subcommands keep their names, arguments and flags. A command whose quality verdict does not pass exits 1.
- Each Botcore plugin now states whether it is host-context-safe. The agents, LLM, memory and Teams plugins declare `host_context_safe = False`, and each docstring says why.

### Changed

- `botcore cdp ...` is generated from the catalog too. Aliases (`info` for `info-workspace`, `skill-lint-spec` for `skill-lint`) work but are not listed in `--help`.
- `skill_list`, `skill_status` and `skill_seed` confine each of their `plugin_dirs` to the target. Before, a host's caller could make them read, or seed from, skill folders anywhere on the machine.

### Fixed

- `botcore.commands.skill_lint` is the workspace skill-lint command again. Before, importing `botcore.commands.skill_lint` (the module) replaced it on the package.
- `skill_adopt` and `skill_unadopt` refuse a name that is not one folder of the skills directory (`../x`, `a/b`). Such a name could rewrite a `SKILL.md` outside it.
- `skill_lint_spec` with no path lints the host's target, not the process's working directory. The CLI still lints the working directory.
- `docs_preflight` runs its two checks through the host serving it. Before, it called the global registry, which a managed host leaves empty, so the call failed with `UNKNOWN_TOOL`.

### Breaking changes

- A CLI path argument that a policy confines must lie inside the workspace, and the call is refused with `INVALID_TARGET_OR_INPUT` otherwise. The workspace is the nearest folder above the working directory with a workspace marker. This covers `skill-lint PATH`, `dev-snapshot --path`, `cdp screenshot --path`, `cdp upload FILE_PATH`, `cdp trace-capture --path`, `cdp trace-summary PATH`, `cdp trace-query PATH`, `cdp launch` and `cdp attach --profile-dir`, and each `--plugin-dirs` folder of `skill-list`, `skill-status` and `skill-seed`. Relative paths still resolve from the shell's working directory. Before, these arguments could point anywhere. `failing-tests-read --file` likewise reads only a log inside the workspace, refused with `PATH_OUTSIDE_TARGET` otherwise; standard input carries any other log.
- `botcore.cli_cdp` and the click command objects `botcore.cli` exported (`info`, `skill_seed_cmd`, `disk_report_cmd` and the other `*_cmd` functions) are removed. Use the `cli` group, or call the commands through a host.
- `import botcore.commands.skill_lint as module` now gives the `skill_lint` function, not the module. `from botcore.commands.skill_lint import skill_lint_spec` is unaffected.
- The CLI's host takes the repository (the nearest folder holding `.git`) as its worktree. So `changeset-*` run from a unit of a repository whose root is an npm project is refused with `RELEASE_PROTOCOL_REQUIRED`, as on any managed host.
- A CLI command no longer runs when the workspace's Botcore configuration fails to load: it reports `HOST_UNAVAILABLE`. An exception inside a command now ends as a `COMMAND_EXECUTION_ERROR` result with exit 1, not a traceback.
