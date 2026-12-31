# Undo layered shadows in Violet

- Date: 2026-12-31
- Area: phase 5, bus, copilot and mounted servers
- Issue: [#6536](https://github.com/lushly-dev/afd/issues/6536) on `t3/ready-lushly-dev-afd-6536`

The Loam and Violet schemas accept arrays of strings, numbers and objects. On December 31,
the port test reproduced the undo validation error on main at `f129e382b`. All 25 port tests
then passed, including resets, batch undo and tree reimport. CSS and SCSS export support
remains with [#6535](https://github.com/lushly-dev/afd/issues/6535).
