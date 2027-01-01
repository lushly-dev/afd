---
"@lushly-dev/violet-afd": patch
---

Allow `violet-token-remove` to undo a token added again after subtraction. Refuse removal when a copied value still references the token, including inside a composite.
