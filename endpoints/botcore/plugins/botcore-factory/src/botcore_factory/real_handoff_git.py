"""Git ref transport and worktree sync methods for Phase 3 remote cell handoff.

Mixed into ``CliGit`` in ``real_world.py`` to keep ``real_world.py`` focused on core git
operations and under the file-size threshold.
"""

from __future__ import annotations

import contextlib
import json
import os
from pathlib import Path
from typing import Any

from botcore_factory.real_run import Run, parse_json
from botcore_factory.world import SyncResult, WorldError


class HandoffGitMixin:
    """Origin ref transport (status, inbox, host JSON refs), worktree sync, and review records."""

    run: Run

    def head(self, worktree: str) -> str:
        raise NotImplementedError

    def uncommitted(self, worktree: str) -> list[str]:
        raise NotImplementedError

    def _publish_json_ref(
        self, ref: str, filename: str, message: str, payload: dict[str, Any]
    ) -> None:
        """Write a one-file JSON commit to ``ref`` on origin without touching any checkout."""
        body = json.dumps(payload, indent=2, sort_keys=True) + "\n"
        blob = self.run(["git", "hash-object", "-w", "--stdin"], body).strip()
        tree = self.run(["git", "mktree"], f"100644 blob {blob}\t{filename}\n").strip()
        commit = self.run(
            [
                "git",
                "-c",
                "user.name=botcore-factory",
                "-c",
                "user.email=factory@localhost",
                "commit-tree",
                tree,
                "-m",
                message,
            ]
        ).strip()
        self.run(["git", "push", "--force", "--quiet", "origin", f"{commit}:{ref}"])

    def publish_handoff_status(self, payload: dict[str, Any]) -> None:
        self._publish_json_ref(
            "refs/factory/handoff/status",
            "status.json",
            "Factory handoff status",
            payload,
        )

    def read_handoff_status(self) -> dict[str, Any] | None:
        ref = "refs/factory/handoff/status"
        if not self.run(["git", "ls-remote", "origin", ref]).strip():
            return None
        self.run(["git", "fetch", "--quiet", "--no-tags", "origin", f"+{ref}:{ref}"])
        data = parse_json(self.run(["git", "show", f"{ref}:status.json"]), f"git show {ref}")
        return data if isinstance(data, dict) else None

    def publish_inbox(self, branch: str, payload: dict[str, Any]) -> None:
        self._publish_json_ref(
            f"refs/factory/inbox/{branch}",
            "handoff.json",
            f"Handoff {branch}",
            payload,
        )

    def inbox_items(self) -> list[dict[str, Any]]:
        if not self.run(["git", "ls-remote", "origin", "refs/factory/inbox/*"]).strip():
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
        for ref in refs.split():
            ref_branch = ref.removeprefix("refs/factory/inbox/")
            try:
                raw = parse_json(
                    self.run(["git", "show", f"{ref}:handoff.json"]), f"git show {ref}"
                )
            except WorldError as exc:
                items.append({"_refBranch": ref_branch, "_corrupt": True, "_error": str(exc)})
                continue
            if isinstance(raw, dict):
                items.append({**raw, "_refBranch": ref_branch})
            else:
                items.append(
                    {"_refBranch": ref_branch, "_corrupt": True, "_error": "not an object"}
                )
        return items

    def delete_inbox(self, branch: str, expected_head: str | None = None) -> None:
        ref = f"refs/factory/inbox/{branch}"
        listed = self.run(["git", "ls-remote", "origin", ref]).strip()
        if not listed:
            self.run(["git", "update-ref", "-d", ref], check=False)
            return
        remote_commit = listed.splitlines()[0].split("\t", 1)[0]
        if expected_head is not None:
            self.run(["git", "fetch", "--quiet", "--no-tags", "origin", f"+{ref}:{ref}"])
            try:
                raw = parse_json(
                    self.run(["git", "show", f"{ref}:handoff.json"]), f"git show {ref}"
                )
            except WorldError:
                raw = None
            if isinstance(raw, dict) and raw.get("head") != expected_head:
                return
            try:
                self.run(
                    [
                        "git",
                        "push",
                        "--quiet",
                        f"--force-with-lease={ref}:{remote_commit}",
                        "origin",
                        f":{ref}",
                    ]
                )
            except WorldError as exc:
                text = str(exc).lower()
                if any(
                    marker in text
                    for marker in ("stale info", "rejected", "non-fast-forward", "failed to push")
                ):
                    return
                raise
        else:
            with contextlib.suppress(WorldError):
                self.run(["git", "push", "--quiet", "origin", f":{ref}"])
        self.run(["git", "update-ref", "-d", ref], check=False)

    def sync_worktree(self, worktree: str, branch: str) -> SyncResult:
        """Fetch the lane's copy of ``branch`` into ``worktree`` without losing local edits."""
        lane_ref = f"refs/factory/lane/{branch}"
        source_ref: str | None = None
        for candidate in (f"refs/heads/{branch}", f"refs/factory/queue/{branch}"):
            if self.run(["git", "-C", worktree, "ls-remote", "origin", candidate]).strip():
                source_ref = candidate
                break
        if source_ref is None:
            local_head = self.head(worktree)
            return SyncResult(
                head=local_head, worktree_head=local_head, fast_forwarded=False, lane_ref=None
            )
        self.run(
            [
                "git",
                "-C",
                worktree,
                "fetch",
                "--quiet",
                "--no-tags",
                "origin",
                f"+{source_ref}:{lane_ref}",
            ]
        )
        fetched = self.run(["git", "-C", worktree, "rev-parse", lane_ref]).strip()
        fast_forwarded = False
        if not self.uncommitted(worktree):
            # Fast-forward cleanly when possible; otherwise keep refs/factory/lane/<branch>.
            try:
                self.run(["git", "-C", worktree, "merge", "--ff-only", "--quiet", fetched])
                fast_forwarded = True
            except WorldError:
                fast_forwarded = False
        worktree_head = self.head(worktree)
        return SyncResult(
            head=fetched,
            worktree_head=worktree_head,
            fast_forwarded=fast_forwarded and worktree_head == fetched,
            lane_ref=lane_ref,
        )

    def read_review_record(self, worktree: str) -> str | None:
        raw_path = self.run(
            [
                "git",
                "-C",
                worktree,
                "rev-parse",
                "--path-format=absolute",
                "--git-path",
                "afd-review-record.json",
            ]
        ).strip()
        target = Path(raw_path)
        if not target.is_file():
            return None
        try:
            return target.read_text(encoding="utf-8")
        except OSError:
            return None

    def write_review_record(self, worktree: str, content: str) -> None:
        raw_path = self.run(
            [
                "git",
                "-C",
                worktree,
                "rev-parse",
                "--path-format=absolute",
                "--git-path",
                "afd-review-record.json",
            ]
        ).strip()
        target = Path(raw_path)
        tmp = target.with_name(f"{target.name}.{os.getpid()}.tmp")
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            tmp.write_text(content, encoding="utf-8")
            tmp.replace(target)
        except OSError as exc:
            with contextlib.suppress(OSError):
                tmp.unlink()
            raise WorldError(f"Writing review record to {target} failed: {exc}") from exc
