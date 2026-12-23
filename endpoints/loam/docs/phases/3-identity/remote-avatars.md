# Remote avatars: approach (#2774)

**State:** implemented 2026-12-17 under [#2774](https://github.com/lushly-dev/afd/issues/2774), continuing from the approach and A1 to A5 fixtures merged in [#5182](https://github.com/lushly-dev/afd/pull/5182) (Q1 to Q3 decided 2026-12-14 as recommended by the Factory Orchestrator for the Chief of Staff). The shell's `img-src 'self' data:` is unchanged. The hosted provider now imports remote avatars once on OIDC sign-in or `/update-user`, stores checked copies in `loam_avatar`, serves them from `GET <base_path><identity path>/loam/avatar/<user id>`, deletes them on member removal and account deletion, lists their metadata and source URL in account export, and renders initials with the served copy in the account menu and members tab. All acceptance cases A1 to A7 pass against offline fixtures.

The [phase 3 specification](spec.md)'s follow-up row "Remote avatars: a CSP source or a proxied image" ([#2774](https://github.com/lushly-dev/afd/issues/2774)) asks which of the two lets a person's picture show. This document traces where the picture comes from and where it would show, compares the two, and recommends a third form of the proxy.

## 1. Where an avatar comes from and goes

| Step | Where | What happens today |
| --- | --- | --- |
| Single sign-on | `identity/src/options.ts`, `genericOAuth` | Better Auth 1.7.28's generic OAuth plugin sets `user.image` from the ID token's or userinfo's `picture` claim at a first sign-in. The URL is the identity provider's, on a host the deployer does not choose (for Google, `lh3.googleusercontent.com`) |
| The person's own change | `/update-user` (5.4, served; `web/src/auth.ts` calls it), `kernel/src/identity/member-commands.ts`'s `account-update` | `account-update` takes a string of up to 2,048 characters, or `null`. Better Auth 1.7.28's `/update-user` takes any value (`z.record(z.string(), z.any())`), with no Loam hook narrowing it. Nothing checks the scheme or host |
| The person's own read | `identity/src/plugin.ts`'s `whoami` (stage A), then Better Auth's `/get-session` through `BetterAuthSessionAdapter` (stage B, `web/src/auth.ts`), which replaces it and backs `auth-session-get` | The URL reaches the person's page as `user.image`, by both |
| Every member's read | `identity/src/members.ts`, `member-list` (`MemberV1.image`) | **The URL reaches every member**, people and agents alike, over the shell and over MCP |
| Account export, deletion | `identity/src/account-lifecycle.ts`, `kernel/src/identity/person-lifecycle.ts` | Exported as stored; deleted with the `user` row |
| The shell's policy | `web/index.html`, `host/src/test-support.ts` | `img-src 'self' data:`: a remote URL cannot load |
| The chrome | `chrome/src/identity/*` | **Draws no avatar at all.** 5.4 says "a remote image does not load and initials show", but no initials were built. A persona's `presentation.avatar` is an `ICONS_V1` id, named in words (#3105 decided no picture), and is separate from `image` |

So the question is wider than which origin to allow: a URL any member sets is handed to every other member, and the page has no avatar to put it in.

## 2. The options

**A. A restricted image origin.** The deployment adds the identity provider's image host to `img-src` (written by `deployment write` into the `<meta>` policy, so per deployment), and the chrome draws `<img src="<the URL>">`.

**B. A proxy per view.** The hosted server serves `<base_path><identity path>/loam/avatar/<user id>`, fetching the stored URL on each request (with a cache), so `img-src 'self'` covers it.

**C. A proxy that imports (recommended).** When `image` is set (the OIDC callback, `/update-user`, `account-update`), the hosted server fetches it once, checks it, stores the bytes and the source URL in a table of its own, and sets `user.image` to the copy's path on this origin, `<base_path><identity path>/loam/avatar/<user id>?v=<hash>` (root-relative, as the provider's `path` is in `host/src/provider.ts`). So `whoami`, `/get-session`, `member-list` and `account-get` all answer the served path, with no route rewriting it. A failed import stores nothing and the person shows as initials.

