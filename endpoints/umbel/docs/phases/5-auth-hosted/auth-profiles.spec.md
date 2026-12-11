# Host specification: sign-in rules chosen by the deployer, with provider presets

| Field | Value |
| --- | --- |
| Serves | A deployer of an Umbel instance chooses its sign-in provider. Today a hosted Umbel accepts only providers that issue RFC 9068 access tokens and report OpenID Connect EAP `acr` values. This lets the deployer describe the provider's tokens and say which login evidence proves a person, with named presets for Better Auth and Microsoft Entra ID |
| Owner | Repository owner approves; the phase 5 owning agent writes and implements |
| Read first | [STATUS.md](../../STATUS.md), the [phase 5 specification](spec.md) (sections 2.2, 3.1 to 3.3, 6.1, 7.1, 7.2), [`spec/authorization.md`](../../../../../spec/authorization.md) (M3, M3.1, M3.2, M4, M5, M7), the [MCP Authorization proposal](../../../../../docs/features/complete/mcp-authorization/mcp-authorization.proposal.md), the [review host specification](../../plugins/ideas/host-review.spec.md) (sections 6.4 and 6.5, and its H1 amendments), [language parity](../../../../../docs/language-parity.md) (rows "MCP authorization"), and the [decision log](../../decisions.md) (D106, D108, D115, D180, D181, and D182 to D188, made here) |
| Elevation | Exact names, shapes, defaults, codes, files, tests and pull requests. An implementing agent needs no further design decision; where it finds one, it stops and amends this document by pull request |

