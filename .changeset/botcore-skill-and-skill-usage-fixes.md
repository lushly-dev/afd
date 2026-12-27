---
"lushly-botcore": patch
---

### Fixed

- **Skill and skill-usage commands handle continued text-only transcripts, window boundaries, relative repo paths, remote-only T3 stores, symlinked skill directories and odd frontmatter files** (lushly-dev/afd#6034):
  - `skill-usage-collect` (`claude_code.py`) no longer drops continued text-only Claude Code sessions or freezes `updated_at` at the first message, avoids inventing sessions from timestamp-only bookkeeping rows, and bumps the transcript stamp version so previously cached records re-read once and heal.
  - `skill-usage-report` (`report.py`) only suppresses a typed skill request when its following tool load is actually counted in the same report window (excluding out-of-window and audited tool loads), preventing zero-load rows.
  - `skill-usage-triggers` and `skill-usage-effect` (`triggers.py`) resolve relative `repo` paths such as `.` with `os.path.abspath` (preserving symlinked project roots) and return `NO_WORKSPACE` for invalid paths.
  - `skill-usage-collect` (`t3.py`) accepts T3 stores holding only remotely delegated tasks (`delegatedFrom`) without raising `SchemaChanged`, while still checking local child threads for `lineage.parentThreadId`.
  - `skill-seed` (`seed.py`) unlinks symlinked skill directories, broken symlinks and Windows directory junctions instead of calling `shutil.rmtree` (leaving link targets untouched), and skips `.agent/skills` mirroring when it resolves to the same directory as `source_dir`.
  - Skill frontmatter, lint and index commands (`frontmatter.py`, `lint.py`, `index.py`) catch invalid YAML dates (`ValueError`), accept leading UTF-8 BOMs consistently, honor `disable-model-invocation` when `---` has trailing spaces, collapse/escape multiline and pipe-containing descriptions in `_index.md`, and link lowercase `skill.md` files accurately.
