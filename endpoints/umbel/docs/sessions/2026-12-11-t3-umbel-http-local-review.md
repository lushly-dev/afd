# Local review page for the mode-none HTTP agent

- Date: 2026-12-11
- Area: the ideas plugin and its host records
- Pull request: [#4948](https://github.com/lushly-dev/afd/pull/4948), on `t3/umbel-http-local-review`

Following the owner's decision of 2026-12-11 on [#4672](https://github.com/lushly-dev/afd/issues/4672), when
`person.local.enabled = true` in `auth.mode = "none"`, `for_of_local_with_binding` (`src/person/mod.rs`) now admits the
token-authenticated HTTP caller (`Transport::Http`, `Authentication::None`, `agent:loopback`, with no namespace,
issuer, delegation chain, token binding, scopes or spaces, and sealed by `dev.umbel/loopback-bearer-seal` from
`require_bearer`'s private `LoopbackBearerVerified` extension) beside the stdio caller, with no separate configuration
key.

Each caller keeps its own `actor` and persists its transport binding (`None` for stdio and pre-change decisions;
`Some("local:http")` for mode-`none` HTTP) so stdio and HTTP cannot spend each other's decisions even when
`principal.local_id = "loopback"` without `on_behalf_of`, while both share `subject = local_subject(config)` under
`namespace = "local"` so pending decisions from either show on `/d/`. Decisions remain at `level = "local"` (`method =
"local-page"`) and stay excluded from `verifiedOnly` reads unless a space lists `local` in `verified_levels`.
`person_decides` (`src/plugins/record_services.rs`) checks the attested local person against `spaces.<id>.person`,
`schemas/principal.v2.json` admits `humanPresent: local` for `authentication: "none"`, and the Ideas host-review
specification ([A54 to A58](../plugins/ideas/host-review.spec.md#amendments-for-the-mode-none-http-caller)), doctor
warning, and CLI description are updated in step.
