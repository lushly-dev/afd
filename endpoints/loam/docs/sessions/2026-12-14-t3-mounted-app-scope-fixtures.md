# Mounted workspace grants and caller kind

- Date: 2026-12-14
- Area: phase 5, bus, copilot and mounted servers
- Branch: `t3/mounted-app-scope-fixtures`

[#4863](https://github.com/lushly-dev/afd/issues/4863) is tracked in [#5195](https://github.com/lushly-dev/afd/pull/5195). [D244’s approach](../phases/5-copilot/mounted-workspace.approach.md)
records the deployer grant and wire fields. The deployment and Linux file fixtures use temporary directories.
The mounted kernel, plain MCP and hosted relay tests use test transports. On 2026-12-14 the focused Vitest
runs passed, including the older profile cases and the original actor on an approved call. The affected
packages passed type checking. A focused review confirmed the boot, discovery, task, relay approval,
projection and file creation fixes. The fixtures also check the stored records and an absent sibling target.

After integrating the [#5068 relay](https://github.com/lushly-dev/afd/pull/5175), all 200 host relay
tests and 125 mounted kernel tests passed. The hosted kernel fixture checks the agent restriction
before the relay rebuilds caller identity. The phase 5 spec distinguishes session authority from consent.
