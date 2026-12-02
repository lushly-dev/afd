---
"@lushly-dev/violet-cli": minor
---

`violet cicd setup --templates sync` now writes a `tokens-sync.yml` that also runs daily at 04:41 UTC on the node given to setup, so a consumer repository stays current without an external dispatch, and `--json` names the schedule in its next steps. A run that finds the same tokens already on its branch does not push that branch again, so a pending pull request is not force-pushed every day, and it still opens a pull request when none is open. The install hints in the generated workflows (the snapshot runner's included) and in the next steps now say `@lushly-dev/violet-cli@preview` instead of saying the CLI is not on npm: the CLI publishes under the `preview` tag and `latest` is a placeholder without it. The internal `CLI_NOT_PUBLISHED_NOTE` constant is replaced by `CLI_PREVIEW_NOTE` and `CLI_INSTALL_SPEC` (#3717).
