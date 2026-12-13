# Set up a local instance, slice 4: Ideas in the setup skill

- Date: 2026-12-03
- Area: every other area
- Pull request: [#4024](https://github.com/lushly-dev/afd/pull/4024), on `t3/umbel-ideas-setup-skill` (part of [#3700](https://github.com/lushly-dev/afd/issues/3700))

Slice 4 of the [approach](https://github.com/lushly-dev/afd/issues/3700#issuecomment-7339151451),
the last, as the [owner decided it](https://github.com/lushly-dev/afd/issues/3700#issuecomment-7356587287)
(decision 5: `ideas` after the capture path). [The setup skill](../../src/skills/setup-umbel/SKILL.md)
now asks whether the person wants their ideas kept, says that no command deletes an idea, and with
a yes runs `init --plugins memory,context,ideas` after its dry run. `init` writes no space person,
no `default_access`, no review page and no first-class tools, and no command writes them, so the
skill shows those lines in a TOML block with the dry run's output, asks for one yes that covers
both, then appends them unchanged. `ideas` is named last because `init` writes its
`records_write` grant as the file's last table, and the block's first line, `default_access =
"space"`, has to land in it. The space is `main` and its person `human:local`, whom the agent acts
for through `init`'s `on_behalf_of = "local"`. The skill relays the doctor's `person.local`
warning (the page has no sign-in), checks the plugin with `ideas-guide` and `ideas-match`, which
save nothing (it captures no test idea, since none can be deleted), points at the Ideas README's
review steps for the next sessions and at "Leaving with everything" for undo.

Before appending, the agent checks that the dry run ends with that grant table and stops
otherwise: with another order the line can land in another plugin's grant, where it is valid (for
`context,ideas,memory`, memory's, which would share the person's remembered facts while the doctor
stays healthy). The page's bullet says it has no sign-in before the person is asked, and a port
other than 7421 is changed before the yes, so the yes covers the lines as written.

A small CLI addition would remove the hand-written step and the ordering hazard: `init` writing a
space person for the default space, the ideas grant's `default_access`, `[person.local]` and
`mcp.first_class_tools`. It is host code under `src/cli/` and `src/workspace/`, which the plugin
isolation gate keeps out of a PR that changes `plugins/`, and its shape is a decision, so it was not
built here: [#4023](https://github.com/lushly-dev/afd/issues/4023), a sub-issue of #3700. The
approved approach named slice 4 "`ideas` through `init --plugins`", so whether this hand-written
block is acceptable in the meantime is the owner's decision, recorded on the pull request.

`first-party/tests/it/setup_skill.rs` gains `the_skill_sets_up_ideas_on_a_temporary_home`. It
walks the skill's commands with `ideas`: the dry run (it writes nothing and ends in the `ideas`
grant table), `init`, the skill's TOML block appended as written (parsed back: `default_access` is
in the grant, the person is `human:local`), a healthy doctor whose only non-passing check is
`person.local`, the three plugins loaded, the skill's `ideas-guide` and `ideas-match` (no
candidates, nothing pending), then the agent's first use over stdio: the first-class tools listed,
an `ideas-capture` of two invented statements whose records carry the access `space`, an
`ideas-match` that ranks the nearer one first as a seed, and an `ideas-find` at the terminal that
sees both. The capture walk now skips the commands for ideas, and each test requires every command
of its kind in the skill to be walked. The anchor test also checks the skill's links into the
Ideas README, and that the Ideas README links the skill.

The new job is `docs/setup/scenarios/04-start-an-ideas-instance.scenario.yaml`, on the registry
commands the walk calls (`workspace-doctor`, `plugin-list`, `ideas-capture`, `ideas-match`). Umbel's
README says the skill sets up Ideas if you want it, and the Ideas README's "A local instance" says
what the skill runs and appends, in place of "not this plugin yet".

Verified 2026-12-03 on Linux: `cargo test --locked -p umbel-first-party --test it -- setup_skill
hook_readme ideas_first_use` (16 passed), `cargo fmt --all --check`, `cargo clippy --locked -p
umbel-first-party --all-targets -- -D warnings` clean, `pnpm check` green, and
`scripts/check-doc-scenarios.mjs` validates the four setup scenarios.

Reviewed 2026-12-03 by Opus 5.5 (high) and Gemini 4 Neon (high). Both found the ordering hazard
above, each by running `--plugins context,ideas,memory` with the block appended on a temporary
directory: a healthy doctor, `default_access` in memory's grant and ideas captured private. Opus 5.5 also raised the owner's decision on the hand-written block (the approved slice 4
was `ideas` through `init --plugins`), the follow-up recorded nowhere, and the port advice that
contradicted "unchanged"; Gemini 4 Neon the page's missing sign-in warning before the yes, the
intro's "Every step is a command", the walk's split that left an `umbel-hook` command naming ideas
in neither test, and this paragraph's absence. All are taken; the owner's decision stays open. A
focused pass on the fixes by Opus 5.5 (medium) found that the parts' explanation came after the
yes, so the agent now explains them before it asks.
