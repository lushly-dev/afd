# Health dashboard clears stale errors, removed reports, and locks actions while reading files

- Date: 2027-01-02
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6760`, for [#6760](https://github.com/lushly-dev/afd/issues/6760)

Fixed stale banner and selection state in `health-dashboard-main` and disabled action buttons during file reads:

- **Refresh clears earlier errors** while keeping errors produced by the refresh itself, and every error path clears any older success banner.
- **Removing or inspecting a missing report (`HEALTH_REPORT_NOT_FOUND`) prunes it from the list and detail view**, and post-remove list failures never leave a removed report open.
- **Refreshing when the open report is no longer listed clears the selection** before reading the next report, so a failed detail read never leaves a gone report open.
- **Choosing a file enters the busy state before `file.text()`**, disabling every button (including Clear filters) and guarding public actions synchronously until the import finishes.

Verified on 2027-01-02 on Linux by `@lushly-dev/loam-app-health` build, typecheck, `lint:tokens`, unit tests, browser tests (`test/browser/accessibility.test.ts`), and `pack`.
