# 2026-12-01 — Umbel components brief Step 5b break-even guard (#3711)

- **Branch:** `t3/umbel-brief-pattern-customize-3711`
- **Issue:** [#3711](https://github.com/lushly-dev/afd/issues/3711)
- **What changed:**
  - Gated Step 5b (`Step::PatternCustomize`) in `endpoints/umbel/plugins/components/src/brief.rs` / `brief_patterns.rs` / `render.rs` with `should_shed_pattern_customize` so each pattern's `customize` array is shed alone only when removing `,"customize":[...]` (or its rendered `> customize ...` lines in `render: "text"`) strictly outweighs adding its callable per-pattern `omitted` object (and text header in `render: "text"`).
  - Preserved Step 10b (`Step::PatternKeep`) reporting of `["patternCustomize", "patternKeep"]` and `open.sections: ["customize", "keep"]` whenever a pattern whose visible `customize` was kept inline at Step 5b is dropped whole at Step 10b.
  - Updated Amendment A31.5 in `endpoints/umbel/docs/plugins/components/spec.md` to document the Step 5b break-even rule and combined Step 10b recovery entry.
  - Added direct Step 5a vs Step 5b unit tests (`src/brief_tests.rs`) and integration regression tests (`tests/it/brief_patterns.rs`) covering short-customize, mixed long/short, `known`-shrunk (`includeProposed` false/true), `render: "text"`, and `@lushly-dev/violet-elements`.
- **Verification:** `cargo test --locked -p umbel-plugin-components`, native and `wasm32-wasip2` clippy (`-D warnings`), `cargo fmt --all --check`, `pnpm check`, and `scripts/check-doc-lines.mjs` / `scripts/check-file-size.mjs`.
