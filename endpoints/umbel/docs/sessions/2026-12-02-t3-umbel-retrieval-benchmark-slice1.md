# The retrieval benchmark, slice 1: crate, pins and split

- Date: 2026-12-02
- Area: every other area
- Pull request: [#3788](https://github.com/lushly-dev/afd/pull/3788), on `t3/umbel-retrieval-benchmark-slice1` (part of [#3697](https://github.com/lushly-dev/afd/issues/3697))

Slice 1 of the [approach](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7330148552)
as the [owner decided it](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7339054384).
A new workspace member, `bench/` (`umbel-bench`, `publish = false`, bin `umbel-bench`), with no
server driver yet: `datasets.toml` pins LongMemEval's cleaned `longmemeval_s` (Hugging Face
revision `98d7416c`, MIT, 277,383,467 bytes, SHA-256 `d6f21ea9…c3a442`); the LongMemEval loader;
the split cutter; and `splits/longmemeval-s.v1.json`, 100 dev and 400 held-out question ids,
assigned by `sha256("umbel-bench:longmemeval-s:v1:" + id)` and stratified by `question_type` with
the largest-remainder method (dev: 27 multi-session, 27 temporal-reasoning, 15 knowledge-update,
14 single-session-user, 11 single-session-assistant, 6 single-session-preference). The file holds
ids, the dataset digest and the method only. `architecture.json` gains the unit and a `client`
sublayer of the `umbel` family that may depend on no Umbel crate, so `pnpm check:boundaries`
refuses one too.

Verified 2026-12-02: the dataset was downloaded once, into a cache outside the checkout, to compute
the pin (it equals the Hugging Face LFS object id) and cut the split; a separate Python cut of the
same file gave the same dev and held-out lists, and `umbel-bench split-check` reproduces the
committed file byte for byte. `cargo test --locked -p umbel-bench` passes 38 tests on invented
fixtures, and `cargo clippy -p umbel-bench --all-targets -D warnings` and `cargo fmt --all --check`
are clean. Each new gate was seen red first: an id copied from held-out into dev failed the split's
SHA-256 and disjointness tests; the digest comparison and the checkout refusal, each disabled,
failed their refusal tests; a changed README URL failed the README test; and `umbel-scan` added as a
dependency failed the no-store test ("links {"umbel-scan"}") and `pnpm check:boundaries`.

Left for slice 2, recorded as a follow-up row: 13 haystacks repeat a session id, and every
abstention question names one evidence session.

Review (Claude Opus 5.5 and Gemini 4 Neon, both high) found unused imports on non-Unix targets
that would have failed the daily Windows clippy leg, and five improvements, all fixed: the size is
checked before a file is read (`DATASET_SIZE_MISMATCH`), a link inside a checkout is refused as
well as one into it, the checkout refusal names the checkout and `--data`, a usage error is one
JSON object (`USAGE_INVALID`, exit 2), and `split-cut`'s workflow for a new version is described as
it works. Declined: keeping each `_abs` question on its base's side. The owner's method assigns by
id, and on the pinned file none of the 12 pairs that the split parts shares an evidence session.
The focused pass on those fixes found that the new link check walked a `..` as a folder, refusing
`--data ../cache/<file>` given from inside a checkout, and that a bare `umbel-bench` printed text;
both fixed, with tests that fail on the tree it read. Its check of that fix found the folder was
now resolved whole, following a folder link inside a checkout; the walk now resolves only `..`, as
the system does, and keeps every other link as named.
