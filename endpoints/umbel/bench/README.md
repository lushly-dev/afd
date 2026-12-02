# umbel-bench

A retrieval benchmark for Umbel on public data ([#3697](https://github.com/lushly-dev/afd/issues/3697)). It writes a public dataset through Umbel's served commands, asks through them and reports retrieval recall at k.

## Jobs

- **Compare a ranking change with `main` on dev.** Run the change and `main` on the dev split and compare recall at 1, 5 and 10.
- **Record a held-out figure for a merged change.** Run the held-out split once for the change and record the counts in Umbel's [STATUS](../docs/STATUS.md) with the commit, the dataset's digest, the split version, the lanes served and the model id.
- **Check a downloaded dataset against its pin.** `umbel-bench dataset-verify`.
- **Reproduce a committed split.** `umbel-bench split-check` cuts the split again from the pinned file and compares it with the committed one.

The first two jobs need the server driver, which comes in a later slice: this crate holds only the dataset pins, the LongMemEval loader and the split. The plan, its six slices and the owner's decisions are in the issue's [approach](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7330148552) and [decisions](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7339054384).

## Rules it holds

- **No dataset in the tree.** You download each file once, outside this checkout. `umbel-bench` downloads nothing, and no test, build script or workflow fetches a dataset; the tests use invented fixtures.
- **Pinned bytes.** [`datasets.toml`](datasets.toml) pins each file's URL, licence, size and SHA-256. The harness hashes the file it is given and refuses one whose digest differs from its pin (`DATASET_DIGEST_MISMATCH`), and refuses a path inside a git checkout, this one or any other (`DATASET_INSIDE_CHECKOUT`), so a dataset cannot be staged by accident.
- **The split comes first.** Each split is cut once, before any tuning, and committed under [`splits/`](splits/). It holds question ids, the dataset's SHA-256 and the method, and none of the dataset's text. A test holds each split file's SHA-256, so a changed split is a new version, never an edit.
- **The served path only.** The benchmark is a client of a built `umbel-first-party`. It links no `umbel` crate: a test reads `cargo metadata` and fails if `umbel` or any `umbel-*` crate enters its dependency closure.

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
| [`longmemeval-s.v1.json`](splits/longmemeval-s.v1.json) | 100 | 400 | `sha256("umbel-bench:longmemeval-s:v1:" + question_id)` | `question_type` |

Dev's total is shared among the question types in proportion to their sizes, by the largest-remainder method, and each type gives dev the questions with the smallest keys. The split file states the method in full. Dev is where changes are developed; held-out is run once for a change and recorded.

## Commands

From `endpoints/umbel/`:

```sh
cargo run --release -p umbel-bench -- dataset-list
cargo run --release -p umbel-bench -- dataset-verify --dataset longmemeval-s
cargo run --release -p umbel-bench -- split-check --dataset longmemeval-s
cargo run --release -p umbel-bench -- split-cut --dataset longmemeval-s --out <file>
```

Each prints one JSON object, `{"success": true, "data": ...}` or `{"success": false, "error": {"code", "message", "suggestion"}}`. It exits 1 on a refusal and 2 on a usage error (`USAGE_INVALID`); `--help` and `--version` print text.

`split-cut` cuts the dataset's current split, the highest version in `SPLITS` (`src/split.rs`). To cut a new version, add its `SplitSpec` to `SPLITS` with an empty file at its path, run `split-cut --out <that path>`, and record the new file's SHA-256 in the split tests. The committed split is never recut in place.

## Tests

```sh
cargo test --locked -p umbel-bench
```

They run in Umbel's workspace suite and need no dataset: the loader and the cutter run on invented questions, and the split tests read only the committed split and the pins.
