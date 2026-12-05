---
"lushly-botcore": patch
---

### Security

- **The factory gateway and the lane hide and refuse GitHub's stateless installation tokens.** These `ghs_` tokens are a JWT of about 520 characters, with two dots, underscores and dashes, where the earlier ones were 40 characters: the prefix, its underscore and 36 alphanumerics. The gateway's `github-token` secret rule did not match one, so a body or comment holding it was sent, and the redaction of `git push` and `commit-tree` errors and of handoff records left part of the token in the text. Each now has a branch for the stateless form that asks for its two dots, so an identifier such as `ghp_build-notes` is still not a secret, and the error redaction also hides classic `ghp_`, `gho_`, `ghu_` and `ghr_` tokens, where it hid only `ghs_` before.
