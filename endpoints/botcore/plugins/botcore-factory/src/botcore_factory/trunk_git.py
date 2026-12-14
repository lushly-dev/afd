"""Bare-repository git operations for the Local Trunk landing path.

``BareTrunk`` implements ``world.Trunk`` against a real bare git repository with no checkout:
- ``git merge-tree --write-tree --name-only --no-messages`` merges a branch onto the tip of
  ``main`` directly in the bare object database and names conflicting paths on exit 1;
- ``git commit-tree`` folds the branch's own non-merge commits into one commit authored by the
  owner (stripping ``Co-authored-by:``, rewriting closing keywords to plain references so
  mirroring never closes an issue before the full suite passes, and appending ``Change:`` and
  ``Factory-session:`` trailers);
- ``git update-ref <ref> <new> <old>`` atomically advances ``main`` only if it still points to
  the tip the candidate was built on; on a lost compare-and-swap (moved ref or transient ref
  lock), ``land_candidate`` rebuilds the candidate on the new tip and retries.
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import shutil
import threading
import time
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path

from botcore_factory.lock import (
    WRITING_GRACE_SECONDS,
    LockSnapshot,
    read_lock_snapshot,
    replace_stale_lock,
    unlink_if_unchanged,
    write_exclusive_lock,
)
from botcore_factory.real_run import diagnostics, run_process
from botcore_factory.real_system import OsProcesses
from botcore_factory.squash import (
    clean_message,
    fold_message,
    found_by_refusal,
    rewrite_closing_keywords,
    split_trailers,
    with_sessions,
)
from botcore_factory.world import CandidateOutcome, CasOutcome, MergeOutcome, Trunk, WorldError

#: The ref recording the last commit of ``main`` the full suite passed.
GREEN_REF = "refs/factory/green"
#: Trailer naming the change id on a landed commit.
CHANGE_TRAILER = "Change"
#: Maximum CAS lock-contention retries before reporting the current ref.
_LOCK_RETRIES = 10
_LOCK_SLEEP_SECONDS = 0.015
#: Seconds to wait for a per-slot worktree lock before raising ``WorldError``.
_SLOT_LOCK_TIMEOUT_SECONDS = 30.0
_THREAD_SLOT_LOCKS_GUARD = threading.Lock()
_THREAD_SLOT_LOCKS: dict[Path, threading.Lock] = {}


def _thread_slot_lock(path: Path) -> threading.Lock:
    with _THREAD_SLOT_LOCKS_GUARD:
        lock = _THREAD_SLOT_LOCKS.get(path)
        if lock is None:
            lock = threading.Lock()
            _THREAD_SLOT_LOCKS[path] = lock
        return lock


_CAS_MISMATCH = re.compile(
    r"is at [0-9a-f]+ but expected [0-9a-f]+|cannot lock ref|Unable to create .+\.lock",
    re.IGNORECASE,
)
_LOCK_CONTENTION = re.compile(r"Unable to create .+\.lock|File exists", re.IGNORECASE)
_REF_MISSING = re.compile(
    r"Needed a single revision|unknown revision|not a valid object", re.IGNORECASE
)


def with_change_trailers(
    message: str, change: str, issues: Sequence[int] = (), sessions: Sequence[str] = ()
) -> str:
    """Attach ``Change:``, plain issue references (if absent) and ``Factory-session:`` trailers."""
    rewritten = rewrite_closing_keywords(message)
    text, trailers = split_trailers(rewritten)
    seen = {
        t.partition(":")[0].strip().lower() + ": " + t.partition(":")[2].strip() for t in trailers
    }

    def add_trailer(line: str) -> None:
        key = line.partition(":")[0].strip().lower() + ": " + line.partition(":")[2].strip()
        if key not in seen:
            seen.add(key)
            trailers.append(line)

    if change.strip():
        add_trailer(f"{CHANGE_TRAILER}: {change.strip()}")
    for number in issues:
        if not re.search(rf"(?<!\w)#{number}\b", rewritten):
            add_trailer(f"Refs: #{number}")
    combined = clean_message(text + ("\n\n" + "\n".join(trailers) if trailers else ""))
    return with_sessions(combined, sessions) if sessions else combined


@dataclass(frozen=True)
class LandOutcome:
    """Result of ``land_candidate``: landed commit, or why it stopped."""

    landed: bool
    commit: str = ""
    tree: str = ""
    base: str = ""
    conflicts: tuple[str, ...] = ()
    refused: str = ""
    attempts: int = 1


class BareTrunk:
    """``world.Trunk`` backed by a local bare git repository (zero checkouts)."""

    def __init__(
        self,
        bare_dir: Path | str,
        *,
        owner_emails: Sequence[str] = (),
        enforce_found_by: bool = True,
        slots_dir: Path | str | None = None,
    ) -> None:
        self.bare_dir = Path(bare_dir).resolve()
        self.owner_emails = frozenset(e.strip().lower() for e in owner_emails if e.strip())
        self.enforce_found_by = enforce_found_by
        self._slots_dir = (
            Path(slots_dir).resolve()
            if slots_dir is not None
            else (self.bare_dir.parent / f".{self.bare_dir.name}-slots").resolve()
        )

    def _git(
        self,
        args: Sequence[str],
        *,
        stdin: str | None = None,
        env: dict[str, str] | None = None,
        cwd: str | None = None,
        git_dir: bool = True,
    ) -> tuple[int, str, str]:
        cmd = ["git", *(["--git-dir", str(self.bare_dir)] if git_dir else []), *args]
        merged = None if env is None else {**os.environ, **env}
        done = run_process(cmd, cwd=cwd or str(self.bare_dir), stdin=stdin, env=merged)
        return done.returncode, done.stdout, done.stderr

    def _git_ok(
        self,
        args: Sequence[str],
        *,
        stdin: str | None = None,
        env: dict[str, str] | None = None,
    ) -> str:
        code, stdout, stderr = self._git(args, stdin=stdin, env=env)
        if code != 0:
            detail = "\n".join(filter(None, (diagnostics(stderr), diagnostics(stdout))))
            raise WorldError(f"git {' '.join(args[:3])} failed: {detail or code}")
        return stdout

    def tip(self, ref: str = "refs/heads/main") -> str:
        return self._git_ok(["rev-parse", "--verify", f"{ref}^{{commit}}"]).strip()

    def green(self) -> str | None:
        code, stdout, stderr = self._git(["rev-parse", "--verify", f"{GREEN_REF}^{{commit}}"])
        if code == 0:
            return stdout.strip()
        if _REF_MISSING.search(stderr):
            return None
        raise WorldError(f"git rev-parse {GREEN_REF} failed: {diagnostics(stderr) or code}")

    def set_green(self, commit: str) -> None:
        commit_sha = self._git_ok(["rev-parse", "--verify", f"{commit}^{{commit}}"]).strip()
        self._git_ok(["update-ref", GREEN_REF, commit_sha])

    def commits_between(self, base: str | None, tip: str) -> list[str]:
        tip_sha = self._git_ok(["rev-parse", "--verify", f"{tip}^{{commit}}"]).strip()
        if base is None:
            return [tip_sha]
        base_sha = self._git_ok(["rev-parse", "--verify", f"{base}^{{commit}}"]).strip()
        if base_sha == tip_sha:
            return []
        anc_code, _, anc_err = self._git(["merge-base", "--is-ancestor", base_sha, tip_sha])
        if anc_code != 0:
            detail = diagnostics(anc_err) or f"exit {anc_code}"
            raise WorldError(f"green commit {base_sha} is not an ancestor of {tip_sha} ({detail})")
        out = self._git_ok(["rev-list", "--reverse", "--first-parent", f"{base_sha}..{tip_sha}"])
        return [line.strip() for line in out.splitlines() if line.strip()]

    def _bare_objects_env(self) -> dict[str, str]:
        bare_objects = str(self.bare_dir / "objects")
        existing = os.environ.get("GIT_ALTERNATE_OBJECT_DIRECTORIES", "")
        combined = f"{bare_objects}{os.pathsep}{existing}" if existing else bare_objects
        return {"GIT_ALTERNATE_OBJECT_DIRECTORIES": combined}

    def check_merge(self, head: str, base: str, *, worktree: str | None = None) -> MergeOutcome:
        """Read-only merge check with ``git merge-tree``.

        When ``worktree`` is provided (pre-accept hand-over or ``check-plan``), runs in the
        worktree with the bare repo's object store as an alternate so the bare repo is never
        polluted with unaccepted objects.
        """
        args = [
            "-c",
            "core.quotePath=false",
            "merge-tree",
            "--write-tree",
            "--name-only",
            "--no-messages",
            base,
            head,
        ]
        if worktree is not None:
            code, stdout, stderr = self._git(
                ["-C", worktree, *args],
                env=self._bare_objects_env(),
                cwd=worktree,
                git_dir=False,
            )
        else:
            code, stdout, stderr = self._git(args)
        if code == 0:
            lines = stdout.split()
            if not lines:
                raise WorldError(f"git merge-tree gave no tree for {head} onto {base}")
            return MergeOutcome(True, head=lines[0])
        if code == 1:
            lines = [line.rstrip("\r\n") for line in stdout.splitlines() if line.rstrip("\r\n")]
            if len(lines) < 2:
                raise WorldError(
                    f"git merge-tree failed for {head} onto {base}: "
                    f"{diagnostics(stderr) or diagnostics(stdout) or code}"
                )
            return MergeOutcome(False, conflicts=tuple(dict.fromkeys(lines[1:])))
        detail = "\n".join(filter(None, (diagnostics(stderr), diagnostics(stdout))))
        raise WorldError(f"git merge-tree failed for {head} onto {base}: {detail or code}")

    def changed_files(self, worktree: str, base: str) -> list[str]:
        """Paths ``worktree``'s HEAD changed since ``base`` using the bare trunk as an alternate."""
        base_sha = self._git_ok(["rev-parse", "--verify", f"{base}^{{commit}}"]).strip()
        code, stdout, stderr = self._git(
            [
                "-C",
                worktree,
                "-c",
                "core.quotePath=false",
                "diff",
                "--name-only",
                "--no-renames",
                f"{base_sha}...HEAD",
            ],
            env=self._bare_objects_env(),
            cwd=worktree,
            git_dir=False,
        )
        if code != 0:
            detail = "\n".join(filter(None, (diagnostics(stderr), diagnostics(stdout))))
            raise WorldError(f"git diff against {base_sha} failed: {detail or code}")
        return [line.rstrip("\r\n") for line in stdout.splitlines() if line.rstrip("\r\n")]

    def build_candidate(
        self,
        head: str,
        base: str,
        *,
        change: str,
        issues: Sequence[int] = (),
        sessions: Sequence[str] = (),
        worktree: str | None = None,
    ) -> CandidateOutcome:
        base_sha = self._git_ok(["rev-parse", "--verify", f"{base}^{{commit}}"]).strip()
        if worktree is not None:
            merged = self.check_merge(head, base_sha, worktree=worktree)
            if not merged.clean:
                return CandidateOutcome(False, base=base_sha, conflicts=merged.conflicts)
            return CandidateOutcome(True, commit="", tree=merged.head, base=base_sha)
        head_sha = self._git_ok(["rev-parse", "--verify", f"{head}^{{commit}}"]).strip()
        merged = self.check_merge(head_sha, base_sha)
        if not merged.clean:
            return CandidateOutcome(False, base=base_sha, conflicts=merged.conflicts)
        tree_oid = merged.head
        base_tree = self._git_ok(["rev-parse", "--verify", f"{base_sha}^{{tree}}"]).strip()
        if tree_oid == base_tree:
            return CandidateOutcome(
                False,
                base=base_sha,
                refused=(
                    f"FOLD_REFUSED: {head_sha} produces no tree change past {base_sha}; "
                    "nothing remains to land"
                ),
            )
        out = self._git_ok(
            [
                "log",
                "--reverse",
                "--no-merges",
                "-z",
                "--format=%an%x1f%ae%x1f%aI%x1f%cn%x1f%ce%x1f%B",
                f"{base_sha}..{head_sha}",
            ]
        )
        own = [entry.split("\x1f", 5) for entry in out.split("\0") if entry.strip()]
        if any(len(entry) != 6 for entry in own):
            raise WorldError(f"Could not read branch commits in {base_sha}..{head_sha}")
        if not own:
            return CandidateOutcome(
                False,
                base=base_sha,
                refused=(
                    f"FOLD_REFUSED: {head_sha} has no commit of its own past {base_sha}; "
                    "commit the branch's change before landing"
                ),
            )
        authors: dict[str, str] = {}
        for entry in own:
            authors.setdefault(entry[1].strip().lower(), f"{entry[0]} <{entry[1].strip()}>")
        if len(authors) > 1:
            return CandidateOutcome(
                False,
                base=base_sha,
                refused=(
                    f"FOLD_REFUSED: branch commits have {len(authors)} authors "
                    f"({', '.join(authors.values())}); author every commit as the owner"
                ),
            )
        author_email_lower = next(iter(authors))
        name, email, date, committer, committer_email, _ = own[-1]
        if self.owner_emails:
            if author_email_lower not in self.owner_emails:
                return CandidateOutcome(
                    False,
                    base=base_sha,
                    refused=(
                        f"FOLD_REFUSED: commit author {authors[author_email_lower]} is not an "
                        "allowed owner author for this trunk"
                    ),
                )
            if committer_email.strip().lower() not in self.owner_emails:
                return CandidateOutcome(
                    False,
                    base=base_sha,
                    refused=(
                        f"FOLD_REFUSED: committer {committer} <{committer_email.strip()}> is not "
                        "an allowed owner committer for this trunk"
                    ),
                )
        folded = fold_message([entry[5] for entry in own])
        if not folded.strip():
            return CandidateOutcome(
                False,
                base=base_sha,
                refused=(
                    "FOLD_REFUSED: branch commits fold to an empty message after removing "
                    "Co-authored-by lines; add a commit message"
                ),
            )
        message = with_change_trailers(folded, change, issues=issues, sessions=sessions)
        if self.enforce_found_by:
            refusal = found_by_refusal(message)
            if refusal:
                return CandidateOutcome(False, base=base_sha, refused=refusal)
        identity = {
            "GIT_AUTHOR_NAME": name,
            "GIT_AUTHOR_EMAIL": email,
            "GIT_AUTHOR_DATE": date,
            "GIT_COMMITTER_NAME": committer,
            "GIT_COMMITTER_EMAIL": committer_email,
        }
        candidate_sha = self._git_ok(
            ["commit-tree", tree_oid, "-p", base_sha], stdin=message, env=identity
        ).strip()
        found = (
            self._git_ok(
                ["log", "-1", "--format=%an%x1f%ae%x1f%cn%x1f%ce%x1f%P%x1f%T", candidate_sha]
            )
            .rstrip("\r\n")
            .split("\x1f", 5)
        )
        if len(found) != 6 or found[4:6] != [base_sha, tree_oid]:
            raise WorldError(
                f"Candidate {candidate_sha} does not match parent {base_sha} and tree {tree_oid}"
            )
        if found[:4] != [name, email, committer, committer_email]:
            return CandidateOutcome(
                False,
                base=base_sha,
                refused=(
                    f"FOLD_REFUSED: git would credit {found[0]} <{found[1]}> "
                    f"(committed by {found[2]} <{found[3]}>) where the branch's commits say "
                    f"{name} <{email}> (committed by {committer} <{committer_email}>)"
                ),
            )
        return CandidateOutcome(True, commit=candidate_sha, tree=tree_oid, base=base_sha)

    def build_revert_candidate(
        self,
        target_commit: str,
        base: str,
        *,
        change: str,
        reverts: str,
        reason: str = "",
    ) -> CandidateOutcome:
        """Build an owner-authored revert of ``target_commit`` on ``base`` with zero checkout."""
        base_sha = self._git_ok(["rev-parse", "--verify", f"{base}^{{commit}}"]).strip()
        target_sha = self._git_ok(["rev-parse", "--verify", f"{target_commit}^{{commit}}"]).strip()
        meta = (
            self._git_ok(["log", "-1", "--format=%P%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%s", target_sha])
            .rstrip("\r\n")
            .split("\x1f", 5)
        )
        if len(meta) != 6:
            raise WorldError(f"Could not read commit metadata for {target_sha}")
        parents, author_name, author_email, committer_name, committer_email, subject = meta
        parent_list = parents.split()
        if not parent_list:
            return CandidateOutcome(
                False,
                base=base_sha,
                refused=(
                    f"REVERT_REFUSED: cannot automatically revert root commit {target_sha}; "
                    "repair main with a forward fix instead"
                ),
            )
        parent_sha = parent_list[0]
        if self.owner_emails:
            if author_email.strip().lower() not in self.owner_emails:
                return CandidateOutcome(
                    False,
                    base=base_sha,
                    refused=(
                        f"REVERT_REFUSED: target author {author_name} <{author_email.strip()}> "
                        "is not an allowed owner author for this trunk"
                    ),
                )
            if committer_email.strip().lower() not in self.owner_emails:
                return CandidateOutcome(
                    False,
                    base=base_sha,
                    refused=(
                        f"REVERT_REFUSED: target committer {committer_name} "
                        f"<{committer_email.strip()}> is not an allowed owner committer"
                    ),
                )
        code, stdout, stderr = self._git(
            [
                "-c",
                "core.quotePath=false",
                "merge-tree",
                "--write-tree",
                f"--merge-base={target_sha}",
                "--name-only",
                "--no-messages",
                base_sha,
                parent_sha,
            ]
        )
        if code == 1:
            lines = [line.rstrip("\r\n") for line in stdout.splitlines() if line.rstrip("\r\n")]
            if len(lines) < 2:
                raise WorldError(
                    f"git merge-tree revert failed for {target_sha} onto {base_sha}: "
                    f"{diagnostics(stderr) or diagnostics(stdout) or code}"
                )
            return CandidateOutcome(False, base=base_sha, conflicts=tuple(dict.fromkeys(lines[1:])))
        if code != 0:
            detail = "\n".join(filter(None, (diagnostics(stderr), diagnostics(stdout))))
            raise WorldError(
                f"git merge-tree revert failed for {target_sha} onto {base_sha}: {detail or code}"
            )
        tree_lines = stdout.split()
        if not tree_lines:
            raise WorldError(f"git merge-tree gave no tree for revert of {target_sha}")
        tree_oid = tree_lines[0]
        base_tree = self._git_ok(["rev-parse", "--verify", f"{base_sha}^{{tree}}"]).strip()
        if tree_oid == base_tree:
            return CandidateOutcome(
                False,
                base=base_sha,
                refused=(
                    f"REVERT_REFUSED: reverting {target_sha} produces no tree change past "
                    f"{base_sha}; it may already be reverted"
                ),
            )
        subject_line = f'Revert "{subject}"' if subject.strip() else f"Revert {reverts}"
        body_lines = [f"This reverts commit {target_sha} ({reverts})."]
        if reason.strip():
            body_lines.extend(["", reason.strip()])
        raw_body = fold_message([f"{subject_line}\n\n" + "\n".join(body_lines)])
        if not raw_body.strip():
            raw_body = f"Revert {reverts}\n\nThis reverts commit {target_sha} ({reverts})."
        sanitized_body = rewrite_closing_keywords(raw_body).rstrip("\n")
        trailers = [
            f"{CHANGE_TRAILER}: {change.strip()}",
            f"Reverts: {reverts.strip()}",
        ]
        message = clean_message(f"{sanitized_body}\n\n" + "\n".join(trailers))
        identity = {
            "GIT_AUTHOR_NAME": author_name,
            "GIT_AUTHOR_EMAIL": author_email,
            "GIT_COMMITTER_NAME": committer_name,
            "GIT_COMMITTER_EMAIL": committer_email,
        }
        revert_sha = self._git_ok(
            ["commit-tree", tree_oid, "-p", base_sha], stdin=message, env=identity
        ).strip()
        found = (
            self._git_ok(["log", "-1", "--format=%an%x1f%ae%x1f%cn%x1f%ce%x1f%P%x1f%T", revert_sha])
            .rstrip("\r\n")
            .split("\x1f", 5)
        )
        if len(found) != 6 or found[4:6] != [base_sha, tree_oid]:
            raise WorldError(
                f"Revert candidate {revert_sha} does not match parent {base_sha} and tree "
                f"{tree_oid}"
            )
        if found[:4] != [author_name, author_email, committer_name, committer_email]:
            return CandidateOutcome(
                False,
                base=base_sha,
                refused=(
                    f"REVERT_REFUSED: git would credit {found[0]} <{found[1]}> "
                    f"(committed by {found[2]} <{found[3]}>) where {target_sha} says "
                    f"{author_name} <{author_email}> (committed by {committer_name} "
                    f"<{committer_email}>)"
                ),
            )
        return CandidateOutcome(True, commit=revert_sha, tree=tree_oid, base=base_sha)

    def compare_and_swap(self, ref: str, new_sha: str, old_sha: str) -> CasOutcome:
        """Atomically move ``ref`` from ``old_sha`` to ``new_sha`` via ``git update-ref``."""
        for attempt in range(_LOCK_RETRIES):
            code, stdout, stderr = self._git(["update-ref", ref, new_sha, old_sha])
            if code == 0:
                return CasOutcome(True, current=new_sha)
            detail = "\n".join(filter(None, (diagnostics(stderr), diagnostics(stdout))))
            if not _CAS_MISMATCH.search(detail):
                raise WorldError(f"git update-ref {ref} failed: {detail or code}")
            current = self.tip(ref)
            if current != old_sha:
                return CasOutcome(False, current=current)
            # Ref lock contention with a concurrent writer that hasn't renamed the lock yet.
            if _LOCK_CONTENTION.search(detail) and attempt + 1 < _LOCK_RETRIES:
                time.sleep(_LOCK_SLEEP_SECONDS)
                continue
            return CasOutcome(False, current=current)
        return CasOutcome(False, current=self.tip(ref))

    def _run_in_ref_scope(
        self, args: Sequence[str], *, worktree: str | None = None
    ) -> tuple[int, str, str]:
        if worktree is not None:
            return self._git(
                ["-C", worktree, *args],
                env=self._bare_objects_env(),
                cwd=worktree,
                git_dir=False,
            )
        return self._git(args)

    def object_id(self, ref: str, path: str, *, worktree: str | None = None) -> str | None:
        """Read the git object id of ``path`` at ``ref`` via ``git rev-parse`` (no checkout)."""
        spec = f"{ref}^{{tree}}" if not path else f"{ref}:{path}"
        code, stdout, stderr = self._run_in_ref_scope(
            ["rev-parse", "--verify", spec], worktree=worktree
        )
        if code == 0:
            return stdout.strip()
        if path:
            tree_code, _, _ = self._run_in_ref_scope(
                ["rev-parse", "--verify", f"{ref}^{{tree}}"], worktree=worktree
            )
            if tree_code == 0:
                return None
        detail = "\n".join(filter(None, (diagnostics(stderr), diagnostics(stdout))))
        raise WorldError(f"git rev-parse {spec} failed: {detail or code}")

    def list_tree(self, ref: str, *, worktree: str | None = None) -> list[tuple[str, str]]:
        """List ``(path, blob_oid)`` entries in ``ref`` via ``git ls-tree -r -z`` (no checkout)."""
        code, stdout, stderr = self._run_in_ref_scope(
            ["-c", "core.quotePath=false", "ls-tree", "-r", "-z", ref],
            worktree=worktree,
        )
        if code != 0:
            detail = "\n".join(filter(None, (diagnostics(stderr), diagnostics(stdout))))
            raise WorldError(f"git ls-tree {ref} failed: {detail or code}")
        entries: list[tuple[str, str]] = []
        for raw in stdout.split("\0"):
            if not raw:
                continue
            header, sep, rel = raw.partition("\t")
            if not sep:
                continue
            parts = header.split()
            if len(parts) >= 3:
                entries.append((rel, parts[2]))
        entries.sort(key=lambda item: item[0])
        return entries

    def prepare_slot(self, slot: str, commit: str) -> str:
        """Check ``commit`` out detached and clean into a lane slot worktree of the bare repo."""
        if not slot or "/" in slot or "\\" in slot or ".." in slot:
            raise WorldError(f"Invalid trunk slot name: {slot!r}")
        commit_sha = self._git_ok(["rev-parse", "--verify", f"{commit}^{{commit}}"]).strip()
        self._slots_dir.mkdir(parents=True, exist_ok=True)
        slot_path = self._slots_dir / slot
        if (slot_path / ".git").exists():
            code, _, _ = self._git(
                ["-C", str(slot_path), "checkout", "--detach", "--force", commit_sha],
                cwd=str(slot_path),
                git_dir=False,
            )
            if code == 0:
                clean_code, _, clean_err = self._git(
                    ["-C", str(slot_path), "clean", "-fdx"],
                    cwd=str(slot_path),
                    git_dir=False,
                )
                if clean_code == 0:
                    return str(slot_path)
                raise WorldError(
                    f"git clean in trunk slot {slot} failed: {diagnostics(clean_err) or clean_code}"
                )
            self._git(["worktree", "remove", "--force", str(slot_path)])
        if slot_path.exists():
            shutil.rmtree(slot_path)
        self._git(["worktree", "prune"])
        self._git_ok(["worktree", "add", "--detach", "--force", str(slot_path), commit_sha])
        return str(slot_path)

    @contextlib.contextmanager
    def _slot_lock(self, slot: str) -> Iterator[None]:
        if not slot or "/" in slot or "\\" in slot or ".." in slot:
            raise WorldError(f"Invalid trunk slot name: {slot!r}")
        self._slots_dir.mkdir(parents=True, exist_ok=True)
        lock_path = (self._slots_dir / f".{slot}.lock").resolve()
        tlock = _thread_slot_lock(lock_path)
        deadline = time.monotonic() + _SLOT_LOCK_TIMEOUT_SECONDS
        if not tlock.acquire(timeout=_SLOT_LOCK_TIMEOUT_SECONDS):
            raise WorldError(f"Timed out waiting for trunk slot lock {lock_path}")
        mine: LockSnapshot | None = None
        processes = OsProcesses()
        try:
            pid = os.getpid()
            raw = json.dumps(
                {"pid": pid, "startedAt": processes.start_time(pid), "slot": slot}
            ).encode("utf-8")
            while True:
                try:
                    mine = write_exclusive_lock(lock_path, raw)
                    break
                except FileExistsError:
                    try:
                        snapshot = read_lock_snapshot(lock_path)
                    except OSError:
                        snapshot = None
                    if snapshot is not None:
                        holder = snapshot.holder()
                        stale = False
                        if holder is None:
                            stale = (time.time() - snapshot.mtime) >= WRITING_GRACE_SECONDS
                        else:
                            holder_pid = holder.get("pid")
                            holder_started = holder.get("startedAt")
                            stale = not (
                                isinstance(holder_pid, int)
                                and processes.alive(
                                    holder_pid,
                                    float(holder_started)
                                    if isinstance(holder_started, (int, float))
                                    else None,
                                )
                            )
                        if stale:
                            taken = replace_stale_lock(lock_path, snapshot, raw, processes)
                            if taken is not None:
                                mine = taken
                                break
                    if time.monotonic() >= deadline:
                        raise WorldError(
                            f"Timed out waiting for trunk slot lock {lock_path}"
                        ) from None
                    time.sleep(0.05)
            yield
        finally:
            if mine is not None:
                unlink_if_unchanged(lock_path, mine)
            tlock.release()

    @contextlib.contextmanager
    def with_slot(self, slot: str, commit: str) -> Iterator[str]:
        """Serialize access to ``slot`` across threads and processes while using its checkout."""
        with self._slot_lock(slot):
            yield self.prepare_slot(slot, commit)


