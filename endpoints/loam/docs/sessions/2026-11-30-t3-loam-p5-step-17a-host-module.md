# Phase 5 step 17a, the HostModule seam and hosted copilot configuration

- Date: 2026-11-30
- Area: phase 5, bus, copilot and mounted servers (milestone C)
- Pull request: [#3426](https://github.com/lushly-dev/afd/pull/3426), on `lush/loam-p5-17-copilot-host-module`, for [#3389](https://github.com/lushly-dev/afd/issues/3389)

Step 17 was split in three on its STATUS.md line, so each part is one reviewable pull request: 17a (this one) the
`HostModule` seam and the hosted copilot's configuration, secrets and sandbox check (sections 10.2.1 and 10.2.2,
P5-C4); 17b the model route (10.2.3, P5-C5); 17c the call route, the reserved `copilot` principal and the hosted
browser wiring (10.2.4, 10.2.5, P5-C6, P6-X1).

`@lushly-dev/loam-host` gains `LoamHostConfig.modules`, `HOST_MODULE_RESERVED`, raw-path `<base>api/<name>/*` dispatch
with held `no-store`, inert-policy and `nosniff` headers and no CORS header, `api/copilot/*` answered 404 when nothing
serves it, the shutdown order (modules before the server kernel), and the services: `sessionPrincipal`, which mints a
frozen principal into a `WeakSet` private to the host, and `callAs`, which refuses any object not in it.
`@lushly-dev/loam-manifest` gains `[copilot.<id>]` and the copilot `[limits]` in `loam.server.toml`, the hosted rules for
`[copilot]` in `loam.deployment.toml`, and `api/copilot` in `shadowsHostRoute`; `checkHost` cross-checks the two files
(`HOST_COPILOT_INVALID`) and requires the sandbox for `[copilot]`; `deployment check` does too off the desktop. The step
record in the phase 5 specification lists the deviations and their reasons.

Verified with the manifest, deployment, CLI and host suites, `pnpm check` and `pnpm verify`, and the independent trust
review `prepare-pr` asks for (recorded in the pull request). Left: 17b and 17c.
