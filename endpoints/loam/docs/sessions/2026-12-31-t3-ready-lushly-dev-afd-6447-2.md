# Hosted discovery of output schemas

- Date: 2026-12-31
- Area: phase 6, hosts and distribution
- Pull request: pending on `t3/ready-lushly-dev-afd-6447-2` for [#6447](https://github.com/lushly-dev/afd/issues/6447)

The relay forwards both boolean values of `includeOutputSchema` on `afd-detail`, treats null as absent and refuses other types. On 2026-12-31, `pnpm -F @lushly-dev/loam-host exec vitest run src/relay/decide.test.ts` passed after reproducing the dropped option. The default response stays unchanged until #6458.
