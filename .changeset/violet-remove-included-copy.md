---
'@lushly-dev/violet-afd': patch
---

`violet-token-remove` now refuses to remove a token when another node copies it from a node that includes the library. The refusal names the copying node so you can update the copy first.
