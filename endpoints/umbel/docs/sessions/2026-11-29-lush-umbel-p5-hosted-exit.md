# Phase 5 step 12: the hosted exit

- Date: 2026-11-29
- Area: phase 5, auth and hosted
- Issue: [#3196](https://github.com/lushly-dev/afd/issues/3196), on `lush/umbel-p5-hosted-exit`

Built the phase 5 exit test of section 14. Two real `umbel-first-party serve --http` processes run on one
`oauth` workspace, with TLS, behind a TCP round-robin balancer (`first-party/tests/support/balancer.rs`), and
`umbel-testkit-idp` plays the identity provider, the authorization server and the gateway signer. Tokens come
from the kit's real flows: the authorization code grant with PKCE for ada and bo, and the enterprise-managed
path (ID token, ID-JAG, access token) for cy. All ten points pass, in `first-party/tests/it/exit_hosted/`.

A new `hosted` job in `umbel.yml` runs the exit and the leak probes on Linux; the `memory` job skips them, and
`sync-ci.mjs` requires the job. The host gained one test-only piece: `umbel::testkit::hold`, a long job a test
build serves where a workspace enables it, so a task can be killed mid-run (`TASK_LOST`) or outlive its token
(`TASK_TOKEN_EXPIRED`).

Findings, all recorded in the specification's "Amendments from step 12" and follow-ups:

- A `knowledge-refresh` task keeps only the notice that it ran (since #3010); point 6 asserts that and runs
  `knowledge-index` as the task that completes with its result.
- Point 9's forget over MCP is refused for a record a person vouched for, by phase 3's rule and 8.1; the point is
  amended to a forget at the terminal. Whether a verified person may forget over MCP is the owner's question.
- The leak probes (45 read commands, every differential, the space oracle both ways) found four leaks, ignored
  cases naming #3295 (the sync's signals), #3296 (private ideas' space-readable events) and #3297 (two trace-id
  channels). The two timing channels are measurable: #3298. **Phase 5 is not exited until these are fixed or
  accepted.**
- URL-mode elicitation's client support was re-checked (item 8 of the amendments).

Work was split across three agents: the harness and points 1 to 4, 6 to 8 and 10 here; points 5 and 9, and the
leak probes, each by a Claude Opus 5.5 `high` delegate in a worktree of its own, cherry-picked in.
