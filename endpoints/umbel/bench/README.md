# umbel-bench

A retrieval benchmark for Umbel on public data ([#3697](https://github.com/lushly-dev/afd/issues/3697)). It writes a public dataset through Umbel's served commands, asks through them and reports retrieval recall at k.

## Jobs

- **Compare a ranking change with `main` on dev.** `umbel-bench run` against a binary built from the change and one built from `main`, and compare recall at 1, 5 and 10.
- **Record a held-out figure for a merged change.** `umbel-bench run --split held-out` once for the change, then record the counts in Umbel's [STATUS](../docs/STATUS.md) with the commit, the dataset's digest, the split version, the lanes served and the model id.
- **Check a downloaded dataset against its pin.** `umbel-bench dataset-verify`.
- **Reproduce a committed split.** `umbel-bench split-check` cuts the split again from the pinned file and compares it with the committed one.

`run` measures `memory-recall` on LongMemEval so far; `ideas-match` comes in a later slice. The plan, its six slices and the owner's decisions are in the issue's [approach](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7330148552), [decisions](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7339054384) and [the abstention-pair decision](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7356586666).

## Rules it holds

- **No dataset in the tree.** You download each file once, outside this checkout. `umbel-bench` downloads nothing, and no test, build script or workflow fetches a dataset; the tests use invented fixtures.
- **Pinned bytes.** [`datasets.toml`](datasets.toml) pins each file's URL, licence, size and SHA-256. The harness hashes the file it is given and refuses one whose digest differs from its pin (`DATASET_DIGEST_MISMATCH`), and refuses a path inside a git checkout, this one or any other (`DATASET_INSIDE_CHECKOUT`), so a dataset cannot be staged by accident.
- **The split comes first.** Each split is cut once, before any tuning, and committed under [`splits/`](splits/). It holds question ids, the dataset's SHA-256 and the method, and none of the dataset's text. A test holds each split file's SHA-256, so a changed split is a new version, never an edit.
- **The served path only.** The benchmark is a client of a built `umbel-first-party`. It links no `umbel` crate: a test reads `cargo metadata` and fails if `umbel` or any `umbel-*` crate enters its dependency closure.
- **A throwaway instance, never yours.** `run` makes a fresh temporary directory for each question, runs `umbel-first-party init` there, enables `memory`, and serves it over MCP stdio. Every child runs without `UMBEL_WORKSPACE` or any other inherited `UMBEL_*` variable, no flag of `umbel-bench` names a workspace, and before the first write `memory-status` must report an empty store (`STORE_NOT_EMPTY` otherwise).
- **Held-out is run once and recorded.** Dev is the default. `--split held-out` refuses a dirty tree (`TREE_DIRTY`), appends its stamp to [`held-out-runs.jsonl`](held-out-runs.jsonl) before it starts, and reports aggregate counts only. That file is committed and append-only: the next held-out run refuses the tree until the line is committed, and a test refuses a line whose SHA-256 is not in its list, so the digest goes in with it. The report's commit is the harness's checkout; the Umbel binary is named only by its SHA-256, so build it from the same commit. `--show-failures` adds each question's rank; that run, and every later held-out run on the same split version, is stamped `afterFailuresRead`.

## Datasets

| Dataset | Source | Licence | File | Size | SHA-256 |
| --- | --- | --- | --- | --- | --- |
| `longmemeval-s` | LongMemEval's `longmemeval_s`, the authors' cleaned release ([Hugging Face](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned), [authors](https://github.com/xiaowu0162/LongMemEval)) | MIT (the dataset card) | `longmemeval_s_cleaned.json` | 277,383,467 bytes | `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442` |

Download each file into `$XDG_CACHE_HOME/umbel-bench/<dataset>/` (or `~/.cache/umbel-bench/<dataset>/`), where the harness looks by default. One line per file:

```sh
curl -fL --create-dirs -o "${XDG_CACHE_HOME:-$HOME/.cache}/umbel-bench/longmemeval-s/longmemeval_s_cleaned.json" https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/98d7416c24c778c2fee6e6f3006e7a073259d48f/longmemeval_s_cleaned.json
```

The URL names the dataset's revision, so it keeps serving the pinned bytes. Pass `--data <file>` to read a file from somewhere else outside the checkout. Every directory above the file must lie outside a git checkout: if your home directory is one (dotfiles kept in git, say), set `XDG_CACHE_HOME` to a directory outside it, or pass `--data`.

## Splits

| Split | Dev | Held-out | Assigned by | Stratified by |
| --- | --- | --- | --- | --- |
| [`longmemeval-s.v1.json`](splits/longmemeval-s.v1.json) | 100 | 400 | `sha256("umbel-bench:longmemeval-s:v1:" + group)`, the group being the question id without `_abs` | `question_type` |

An abstention question (`<id>_abs`) is its base question reworded so the haystack no longer answers it, so it is assigned by its base question's id (its group) and the two always share a side. Dev's total is shared among the question types in proportion to their sizes, by the largest-remainder method, and each type gives dev its groups with the smallest keys while they fit its share. The split file states the method in full. Dev is where changes are developed; held-out is run once for a change and recorded.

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
```

`--max-questions` (dev only) runs the first few dev questions for a quick look. A dev run of the 95 scored questions took about seven minutes on one machine.

Each prints one JSON object, `{"success": true, "data": ...}` or `{"success": false, "error": {"code", "message", "suggestion"}}`. It exits 1 on a refusal and 2 on a usage error (`USAGE_INVALID`); `--help` and `--version` print text.

`split-cut` cuts the dataset's current split, the highest version in `SPLITS` (`src/split.rs`). To cut a new version, add its `SplitSpec` to `SPLITS` with an empty file at its path, run `split-cut --out <that path>`, and record the new file's SHA-256 in the split tests. The committed split is never recut in place.

## Tests

```sh
cargo test --locked -p umbel-bench
```

They run in Umbel's workspace suite and need no dataset: the loader, the cutter, the mapping, the scoring and the refusals run on invented questions, and the split tests read only the committed split and the pins. Two tests run one invented question through a real binary and are ignored by default; build the binary first:

```sh
cargo build --release --locked -p umbel-first-party
cargo test --locked -p umbel-bench --test it end_to_end -- --ignored
```
