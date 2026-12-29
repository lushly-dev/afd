# Loam checks a person's email address at sign-in

- Date: 2026-12-29
- Area: phase 3, identity
- Branch: `lush/loam-provider-email-5783` for [#5783](https://github.com/lushly-dev/afd/issues/5783)

After [#5865](https://github.com/lushly-dev/afd/pull/5865), the provider already limits names.
`project-work-list` now uses the name from `member-list` unchanged. The server and page refuse
an email address over 320 UTF-16 units and tell the person what to do, including after passkey
autofill. The [identity specification](../phases/3-identity/spec.md#32-who-is-who) records the limit.

Verified on Linux on 2026-12-29 with the identity and web `person-read.test.ts` suites, the
kernel's `project-work.test.ts` and the #5783 cases in Chromium's `identity/account.test.ts`.
The test provider and people are synthetic. The dialog test supplies the result of picking a
passkey. The native browser picker is outside the test. The web budget passed with unchanged limits.
