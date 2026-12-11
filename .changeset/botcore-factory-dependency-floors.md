---
"lushly-botcore": patch
---

### Fixed

- **`botcore-factory` dependency minimums** now declare `lushly-botcore>=0.25.0` (was `>=0.13.0`, #4952) and `afd>=0.14.0` (was `>=0.9.0`, #2607). `lushly-botcore` `0.24.0` is the first published release with every imported Botcore symbol (`botcore.failures`, `botcore.host.is_human_confirmed`, `botcore.host_client.{load_token,resolve_remote_client}`, `botcore.host_http.current_token`) and `0.25.0` adds `"instance"` to `botcore.host_tokens.SCOPE_KEYS` (#4829) used by `writer-issue`. `afd` `0.14.0` is the first published release shipping `afd.Recovery` and `CommandError.recovery`.
