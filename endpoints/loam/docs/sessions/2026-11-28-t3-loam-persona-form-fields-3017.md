# Loam: the personas form's avatar, defaults and emphasis (#3017)

- Date: 2026-11-28
- Area: phase 3, identity
- Pull request: [#3121](https://github.com/lushly-dev/afd/pull/3121), on `lush/loam-persona-avatar-defaults-forms`, for [#3017](https://github.com/lushly-dev/afd/issues/3017)

The personas tab's form (`chrome/src/identity/personas.ts`) gains the avatar others see, the defaults at
sign-in and at a switch, and the sections and apps shown first, for a new persona and an edit; an edit sends
each field whole through `persona-update`. Recorded in the specification's status ("After the exit, the
personas form's other fields") with the UX decisions made for the issue's `needs:ux`, the D115 raise of
`accountMinified` to 52,500, and an open follow-up row: no picture of the avatar's icon and no reordering.

Verified 2026-11-28 on Node 26: `persona.test.ts` (7 of 7), `specimen.test.ts`,
`identity/accessibility.test.ts` and `identity/account.test.ts` in Chromium, `pnpm -F @lushly-dev/loam-web budget`,
and `pnpm verify`.
