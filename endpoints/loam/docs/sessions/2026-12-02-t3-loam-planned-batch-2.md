# Phase 6 hosted relay caller app grant (#3836)

- Date: 2026-12-02
- Area: phase 6, hosts and distribution
- Pull request: [#3889](https://github.com/lushly-dev/afd/pull/3889) on `t3/loam-planned-batch-2`

Closed phase 6 follow-up issue #3836 across Loam kernel, hosted relay, and the phase 6 specification (the other four planned-batch issues — #3859, #3860, #3862, and #3863 — landed on `main` in [#3883](https://github.com/lushly-dev/afd/pull/3883)):

- **#3836 (hosted relay `expose.apps` caller grant):** Attached `dev.loam/caller` in `kernel/src/apps/mounted.ts` only on hosted-relayed HTTP mounts (`deployment.host.kind === 'hosted'`) for `expose.apps`-only commands called via the `apps` interface, validated grant, enabled state, experiment gates, and cached callee scope levels (failing closed on unreadable manifests) while stripping `dev.loam/caller` upstream and journaling `claimedCaller` in `host/src/relay/` (`message.ts`, `decide.ts`, `route.ts`), wired on-disk manifest lookup (`createRelayCallerLookup` in `host/src/mcp.ts`), and updated `endpoints/loam/docs/phases/6-hosts/spec.md` section 8.1 normatively.
