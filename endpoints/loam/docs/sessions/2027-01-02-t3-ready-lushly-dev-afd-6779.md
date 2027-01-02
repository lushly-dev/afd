# Violet editor file actions and staged changes

- Date: 2027-01-02
- Area: phase 5, bus, copilot and mounted servers
- Issue: [#6779](https://github.com/lushly-dev/afd/issues/6779) on `t3/ready-lushly-dev-afd-6779`

Import and Export share a busy state and clear the previous result when a file action starts.
Cancel reserves the staged changes while a preview finishes, so another Cancel or Apply cannot
act on the same changes. On 2027-01-02, six Chromium cases reproduced the failures on
`d50691742` and passed with the fix using Vitest with `vitest.specimen.config.ts` in the Violet app.
