"""Validation, reading, and comment-sync planning for multi-part ``afd-findings`` reviews (#4506).

A review too long for GitHub's 65,536-character PR body limit is rendered by
``scripts/findings.mjs render --parts <dir>`` (#4510): the PR body holds a header-only
``afd-findings`` block with ``"parts": N`` and ``"digest": "sha256:..."``, and the findings follow
in ``N`` ordered ``afd-findings-part`` comments authored by the PR's author.

This module mirrors ``scripts/findings-parts.mjs``'s strict fenced-block rules so the cell
enqueue/handoff checks, the gateway's ``ref-publish`` / ``pr-review-parts`` commands, and the
lane's merge step share one canonical parser and reconciliation planner.
"""

from __future__ import annotations

import json
import os
import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import PurePosixPath
from typing import Any

#: Must match scripts/findings.mjs PART_FENCE / PART_VERSION / GITHUB_LIMIT.
PART_FENCE = "afd-findings-part"
PART_VERSION = 1
GITHUB_PART_MAX_CHARS = 65_536
#: Must match gateway ref-publish MAX_REF_FILE_BYTES (UTF-8 bytes per inbox part file).
GITHUB_PART_MAX_BYTES = 65_536
#: Upper bound on continuation parts carried through handoff or posted to a PR.
MAX_REVIEW_PARTS = 50
#: Maximum serialized JSON byte size for a complete parts list so ref-publish and pr-review-parts
#: always fit comfortably inside botcore's 1 MiB HTTP call ceiling (DEFAULT_MAX_CALL_BYTES).
MAX_REVIEW_PARTS_PAYLOAD_BYTES = 768 * 1024
#: Flat filename pattern used for inbox refs (refs/factory/inbox/<id>:part-<k>.md).
PART_FILENAME_RE = re.compile(r"^part-([1-9]\d*)\.md$")

_FENCE_OPEN = re.compile(r"^ {0,3}(`{3,}|~{3,})[ \t]*(\S*)[ \t]*$")
_LINE_SPLIT = re.compile(r"\r?\n")
_REQUIRED_HEADER_KEYS = frozenset({"format", "version", "part", "of"})


def _reject_non_finite(_token: str) -> Any:
    raise ValueError("non-finite JSON constant")


def _no_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    obj: dict[str, Any] = {}
    for key, val in pairs:
        if key in obj:
            raise ValueError(f"duplicate JSON key {key!r}")
        obj[key] = val
    return obj


def _strict_json_object(line: str) -> dict[str, Any] | None:
    try:
        parsed = json.loads(
            line,
            parse_constant=_reject_non_finite,
            object_pairs_hook=_no_duplicate_keys,
        )
    except ValueError:
        return None
    return parsed if isinstance(parsed, dict) else None


@dataclass(frozen=True)
class _Fence:
    marker: str
    info: str
    open_line: str
    lines: list[str]
    closed: bool
    close_line: str


def _top_fences(text: str) -> tuple[list[_Fence], list[str]]:
    """Top-level fenced blocks and non-blank lines outside them (mirrors findings-parts.mjs)."""
    fences: list[_Fence] = []
    outside: list[str] = []
    current: _Fence | None = None
    for line in _LINE_SPLIT.split(text):
        if current is not None:
            close_re = re.compile(
                rf"^ {{0,3}}{re.escape(current.marker[0])}{{{len(current.marker)},}}[ \t]*$"
            )
            if close_re.match(line):
                fences[-1] = _Fence(
                    marker=current.marker,
                    info=current.info,
                    open_line=current.open_line,
                    lines=current.lines,
                    closed=True,
                    close_line=line,
                )
                current = None
            else:
                current.lines.append(line)
            continue
        matched = _FENCE_OPEN.match(line)
        if matched:
            current = _Fence(
                marker=matched.group(1),
                info=matched.group(2),
                open_line=line,
                lines=[],
                closed=False,
                close_line="",
            )
            fences.append(current)
        elif line.strip():
            outside.append(line)
    return fences, outside


