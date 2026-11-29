---
"@lushly-dev/specimen-cli": patch
---

The CLI depends on Vite, which `@lushly-dev/specimen` now declares as an optional peer, so `specimen build` still works, also when the CLI is installed apart from the project (#1787). Stories that import `@lushly-dev/specimen/test` need its helpers in the project: without them `specimen render` fails with `OPTIONAL_PEER_MISSING` and the install command, and `specimen run` returns a successful result whose story outcome failed, with that message.
