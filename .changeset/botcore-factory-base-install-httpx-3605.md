---
"lushly-botcore": patch
---

### Fixed

- **`botcore_factory.cell_env`** no longer imports `botcore_factory.gateway.github_app` (which pulls extra-only `httpx` and `pyjwt` at module level); private-file readers now live in dependency-free `botcore_factory.private_files` (re-exported from `gateway.github_app`), so base `botcore-factory` installs can import `botcore_factory.cells` and read cell token files without the `gateway` extra (#3605).
