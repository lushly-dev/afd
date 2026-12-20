# Pair the copilot relays' body contract offline

- Date: 2026-12-20
- Area: phase 5, bus, copilot and mounted servers
- Branch: `t3/paired-host-desktop-contract-fixtures` (part of
  [#5447](https://github.com/lushly-dev/afd/issues/5447), its first step)

Tests only. The hosted relay's `checkedModelBody` (`host/src/copilot-body.ts`) and the desktop's
`checked_body` (`desktop/src-tauri/src/models.rs`) now run one shared fixture,
`manifest/test/fixtures/copilot-body-contract-cases.json`, from
`host/src/copilot-body-contract.test.ts` and `desktop/src-tauri/tests/copilot_body_contract.rs`.
Every request and response in it is invented, and the provider is a loopback server.

- **Bodies:** each kind has a permitted tool-round control, with the exact body forwarded upstream.
  OpenAI's own endpoint gets `max_completion_tokens`, and a compatible server keeps `max_tokens`.
  Both relays refuse `reasoning_effort` (`"high"` and `"none"`), Responses-style `reasoning` and
  `input`, a caller's `max_completion_tokens`, and tool schemas that are not plain objects. They
  also refuse provider tools, files and URLs.
- **Refusals:** a reasoning model's refusal of function tools on Chat Completions, and a 401
  quoting a key, end as `MODEL_REFUSED` with the provider's status. Neither relay passes on the
  provider's words.
- **Left for #5447:** making a copilot tool turn work with an OpenAI reasoning model. The issue's
  options are the Responses API, or `reasoning_effort: "none"` when tools are offered. Neither
  relay changed here.

Verified on 2026-12-20: the hosted test passed (46 tests) and the desktop test passed (2 tests).
Adding `reasoning_effort` to either allow-list failed that relay's test; both changes were
restored.
