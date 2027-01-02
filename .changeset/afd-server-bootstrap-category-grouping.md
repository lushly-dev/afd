---
"@lushly-dev/afd-server": patch
---

Group `afd-help` commands by their declared category in both `brief` and `full` formats, and store category groups in a `Map` in `afd-help` and `afd-docs` so prototype-named categories such as `constructor` or `__proto__` do not collide with `Object.prototype` (#6802).
