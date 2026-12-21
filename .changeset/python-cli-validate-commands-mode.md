---
"afd-python": minor
---

### Added

- **`afd validate` per-command options**: added `--category` / `-c` (filters by `_meta.category` or `<name>-` prefix) and `--execute` (calls only tools positively marked read-only via `annotations.readOnlyHint: true` or `_meta.mutation: false` using `_meta.examples[0].input` or `{}` and validates their `CommandResult`) (#5274).

### Changed

- **`afd validate` per-command validation (`mode: "commands"`)**: without `--surface`, `afd validate` now checks each listed tool's name, description, `inputSchema`, `_meta.examples` and approval policies, exits 1 when a tool has listing errors, and reports TypeScript's `mode: "commands"` JSON shape (`{mode, valid, executed, strict, category?, summary, results}`) while keeping `--surface` unchanged (#5274).
