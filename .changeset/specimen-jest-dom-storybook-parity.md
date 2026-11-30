---
"@lushly-dev/specimen": patch
---

**The `@testing-library/jest-dom` optional peer is 6.9.1, the version Storybook 10.6's `storybook/test` uses**, as Specimen's other test helpers already match it. Specimen 2.2.0-preview.10 depended on jest-dom 7.0.1, which an automated update had brought in. 6.10 and 7.x add only the `toContainAnyBy*` and `toContainOneBy*` matchers, so a play that runs in both Specimen and Storybook keeps working; a project that has jest-dom 7 installed should install 6.9.1, since npm refuses to install Specimen alongside jest-dom 7 with `ERESOLVE` (unless run with `--legacy-peer-deps` or `--force`), and pnpm warns of an unmet peer.
