"""Count the GitHub requests Lushly's merge lane makes per merge, for G1's exit (#3469).

The lane writes each command it runs for a branch to that attempt's log, as `$ <command>`. This
counts the `gh` commands and `git push`es in the logs of the attempts that started in a window,
and divides by the merges the lane's events hold for it.

    python3 lushly_requests.py ~/.cache/lushly/merge-lane 2026-11-26T13:00:00Z 2026-12-02T22:31:44Z
    python3 lushly_requests.py ~/.cache/lushly/merge-lane 2026-12-03T08:42:00Z 2026-12-03T11:13:00Z \\
        claude/2856-seed-pack-duplicates claude/2987-command-map-callers

Branches named after the window limit the count to them. The first window is queue mode before
the lane moved onto the gateway (lushly#3248 on `main`). Failed attempts count, as their requests
were made too. It covers what the lane runs for a branch: not cells, foremen, claims, the flake
filer, `git fetch` or CI. A command counts as one request, its floor. Since the move the lane's
writes are gateway calls, which the logs do not hold: `gateway-audit` lists them. The file's
creation time dates an attempt, which needs macOS.
"""

import hashlib
import json
import re
import sys
from collections import Counter
from datetime import datetime
from pathlib import Path

# Three attempts left out, by branch and attempt number. The lane still reads the first two's merged
# pull requests every minute, so those logs never end (lushly#3266); the third is lushly#3248's own
# landing, which the lane finished on the new code.
SKIP = {
    ("antigravity/server-entrypoints-2745", 4),
    ("t3/field-notes-regional-callout", 8),
    ("t3/factory-gateway-g1-claims-lanes", 3),
}
ONLY = set(sys.argv[4:])
WRITE = re.compile(r"\$ (git push|gh (pr|issue) (create|edit|merge|close|comment))")


def parse(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def counted(branch):
    return not ONLY or branch in ONLY


def kind(line):
    if WRITE.match(line) or "mutation" in line:
        return "writes"
    return "queue reads" if line.startswith("$ gh api graphql -F") else "other reads"


root, start, end = Path(sys.argv[1]), parse(sys.argv[2]), parse(sys.argv[3])
lines = (root / "events.jsonl").read_text("utf-8").splitlines()
events = [json.loads(line) for line in lines if line.strip()]
named = {e["branch"] for e in events if e.get("branch")}
branches = {hashlib.sha256(branch.encode()).hexdigest()[:8]: branch for branch in named}
inside = [e for e in events if start <= parse(e["at"]) <= end and counted(e.get("branch"))]
happened = Counter(e["type"] for e in inside)

total, attempts = Counter(), 0
for log in sorted((root / "logs").glob("*.log")):
    name = re.fullmatch(r".*-([0-9a-f]{8})-(\d+)\.log", log.name)
    born = log.stat().st_birthtime
    if not name:
        continue
    branch = branches.get(name[1])
    if not counted(branch) or (branch, int(name[2])) in SKIP:
        continue
    if not start.timestamp() <= born <= end.timestamp():
        continue
    attempts += 1
    with log.open(encoding="utf-8", errors="replace") as text:
        total.update(kind(line) for line in text if line.startswith(("$ gh ", "$ git push")))

merges = happened["merged"]
print(f"{merges} merges, {happened['merge-queued']} queuings, "
      f"{happened['ejected']} ejections, {attempts} attempts")
for name in ("writes", "queue reads", "other reads"):
    print(f"{name}: {total[name]} ({total[name] / merges:.1f} a merge)")
