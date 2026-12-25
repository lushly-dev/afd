---
"lushly-botcore": patch
---

### Fixed

- **`changeset_consume` keeps the entries already under `[Unreleased]`** (lushly-dev/afd#5699). A second run used to delete them and report success. Without a version, new entries now join the existing ones under their category headings; with one, all of them move into the release section. Text written by hand in the section is kept too, as are releases below it whose headings have no brackets (`## 0.1.0`), which used to be deleted with it.