def is_review_part_comment(body: str) -> bool:
    """Whether ``body`` is a valid standalone ``afd-findings-part`` v1 comment.

    Requires strict parsing via ``parse_review_part`` so the gateway's ``pr-review-parts`` write
    never edits or deletes an unclosed fence, prose comment, or bot-authored fenced example.
    """
    return isinstance(body, str) and not isinstance(parse_review_part(body), str)


def _collect_json_strings(value: Any, out: list[str]) -> None:
    if isinstance(value, str):
        out.append(value)
    elif isinstance(value, dict):
        for key, item in value.items():
            if isinstance(key, str):
                out.append(key)
            _collect_json_strings(item, out)
    elif isinstance(value, list):
        for item in value:
            _collect_json_strings(item, out)


def collect_part_json_strings(parts: Sequence[str]) -> list[str]:
    """Return every decoded JSON key and string value from each parsed part's lines.

    Used by the gateway's ``ref-publish`` and ``pr-review-parts`` checks so secrets or reserved
    markers hidden behind JSON string escapes (e.g. ``\\u0067hp_...``) are caught like raw text.
    """
    decoded: list[str] = []
    for raw in parts:
        parsed = parse_review_part(raw)
        if isinstance(parsed, str):
            continue
        _, _, finding_lines = parsed
        for line in finding_lines:
            obj = _strict_json_object(line)
            if obj is not None:
                _collect_json_strings(obj, decoded)
    return decoded


def parse_review_part(text: str) -> tuple[int, int, list[str]] | str:
    """Parse one ``afd-findings-part`` block.

    Returns ``(part, of, finding_lines)`` on success, or an error message string on failure.
    """
    if not isinstance(text, str) or not text.strip():
        return f"part is empty; expected one ```{PART_FENCE} block"
    if len(text) > GITHUB_PART_MAX_CHARS:
        return (
            f"part is {len(text)} characters, over GitHub's {GITHUB_PART_MAX_CHARS}-character limit"
        )
    fences, outside = _top_fences(text)
    found = [f for f in fences if f.info == PART_FENCE]
    if not found:
        return f"holds no {PART_FENCE} block"
    if len(found) > 1:
        return f"holds {len(found)} {PART_FENCE} blocks: each part must be its own file/comment"
    fence = found[0]
    if fence.open_line != f"```{PART_FENCE}":
        return (
            f'block opens with "{fence.open_line}": open with exactly ```{PART_FENCE} '
            "at the start of the line"
        )
    if not fence.closed:
        return "block is not closed"
    if fence.close_line != "```":
        return f'block closes with "{fence.close_line}": close with exactly ``` at start of line'
    if len(fences) > 1 or outside:
        return "holds content outside its block: a part must be the rendered block alone"
    lines = [line for line in fence.lines if line.strip()]
    if not lines:
        return "block is empty: its first line must be the part header"
    header = _strict_json_object(lines[0])
    if header is None:
        return "first line is not a strict JSON object"
    if header.get("format") != PART_FENCE:
        return f'header must have "format":"{PART_FENCE}"'
    if type(header.get("version")) is not int or header.get("version") != PART_VERSION:
        return f"unsupported part version {header.get('version')!r}; expected {PART_VERSION}"
    extra = sorted(set(header) - _REQUIRED_HEADER_KEYS)
    if extra:
        return f"header has unknown keys: {', '.join(extra)}"
    part = header.get("part")
    total = header.get("of")
    if type(part) is not int or type(total) is not int or part < 1 or total < 1 or part > total:
        return "header needs positive integer part and of with part <= of"
    finding_lines = lines[1:]
    for index, line in enumerate(finding_lines, 1):
        if _strict_json_object(line) is None:
            return f"finding line {index} is not a strict JSON object"
    return part, total, finding_lines