> **What the versions named here became (2026-12-09).** The configuration and manifest versions this
> document names are history: configuration versions 1 to 9 and manifest versions 1 to 8 each read
> as configuration version 10 or manifest version 9 with no change of meaning, the one version the
> host reads since phase 7 step 1 (D259, [#1931](https://github.com/lushly-dev/afd/issues/1931)).
> `umbel workspace migrate` and `umbel plugin manifest-upgrade` move an older file
> ([README](../../../README.md)). One exception: version 9 checks the exposure of a manifest version 1
> to 3 pipeline at seal, as version 4 began to (D105), so one wider than a step is refused there.
>
> Events (versions 0 to 4), provenance envelopes (0 to 4) and proposals (1 to 4) became version 5,
> memory records (1 and 2) version 3 and the store traits version 5, in the step's second pull
> request: each new version holds every old value as written, and the stricter rules apply to what
> the host writes from then on (owner, 2026-12-09). `umbel workspace migrate` moves a workspace's
> journal, event streams and stores; D233's version 3 plugin event at `["space"]` becomes its
> writer's alone.
>
> Principals (versions 0 and 1) became version 2, cursors (0 and 1) version 2, cursor files (0)
> version 1 (D234) and locators (1 and 2) version 3, in the step's third pull request. A principal
> version 2 is version 1's shape, which the host writes alone; a cursor and a locator each hold both
> of their old forms: a cursor is `v2:<space>:<seq>` in the clear or `v2.<token>` sealed, and a
> locator's `indexVersion` is `<space>@<rev>/<schema>` or a sealed `r1.` revision. A cursor string a
> client still holds from before is refused with `INVALID_CURSOR`, whose suggestion says it predates
> the upgrade, and is not translated; `umbel workspace migrate` moves a workspace's cursor files to
> version 1 and its event-line cursors to version 2 (owner, 2026-12-09 and 2026-12-10).

Code paths are relative to `endpoints/umbel/` unless they start with `packages/` or `spec/`.

## Status

- **State:** written 2026-11-12. **The principle is the owner's decision of 2026-11-12 (D182).** On 2026-11-23
  ([#1932](https://github.com/lushly-dev/afd/issues/1932), [review brief](../../review-d158-d188.md), D203), the owner
  confirmed D183 to D185, D187 and D188 as written and **amended D186 in two places** (both presets ship provisional
  until confirmed against a real deployment, and `entra` no longer raises host-wide `[auth] max_token_lifetime_s`).
- **Last verified:** 2026-11-30 against `origin/main` at `51f70e1ba`, by step S0, which read every file this document
  cites and recorded what had moved in the [amendments from step S0](#amendments-from-step-s0); before that,
  2026-11-12 at `b25d2870`, by reading the files cited at each claim. The
  provider facts come from two read-only research notes of the same day: an Entra fit study (Microsoft's public
  documentation and `curl` against public tenant metadata) and a Better Auth fit study (the published 1.7.22 and
  1.8.0-beta.9 packages). Facts not confirmed against a real Entra tenant are listed in section 9. **No code was built
  or run.**
- **Follow-ups:** the [table at the end](#follow-ups).
- **Steps** ([plan](#11-implementation-plan); one line each, added 2026-11-30, so parallel pull requests touch
  different lines). They serve the first hosted install, whose [plan](../../first-hosted-install-plan.md) orders
  them among its other steps and adds S0, a recheck of this document against `main` before any of them:
  - S0, this specification rechecked: merged in [#3703](https://github.com/lushly-dev/afd/pull/3703) ([#3624](https://github.com/lushly-dev/afd/issues/3624)); see the [amendments from step S0](#amendments-from-step-s0).

  - A1, the AFD spec: merged in [#3732](https://github.com/lushly-dev/afd/pull/3732) ([#3623](https://github.com/lushly-dev/afd/issues/3623)); see the [amendments from step A1](#amendments-from-step-a1).

  - A2, AFD Rust: merged in [#3857](https://github.com/lushly-dev/afd/pull/3857) ([#3623](https://github.com/lushly-dev/afd/issues/3623)): `ClaimProfile`, `TokenType`, `TokenIdClaim`, `ClientIdClaim`, `ScopeClaim`, `JwtIssuer::with_profile`, `check_jws_header_for`, `check_claims_for`, `parse_scope_claim_with_qualifier`, `TokenRules::with_scope_qualifier`, `ProtectedResource::with_scope_qualifier`, all 217 `spec/vectors/authorization.json` cases enabled (`tests/auth_canary.rs` unchanged).

  - A3, AFD TypeScript: merged in [#3972](https://github.com/lushly-dev/afd/pull/3972) ([#3623](https://github.com/lushly-dev/afd/issues/3623)): `createClaimProfile`, `ClaimProfile`, `ClaimProfileOptions`, `DEFAULT_CLAIM_PROFILE`, `TokenType`, `TokenIdClaim`, `ClientIdClaim`, `ScopeClaim`, `JwtIssuer.profile`, the `profile` argument of `checkJwsHeader` and `checkClaims`, the `qualifier` argument of `parseScopeClaim`, `scopeQualifier` on `TokenRulesOptions`, `ProtectedResourceOptions` and `McpAuthOptions`, all 217 `spec/vectors/authorization.json` cases enabled.

  - A4, AFD Python, added by step S0: merged in [#4020](https://github.com/lushly-dev/afd/pull/4020) ([#3623](https://github.com/lushly-dev/afd/issues/3623)): `ClaimProfile`, `DEFAULT_CLAIM_PROFILE`, `TokenType`, `TokenIdClaim`, `ClientIdClaim`, `ScopeClaim`, `JwtIssuer(profile=...)`, the `profile` argument of `check_jws_header` and `check_claims`, the `qualifier` argument of `parse_scope_claim`, `scope_qualifier` on `create_token_rules`, `create_protected_resource` and `McpAuthOptions`, all 217 `spec/vectors/authorization.json` cases enabled. With A2 to A4 landed, `spec/registry.json` moves `mcp.auth.claim-profiles` into the `authorization` profile, now 1.1, and out of `outsideContract`.

  - U1, shapes: merged in [#3796](https://github.com/lushly-dev/afd/pull/3796) ([#3624](https://github.com/lushly-dev/afd/issues/3624)); see the [amendments from step U1](#amendments-from-step-u1).

  - U2, tokens: merged in [#3904](https://github.com/lushly-dev/afd/pull/3904) ([#3624](https://github.com/lushly-dev/afd/issues/3624)); see the [amendments from step U2](#amendments-from-step-u2).

  - U3, the person page: merged in [#4068](https://github.com/lushly-dev/afd/pull/4068) ([#3624](https://github.com/lushly-dev/afd/issues/3624)); see the [amendments from step U3](#amendments-from-step-u3).

  - U4, doctor and presets: merged in [#4117](https://github.com/lushly-dev/afd/pull/4117) ([#3624](https://github.com/lushly-dev/afd/issues/3624)): `auth.person` warns once per declared rule (6.2); the new `auth.provider` check after `auth.issuers` (7.4), so the hosted profile holds 15 checks; each preset's provisional warning and checklist as data in `src/auth/presets.rs`; the README's hosted section; `tests/it/doctor_auth_provider.rs`. See the [amendments from step U4](#amendments-from-step-u4).

  - E, the tenant tests: not started; operator work that needs a tenant.

  - [#3953](https://github.com/lushly-dev/afd/issues/3953), Knowledge proposals decided under a declared rule: the host
    step, proposal version 4 (section 12), merged in [#4171](https://github.com/lushly-dev/afd/pull/4171); the knowledge
    plugin's step, which writes version 4 and records `declared`, merged in
    [#4213](https://github.com/lushly-dev/afd/pull/4213); the host step raising `PROPOSAL_VERSION` to 4, in
    [#4248](https://github.com/lushly-dev/afd/pull/4248).

## What this specification serves

The owner, 2026-11-12: "we should not require specific auth rules... That should be up to the person who makes the
final MCP." And: "If I go make an instance of Umbel..., I should be able to define the auth layer.
Maybe we offer better auth as a default. But I think they should be able to use what they want."

Today the rules are fixed in two places:
- **AFD's verifier.** `typ` must be `at+jwt` (`packages/rust/src/server/auth/claims.rs:202-209`;
  `packages/server/src/mcp-auth-rules.ts:227`, `:238`). `aud` must equal the resource (`claims.rs:337`;
  `resource.rs:93-102`). `jti` and `client_id` are required under those names (`claims.rs:345-349`). Scopes come only
  from `scope` (`claims.rs:378-382`; `mcp-auth-rules.ts:370`).
- **Umbel's person page.** Every login asks for `scope=openid` only (`src/person/oidc.rs:560`). The ID token must carry
  `acr` from `acr_values` and an `amr` method from `uv_amr` (`oidc.rs:746-772`), where `uv_amr` may name only RFC 8176's
  six methods, or `mfa` under `phr` or `phrh` (`src/auth/mod.rs:56-110`; D115, D181). `auth.person` fails when the
  provider's `claims_supported` lacks `acr` or `amr` (`oidc.rs:112-124`). Scopes are published as bare
  `<prefix>:<verb>` (`src/surfaces/http.rs:387`).

An Entra deployment breaks each of these: its access tokens are typed `JWT`, carry a GUID audience, `uti`, `azp` and
`scp`; by its documentation, not yet by a tenant, its passkey `amr` is `fido` and `mfa` and it reports no `phr`; its
discovery omits `amr` from `claims_supported` (seen in public tenant metadata).

| Rule | How this serves it |
| --- | --- |
| Defaults stay strict | Every new setting defaults to today's rule. A file that sets none of them checks tokens and logins exactly as today and writes byte-identical records, since the standard rule records no evidence (6.3) |
| Loosening is explicit | A deployer loosens only by naming a setting or a preset. Nothing widens by detection |
| The doctor says what is lost | Each loosened rule warns, naming what Umbel can no longer check |
| Records tell strong from weak | A login proven by the deployer's own rule has its own level, `declared`, and records the rule and the evidence that proved it; `verified` still means today's rule |

## 1. Where each part belongs (D183)

**One specification, here, with an AFD part (section 2) and an Umbel part (sections 3 to 8).**

- **AFD's part** changes the language-neutral verifier rules of `spec/authorization.md`, held to parity in TypeScript,
  Python and Rust. AFD's process for a change to an approved, active feature is an amendment specified where the need
  arises, then written into `spec/` in a documents-only step with its cases, then implemented per language. Phase 5 did
  exactly this for MCP Authorization itself: its section 3.1 specified AFD's step 0, and step 0a wrote
  `spec/authorization.md` ([phase 5, 3.1](spec.md#31-afd-first-step-0-d106)). MCP Authorization is approved and active,
  so no new AFD proposal is needed. Its proposal gains decision row A8 pointing here. It has no STATUS file of its own;
  its state lives in its proposal's Status row and in this repository's Umbel status.
- **Umbel's part** (the person page, scope names, configuration, presets, the doctor) is host code in phase 5's area,
  so it sits beside phase 5's specification, as D158 placed the Ideas host changes beside their plugin.
- **Two documents** would split one decision across two reviews, and the AFD part has no consumer but this one yet.

**Languages.** The AFD change is specified for all three. TypeScript and Rust implement it (steps A2 and A3). Python
has no MCP authorization verifier yet (`spec/authorization.md`, implementation status, "Planned"), so it implements the
profile with M1 to M4, from the same cases. C++ has no HTTP server.

## 2. AFD: a claim profile per issuer, and a scope qualifier (D184)

### 2.1 The claim profile

A JWT issuer may carry a **claim profile**. Its defaults are today's rules. Introspection (M3, "Introspection") keeps
today's rules and takes no profile: RFC 7662 fixes its member names.

| Setting | Values | Default | Replaces |
| --- | --- | --- | --- |
| Token types | A non-empty set of `at+jwt` and `JWT`. `at+jwt` admits a header `typ` of `at+jwt` or `application/at+jwt`; `JWT` admits `JWT`. Both compare ignoring ASCII case. An absent `typ` is never admitted | `at+jwt` | M3 rule 2, `typ` |
| Audience | One string of 1 to 255 characters in `%x21-7E` | None: the resource, compared by M3.1 | M3 rule 6 |
| Token id claim | `jti` or `uti` | `jti` | M3 rule 7 |
| Client id claim | `client_id`, `azp` or `appid` | `client_id` | M3 rule 7, M4 `clientId` |
| Scope claims | A non-empty ordered set of `scope`, `scp` and `roles` | `scope` | M3 rule 9, M3.2 |

Rules, added to M3:
- **Rule 2.** `typ` must be admitted by the issuer's token types: else `typ`.
- **Rule 6.** With an audience set, `aud` is a string, or an array of exactly one string, **byte-equal** to it: else
  `audience`. There is no URL comparison. Without one, M3.1 applies unchanged. Either way, `credentials.resource` stays
  the configured resource.
- **Rule 7.** The required claims are `exp`, `iat`, `sub`, the token id claim and the client id claim, under today's
  limits. **When the token types admit `JWT`, two more rules hold, each refusing with `claims`: at least
  one of the scope claims is present; and none of `nonce`, `at_hash` or `c_hash` is present.** An OpenID Connect ID
  token is also typed `JWT`. The first rule alone is not enough: an Entra ID token carries `roles` when its user holds
  app roles, and the `entra` preset reads `roles`. Without the second, only its missing `azp` (a v2 ID token has none)
  would stop it, which is an accident, not a rule. The second is the guard: an ID token carries `nonce` when the login
  sent one (OIDC Core 3.1.3.6 and 2), often `at_hash` or `c_hash`, and an access token carries none of the three. The
  audience is a further guard, for Umbel's own logins only: Umbel refuses at open a profile whose audience is one of
  its person-login client ids (3.2). It cannot see the provider's other clients, hence the Entra checklist's API app
  with no redirect URIs (7.4).
- **Rule 9.** Each scope claim is read in the profile's order. `scope` and `scp` are strings under M3.2's grammar.
  `roles` is an array of strings, each one M3.2 scope token. A claim of the wrong type, or a bad token, is
  `scope-malformed`. Absent claims grant nothing. The scopes join in that order. The qualifier (2.2) is stripped
  from each, then a repeat counts once at its first place, then the prefix and the limit apply.
- **M4.** `clientId` is the client id claim's value; `scopes` the joined list. Nothing else changes.

A profile is refused when built (an error naming the setting, as `TokenRules` refuses today) for: an empty set; a
value not listed; a repeat; an audience outside its limits.

### 2.2 The scope qualifier

Some providers name a scope by its resource: Entra's clients request `<Application ID URI>/<value>`, while the token's
`scp` carries the bare value. A **scope qualifier** is a string of 1 to 255 characters, each `%x21 / %x23-5B / %x5D-7E`.
Default: none.

- **Verification (M3.2).** With a qualifier, a scope token that starts with it is read as the rest. A token equal to
  the qualifier alone is dropped. Bare tokens are read as today. So both a qualified and a bare token verify.
- **Publishing (M5, M7).** Every scope the server publishes is prefixed with it: `scopes_supported`, the 401's
  `scope`, the 403's `scope`, and the scopes named in the 403 body's and `INSUFFICIENT_SCOPE`'s suggestion.
  `INSUFFICIENT_SCOPE`'s `details.scopes` (M6) is qualified too, so a client requests exactly what it names. Scope
  decisions inside the server stay bare.

### 2.3 Names per language

| | Rust (`afd::server::auth`, `server-auth`) | TypeScript (`@lushly-dev/afd-server`) | Python (`afd.server.auth`, with M1 to M4) |
| --- | --- | --- | --- |
| Profile | `ClaimProfile::default()`, `.with_token_types(I) -> Result`, `.with_audience(s) -> Result`, `.with_token_id_claim(TokenIdClaim)`, `.with_client_id_claim(ClientIdClaim)`, `.with_scope_claims(I) -> Result`; enums `TokenType { AtJwt, Jwt }`, `TokenIdClaim { Jti, Uti }`, `ClientIdClaim { ClientId, Azp, Appid }`, `ScopeClaim { Scope, Scp, Roles }` | `createClaimProfile(options?: ClaimProfileOptions): ClaimProfile` with `tokenTypes?: ('at+jwt' \| 'JWT')[]`, `audience?`, `tokenIdClaim?: 'jti' \| 'uti'`, `clientIdClaim?: 'client_id' \| 'azp' \| 'appid'`, `scopeClaims?: ('scope' \| 'scp' \| 'roles')[]`; throws on an invalid option | `ClaimProfile(token_types=("at+jwt",), audience=None, token_id_claim="jti", client_id_claim="client_id", scope_claims=("scope",))`, frozen; `ValueError` on an invalid one |
| On an issuer | `JwtIssuer::with_profile(self, ClaimProfile) -> Self` | `JwtIssuer.profile?: ClaimProfile \| ClaimProfileOptions` | `JwtIssuer(profile=...)` |
| Rule functions | `check_jws_header_for(header, algorithms, &ClaimProfile)`, `check_claims_for(claims, issuer, rules, &ClaimProfile, now, certificate)`; today's `check_jws_header` and `check_claims` keep their signatures and use the default profile (`claims.rs:198`, `:325`) | `checkJwsHeader(header, algorithms, profile?)`, `checkClaims(claims, issuer, rules, now, certificate?, profile?)` (`mcp-auth-rules.ts:235`, `:345`) | `check_jws_header(header, algorithms, profile=None)`, `check_claims(..., profile=None)` |
| Qualifier | `TokenRules::with_scope_qualifier(q) -> Result` (beside `with_scope_prefix`, `claims.rs:85`); `ProtectedResource::with_scope_qualifier(q) -> Result` (beside `with_scopes_supported`, `resource.rs:178`) | `TokenRulesOptions.scopeQualifier`, `ProtectedResourceOptions.scopeQualifier` (`mcp-auth-rules.ts:102`, `mcp-auth-resource.ts:124`) | `TokenRules(scope_qualifier=None)`, `ProtectedResource(scope_qualifier=None)` |

Every new item is additive with today's default, so it is a minor release in each package.

### 2.4 Cases

`spec/vectors/authorization.json` gains cases in its existing sections, so every loader reads them without a new section:
- `jwtHeaders`: a case may carry `profile`. Cases: `JWT` refused by default; `JWT` admitted by a `JWT` profile;
  `jwt` admitted (case); `at+jwt` refused by a `JWT`-only profile; absent `typ` refused under both.
- `claims`: a case's `config` may carry `profile`. Cases: a GUID audience accepted byte-equal and refused in another
  case; an array of one accepted and of two refused; `uti` and `azp` read; `appid` read; `jti` missing under a `uti`
  profile accepted; `uti` missing refused with `claims`; `scp` and `roles` joined in order with a repeat counted once;
  `roles` not an array is `scope-malformed`; under a `JWT` profile no scope claim is `claims` (the ID-token case); under a `JWT` profile `roles` with `nonce`, with
  `at_hash` and with `c_hash` are each `claims`; under the default profile `nonce` is ignored, as today;
  under a `JWT` profile an empty `scp` passes with no scopes.
- `scopeClaims`: a case may carry `qualifier`. Cases: qualified read as bare; bare read as bare; the qualifier alone
  dropped; a qualified scope outside the prefix dropped; the limit counted after the qualifier.
- `challenges` and `metadataDocuments`: a case may carry `scopeQualifier`. Cases: a 401 and a 403 with qualified
  scopes; a metadata document with qualified `scopes_supported`.

## 3. Umbel: tokens

### 3.1 Configuration

Added to configuration version 7 (D188). All optional; the defaults are today's rules.

```toml
[auth]
scope_qualifier = "https://umbel.example.com/mcp/"   # default: none, or the entra preset's (7.2)

[auth.issuers.work]
preset = "entra"                                     # "better-auth" | "entra"; default: none (7)
issuer = "https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0"
namespace = "work"
audience = "66666666-7777-8888-9999-000000000000"    # default: http.public_url, by M3.1
token_types = ["JWT"]                                # "at+jwt" | "JWT"; default ["at+jwt"]
token_id_claim = "uti"                               # "jti" | "uti"; default "jti"
client_id_claim = "azp"                              # "client_id" | "azp" | "appid"; default "client_id"
scope_claims = ["scp", "roles"]                      # "scope" | "scp" | "roles"; default ["scope"]
```

`IssuerConfig` (`src/workspace/hosted.rs:321-348`) gains `preset: Option<Preset>` and `profile: ClaimProfileConfig`
(the five settings, with defaults). `ISSUER_KEYS` (`hosted.rs:78-89`) gains the six keys; `AUTH_KEYS` gains
`scope_qualifier`. They are configuration version 7 keys: a version 5 or 6 file naming them is refused with "needs
config_version = 7": `is_v7_key` (`src/workspace/person.rs:257`, beside `TOP_KEYS_V7` at `:18`) gains
`auth.scope_qualifier`, the six `auth.issuers.<alias>` keys and 5's `auth.namespaces.<ns>.person` keys.

### 3.2 Rules at open

Each fails with `WORKSPACE_CONFIG_INVALID` naming the key:
- **Values.** Each setting holds only its listed values, with no repeat; `audience` and `scope_qualifier` are within
  2.1's and 2.2's limits; `scope_qualifier` followed by `<prefix>:read` is a scope token.
- **JWT issuers only.** The five profile keys are refused on an issuer with `verify = "introspection"` ("applies only
  to verify = \"jwt\"") and on one with `access_tokens = false` ("applies only to an issuer whose access tokens are
  accepted").
- **The ID-token guard.** An issuer whose `token_types` admits `JWT` must set `audience`, and it must differ from the
  `client_id` of every person login whose `issuer` is this issuer (key `auth.issuers.<alias>.audience`: "is the person
  login's client id, so an ID token issued to it could pass as an access token; register the API apart from the person
  login"). This with rule 7's scope claim (2.1) is the guard.
- **Gateway.** In mode `gateway`, issuers accept no access tokens (phase 5, 4.4), so the profile keys are refused there
  as on any issuer with `access_tokens = false`.

### 3.3 Verifier and metadata

- `token_rules` (`src/auth/verifier.rs:82-101`) adds `.with_scope_qualifier(q)` when `auth.scope_qualifier` is set.
- `HostVerifier::from_config` (`verifier.rs:114`) builds each JWT issuer's `ClaimProfile` from its settings and calls
  `JwtIssuer::with_profile`.
- `protected_resource` (`src/surfaces/http.rs:366-389`) adds `.with_scope_qualifier(q)`. `scopes_supported` becomes
  `["<qualifier><prefix>:read"]`, and every challenge names qualified scopes (2.2).
- Mapping (phase 5, 4.1), services and groups are unchanged: they read the credentials and the subject claim.

## 4. Umbel: scope names a provider can carry (D184)

Umbel's scope grammar (`<prefix>:<verb>[:<space>]`, phase 5, 5.1) is unchanged. The qualifier of 2.2 is the only
change: it lets a provider that names scopes by resource carry them.

- With `scope_qualifier` set, clients see `https://umbel.example.com/mcp/umbel:read`, and a token's `scp` of
  `umbel:read umbel:write:alpha` grants `umbel:read` and `umbel:write:alpha`.
- **Doctor `auth.provider`** warns when `scope_qualifier` is set and an access-token issuer reads `scope`: "issuer
  `<alias>` reads `scope`; clients now request qualified scopes, so its tokens must carry qualified or bare Umbel
  scopes".
- Whether Entra accepts `:` in a scope value is unconfirmed (section 9, E1). If it does not, a mapping from provider
  scope names to Umbel scopes is needed; that is a follow-up, not part of this specification.

## 5. Umbel: the person login's request (D186)

A namespace's person login (`PersonLogin`, `hosted.rs:353-368`) gains, in configuration version 7:

| Key | Values | Default | Today |
| --- | --- | --- | --- |
| `scopes` | 1 to 8 distinct RFC 6749 scope tokens, including `openid` | `["openid"]` | `scope=openid` (`oidc.rs:560`) |
| `claims_supported_check` | `"fail"` or `"warn"` | `"fail"` | Fail (`oidc.rs:112-124`) |
| `assurance` | An array of rules (6.1), at most 8 | `[]` | None |

- **The request** (phase 5, 7.2 step 2; `authorization_url`, `oidc.rs:541-570`): `scope` is `scopes` joined by
  spaces. The `claims` request's `id_token` member holds `amr` and `auth_time` as essential (as today), `acr` with
  the standard rule's and every `acr` rule's values when any exists, and `acrs` with every `acrs` rule's values when
  any exists. Values are always sent as `"values"`, as today (`oidc.rs:551`), even when there is one. `acr_values` is sent only when
  some rule reads `acr`, holding those values.
- **The `claims_supported` check** (`login_findings`, `oidc.rs:48-133`): the claims required are `amr`, plus `acr`
  when some rule reads it, plus `acrs` when some rule reads it. A published list lacking one fails, as today, or
  warns where `claims_supported_check = "warn"`: "`<at>`'s claims_supported lacks `<claims>`; the deployer says its ID
  tokens carry them anyway; each login is still checked for them". The check at return is unchanged: a missing claim
  still refuses the login. `acr_values_supported` is compared with the `acr` values only.

## 6. Umbel: what proves a person (D185)

### 6.1 Rules

A person login proves a person by the first rule that matches its ID token.

**The standard rule** is today's rule, named `standard`. It exists when the login sets `acr_values` and `uv_amr`, and
it is checked exactly as today: at open (`uv_amr_problem`, `src/auth/mod.rs:75`), and at return (`oidc.rs:746-772`,
`proves_user_verification`, `mod.rs:106`), including mode `gateway`'s phishing-resistant `acr` (`oidc.rs:755-757`). It
is D115's floor with D181's coupling. A login it proves has the level `verified`.

**A declared rule** is the deployer's own:

```toml
[[auth.namespaces.work.person.assurance]]
name = "entra-passkey"           # ^[a-z][a-z0-9-]{0,31}$, unique in the login, never "standard"
acr_claim = "acrs"               # "acr" | "acrs"; default "acr"
acr_values = ["c1"]              # 1 to 8 values, each 1 to 64 characters in %x21-7E
amr_all = ["fido", "mfa"]        # every one must be in amr
amr_any = []                     # when non-empty, one must be in amr
```

- `amr_all` and `amr_any` each hold at most 8 values of 1 to 32 characters `[A-Za-z0-9_-]`, with no repeat. At least
  one of them is non-empty.
- **It matches** when the ID token's `acr_claim` names one of its `acr_values` (`acr`: a string; `acrs`: a string or
  an array of strings, any one matching), and its `amr` is an array of strings holding every `amr_all` value and, when
  `amr_any` is non-empty, one of those.
- A login it proves has the level **`declared`**.

Rules at open, each `WORKSPACE_CONFIG_INVALID` naming the key:
- `acr_values` and `uv_amr` are both set or both absent (`...person.uv_amr`: "is set without acr_values", and the
  reverse). A login has the standard rule, at least one declared rule, or both. One with neither is refused with
  today's message for an empty `acr_values`.
- **Mode `gateway` refuses declared rules** (`...person.assurance`: "is not served in mode gateway, where every login
  must report a phishing-resistant acr (phase 5, amendment from step 5b)").

**Order and refusal.** The standard rule is tried first, then the declared rules in file order. When none matches,
the login is refused with `PERSON_VERIFICATION_INSUFFICIENT`, as today: `Refusal::Acr` when no rule's `acr` part
matched, else `Refusal::Amr`. An ID token whose `acr` is absent is refused only when no `acrs` rule matches.

### 6.2 What the doctor says

`auth.person` warns once per declared rule. The warning names the namespace, the rule and what is lost:

> namespace `<ns>`: assurance rule `<name>` is the deployer's: Umbel cannot check that `<acr_claim>` `<values>` means
> a phishing-resistant login with user verification (D115, D181). Logins it proves are recorded as level `declared`,
> which a space's `verified_levels` admits only where it lists `declared`.

When no value of the rule's `amr_all` or `amr_any` is `mfa` or one of RFC 8176's six methods, it adds: "It requires no
multi-factor or user-verification method, so a single factor may pass." The check's suggestion names the standard rule
as the strict choice. A warning never stops the page: the deployer chose the rule.

### 6.3 What is recorded (D187)

**The standard rule records no evidence**: its level, `verified`, names the rule, so a deployment with no declared
rule writes records byte-identical to today's (envelope version 3, no new member). A login a declared rule proves
always records how:

```json
"evidence": { "rule": "entra-passkey", "acrClaim": "acrs", "amr": ["fido", "mfa"] }
```

- `rule` is `standard` or a declared rule's name. `acrClaim` is `acr` or `acrs`. `amr` is the ID token's `amr`: the
  first 16 strings of 1 to 32 characters in `%x21-7E`, in token order.
- `acr`, where a shape already holds it, holds the matched value of the rule's claim (`c1` above).

Where it is recorded:

| Shape | Change | Where today |
| --- | --- | --- |
| `Proved` | Gains `level` and `evidence` | `src/person/oidc.rs:218-224` |
| Person decision, version 2 | Gains an optional `evidence`, present only on a decided `declared` decision; `level` may be `declared` | `schemas/person-decision.v2.json` (H1) |
| `PersonMark` | Gains `evidence`; `level` from the login, no longer the constant `"verified"` | `src/person/mod.rs:121`; `src/person/service.rs:656` |
| `umbel_sdk::PersonDecision` | Gains `evidence: Option<Evidence>` (`None` for `local` and `verified`); `level` may be `declared` | `sdk/src/cx.rs:143-165` |
| `umbel_store::Assurance` | Gains `evidence: Option<Evidence>`. Level `declared`, method `person-page`, with `namespace`, `authTime`, `acr` and `evidence` all required. A `verified` assurance never carries `evidence`. `Assurance::declared(namespace, auth_time, acr, evidence)` and `Assurance::with_evidence(evidence)` | `store/src/envelope.rs:145-223` |
| Provenance envelope, version 4 | Admits `declared` with `evidence` (`is_valid`, `envelope.rs:204`). An envelope holding it is written as version 4; one holding `verified` keeps today's version | `schemas/provenance-envelope.v4.json` |
| Principal version 1, `humanPresent` | `level` may be `declared`, with the fields `verified` requires | `schemas/principal.v1.json`; `src/principal.rs:75` |
| `AssuranceLevel` | Gains `Declared` (`"declared"`), last, after `Local`, so the derived `Ord` of the three existing levels is unchanged; `ALL` holds four. `DEFAULT_VERIFIED_LEVELS` is unchanged: `terminal` and `verified` | `src/workspace/person.rs:47-80` |

`Evidence` is one struct in `umbel_store` (`rule: String`, `acr_claim: String`, `amr: Vec<String>`, serialised in
camel case, `deny_unknown_fields`), re-exported by the SDK.

**Sites that write or accept `"verified"` today**, each changed exactly so:
- Resume gates, `src/person/mod.rs:273-280` and `:422-429`: accept a mark and a `humanPresent` whose `level` is
  `verified` **or** `declared`, only with `method` `person-page`. Any other pairing is refused as today. Step H3 of the
  review host specification edits `:273-280` too, for its local arm.
- `src/person/service.rs:656` and `:668` (`PersonMark`, `HumanPresent`): the login's level, not the constant.
- `src/person/service.rs:692` (the journal record's input) and `src/shared/person.rs:141` (the decision record's
  `level`): the decision's level.
- `src/shared/person.rs:186-196` is the login attempt's state `verified`, not an assurance level: unchanged.
- `src/person/mod.rs:515`, `:528` and `src/person/service.rs:1024` are tests: unchanged, each with a `declared` twin.

**What changes for a command.** A command with `person.mcp = "verified"` (phase 5, 2.3) is served by the page when the
namespace's login exists, as today. A login proven by a declared rule decides it: the deployer chose that rule. What a
plugin or reader sees is the level and the evidence. `verified_only` (D180) admits a `declared` affirmation only where
`spaces.<id>.verified_levels` lists it.

## 7. Presets (D186)

### 7.1 What a preset is

`preset` on an issuer names a set of defaults. Any key the file sets wins over the preset. A preset fills only keys the
file leaves out, and never a deployer's value such as `issuer` or `audience`. It applies to the issuer, to every
person login whose `issuer` is that issuer, and, where noted, to `[auth]`. No preset is the default. Only the absence of a
preset is today's behaviour. `umbel doctor` prints each value a preset filled (7.4).

### 7.2 The two presets

| Key | `better-auth` | `entra` |
| --- | --- | --- |
| `algorithms` | `["EdDSA"]` (the JWT plugin's default) | `["RS256"]` |
| `subject_claim` | `sub` | `oid` |
| `token_types` | `["at+jwt"]` | `["JWT"]` |
| `audience` | None (`http.public_url`) | **Required**: the API app's application (client) ID. Missing: `WORKSPACE_CONFIG_INVALID` naming `audience`, "the entra preset needs the API app's application (client) ID" |
| `token_id_claim` | `jti` | `uti` |
| `client_id_claim` | `client_id` | `azp` |
| `scope_claims` | `["scope"]` | `["scp", "roles"]` |
| `services` | None | `{ claim = { name = "idtyp", value = "app" } }` |
| `[auth] scope_qualifier` | None | `http.public_url` followed by `/`, when any access-token issuer has this preset; it then applies to every issuer, and `auth.provider` says so |
| `[auth] max_token_lifetime_s` | 3600 (unchanged by preset) | 3600 (unchanged by preset; amended 2026-11-23 by D203 — deployers set `[auth] max_token_lifetime_s = 5400` explicitly when Entra's 60 to 90 minute tokens are used, noted in 7.4) |
| Person `scopes` | `["openid"]` | `["openid", "profile"]` (Entra issues `oid` only with `profile`) |
| Person `subject_claim` | `sub` | `oid` |
| Person `claims_supported_check` | `fail` | `warn` (Entra's discovery omits `amr`, confirmed against public metadata) |
| Person rules, when the file sets none of `acr_values`, `uv_amr` and `assurance` | The standard rule with `acr_values = ["phr"]`, `uv_amr = ["mfa"]` (D181's passkey login) | Two declared rules, both `acr_claim = "acrs"`, `acr_values = ["c1"]`: `entra-passkey` with `amr_all = ["fido", "mfa"]`, and `entra-hello` with `amr_all = ["hwk", "ngcmfa", "mfa"]` |

`better-auth` is the suggested preset: its claim and assurance rules are today's. Choosing `entra` is an explicit
loosening: its logins are `declared`, and the doctor warns (6.2, 7.4).

### 7.3 Status of a preset

Amended 2026-11-23 by D203: both `better-auth` and `entra` ship **provisional** until confirmed against a real
deployment.
- `better-auth` is **provisional** until its passkey `acr` and `amr` claims are confirmed against a real Better Auth
  1.8+ release: `auth.provider` warns "preset better-auth is provisional: passkey acr and amr claims are not yet
  confirmed against a released Better Auth 1.8+ deployment".
- `entra` is **provisional** until section 9's tests pass in a real tenant: `auth.provider` warns "preset entra is
  provisional: section 9 of the auth profiles specification lists what is not yet confirmed against a real tenant".

Each pull request that records the real-deployment confirmation removes that preset's provisional warning.

### 7.4 Doctor `auth.provider`

A new check, after `auth.issuers`. Per issuer with a preset, it notes the values the preset filled and the provider-side
settings Umbel cannot see, as a checklist. It warns for a provisional preset (7.3), for 4's `scope` case, and for any
issuer whose audience is not `http.public_url`: "issuer `<alias>`'s tokens are for audience `<audience>`, not the
resource; the binding to this resource holds only while that API registration serves this resource alone". Otherwise
it passes. Without a preset it passes with no notes (*amended by step U4: the `scope` and audience warnings hold for any issuer; see the [amendments from step U4](#amendments-from-step-u4)*).

**Better Auth checklist:**
- version 1.8 or later, whose `authenticationContext` reports `acr` and `amr`;
- the `jwt()` plugin on and `disableJwtPlugin` unset, so access tokens are JWTs;
- a `resources` entry for `http.public_url` whose `allowedScopes` are the Umbel scopes, without `openid`, so `aud`
  has one value;
- `authenticationContext.acrValuesSupported` listing `phr`, and `resolve` returning `phr` with `amr` `["mfa"]` only for
  a passkey sign-in whose user verification was checked;
- the passkey plugin with `authenticatorSelection.userVerification = "required"`;
- `advertisedMetadata.claims_supported` listing `acr`, `amr` and `auth_time`;
- `pairwiseSecret` unset, so `sub` is public;
- the person-page client registered as a confidential client with the page's redirect URI.

**Entra checklist:**
- the API app registration: `requestedAccessTokenVersion = 2`; Application ID URI equal to `http.public_url`, with no
  trailing slash and a verified domain; one exposed scope per Umbel scope; the optional claim `idtyp`;
- the person-login app: a separate registration (3.2); optional claims `auth_time` and `amr`;
- a Conditional Access authentication context (`c1` by default) whose policy requires the built-in Phishing-resistant
  MFA strength, with sign-in frequency "every time";
- passkeys (FIDO2) enabled with user verification required;
- the API app has no redirect URIs, so no ID token is issued to it (2.1, rule 7);
- MCP clients pre-registered or pre-authorised (Entra offers neither dynamic registration nor client metadata
  documents);
- set `[auth] max_token_lifetime_s = 5400` explicitly in `umbel.toml` when Entra's 60 to 90 minute tokens are used
  (D203: the `entra` preset no longer raises the host-wide limit on its own);
- no continuous access evaluation (`xms_cc`) on the API app, whose long-lived tokens exceed `max_token_lifetime_s`.

## 8. What stays as it is

- Mode `none`, stdio and the CLI: untouched.
- Mode `gateway`: no profile and no declared rule (3.2, 6.1).
- Error codes: none added. Configuration problems are `WORKSPACE_CONFIG_INVALID`, logins `PERSON_VERIFICATION_INSUFFICIENT`,
  tokens AFD's existing rule codes.
- D115's and D181's checks, as the standard rule, unchanged in every detail.

## 9. What a real Entra tenant must confirm

Each test runs against a test tenant with invented users, by a deployer, and is recorded as an amendment here with its
date and result. Until all pass, `entra` stays provisional (7.3).

| # | Unconfirmed fact | Test that settles it |
| --- | --- | --- |
| E1 | A scope value may contain `:`, as `umbel:read:alpha` | Expose `umbel:read` and `umbel:write:alpha` on the API app. Pass: both save, and a token requested for them carries both in `scp` |
| E2 | A client may request the qualified scope beside `resource=<public_url>`, and `scp` carries the bare value | Request `scope=<public_url>/umbel:read` with `resource=<public_url>`, then the bare scope with the same `resource`. Record which succeed. Pass: the qualified request succeeds and its `scp` is `umbel:read` |
| E3 | Access tokens for a custom API carry `oid` without `profile` | Request a token with only the API's scopes. Pass: `oid` present |
| E4 | v2 ID tokens carry `acrs` and `amr` for a passkey sign-in, with values `c1` and `fido`, `mfa` | Sign in with a passkey through the person page with the `amr` optional claim set. Decode the ID token. Pass: `acrs` holds `c1`, `amr` holds `fido` and `mfa` |
| E5 | Entra accepts Umbel's `claims` request for an essential `acrs` in the ID token, and ignores rather than refuses `acr_values` and `max_age` | Run the page's authorization request unchanged. Pass: no error, and the policy for `c1` is enforced |
| E6 | Entra requires user verification for a passkey | Sign in with a security key whose PIN is skipped. Pass: refused, or `amr` lacks `fido` |
| E7 | `prompt=login` yields a fresh `auth_time` | Sign in twice within a minute. Pass: the second `auth_time` is the second sign-in's |
| E8 | Tokens without continuous access evaluation live at most 5400 seconds | Decode ten tokens. Pass: each `exp - iat` is at most 5400 |
| E9 | App-only tokens carry `idtyp = "app"` and `roles` as an array | Request a client-credentials token. Pass: both, and Umbel maps it to a service |
| E10 | The ID-token guards hold with real tokens | Send Umbel an ID token issued to the person-login app, and one issued to the API app itself for a user holding an app role, so it carries `roles` (give the API app a redirect URI for this test only). Pass: refused with `audience`, then with `claims` |
| E11 | Windows Hello for Business reports `amr` `hwk`, `ngcmfa` and `mfa` with `acrs` `c1` (the `entra-hello` rule) | Sign in with Windows Hello through the person page. Pass: the ID token holds all three and `c1`, and the decision records `entra-hello` |

## 10. Tests

| File | What it pins |
| --- | --- |
| `packages/rust/tests/authorization_cases.rs` | Loads 2.4's new cases |
| `packages/rust/tests/auth_verifier.rs` | One test per new rule with signed tokens: a `JWT` token passes a `JWT` profile and fails the default; GUID audience; `uti`; `azp`; `appid`; `scp` and `roles`; ID-token shapes refused with `claims` (no scope claim; `roles` with `nonce`, `at_hash` or `c_hash`); the qualifier read and published; each profile construction error |
| `packages/server/src/authorization-cases.test.ts` | The same cases |
| `packages/server/src/mcp-auth-verifier.test.ts` | The same signed-token tests |
| `tests/auth_profiles_config.rs` | 3.1 and 3.2, 5's keys, 6.1's rules at open, 7's presets (each filled value, a file value winning, `entra` without `audience` refused, the `[auth] scope_qualifier` default, and `entra` leaving `[auth] max_token_lifetime_s` at 3600 per D203), version 5 and 6 files refused with "needs config_version = 7", and a file with no new key equal to today's parse |
| `tests/auth_profiles_tokens.rs` | Through the HTTP surface with `umbel-testkit-idp` (`TokenBuilder::header_member`, `claim`, `without_claim`, `testkit-idp/src/token.rs:530-559`): an Entra-shaped token admitted and mapped by `oid`, with `scp` and `roles`; an ID token refused; qualified `scopes_supported` and challenges; an issuer without settings refusing the same token exactly as today |
| `tests/person_assurance.rs` | With the test identity provider's `adjust_token` and `set_metadata_patch` (`testkit-idp/src/role.rs:312`, `:650`): the request's `scope`, `claims` and `acr_values` per 5; the standard rule unchanged (D181's cases repeated); each declared rule matching and not; order; `acr` absent with an `acrs` rule; refusal codes; `claims_supported` lacking `amr` failing, then warning; `evidence` and `declared` in the decision record, `PersonDecision`, the envelope and `humanPresent`; `verified_only` refusing `declared` by default and admitting it when listed; the resume gates refusing `declared` with any method but `person-page`; with no declared rule, the decision record and envelope byte-equal to today's |
| `tests/doctor_auth_provider.rs` | 6.2's warnings, with and without the single-factor sentence; 7.4's notes, warnings and pass |
| `tests/schemas.rs` | The changed schemas stay closed, and new examples validate: `workspace-config.v7.entra.json`, `person-decision.v2.declared.json`, `provenance-envelope.v4.declared.json` |

## 11. Implementation plan

Each step is one pull request. AFD's steps change only `spec/`, `docs/` and `packages/`. Umbel's change only
`endpoints/umbel/` outside `plugins/`, so the plugin isolation rule (`.github/workflows/umbel.yml:377-399`) holds.

| Step | Deliverable | Exit |
| --- | --- | --- |
| A1. AFD spec | `spec/authorization.md` (M3 rules 2, 6, 7 and 9, M3.2, M4, M5, M6, M7, Options, Conformance) and `spec/vectors/authorization.json` (2.4); the language parity rows; decision A8 in the MCP Authorization proposal. `rust.yml` runs on the cases file, and both loaders read every `jwtHeaders` and `claims` case (`packages/rust/tests/authorization_cases.rs:219`, `:270`; `packages/server/src/authorization-cases.test.ts`), so A1 also makes each loader skip, by name, a case carrying `profile`, `qualifier` or `scopeQualifier`. A2 and A3 remove their language's skip | The repository's documentation checks; each new case's expected value computed by Node from the rules, as for step 0a |
| A2. AFD Rust | 2.1 to 2.3 in `claims.rs`, `jwt.rs`, `resource.rs`, with the release note the Rust package asks for | `cargo test` with `server-auth`; `authorization_cases.rs` and `auth_verifier.rs` pass; `tests/auth_canary.rs` unchanged |
| A3. AFD TypeScript | The same in `mcp-auth-rules.ts`, `mcp-auth-jwt.ts`, `mcp-auth-resource.ts`, with a changeset (minor) | The server package's tests; the two test files pass |
| U1. Shapes (needs nothing) | 3.1, 5 and 6.1's keys parsed and validated; the presets as data in `src/auth/presets.rs`; `Evidence`, `AssuranceLevel::Declared`, the schemas and examples of 6.3. Nothing acts on them | The Umbel gate; `auth_profiles_config.rs` and `schemas.rs` pass |
| U2. Tokens (needs A2, U1) | 3.3 and 4 | The Umbel gate; `auth_profiles_tokens.rs` passes |
| U3. Person page (needs U1, and the review host specification's H3, which adds the gate's local arm in the same lines) | 5, 6.1 and 6.3: the request, the rules at return, the evidence carried to every shape, `verified_levels` reading `declared` | The Umbel gate; `person_assurance.rs` passes |
| U4. Doctor and presets (needs U2, U3) | 6.2 and 7.4; the README's hosted section names the presets and links here | The Umbel gate; `doctor_auth_provider.rs` passes |
| E. Tenant tests (needs U4 and a tenant) | Section 9 run and recorded here; the provisional warning removed if all pass | Every row of section 9 recorded |

Python implements 2.1 to 2.3 with its M1 to M4, from the same cases, as part of language parity closure's Python auth item (D6 of `docs/features/complete/parity-closure/parity-closure.plan.md`); no Python step is planned here. Its loader, `python/tests/test_principal_binding.py`, reads only `principalBindings`, so it needs no skip.

## 12. Versions (D188)

**Configuration version 7, additively.** Every new key is optional and defaults to today's rule, so every valid
version 7 file keeps its meaning. Version 7 was made by step H1 the same day (`b25d2870`); nothing reads it outside
this repository, and Umbel is unpublished. The precedent is `ca_file`, added to version 5 in phase 5's step 2c while
version 5 was the newest (STATUS, phase 5 step 2c). The same holds for person decision version 2, envelope version 4
(H1's, which nothing writes yet) and principal version 1's `humanPresent`. If the renumbering follow-up between
configuration version 7 and phase 6 moves version 7, these keys move with it.

A version 8 is needed only if version 7 has shipped in a release, or a deployment reads it, before step U1 merges.

**Proposal version 4 ([#3953](https://github.com/lushly-dev/afd/issues/3953), added 2026-12-04).** A Knowledge
proposal's decision records how its person was proven (phase 5, 7.3), and version 3 nests envelope version 3's
assurance, which has no `declared`. Version 4 (`schemas/proposal.v4.json`) is version 3 with a decision over MCP that
records `verified` or `declared`, the latter as envelope version 4's `declaredAssurance`, its evidence included; a
terminal decision still records `terminal` and a policy decision none, and the proposal's envelope stays version 3. It
is a new version, not an addition to version 3, for the reason envelope version 4 holds `declared` only in version 4:
a reader that knows only version 3 refuses such a record instead of misreading it, and nested shapes version with
their parent (D36). From the knowledge plugin's step, new proposals are version 4; a version 1 to 3 record stays in
its own version, so a version 3 proposal is never decided under a declared rule. Its approvers decide it at a terminal
or under the standard rule, or it is withdrawn and proposed again. The host step adds the schema and lists version 4
in `PROPOSAL_VERSIONS`, which `workspace-show` reports. Until the plugin's step, that names version 4 as a registered
schema surface, not a version anything reads: an exception to phase 5's rule that the lists name what is read,
harmless because no version 4 record can exist before the same step adds its reader. `PROPOSAL_VERSION`, which stamps
what is written, stays 3 until a host step after the plugin's (phase 5's amendment on `workspace-show`'s `versions`).
Before the plugin's step, the plugin writes version 3, reads versions 1 to 3, and refuses a `declared` decision over
MCP; nothing writes version 4. Between the plugin's step and that host step, the plugin writes and reads version 4
while `PROPOSAL_VERSION` still says 3.

**The knowledge plugin's step (#3953, added 2026-12-04).** New proposals are version 4, their envelope still version
3. A person-page decision decides when its level is `verified`, or `declared` with evidence that is well formed and
does not name the `standard` rule; any other level, or `declared` without such evidence, decides nothing, as before. A
`declared` decision is recorded as `Assurance::declared` with its evidence in a version 4 proposal. On a version 3
proposal it is refused before anything is written, with `PROPOSAL_STATE_INVALID` and `details.reason =
"proposal-version"`, as a version 1 or 2 proposal is refused over MCP. The host's check before it asks cannot know the
login's rule, so the person is asked and the refusal comes on the client's retry. Since the plugin cannot change host
code in the same pull request, `PROPOSAL_VERSION` becomes 4 in a host step after it, which also corrects the comment
on it in `src/versions.rs`. That host step has since made it 4, so the constant that stamps what is written matches
what the plugin writes (`src/versions.rs`); `workspace-show` reports `PROPOSAL_VERSIONS`, which already listed 4.

## 13. For the owner

**Decided by you, 2026-11-12 (D182):** the deployer defines the sign-in layer; defaults stay strict; loosening is
explicit; the doctor warns; every confirmation records how the person was proven.

**Reviewed by you on 2026-11-23 ([#1932](https://github.com/lushly-dev/afd/issues/1932), [review brief](../../review-d158-d188.md), D203):**
- **Confirmed as written:** D183, D184, D185 (including `declared` excluded from `verified_levels` by default and
  refused in mode `gateway`), D187, and D188 (already superseded by D200).
- **Amended (D203, amending D186):** `better-auth` ships **provisional** alongside `entra` until verified against a
  real Better Auth 1.8+ release (7.3), and `preset = "entra"` no longer silently raises host-wide
  `[auth] max_token_lifetime_s` from 3 600 s to 5 400 s across all issuers (7.2, 7.4).

## Amendments from step S0

Step S0 of the [first hosted install plan](../../first-hosted-install-plan.md) read this document against `main` at
`51f70e1ba` on 2026-11-30, eighteen days after it was last verified. It changes no rule of sections 2 to 9 but the
configuration version and memory confirmation, which the owner decided ([D236](../../decisions.md),
[D237](../../decisions.md)). Each row below wins over the text it
names; the text is left as written. A line cited by number is given by name too where the name is stable. Where
the text was silent on something that has changed since, a row states the strictest reading and says so; one row
records a consequence of D187 that the text did not foresee (6.3, memory).

**The configuration version (D236, the owner's decision of 2026-11-30).** Every key this document adds to
configuration version 7 is a **version 9** key instead: `auth.scope_qualifier`, the six `auth.issuers.<alias>` keys of
3.1 and section 5's `auth.namespaces.<ns>.person` keys. A file of versions 5 to 8 naming one is refused with "needs
config_version = 9"; versions 1 to 4 already refuse `[auth]` itself with "needs config_version = 5". U1 admits them
only from version 9, beside phase 6's keys (`backends::known` in `src/workspace/backends.rs`), and `is_v9_key`
(`backends.rs:764`) gives the refusal its text; `is_v7_key` is not involved. Person decision version 2, envelope
version 4 and principal version 1 are unchanged: their new members stay additive there.

| Section | Said | Now | Why |
| --- | --- | --- | --- |
| What this specification serves | `claims.rs:202-209`, `:337`, `:345-349`, `:378-382` | `:206-213` (`typ_ok`), `:341` (`audience_accepts`), `:349-353` (the required claims), `:382-386` (`parse_scope_claim`) | Lines moved; the rules are unchanged |
| What this specification serves | `src/surfaces/http.rs:387` | `:520`, in `protected_resource` (`:500-523`) | Lines moved |
| 2.1 | A profile is refused "as `TokenRules` refuses today" | In Rust, an `AuthConfigError` naming the setting, for the profile and for the qualifier (2.2); A2 picks the variant its nearest sibling uses (`with_scope_prefix` refuses with `InvalidScope`). TypeScript throws as before | The Rust builders return `AuthConfigError`, not `String`, since [#3437](https://github.com/lushly-dev/afd/pull/3437) |
| 2.3 | Rust's `-> Result` | `-> Result<Self, AuthConfigError>` | The same |
| 2.3 | `claims.rs:198`, `:325`, `:85`; `resource.rs:178` | `check_jws_header` at `claims.rs:202`, `check_claims` at `:329`, `with_scope_prefix` at `:87`; `with_scopes_supported` at `resource.rs:182` | Lines moved |
| 1, 2.3, 11 | Python has no MCP authorization verifier yet, and implements the profile through language parity closure | Python implements M1 to M9 (`spec/authorization.md`'s status; `python/src/afd/server/auth.py` and its `auth_*` modules), without a claim profile or a qualifier. Its implementing 2.1 to 2.3 is step A4 (needs A1), which changes `python/` as well as section 11's `spec/`, `docs/` and `packages/`, under [#3623](https://github.com/lushly-dev/afd/issues/3623) and off the first release's path | Python's verifier landed after this document |
| 11 | A1 skips new cases in "both loaders" | Four loaders read `spec/vectors/authorization.json`: `packages/rust/tests/authorization_cases.rs` (which also asserts the total, `:63`), `packages/server/src/authorization-cases.test.ts`, `packages/server/src/mcp-auth-host.test.ts` (every 403 `challenges` case, `:364-379`) and `python/tests/test_authorization_cases.py` (which asserts each section's count, `:60`). A1 skips its cases, by name, in each, and updates the counts | Two loaders were added or count cases |
| 3.1 | "Added to configuration version 7"; refused "needs config_version = 7" for versions 5 and 6; `is_v7_key` (`src/workspace/person.rs:257`) and `TOP_KEYS_V7` (`:18`) | Version 9; refused "needs config_version = 9" for versions 5 to 8, as the paragraph above says; `backends::known` and `is_v9_key` in `src/workspace/backends.rs` | D236 |
| 3.3 | `protected_resource` at `src/surfaces/http.rs:366-389` | `src/surfaces/http.rs:500-523` | Lines moved |
| 5 | The person login's keys "in configuration version 7" | Version 9 | D236 |
| 6.3 | `PersonMark` at `src/person/mod.rs:121`; `src/person/service.rs:656` and `:668` | `src/person/mod.rs:146`; `src/person/service.rs:855` (the mark) and `:865` (`HumanPresent`) | Lines moved |
| 6.3 | `sdk/src/cx.rs:143-165`; `store/src/envelope.rs:145-223`, `is_valid` at `:204`; `src/principal.rs:75`; `src/workspace/person.rs:47-80` | `sdk/src/cx.rs:155-177`; `store/src/envelope.rs:146-241`, `is_valid` at `:218`; `src/principal.rs:76`; `AssuranceLevel` at `src/workspace/person.rs:49-80` | Lines moved |
| 6.3 | `umbel_store::Assurance`'s levels | It also holds `embedder` (method `library`), added by phase 5's step 10. `declared` joins `terminal`, `verified`, `embedder` and `local`; only `declared` carries `evidence`, the strictest reading of 6.3's "a `verified` assurance never carries `evidence`" | The level was added after this document |
| 6.3 | Resume gates at `src/person/mod.rs:273-280` and `:422-429`, "step H3 … edits `:273-280` too" | `src/person/mod.rs:356-369` and `:559-572`, each testing `mark.level` (`:359`, `:562`) and `present.level` (`:366`, `:569`) against `"verified"`. H3 merged in [#1137](https://github.com/lushly-dev/afd/pull/1137) | Lines moved; H3 is done |
| 6.3 | The journal record's input (`src/person/service.rs:692`) and the decision record's `level` (`src/shared/person.rs:141`) each write `"verified"` | Both now read the decision's `level()` (`src/shared/person.rs:176`, used at `src/person/service.rs:889` and `src/shared/person.rs:202`); the store's own `Decision::level()` (`store/src/state/person.rs:221-228`) is a second. Each derives `local` or `verified` from `is_local()`, and a decision's row stores no level, so U3 persists the login's level and evidence on the decision and has both functions return it | Step H3 moved the constant into these functions |
| 6.3 | `src/shared/person.rs:186-196`, the login attempt's state | `LoginStatus::Verified` (`src/shared/person.rs:248`), spelled at `store/src/state/person.rs:290` and `:302`: unchanged, as before | Lines moved |
| 6.3 | Nothing on memory | D187 accepts `declared` wherever `verified` is, and a person-page decision confirms memory (`memory-confirm`). That path takes only a `verified` decision (`verified_decision`, `src/plugins/memory_services.rs:181-186`) and writes `Assurance::verified` (`:698`) into a memory envelope, which the shared write check and the SQLite store hold at version 3 (`MEMORY_ENVELOPE_VERSION`; `store/src/memory/checks.rs:243`, `store-embedded/src/memory/change.rs:142`). Version 3 has no `evidence`. So U3 either writes a memory envelope at version 4 for a `declared` confirmation, which both, and phase 6's PostgreSQL memory step (4e), must then accept, or refuses it by name as H3 refuses `local` (`:684-691`). The first is D187 as written; the second narrows D187. **The owner chose the first on 2026-12-01 ([D237](../../decisions.md)), for all three paths `verified_decision` guards:** confirming (`memory-confirm`), erasing (`memory-erase`'s proven eraser, `:958-970`) and changing a record of authority `person` (`:359-366`) each accept `declared` with method `person-page`. U3 writes a `declared` confirmation at memory envelope version 4 with its `evidence`; the shared memory write check (`store/src/memory/checks.rs:243`) and the SQLite store's confirmation (`store-embedded/src/memory/change.rs:142`) accept version 4 for a `declared` assurance only; memory record version 2 (`schemas/memory-record.v2.json`, whose envelope is version 3) admits a version 4 envelope, additively under D188 while unshipped | Phase 5's step 10 built memory confirmation after this document; asked of the owner by step S0 |
| 6.3 | Tests at `src/person/mod.rs:515`, `:528` and `src/person/service.rs:1024` | `src/person/mod.rs:853`, `:866` and `src/person/service/tests.rs:65` | The service's tests moved to their own file |
| 7.1 | `umbel doctor` | `umbel workspace doctor` | The command's name; STATUS's follow-up of 2026-11-24 |
| 10 | `tests/auth_profiles_config.rs`, `tests/auth_profiles_tokens.rs`, `tests/person_assurance.rs`, `tests/doctor_auth_provider.rs`, `tests/schemas.rs` | The same names under `tests/it/` | Umbel's tests became one binary, `tests/it/`, in [#2357](https://github.com/lushly-dev/afd/pull/2357) |
| 10 | `workspace-config.v7.entra.json`; "version 5 and 6 files refused with 'needs config_version = 7'" | `schemas/examples/workspace-config.v9.entra.json`; files of versions 5 to 8 refused with "needs config_version = 9" | D236 |
| 11 | U3 needs U1 "and the review host specification's H3" | U3 needs U1 only | H3 merged in [#1137](https://github.com/lushly-dev/afd/pull/1137) |
| 11 | `.github/workflows/umbel.yml:377-399` | `:595-617`, the step "Plugins and host code are not in one pull request" | Lines moved |
| 12 | "Configuration version 7, additively"; envelope version 4 is "H1's, which nothing writes yet"; "the renumbering follow-up between configuration version 7 and phase 6" | Configuration version 9, additively, by D236. Envelope version 4 now also admits a `local` assurance (H3), and still nothing writes it: events are written at version 3 at most and memory envelopes at version 3. The renumbering was settled: phase 6 took version 9 (D142, amended by its step 1) | D236; H3; phase 6's step 1 |

**Corrected 2026-12-01.** The 6.3 memory row and the follow-up row have phase 6's PostgreSQL memory step (4e,
[#3310](https://github.com/lushly-dev/afd/issues/3310)) accept a `declared` confirmation later. That step had already
merged ([#3677](https://github.com/lushly-dev/afd/pull/3677)) when S0 merged, so U3 changes it with the rest. The
6.3 row also named the shared memory write check (`store/src/memory/checks.rs:243`), which needs no change: a
memory write never holds a confirmation (`:253`). What U3 changes for D237, each to admit a `declared` assurance at
version 4 and nothing else there:
- the envelope's own rule, which holds version 4 for `local` only (`store/src/envelope.rs:585-594`), and the shared
  conformance case that pins it (`a_local_assurance_needs_version_4`, `store/src/conformance/envelope.rs:159-166`; since the collapse to envelope version 5, `every_assurance_is_written_in_version_5`),
  which gains a `declared` twin so both stores are held to it;
- in each store, the confirmation's assurance check and the version its confirmed envelope is written at: SQLite at
  `store-embedded/src/memory/change.rs:142` and `:169`, PostgreSQL at `store-postgres/src/memory/mutate.rs:265`
  and `:292`;
- the journal event, which reads a confirmation at envelope version 3 at most and drops one it cannot hold
  (`src/provenance.rs:442`, `:548`, `:612-618`), so a `declared` confirmation would reach `event-list` as `null`.
  U3 keeps it in the event, the strictest reading of D237, which needs the event to carry a version 4
  confirmation (`schemas/event.v4.json`, `schemas/event-view.v1.json`).

Unchanged on recheck: the TypeScript citations of "What this specification serves", `resource.rs:93-102`, `src/person/oidc.rs` (every line cited),
`src/auth/mod.rs:56-110`, `:75` and `:106`, `src/workspace/hosted.rs:78-89`, `:321-348` and `:353-368`,
`src/auth/verifier.rs:82-101` and `:114`, `testkit-idp/src/token.rs:530-559`,
`testkit-idp/src/role.rs:312` and `:650`, `packages/rust/tests/authorization_cases.rs:219` and `:270`, and 2.3's
TypeScript citations (`mcp-auth-rules.ts:102`, `:235`, `:345`; `mcp-auth-resource.ts:124`). Every file
section 10 names in `packages/` exists. Nothing of sections 2 to 7 is implemented at `51f70e1ba`: no source file under
`packages/rust/src`, `packages/server/src`, `python/src/afd/server` or `endpoints/umbel/src` names a claim profile, a
scope qualifier or a preset.

## Amendments from step A1

Step A1 ([#3623](https://github.com/lushly-dev/afd/issues/3623)) wrote section 2 into `spec/authorization.md` and `spec/vectors/authorization.json` on 2026-12-01 and clarified two points against the existing AFD contract:

| Section | Said | Now | Why |
| --- | --- | --- | --- |
| 2.4 | `scopeClaims`: "a qualified scope outside the prefix dropped" | A qualified scope whose bare form does not start with `<prefix>:` is stripped and **not counted against `limit`** (remaining in `credentials.scopes`), matching `spec/authorization.md` M3.2 and the pre-existing `with prefix todo, 64 counted and 10 others` case; only a token equal to `scopeQualifier` alone is dropped (2.2) | Section 2.1 rule 9 applies the existing M3.2 prefix-and-limit rule after stripping `scopeQualifier` rather than filtering non-prefixed scopes out of `credentials.scopes` |
| 11 | `docs/language-parity.md` rows | Capability `mcp.auth.claim-profiles` is recorded as `planned` for TypeScript, Python and Rust (`na` for C++) in `spec/capabilities/` and held in `spec/registry.json` `outsideContract.capabilities` until steps A2 to A4 land and promote `authorization` to 1.1, keeping existing `authorization` 1.0 advertisement tests green | Adding a `planned` capability directly to `authorization` 1.0 demotes the advertised 1.0 profile to `Partial` across all three languages |

## Amendments from step U1

Step U1 ([#3624](https://github.com/lushly-dev/afd/issues/3624)) built the shapes on 2026-12-02: sections 3.1, 5 and
6.1's keys in a new `src/workspace/auth_profiles.rs`, which `hosted.rs` calls (version 9 keys, refused before it
through `is_v9_key`), the presets in `src/auth/presets.rs`, `Evidence` and the `declared` assurance in
`store/src/envelope.rs`, `AssuranceLevel::Declared`, and the schemas and examples of 6.3. Where the text left a point
open, or a statement did not hold against the code, a row below records the reading taken. Each row wins over the
text it names.

| Section | Said | Now | Why |
| --- | --- | --- | --- |
| 6.1, 3.2 | A half-set standard rule is refused naming the key that is set ("`...person.uv_amr`: is set without acr_values", and the reverse) | Only when the login has a declared rule. With none, the standard rule is required as before version 9, and a half-set one is refused naming the missing key ("is required: ..."), the message for a login with neither | Files of versions 5 to 8 keep their refusals byte for byte; the text's messages serve the case it adds |
| 7.1, 7.2 | A preset applies to the issuer | It fills `algorithms` and `subject_claim` on every issuer; `services` on every issuer whose access tokens are accepted (`access_tokens` not false), introspected or not; and the five claim-profile keys and `entra`'s required `audience` only on an issuer of JWT access tokens (`verify = "jwt"` as well). On a login-only issuer it fills none of those, and its person logins still take its rules. In mode `gateway`, an issuer that names a preset or a profile key and leaves `access_tokens` out is refused at `auth.issuers.<alias>.access_tokens` by the gateway rule before any profile or preset check | 3.2 refuses the profile keys on an introspected or login-only issuer, so `entra` with a required `audience` could never open there; `services` and the qualifier concern accepted access tokens, however they are verified |
| 7.2 | `[auth] scope_qualifier` is `http.public_url` followed by `/` | Filled when an issuer whose access tokens are accepted, introspected or not, has a preset that qualifies scopes (`entra`). Not filled when `http.public_url` is missing or is not an https URL, which `[http]`'s own check refuses in a hosted mode. A filled value longer than 255 characters is refused naming `auth.scope_qualifier` | The rule needs a value to build from; the limit is 2.2's |
| 3.2 | No message is given for a missing `audience` on an issuer whose `token_types` admits `JWT` | It is refused naming `auth.issuers.<alias>.audience` with "is required when token_types admits \"JWT\": ..."; with the `entra` preset (whose defaults require it), with "is required: the entra preset needs the API app's application (client) ID". The guard compares `audience` with the login client ids only when `token_types` admits `JWT`, as 3.2 and D184 say | The text names the rule but not its message |
| 6.1 | Errors name the key | A rule's own keys are named `...person.assurance.<key>`, with the rule's number in the message; an unknown key in a rule is "is not a known key" there | An array entry has no dotted key |
| 6.3 | `rule` is `standard` or a declared rule's name; `amr` is the first 16 of the token's strings | `Evidence` is valid only with a declared rule's name (never `standard`) and 1 to 16 `amr` strings, in the store and in each schema | The standard rule records no evidence (6.3), and a declared rule matches only an `amr` holding one of its methods |
| 6.3 | `umbel_sdk::PersonDecision` gains `evidence` | Not in U1: U3 adds it when it carries evidence. `Evidence` is re-exported by the SDK | A new field breaks the literal in `plugins/ideas/tests/support/stub.rs`, and a host pull request does not change `plugins/` (11). The stub gains `..PersonDecision::default()` in a plugin pull request before U3 |
| 6.3, S0's correction | U3 changes the envelope's rule and its conformance case for `declared` | U1 did both: `Assurance::is_valid` admits `declared` at version 4 with its evidence, its `namespace` matching `^[a-z][a-z0-9-]{0,31}$` and its `authTime` an ISO 8601 UTC timestamp as the version 4 schema holds them (the `verified` arm is unchanged); an explicit `evidence: null` is refused, as the closed schema refuses it; `Envelope::check` holds version 4 for `local` or `declared`; the record lane's `check_decider` (`store/src/lane.rs`) admits a decision with a `declared` assurance and refuses one without its evidence; and the case `a_declared_assurance_needs_version_4` (since the collapse to envelope version 5, `a_written_confirmation_needs_a_valid_assurance`) runs in both stores, making the space suite 212 cases. Nothing writes it before U3; the memory stores and the journal event are U3's, as S0 says | Shapes: the store's rule and the schema it mirrors change together |
| 6.3 | `verified_levels` reads `declared` from U3 | `declared` is a configuration version 9 value: versions 7 and 8 refuse it with "needs config_version = 9" naming `spaces.<id>.verified_levels`, and their schemas are unchanged. Nothing records `declared` before U3, so listing it admits nothing yet | D236 puts every key and value the auth profiles add in version 9 |
| 11 | "Nothing acts on them" | A login with declared rules only (the `entra` preset's default) fails `auth.person` with a failure naming step U3, so its namespace's verified commands are not served, and the return refuses its ID tokens with `PERSON_VERIFICATION_INSUFFICIENT` (`acr_values` is empty). `scopes` and `claims_supported_check` are parsed and not used, so the request and the check are today's | Fail closed until U2 and U3 act on the keys |

## Amendments from step U2

Step U2 ([#3624](https://github.com/lushly-dev/afd/issues/3624)) wired per-issuer claim profiles and `auth.scope_qualifier` into Umbel's verifier, metadata and scope gate on 2026-12-02. One host surface beside `protected_resource` also formats `INSUFFICIENT_SCOPE`:

| Section | Said | Now | Why |
| --- | --- | --- | --- |
| 3.3 | Lists `token_rules`, `HostVerifier::from_config` and `protected_resource` | `src/auth/scope_gate.rs` (`insufficient_scope`) also prefixes each missing scope with `auth.scope_qualifier` in mode `oauth` (leaving mode `gateway` and mode `none` bare) | Keeps registry-side `INSUFFICIENT_SCOPE` (`details.scopes` and `suggestion`) aligned with AFD's `ProtectedResource` and 2.2 |

## Amendments from step U3

Step U3 ([#3624](https://github.com/lushly-dev/afd/issues/3624)) implemented sections 5, 6.1, 6.3 and D237 on 2026-12-03:

| Section | Said | Now | Why |
| --- | --- | --- | --- |
| 6.3 | `person-decision.v2.json` records `level: "declared"` and `evidence` | `state/shared/person.sqlite3` migrates schema `user_version` 3 to 4 (adding nullable `level` and `evidence` columns on `decisions` and `logins`, defaulting migrated hosted rows with `NULL` level to `"verified"`), and `Ledger::admit` checks that the mark's `level` and `evidence` match the stored decision | Preserves existing version 3 person stores across upgrade and prevents a mark from claiming another level or evidence than the stored decision |
| 6.3, S0's correction | Event keeps a version 4 `declared` confirmation (`schemas/event.v4.json`, `schemas/event-view.v1.json`) and `schemas/memory-record.v2.json` admits version 4 | `src/provenance.rs` bumps an event's envelope to version 4 only on event version 4+ for a valid `declared` confirmation when `erasure` is absent (dropping `local` and leaving `event.v3` at envelope version 3); `schemas/memory-record.v2.json`, `schemas/event.v4.json` and `schemas/event-view.v1.json` each constrain version 4 envelopes to `confirmation.assurance.level = "declared"` (refusing `local`) | Keeps every non-`declared` record and event byte-identical at envelope version 3 while enforcing H3 (`local` never in memory or events) in the schemas |
| 6.3 | `umbel_sdk::PersonDecision` gains `evidence: Option<Evidence>` | `evidence: Option<Box<Evidence>>` | Keeps `PersonDecision` compact (176 bytes instead of 240 bytes) so existing plugin enums holding `PersonDecision` (`plugins/knowledge`) stay below `clippy::large_enum_variant` without touching `plugins/` |

## Amendments from step U4

Step U4 ([#3624](https://github.com/lushly-dev/afd/issues/3624)) implemented sections 6.2 and 7.4 on 2026-12-04. Each
row wins over the text it names.

| Section | Said | Now | Why |
| --- | --- | --- | --- |
| 6.2 | The warning names `<acr_claim>` `<values>` | The rule's `acr_values` are joined by ", " inside the one pair of backticks (`` `phr, phrh` ``). The warning is given whether or not the provider's metadata can be read, after that namespace's other findings, and never adds a failure | The text gives one placeholder for a list; the rule is the deployer's configuration, not the provider's |
| 6.2 | The single-factor sentence is added "when no value of the rule's `amr_all` or `amr_any` is `mfa` or one of RFC 8176's six methods" | It is left out only when every login the rule matches shows such a method: one is in `amr_all`, or `amr_any` is non-empty and **each** of its values is one. RFC 8176's six are `auth::UV_AMR_METHODS` (`pin`, `fpt`, `face`, `iris`, `retina`, `vbm`), the user-verification methods `uv_amr` may name (D115) | The strictest reading: one of `amr_any` suffices to match, so `amr_any = ["pin", "pwd"]` lets a password alone through, which the literal text would not warn for |
| 6.2 | "The check's suggestion names the standard rule as the strict choice" | `auth.person`'s suggestion gains that sentence only when some person login has a declared rule; otherwise it is today's, byte for byte | A deployment without declared rules sees no change |
| 7.4 | "It warns for a provisional preset" | Once per preset, at the first issuer naming it, however many issuers name it | The warning is about the preset, not the issuer |
| 7.4 | Warns for 4's `scope` case and an audience that is not `http.public_url`; "without a preset it passes with no notes" | Both warnings hold for any issuer, with a preset or without: 4's case for every issuer whose access tokens are accepted and that reads `scope` while `auth.scope_qualifier` is set (an introspected issuer reads `scope` too, RFC 7662), and the audience case for every issuer whose `audience` is set and not byte-equal to `http.public_url` (only an issuer of JWT access tokens can set it, 3.2). The suggestion's remedy of reading `scp` is for an issuer with `verify = "jwt"`; an introspected issuer cannot set `scope_claims`. Without a preset and without either case, it passes with "No issuer names a preset" and no notes | Section 4 warns whenever the qualifier is set, which a file may do without a preset; 2.1 rule 6 compares byte for byte |
| 7.4 | "It notes the values the preset filled" | One note per issuer with a preset: each key in `preset_filled` (U1's record, on `IssuerConfig`, each `PersonLogin` and `AuthConfig`) as `<dotted key> = <value>` in `umbel.toml`'s spelling, the issuer's keys then those of each person login at it; a declared rule is spelt as an inline table. "filled none of this issuer's or its person logins' keys" when the file sets every one of them, which says nothing of `auth.scope_qualifier`. `auth.scope_qualifier` has its own note, naming the presets and issuers that filled it and that it applies to every issuer (7.2) | U1 already records which keys a preset filled, so no new record is needed; a person login takes its issuer's preset (7.1) |
| 7.4 | The provider-side settings "as a checklist" | One note per issuer with a preset, "confirm at <provider> what Umbel cannot see:", then 7.4's items verbatim, numbered `(1)` to `(8)` and joined by "; ", since a check's message is one string. The items, the provider's name and 7.3's warnings are data on `PresetDefaults` (`provisional_warning`, `provider`, `checklist`) | Presets are data (U1); an item may hold ";" itself, so numbering keeps items apart |
| 7.4, 7.2, D203 | The Entra checklist names `max_token_lifetime_s` | Beside the checklist item, when an issuer whose access tokens are accepted has `entra`, a note gives `auth.max_token_lifetime_s`'s value and, below 5400, that the preset does not raise it (D203): Entra's tokens live 60 to 90 minutes, a token is refused only when its `exp - iat` exceeds the limit, so one living longer than the value is refused, and 5400 admits the full range | The deployer sees the value in force, not only the advice |
| 7.4 | "Otherwise it passes" | Its pass message, with presets and no warning, is "Each preset is confirmed against a real deployment, and each issuer reads its tokens for this resource (<aliases>)", with the notes. While both presets are provisional, no issuer naming one passes | 7.3 |
| Phase 5, 6.1 | The hosted profile's checks | `auth.provider` follows `auth.issuers` in `crate::doctor::AUTH_CHECKS`, now 15 checks; phase 5's 6.1 table and the first hosted install guide gain its row | 7.4 |

## Follow-ups

| Date | Raised by | Follow-up | Where it goes |
| --- | --- | --- | --- |
| 2026-11-12 | This specification | If Entra refuses `:` in a scope value (E1), Umbel needs a mapping from provider scope names to its scopes | A new amendment here |
| 2026-11-12 | This specification | Entra issuers are per tenant; a multitenant `{tid}` issuer template would be a new AFD rule | Open; AFD's |
| 2026-11-12 | This specification | A command cannot ask for the standard rule only (for example `person.mcp = "verified-standard"`) | Open; a manifest change, the owner's |
| 2026-11-12 | This specification | Better Auth 1.8 is in beta; the `better-auth` checklist names it. Which `amr` Lushly's `resolve` returns for a passkey sign-in is not confirmed | Lushly's sign-in work |
| 2026-11-12 | This specification | A gateway backed by Entra needs its own signer of `umbel-gw+jwt` assertions; no Entra product provides one | Open |
| 2026-11-30 | Step S0 | `better-auth`'s confirmation against a real deployment has no step here: step E is section 9, which covers Entra only. 7.3 keeps the preset provisional until its passkey `acr` and `amr` claims are seen from a released Better Auth 1.8 or later | Open: operator work, shared with [#2007](https://github.com/lushly-dev/afd/issues/2007) |
| 2026-11-30 | Step S0 | Whether a `declared` login confirms memory: D187 says yes, which needs a memory envelope at version 4 that the memory write check, the SQLite store and phase 6's PostgreSQL memory step accept; or U3 refuses it by name, as H3 refuses `local`, which narrows D187 (the amendments from step S0, 6.3) | Decided 2026-12-01 by the owner: yes, as D187 says, for confirming, erasing and changing person-authority records ([D237](../../decisions.md)). Phase 6's PostgreSQL memory step (4e, [#3310](https://github.com/lushly-dev/afd/issues/3310)) must accept it |
| 2026-12-02 | Step U1's review | Archive import restored a decision's or `own` mark's assurance without checking it (PostgreSQL parsed it, the embedded store only checked it was there), so a `declared` one without its evidence would be restored and counted | Done ([#3818](https://github.com/lushly-dev/afd/issues/3818)), before U3: `umbel_store::archive::archived_assurance` applies `check_decider`'s assurance rule in each store's `check_standing` and `check_own`, and PostgreSQL's legacy v1 reindex |
| 2026-12-02 | The review of [#3818](https://github.com/lushly-dev/afd/issues/3818) | Memory archive import restored a memory version's envelope, its confirmation included, without checking it, so a `declared` confirmation without its evidence would be restored once U3 lets a `declared` login confirm memory (D237) | Done ([#3855](https://github.com/lushly-dev/afd/issues/3855)), before U3: `umbel_store::archive::check_archived_memory_envelope` holds an archived envelope to what the memory store writes (a version from 1 to 4; a confirmation from version 2, an assurance from version 3, never `local`; version 4 only for a `declared` confirmation with its evidence). Both stores check the archive's envelope, and PostgreSQL also the sealed mirror's copy it keeps at aad 2. The archive conformance case refuses a version 4 `declared` confirmation without its evidence on both stores; an embedded test restores one with it. PostgreSQL's tests (restoring a valid `declared` confirmation and refusing a forged aad-2 sealed mirror across `archive_import.rs`, `archive.rs` and `archive_bind.rs`) landed in step U3 (`store-postgres/tests/it/archive_memory_confirmation.rs`) |
| 2026-12-03 | Step U3's review | `plugins/knowledge` (`proposal/apply.rs`) recorded every MCP person-page decision as `Assurance::verified(...)` without checking `level`, and `schemas/proposal.v3.json` references `provenance-envelope.v3.json#/$defs/assurance` | Done ahead of U3 in [#3955](https://github.com/lushly-dev/afd/pull/3955): `person_of` and `Person::assurance` require `decided.level == "verified"` so a `declared` login can never be recorded as `verified`; supporting `Assurance::declared(...)` in `plugins/knowledge` and `proposal.v3.json` is tracked in [#3953](https://github.com/lushly-dev/afd/issues/3953) |
| 2026-12-04 | [#3953](https://github.com/lushly-dev/afd/issues/3953)'s host step | The 2026-12-03 row's schema half: a proposal admits `declared` in version 4, not version 3 ([section 12](#12-versions-d188)) | Host step: [#4171](https://github.com/lushly-dev/afd/pull/4171). The knowledge plugin's step (write version 4, record `Assurance::declared` with its evidence): merged in [#4213](https://github.com/lushly-dev/afd/pull/4213) |
| 2026-12-04 | [#3953](https://github.com/lushly-dev/afd/issues/3953)'s plugin step | `PROPOSAL_VERSION`, which stamps what is written, is still 3 once the knowledge plugin writes version 4 | The host step raising `PROPOSAL_VERSION` to 4 ([section 12](#12-versions-d188)): [#4248](https://github.com/lushly-dev/afd/pull/4248) |
| 2026-12-05 | The first hosted install's step G2 | `better-auth` ran end to end on Better Auth **1.8.0-beta.12** (passkey `acr` `phr` and `amr` `["mfa"]` through `authenticationContext.resolve`, `at+jwt` EdDSA tokens for the resource, `auth.person` and `auth.issuers` passing, logins recorded `verified`); the [guide's section 3](../../first-hosted-install.md#3-sign-in-provider-and-auth) has the configuration. A beta is not the released 1.8 section 7.3 asks for, so the preset stays provisional | Open: run again on a released 1.8, then end the provisional warning |
