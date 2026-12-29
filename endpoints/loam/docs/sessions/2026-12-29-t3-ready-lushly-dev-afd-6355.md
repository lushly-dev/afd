# The shipped-app state check in the status and the decision log

- Date: 2026-12-29
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6355`, closes [#6355](https://github.com/lushly-dev/afd/issues/6355)

Documents only. [#6346](https://github.com/lushly-dev/afd/pull/6346) landed the check for [#6110](https://github.com/lushly-dev/afd/issues/6110) while the
status and the decision log were held for [#6078](https://github.com/lushly-dev/afd/issues/6078). This adds its decision
(D274) and its status row, and marks two rows done that were out of date: [#5745](https://github.com/lushly-dev/afd/issues/5745), merged in
[#6101](https://github.com/lushly-dev/afd/pull/6101), and the second part of
[#5682](https://github.com/lushly-dev/afd/issues/5682), merged in [#6134](https://github.com/lushly-dev/afd/pull/6134).

Verified on 2026-12-29: `node scripts/check-loam-app-state.mjs` reports 109 source files across 8 apps with 17 allowed
entries, and GitHub shows each named pull request merged.
