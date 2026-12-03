# Desktop store: fall back to IndexedDB only when store_open is missing (#3551)

- Date: 2026-12-02
- Area: phase 6, hosts and distribution
- Pull request: [#3824](https://github.com/lushly-dev/afd/pull/3824), on `lush/loam-3551-store-open-fallback`

Fixed [#3551](https://github.com/lushly-dev/afd/issues/3551), under epic
[#1545](https://github.com/lushly-dev/afd/issues/1545). `openDesktopStore` booted on IndexedDB
for any `store_open` refusal without a store code, so a capability or ACL refusal on a host whose
file is `ready` would have written where the next start does not read. It now falls back only on
Tauri 2.12.7's `Command store_open not found`, as the string Tauri rejects with. Every other
refusal without a store code, and an answer unlike the store's, shows a new notice in place of the
kernel. The 11d deviation (15) in the phase 6 specification is amended, and the guide gains the
notice's row.

Tauri's wordings were read from its source and pinned by a new Rust test,
`src-tauri/tests/store_open_refusals.rs`. It sends each refusal through Tauri's IPC on the mock
runtime, using the app's own context, and checks the release wording in Tauri's source. P6-D8's
refusal case in `test:store` reads the same fixture, `store-open-refusals.json`. One finding: every
Loam app has had an app manifest since step 11, so an app older than 11d answers with an ACL
refusal, which now shows the notice. The old `cli`-mode fallback no longer applies to any Loam
build.

Verified on Windows on 2026-12-02: `cargo test --test store_open_refusals`, `cargo clippy --tests`
and `pnpm test:store` (69 passed). The new case failed against `main`'s `desktop-store.ts`. The
`desktop-store` chunk measured 11,489 of its 11,500 ceiling (11,413 on `main`), with no raise.

Re-verified on Windows on 2026-12-02 after merging `main` at `e8b7a508e`, which brought the phase 6
exit and #3895's fix of the same `findings-cpp.test.mjs` Windows failure this branch had fixed (the
merge took `main`'s copy): the Rust test and clippy, `test:store` (71 passed), `host-setup.test.ts`
(7 passed), and the chunk at 11,494.
