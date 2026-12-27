# Loam: enforce `sends` on Act for untrusted connected apps (#6172)

- Date: 2026-12-27
- Area: phase 4, settings, experiments, notifications, overlays
- Pull request: on `t3/ready-lushly-dev-afd-6172`, Closes [#6172](https://github.com/lushly-dev/afd/issues/6172)

## Summary

- Extracted `commandSends(tool, entryEffects)` in `endpoints/loam/packages/kernel/src/apps/trusted-app.ts`
  and recorded `sends: true` on discovered `CatalogCommandV1` records in both AFD (`apps/mounted.ts`)
  and plain-MCP (`apps/plain-mcp.ts`) discovery, independently of whether the app is trusted. Both
  discovery paths preserve all manifest entries that normalize to the same command name so a later
  normalized sibling cannot discard an earlier `sends = true` or `external` declaration.
- Propagated `sends: true` onto `CommandOwner` (`apps-runtime.ts`, `apps/mounted.ts`, from
  `command.sends === true` alone so pre-#6172 untrusted catalogs keep replay parity while trusted
  catalogs continue using `owner.trust === 'sends'`), `AutonomyCommandV1` (`settings/autonomy.ts`,
  `settings/autonomy-rules.ts`), and `mountOf` (`late/copilot-wiring.ts`).
- Applied the `sends` default (`ask`) and `sends` ceiling (`at most ask`, unless a rule names that very
  command) in `settings/autonomy-rules.ts` and `copilot/enforce.ts` for every connected app, trusted or
  not. `unsaid`, `runs`, exposure (`openToAgents`), claim descriptions, and taint exemptions remain
  trusted-only; apps that say nothing stay unchanged.
- Verified with unit and end-to-end kernel tests in `apps/trusted-app.test.ts`, `apps/plain-mcp.test.ts`,
  and `settings/autonomy-rules.test.ts` and `pnpm -F @lushly-dev/loam-web budget`.
