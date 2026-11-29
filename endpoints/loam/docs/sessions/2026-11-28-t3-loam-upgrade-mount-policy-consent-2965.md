# Loam: an upgrade's consent shows the engine policy previous → new (#2965)

- Date: 2026-11-28
- Area: phase 5, bus, copilot and mounted servers
- Pull request: [#3155](https://github.com/lushly-dev/afd/pull/3155), on `t3/loam-upgrade-mount-policy-consent`, for [#2965](https://github.com/lushly-dev/afd/issues/2965)

A follow-up to step 9d. `PluginInstallProposalV1`'s `previous` gains `mount`, the installed bundle's engine
policy as consent shows it (`plugins_policy.rs`; the engine summary flattens the same struct, so its JSON is
unchanged). `loam-desktop plugin install` and `host-setup` list each change previous → new in Loam's own
words, so an upgrade that turns `engine.mount.views` on, or off, is consented to knowingly (the amendment's
7.2). The comparison covers the whole mount policy, `engine.mount.expose` and each listed command's surfaces,
`effects`, `destructive` and preview included, which consent now also shows in full; one fixture,
`desktop/src-tauri/tests/policy-changes.cases.json`, holds the Rust and setup.js wording to each other. Confirm
refuses a proposal whose installed bundle changed after inspect. `host-setup` showed no `views` notice before;
it now shows 7.2's. The first review (Opus 5.5 high, GPT-6.2 Astra high) asked for the full comparison, the
confirm re-check and a views-on upgrade in the lifecycle harness. Recorded in the specification's
Follow-ups (a new row resolving the 2026-11-27 one) and in the amendment's 7.1 and 7.2.

Verified 2026-11-28 on Node 26 and Windows: `cargo test --locked` in `desktop/src-tauri` (the new
`plugins_policy` and `plugins_cli` units, the shared cases, and `plugin_lifecycle`'s upgrades turning views off and back on, its
proposal's JSON keys and a stale proposal refused), and
`web/test/browser/host-setup.test.ts` in Chromium (7 of 7, its new test failing on the old `setup.js`).
