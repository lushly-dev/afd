# Remote avatars, the approach (#2774)

- Date: 2026-12-14
- Area: phase 3, identity
- Pull request: [#5182](https://github.com/lushly-dev/afd/pull/5182), on `lush/loam-remote-avatars-2774`

[#2774](https://github.com/lushly-dev/afd/issues/2774) (`needs:approach`, `risk:high`), after D173's hold
lifted. The trace found that a person's `image` comes from OIDC's `picture` (Better Auth 1.7.28's generic
OAuth plugin) or from `/update-user` and `account-update` with no check of scheme or host, that
`member-list` hands it to every member and agent, and that the chrome draws no avatar and no initials,
though the specification's 5.4 said initials show. [Remote avatars](../phases/3-identity/remote-avatars.md)
compares a restricted image origin, a proxy per view and a proxy that imports, and recommends the last:
viewers stay private, the shell's `img-src 'self' data:` stays as it is, and the server fetches only when
a person changes their own picture.

No policy changed. Two pure modules hold acceptance cases A1 to A5 on local fixtures, called by nothing
yet: `identity/src/avatar.ts` (the URL, the resolved address and the bytes an import keeps) and
`chrome/src/identity/avatar.ts` (initials, and which `image` a page may draw). Verified 2026-12-14 with
`vitest run` in each package (68 and 36 cases), each guard seen to fail with its check removed.

Q1 to Q3 were decided on 2026-12-14 as recommended, by the Factory Orchestrator for the Chief of Staff,
who ruled them factory calls: the import; URLs a person gives, under the same limits; re-import at sign-in
only for a provider-managed picture, keeping a person's own override. Left: the import, its route and the
chrome's avatar, with A6 and A7, under #2774.
