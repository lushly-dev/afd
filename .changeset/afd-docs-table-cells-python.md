---
"afd-python": patch
---

### Fixed

- **`afd-docs` keeps each parameter in one row of its table** ([#5708](https://github.com/lushly-dev/afd/issues/5708)). A `|` in a name, type or description is escaped, with any backslashes just before it doubled, and a line break becomes a space. Before, a description such as `Sort order: asc | desc` was split across two cells.
