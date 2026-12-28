---
"@lushly-dev/afd-testing": patch
---

Return an error for a fixture that isn't an object, instead of crashing or applying it (#6251). `loadFixture` now fails, naming the file, when the fixture or its `base` holds `null`, an array, a string or a number. `applyFixture` returns an error for such data and applies nothing. The todo adapter's validator reports `todos[i] must be an object` for each bad entry and goes on to check the rest.
