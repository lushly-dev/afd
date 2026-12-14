---
'@lushly-dev/violet-core': patch
---

Document all 13 previously omitted hosted API routes in `buildOpenApiSpec()` (`GET /api/v1/health/commands`, `GET /api/v1/openapi`, `GET /api/v1/openapi/spec.json`, `GET /api/v1/openapi/spec.yaml`, `PUT /api/v1/nodes/{id}/tokens/{token}`, `DELETE /api/v1/nodes/{id}/tokens/{token}`, `GET /api/v1/tokens/{token}/lineage`, `POST /api/v1/tokens/copy`, `POST /api/v1/tokens/reset`, `GET /api/v1/analyze/{nodeId}/compliance`, `GET /api/v1/analyze/{nodeId}/deviations`, `GET /api/v1/analyze/compare/{nodeA}/{nodeB}`, and `GET /api/v1/analyze/{nodeId}/constraints`), declare explicit `security: []` and omit `429 RateLimited` on all 5 public paths, add `OverrideTokenInput`, `CopyTokenInput`, `ResetTokenInput`, `HealthCommandsResponse`, and `OpenApiDocument` schemas, and fix existing drift (`AddTokenInput.reason` and `selector`/`groupByCategory`/`exportStyle` query parameters on `GET /api/v1/export/{nodeId}/{format}`) (#5184).
