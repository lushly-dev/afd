---
'@lushly-dev/violet-core': patch
'@lushly-dev/violet-afd': patch
---

Hosted Violet phase E2 (#3633): whole-tree paginated change impact, protected nodes, and proposals with two-key approval.

- **`violet-change-impact`**: lifts the 200-node cap so `impact.summary` always covers the whole tree while `nodes` returns a page (`limit` default 200, max 200; `offset` default 0) with `page: { offset, limit, total, hasMore }`. New exports from `@lushly-dev/violet-core/analysis`: `MAX_IMPACT_NODE_PAGE`, `ImpactPageSchema`, `ImpactNodeSchema`, `ImpactTokenSchema`, `affectedNodes`, `collectCopySources`, `summarizeImpact`, `scopeImpactReport`, and `impactsEqual`.
- **Protected nodes & `changes:approve` scope**: adds `Node.protected` (mutable via `violet-node-update` with `changes:approve` alone; combining `changes:approve` with any write scope is refused by `violet-key-create`, `violet-key-seed`, `violet-key-check`, and registry enforcement). Direct writes (`violet-token-*`, `violet-node-update`, `violet-node-delete`, `violet-import-json`, `violet-constraint-set`, `violet-specimen-set`) that reach a protected node are refused with `OPERATION_NOT_ALLOWED` without disclosing out-of-branch protected nodes to bound keys; shielded writes on an ancestor that do not change a protected node's effective value are still allowed.
- **Proposals**: adds durable proposal storage across Memory, SQLite, and Postgres (`Database.createProposal`, `getProposal`, `updateProposal`, `listProposals`, with `FOR UPDATE` locking in Postgres transactions) and six commands (`violet-proposal-create`, `violet-proposal-list`, `violet-proposal-get`, `violet-proposal-apply`, `violet-proposal-decline`, `violet-proposal-revert`). Proposals record whole-tree impact at creation, reject stale applies (`CONFLICT`, marking the proposal `stale`) and self-approval (`FORBIDDEN`), enforce bound-key branch isolation, and revert cleanly via a compensating proposal.
