---
"lushly-botcore": patch
---

### Changed

- **`gate_outcome.checks.read_known` batches git reads and YAML parsing** ([#6002](https://github.com/lushly-dev/afd/issues/6002)). Resolves default refs with one `git cat-file --batch-check` call (falling back to per-ref `rev-parse` if the batch fails), reads workflows, `package.json`, Lefthook configs, and `suites.generated.mjs` with one `git cat-file --batch` call instead of one `git show` per file, parses each workflow once (reusing parsed reusable workflows across callers), and uses PyYAML's `CSafeLoader` when installed while catching `UnicodeError` alongside `YAMLError` so invalid UTF-8 blobs fail the same way under both loaders.
