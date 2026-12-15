# Share settings command schemas and lower the late settings ceiling

- Date: 2026-12-15
- Area: phase 7, builder
- Pull request: `t3/late-settings-budget-check` (Refs [#4668](https://github.com/lushly-dev/afd/issues/4668))

The settings commands share bounded strings, strict JSON schemas, command metadata and byte counts. Each schema factory still creates a fresh object. On Node 26.13.1, `pnpm -F @lushly-dev/loam-web budget --json` measured 152,276 bytes on `d773f5e91` and 147,369 after the change. That clears the 148,698 target against the original 150,200. The new ceiling is 150,320 bytes, including 2% rounded up to ten bytes.

Of 55 raw rows, 52 stayed identical. First-paint gzip went from 100,318 to 100,315 and Copilot panel gzip from 55,070 to 55,074. A separate comparison matched all 177 JavaScript assets by name and distinguished duplicate names by size. Substituting only the equal-length generated file references in the old assets reproduced all 176 non-settings files byte for byte. Gzip level 9 then reproduced the entry delta of −3 bytes, the panel’s +3 and its form-disabled import’s +1. The budget used the original emitted files throughout. All other ceilings and remaining questions stay open on the issue.
