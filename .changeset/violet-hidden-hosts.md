---
"@lushly-dev/violet-elements": patch
---

Violet elements such as `violet-icon` now respect the HTML `hidden` attribute, so hidden controls leave the tab order. Removing the attribute restores their layout (#5655).
