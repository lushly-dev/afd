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

import os
import re
import time
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

from botcore_factory.real_run import diagnostics, run_process
from botcore_factory.squash import (
    clean_message,
    fold_message,
    found_by_refusal,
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

#: Closing keywords GitHub recognizes (bare ``#N``, cross-repo ``owner/repo#N`` and issue URLs);
#: rewritten to plain ``Refs <target>`` on landed commits so a mirror push never auto-closes an
#: issue before the slow tier passes.
_CLOSING_KEYWORD = re.compile(
    r"\b(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)"
    r"\s*:?\s*((?:[\w.-]+/[\w.-]+)?#\d+|https?://\S+/issues/\d+)(?!\d)",
    re.IGNORECASE,
)
_CAS_MISMATCH = re.compile(
    r"is at [0-9a-f]+ but expected [0-9a-f]+|cannot lock ref|Unable to create .+\.lock",
    re.IGNORECASE,
)
_LOCK_CONTENTION = re.compile(r"Unable to create .+\.lock|File exists", re.IGNORECASE)
_REF_MISSING = re.compile(
    r"Needed a single revision|unknown revision|not a valid object", re.IGNORECASE
)


def rewrite_closing_keywords(message: str) -> str:
    """Replace GitHub closing keywords (``Closes #123``, ``Fixes #4``) with plain ``Refs #N``."""
    return _CLOSING_KEYWORD.sub(r"Refs \1", message)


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
    ) -> None:
        self.bare_dir = Path(bare_dir).resolve()
        self.owner_emails = frozenset(e.strip().lower() for e in owner_emails if e.strip())
        self.enforce_found_by = enforce_found_by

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
