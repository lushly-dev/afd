# umbel-bench

A retrieval benchmark for Umbel on public data ([#3697](https://github.com/lushly-dev/afd/issues/3697)). It writes a public dataset through Umbel's served commands, asks through them and reports retrieval recall at k: `memory-recall` on LongMemEval, `ideas-match` on PAWS-Wiki and TaPaCo English, and `ideas-ask` on Perspectrum.

## Jobs

- **Compare a ranking change with `main` on dev.** `umbel-bench run` against a binary built from the change and one built from `main`, and compare recall at 1, 5 and 10.
- **Record a held-out figure for a merged change.** `umbel-bench run --split held-out` once for the change, then record the counts in Umbel's [STATUS](../docs/STATUS.md) with the commit, the dataset's digest, the split version, the lanes served and the model id.
- **See what a meaning lane adds.** `umbel-bench run --model <id>` on a pair dataset, and compare it with the same run without `--model`.
- **Check a downloaded dataset against its pin.** `umbel-bench dataset-verify`.
- **Reproduce a committed split.** `umbel-bench split-check` cuts the split again from the pinned file and compares it with the committed one.

`run` measures `memory-recall` on LongMemEval and `ideas-match`, by words or with `--model` by words and meaning (`fused`), on PAWS-Wiki and TaPaCo, and `ideas-ask` on Perspectrum ([the owner's decision](https://github.com/lushly-dev/afd/issues/4039)). The plan, its six slices and the owner's decisions are in the issue's [approach](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7330148552), [decisions](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7339054384), [the abstention-pair decision](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7356586666), [the decisions on slice 3's open rows](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7371835224) and [the decisions on slice 4's](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7393838656).

## Rules it holds

- **No dataset in the tree.** You download each file once, outside this checkout. `umbel-bench` downloads nothing, and no test, build script or workflow fetches a dataset; the tests use invented fixtures.
- **Pinned bytes.** [`datasets.toml`](datasets.toml) pins each file's URL, licence, size and SHA-256. The harness hashes the file it is given and refuses one whose digest differs from its pin (`DATASET_DIGEST_MISMATCH`), and refuses a path inside a git checkout, this one or any other (`DATASET_INSIDE_CHECKOUT`), so a dataset cannot be staged by accident. A file the authors publish in another form (an archive, or Parquet) is pinned twice: the published file as `from`, and the file made from it with the line below, which is the one the harness reads.
- **The split comes first.** Each split is cut once, before any tuning, and committed under [`splits/`](splits/). It holds unit ids (questions, pairs, paraphrase sets or claims), the dataset's digest and the method, and none of the dataset's text. A test holds each split file's SHA-256, so a changed split is a new version, never an edit, and the earlier version stays committed for the record. A smaller version may be cut inside an earlier one: its dev units come only from the earlier dev side and its held-out units only from the earlier held-out side, so no unit changes sides between versions, and `split-check`, `run` and the tests refuse a file that breaks this (`SPLIT_NOT_WITHIN`). No sentence lies on both sides of a pair dataset's split, nor a claim's or perspective's text on both sides of Perspectrum's (`SPLIT_LEAK` otherwise), compared by its letters and digits, lowercased: `split-cut`, `split-check` and `run` check it on the dataset, and the tests check the rule on invented files.
- **The served path only.** The benchmark is a client of a built `umbel-first-party`. It links no `umbel` crate: a test reads `cargo metadata` and fails if `umbel` or any `umbel-*` crate enters its dependency closure.
- **A throwaway instance, never yours.** `run` makes a fresh temporary directory (for each LongMemEval question, or once for a side of the other datasets), runs `umbel-first-party init` there, enables `memory` or `ideas`, and serves it over MCP stdio. Every child runs without `UMBEL_WORKSPACE` or any other inherited `UMBEL_*` variable, no flag of `umbel-bench` names a workspace, and before the first write `memory-status`, or `ideas-find`'s totals of live and declined ideas, must report an empty store (`STORE_NOT_EMPTY` otherwise).
- **Held-out is run once and recorded.** Dev is the default. `--split held-out` refuses a dirty tree (`TREE_DIRTY`), appends its stamp to [`held-out-runs.jsonl`](held-out-runs.jsonl) before it starts, and reports aggregate counts only. That file is committed and append-only: the next held-out run refuses the tree until the line is committed, and a test refuses a line whose SHA-256 is not in its list, so the digest goes in with it. Held-out is run from `main` after the change it measures has landed, and recorded in a pull request of its own ([#3697](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7393838656)); to run several from one `main` commit, set each line aside after its run so the next runs on `main`'s clean tree, then put them back in run order with their digests. Only a run without `--show-failures` may be set aside: the next run reads earlier failures from the file, so commit such a run's line before any other held-out run. The report's commit is the harness's checkout; the Umbel binary is named only by its SHA-256, so build it from the same commit. `--show-failures` adds each question's rank; that run, and every later held-out run on the same split version or on a version cut inside it, is stamped `afterFailuresRead`.

## Datasets

| Dataset | Source | Licence | File | Size | SHA-256 |
| --- | --- | --- | --- | --- | --- |
| `longmemeval-s` | LongMemEval's `longmemeval_s`, the authors' cleaned release ([Hugging Face](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned), [authors](https://github.com/xiaowu0162/LongMemEval)) | MIT (the dataset card) | `longmemeval_s_cleaned.json` | 277,383,467 bytes | `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442` |
| `paws-wiki` | PAWS-Wiki, labelled final: the authors' dev and test files ([authors](https://github.com/google-research-datasets/paws), [Hugging Face](https://huggingface.co/datasets/google-research-datasets/paws)) | Any purpose; acknowledgement of Google LLC as the data source appreciated (the dataset card and the authors' `LICENSE`). PAWS-QQP is not used: it needs QQP's own licence | `dev.tsv`, made from Hugging Face's Parquet conversion, `validation-00000-of-00001.parquet` (1,230,379 bytes, `7760d829453764ba342a6f562809a8ed21c2c3eec3fd9ffa544089f145d42f6d`) | 1,886,784 bytes | `069c5c604db421f5d3513e932e9b1025456f1ffa7321ddb8336189bbc627bd67` |
| | | | `test.tsv`, from `test-00000-of-00001.parquet` (1,235,128 bytes, `ae342ff12bb84b84b95f468abf5db6cb7c7bd578271299fe9c99be75b8132f4d`) | 1,898,716 bytes | `51fc5f45bf33e7991a0c09b38bb4ff1ee482afd170128ae5ae5d8c4ba1d250cf` |
| `tapaco-en` | TaPaCo 1.0, English ([Zenodo record 3707949](https://zenodo.org/records/3707949)) | CC BY 2.0 (the record; the sentences are Tatoeba's) | `en.txt`, from `tapaco_v1.0.zip` (32,213,126 bytes, `b8463e8087df02ad1a077a12b8316a29fb1e2f3a8dac328841044611e75c67ff`) | 9,779,029 bytes | `fa76f1059964d5ff9206fb7657656753214b8a2fda236bfe7c4efffd23ff7e9f` |
| `perspectrum` | Perspectrum 1.0: 907 debatable claims, and a pool of short perspectives each claim is labelled with, for and against ([authors](https://github.com/CogComp/perspectrum)) | CC BY-SA 4.0 ([the repository's `license.txt`](https://github.com/CogComp/perspectrum/blob/b42c27b85f20f2a35c0a0895698fa242ccf160ab/data/dataset/license.txt)) | `perspectrum_with_answers_v1.0.json` | 896,802 bytes | `39d0391d26ebe21efb1cc3162abcc3c4212d2eadfb07514129c3015d6f6ae1f1` |
| | | | `perspective_pool_v1.0.json` | 1,297,468 bytes | `d4d4e78c4777ea971d26546a8819aa9e02c5a68ffff45e10b40ca0cb91b43ae4` |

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

Perspectrum's two files are published as they are read:

```sh
curl -fL --create-dirs -o "${XDG_CACHE_HOME:-$HOME/.cache}/umbel-bench/perspectrum/perspectrum_with_answers_v1.0.json" https://raw.githubusercontent.com/CogComp/perspectrum/b42c27b85f20f2a35c0a0895698fa242ccf160ab/data/dataset/perspectrum_with_answers_v1.0.json
curl -fL --create-dirs -o "${XDG_CACHE_HOME:-$HOME/.cache}/umbel-bench/perspectrum/perspective_pool_v1.0.json" https://raw.githubusercontent.com/CogComp/perspectrum/b42c27b85f20f2a35c0a0895698fa242ccf160ab/data/dataset/perspective_pool_v1.0.json
```

Each URL names a fixed revision or record, so it keeps serving the pinned bytes, and `sha256sum` on a downloaded file gives its `from` digest above. Pass `--data <file>` to read a file from somewhere else outside the checkout, once for each of the dataset's files in `dataset-list`'s order (`dev.tsv`, then `test.tsv`). Every directory above a file must lie outside a git checkout: if your home directory is one (dotfiles kept in git, say), set `XDG_CACHE_HOME` to a directory outside it, or pass `--data`. A dataset of several files is named in splits and reports by the SHA-256 of its `sha256sum` lines, in that order (`dataset-list` prints it as `digest`).

## Models

`--model` takes one of the embedding models pinned in [`models.toml`](models.toml), under the datasets' rules: you download each file once, outside this checkout, and the harness refuses one whose digest differs from its pin (`MODEL_FILE_REFUSED`). Both are static models, so a run needs a binary built with `--features embed-static` and no inference runtime.

| Model | Source | Licence | File | Size | SHA-256 |
| --- | --- | --- | --- | --- | --- |
| `potion-base-8m` | [potion-base-8M, a static Model2Vec model](https://huggingface.co/minishlab/potion-base-8M) | MIT (the model card) | `model.safetensors` | 30,236,760 bytes | `f65d0f325faadc1e121c319e2faa41170d3fa07d8c89abd48ca5358d9a223de2` |
| `potion-base-8m` | [potion-base-8M, a static Model2Vec model](https://huggingface.co/minishlab/potion-base-8M) | MIT (the model card) | `tokenizer.json` | 683,666 bytes | `e67e803f624fb4d67dea1c730d06e1067e1b14d830e2c2202569e3ef0f70bb50` |
| `potion-base-8m` | [potion-base-8M, a static Model2Vec model](https://huggingface.co/minishlab/potion-base-8M) | MIT (the model card) | `config.json` | 202 bytes | `2a6ac0e9aaa356a68a5688070db78fc3a464fefe85d2f06a1905ce3718687553` |
| `potion-base-32m` | [potion-base-32M, a static Model2Vec model](https://huggingface.co/minishlab/potion-base-32M) | MIT (the model card) | `model.safetensors` | 129,210,456 bytes | `99f6c33204c9231a7391871b7a3c91409b532c8f587a9ea44fc282303d8dec28` |
| `potion-base-32m` | [potion-base-32M, a static Model2Vec model](https://huggingface.co/minishlab/potion-base-32M) | MIT (the model card) | `tokenizer.json` | 1,493,150 bytes | `7d75cbc54318138807c401b0f0c9721117c628b39de8e8e0edb6cb17e0ee7d18` |
| `potion-base-32m` | [potion-base-32M, a static Model2Vec model](https://huggingface.co/minishlab/potion-base-32M) | MIT (the model card) | `config.json` | 202 bytes | `63c00d90824c832c04ec1d02b6a983fb90489bf049f29fbff15ba481b8a432ee` |

```sh
curl -fL --create-dirs -o "${XDG_CACHE_HOME:-$HOME/.cache}/umbel-bench/models/potion-base-8m/model.safetensors" https://huggingface.co/minishlab/potion-base-8M/resolve/bf8b056651a2c21b8d2565580b8569da283cab23/model.safetensors
curl -fL --create-dirs -o "${XDG_CACHE_HOME:-$HOME/.cache}/umbel-bench/models/potion-base-8m/tokenizer.json" https://huggingface.co/minishlab/potion-base-8M/resolve/bf8b056651a2c21b8d2565580b8569da283cab23/tokenizer.json
curl -fL --create-dirs -o "${XDG_CACHE_HOME:-$HOME/.cache}/umbel-bench/models/potion-base-8m/config.json" https://huggingface.co/minishlab/potion-base-8M/resolve/bf8b056651a2c21b8d2565580b8569da283cab23/config.json
curl -fL --create-dirs -o "${XDG_CACHE_HOME:-$HOME/.cache}/umbel-bench/models/potion-base-32m/model.safetensors" https://huggingface.co/minishlab/potion-base-32M/resolve/1e5a03f8eeb2c98b928fbbd846f22f816360919f/model.safetensors
curl -fL --create-dirs -o "${XDG_CACHE_HOME:-$HOME/.cache}/umbel-bench/models/potion-base-32m/tokenizer.json" https://huggingface.co/minishlab/potion-base-32M/resolve/1e5a03f8eeb2c98b928fbbd846f22f816360919f/tokenizer.json
curl -fL --create-dirs -o "${XDG_CACHE_HOME:-$HOME/.cache}/umbel-bench/models/potion-base-32m/config.json" https://huggingface.co/minishlab/potion-base-32M/resolve/1e5a03f8eeb2c98b928fbbd846f22f816360919f/config.json
```

No transformer model is pinned yet: the host's `onnx` provider loads ONNX Runtime's prebuilt library, which needs a CPU with AVX2, and the machine these figures are from has none.

## Splits

| Split | Dev | Held-out | Assigned by | Stratified by |
| --- | --- | --- | --- | --- |
| [`longmemeval-s.v1.json`](splits/longmemeval-s.v1.json) | 100 | 400 | `sha256("umbel-bench:longmemeval-s:v1:" + group)`, the group being the question id without `_abs` | `question_type` |
| [`paws-wiki.v1.json`](splits/paws-wiki.v1.json) | 8,000 pairs | 8,000 pairs | The authors' files: `dev.tsv` is dev and `test.tsv` is held out; ids are `dev-<id>` and `test-<id>` | none |
| [`tapaco-en.v1.json`](splits/tapaco-en.v1.json), superseded by v2 | 31,022 sets | 31,023 sets | `sha256("umbel-bench:tapaco-en:v1:" + group)`, the group being the smallest set id among the sets that share a sentence with it, directly or through others | none |
| [`tapaco-en.v2.json`](splits/tapaco-en.v2.json) | 8,000 sets, from v1's dev side | 8,000 sets, from v1's held-out side | `sha256("umbel-bench:tapaco-en:v2:" + group)`, the same groups; the other 46,045 sets are left out | none |
| [`perspectrum.v1.json`](splits/perspectrum.v1.json) | 453 claims | 454 claims | `sha256("umbel-bench:perspectrum:v1:" + group)`, the group being the smallest claim id among the claims that share a text with it, its own or a labelled perspective's, directly or through others | none |

An abstention question (`<id>_abs`) is its base question reworded so the haystack no longer answers it, so it is assigned by its base question's id (its group) and the two always share a side. Dev's total is shared among the question types in proportion to their sizes, by the largest-remainder method, and each type gives dev its groups with the smallest keys while they fit its share. The split file states the method in full. TaPaCo's v1 is cut in halves so that the two sides' haystacks are about the same size, as PAWS-Wiki's are; 27 sentences appear in two sets each (comparing letters and digits, lowercased), and those 52 sets form groups that stay on one side. PAWS-Wiki reuses each source sentence in several pairs, but no sentence of the authors' dev file is in their test file. Dev is where changes are developed; held-out is run once for a change and recorded.

Perspectrum's authors publish a split, and it is not used: 851 of the 8,370 labelled perspectives are labelled both on a claim of their test side and on one of their train or dev side, so a side's haystack would hold text the other was tuned on. Cut by group instead, the 907 claims form 751 groups, the largest of 11.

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

The report also counts what the host did to the text: `flagged`, `redactions` by kind, `refused`, `RESULTS_LIMITED`, and `created`, `observed` and `replayed` entries. It is written to `<cache>/umbel-bench/<dataset>/reports/<split>-<time>.json` (`<split>-<time>-<model>.json` with `--model`), holds counts, rates, question ids and ranks, and none of the dataset's text, and is stamped with the commit, the binary's SHA-256, the dataset's SHA-256 and the split version. Stdout carries the report without its per-question rows and its `mapping`, with the report's path as `report` and, on held-out, the appended line's SHA-256 as `heldOutRecord`.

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

Without `--model` the lane is words alone. The report's `lane` is the one the host served, read from the `meaning` every match answered with, and it counts those and `bandsOn`. Its `host` block counts the calls, the matches sent again in halves, and every warning by code. It is written beside the LongMemEval reports, holds counts, rates, pair ids, ranks and bands, and none of the dataset's text, and carries the same stamp; per-pair rows follow the same rule as per-question rows.

### With a model: `fused`

Umbel serves `fused` (words and meaning) only where an instance's own labelled probes show that it finds more than words alone: the gate of the [records host specification](../docs/plugins/ideas/host-records.spec.md#10-the-gate-for-a-meaning-lane-d167), section 10. `--model <id>` runs the side above with that gate between capture and match, at the host's default weight (0.5) and k (5):

| Side | The gate |
| --- | --- |
| Dev | The harness writes a probes file from the side's captured paraphrases (side B, whose duplicate is its partner's wording, `<idea id>.1`), runs `store-records-eval` on it, and starts the server again, which serves `fused` if the report passes. A distinct pair gives no probe. Above 1,000, the probes are the 1,000 pairs with the smallest `sha256("umbel-bench:probes:" + id)`. A run of the whole side keeps the report as `<cache>/umbel-bench/<dataset>/gates/v<split>-<model>.json` |
| Held-out | No probes are made: the harness copies dev's report into the workspace. The host binds a report to the space, plugin, kind, declaration, normalisation, model, weight and k, and not to a store, so it accepts the copy. Nor does it bind one to its own ranking code, so the harness refuses a gate that another `umbel-first-party` binary measured (`GATE_MISMATCH`): run dev and held-out with the same build. The harness first checks this in a workspace of its own, before the run is recorded, and refuses a run that would be served by words alone (`MEANING_NOT_SERVED`), since a run without `--model` records that |

Probes come from dev alone (`PROBES_NOT_DEV` otherwise, and a test checks that no held-out id of a current split is a dev id). If the gate does not pass on dev, the run goes on by words alone, its `lane` says so, and that is the result. The report adds `model` and `gate`, with the host's own report: counts only, among them how many probes' partners words and `fused` each found at 1, 3, 5, 10 and 20. The bands stay on words (`bandsOn`), since the pack has no `[bands.fused]` table for a pinned model.

## The `ideas-ask` run

| Step | What the harness does |
| --- | --- |
| Instance | One fresh workspace for the side, so the haystack is every perspective the side's claims are labelled with; the report gives its size (`haystack.ideas`) |
| Capture | Each perspective once with `ideas-capture`, in ascending id, as `ideas-match`'s side A is. A text already held is a sighting, and the idea captured at its first sighting stands for both. One the pack would refuse is left out and counted (`haystack.unfit`) |
| Ask | Each claim as it stands with `ideas-ask`, limit 10 |
| Score | A hit at k is any of the claim's labelled perspectives among the first k ideas, for or against, since the command finds what the person holds that bears on a question. Recall at 1, 5 and 10, as counts over n with rates |
| Beside it | `labelledPerspectives` gives the least, the median and the most a scored claim has, since more of them makes a hit easier. `heldAsItself` counts the scored claims one of whose perspectives is the claim's own text |

The lane is words: `ideas-ask` has no meaning lane (ideas specification, 6.4), so `--model` is refused (`FLAG_NOT_APPLICABLE`), and these figures are the baseline such a lane would be judged against. The queries are claims ("X should be banned"), not questions, and the topics are public debate, not one person's views. The report follows the same rules as the others; its rows are per claim.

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
cargo build --release --locked -p umbel-first-party --features embed-static
cargo run --release -p umbel-bench -- run --dataset tapaco-en --umbel target/release/umbel-first-party --model potion-base-8m
cargo run --release -p umbel-bench -- run --dataset perspectrum --umbel target/release/umbel-first-party
```

`--max-questions` (dev only; `--max-pairs` is the same flag) runs the first few dev questions, pairs or claims, for a quick look; with pairs and claims the haystack shrinks too. On a 20-core machine, LongMemEval's dev side took about seven minutes and its held-out side 25, each PAWS-Wiki side about 35, and TaPaCo's v2 dev side about 12. On a 12-core one beside other work, each Perspectrum side took five or six, and a pair dataset's side with a model 27 to 70 (Umbel's [STATUS](../docs/STATUS.md#retrieval-benchmark)).

Each prints one JSON object, `{"success": true, "data": ...}` or `{"success": false, "error": {"code", "message", "suggestion"}}`. It exits 1 on a refusal and 2 on a usage error (`USAGE_INVALID`); `--help` and `--version` print text.

`split-cut` cuts the dataset's current split, the highest version in `SPLITS` (`src/split.rs`). To cut a new version, add its `SplitSpec` to `SPLITS` with an empty file at its path, run `split-cut --out <that path>`, and record the new file's SHA-256 in the split tests. The committed split is never recut in place.

## Probes for `store-records-eval`

`probes-write` turns labelled pairs into a probes file for the host's `store-records-eval` (`schemas/record-probes.v1.json`, the [records host specification](../docs/plugins/ideas/host-records.spec.md#10-the-gate-for-a-meaning-lane-d167), section 10). It is shared by a deployer's run over their own labelled pairs ([#3698](https://github.com/lushly-dev/afd/issues/3698)) and the `fused` slice of this benchmark ([#4038](https://github.com/lushly-dev/afd/issues/4038)), which makes its dev probes with `umbel_bench::probes::probes_file` in process.

```sh
cargo run --release -p umbel-bench -- probes-write --pairs <pairs.jsonl> --records <records.json> --space main --stratum cross-source --out <probes.json>
```

| Input | What it holds |
| --- | --- |
| `--pairs` | Labelled pairs in the format of phase 0 of the Ideas plan ([`match.py`](../../../docs/features/complete/ideas/prototype/match.py)): one JSON object a line, `pair` as `<probe id>:<candidate id>`, `a` the probe's statement, `label` `same`, `related`, `distinct` or `null` (skipped), and `stratum` |
| `--records` | One JSON object from each statement's own id to the record the store holds for it: for Ideas, the idea's first wording, `<idea id>.1` |
| `--plugin`, `--kind` | Default `ideas` and `wording` |

Each probe's `reader` is `null`, the space's person, so the space needs a `person` in `umbel.toml`, which `init` does not set: `store-records-eval` refuses the file without one (`RECORD_PROBES_INVALID`).

A probe is one probe statement. Its `duplicates` are the records of its candidates labelled `same`, and `self` is its own record when the store holds one, which the eval excludes. A `same` candidate the map does not name, or that maps to the probe's own record, could never be found, so it is dropped and counted. Every path must lie outside a git checkout (`PRIVATE_INSIDE_CHECKOUT`), the file is written readable by its owner only, and the command prints counts only: pairs, probes, probes with a duplicate, probes with `self`, and what was dropped.

## Tests

```sh
cargo test --locked -p umbel-bench
```

They run in Umbel's workspace suite and need no dataset: the loaders, the cutter, the leak check, the mapping, the scoring and the refusals run on invented questions, pairs and claims, and the split tests read only the committed splits and the pins. Five tests run invented questions, pairs and claims through a real binary and are ignored by default; build the binary first. The one with a model needs `--features embed-static` and `potion-base-8m` downloaded:

```sh
cargo build --release --locked -p umbel-first-party --features embed-static
cargo test --locked -p umbel-bench --test it end_to_end -- --ignored
```
