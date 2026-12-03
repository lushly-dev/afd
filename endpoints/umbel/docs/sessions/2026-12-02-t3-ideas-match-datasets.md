# The retrieval benchmark, slice 3: `ideas-match` by words on PAWS-Wiki and TaPaCo

- Date: 2026-12-02
- Area: every other area
- Pull request: [#3912](https://github.com/lushly-dev/afd/pull/3912) (part of [#3697](https://github.com/lushly-dev/afd/issues/3697))

Slice 3 of the [approach](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7330148552),
with the owner's [decision 6](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7339054384)
(PAWS-Wiki for false nearness, TaPaCo English for natural rewording; no QQP, no MRPC).

- **Pins.** `datasets.toml` pins PAWS-Wiki's `dev.tsv` and `test.tsv` and TaPaCo's `en.txt`, each
  by size and SHA-256, with the licence the authors give. PAWS-Wiki's own download
  (`storage.googleapis.com/paws`) answered 403 to anonymous readers on 2026-12-02, so its files
  are made from Hugging Face's Parquet conversion of the authors' files (in the
  `google-research-datasets` organisation, revision `161ece95`) with pyarrow 18.1.0 on Python 3.12,
  in the authors' TSV layout; TaPaCo's is extracted unchanged from the Zenodo record's archive.
  A file made this way pins its published source as `from` (name, size, SHA-256, how), and the
  README gives the download and the make line. A dataset of several files is named by the
  SHA-256 of its `sha256sum` lines. `--data` is given once per pinned file.
- **Splits.** `paws-wiki.v1.json` is the authors' files: 8,000 dev pairs and 8,000 test pairs
  held out (ids `dev-<id>`, `test-<id>`). `tapaco-en.v1.json` cuts the 62,045 sets in halves,
  31,022 dev and 31,023 held out, by `sha256("umbel-bench:tapaco-en:v1:" + group)`, where sets that
  share a sentence (by letters and digits, lowercased: 27 sentences, 52 sets) form one group.
  `split-cut`, `split-check` and `run` refuse a split where a sentence lies on both sides
  (`SPLIT_LEAK`); both new splits have none, and the LongMemEval split still reproduces byte for
  byte.
- **The run.** One fresh workspace per side with `ideas` enabled (`records_write` allowed on
  `main`), checked empty by `ideas-find`'s live and declined totals. Side A is captured with
  `ideas-capture`, 64 a call, `said` = `unknown`, `type` = `position`; side B is matched with
  `ideas-match` at k = 10, 16 statements a call at the 128,000-byte budget, a call that would not
  fit sent again in halves. Not scored, and counted: a side over 600 characters, a side A already
  held (a sighting), and a side B identical to its partner. The partner's rank counts the
  `nearest` candidates; an `identical` candidate that is not the partner is side B's own text held
  as another pair's side A and is set aside. A paraphrase pair scores recall at 1, 5 and 10; a
  distinct pair is counted where its partner appears and in which band. The report gives the
  haystack's size, the `bandsOn` and `meaning` every match answered with, and warnings by code.
- **What the data does to the run.** PAWS-Wiki reuses source sentences: in each file about 3,000
  of the 8,000 pairs repeat an earlier side A, so their capture is a sighting; about 5,300 have a
  side B that is another pair's side A; 8 dev and 14 test pairs are identical after the host's
  normalisation. No sentence is longer than 216 characters. TaPaCo's English sentences are at
  most 436.

Verified 2026-12-02: `cargo test --locked -p umbel-bench` (109 passed, 3 ignored) and `cargo
clippy --locked -p umbel-bench --all-targets -- -D warnings`; the three ignored end-to-end tests
pass against a release `umbel-first-party`, the new one with a sighting, an identical pair, an
over-limit side, a side B held as another idea, and a first match sent again in halves. The
README's make lines, run in a fresh cache from the downloaded Parquet and archive files, give the
pinned SHA-256s. `split-check` passes on all three datasets. Two by-hand dev runs, 200 PAWS pairs
and 300 TaPaCo pairs, ran to completion; no figure is recorded here, slice 4 records the first.
Not run: a full dev or held-out run, and `pnpm verify`'s PostgreSQL legs.
