"""Zero-SSH git-ref hand-off transport mixin for ``CliGit``.

Keeps ``refs/factory/inbox/*`` and ``refs/factory/handoff/*`` plumbing out of ``real_world.py``.
"""

from __future__ import annotations

import json
import os
import re
from collections.abc import Sequence
from pathlib import Path
from typing import TYPE_CHECKING, Any

from botcore_factory.real_run import Run
from botcore_factory.review_parts import MAX_REVIEW_PARTS, PART_FILENAME_RE
from botcore_factory.world import GatewayError, WorldError

_COMMIT_SHA = re.compile(r"^[0-9a-fA-F]{7,64}$")


def _truncate_utf8(text: str, limit: int, *, tail: bool = False) -> str:
    raw = text.encode("utf-8", errors="replace")
    if len(raw) <= limit:
        return text
    sliced = raw[-limit:] if tail else raw[:limit]
    return sliced.decode("utf-8", errors="ignore")


def _parse_json_object(raw: str, label: str) -> dict[str, Any]:
    try:
        parsed = json.loads(raw)
    except ValueError as exc:
        raise WorldError(f"{label} returned invalid JSON: {exc}") from exc
    if not isinstance(parsed, dict):
        raise WorldError(f"{label} returned a non-object JSON value")
    return parsed


