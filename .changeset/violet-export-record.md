---
"@lushly-dev/violet-afd": minor
"@lushly-dev/violet-cli": minor
---

`export.record` records a node tree as one JSON file per node: the node's settings, every operation it stores in order with its author and time, its constraints and the values it resolves to. Unlike `export.tree` it refuses no tree, so subtracts, resets and copies are recorded, and an unchanged tree gives the same bytes. It needs `export:read`, and a key bound to a node records only its branch, withholding a cross-branch copy's source. `import.tree` does not read a record. `violet cicd setup --templates record` writes `tokens-record.yml`, which posts `export.record` to a hosted Violet service daily and commits the files to a `violet-record` branch, so each day's changes to a hosted tree land as a commit; changes between two runs share one, and the operations are those the tree still stores, so removals and earlier settings stay in the audit log (#3633).
