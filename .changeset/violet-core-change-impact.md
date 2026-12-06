---
'@lushly-dev/violet-core': minor
'@lushly-dev/violet-afd': patch
---

Change impact moves from violet-afd into `@lushly-dev/violet-core/analysis` ([#1781](https://github.com/lushly-dev/afd/issues/1781)):

- **`analyzeChangeImpact(scope, input, stamp)`** previews token changes on a node without writing them: who changes, who is shielded, how each node is reached and which constraint violations appear or clear. It stages each change through `addToken`, `overrideToken`, `subtractToken` or `resetToken` on an overlay of the store, drawing from `stamp` as a real change would, and returns the report with the node. It throws `NodeNotFoundError` for a missing node, `ChangePreviewError` (with the refused `change` and the `cause` its function threw) for a change that would be refused, and a `TokenDomainError` when the change reaches more than `MAX_MATRIX_NODES` nodes. A bound caller's changes stay inside its branch: a node outside it is refused as a missing node is, and the preview covers only the branch's nodes. It names sources only within the branch or on its ancestors.
- **Schemas and helpers:** `ChangeImpactInputSchema`, `ChangeImpactReportSchema`, `ImpactChangeSchema`, `ImpactEffectSchema`, `ImpactViaSchema`, `ImpactApplyStepSchema`, `MAX_IMPACT_CHANGES` and `describeImpactSummary`.

violet-afd's `violet-change-impact` wraps it and answers as before; a refused change still reads as its token command's refusal, scope-aware suggestion included. Calling the handler directly with a node-bound key and a node that does not exist now gets the bound caller's usual not-found answer.
