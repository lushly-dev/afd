---
"lushly-botcore": minor
---

### Added

- **The gate-discipline discovery check can ask Vitest for a computed config's files (#2928).** A config listed in the register as `"vitest": [{"config": "<path>", "mode": "list"}]` is not parsed: its runners claim what the repository's installed Vitest lists for them (`vitest list --filesOnly --json` with each runner's `--project` and file arguments, started with the current Node from `node_modules/vitest`, never `npx`). A repository whose Vitest config builds its include lists or projects in code, as Lushly's does, can then run the seeded check instead of exempting every test file. Without the install, or when Vitest cannot list, that config fails with the reason and the install command, never falling back to the parse; an entry whose config nothing starts fails as stale. Other configs are still read lexically, and the seeded `gate-discipline` skill moves to 1.3.0.
