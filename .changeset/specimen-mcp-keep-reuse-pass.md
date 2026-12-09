---
"@lushly-dev/specimen": minor
"@lushly-dev/specimen-afd": minor
---

Accept `keepPackPass` on `specimen-contract` (returning `packPass`) and `reusePass` on `specimen-pack` and `specimen-pack-check` (returning `firstPass`), documenting that a kept pass lives in one bench (an MCP session or the library, never across separate CLI calls) (#4645).
