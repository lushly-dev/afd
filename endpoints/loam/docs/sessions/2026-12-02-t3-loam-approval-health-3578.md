# Approval health metrics and flag beside autonomy rows (#3578)

- Date: 2026-12-02
- Area: phase 5, bus, copilot and mounted servers
- Pull request: [#3822](https://github.com/lushly-dev/afd/pull/3822), for [#3578](https://github.com/lushly-dev/afd/issues/3578)

Phase 5 exit follow-up closing the 2026-11-21 step 3 row in
`endpoints/loam/docs/phases/5-copilot/spec.md#follow-ups` (section 6.3):

1. **Lazy approval-health formatter and renderer (`settings/autonomy-health.ts`):**
   - `healthMetricsWords` formats 6.3's counters and explicitly labeled ask/confirm/decline rates
     (`of calls` vs `of asks`, omitting percentages over zero divisors, and appending optional
     `withdrawn` and `ranSuggestion` counts).
   - `rowHealthFor` aggregates per-command, per-app, and scope-wide metrics across policy and
     non-policy rows while suppressing duplicate app-row flags for commands that already have their
     own command row at the same level.
   - `renderApprovalHealth` adopts token-only `.row-health` and `.flag` warning styles via a
     module-level constructable `CSSStyleSheet` on `root.adoptedStyleSheets` (obeying `style-src
     'self'` with zero inline `<style>` elements), prefixes workspace row metrics with
     `All projects:` when a project view is active, populates general/app/command row slots from
     their matching workspace or project `approval-health-get` answer, and renders the active
     scope's summary section with `Overall:` totals and policy-only flags.
2. **Autonomy settings integration (`settings/autonomy.ts`):**
   - Adds hidden `.row-health` slots beside general, app, and command autonomy rows, clears stale
     `#autonomy-health` content on redraw, and tracks health reads with a dedicated `#healthReads`
     counter so a failed "Show more rules" read does not cancel an in-flight health read.
   - Fetches workspace and active-project `approval-health-get` in parallel with
     `import('./autonomy-health.js')`, keeping static `settings` under its ceiling
     (`54,534 / 54,700`) while `autonomy-health` (3,589 B minified) loads lazily on demand outside
     the static `settings` budget row.
3. **Verification:**
   - Unit tests in `package.test.ts` (CSP `el('style'` guard), `autonomy-health.test.ts`,
     `autonomy-health-render.test.ts`, and `autonomy-health-scope.test.ts`).
   - Chromium tests in `endpoints/loam/packages/web/test/browser/autonomy.test.ts` asserting real
     computed `.flag` warning styles, zero CSP violations, general/app/command row health, `Overall:`
     totals, redraw/concurrency behavior, and axe across `light`, `dark`, and `high-contrast`, plus
     `loam-lint-tokens` (180 files, 0 violations).
