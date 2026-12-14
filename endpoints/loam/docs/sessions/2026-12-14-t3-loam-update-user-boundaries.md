# Bound `/update-user`'s `name` and `image` as `account-update` does (#5217)

- Date: 2026-12-14
- Area: phase 3, identity
- Pull request: pending, on `t3/loam-update-user-boundaries`

[#5217](https://github.com/lushly-dev/afd/issues/5217), a phase 3 identity follow-up found in
#2774's review (#5182). Added a `before` hook on `/update-user` in `loamServerPlugin`
(`endpoints/loam/packages/identity/src/plugin.ts`) that enforces `account-update`'s type, length
and `null` bounds (`name`: string of 1 to 80 characters; `image`: string of at most 2,048
characters, or `null`) with `400 VALIDATION_ERROR` after Better Auth's session check, without
touching #2774's avatar files or adding image fetching. Mapped `VALIDATION_ERROR` in
`endpoints/loam/packages/kernel/src/identity/member-commands.ts` so provider validation refusals
stay non-retryable `VALIDATION_ERROR` instead of `IDENTITY_PROVIDER_UNAVAILABLE`.

Verified 2026-12-14 with offline boundary tests in `plugin.test.ts` (20 tests),
`member-commands.test.ts` (27 tests), the full `@lushly-dev/loam-identity` suite (300 tests),
and `report-test-changes.mjs --prove-added`.
