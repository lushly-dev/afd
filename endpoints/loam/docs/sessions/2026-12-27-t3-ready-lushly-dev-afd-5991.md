# Loam's idle automation polls read no installed app

- Date: 2026-12-27
- Area: phase 7, builder
- Pull request: on `t3/ready-lushly-dev-afd-5991`, for [#5991](https://github.com/lushly-dev/afd/issues/5991)

Each 30-second poll read revocations before it knew whether anything waited: four table lists and every installed app's version row, source included, for its `revoked` field.

- **Ask first:** the executor sends `automation-claim` with `check`, which writes nothing and answers `pending`. On `false` it stops. A failed check waits for the next poll, and a server that answers no `pending` is claimed from as before.
- **Before a claim, nothing changed:** revocations are read fresh in every round that claims, and a failed read claims nothing.
- **Turning a revoked app's automations off while idle:** the executor also reads revocations at start, when the automations whose app runs here change, when told on the executors' `BroadcastChannel`, when a tab of the profile is shown, until each it found shows as off, and at every wake with no `BroadcastChannel`. `app-revoke`, `app-revoke-self` and a settle that brings a revocation post the word `revoked` once it is saved. As before, a tab turns off only the automations of apps it runs: another device may run a good version of one that has stopped here. A shown tab reads its own store at once, before its refresh can stop the app.
- **Known gap:** when a tab closes between saving a revocation and posting it, or runs code from before this, an idle automation shows as on until a tab is shown, an event comes or the page reloads. It does not run meanwhile.
- **Measured (20 idle polls, three installed 500 KB apps):** 140 reads and 30.0 MB of the browser's store to 0 and 0. `automation-wiring` and `-executor` are 32,080 of 32,700 bytes, from 30,873.

Tests: `automations/idle-check.test.ts`, and cases in `automations/store.test.ts`, `automations/hosted.test.ts` and `builder/revoke.test.ts`.
