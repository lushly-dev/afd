# An undone Health removal keeps the report's import time

- Date: 2026-12-25
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-5764`, for [#5764](https://github.com/lushly-dev/afd/issues/5764)

Undoing `health-report-remove` stamped the restored report with a new import time, so an old report became the latest:
it moved to the top of `health-report-list`, and `health-verdict-get` without an `id` answered for it.

- **The undo carries `importedAt`**, and `health-report-import` keeps it when it restores a report by `id`.
- **An import time without an `id` is refused** with `VALIDATION_ERROR`, so an ordinary import cannot choose its own.
- **An undo recorded before this change** has no time in it and still restores the report with the clock's.

Verified on 2026-12-25 on Linux by `plugins/health/test/undo-order.test.ts` and the rest of the app's unit suite.
