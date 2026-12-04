# Phase 5 follow-up #3571, first part: closing a native command to other apps

- Date: 2026-12-04
- Area: phase 5, bus, copilot and mounted servers
- Pull request: [#4126](https://github.com/lushly-dev/afd/pull/4126)

A version 4 or 5 deployment entry of a native or view app may now say
`commands."<name>".expose.apps = false`
([9.1](../phases/5-copilot/spec.md#a-deployer-closes-a-native-command-to-other-apps-3571-amended-2026-12-04)).
Another app's call to that command is then refused as any ungranted name is; its own app, the palette
and agents are unchanged. The entry can only take away: anything else under `commands`, and a name the
package does not declare, is `DEPLOYMENT_INSTANCE_MISMATCH` in `deployment check`, `deployment write`
and the kernel, by one rule in `manifest/src/narrowing.ts`.

Verified 2026-12-04 on Linux: the units of `loam-manifest`, `loam-deployment`, `loam-kernel`,
`loam-cli` and `loam-host`, and `loam-web`'s size budget.

Left on #3571: mounted approvals (7.2) and `resources/list` and `resources/read` through the hosted
relay, a change to its trust boundary, in a pull request of their own.
