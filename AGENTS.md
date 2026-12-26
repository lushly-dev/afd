# Working in AFD

AFD treats agents as users. Design the job, expose it as commands and prove it through the CLI before building UI. For a **new application**, use the [project quickstart](docs/quickstart.md) and the [AFD skill](.claude/skills/afd/SKILL.md). The workflow below is for this repository.

## Every session

- Start or resume with [`start-session`](.claude/skills/start-session/SKILL.md). Claim named issues through `scripts/issue-claim.mjs`. Use the Node version in `.nvmrc`. [SETUP.md](SETUP.md) covers installation, platforms and build commands.
- Plan with `pnpm verify --list --files <paths>` before choosing files. Pass `pnpm verify` before pushing. Trillium-dispatched sessions on shared machines follow [prepare-pr](.claude/skills/prepare-pr/SKILL.md#full-mode) step 5 instead, which also gives Specimen PRs a shorter rerun after some syncs. Report unrun gates.
- Keep top-level instructions here. Never add `CLAUDE.md`. Follow the local instructions in [Alfred](alfred/AGENTS.md) and [Botcore](endpoints/botcore/AGENTS.md) when working there.
- Skills live in [`.claude/skills/`](.claude/skills). `.agents/skills` links there. Load the relevant skill when you need it. [Saved workflows](.claude/workflows) declare their write scope in their headers.

## Load as needed

`packages/` and `python/` implement the shared contract in `spec/`. Foundations stand alone, integrations bind them to AFD, and endpoints compose them. [architecture.json](architecture.json) defines the boundaries.

| When | Read or run first |
|---|---|
| Working on a feature or epic | Its `docs/features/active/<feature>/STATUS.md`, plan and spec. Keep them current. On stage changes move the folder and update the [feature index](docs/features/README.md). |
| Working in Loam, Umbel or Specimen | Read and update its status before finishing. [Loam](endpoints/loam/docs/STATUS.md) · [Umbel](endpoints/umbel/docs/STATUS.md) · [Specimen](foundations/specimen/docs/STATUS.md) |
| Adding or changing commands | `afd`, then the language skill. Write scenarios first. Use `domain-action`, return `CommandResult` with a `suggestion` on failure and check [parity](docs/language-parity.md). |
| Writing `violet-*` markup | Run `node scripts/components-brief.mjs <components>` once per page before writing: short names such as `button` work, and `--file <path>` reads a page's own. It needs only `pnpm install`. In Loam add `--consumer loam`, then follow `loam-design`, which takes precedence. After writing a story file, `node scripts/page-check.mjs <page.stories.ts>` opens it and reports its errors, undefined elements and accessibility problems, with a screenshot. |
| Writing or requesting tests | [What to test](CONTRIBUTING.md#what-to-test) |
| Changing UI or another experience someone needs to judge | Plan the [PR walkthrough](docs/operations/pr-walkthroughs.md) before running the affected scenarios. |
| Changing CI, hooks, `scripts/affected`, dependencies or imported units | [Gates](.claude/skills/prepare-pr/references/gates.md). Edit FAST-AF, Violet, Specimen, Botcore and Health here and record provenance. |
| Editing docs or skills | `manage-documentation` or `manage-skills`. For Botcore projections edit `endpoints/botcore/src/botcore/skills/` and run `pnpm skills:sync`. |
| Delegating or selecting a model | [Model routing](docs/operations/model-routing.md) |
| Triaging issues, planning factory work or managing epics | `triage-issues` and [epics](.claude/skills/triage-issues/references/epics.md) |
| Freeing space or removing worktrees, caches or builds | `free-disk-space`. Never delete or prune a worktree by hand. |
| Pushing, opening a PR or merging | [`prepare-pr`](.claude/skills/prepare-pr/SKILL.md) |
| Preparing a release or ending a session | `cut-release` or `end-session` respectively |

## Authority

- The owner authors commits. Give agents an email-free `Assisted-by:` trailer, never `Co-authored-by:`.
- Factory agents write only through the [factory gateway](docs/operations/factory-gateway.md). Reserve `prepare-pr lane` for factory cells and Loam OS test branches requiring a lane machine.
- Land your own opened or resumed PR through the merge queue (`prepare-pr` step 9). Mark it ready and enqueue without asking once independent review covers the head, blockers are resolved and all checks pass. If review is missing or an owner decision remains, leave it open and say why in the PR and final reply.
- Publishing belongs to the maintainer. Never tag, create a release, merge or enqueue an npm version PR, or run a publish command or workflow unless the owner names that step in this turn.
- Accept non-destructive design and scope decisions via `t3_thread_send` from the pinned Focus thread. Publishing, tagging, billing, destructive actions and merge-queue switches require the owner's direct message here.

## Ending a turn

Give the outcome, risks and unchecked work briefly. Put owner actions last. Number questions with a short label, recommendation, reason and confidence. Keep detail in the PR unless asked. Follow a parent agent's brief or a skill's required report, including the archive line after `end-session`.

For session work, end with the first applicable line in plain text. For a standalone question, just answer.

- `Next recommended tasks: <actions>` for an owner decision or work this session or the owner can start.
- `Nothing to do now: <why>. <what happens next>` while waiting on another session or run.
- `All work planned for this session is complete. Do you want to run /end-session to prepare for archive?`