def land_candidate(
    trunk: Trunk,
    head: str,
    *,
    ref: str = "refs/heads/main",
    change: str,
    issues: Sequence[int] = (),
    sessions: Sequence[str] = (),
    expected_base: str | None = None,
    max_attempts: int = 8,
) -> LandOutcome:
    """Build a folded candidate on ``ref`` and land it via atomic compare-and-swap.

    If ``ref`` moved between building the candidate and ``update-ref``, rebuilds the candidate
    on the new tip and retries up to ``max_attempts`` times.
    """
    if max_attempts < 1:
        raise ValueError("max_attempts must be at least 1")
    base = expected_base if expected_base is not None else trunk.tip(ref)
    for attempt in range(1, max_attempts + 1):
        candidate = trunk.build_candidate(
            head, base, change=change, issues=issues, sessions=sessions
        )
        if not candidate.clean:
            return LandOutcome(
                False,
                base=candidate.base or base,
                conflicts=candidate.conflicts,
                refused=candidate.refused,
                attempts=attempt,
            )
        cas = trunk.compare_and_swap(ref, candidate.commit, candidate.base or base)
        if cas.landed:
            return LandOutcome(
                True,
                commit=candidate.commit,
                tree=candidate.tree,
                base=candidate.base or base,
                attempts=attempt,
            )
        base = cas.current
    raise WorldError(
        f"Compare-and-swap on {ref} for {change} lost {max_attempts} consecutive attempts"
    )
