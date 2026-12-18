# MCP 2026-07-28 upgrade: status

Read this before the [proposal](proposal.md). Last reconciled 2026-11-13 against `main` at
`1024546b`, using merged history, the shared contract and GitHub issue state. This audit did not
rerun protocol or conformance suites. Phase 8 and the maintainer questions were updated 2026-12-18 from
the [decision record](https://github.com/lushly-dev/afd/issues/469#issuecomment-7849183834).

## Delivery

| Scope | State | Evidence / remaining gate |
| --- | --- | --- |
| Phases 0 to 6: spike, dual-era servers and clients, tool fields, conformance and migration docs | Done for the recorded scope | #391 to #396; [migration guide](migration.md), [protocol acceptance index](../../../../spec/protocol-conformance.md) |
| Phase 5's deferred structured results | Done | Rust implemented `structuredContent` and `outputSchema` in #523; Python and C++ (`afd::mcp_stdio`) on branch `lush/fleet-465-structured-content-parity`, closing [#465](https://github.com/lushly-dev/afd/issues/465) |
| Phase 5's deferred metadata | Partially delivered | `title` (#585) and the meta-tool `meta` argument (#589) landed; `x-mcp-header` was not adopted. See [command metadata](../../../../spec/command-metadata.md) |
| Phase 7: separate follow-on proposals | Proposals delivered (#407), implementations tracked separately | [Confirmations](../mcp-confirmations/STATUS.md), [authorization](../mcp-authorization/STATUS.md), [progress](../../proposed/mcp-progress/mcp-progress.proposal.md), [tasks](../mcp-tasks/STATUS.md) |
| Phase 8: legacy removal | Scope decided; removal tracked separately | Legacy SSE and message transport: `afd-npm` 4.0 ([#5337](https://github.com/lushly-dev/afd/issues/5337)) and the Python round ([#5329](https://github.com/lushly-dev/afd/issues/5329)), after internal callers migrate. Rust: deprecated port types and re-exports only ([#5335](https://github.com/lushly-dev/afd/issues/5335)). [Scope and what stays](proposal.md#phase-8-legacy-removal-next-major) |
| Maintainer questions 4, 5, 6 and 8 | Answered 2026-12-18 | [Answers](proposal.md#9-open-questions-for-the-maintainer), from [#469](https://github.com/lushly-dev/afd/issues/469) |

## Closure

Closed as complete on 2026-11-14 for phases 0 to 7. Python and C++ structured results, which
continued in [#465](https://github.com/lushly-dev/afd/issues/465), are done.

The remaining maintenance decisions from [#469](https://github.com/lushly-dev/afd/issues/469) are recorded in the
[proposal](proposal.md#9-open-questions-for-the-maintainer). Phase 8's removals belong to their own issues and
keep every admission and release gate; this plan adds no date cutoff. Authorization was delivered for
TypeScript, Python and Rust under [#1552](https://github.com/lushly-dev/afd/issues/1552)
([status](../mcp-authorization/STATUS.md)); C++ stays stdio-only. Follow-on proposals being written does
not mean their implementations are complete.
