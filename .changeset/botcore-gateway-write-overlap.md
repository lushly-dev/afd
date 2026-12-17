---
"lushly-botcore": patch
---

### Fixed

- **The factory gateway can overlap independent claims and filings** (lushly-dev/afd#5373). A slow `issue-create` held the gateway's one lock across its GitHub calls, so unrelated `issue-claim` calls queued past their clients' deadline and still landed. With `writeOverlap` above 1 in `gateway.json`, up to that many `issue-claim`, `issue-release` and `issue-create` calls may have GitHub calls in flight at once. Each holds the issues it claims or releases, or its dedupe key, and admission is first come, first served, with one place kept for claims and releases. Reads, decisions and records still run one at a time under the state lock. Writes run on threads of their own, outside the event loop's shared pool. Every other write except `lane-heartbeat` still runs alone. The default, 1, keeps every write serial as before. The GitHub App also keeps a filed issue's id from the create's reply, so attaching it as a sub-issue makes one fewer request.
