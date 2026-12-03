---
"lushly-botcore": patch
---

### Fixed

- **A lane validation in a Loam OS machine reports suites that passed only on their retry** (#2925): with `validate_in = "machine"`, the lane reads the passed run's whole `validate` step through `run-log`, page by page, and records `flaky` on the `validated` record, opens the `flaky` event for the foreman and names the suites on the pull request, as a slot validation does (#2997, #3313); a failed run's flaky suites go on its record and event too. While the host refuses the log in a way it calls retryable, the result waits rather than land unread, and a log the host's retention removed (`LOG_EXPIRED`) validates the branch again. `HostCallResult` gains `warnings`, the codes of a success's warnings.