def validate_review_parts(
    parts: Sequence[str], *, max_bytes: int | None = GITHUB_PART_MAX_BYTES
) -> str | None:
    """Validate an ordered complete set of ``afd-findings-part`` blocks (``part 1..N of N``).

    Returns ``None`` when valid (including an empty sequence), or a clear refusal reason.
    """
    if len(parts) > MAX_REVIEW_PARTS:
        return f"too many review parts ({len(parts)}); at most {MAX_REVIEW_PARTS} are allowed"
    expected_total = len(parts)
    if expected_total == 0:
        return None
    try:
        serialized_bytes = len(json.dumps(list(parts), separators=(",", ":")).encode("utf-8"))
    except UnicodeEncodeError:
        return "review parts contain invalid non-UTF-8 characters"
    if serialized_bytes > MAX_REVIEW_PARTS_PAYLOAD_BYTES:
        return (
            f"review parts serialize to {serialized_bytes} bytes, over the "
            f"{MAX_REVIEW_PARTS_PAYLOAD_BYTES}-byte gateway transport limit"
        )
    for index, raw in enumerate(parts, 1):
        if not isinstance(raw, str):
            return f"review part {index} must be text"
        if max_bytes is not None:
            try:
                size = len(raw.encode("utf-8"))
            except UnicodeEncodeError:
                return f"review part {index} contains invalid non-UTF-8 characters"
            if size > max_bytes:
                return f"review part {index} is {size} bytes; at most {max_bytes} are allowed"
        parsed = parse_review_part(raw)
        if isinstance(parsed, str):
            return f"review part {index} is invalid: {parsed}"
        part_num, of_num, _ = parsed
        if of_num != expected_total:
            return (
                f"review part {index} declares of={of_num}, but {expected_total} part(s) were "
                "provided: pass the complete ordered set from one render"
            )
        if part_num != index:
            return (
                f"review part {index} declares part={part_num}; parts must be in strict order "
                f"1..{expected_total}"
            )
    return None


def validate_part_file_paths(part_files: Sequence[str]) -> str | None:
    """Validate worktree-relative ``part_files`` paths (no escapes, duplicates, or overflow)."""
    if len(part_files) > MAX_REVIEW_PARTS:
        return f"part_files lists {len(part_files)} paths; at most {MAX_REVIEW_PARTS} are allowed"
    seen: set[str] = set()
    for raw in part_files:
        if not isinstance(raw, str) or not raw or "\x00" in raw or ":" in raw:
            return f"part_files entries must be paths inside the worktree: {raw!r}"
        normalized = raw.replace("\\", "/")
        posix = PurePosixPath(normalized)
        if posix.is_absolute() or ".." in posix.parts:
            return f"part_files entries must be paths inside the worktree: {raw!r}"
        canonical = posix.as_posix()
        if canonical in seen:
            return f"part_files lists {raw!r} more than once"
        seen.add(canonical)
    return None


def read_part_files(
    read_file: Callable[[str, str], str | None],
    worktree: str,
    part_files: Sequence[str],
) -> tuple[list[str], str | None]:
    """Read every path in ``part_files`` in order; fail closed if any file is missing or empty."""
    parts: list[str] = []
    for rel in part_files:
        text = read_file(worktree, rel)
        if text is None or not text.strip():
            return [], f"review part file {rel} is missing or empty in {worktree}"
        parts.append(text)
    return parts, None


@dataclass(frozen=True)
class PartSyncPlan:
    """Idempotent comment reconciliation plan for a PR's bot-authored ``afd-findings-part`` set."""

    updates: tuple[tuple[int, str], ...]
    creates: tuple[str, ...]
    deletes: tuple[int, ...]
    kept_ids: tuple[int, ...]

    @property
    def write_count(self) -> int:
        return len(self.updates) + len(self.creates) + len(self.deletes)


def plan_part_comment_sync(
    comments: Sequence[dict[str, Any]],
    desired_parts: Sequence[str],
    bot_login: str,
) -> PartSyncPlan:
    """Plan minimal updates, creates, and deletes to converge bot part comments to
    ``desired_parts``.

    Only comments authored by ``bot_login`` whose body is a standalone ``afd-findings-part`` block
    are touched. Reusing existing comment slots in order preserves chronological ordering, avoids
    comment churn on replacement, self-heals duplicate part comments, and makes partial retries
    strictly idempotent.
    """
    existing = [
        comment
        for comment in comments
        if comment.get("author") == bot_login
        and is_review_part_comment(str(comment.get("body") or ""))
    ]
    updates: list[tuple[int, str]] = []
    creates: list[str] = []
    deletes: list[int] = []
    kept_ids: list[int] = []
    for index, desired in enumerate(desired_parts):
        if index < len(existing):
            comment_id = int(existing[index]["id"])
            kept_ids.append(comment_id)
            if existing[index].get("body") != desired:
                updates.append((comment_id, desired))
        else:
            creates.append(desired)
    for extra in existing[len(desired_parts) :]:
        deletes.append(int(extra["id"]))
    return PartSyncPlan(
        updates=tuple(updates),
        creates=tuple(creates),
        deletes=tuple(deletes),
        kept_ids=tuple(kept_ids),
    )


