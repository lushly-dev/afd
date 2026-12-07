"""The `ci` source's last step: the files each pull request and queue run's head changed from its
base, one `paths` line for each (base, head) pair, read with GitHub's compare (collect.py).
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from botcore.commands.gate_outcome import github
from botcore.commands.gate_outcome.github import NotFound
from botcore.commands.gate_outcome.pairs_diff import (
    GITHUB_COMPARE_FILE_CAP,
    normalize_repo_path,
)
from botcore.commands.gate_outcome.record import MAX_HEAD_PATHS, RULES, checked, repo_path_ok

if TYPE_CHECKING:
    from botcore.commands.gate_outcome.collect import Collection

NOT_RUN = ("action_required", "skipped")  # an attempt's ends that ran no step


def paths_left(collection: Collection) -> list[tuple[str, str]]:
    """Unique `(base, head)` pairs for completed change-triggered runs in the window whose
    changed paths are not yet on record (or stale on rebuild), newest first."""
    head_bases: dict[str, set[str]] = {}
    for line in collection.record.runs.values():
        if line.get("head") and line.get("base"):
            head_bases.setdefault(line["head"], set()).add(line["base"])
    inferred_base = {
        head: next(iter(bases)) for head, bases in head_bases.items() if len(bases) == 1
    }
    wanted: dict[tuple[str, str], str] = {}
    for run in collection.record.runs.values():
        if not (
            collection.in_window(run)
            and run["status"] == "completed"
            and run["conclusion"] not in NOT_RUN
            and run["event"] in ("pull_request", "merge_group")
        ):
            continue
        head = run.get("head")
        base = run.get("base") or (inferred_base.get(head) if head else None)
        if not base or not head:
            continue
        identifier = f"paths:{base}:{head}"
        held = collection.record.paths.get(identifier)
        if not collection._stale(held):
            continue
        pair = (base, head)
        created = run.get("created") or ""
        if created > wanted.get(pair, ""):
            wanted[pair] = created
    return sorted(wanted, key=lambda pair: (wanted[pair], pair[1], pair[0]), reverse=True)


def read_head_paths(collection: Collection, base: str, head: str) -> None:  # noqa: C901, PLR0912 - status cases
    identifier = f"paths:{base}:{head}"
    held = collection.record.paths.get(identifier)
    at = collection._at()
    if base == head:
        line = checked(
            {
                "id": identifier,
                "kind": "paths",
                "v": RULES,
                "at": at,
                "base": base,
                "head": head,
                "status": "read",
                "files": [],
            }
        )
        if line is not None:
            collection._write([line])
        return
    try:
        body = collection.gh.get(f"compare/{base}...{head}")
    except NotFound:
        if held is not None and held.get("status") == "read":
            line = checked({**held, "at": at})
        else:
            line = checked(
                {
                    "id": identifier,
                    "kind": "paths",
                    "v": RULES,
                    "at": at,
                    "base": base,
                    "head": head,
                    "status": "gone",
                    "files": [],
                }
            )
        if line is not None:
            collection._write([line])
        return
    except github.SourceUnreadable as exc:
        msg = str(exc)
        if "answered 401 " in msg or "answered 403 " in msg:
            raise
        if held is not None and held.get("status") == "read":
            line = checked({**held, "at": at})
        else:
            line = checked(
                {
                    "id": identifier,
                    "kind": "paths",
                    "v": RULES,
                    "at": at,
                    "base": base,
                    "head": head,
                    "status": "unreadable",
                    "files": [],
                }
            )
        if line is not None:
            collection._write([line])
        return
    raw_files = body.get("files")
    if not isinstance(raw_files, list):
        if held is not None and held.get("status") == "read":
            line = checked({**held, "at": at})
        else:
            line = checked(
                {
                    "id": identifier,
                    "kind": "paths",
                    "v": RULES,
                    "at": at,
                    "base": base,
                    "head": head,
                    "status": "unreadable",
                    "files": [],
                }
            )
        if line is not None:
            collection._write([line])
        return
    seen: set[str] = set()
    for item in raw_files:
        if not isinstance(item, dict):
            continue
        for key in ("filename", "previous_filename"):
            raw = item.get(key)
            if isinstance(raw, str):
                norm = normalize_repo_path(raw)
                if repo_path_ok(norm):
                    seen.add(norm)
    ordered = sorted(seen)
    truncated = len(raw_files) >= GITHUB_COMPARE_FILE_CAP or len(ordered) > MAX_HEAD_PATHS
    payload: dict = {
        "id": identifier,
        "kind": "paths",
        "v": RULES,
        "at": at,
        "base": base,
        "head": head,
        "status": "read",
        "files": ordered[:MAX_HEAD_PATHS],
    }
    if truncated:
        payload["truncated"] = True
    line = checked(payload)
    if line is not None:
        collection._write([line])
