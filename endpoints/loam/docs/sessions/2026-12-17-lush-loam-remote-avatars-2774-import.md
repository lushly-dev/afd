# Remote avatars: server-side import, serving route and chrome avatars (#2774)

- Date: 2026-12-17
- Area: phase 3, identity
- Branch: `lush/loam-remote-avatars-2774-import`

Completes [#2774](https://github.com/lushly-dev/afd/issues/2774) from [#5182](https://github.com/lushly-dev/afd/pull/5182)'s
approved design ([remote avatars](../phases/3-identity/remote-avatars.md)) and [#5295](https://github.com/lushly-dev/afd/pull/5295)'s
`/update-user` field-bounds guard (#5217).

- **Server-side import and route (`@lushly-dev/loam-identity`, `@lushly-dev/loam-host`):**
  - Added `avatar-import.ts`: pinned-DNS HTTPS importer (`importRemoteAvatar`, with RFC 6052 NAT64
    `blockedPrefixes` support in `avatarAddressCheck`, max 3 redirects re-checked per hop, 5 s total
    deadline, 256 KiB streaming cap and `avatarBytesCheck`), per-person serialization lock and hourly
    rate limit (default 6/hour, `429 AVATAR_RATE_LIMITED` + `x-retry-after`), `loam_avatar` table and
    `user.loamAvatarOverride` field, and `GET <base_path><identity path>/loam/avatar/:userId` gated to
    workspace members for member targets with `nosniff`, sandboxed CSP, `same-origin` CORP and
    `Cache-Control: private, max-age=86400`.
  - Wired `/update-user` (after #5217's bounds check) to import person-supplied URLs into `loam_avatar`,
    never storing raw remote URLs in `user.image`, and wired OIDC callbacks to import/refresh only
    provider-managed pictures while preserving person overrides and keeping existing copies on failure
    (Q2, Q3).
  - Wired member removal (`revokeRemoved`) and account deletion (`loamAccountDelete`) to delete stored
    avatar copies, and account export (`loamAccountExport`) to include avatar metadata with `sourceUrl`.
  - Updated `host/src/host.ts` (`providerAnswer`) to preserve private caching and sandbox CSP on served
    `200` avatar responses while keeping `no-store` on misses and every other provider route.
- **Chrome avatars (`@lushly-dev/loam-chrome`):**
  - Added lazy-loaded `avatarElement` and `adoptAvatarStyles` in `chrome/src/identity/avatar.ts`
    (tokens only, high-contrast and forced-colors safe) and wired both `loam-account-menu` and the
    account section's members tab to draw initials with the checked copy over them, removing `<img>`
    on load error to fall back to initials. Zero bundle ceiling raises and `img-src 'self' data:` unchanged.
- **Offline tests (A6, A7):**
  - `identity/src/avatar-import.test.ts`: end-to-end A6 against a local HTTPS fixture server (good PNG,
    redirects, loopback/rebind refusal, slow/large/SVG/HTML refusal, OIDC Q3 refresh/override, rate
    limit, per-person concurrency, export/removal/deletion), zero external requests.
  - `host/src/provider.test.ts`: host header preservation on served `200` avatar vs `no-store` on `401`/`404`.
  - `web/test/browser/identity/avatar.test.ts`: Chromium A7 verifying initials, imported copy, axe in
    normal and forced colors, 404 fallback, raw remote URL refusal, unchanged CSP and zero external requests.