class HandoffGitMixin:
    """Git plumbing for remote hand-off refs and worktree git-dir files."""

    run: Run
    target: str
    _base_branch: str
    _IDENTITY: tuple[str, ...]

    if TYPE_CHECKING:
        from botcore_factory.real_gateway import GatewayBridge

        _gateway: GatewayBridge

        def _repo(self, worktree: str) -> str: ...

        def push_queue_ref(self, worktree: str, branch: str, head: str) -> None: ...

        def _has_commit(self, worktree: str, sha: str) -> bool: ...

    @staticmethod
    def _validate_sha(head: str) -> str:
        if not head or not _COMMIT_SHA.fullmatch(head):
            raise WorldError(f"Invalid commit SHA: {head!r}")
        return head

    @staticmethod
    def _validate_git_filename(name: str) -> str:
        if not name or name.startswith((".", "-")) or ".." in name:
            raise WorldError(f"Invalid git directory file name: {name!r}")
        if not re.fullmatch(r"[A-Za-z0-9._-]+", name):
            raise WorldError(f"Invalid git directory file name: {name!r}")
        return name

    def read_git_file(self, worktree: str, name: str) -> str | None:
        safe = self._validate_git_filename(name)
        raw_path = self.run(
            ["git", "-C", worktree, "rev-parse", "--path-format=absolute", "--git-path", safe]
        ).strip()
        try:
            return Path(raw_path).read_text(encoding="utf-8")
        except OSError:
            return None

    def write_git_file(self, worktree: str, name: str, content: str) -> None:
        safe = self._validate_git_filename(name)
        raw_path = self.run(
            ["git", "-C", worktree, "rev-parse", "--path-format=absolute", "--git-path", safe]
        ).strip()
        target = Path(raw_path)
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            tmp = target.with_name(f"{target.name}.{os.getpid()}.tmp")
            tmp.write_text(content, encoding="utf-8")
            os.replace(tmp, target)
        except OSError as exc:
            raise WorldError(f"Cannot write git file {safe} in {worktree}: {exc}") from exc

    @staticmethod
    def _validate_ref_part(value: str, *, allow_slash: bool = False) -> str:
        """Validate a git ref suffix against traversal, lock segments and flag injection."""
        if not value or value.startswith(("-", ".", "/")) or value.endswith((".", "/")):
            raise WorldError(f"Invalid factory ref component: {value!r}")
        if ".." in value or "@{" in value or "//" in value or "\\" in value:
            raise WorldError(f"Invalid factory ref component: {value!r}")
        if not allow_slash and "/" in value:
            raise WorldError(f"Invalid factory ref component: {value!r}")
        if re.search(r"[\x00-\x20\x7f~^:?*\[]", value):
            raise WorldError(f"Invalid factory ref component: {value!r}")
        for segment in value.split("/"):
            if (
                not segment
                or segment.startswith(".")
                or segment.endswith(".")
                or segment.endswith(".lock")
            ):
                raise WorldError(f"Invalid factory ref component: {value!r}")
        return value

    def _delete_remote_ref(self, ref: str) -> None:
        self._gateway.call("ref-delete", {"repo": self._repo(self.target), "ref": ref})
        self.run(["git", "update-ref", "-d", ref], None, False)

    def push_handoff_inbox(
        self,
        worktree: str,
        request_id: str,
        branch: str,
        head: str,
        payload: dict[str, Any],
        *,
        body_parts: Sequence[str] = (),
    ) -> None:
        safe_id = self._validate_ref_part(request_id, allow_slash=False)
        safe_branch = self._validate_ref_part(branch, allow_slash=True)
        safe_head = self._validate_sha(head)
        # Push the commit first so the lane host never reads an inbox entry whose head is missing.
        self.push_queue_ref(worktree, safe_branch, safe_head)
        files: dict[str, str] = {
            "request.json": json.dumps(payload, indent=2, sort_keys=True) + "\n"
        }
        for index, part_text in enumerate(body_parts, 1):
            files[f"part-{index}.md"] = part_text
        self._gateway.call(
            "ref-publish",
            {
                "repo": self._repo(worktree),
                "ref": f"refs/factory/inbox/{safe_id}",
                "files": files,
                "message": f"Handoff request {safe_id}",
            },
        )

    def _read_inbox_parts(self, ref: str, raw: dict[str, Any]) -> list[str] | None:
        """Read ordered ``part-1.md..part-N.md`` files from ``ref``, validating completeness."""
        tree_files = [
            name.strip()
            for name in self.run(["git", "ls-tree", "--name-only", ref]).splitlines()
            if name.strip()
        ]
        part_entries: dict[int, str] = {}
        for name in tree_files:
            if name == "request.json":
                continue
            matched = PART_FILENAME_RE.fullmatch(name)
            if not matched:
                raise WorldError(f"unexpected file {name!r} in {ref}")
            part_entries[int(matched.group(1))] = name
        declared = raw.get("reviewPartsCount")
        if declared is not None and (
            type(declared) is not int or declared < 0 or declared > MAX_REVIEW_PARTS
        ):
            raise WorldError(f"invalid reviewPartsCount {declared!r} in {ref}")
        expected_count = declared if declared is not None else len(part_entries)
        if expected_count == 0 and not part_entries:
            return None
        if expected_count > MAX_REVIEW_PARTS:
            raise WorldError(f"too many review parts ({expected_count}) in {ref}")
        if sorted(part_entries) != list(range(1, expected_count + 1)):
            raise WorldError(
                f"incomplete review parts in {ref}: declared {expected_count}, "
                f"found {sorted(part_entries.values())}"
            )
        return [
            self.run(["git", "show", f"{ref}:part-{index}.md"])
            for index in range(1, expected_count + 1)
        ]

    def handoff_inbox(self) -> list[dict[str, Any]]:
        listed = self.run(["git", "ls-remote", "origin", "refs/factory/inbox/*"]).strip()
        if not listed:
            return []
        self.run(
            [
                "git",
                "fetch",
                "--quiet",
                "--no-tags",
                "--prune",
                "origin",
                "+refs/factory/inbox/*:refs/factory/inbox/*",
            ]
        )
        refs = self.run(["git", "for-each-ref", "--format=%(refname)", "refs/factory/inbox"])
        items: list[dict[str, Any]] = []
        for ref in sorted(refs.split()):
            ref_id = ref.removeprefix("refs/factory/inbox/")
            try:
                raw = _parse_json_object(
                    self.run(["git", "show", f"{ref}:request.json"]), f"git show {ref}"
                )
                if "bodyParts" in raw:
                    raise WorldError(
                        f"request.json in {ref} must not carry inline bodyParts; "
                        "store review parts in part-<k>.md files"
                    )
                parts = self._read_inbox_parts(ref, raw)
            except WorldError as exc:
                items.append({"id": ref_id, "_malformed": str(exc)})
                continue
            # Ref name is authoritative so a payload cannot spoof or hide its own ref id.
            raw["id"] = ref_id
            if parts is not None:
                raw["bodyParts"] = parts
            items.append(raw)
        return items

    def delete_handoff_inbox(self, request_id: str) -> None:
        # Allow slash segments so a malformed nested ref under refs/factory/inbox/ can be cleaned.
        safe_id = self._validate_ref_part(request_id, allow_slash=True)
        self._delete_remote_ref(f"refs/factory/inbox/{safe_id}")

    def publish_handoff_status(self, snapshot: dict[str, Any]) -> None:
        body = json.dumps(snapshot, indent=2, sort_keys=True) + "\n"
        self._gateway.call(
            "ref-publish",
            {
                "repo": self._repo(self.target),
                "ref": "refs/factory/handoff/status",
                "files": {"status.json": body},
                "message": "Factory handoff status",
            },
        )

    def handoff_status(self) -> dict[str, Any] | None:
        ref = "refs/factory/handoff/status"
        listed = self.run(["git", "ls-remote", "origin", ref]).strip()
        if not listed:
            return None
        remote_sha = listed.split()[0]
        local_sha = self.run(["git", "rev-parse", "--verify", ref], None, False).strip()
        if local_sha != remote_sha:
            self.run(["git", "fetch", "--quiet", "--no-tags", "origin", f"+{ref}:{ref}"])
        return _parse_json_object(
            self.run(["git", "show", f"{ref}:status.json"]), f"git show {ref}"
        )

    def publish_handoff_ejection(
        self,
        branch: str,
        head: str,
        payload: dict[str, Any],
        log_text: str,
        slot_path: str | None = None,
    ) -> None:
        safe_branch = self._validate_ref_part(branch, allow_slash=True)
        safe_head = self._validate_sha(head) if head else ""
        branch_ref = f"refs/factory/handoff/branches/{safe_branch}"
        if slot_path and safe_head and self._has_commit(slot_path, safe_head):
            self._gateway.push_bundle(
                self.run,
                slot_path,
                self._repo(slot_path),
                branch_ref,
                safe_head,
                base=self._base_branch,
            )
        else:
            # Remove any earlier attempt's branch commit so sync never fetches a stale head.
            self._delete_remote_ref(branch_ref)
        base_payload = {**payload, "laneHead": safe_head}
        raw_detail = str(base_payload.get("detail", ""))
        empty_payload = {**base_payload, "detail": ""}
        candidates: list[tuple[str, str]] = [
            *(
                (
                    json.dumps(candidate_payload, indent=2, sort_keys=True) + "\n",
                    candidate_log,
                )
                for candidate_payload, candidate_log in (
                    (base_payload, log_text),
                    *(
                        (base_payload, _truncate_utf8(log_text, limit, tail=True))
                        for limit in (48 * 1024, 16 * 1024, 4 * 1024)
                    ),
                    ({**base_payload, "detail": _truncate_utf8(raw_detail, 2048)}, ""),
                    ({**base_payload, "detail": _truncate_utf8(raw_detail, 256)}, ""),
                    (empty_payload, ""),
                )
            ),
            # Compact UTF-8 JSON without trailing newline so the ejection still publishes at the
            # tightest bodyMaxBytes that fits its required fields.
            (
                json.dumps(
                    empty_payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False
                ),
                "",
            ),
        ]
        seen: set[tuple[str, str]] = set()
        last_error: GatewayError | None = None
        for meta, candidate_log in candidates:
            key = (meta, candidate_log)
            if key in seen:
                continue
            seen.add(key)
            try:
                self._gateway.call(
                    "ref-publish",
                    {
                        "repo": self._repo(self.target),
                        "ref": f"refs/factory/handoff/ejected/{safe_branch}",
                        "files": {"ejection.json": meta, "attempt.log": candidate_log},
                        "message": f"Handoff ejection for {safe_branch}",
                    },
                )
                return
            except GatewayError as exc:
                if exc.code != "BODY_TOO_LARGE":
                    raise
                last_error = exc
        if last_error is not None:
            raise last_error

    def delete_handoff_ejection(self, branch: str) -> None:
        safe_branch = self._validate_ref_part(branch, allow_slash=True)
        self._delete_remote_ref(f"refs/factory/handoff/ejected/{safe_branch}")
        self._delete_remote_ref(f"refs/factory/handoff/branches/{safe_branch}")

    def fetch_handoff_sync(self, worktree: str, branch: str) -> dict[str, Any] | None:
        safe_branch = self._validate_ref_part(branch, allow_slash=True)
        ejected_ref = f"refs/factory/handoff/ejected/{safe_branch}"
        if not self.run(["git", "-C", worktree, "ls-remote", "origin", ejected_ref]).strip():
            return None
        self.run(
            [
                "git",
                "-C",
                worktree,
                "fetch",
                "--quiet",
                "--no-tags",
                "origin",
                f"+{ejected_ref}:{ejected_ref}",
            ]
        )
        meta = _parse_json_object(
            self.run(["git", "-C", worktree, "show", f"{ejected_ref}:ejection.json"]),
            f"git show {ejected_ref}:ejection.json",
        )
        log_text = self.run(
            ["git", "-C", worktree, "show", f"{ejected_ref}:attempt.log"], None, False
        )
        lane_ref = f"refs/factory/lane/{safe_branch}"
        fetched_ref: str | None = None
        for source in (
            f"refs/factory/handoff/branches/{safe_branch}",
            f"refs/factory/queue/{safe_branch}",
        ):
            if self.run(["git", "-C", worktree, "ls-remote", "origin", source]).strip():
                self.run(
                    [
                        "git",
                        "-C",
                        worktree,
                        "fetch",
                        "--quiet",
                        "--no-tags",
                        "origin",
                        f"+{source}:{lane_ref}",
                    ]
                )
                fetched_ref = lane_ref
                meta["laneHead"] = self.run(["git", "-C", worktree, "rev-parse", lane_ref]).strip()
                break
        return {**meta, "logText": log_text, **({"laneRef": fetched_ref} if fetched_ref else {})}
