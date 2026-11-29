---
"@lushly-dev/specimen": minor
---

Specimen moves to Playwright 1.65.1 and the headless shell it names, Chromium 159.0.8154.6 (#901).

- **Breaking for a project that pins Playwright:** Specimen requires exactly `playwright` 1.65.1. A project that overrides it to 1.64.1 fails at the first render with `PLAYWRIGHT_VERSION_MISMATCH`, naming both versions. Install the new shell with `npx playwright@1.65.1 install --only-shell chromium`.
- The host passes headless Chromium the switches Playwright 1.65 passes:
  - `--disable-stack-profiler` and `--do-not-de-elevate` are new, and `--disable-client-side-phishing-detection` and `--export-tagged-pdf` are gone;
  - `SkipListAccountsWithoutGaiaCookies` is enabled;
  - the disabled-feature list follows Playwright's: it adds `AvoidCorsURLLoaderRestartOnRedirect` (which Playwright 1.64 already disabled), and Playwright 1.65 changed which other features it disables.
- A page's dedicated workers get the context's locale, as Playwright 1.65 gives them: a worker's `navigator.language` was `en-US` whatever the locale.
- Scenario actions follow Playwright 1.65's actionability:
  - A click or fill waits until no ancestor, across shadow roots, has `inert`. A fill of a `delegatesFocus` host waits on the control inside it that it changes.
  - A label around an `<option>` or `<optgroup>` no longer redirects to the label's control.
  - `aria-readonly` is matched without regard to case, so a fill waits while it is `TRUE`.
  - A fill of a colour or date-like input still trims the value, but no longer lowercases a colour or checks that the browser kept the value. A malformed date, which used to fail the scenario with "Malformed value", now leaves the field empty and the scenario passes.
  - A fill of a nested contenteditable focuses the outermost editable ancestor before selecting the text.
- ARIA snapshots quote `~`, `.inf`, `.nan` and their signed and upper-case forms, as Playwright 1.65 writes them.
