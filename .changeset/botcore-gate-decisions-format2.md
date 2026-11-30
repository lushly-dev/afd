---
"lushly-botcore": minor
---

### Added

- Support format 2 gate decision files (`trigger-narrowed`, `moved-to-daily`, `kept`, `restored`, and `retired`, with approval metadata, workflow schedules, replay evidence, and cross-kind `replaces` superseding) in `botcore.commands.gate_outcome.decisions` while keeping format 1 readable, and widen `botcore-factory`'s `gate-change` owner hold to any branch adding a narrowing gate decision entry.
