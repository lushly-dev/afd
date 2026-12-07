# umbel-embed's onnx provider in umbel.yml

- Date: 2026-12-07
- Area: every other area
- Pull request: [#4630](https://github.com/lushly-dev/afd/pull/4630), on `lush/umbel-embed-onnx-ci-4097`

No job built `umbel-embed` with its `onnx` feature, so `OnnxEmbedder` and its refusal of an x86-64 CPU
without AVX2 ([#4045](https://github.com/lushly-dev/afd/issues/4045),
[#4086](https://github.com/lushly-dev/afd/issues/4086)) ran only by hand. `umbel.yml` now has an
`embed-onnx` job, closing [#4097](https://github.com/lushly-dev/afd/issues/4097): it fails on a runner
whose CPU has no AVX2, then lints `umbel-embed` with `onnx`, lints the host library with `embed-onnx` and
no default features (the code in `src/meaning.rs`), and tests `umbel-embed` with `onnx`. Its own gate,
`embedonnx` in the `Affected units` job, opens it for `embed/`, `store/` (the one workspace crate
`umbel-embed` uses), `src/meaning.rs`, `src/workspace/records.rs` (the `Pooling` that the onnx-only code
matches on), the workspace's manifest, lockfile, toolchain and `clippy.toml`, `.cargo/config.toml` and the
workflow, not for every Umbel change; the daily run runs it whatever changed. `pnpm verify` plans
the same three cargo steps (`scripts/sync-ci.mjs`, regenerated with `pnpm ci:sync`).

**Cost.** `ort-sys`'s build script downloads ONNX Runtime 1.31.0 from cdn.pyke.io (10.7 MB, 107 MB
unpacked) on every run, and the job keeps no cargo cache: the repository's Actions caches were already
at 10.86 GB of their 10 GB on 2026-12-07, so a new entry would evict one of `main`'s. Cold at `-j4` on
the development machine (Intel i9-7900X, 2026-12-07) the steps took 23 s (clippy), 62 s (host clippy) and
20 s (test). A cache would have been safe: `ort-sys` links ONNX Runtime statically, so the library is
bundled into its rlib, and a test built against a restored target linked with the download cache deleted.

**Verified, 2026-12-07.** All three steps pass locally. Planted and seen to fail, then restored: the
`check_onnx_cpu` call in `from_bytes_on_cpu` replaced by an unused binding (the onnx clippy names the unused variable and the dead
function, while the default-features clippy passes; the onnx test fails with ONNX Runtime's own
"protobuf parsing failed", which also shows the runtime starts); a `/proc/cpuinfo` without `avx2` (the
AVX2 step prints its error and exits 1); and `src/meaning.rs` dropped from the gate (the new test in
`scripts/affected.test.mjs` names it). A second test there runs the job's AVX2 step against CPU fixtures
with and without the flag; it failed with the step's `exit 1` removed, and `node scripts/sync-ci.mjs
--check` failed with the whole refusal removed.

**Left.** The `static` and `http` providers are still in no job (a follow-up row under every other area).
A change elsewhere in the host that breaks only the `embed-onnx` build is found by the daily run, not the
pull request.