def apply_part_comment_sync(
    comments: list[dict[str, Any]],
    desired_parts: Sequence[str],
    bot_login: str,
    pr: int,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Apply ``plan_part_comment_sync`` to an in-memory PR comment list (for fixtures/tests)."""
    plan = plan_part_comment_sync(comments, desired_parts, bot_login)
    by_id = {c["id"]: c for c in comments if "id" in c}
    for cid, body in plan.updates:
        by_id[cid]["body"] = body
    next_id = max((int(c.get("id", 0)) for c in comments), default=100)
    created_ids: list[int] = []
    for body in plan.creates:
        next_id += 1
        comments.append({"id": next_id, "author": bot_login, "body": body})
        created_ids.append(next_id)
    drop = set(plan.deletes)
    updated_comments = [c for c in comments if c.get("id") not in drop] if drop else comments
    return updated_comments, {
        "number": pr,
        "author": bot_login,
        "parts": len(desired_parts),
        "created": len(plan.creates),
        "updated": len(plan.updates),
        "deleted": len(plan.deletes),
        "changed": plan.write_count > 0,
        "commentIds": [*plan.kept_ids, *created_ids],
    }


def read_body_check_args(args: Sequence[str]) -> tuple[str, list[str]]:
    """Read ``--body-file`` (or fallback ``.md``) and ``--part-file`` files from argv."""
    body, parts, idx = "", [], 0
    while idx < len(args):
        arg = args[idx]
        if arg == "--part-file" and idx + 1 < len(args):
            if os.path.isfile(args[idx + 1]):
                with open(args[idx + 1], encoding="utf-8", newline="") as file:
                    parts.append(file.read())
            idx += 2
            continue
        if arg.endswith(".md") and os.path.isfile(arg):
            with open(arg, encoding="utf-8", newline="") as file:
                body = file.read()
        idx += 1
    return body, parts


def parts_placeholder_body(branch: str, count: int) -> str:
    """Fail-closed draft PR placeholder body while review parts are posted.

    Includes a ``## Review`` section without an ``afd-findings`` block so ``findings.mjs
    check-body`` refuses it if ``ci-ok`` runs on ``opened`` before finalization.
    """
    return (
        f"Opening pull request for `{branch}`; posting {count} review findings "
        "part(s) before publishing the final body.\n\n## Review\n\n"
        "Review findings parts are being uploaded; final review block pending."
    )


def resolve_entry_review_parts(
    entry: dict[str, Any],
    cell: dict[str, Any],
    read_file: Callable[[str, str], str | None],
) -> tuple[list[str], str | None]:
    """Resolve ordered ``afd-findings-part`` comment texts for a lane entry, or an error."""
    for source in (entry.get("bodyParts"), cell.get("bodyParts")):
        if source is None:
            continue
        if not isinstance(source, list) or any(not isinstance(item, str) for item in source):
            return [], "review parts metadata is malformed"
        return list(source), None
    part_files = entry.get("partFiles") or cell.get("partFiles")
    if part_files:
        if not isinstance(part_files, list) or any(
            not isinstance(path, str) for path in part_files
        ):
            return [], "partFiles metadata is malformed"
        worktree = cell.get("worktree")
        if not isinstance(worktree, str) or not worktree:
            return [], "review part files named, but cell has no worktree to read them from"
        return read_part_files(read_file, worktree, part_files)
    return [], None


def _schema_accepts_boolean(prop: Any) -> bool:
    if not isinstance(prop, dict):
        return False
    if prop.get("type") == "boolean":
        return True
    any_of = prop.get("anyOf")
    return isinstance(any_of, list) and any(
        isinstance(item, dict) and item.get("type") == "boolean" for item in any_of
    )


def missing_review_parts_capabilities_from_catalog(catalog: dict[str, Any]) -> tuple[str, ...]:
    """Return missing multipart-review gateway capabilities from a ``/<route>/catalog`` payload.

    Requires ``pr-open`` to accept a boolean ``draft`` input and ``pr-review-parts`` to be
    registered (with ``repo``, ``number`` and ``parts`` inputs when ``input_schema`` is given).
    """
    commands = catalog.get("commands")
    if not isinstance(commands, list):
        raise ValueError("Gateway catalog response did not list commands")
    by_name = {
        row["name"]: row
        for row in commands
        if isinstance(row, dict) and isinstance(row.get("name"), str)
    }
    missing: list[str] = []
    pr_open = by_name.get("pr-open")
    pr_open_schema = pr_open.get("input_schema") if isinstance(pr_open, dict) else None
    pr_open_props = pr_open_schema.get("properties") if isinstance(pr_open_schema, dict) else None
    if not isinstance(pr_open_props, dict) or not _schema_accepts_boolean(
        pr_open_props.get("draft")
    ):
        missing.append("draft")
    pr_parts = by_name.get("pr-review-parts")
    if not isinstance(pr_parts, dict):
        missing.append("pr-review-parts")
    else:
        parts_schema = pr_parts.get("input_schema")
        parts_props = parts_schema.get("properties") if isinstance(parts_schema, dict) else None
        if isinstance(parts_props, dict) and not {"repo", "number", "parts"}.issubset(parts_props):
            missing.append("pr-review-parts")
    return tuple(missing)


def check_gateway_review_parts_support(lane: Any, entry: dict[str, Any]) -> bool:
    """Refuse only ``entry`` (never pause the lane) if the gateway lacks ``draft`` or
    ``pr-review-parts``. Raises ``LaneTrouble`` only on an actual gateway/transport outage."""
    from botcore_factory.lane_base import LaneTrouble
    from botcore_factory.world import WorldError

    branch = entry["branch"]
    try:
        missing = tuple(lane.world.github.missing_review_parts_capabilities())
    except WorldError as exc:
        raise LaneTrouble(
            f"Checking gateway multipart review capabilities for {branch} failed: {exc}"
        ) from exc
    if not missing:
        return True
    listed = ", ".join(missing)
    lane.eject(
        entry,
        "pr-failed",
        f"Factory gateway does not support multipart review capabilities ({listed}); "
        "upgrade the factory gateway before delivering a multi-part review through the lane",
    )
    return False


def sync_entry_review_parts(
    lane: Any,
    entry: dict[str, Any],
    cell: dict[str, Any],
    pr: int,
    parts: Sequence[str],
) -> bool:
    """Reconcile bot-authored review part comments on ``pr`` with pre-write persistence."""
    from botcore_factory.lane_base import PR_REFUSED, LaneTrouble
    from botcore_factory.world import WorldError

    targets = (entry, cell) if cell else (entry,)
    if parts:
        # Record before writing so a partial/lost-reply sync still triggers cleanup on repair.
        for target in targets:
            target["hadReviewParts"] = True
    try:
        result = lane.world.github.sync_pr_review_parts(pr, parts)
    except WorldError as exc:
        msg = str(exc)
        if (
            PR_REFUSED.search(msg)
            or "RESERVED_MARKER" in msg
            or "VALIDATION_ERROR" in msg
            or "COMMAND_NOT_FOUND" in msg
        ):
            lane.eject(entry, "pr-failed", msg)
            return False
        raise LaneTrouble(
            f"Syncing review parts on PR {pr} for {entry['branch']} failed: {exc}"
        ) from exc
    if not parts:
        for target in targets:
            target.pop("hadReviewParts", None)
    if parts or (isinstance(result, dict) and result.get("deleted")):
        lane.actions.append(f"synced {len(parts)} review part(s) on PR {pr}")
    return True
