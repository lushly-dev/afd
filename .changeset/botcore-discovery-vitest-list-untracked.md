---
"lushly-botcore": patch
---

### Fixed

- `gate-discipline` `check-test-discovery.mjs`, for a Vitest config in list mode: with `"failUntracked": true`, a file Vitest lists that git does not track, ignored files included, now fails as a listed runner's files do (`vitest.config.ts: Vitest lists scripts/coverage/probe.test.mjs, which git does not track`). With `"exclusive": true`, a file two projects of one config collect, and so run twice, now fails, test-named or not, since each project counts as its own runner; the browser instances of one project count as that project under the names Vitest gives them (`web (chromium)`, `web (firefox)`), not under names of their own. As for a listed runner, a scoped run still reports every untracked file the config lists. The skill's version is now 1.6.0 so a consumer can tell the seeded copies apart (#4551).
