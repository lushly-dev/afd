---
'@lushly-dev/specimen': minor
'@lushly-dev/specimen-afd': minor
'@lushly-dev/specimen-cli': minor
---

Add Design Decisions Phase 6 variant lifecycle commands (`decision-discard` and `decision-restore`) across Specimen, `@lushly-dev/specimen-afd`, `@lushly-dev/specimen-cli`, and `endpoints/specimen-server` (#2214).

- **`decision-discard`** (`mutation: true`, `confirmPrompt`): moves kept variants of a current choice decision to `discarded`, records the current git revision in `discardedAt`, returns deletable exports (`module`, `exportName`) and `revision`, and refuses discarding the chosen variant (`CHOSEN_VARIANT` pointing to `supersedes`) or unknown variants (`VARIANT_NOT_FOUND`).
- **`decision-restore`** (`mutation: true`, `confirmPrompt`): moves discarded variants back to `kept` when their specimen exports still exist in the codebase, clearing their `discardedAt` entry; refuses missing exports with `EXPORT_MISSING` naming the missing export and `discardedAt` revision.
- Both commands enforce `confirmations: 'require-human'` form elicitation over MCP on `endpoints/specimen-server` and expose `--decision` / `--variants` flags plus positional arguments on `specimen-cli`.
- `decision-discard` and `decision-restore` are appended at indices 48–49 of `createSpecimenCommands`'s `readonly` return tuple (all 48 existing elements and the rest of the signature are unchanged). Note: callers asserting exact tuple length (`ReturnType<typeof createSpecimenCommands>['length']`) or using fixed-arity destructuring without a rest element will see a type error; iterating, spreading, registering, and indexing `0..47` remain compatible, and widening to `readonly ZodCommandDefinition[]` is deferred to the next `@lushly-dev/specimen-afd` major window.
