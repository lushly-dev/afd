#!/usr/bin/env bash
# Writes the frozen fixture workspace of a released preview (phase 7 specification section 1.3,
# D234 F2) and the reads that binary gives of it. Run once per preview, with the released binary,
# never the current host: the fixture holds the bytes a deployer of that preview has.
#
#   make-preview.sh <umbel-first-party binary> <out dir>
#
# For 0.1.0-preview.0: download the Linux x86_64 archive of the `umbel-v0.1.0-preview.0` release,
# check it against SHA256SUMS and `gh attestation verify ... -R lushly-dev/afd`, then run this with
# `tests/fixtures/migrate/preview-0.1.0-preview.0` as <out dir>. It needs `script` (util-linux) for
# the one terminal confirmation. Timestamps, trace ids and ids differ between runs; the committed
# files are one run's, and nothing regenerates them.
set -euo pipefail

bin=$(realpath "$1")
out=$(realpath -m "$2")
[ -e "$out" ] && { echo "refusing: $out exists" >&2; exit 1; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
ws=$work/workspace
mkdir -p "$ws"
cd "$ws"

call() { "$bin" call "$@" 2>/dev/null; }
field() { python3 -c 'import json,sys; d=json.load(sys.stdin); print(eval("d"+sys.argv[1]))' "$1"; }

"$bin" init --plugins ideas,knowledge --name preview >/dev/null
cat >>umbel.toml <<'TOML'

[spaces.main.collections.handbook]
root = "spaces/main/handbook"

[plugins.knowledge.config.areas.handbook]
space = "main"
collection = "handbook"
approvers = ["principal:human:local"]
allow_self_approval = true
TOML
mkdir -p spaces/main/handbook

# Ideas: two held ideas, records with envelope version 3, a plugin event of version 4.
call ideas-capture '{"ideas":[{"statement":"Small steps land sooner than big ones.","type":"position","said":"person","tags":["work"]},{"statement":"Write the test before the fix.","type":"principle","said":"person"}],"idempotencyKey":"fixture-1"}' >/dev/null

# Knowledge: one proposal approved at a terminal (a document and its file), one left pending.
approved=$(call knowledge-propose '{"idempotency_key":"fixture-doc-1","change":{"op":"create","doc":"handbook/hello","content":"---\ntitle: Hello\n---\n\nA first note.\n"},"rationale":"A fixture document.","evidence":[{"kind":"text","ref":"fixture"}]}' | field '["data"]["proposal"]["id"]')
# Two prompts, confirmation then approval; the answers after the command exits go nowhere.
(for _ in 1 2 3 4; do sleep 2; printf 'y\r' 2>/dev/null || exit 0; done) |
  script -qec "'$bin' call knowledge-approve proposal=$approved" /dev/null >/dev/null || true
[ -f spaces/main/handbook/hello.md ] || { echo "approval did not apply" >&2; exit 1; }
call knowledge-propose '{"idempotency_key":"fixture-doc-2","change":{"op":"create","doc":"handbook/pending","content":"---\ntitle: Pending\n---\n\nStill waiting.\n"},"rationale":"A pending fixture proposal.","evidence":[{"kind":"text","ref":"fixture"}]}' >/dev/null

# A cursor file: the default consumer acknowledges the second event.
call event-ack '{"cursor":"v0:main:2"}' >/dev/null

# The reads this binary gives, kept beside the workspace.
mkdir -p "$work/released-reads"
call workspace-show '{}' >"$work/released-reads/workspace-show.json"
call space-list '{}' >"$work/released-reads/space-list.json"
call event-list '{"after":"v0:main:0"}' >"$work/released-reads/event-list.json"
call event-list '{}' >"$work/released-reads/event-list-acknowledged.json"
call ideas-find '{}' >"$work/released-reads/ideas-find.json"
call knowledge-proposal-list '{}' >"$work/released-reads/knowledge-proposal-list.json"
call knowledge-open '{"doc":"handbook/hello"}' >"$work/released-reads/knowledge-open.json"

# The temporary directory is not the fixture's: write it as <workspace>.
sed -i "s#$ws#<workspace>#g" "$work"/released-reads/*.json

# Runtime files, not data: locks and SQLite's shared-memory index.
find "$ws" \( -name '*.lock' -o -name lock -o -name '*-shm' \) -type f -delete
find "$ws" -name '*-wal' -size 0 -type f -delete
# The binary checkpoints its databases as it exits. A log left with content holds writes the
# database file does not, and checkpointing it here would change the bytes the release left.
if [ -n "$(find "$ws" -name '*-wal' -type f)" ]; then
  echo "refusing: a write-ahead log is not empty" >&2
  exit 1
fi
"$bin" --version >"$work/binary-version.txt"

mkdir -p "$(dirname "$out")"
cp -a "$work" "$out"
