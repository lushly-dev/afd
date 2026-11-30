"""Zero-SSH git-ref hand-off transport mixin for ``CliGit``.

Keeps ``refs/factory/inbox/*`` and ``refs/factory/handoff/*`` plumbing out of ``real_world.py``.
"""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import TYPE_CHECKING, Any

from botcore_factory.real_run import Run
from botcore_factory.world import WorldError

_COMMIT_SHA = re.compile(r"^[0-9a-fA-F]{7,64}$")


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
    _IDENTITY: tuple[str, ...]

    if TYPE_CHECKING:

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

    def _commit_files(self, files: dict[str, str], message: str, *, cwd: str | None = None) -> str:
        """Build a root commit containing ``files`` without touching any working tree."""
        prefix = ["git", "-C", cwd] if cwd else ["git"]
        entries: list[str] = []
        for name, content in sorted(files.items()):
            blob = self.run([*prefix, "hash-object", "-w", "--stdin"], content).strip()
            entries.append(f"100644 blob {blob}\t{name}\n")
        tree = self.run([*prefix, "mktree"], "".join(entries)).strip()
        return self.run([*prefix, *self._IDENTITY, "commit-tree", tree, "-m", message]).strip()

    def _delete_remote_ref(self, ref: str) -> None:
        if self.run(["git", "ls-remote", "origin", ref]).strip():
            self.run(["git", "push", "--quiet", "origin", f":{ref}"])
        self.run(["git", "update-ref", "-d", ref], None, False)

    def push_handoff_inbox(
        self,
        worktree: str,
        request_id: str,
        branch: str,
        head: str,
        payload: dict[str, Any],
    ) -> None:
        safe_id = self._validate_ref_part(request_id, allow_slash=False)
        safe_branch = self._validate_ref_part(branch, allow_slash=True)
        safe_head = self._validate_sha(head)
        # Push the commit first so the lane host never reads an inbox entry whose head is missing.
        self.push_queue_ref(worktree, safe_branch, safe_head)
        body = json.dumps(payload, indent=2, sort_keys=True) + "\n"
        commit = self._commit_files(
            {"request.json": body}, f"Handoff request {safe_id}", cwd=worktree
        )
        self.run(
            [
                "git",
                "-C",
                worktree,
                "push",
                "--force",
                "--quiet",
                "origin",
                f"{commit}:refs/factory/inbox/{safe_id}",
            ]
        )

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
            except WorldError as exc:
                items.append({"id": ref_id, "_malformed": str(exc)})
                continue
            # Ref name is authoritative so a payload cannot spoof or hide its own ref id.
            raw["id"] = ref_id
            items.append(raw)
        return items

    def delete_handoff_inbox(self, request_id: str) -> None:
        # Allow slash segments so a malformed nested ref under refs/factory/inbox/ can be cleaned.
        safe_id = self._validate_ref_part(request_id, allow_slash=True)
        self._delete_remote_ref(f"refs/factory/inbox/{safe_id}")

    def publish_handoff_status(self, snapshot: dict[str, Any]) -> None:
        body = json.dumps(snapshot, indent=2, sort_keys=True) + "\n"
        commit = self._commit_files({"status.json": body}, "Factory handoff status")
        self.run(
            [
                "git",
                "push",
                "--force",
                "--quiet",
                "origin",
                f"{commit}:refs/factory/handoff/status",
            ]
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
            self.run(
                [
                    "git",
                    "-C",
                    slot_path,
                    "push",
                    "--force",
                    "--quiet",
                    "origin",
                    f"{safe_head}:{branch_ref}",
                ]
            )
        else:
            # Remove any earlier attempt's branch commit so sync never fetches a stale head.
            self._delete_remote_ref(branch_ref)
        meta = json.dumps({**payload, "laneHead": safe_head}, indent=2, sort_keys=True) + "\n"
        commit = self._commit_files(
            {"ejection.json": meta, "attempt.log": log_text},
            f"Handoff ejection for {safe_branch}",
        )
        self.run(
            [
                "git",
                "push",
                "--force",
                "--quiet",
                "origin",
                f"{commit}:refs/factory/handoff/ejected/{safe_branch}",
            ]
        )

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
