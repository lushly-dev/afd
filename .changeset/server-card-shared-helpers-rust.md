---
"afd-rust": minor
---

### Added

- **Shared public HTTP document responder and Host/ETag/CORS helpers (`afd::server::card`, re-exported from `afd::server`)** ([#5221](https://github.com/lushly-dev/afd/issues/5221)):
  - `PublicDocument` (`PublicDocument::new`, `with_cache_control`, `bytes`, `etag`, `media_type`, `cache_control`, `respond`) for pre-serialized static public discovery documents (`GET`, `HEAD`, `OPTIONS`, `304 Not Modified`, `405 Method Not Allowed`, deterministic SHA-256 `ETag`, `Cache-Control`, `X-Content-Type-Options: nosniff`, and public read-only CORS headers), with `ServerError::InvalidPublicDocument` on invalid header values.
  - Composable HTTP helpers `compute_etag`, `etag_matches_bytes` (raw-byte RFC 9110 §13.1.2 `If-None-Match` comparison preserving matches alongside `obs-text` bytes), `apply_public_cors_headers`, `plain_text_error`, `reject_disallowed_host`, `reject_disallowed_host_strict` (failing closed with `403 Forbidden` on an empty `allowed_hosts` slice after syntax validation), and `reject_oversized_body`.
