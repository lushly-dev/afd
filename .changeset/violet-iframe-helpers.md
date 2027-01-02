---
"@lushly-dev/violet-elements": patch
---

Make fieldset-disabled detection, enclosing dialog lookup/observation, and overlay fallback positioning work inside iframes and secondary windows by avoiding cross-realm `instanceof` checks and parent-window viewport/listener assumptions.
