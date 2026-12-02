---
"lushly-botcore": minor
---

### Added

- **The gate-discipline discovery check supports Vitest driver scripts and opt-in exclusive runner ownership (#2928).** Policy `"runners"` entries now accept `{"script": "<path>", "vitest": "<config>"}` (with optional `"cwd"` and `"projects"`) so repositories whose workflows or hooks launch Vitest through Node driver scripts activate that config (in list mode when listed under `"vitest"`, else lexically) while still self-invalidating when the script disappears or stops being invoked. Setting `"exclusive": true` in the policy fails when more than one logical runner claims the same test file, while allowing repeated invocations of the same config or `node --test`. The seeded `gate-discipline` skill moves to 1.5.0.
