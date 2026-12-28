---
"lushly-botcore": patch
---

### Fixed

- **`claim-list` stays fast after the factory gateway publishes a check result** ([#6341](https://github.com/lushly-dev/afd/issues/6341)). A check result, a factory metadata file or a deleted factory ref dropped the gateway's cached issues, so the next `claim-list` read the whole repository again. These writes change no issue, so they now drop only the cached pull requests.
