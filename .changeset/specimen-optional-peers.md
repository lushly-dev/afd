---
"@lushly-dev/specimen": minor
---

Vite and the test helpers are optional peer dependencies, not dependencies (#1787). Installing `@lushly-dev/specimen` no longer brings `vite`, `@testing-library/dom`, `@testing-library/jest-dom`, `@testing-library/user-event`, `@vitest/expect`, `@vitest/spy`, `chai` or `@types/chai`; listing, rendering, comparing and every AFD command but `specimen-build` need none of them.

- **Breaking for a project that builds or uses `@lushly-dev/specimen/test`:** install what that part needs, at the ranges in Specimen's `peerDependencies`. The static build (`build()`, `specimen-build`) needs `vite`, which `@lushly-dev/specimen-cli` brings; a story that imports `@lushly-dev/specimen/test` needs the other seven. Without Vite, the build fails with `OPTIONAL_PEER_MISSING`, naming it, with the install command in the message and the suggestion. Without the helpers, rendering such a story fails the same way, and a run's or matrix cell's failure message names the package and the install command. Only an unresolved specifier `./test` itself imports, of a helper Specimen's installation cannot resolve, is reported so; any other unresolved import is left as the page reported it. `specimen-migrate --helpers`, which switches imports to `@lushly-dev/specimen/test`, now leaves a project that needs those seven.
- The keyboard data follows Playwright 1.64.1: `NumpadDecimal` without Shift is `Delete`, as Playwright sends it, where it was the NUL character from Playwright 1.63.
