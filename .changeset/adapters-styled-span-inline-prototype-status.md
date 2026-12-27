---
"@lushly-dev/afd-adapters": patch
---

Guard the `STATUS_COLORS` lookup in `styledSpan` inline mode with `Object.hasOwn` so prototype keys such as `toString`, `constructor`, and `__proto__` fall back to `inherit` instead of rendering inherited properties as CSS color values (#6217).
