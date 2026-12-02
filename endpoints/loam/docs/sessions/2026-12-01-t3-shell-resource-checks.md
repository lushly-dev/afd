# Shell resource checks before autonomy enforcement (#3577)

- Date: 2026-12-01
- Area: phase 5, bus, copilot and mounted servers
- Pull request: [#3800](https://github.com/lushly-dev/afd/pull/3800), on `t3/shell-resource-checks`

Wired read-only shell resource validation before autonomy mode enforcement (`enforce.ts`, `copilot/commands.ts`, `late/copilot-wiring.ts`, lazy `late/shell-preflight.ts`) so shell commands targeting missing, restricted, out-of-scope, trashed, archived, unavailable, disabled or unlisted resources refuse directly without raising confirmations, storing suggestions, or counting `acted`/`suggested` in approval health. `shell-preflight.ts` imports types alone and loads lazily from `late/copilot-wiring.ts` on agent/MCP shell calls so first paint, `late`, `late-copilot`, and `late-settings` stay within D161 bundle ceilings (`kernel` 177,288 / 177,500, `late` 199,630 / 199,800, `late-documents` 13,799 / 13,800, `late-copilot` 131,617 / 131,800, `late-settings` 149,964 / 150,000). Verified with `@lushly-dev/loam-kernel` typecheck and `src/late/shell-preflight.test.ts` (20/20), `@lushly-dev/loam-web` budget, and `pnpm verify` on 2026-12-01/02. Closes [#3577](https://github.com/lushly-dev/afd/issues/3577) under epic [#3396](https://github.com/lushly-dev/afd/issues/3396).
