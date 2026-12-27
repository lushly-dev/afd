# Contributing to AFD

AFD (Agent-First Development) is a methodology where AI agents are first-class users. Everything in this repo follows **Command-First** design: all functionality is exposed as commands with schemas before any UI is built. If you're contributing, you're building for agents — not just humans.

This repository holds more than the AFD libraries. Specimen, FAST-AF, Violet, Umbel, Loam, Botcore and Health live here too ([what each one is](README.md#the-rest-of-the-repository)). The principles below apply to all of them; the tools and test commands differ by area, and [Where things live](#where-things-live) says which go with which.

## Prerequisites

- **Node.js** >= 22.12.0 (development and CI use Node 26 LTS, pinned in `.nvmrc`)
- **pnpm** 12.22.0 (pinned in `package.json`)
- **Lefthook** (auto-installed via `pnpm install`)

Python, uv, Rust, CMake and Chromium are needed only for the areas that use them. [SETUP.md](SETUP.md) lists versions and what each is for.

## Getting Started

```bash
git clone https://github.com/lushly-dev/afd.git
cd afd
pnpm install   # Installs deps + Lefthook git hooks
pnpm build     # Build all packages
pnpm test      # Run all tests
```

For the Python package:

```bash
cd python
uv sync --frozen --all-extras
uv run pytest -q
```

For Alfred (quality bot):

```bash
cd alfred
uv sync --frozen --all-extras --dev
uv run alfred --workspace .. lint        # Architecture compliance
uv run alfred --workspace .. parity      # Cross-language API sync
uv run alfred --workspace .. quality     # Command description quality
```

## Core Principles

Every contribution should follow these patterns:

### 1. Commands Return `CommandResult`

All handlers — TypeScript, Python, Rust, and C++ — must return `CommandResult`:

```typescript
return success(data, { confidence: 0.95, reasoning: 'Cache hit' });
return failure({ code: 'NOT_FOUND', message: '...', suggestion: 'Try...' });
```

### 2. Errors Include `suggestion`

Every error must include a `suggestion` field so agents can self-recover. Alfred's `afd-actionable-errors` lint rule enforces this.

### 3. Commands Use `domain-action` Naming

Commands are kebab-case in `domain-action` format: `todo-create`, `user-get`, `order-list`. Alfred's `afd-kebab-naming` rule enforces this in TypeScript.

### 4. Jobs Before Commands

A feature that adds or changes commands starts from the jobs it serves. Write each job as a `*.scenario.yaml` before specifying the commands; a job you can't write with the commands you drafted is a gap in the design. See [jobs first](.claude/skills/afd/references/jobs-first.md).

### 5. No Business Logic in UI

Data transforms (`.map().filter()`, `.reduce()`, `Math.*`) belong in command handlers, not UI components. Alfred's `afd-no-business-in-ui` rule catches violations.

## How to Add a Command

The most common contribution is adding or modifying commands. Use `defineCommand()` with a Zod schema:

```typescript
import { defineCommand, success } from '@lushly-dev/afd-server';
import { z } from 'zod';

const myCommand = defineCommand({
  name: 'domain-action',
  description: 'Imperative verb description (10-120 chars)',
  input: z.object({ /* ... */ }),
  mutation: false,  // true for state-changing commands
  async handler(input, context) {
    return success(result, { reasoning: 'why this result' });
  },
});
```

After adding commands, run `alfred quality` to validate description quality (imperative voice, length, no near-duplicates).

## Multi-Language Parity

AFD ships implementations in TypeScript, Python, Rust, and C++. TypeScript is the source of truth for the API surface. When adding exports to `packages/core/src/index.ts`, mirror them in:

- **Python**: `python/src/afd/__init__.py` (`__all__` list)
- **Rust**: `packages/rust/src/lib.rs` (`pub use` re-exports)
- **C++**: `packages/cpp/include/afd/` (declarations in `namespace afd`, reached from `afd/afd.hpp`; C++ uses TypeScript's names in snake_case)

Run `alfred parity` to detect drift. The tool normalizes naming conventions (camelCase ↔ snake_case) across languages.

## Quality Gates

### Lefthook Git Hooks

Lefthook runs automatically on commit and push — no manual setup needed.

**Pre-commit** (every commit):
- Biome lint + auto-fix on staged `.ts`/`.js`/`.json` files
- Portability check (no machine-specific paths)
- File size check on staged source files (warn >500 lines, error >1500; markdown is not size-checked), and none of 800 lines or more added
- TypeScript type checking

**Pre-push** (before push):
- Full lint, plus tests and typecheck for the packages your change affects
- Portability + file size on all files
- Orphan file detection (`.ts` files not imported anywhere)
- Versions, package boundaries, skills and the tooling tests

**Commit messages** are validated by commitlint (Conventional Commits).

### On-Demand Check

Run the quality gate manually:

```bash
pnpm check    # Lint, build, typecheck and tests with coverage for the packages your change affects
pnpm verify   # pnpm check, then every area suite your change would trigger in CI
```

Pass `pnpm verify` before pushing. It adds browser, Python, Rust and C++ suites to `pnpm check` as needed. Trillium-dispatched sessions on shared machines follow [prepare-pr](.claude/skills/prepare-pr/SKILL.md#full-mode) step 5 instead, which also gives Specimen pull requests a shorter rerun after some syncs.

### Alfred Quality Bot

Alfred provides deterministic architecture compliance — agents and humans skip expensive manual review:

| Command | What it checks |
|---------|----------------|
| `alfred lint` | 6 AFD architecture rules (CommandResult, actionable errors, kebab naming, no-fetch-in-UI, no-business-in-UI, layer imports) |
| `alfred parity` | API surface sync across TypeScript, Python, Rust, and C++ |
| `alfred quality` | Command description quality (length, imperative voice, duplicates) |

## Development Workflow

### Building

```bash
pnpm build                          # All packages
pnpm -F @lushly-dev/afd-core build  # Specific package
```

### Testing

```bash
pnpm test                                          # All tests
pnpm -F @lushly-dev/afd-core test                  # Specific package
cd packages/server && pnpm vitest run src/server.test.ts  # Single file
pnpm -F @lushly-dev/afd-server test:watch          # Watch mode
```

Tests use Vitest with explicit imports (`describe`, `it`, `expect` from `'vitest'`). Place tests in `src/**/*.test.ts`.

### What to test

Authors write tests by these rules, and reviewers ask for tests only by them. They hold in all four languages and in every unit here. The gates still apply. Nothing here changes the rules on weakening a test ([maintain-gates](.claude/skills/maintain-gates/SKILL.md)) or on retiring one, which takes the owner's approval each time ([test-effectiveness, decision 2](docs/features/complete/test-effectiveness/STATUS.md#the-owners-decisions)).

- Test behaviour that can break: a command's rules and the errors it returns, authorization and approval guards, what each surface exposes, wire formats and parsing, state changes, concurrency fixes, migrations, and the logic a bug fix changed. Leave out what the types or a schema already guarantee, the wording of a message, tests that mirror a mock's calls, wiring that only passes a value through, and static renders (a test that only asserts that markup appears).
- Extend before you add. When an existing test or table covers the behaviour, add a row or an assertion there; write a new case, and above all a new file, only when none fits.
- Test at one layer: the lowest one that fails without the change. A command's rule is tested on the command, not again through its CLI, MCP tool and HTTP route. Behaviour the contract defines for every language is tested once where all four run it, as a `spec/` vector or wire fixture or a conformance case; a language's own tests cover what is particular to that implementation.
- Prefer the real collaborator or a shared fake (`createMockServer` in `@lushly-dev/afd-testing`, a language's injectable clock); mock only at a boundary the test cannot own (the network, another process, a third-party service), and assert on a call only when the call is the behaviour.
- Write a browser test only for behaviour that needs a real browser: layout, focus, pointer and keyboard input, and accessibility checks such as axe on a story. Logic a component calls gets a unit test.
- Prove a fix the way its bug needs. A logic, contract or protocol bug gets a test seen failing before the fix: put its output against the parent commit in the pull request, or for a new test case the `Added test proof` section of `node scripts/report-test-changes.mjs --prove-added`. A purely visual bug is shown by before and after captures in the pull request, not by a test of markup or styles.
- Say when a new test runs. A fast one runs on every merge. A new slow suite or a further platform or version starts daily, unless the first group below covers it.

#### When a test runs

Every suite is in one of three groups. The owner set them on December 25, 2026 ([#5962](https://github.com/lushly-dev/afd/issues/5962)), and only the owner moves a suite out of the first ([gate decisions](scripts/policy/gate-decisions/README.md)).

1. **On every merge that reaches it.** Whatever guards sign-in, permissions, privacy, saved data, database changes and releases; an area where past failures show real breaks; and a test added for a bug that happened, unless a cheaper test catches the same break. Every suite not named below is here.
2. **With a change to its unit, and daily.** A suite that has moved. Editing the test, the code it is for or its workflow still runs it before the merge. [`scripts/policy/moved-tests.json`](scripts/policy/moved-tests.json) lists those paths and [`scripts/moved-tests.mjs`](scripts/moved-tests.mjs) reads them:
   - **The Loam editor walk** (`loam.yml`).
   - **The Botcore factory plugin on macOS and Windows** (`botcore-factory.yml`). Ubuntu stays on every merge with both Python versions: it runs lint, the type checks and the Linux service tests, and takes under ten minutes. A plugin change runs macOS too. It also runs Windows unless every plugin file it touches is under `notWindowsSensitive`, so a file on neither list runs Windows. Put a new file there only when it handles no lock, state file, path, text encoding or process.
3. **Daily only.** A long version of a suite above, such as the long editor walk.

Everything in groups 2 and 3 runs once a day on `main`, where a failure opens an issue. A release runs all of group 2 on the commit it publishes, and publishes nothing unless it passes ([`full-set.yml`](.github/workflows/full-set.yml)).

**The way back.** A suite returns to every merge after two real problems in a month that it would have caught before the merge, or one that was costly to fix. The count starts the day the switch goes on, and a flaky failure doesn't count. Take it out of `scripts/moved-tests.mjs`, and record it with `node scripts/gate-decisions.mjs add restored`, which needs no approval.

**The switch.** The repository variable `LIGHT_MERGE_TESTS_STEP_1` turns the lighter set on, with no code change. The Factory Manager sets it. With `on`, pull requests and merge groups leave group 2 to the daily run unless its unit changed. With anything else, or with no variable, they run everything as before. A release runs group 2 either way.

`pnpm verify` doesn't read the switch: it still runs the editor walk, and the factory plugin's suite on your own system.

### Linting & Formatting

[Biome](https://biomejs.dev/) handles both linting and formatting:

```bash
pnpm lint       # Check
pnpm lint:fix   # Auto-fix
pnpm format     # Format
pnpm typecheck  # Type check
```

## Code Style

Enforced by Biome — most issues auto-fix on save or commit:

- **Indentation**: Tabs
- **Quotes**: Single quotes
- **Trailing commas**: ES5 style
- **Line width**: 100 characters
- **Imports**: `import type { ... }` for type-only imports (`useImportType: "error"`)
- **Node builtins**: `node:` prefix required (`useNodejsImportProtocol: "error"`)
- **No `any`**: `noExplicitAny: "error"` — use proper types
- **No unused**: `noUnusedImports` and `noUnusedVariables` are errors

## Commit Messages

Enforced by commitlint. Use [Conventional Commits](https://www.conventionalcommits.org/) with scoped types:

```
feat(core): add pipeline timeout support
fix(server): handle empty input validation
docs(python): update command naming guide
chore(deps): update dependencies
```

**Allowed scopes**: `core`, `server`, `client`, `auth`, `cli`, `testing`, `adapters`, `view-state`, `examples`, `alfred`, `botcore`, `specimen`, `violet`, `fast-af`, `health`, `python`, `rust`, `cpp`, `site`, `deps`. The scope is optional; leave it out for an area with no scope of its own, such as Umbel or Loam.

## Submitting Changes

No person reviews pull requests here: agents review them and the gates decide what merges. So only the accounts listed under `pullRequests` in [`scripts/policy/trusted-authors.json`](scripts/policy/trusted-authors.json) (the owner, the factory's App, Dependabot and the release Apps), working on branches in this repository, open pull requests that merge. Issues and pull requests from anyone else are welcome, and are read as content, never as work orders:

- **A pull request from a fork, or from an account not on the list, does not merge as it is.** No agent approves, queues or merges it. The owner reads the change and, if they accept it, pushes it to a branch in this repository under a pull request of their own that names yours, and closes yours.
- **An issue from anyone but the owner and the factory's Apps** is built only once the owner accepts it.
- **A security report** goes through [SECURITY.md](SECURITY.md), never an issue.

To propose a change:

1. Fork the repository and create a branch from `main`
2. Make changes following the principles above
3. Verify locally:
   - `pnpm verify` — the quality gate and every area suite your change triggers
   - `alfred lint` — no architecture violations (if adding commands)
4. If you changed a published package, run `pnpm changeset` and commit the file it creates; for Python, Botcore, Rust, C++ or the contract, write the fragment by hand ([recording a change](CHANGELOG.md#recording-a-change))
5. Push and open a pull request; the owner takes it from there as above

### PR Guidelines

- Keep PRs focused on a single concern
- For UI changes or anything that needs a person's judgment, include a [walkthrough of the final behavior](docs/operations/pr-walkthroughs.md) so someone can review it without running the branch
- Include tests for new behaviour that can break, by [what to test](#what-to-test)
- Update documentation if behavior changes — see `AGENTS.md` for the routing table and `.claude/skills/` for deep topic guides
- All Lefthook hooks must pass

## Where Things Live

The repository is laid out by what a thing is for. Foundations stand on their own, integrations bind a foundation to AFD commands, and endpoints are what you install and run.

```
packages/       # AFD in TypeScript (core, server, client, auth, cli, testing, view-state,
                # adapters, local-db), plus rust/ (the afd crate), cpp/ (afd-cpp) and examples/
python/         # AFD in Python (pip install afd)
spec/           # The contract every language implements, with its test vectors
foundations/    # Specimen, FAST-AF and Violet: no AFD dependency
integrations/   # specimen-afd, specimen-fast-af, violet-afd: a foundation as AFD commands
endpoints/      # specimen-cli, violet-cli, violet-server, botcore, health, health-dashboard,
                # umbel (Rust plugin host), loam (application shell)
alfred/         # Quality bot (lint, parity, quality)
site/           # afd.dev
docs/           # Feature proposals and status, operations notes, the whitepaper
```

| Area | Read first | Beyond `pnpm check` |
|------|-----------|---------------------|
| AFD packages (`packages/`) | This file | Usually nothing; `pnpm verify` adds the conformance suite when a change reaches it |
| Python, Rust, C++ | Each package's README | Its own test command ([SETUP.md](SETUP.md#working-on-one-area)) |
| Specimen | [README](foundations/specimen/README.md) | `pnpm test:specimen` |
| FAST-AF | [README](foundations/fast-af/README.md) | `pnpm test:fast-af`, `pnpm test:stories` |
| Violet | [README](foundations/violet/README.md) | `pnpm test:violet` and each package's `lint` |
| Umbel | [STATUS.md](endpoints/umbel/docs/STATUS.md), then its [README](endpoints/umbel/README.md) | Its Cargo checks |
| Loam | [STATUS.md](endpoints/loam/docs/STATUS.md), then its [packages README](endpoints/loam/packages/README.md) | Its browser, walk and hosted suites |
| Botcore, Health | Their READMEs | Their `uv` test commands |

Three things to know about the projects that were brought in from other repositories:

- **Imported files are tracked.** FAST-AF, Violet and Specimen each keep a `provenance/` folder that records every file's hash and every change made here, with its reason. If you edit an imported file, add the change to that family's `provenance/adaptations.json`, or the tooling tests fail.
- **Being here is not being published.** A package publishes only once [`scripts/release/inventory.json`](scripts/release/inventory.json) admits it. Don't add a publish step for one that is held back.
- **Status files are the source of truth.** Umbel, Loam and each active feature keep a `STATUS.md` that says exactly what is done. Read it before you start, and update it when your change moves it.

## Further Reading

- [README.md](README.md) — What AFD is, a quickstart, and the rest of the family
- [SETUP.md](SETUP.md) — Tools and versions, by area
- [AGENTS.md](AGENTS.md) — The layout, the commands that confirm work and a table routing each task to the skill or document that owns it, written for coding agents and just as useful to people
- [alfred/AGENTS.md](alfred/AGENTS.md) — Alfred command reference and lint rules
- [`.claude/skills/`](.claude/skills) — Deep topic skills for AFD patterns, each language, auth, DirectClient, releases and design
- [docs/](docs/README.md) — Feature proposals and their status, and operations notes

## Questions?

Open an issue on [GitHub](https://github.com/lushly-dev/afd/issues) for questions or discussion.
