---
"@lushly-dev/violet-afd": minor
"@lushly-dev/violet-runtime": minor
"@lushly-dev/violet-core": patch
---

A key for a page's theme switcher (Hosted Violet phase B3, #3631):

- **`theme:read`:** a new scope that `tokens:read`, `read` and `*` cover. It reaches one read, `tokens.resolve` without lineage, and a caller that holds it without `tokens:read` gets each token's `id`, `value`, `resolvedValue` and `finalValue`, with `resolvedAt` set to the node asked for: no `ancestryChain`, metadata, owner, reason, lineage or source name, and no token whose reference does not resolve there (its value names the token it points at, which a copy can bring from another branch). A loop it meets suggests telling the theme's maintainer, not commands it cannot run. `includeLineage` needs `tokens:read`, checked before the node is looked up. `tokens.resolve`'s output schema now marks `ancestryChain` and each token's `metadata` optional.
- **`violet-key-create`:** a page's key has `theme:read` alone, a `node` and at least one origin, or it is refused with `VALIDATION_ERROR` and a suggestion; no other key may list origins. An origin is taken only as a browser sends it (https, or http on `localhost`, `127.0.0.1` or `[::1]`; no wildcard, `null`, path, default port or upper case). The `BINDING_NOT_ENFORCED` warning is gone, since the service enforces origins, and a page's key is warned `PAGE_KEY`: every visitor can read it, and the origin check is not authentication; its reasoning says to put it in the page, not in a secret store. `apikeys.create` refuses `theme:read`, and the seed check warns `PAGE_KEY_INCOMPLETE` for a page's key the service would refuse.
- **`violet-runtime`:** a `429 Too Many Requests` for a node the runtime holds in its cache is answered with the cached copy (a `cache:hit` event with `limited: true`), and the next load asks again; with nothing cached it still fails. A runtime with an `apiKey` keys its cache entries by a fingerprint of that key (FNV-1a, not the key), so two keys in one page's storage never read each other's copies; what an earlier version cached under a key is not read, so the first load after the upgrade fetches afresh.
- **`violet-core`:** the OpenAPI description of `GET /api/v1/nodes/{id}/tokens` names `theme:read` and `ORIGIN_NOT_ALLOWED`.
