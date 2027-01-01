# Settings keeps the stored key’s check result

- Date: 2027-01-01
- Area: phase 4, settings, experiments, notifications, overlays
- Branch: `t3/ready-lushly-dev-afd-6647` for [#6647](https://github.com/lushly-dev/afd/issues/6647)

A save records its date and check result only if the store still contains its key and no
later save of the same key has succeeded in the store. On January 1 the focused Vitest suite
passed all 40 cases. They cover both replacement directions, a delayed write acknowledgment
and saving the same value again. Removal already kept the record absent on main.
