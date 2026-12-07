# Phase 7, step 9: the builder profile and its skills

- Date: 2026-12-07
- Area: phase 7, the copilot's `builder` profile (`@lushly-dev/loam-kernel`, `@lushly-dev/loam-copilot`, `@lushly-dev/loam-chrome`, `@lushly-dev/loam-web`) and the repository's skills
- Issue: [#888](https://github.com/lushly-dev/afd/issues/888), under epic [#4314](https://github.com/lushly-dev/afd/issues/4314)
- Branch: `t3/loam-p7-step9-builder-profile`

Built section 20's step 9 of the [phase 7 specification](../phases/7-builder/spec.md): section 8, `skills/exports.json` and P7-A6. What was built is in the specification's status block and its "as built by step 9" notes in sections 6, 7 and 8.

Decisions taken in the step, each recorded in the specification:

- **7.1's list stays in main.** A section's sidebar content is first-paint layout; the copilot panel in its `builder` profile is the inspector.
- **"Ask the builder to fix" sends counts and codes only.** The findings' messages, suggestions and files are the draft's text (3.7); the agent reads them from the check report, a tainted read.
- **The profile and its preamble are lazy chunks** (`copilot-builder`), so `late-copilot` keeps only the hooks. Even so `late-copilot` and the chrome's `builder` chunk went past the standing approval's 200 bytes; the coordinator approved both raises and the new row ([#4314](https://github.com/lushly-dev/afd/issues/4314#issuecomment-7489743696), 14.9).
- **An ordinary session refuses a builder-only tool when called**, not only when listing, and a builder session ranks `BUILDER_TOOLS` first under the 128-tool cap, which had cut them off in a shell with many commands.

Not done, filed as follow-ups in the specification: the preview's commands in the session's tools, P7-A6's steering-by-names case (needs a real model) and its taint of records an artifact wrote, a builder sign on the copilot panel, the 128-tool cap for the profile, the preamble's cost per turn, the Loam gate not watching the skills, and 3.7's exemption on the hosted lane. The review's fixes: a builder panel that moves to another artifact stops its last session's running turn and drops a start still pending; "Ask the builder to fix" goes to no session once the stage shows another artifact; a draft with no manifest keeps the loop asking; a builder session stored with no artifact reaches no bound command; Mail's list of Loam's codes takes `APP_NOT_BOUND`. The re-check's fixes: a message waiting across a second rebinding or a change of person is dropped, a rebinding waits for the last send's answer to stop its turn, an `app-check` the exemption allowed refuses a draft that moved on, a builder session's `app-*` call by name is checked against the uncapped list, and a deleted artifact's instance keeps its taint while the shell runs. 5.3's per-file limit now says D215's 224 KiB.
