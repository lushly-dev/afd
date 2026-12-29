---
"afd-spec": patch
---

[`spec/http.md`](https://github.com/lushly-dev/afd/blob/main/spec/http.md#h4-host-and-origin-checks) now notes the per-language `allowedHosts` entry forms (TypeScript host names only; Python and Rust `host:port` for an exact port alongside bare host names; Python-only `host:*`), and `spec/vectors/server-card.json` adds a shared `hostValidation` table plus zero-padded and invalid port card-URL vectors exercised across TypeScript, Python and Rust (#6427).
