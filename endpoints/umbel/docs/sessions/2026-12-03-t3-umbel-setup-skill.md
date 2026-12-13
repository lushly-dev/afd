# Set up a local instance, slice 3: the setup skill

- Date: 2026-12-03
- Area: every other area
- Pull request: [#4002](https://github.com/lushly-dev/afd/pull/4002), on `t3/umbel-setup-skill` (part of [#3700](https://github.com/lushly-dev/afd/issues/3700))

Slice 3 of the [approach](https://github.com/lushly-dev/afd/issues/3700#issuecomment-7339151451)
as the [owner decided it](https://github.com/lushly-dev/afd/issues/3700#issuecomment-7356587287).
[`skills/setup-local/SKILL.md`](../../src/skills/setup-umbel/SKILL.md) is the skill an agent follows to
set up a local instance for Claude Code, outside `.claude/skills/` (decision 1). It holds no
configuration or settings of its own: it asks for the workspace, whether to capture and the plugins
(`memory` and `context`; `ideas` is slice 4), shows `init --plugins memory,context --dry-run` and
runs it on a yes, requires a healthy doctor with both plugins loaded, and adds the server with
`claude mcp add --scope user` (`--workspace` before the verb). For capture it offers the user
settings file or a project's `.claude/settings.local.json`, never the project's shared
`.claude/settings.json`, since the hooks name the person's workspace path; copies the file with
`cp -p` to a `.umbel-new` file beside it, so the new file keeps its permissions, and writes
`print-settings --merge --workspace` over that copy; shows the `diff`; and on an explicit yes keeps
a `.umbel-backup-<UTC timestamp>` copy, also with `cp -p`, and renames the new file over the old
(decision 2). It says what to do for a symbolic link, a refusal (stop before the `diff`, which itself exits 1
when the files differ) and a file or directory that does not exist yet.
On a no it prints the fragment and points at the README. The workspace goes into each hook command,
so no shell profile is edited (decision 3). Where the hooks are in place, it leaves the person a
check for their next session, since capture can't be proved in the session doing the setup, and it
says how to undo each step.

`first-party/tests/it/setup_skill.rs` walks the skill as written on a temporary home: both `init`s
(the dry run prints the README's capture instance and writes nothing), the doctor, the plugin list
(both loaded; a workspace kept from before may lack them, and the skill stops there), the server its
`claude mcp add` line starts answering `workspace-show` over stdio, then the five lines of the
settings write in their order (each operand checked) on an invented settings file with a key and a
hook of its own, kept at mode 0600, which the new file and the backup keep on Unix; a second merge
that changes nothing, the fragment printed on a no, a fact remembered at a terminal, the committed
synthetic session through the merged hooks (against a decoy `UMBEL_WORKSPACE` that would refuse
every call, so the hooks' own `--workspace` is what finds the workspace), `umbel-hook status`, a
recall of transcript episodes and a forget. Every `umbel-first-party` and `umbel-hook` command in
the skill's `sh` blocks must be one the walk runs. A second test checks that both copies of the
settings file use `cp -p` and that the skill covers a symbolic link, and a third that the README
anchors the skill links exist and that the README links the skill. `support/binary.rs`'s `scrub` is now public
for it. Umbel's README names the skill as the first way in, under "Build and run", and at the end
of "Capture sessions with umbel-hook", and its paragraph on which settings file now names
`.claude/settings.local.json` for a project. The Ideas README's "A local instance" names the skill
too, and says its instance with `ideas` is still written by hand.

The jobs are two new scenarios beside slice 1's, in `docs/setup/scenarios/`:
`02-keep-an-existing-workspace` and `03-recover-from-an-unhealthy-doctor`, on the registry commands
the skill's checks call (`workspace-doctor`, `plugin-list`). Their headers say what a scenario
cannot express: not running `init` on a kept workspace, and the person's edit that fixes an
unhealthy one. `scripts/check-doc-scenarios.mjs` validates them.

Verified 2026-12-03 on Linux: `cargo test --locked -p umbel-first-party --test it -- setup_skill
hook_readme ideas_first_use` (15 passed), `cargo clippy --locked -p umbel-first-party --all-targets
-- -D warnings` clean, and `scripts/check-doc-scenarios.mjs` validates the three setup scenarios.
Each fault put into the skill one at a time failed the walk, and the skill was restored after each:
the merge without `--workspace`, the backup or the new file in another directory, `--workspace`
after `serve`, an extra command the walk does not run, either copy without `-p`, and a `diff` of
the wrong file.

Reviewed 2026-12-03 by Opus 5.5 (high) and Gemini 4 Neon (high), then a focused pass on the fixes
by Opus 5.5 (medium), which approved them and found two more, both taken: a refused merge needed to
stop before the `diff`, and a missing directory fails the redirect before `print-settings` runs. Both high-effort reviewers found that the first draft
deferred the Ideas README's link for a reason that was false (the plugin isolation gate counts only
`src/`, `wit/` and `schemas/` as host code, which this change does not touch), and that it dropped
the approach's two scenarios; both are now in. Their other findings, all taken: the rename made a
0600 settings file world-readable and replaced a symbolic link; a project's shared
`.claude/settings.json` would have committed the person's workspace path; a missing file or
directory, or a refused merge, was not handled; step 7's checks assumed capture was wired; the
`diff` line was not checked; paths were compared as strings, which fails on Windows; the hook
commands were split without unquoting; and a relative workspace would have broken the server and
the hooks.
