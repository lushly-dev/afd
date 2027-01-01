# Drop configuration test workspaces

- Date: 2027-01-01
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6594` ([#6594](https://github.com/lushly-dev/afd/issues/6594))

The v8 and v9 fixtures keep the temporary directory alive until the workspace closes.
On Windows, running each of the 22 tests separately from the same it binary left 34
directories on 478b297761. The v8 unknown-key, defaults, limit and old-version cases
left 2, 2, 12 and 15 respectively. The v9 doctor case left 3. Both helpers called
TempDir::keep. All 22 passed with zero leftovers after the fix. An intentional panic
with a workspace open also left zero. The temporary panic probe was removed.
