---
"@lushly-dev/fast-element": patch
---

Under the scoped registry polyfill (WebKit today), `attachShadow` now honours the standard `customElementRegistry` option once `ensureScopedRegistrySupport()` has run, whether it loaded the polyfill or found one loaded earlier: a host root attached with only that key gets the scoped registry instead of silently falling back to the global one. Under the polyfill, every root attached with a registry, by either key, also exposes it as `root.customElementRegistry`. The polyfill read only the older `registry` key ([#4329](https://github.com/lushly-dev/afd/issues/4329)).
