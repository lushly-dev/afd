# Hosted Violet: status

Epic: [#3629](https://github.com/lushly-dev/afd/issues/3629). File new work for this area as a
sub-issue of the epic.

Read this before the [proposal](hosted-violet.proposal.md). It records exactly what is done and
what is not, so an agent never has to scan the code to learn what is current.

## How to keep this file

- "Done" means merged to `main` with evidence linked. Anything else is "open", "in progress",
  "blocked" or "deferred", with what remains or blocks it spelled out.
- Each pull request edits only its own row under [Phases](#phases) or
  [Decisions](#decisions) and appends a row to the [Session log](#session-log). Do not add a
  running sentence saying which phases are done, blocked or next.
- Record how you verified it, the command or check, and the absolute date.
- Write down follow-ups that are not yet issues in [Follow-ups](#follow-ups), with the date and
  who raised them. Link the issue when one exists.
- Never delete history. Mark an entry superseded and point to what replaced it.

## Status block

- **State:** proposed on 2026-11-30 under epic
  [#3629](https://github.com/lushly-dev/afd/issues/3629). Each phase's state is on its own row
  below.
- **Baseline:** read on 2026-11-30 against `main` at `fe586d3bc`. The API application in the
  private Violet repository was not read.
- **Jobs:** nineteen, twelve as scenario files in [`scenarios/`](scenarios/), against nine
  drafted commands and eight error codes. The scenario checks passed on 2026-11-30 (12 of 12
  valid, 146 steps, 22 of 22 commands used, 8 of 8 error codes shown).
- **Walks:** two on 2026-11-30, each by a reader who did not write the plan: the first from
  three seats, the second of what the first added. What they changed and what was declined is
  in the [proposal's section 8](hosted-violet.proposal.md#8-what-the-walks-changed).
- **Tracked elsewhere:** command names and `defineCommand`
  ([#1781](https://github.com/lushly-dev/afd/issues/1781)); the file-driven workflows proved in
  a consumer ([#502](https://github.com/lushly-dev/afd/issues/502)); the evaluation of the
  private applications (lushly-dev/violet#140).

## Decisions

The owner's, from the [proposal's section 11](hosted-violet.proposal.md#11-for-the-owner).

| Decision | State |
| --- | --- |
| 1. Which applications come in, and the licence | Asked 2026-11-30 |
| 2. The release route for the service | Asked 2026-11-30 |
| 3. How a hosted change is reviewed, and whether a second key is enough | Asked 2026-11-30 |
| 4. Whether print is Violet's business | Asked 2026-11-30 |
| 5. The jobs: cut, add, rank | Asked 2026-11-30 |
| 6. Filing the gaps of section 3 | Asked 2026-11-30 |

## Phases

The phases, their order and what each waits on are in the
[proposal's section 6](hosted-violet.proposal.md#6-phases). GitHub labels stay on the linked
issues; this table records each phase's state and next gate.

| Phase | Issue | Scope | State | Notes / next gate |
| --- | --- | --- | --- | --- |
| A1 | [#3630](https://github.com/lushly-dev/afd/issues/3630) | The API application and its migrations as `endpoints/violet-service`; the two skipped hosted-migration cases run | Blocked | Decision 1, and the secret and history audit in lushly-dev/violet#140 |
| A2 | not filed | The local end-to-end gate: the service on `postgres:17`, the real runtime client, the sync workflow's fetch | Open | Waits on A1 |
| A3 | not filed | A command route on the service, a CLI path to it, `import.tree` through the instance | Open | Waits on A1 |
| A4 | [#3630](https://github.com/lushly-dev/afd/issues/3630) | The release unit and its route | Blocked | A1; decision 2 |
| B1 | not filed | Keys in the store with their node recorded, `violet-key-list`, `violet-key-revoke`, a revoked key refused | Open | Waits on A1 |
| B2 | [#3631](https://github.com/lushly-dev/afd/issues/3631) | A key bound to a node, enforced on every command and route | Open | Waits on B1 |
| B3 | [#3631](https://github.com/lushly-dev/afd/issues/3631) | The page's key | Open | Waits on B2 |
| C1a | not filed | `tokens-sync.yml` on a schedule, and the three out-of-date statements | Open | Waits on nothing |
| C1b | not filed | An event to registered webhooks when a change applies | Open | Waits on A1 |
| C2 | not filed | `ETag` and cache headers on node tokens, and revalidation in the runtime | Open | Waits on A1 |
| D | [#3632](https://github.com/lushly-dev/afd/issues/3632) | A disposable deployment proved end to end | Blocked | A1 to A3, B2, B3, C1b, C2; operator work |
| E1 | [#3633](https://github.com/lushly-dev/afd/issues/3633) | A scheduled export of the tree to a repository; first `export.tree` writing any tree, or another record | Open | Waits on A3 |
| E2 | [#3633](https://github.com/lushly-dev/afd/issues/3633) | Impact for a whole tree read a page at a time, then proposals and protected nodes | Blocked | Decision 3; B1 and B2 |
| F1 | [#3634](https://github.com/lushly-dev/afd/issues/3634) | Several `--from` directories | Open | Waits on nothing |
| F2 | [#3635](https://github.com/lushly-dev/afd/issues/3635) | A print export | Blocked | Decision 4 |

## Follow-ups

Not yet issues. Each was raised on 2026-11-30 by the session that wrote the plan or by one of
its readers.

| Follow-up | Where it is described | State |
| --- | --- | --- |
| Phases A2, A3, B1, C1a, C1b and C2 as sub-issues of the epic | Proposal, sections 3 and 6 | To file once decision 1 is made, since the fallback in section 5.1 changes what each one is. C1a can be filed at once |
| `CLI_NOT_PUBLISHED_NOTE` in `endpoints/violet-cli/src/cicd-templates.ts`, the first criterion of [#502](https://github.com/lushly-dev/afd/issues/502) and the "nothing was published" line of the [transition notes](../../complete/platform-monorepo/violet-transition.md) predate the previews published on 2026-11-16 | Proposal, section 3, gap 8 | Part of C1a |
| Tailwind and Lua are not in `HOSTED_EXPORT_FORMATS` | Proposal, section 3, gap 6 | Open |
| Putting a tree back after a direct or bulk write: undo on an unprotected node, restoring a removed node, restoring a tree from an export. It needs an `import.tree` that updates | Proposal, sections 8 and 12 | Out of this epic's scope; not filed |
| `WebhookDispatcher`'s node filter matches by id prefix, not by descent (`integrations/violet-afd/src/webhooks/dispatcher.ts`, `matchesNodeFilter`). The filter is wrong for any tree whose ids do not follow their parents' | Proposal, section 3, gap 3 | Open; phase C1b does not use it |
| `node.delete` does not check for nodes that copy from the node it removes, and the resolver reads a copy's source without checking that it is live, so the copier keeps a value from a node nobody can open (`integrations/violet-afd/src/commands/node/delete.ts`, `foundations/violet/packages/core/src/engine/resolver.ts`). Reported by the second walk and not checked first-hand | Proposal, section 8 | Open |

## Session log

| Date | Change | Evidence |
| --- | --- | --- |
| 2026-11-30 | The plan, twelve scenario files, this file and the feature index row; a step's `scope` in `scripts/check-doc-scenarios.mjs` | [#3648](https://github.com/lushly-dev/afd/pull/3648) |
