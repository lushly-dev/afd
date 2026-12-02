# Taint source titles and whole-mount manifest description (#3579)

- Date: 2026-12-02
- Area: phase 5, bus, copilot and mounted servers
- Pull request: [#3817](https://github.com/lushly-dev/afd/pull/3817), for [#3579](https://github.com/lushly-dev/afd/issues/3579)

Phase 5 exit follow-up closing the 2026-11-22 step 4 row in
`endpoints/loam/docs/phases/5-copilot/spec.md#follow-ups`:

1. **Taint source titles in confirmations and replies:**
   - `genericAskedFor` in `endpoints/loam/packages/kernel/src/late/copilot-wiring.ts` now takes a
     `titleOf` resolver (wired in `endpoints/loam/packages/kernel/src/late/index.ts` to
     `ownerTitle(deps.summaries(), source)`), so confirmation prompts name each taint source by its
     human-readable instance title (with twin-title disambiguation, workspace title overrides, and
     shell-name spoof protection) while keeping canonical instance IDs in `asked.sources` and
     `session.taint`.
   - `askedWords`, `taintWords`, and `renderCards` in `endpoints/loam/packages/chrome/src/copilot/cards.ts`
     accept `titleOf`, and `LoamCopilotPanel.refresh()` in `endpoints/loam/packages/chrome/src/copilot/panel.ts`
     resolves titles via `app-list` and `@lushly-dev/loam-kernel/owner-title` for confirmation lines,
     suggestion cards, and tainted reply marks.
2. **Whole-mount manifest description in deployer text:**
   - `AppsRuntime` (`endpoints/loam/packages/kernel/src/apps-runtime.ts`) and `createOperations`
     (`endpoints/loam/packages/kernel/src/apps/operations.ts`) expose `descriptionOf(instance)` from
     the validated `record.manifest.plugin.description`.
   - `mountOf` in `endpoints/loam/packages/kernel/src/late/copilot-wiring.ts` includes the trimmed
     manifest description (up to 500 chars) in `deployerText` alongside the entry/manifest title so
     `whole` mounts pass only deployer-authored title and description to the copilot.
