---
"lushly-botcore": patch
---

### Changed

- **Botcore's provenance keeps each recorded file's row in its own file** (#4787). The rows that were in `provenance/adaptations.json` are now `provenance/adaptations/<path>.json`, one file for each recorded path. `record_provenance.py --refresh` writes only the rows of the files it is given. The build assembles `adaptations.json` from the rows, sorted by path, and stamps its digest into the packaged `provenance.json` as before. The packaged copy under `src/botcore/provenance/` is no longer committed: the build writes all four records there. The wheel and sdist carry the same four records, byte for byte. Two pull requests that record different files no longer conflict in GitHub's merge queue. `scripts/provenance-merge.mjs` (run by `pnpm base:sync` and the factory lane) merges a row that two branches both recorded. When a branch from before this change merges `main`, it moves that branch's rows into their own files. Such a branch needs `pnpm base:sync` run twice. The first run uses the branch's own older resolver, which refuses; the second uses `main`'s resolver.