| | A. Image origin | B. Proxy per view | C. Proxy that imports |
| --- | --- | --- | --- |
| **Viewers' privacy** | Every member's browser asks the image's host on each view: their address, browser and timing (the shell already sends `no-referrer`, in `web/index.html` and `host/src/headers.ts`, so no referrer). Whoever controls the URL learns who looked at the members tab and when: a tracking pixel any member can set, on any allowed host that serves user content | No viewer reaches the host. The host sees the server, on each cache miss | No viewer reaches the host. The host sees the server once per change |
| **Trust boundary** | The policy widens for every page of the shell, on a host Loam does not control; a deployer's list varies and tends to wildcards (`*.googleusercontent.com`). An image host compromise reaches every member's page as images (not script) | The server makes requests to URLs members choose, on demand, which any member can repeat: server-side request forgery to the deployment's network and metadata service unless every address is checked | The same forgery surface, but only when a person changes their own image, once, and checked as A1 to A3 say. The served copy is bytes the server checked, of one of four raster types |
| **Policy change** | `img-src` gains sources | None | None |
| **Deployer** | Must list the provider's image hosts | Nothing | Nothing |
| **Desktop, offline** | Broken without a network; the desktop's policy is the same file | Needs the server up | The copy serves while the server does |
| **Freshness** | Live | Live within the cache | As of the last change or sign-in; see [Q3](#questions) |
| **Cost** | None | A fetch per miss, a cache | One fetch per change; at most 256 KiB stored per person |

A fails on privacy: it lets any member watch the others. B keeps the viewers private but keeps a forgery surface open to every member on every view. C keeps the viewers private, leaves the policy alone, and exposes the server's egress only to a person's change of their own picture.

## 3. The import, as proposed

What the follow-up builds, if [Q1](#questions) is answered C. Each check is the pure function named, already held by fixtures.

1. **The URL** (`identity/src/avatar.ts`, `avatarUrlCheck`, A1): a string; `https:` on the default port, a host name (not an address literal, including forms such as `https://2130706433/`; one trailing dot is the same name), no user name or password, at most 2,048 characters. Since `/update-user` stores any value, the import reads `image` only as such a string, and the follow-up decides whether to cap `/update-user` as `account-update` is capped. Anything else is refused before any connection.
2. **The address** (`avatarAddressCheck`, A2): each address the name resolves to, checked at connection, with the connection pinned to the address checked so a second DNS answer cannot move it. IPv4's special-purpose ranges are refused: loopback, private, link-local (the cloud metadata service), CGNAT, multicast, documentation, benchmarking, the 6to4 relay. IPv6 is an allow-list, global unicast (`2000::/3`) only, without the IETF's protocol assignments (`2001::/23`, Teredo among them), the documentation prefixes (`2001:db8::/32`, `3fff::/20`) and 6to4, so every mapped, compatible, well-known NAT64, site- or unique-local and multicast form is refused. A limit no pure check can lift: a network-specific NAT64 prefix (RFC 6052) lies inside `2000::/3`, so a deployment behind such a translator names its prefix to the import, in `loam.server.toml`'s `[avatar] blocked_prefixes` ([#5592](https://github.com/lushly-dev/afd/issues/5592)), which refuses it as it refuses `64:ff9b::/96`; a refusal by that list names neither the prefix nor the address to the person. A redirect is followed at most 3 times, each target checked again from step 1.
3. **The bytes** (`avatarBytesCheck`, A3): at most 256 KiB read, refused rather than cut when larger, within a 5-second deadline for the whole chain, redirects included; a PNG, JPEG, GIF or WebP whose `Content-Type` names the type its bytes begin with. SVG, HTML and a type the bytes contradict are refused.
4. **The copy:** stored by the provider beside the user row (a `loamAvatar` table: user id, source URL, type, bytes, hash), replaced on a change, deleted with the account and listed in its export with its source. `user.image` holds only the served path, so every read of the user, `/get-session` included, gives that and never the source. A person changes their picture at most a few times an hour (a per-person limit on imports, tighter than Better Auth's default 100 requests in 10 seconds), and one import runs at a time per person.
5. **The route:** `GET <base_path><identity path>/loam/avatar/<user id>`, for a session of a member of the workspace only, and only for a user who is a member too (never an open proxy; a removed member's copy is deleted with their membership), answering the stored type with `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox; frame-ancestors 'none'`, `Cross-Origin-Resource-Policy: same-origin` and `Cache-Control: private, max-age=86400`, the hash in the query making a change a new URL. A person with no copy is `404`, and the chrome draws initials.
6. **The page** (`chrome/src/identity/avatar.ts`, `avatarOf`, A4 and A5): initials always, from the name's first and last words or the email's local part; a picture over them only from the import's route (`…/loam/avatar/<user id>`, under any base path, no `.` or `..` segment) or a base64 raster `data:` URL; any other path on this origin is refused too, since a member who chose it would have every viewer's browser send a credentialed request there, so a remote URL left in a record never reaches the network or shows broken. A picture that fails to load is removed, leaving the initials.

`local` mode has no provider and its `LocalAuthAdapter` sets no image: it shows initials and fetches nothing.

## 4. Acceptance cases

| Case | What holds | Held by | State |
| --- | --- | --- | --- |
| A1 | A URL other than an `https:` host name on the default port without credentials is refused, naming why: `http:`, `javascript:`, `data:`, `file:`, a relative path, an address literal (dotted, IPv6, a single number), `localhost` and a single-label name (with or without a trailing dot), a port, credentials, too long | `identity/src/avatar.test.ts` | Passing |
| A2 | An IPv4 address in a special-purpose range, or an IPv6 address outside the allow-list, is refused, with addresses just outside the private, CGNAT, link-local and 6to4 relay ranges and the IPv6 allow-list's bounds accepted | `identity/src/avatar.test.ts` | Passing |
| A3 | Only a PNG, JPEG, GIF or WebP whose declared type matches its bytes and of at most 256 KiB is kept; SVG with script, HTML posing as PNG, a mismatched or missing type, an empty body and one byte past the limit are refused | `identity/src/avatar.test.ts` | Passing |
| A4 | Initials (a name or email that is not a string read as none): first and last word, combining marks kept with their letter, scripts upper-cased the same in every locale and one grapheme each (`ß` gives `S`), punctuation, modifier letters and emoji (keycaps included) skipped, the email's local part when the name gives nothing, `?` when nothing does | `chrome/src/identity/avatar.test.ts` | Passing |
| A5 | The page draws a picture only from the import's route or a base64 raster `data:` URL; another path on this origin (`/identity/sign-out`), a dot segment, extra query, a remote URL, a scheme-relative or backslash path, a control character or space anywhere (a browser drops a tab or newline, so `/<tab>/host` is `//host`), `javascript:`, SVG, malformed `data:` and a value that is not a string show initials only | `chrome/src/identity/avatar.test.ts` | Passing |
| A6 | The import end to end against a local fixture server: a good PNG is served from the route; a redirect to `127.0.0.1`, a DNS answer that changes to a private address, a slow body and a large body store nothing and leave initials; a non-member's request is refused | `identity/src/avatar-import.test.ts`, `host/src/provider.test.ts` | Passing |
| A7 | The members tab and the account menu draw initials, the copy over them, under axe and in forced colors; a failed load leaves the initials | `web/test/browser/identity/avatar.test.ts` | Passing |

Each passing case was seen to fail with its guard removed (the scheme check, the link-local range, the 6to4 prefix, the type match, SVG in the page's `data:` rule, the scheme-relative path rule; after the review, the trailing dot, the IPv6 allow-list, the control-character rule and the one-grapheme upper case).

## Questions

1. **Approach:** C, a proxy that imports, as recommended in section 2, or A or B. **Decided 2026-12-14: C.** Import once and serve the checked copy from Loam's own origin, with initials as the fallback; no `img-src` relaxation and no fetch per view.
2. **A person's own URL:** whether `account-update` and `/update-user` keep taking a URL, which the import fetches (recommended: it is what OIDC gives, and the checks are the same), or take only an uploaded image. **Decided 2026-12-14: keep URLs.** A URL a person gives is the import's input under the same URL, address, redirect, byte and resource limits as a provider's picture. No viewer ever receives a raw remote URL.
3. **Freshness:** whether an OIDC sign-in imports the provider's `picture` again when it changed (recommended: yes, at sign-in only), or only the first sign-in does. **Decided 2026-12-14: re-import at sign-in only, and only a picture the provider manages.** A picture the person set themselves is an override that a sign-in never replaces. A failed import keeps the copy already held, or the initials when there is none.

## Not changed

The shell's and the renderer's `img-src` (`img-src 'self' data:`), `deployment write`, `account-update`'s input schema and bundle ceilings. Live providers, deployments and credentials were not touched.
