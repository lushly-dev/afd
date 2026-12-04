# umbel-bench

A retrieval benchmark for Umbel on public data ([#3697](https://github.com/lushly-dev/afd/issues/3697)). It writes a public dataset through Umbel's served commands, asks through them and reports retrieval recall at k: `memory-recall` on LongMemEval, and `ideas-match` on PAWS-Wiki and TaPaCo English.

## Jobs

- **Compare a ranking change with `main` on dev.** `umbel-bench run` against a binary built from the change and one built from `main`, and compare recall at 1, 5 and 10.
- **Record a held-out figure for a merged change.** `umbel-bench run --split held-out` once for the change, then record the counts in Umbel's [STATUS](../docs/STATUS.md) with the commit, the dataset's digest, the split version, the lanes served and the model id.
- **Check a downloaded dataset against its pin.** `umbel-bench dataset-verify`.
- **Reproduce a committed split.** `umbel-bench split-check` cuts the split again from the pinned file and compares it with the committed one.

`run` measures `memory-recall` on LongMemEval and `ideas-match`, by words, on PAWS-Wiki and TaPaCo; `fused` and `ideas-ask` come in later slices. The plan, its six slices and the owner's decisions are in the issue's [approach](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7330148552), [decisions](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7339054384), [the abstention-pair decision](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7356586666), [the decisions on slice 3's open rows](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7371835224) and [the decisions on slice 4's](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7393838656).

## Rules it holds

- **No dataset in the tree.** You download each file once, outside this checkout. `umbel-bench` downloads nothing, and no test, build script or workflow fetches a dataset; the tests use invented fixtures.
- **Pinned bytes.** [`datasets.toml`](datasets.toml) pins each file's URL, licence, size and SHA-256. The harness hashes the file it is given and refuses one whose digest differs from its pin (`DATASET_DIGEST_MISMATCH`), and refuses a path inside a git checkout, this one or any other (`DATASET_INSIDE_CHECKOUT`), so a dataset cannot be staged by accident. A file the authors publish in another form (an archive, or Parquet) is pinned twice: the published file as `from`, and the file made from it with the line below, which is the one the harness reads.
- **The split comes first.** Each split is cut once, before any tuning, and committed under [`splits/`](splits/). It holds unit ids (questions, pairs or paraphrase sets), the dataset's digest and the method, and none of the dataset's text. A test holds each split file's SHA-256, so a changed split is a new version, never an edit, and the earlier version stays committed for the record. A smaller version may be cut inside an earlier one: its dev units come only from the earlier dev side and its held-out units only from the earlier held-out side, so no unit changes sides between versions, and `split-check`, `run` and the tests refuse a file that breaks this (`SPLIT_NOT_WITHIN`). No sentence lies on both sides of a pair dataset's split (`SPLIT_LEAK` otherwise), compared by its letters and digits, lowercased: `split-cut`, `split-check` and `run` check it on the dataset, and the tests check the rule on invented files.
- **The served path only.** The benchmark is a client of a built `umbel-first-party`. It links no `umbel` crate: a test reads `cargo metadata` and fails if `umbel` or any `umbel-*` crate enters its dependency closure.
- **A throwaway instance, never yours.** `run` makes a fresh temporary directory (for each LongMemEval question, or once for a pair dataset's side), runs `umbel-first-party init` there, enables `memory` or `ideas`, and serves it over MCP stdio. Every child runs without `UMBEL_WORKSPACE` or any other inherited `UMBEL_*` variable, no flag of `umbel-bench` names a workspace, and before the first write `memory-status`, or `ideas-find`'s totals of live and declined ideas, must report an empty store (`STORE_NOT_EMPTY` otherwise).
- **Held-out is run once and recorded.** Dev is the default. `--split held-out` refuses a dirty tree (`TREE_DIRTY`), appends its stamp to [`held-out-runs.jsonl`](held-out-runs.jsonl) before it starts, and reports aggregate counts only. That file is committed and append-only: the next held-out run refuses the tree until the line is committed, and a test refuses a line whose SHA-256 is not in its list, so the digest goes in with it. Held-out is run from `main` after the change it measures has landed, and recorded in a pull request of its own ([#3697](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7393838656)); to run several from one `main` commit, set each line aside after its run so the next runs on `main`'s clean tree, then put them back in run order with their digests. Only a run without `--show-failures` may be set aside: the next run reads earlier failures from the file, so commit such a run's line before any other held-out run. The report's commit is the harness's checkout; the Umbel binary is named only by its SHA-256, so build it from the same commit. `--show-failures` adds each question's rank; that run, and every later held-out run on the same split version or on a version cut inside it, is stamped `afterFailuresRead`.

## Datasets

| Dataset | Source | Licence | File | Size | SHA-256 |
| --- | --- | --- | --- | --- | --- |
| `longmemeval-s` | LongMemEval's `longmemeval_s`, the authors' cleaned release ([Hugging Face](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned), [authors](https://github.com/xiaowu0162/LongMemEval)) | MIT (the dataset card) | `longmemeval_s_cleaned.json` | 277,383,467 bytes | `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442` |
| `paws-wiki` | PAWS-Wiki, labelled final: the authors' dev and test files ([authors](https://github.com/google-research-datasets/paws), [Hugging Face](https://huggingface.co/datasets/google-research-datasets/paws)) | Any purpose; acknowledgement of Google LLC as the data source appreciated (the dataset card and the authors' `LICENSE`). PAWS-QQP is not used: it needs QQP's own licence | `dev.tsv`, made from Hugging Face's Parquet conversion, `validation-00000-of-00001.parquet` (1,230,379 bytes, `7760d829453764ba342a6f562809a8ed21c2c3eec3fd9ffa544089f145d42f6d`) | 1,886,784 bytes | `069c5c604db421f5d3513e932e9b1025456f1ffa7321ddb8336189bbc627bd67` |
| | | | `test.tsv`, from `test-00000-of-00001.parquet` (1,235,128 bytes, `ae342ff12bb84b84b95f468abf5db6cb7c7bd578271299fe9c99be75b8132f4d`) | 1,898,716 bytes | `51fc5f45bf33e7991a0c09b38bb4ff1ee482afd170128ae5ae5d8c4ba1d250cf` |
| `tapaco-en` | TaPaCo 1.0, English ([Zenodo record 3707949](https://zenodo.org/records/3707949)) | CC BY 2.0 (the record; the sentences are Tatoeba's) | `en.txt`, from `tapaco_v1.0.zip` (32,213,126 bytes, `b8463e8087df02ad1a077a12b8316a29fb1e2f3a8dac328841044611e75c67ff`) | 9,779,029 bytes | `fa76f1059964d5ff9206fb7657656753214b8a2fda236bfe7c4efffd23ff7e9f` |

Download each file into `$XDG_CACHE_HOME/umbel-bench/<dataset>/` (or `~/.cache/umbel-bench/<dataset>/`), where the harness looks by default. One line per file:

```sh
curl -fL --create-dirs -o "${XDG_CACHE_HOME:-$HOME/.cache}/umbel-bench/longmemeval-s/longmemeval_s_cleaned.json" https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/98d7416c24c778c2fee6e6f3006e7a073259d48f/longmemeval_s_cleaned.json
```

PAWS-Wiki's own download (`storage.googleapis.com/paws`) now refuses anonymous readers, so its two files are made from Hugging Face's Parquet conversion of the authors' files, in the `google-research-datasets` organisation, at a fixed revision. It is not byte for byte the authors' TSV, which is why the made file is pinned too. Download each Parquet file, then write it in the authors' TSV layout with pyarrow 18.1.0 on Python 3.12 (pyarrow 18.1.0 has wheels up to Python 3.13 only) through [uv](https://docs.astral.sh/uv/):

```sh
curl -fL --create-dirs -o "${XDG_CACHE_HOME:-$HOME/.cache}/umbel-bench/paws-wiki/source/validation-00000-of-00001.parquet" https://huggingface.co/datasets/google-research-datasets/paws/resolve/161ece9501cf0a11f3e48bd356eaa82de46d6a09/labeled_final/validation-00000-of-00001.parquet
curl -fL --create-dirs -o "${XDG_CACHE_HOME:-$HOME/.cache}/umbel-bench/paws-wiki/source/test-00000-of-00001.parquet" https://huggingface.co/datasets/google-research-datasets/paws/resolve/161ece9501cf0a11f3e48bd356eaa82de46d6a09/labeled_final/test-00000-of-00001.parquet
PAWS_TSV='import sys, pyarrow.parquet as pq; cols = ("id", "sentence1", "sentence2", "label"); rows = pq.read_table(sys.argv[1]).to_pylist(); open(sys.argv[2], "w", encoding="utf-8", newline="\n").write("\t".join(cols) + "\n" + "".join("\t".join(str(row[c]) for c in cols) + "\n" for row in rows))'
uv run --no-project --python 3.12 --with pyarrow==18.1.0 python -I -c "$PAWS_TSV" "${XDG_CACHE_HOME:-$HOME/.cache}/umbel-bench/paws-wiki/source/validation-00000-of-00001.parquet" "${XDG_CACHE_HOME:-$HOME/.cache}/umbel-bench/paws-wiki/dev.tsv"
uv run --no-project --python 3.12 --with pyarrow==18.1.0 python -I -c "$PAWS_TSV" "${XDG_CACHE_HOME:-$HOME/.cache}/umbel-bench/paws-wiki/source/test-00000-of-00001.parquet" "${XDG_CACHE_HOME:-$HOME/.cache}/umbel-bench/paws-wiki/test.tsv"
```

TaPaCo's English file is extracted, unchanged, from the record's archive (a Zenodo record's files never change):

```sh
curl -fL --create-dirs -o "${XDG_CACHE_HOME:-$HOME/.cache}/umbel-bench/tapaco-en/source/tapaco_v1.0.zip" https://zenodo.org/records/3707949/files/tapaco_v1.0.zip
unzip -p "${XDG_CACHE_HOME:-$HOME/.cache}/umbel-bench/tapaco-en/source/tapaco_v1.0.zip" tapaco_v1.0/en.txt > "${XDG_CACHE_HOME:-$HOME/.cache}/umbel-bench/tapaco-en/en.txt"
```

Each URL names a fixed revision or record, so it keeps serving the pinned bytes, and `sha256sum` on a downloaded file gives its `from` digest above. Pass `--data <file>` to read a file from somewhere else outside the checkout, once for each of the dataset's files in `dataset-list`'s order (`dev.tsv`, then `test.tsv`). Every directory above a file must lie outside a git checkout: if your home directory is one (dotfiles kept in git, say), set `XDG_CACHE_HOME` to a directory outside it, or pass `--data`. A dataset of several files is named in splits and reports by the SHA-256 of its `sha256sum` lines, in that order (`dataset-list` prints it as `digest`).

## Splits

| Split | Dev | Held-out | Assigned by | Stratified by |
| --- | --- | --- | --- | --- |
| [`longmemeval-s.v1.json`](splits/longmemeval-s.v1.json) | 100 | 400 | `sha256("umbel-bench:longmemeval-s:v1:" + group)`, the group being the question id without `_abs` | `question_type` |
| [`paws-wiki.v1.json`](splits/paws-wiki.v1.json) | 8,000 pairs | 8,000 pairs | The authors' files: `dev.tsv` is dev and `test.tsv` is held out; ids are `dev-<id>` and `test-<id>` | none |
| [`tapaco-en.v1.json`](splits/tapaco-en.v1.json), superseded by v2 | 31,022 sets | 31,023 sets | `sha256("umbel-bench:tapaco-en:v1:" + group)`, the group being the smallest set id among the sets that share a sentence with it, directly or through others | none |
| [`tapaco-en.v2.json`](splits/tapaco-en.v2.json) | 8,000 sets, from v1's dev side | 8,000 sets, from v1's held-out side | `sha256("umbel-bench:tapaco-en:v2:" + group)`, the same groups; the other 46,045 sets are left out | none |

An abstention question (`<id>_abs`) is its base question reworded so the haystack no longer answers it, so it is assigned by its base question's id (its group) and the two always share a side. Dev's total is shared among the question types in proportion to their sizes, by the largest-remainder method, and each type gives dev its groups with the smallest keys while they fit its share. The split file states the method in full. TaPaCo's v1 is cut in halves so that the two sides' haystacks are about the same size, as PAWS-Wiki's are; 27 sentences appear in two sets each (comparing letters and digits, lowercased), and those 52 sets form groups that stay on one side. PAWS-Wiki reuses each source sentence in several pairs, but no sentence of the authors' dev file is in their test file. Dev is where changes are developed; held-out is run once for a change and recorded.

`run` uses each dataset's current split, its highest version. TaPaCo's v1 halves do not run as mapped: on v1's dev side, after 23,680 side A statements were captured, an `ideas-capture` of 64 passed the host's 25-second compiled-call deadline, since a capture's candidate search grows with the store ([#4022](https://github.com/lushly-dev/afd/issues/4022)). The owner chose a smaller split over changing the capture mapping ([decision](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7393838656)), so v2 takes 8,000 sets a side, and a side's haystack is at most 8,000 ideas:

- **The margin.** 8,000 is about a third of the 23,680 ideas at which capture stopped finishing within the deadline. If a call's time grows in proportion to the store, as the candidate search suggests ([#4022](https://github.com/lushly-dev/afd/issues/4022) is to measure it), the last call into a haystack of 8,000 takes about a third of the deadline. A run of v1's first 8,000 dev pairs, a haystack of 8,000, finished, capture and match, in 11 minutes. A larger split would buy little: a recall near 0.86 over 8,000 pairs has a 95% interval of about 0.8 percentage points either way.
- **Like PAWS-Wiki.** Each PAWS-Wiki side is 8,000 pairs too, so both `ideas-match` corpora run at the same scale.
- **Cut inside v1.** v2's dev sets are v1 dev sets and its held-out sets v1 held-out sets, each side's taken by the smallest v2 key, group by group. v1's dev side has been run and its per-pair ranks read; its held-out side has never been run, so v2's held-out side is as unseen as v1's was, and v1's rule that no sentence lies on both sides holds on v2.

## The `memory-recall` run

| Step | What the harness does |
| --- | --- |
| Instance | One fresh workspace per question, so the ranking statistics come from that question's haystack alone |
| Capture | Each haystack session is one `memory-capture` window, its subject the constant `Haystack session` (every evidence session id starts with `answer_`, so a subject naming the session would put the label in ranked text) (contract version 1, harness `umbel-bench`, event `manual`): its user and assistant turns in order, `<role>: <text>`, split into parts at turn boundaries under 60 KiB (inside the 64 KiB entry cap), with `startedAt` from `haystack_dates` read as UTC. A turn longer than a part is cut and counted (`turnsCut`). The key is `bench:<question>:<position>:<session>:c<call>`, since 13 haystacks repeat a session id |
| Mapping | The record ids in each capture receipt map to their session on the client side |
| Query | The question's distinct words, in order, at most 32 and 1,024 characters, as plain terms, so no character is read as query syntax; a question with more is counted (`queriesTruncated`) |
| Recall | `memory-recall` with `limit` 20, concise, asking for its maximum output budget (64,000 bytes) |
| Score | Hits collapsed to sessions in rank order; a hit at k is any evidence session among the first k sessions. Recall at 1, 5 and 10 is reported as counts over n, with rates, overall and by question type |
| Abstention | The 30 `_abs` questions are counted and neither run nor scored. Each refers to an event the haystack does not hold, so it has no answer location, and LongMemEval's authors skip all 30 in their own retrieval evaluation for that reason ([README](https://github.com/xiaowu0162/LongMemEval#memory-retrieval)). These figures are still not the authors': their averages also leave out every question with no user turn marked as evidence, which this run scores |

The report also counts what the host did to the text: `flagged`, `redactions` by kind, `refused`, `RESULTS_LIMITED`, and `created`, `observed` and `replayed` entries. It is written to `<cache>/umbel-bench/<dataset>/reports/<split>-<time>.json`, holds counts, rates, question ids and ranks, and none of the dataset's text, and is stamped with the commit, the binary's SHA-256, the dataset's SHA-256 and the split version. Stdout carries the report without its per-question rows and its `mapping`, with the report's path as `report` and, on held-out, the appended line's SHA-256 as `heldOutRecord`.

## The `ideas-match` run

| Step | What the harness does |
| --- | --- |
| Pairs | PAWS-Wiki: each pair's `sentence1` is side A and `sentence2` side B; label 1 is a paraphrase and label 0 a distinct pair. TaPaCo: each set's sentence with the smallest sentence id is side A and the next is side B, a paraphrase |
| Instance | One fresh workspace for the side, so the haystack is every side A of the side's pairs; the report gives its size (`haystack.ideas`) |
| Capture | Side A with `ideas-capture`, 64 a call, `said` = `unknown`, the one `type` `position`, under one idempotency key a call |
| Sightings | A side A the store already held comes back as a sighting (PAWS-Wiki reuses source sentences, about 3,000 of each file's 8,000 pairs). Its pair is scored: side B is matched, and the partner is the idea captured at that sentence's first sighting ([the owner's decision](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7371835224)). The report counts them (`sightingsScored`) |
| Not scored | Counted instead: a pair with a side over the pack's 600 characters (or holding a control character), and a side B identical to its partner |
| Match | Side B with `ideas-match` at k = 10, 16 statements a call, asking for the command's maximum output budget (128,000 bytes); a call whose answer would not fit is sent again in halves, so no candidate is cut |
| Rank | The partner's rank among the `nearest` candidates. An `identical` candidate that is not the partner is set aside: it is side B's own text held as another pair's side A, which PAWS-Wiki does in about two thirds of its pairs |
| Score | A paraphrase pair is a hit at k when its partner is among the first k: recall at 1, 5 and 10, as counts over n with rates. A distinct pair is counted where its partner appears, at 1, 5 and 10, and in which band (`likely-same`, `related`, `distant`), so false nearness is read on the bands served. Each kind reports its partners' bands and how many were not found |

The lane is words alone: `umbel-first-party` serves no meaning lane, and the report counts the `bandsOn` and `meaning` every match answered with. Its `host` block counts the calls, the matches sent again in halves, and every warning by code. It is written beside the LongMemEval reports, holds counts, rates, pair ids, ranks and bands, and none of the dataset's text, and carries the same stamp; per-pair rows follow the same rule as per-question rows.

## Commands

From `endpoints/umbel/`:

```sh
cargo run --release -p umbel-bench -- dataset-list
cargo run --release -p umbel-bench -- dataset-verify --dataset longmemeval-s
cargo run --release -p umbel-bench -- split-check --dataset longmemeval-s
cargo run --release -p umbel-bench -- split-cut --dataset longmemeval-s --out <file>
cargo build --release --locked -p umbel-first-party
cargo run --release -p umbel-bench -- run --dataset longmemeval-s --umbel target/release/umbel-first-party
cargo run --release -p umbel-bench -- run --dataset longmemeval-s --umbel target/release/umbel-first-party --max-questions 5
cargo run --release -p umbel-bench -- run --dataset longmemeval-s --umbel target/release/umbel-first-party --split held-out
cargo run --release -p umbel-bench -- run --dataset paws-wiki --umbel target/release/umbel-first-party
cargo run --release -p umbel-bench -- run --dataset tapaco-en --umbel target/release/umbel-first-party
```

`--max-questions` (dev only; `--max-pairs` is the same flag) runs the first few dev questions, or pairs, for a quick look; with pairs the haystack shrinks too. On one machine, LongMemEval's dev side took about seven minutes and its held-out side 25, each PAWS-Wiki side about 35, and TaPaCo's v2 dev side about 12 (Umbel's [STATUS](../docs/STATUS.md#retrieval-benchmark)).

Each prints one JSON object, `{"success": true, "data": ...}` or `{"success": false, "error": {"code", "message", "suggestion"}}`. It exits 1 on a refusal and 2 on a usage error (`USAGE_INVALID`); `--help` and `--version` print text.

`split-cut` cuts the dataset's current split, the highest version in `SPLITS` (`src/split.rs`). To cut a new version, add its `SplitSpec` to `SPLITS` with an empty file at its path, run `split-cut --out <that path>`, and record the new file's SHA-256 in the split tests. The committed split is never recut in place.

## Probes for `store-records-eval`

`probes-write` turns labelled pairs into a probes file for the host's `store-records-eval` (`schemas/record-probes.v1.json`, the [records host specification](../docs/plugins/ideas/host-records.spec.md#10-the-gate-for-a-meaning-lane-d167), section 10). It is shared by a deployer's run over their own labelled pairs ([#3698](https://github.com/lushly-dev/afd/issues/3698)) and the `fused` slice of this benchmark ([#4038](https://github.com/lushly-dev/afd/issues/4038)), which can call `umbel_bench::probes::probes_file` in process.

```sh
cargo run --release -p umbel-bench -- probes-write --pairs <pairs.jsonl> --records <records.json> --space main --stratum cross-source --out <probes.json>
```

| Input | What it holds |
| --- | --- |
| `--pairs` | Labelled pairs in the format of phase 0 of the Ideas plan ([`match.py`](../../../docs/features/complete/ideas/prototype/match.py)): one JSON object a line, `pair` as `<probe id>:<candidate id>`, `a` the probe's statement, `label` `same`, `related`, `distinct` or `null` (skipped), and `stratum` |
| `--records` | One JSON object from each statement's own id to the record the store holds for it: for Ideas, the idea's first wording, `<idea id>.1` |
| `--plugin`, `--kind` | Default `ideas` and `wording` |

A probe is one probe statement. Its `duplicates` are the records of its candidates labelled `same`, and `self` is its own record when the store holds one, which the eval excludes. A `same` candidate the map does not name, or that maps to the probe's own record, could never be found, so it is dropped and counted. Every path must lie outside a git checkout (`PRIVATE_INSIDE_CHECKOUT`), the file is written readable by its owner only, and the command prints counts only: pairs, probes, probes with a duplicate, probes with `self`, and what was dropped.

## Tests

```sh
cargo test --locked -p umbel-bench
```

They run in Umbel's workspace suite and need no dataset: the loaders, the cutter, the leak check, the mapping, the scoring and the refusals run on invented questions and pairs, and the split tests read only the committed splits and the pins. Three tests run invented questions and pairs through a real binary and are ignored by default; build the binary first:

```sh
cargo build --release --locked -p umbel-first-party
cargo test --locked -p umbel-bench --test it end_to_end -- --ignored
```
