# Hosted route contracts

How the service's tests prove that the 13 hosted routes [#5184](https://github.com/lushly-dev/afd/issues/5184) added to the OpenAPI document (`buildOpenApiSpec()` in `@lushly-dev/violet-core`) behave as the document says, and where the service and the document still differ ([#5323](https://github.com/lushly-dev/afd/issues/5323)).

## What each test checks

| Test | What it proves |
|---|---|
| [`foundations/violet/packages/core/src/openapi/index.test.ts`](../../../foundations/violet/packages/core/src/openapi/index.test.ts) | The document's own text: the 13 operations, their parameters, request bodies, responses, `security: []` on public routes and `deprecated` on the compare route ([#5199](https://github.com/lushly-dev/afd/pull/5199)). |
| [`test/openapi-routes.test.ts`](../test/openapi-routes.test.ts) | The document and the Hono app list the same routes; every `$ref` resolves; `security: []` and the missing `429` match `isPublicApiPath`. |
| [`test/openapi-route-contracts.test.ts`](../test/openapi-route-contracts.test.ts) | The routes themselves, run outside development mode against the document, as below. |

`openapi-route-contracts.test.ts` requests each route on in-memory fixtures it creates for itself. It takes the statuses, scopes and rate limit headers it expects from the document, and states the service's own details, such as error envelopes and audit events, itself. It sends nothing to a hosted service.

- **The 5 public routes** (`/api/v1/health`, `/health/commands`, `/openapi`, `/openapi/spec.json`, `/openapi/spec.yaml`) answer without a key with a status the document lists. They send no `X-RateLimit-*` or `Retry-After` header and do not count against the key sent. They answer the same way with an unknown key and with a key whose limit is spent.
- **`spec.yaml`** answers the documented `501` as a JSON envelope: `NOT_IMPLEMENTED`, a `suggestion` naming `spec.json` and `meta.requestId`. `/openapi` wraps the same document `spec.json` serves.
- **The 9 protected routes** (the token override, subtract, lineage, copy and reset routes and the four analyze routes), each from a fresh tree:
  - answers `401 UNAUTHORIZED` without a key or with an unknown one;
  - answers `403 INSUFFICIENT_SCOPE`, with the documented scope in `error.details.scopes`, to a key with another resource's scope;
  - succeeds, with a documented status, for a key that has only the scope its `403` response names;
  - answers `429 RATE_LIMITED` once the key's limit is spent, with every header the `RateLimited` response documents.
- **The deprecated compare route** still answers `200`, with a `DEPRECATED_COMMAND` warning and `metadata.deprecated` in its body.
- **Existing-route parameters** fixed in #5199:
  - `reason` on `POST /api/v1/nodes/{id}/tokens` is stored on the node's operation log and its audit event.
  - `selector` replaces `:root` in CSS output when it is one CSS selector list, and is refused with `400 VALIDATION_ERROR` otherwise. An empty one is refused too.
  - `groupByCategory=true` groups SCSS output by category.
  - `exportStyle` takes `flat` or `nested`, defaults to `nested` when it is absent or empty, and refuses any other value with `400 VALIDATION_ERROR`.

## Scenario sources

Violet PRs 157 and 162 (in the upstream repository, which is private) named these scenarios before the hosted API moved here. The MIT grant for the import ([#3737](https://github.com/lushly-dev/afd/issues/3737)) does not cover later upstream changes. The tests here were written from AFD's public contract and the service's own behavior, and they copy no upstream source, fixtures or test files.

AFD keeps its newer behavior where those PRs recorded differences: a key without the route's scope gets `403 INSUFFICIENT_SCOPE`, commands use `violet-*` names, protected nodes are refused with `OPERATION_NOT_ALLOWED`, and `POST /api/v1/command` and `GET /api/v1/commands` are served. PR 162 lists these as Violet-side cutover work, so none of them needs a regression here.

## Known deviations

These are documented as they stand. Changing them changes the public contract, which needs a separate decision.

| Route | Service | Document |
|---|---|---|
| `POST /api/v1/nodes/{id}/tokens` | Also answers `401 UNAUTHORIZED`, `403 INSUFFICIENT_SCOPE` (`tokens:write`) and `404 NODE_NOT_FOUND` | Lists only `201`, `400` and `429` |
| `GET /api/v1/export/{nodeId}/{format}` | Also answers `401 UNAUTHORIZED`; `400` for the export command's failures (`VALIDATION_ERROR`, such as an `exportStyle` outside `flat`/`nested`, `CIRCULAR_REFERENCE`, `INVALID_TOKEN_VALUE`, `TOKEN_REFERENCE_NOT_FOUND`); and `501` for its `NOT_IMPLEMENTED` | Lists only `200`, `403`, `404` and `429` |
| `GET /api/v1/export/{nodeId}/{format}` | Treats any `groupByCategory` other than `true` (such as `1`) as off | Types it as a boolean |
| `GET /api/v1/analyze/{nodeId}/constraints` | Treats any `includeInherited` other than `false` (such as `0`) as on | Types it as a boolean, default `true` |
| `GET /api/v1/analyze/compare/{nodeA}/{nodeB}` | Flags the deprecation in its body only, with no `Deprecation` header (the command route sends one for a deprecated command) | Marks it `deprecated` |
| `GET /api/v1/tokens/{token}/lineage` | Its `400 VALIDATION_ERROR` for a missing `node` query parameter has no `error.suggestion` | Does not require one, but AFD gives every failure a suggestion |
| Public routes in the README's Surface list | Serve `spec.json` and `spec.yaml` without a key too | The README lists only `/health`, `/health/commands` and `/openapi` |

`openapi-route-contracts.test.ts` pins the 401, 403, 404 and `exportStyle` 400 statuses of the first two rows in `UNDOCUMENTED_STATUSES`: if the document starts listing one, the test fails and its entry must come out. It also pins the `groupByCategory` row, the missing `Deprecation` header and the lineage `400` without a suggestion. The `includeInherited` observation comes from the handler. The current test does not exercise an inherited constraint.
