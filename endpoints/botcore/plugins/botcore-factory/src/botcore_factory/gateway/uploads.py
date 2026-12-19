"""Bundle uploads: what ``branch-push`` pushes from, read with git on the gateway's side.

An upload is a git bundle the caller made (``git bundle create head.bundle main..<branch>``)
and sent to ``POST /<route>/uploads?repo=<owner/name>``. The gateway fetches it, with object
checks on, into its bare mirror of that repository under ``refs/uploads/<id>/`` and reads,
from the objects themselves, the heads it carries and every commit not already on the
mirror's ``main``, with its author's email. Nothing the caller says about the bundle is
trusted. The bundle file is deleted once fetched; the objects stay in the mirror, from which
the gateway pushes.

Git runs under a lock per mirror, never the gateway's state lock, with one deadline for the
whole upload. A caller holds at most ``MAX_LIVE_UPLOADS`` live uploads. An upload lasts an hour;
when it expires its refs are deleted and the mirror is pruned of what nothing references. A
head the gateway holds a review of is kept under ``refs/reviewed/<sha>`` (the newest
``MAX_KEPT_REVIEWED`` per mirror), so a review can still carry to a rebase of it that a lane
pushes hours later (``mirror_rebased_from``, #4595): the lane's bundle holds only its own head.

The author check keeps credit honest; it authenticates no one, since anyone can set an
author email. Nothing treats it as an authorization control.
"""

from __future__ import annotations

import contextlib
import os
import secrets
import signal
import subprocess
import sys
import threading
import time
from collections.abc import Callable
from datetime import timedelta
from pathlib import Path
from typing import Any

from afd import Actor, CommandResult, error, success

from botcore_factory.gateway import maintenance, writers
from botcore_factory.gateway.claims import iso
from botcore_factory.gateway.github import GitHubUnavailable
from botcore_factory.gateway.reviews import review_key
from botcore_factory.gateway.service import Gateway, Refusal, unavailable

UPLOAD_LIFETIME = timedelta(hours=1)
#: Where an expired upload's reviewed heads stay in the mirror, and how many stay per mirror.
REVIEWED_PREFIX = "refs/reviewed/"
MAX_KEPT_REVIEWED = 256
#: Seconds one upload's git work may take in all.
UPLOAD_GIT_SECONDS = 300.0
#: Live uploads one caller may hold.
MAX_LIVE_UPLOADS = 5
MAIN = "refs/heads/main"
#: The most top-level entries ``mirror_commit`` reads the content of.
MAX_INSPECTED_ENTRIES = 100

_mirror_locks: dict[Path, threading.Lock] = {}
_mirror_locks_guard = threading.Lock()


class GitError(Exception):
    """git failed; the message is its stderr, ``output`` its stdout (a push's porcelain)."""

    def __init__(self, message: str, output: str = "") -> None:
        super().__init__(message)
        self.output = output


def mirror_lock(mirror: Path) -> threading.Lock:
    """The lock every git command on ``mirror`` runs under."""
    with _mirror_locks_guard:
        return _mirror_locks.setdefault(mirror.resolve(), threading.Lock())


def git(
    mirror: Path,
    *arguments: str,
    deadline: float | None = None,
    env: dict[str, str] | None = None,
    stdin_text: str | None = None,
) -> str:
    """Run git against the bare mirror, within ``deadline`` (a ``time.monotonic()`` value),
    with ``env`` added to its environment (how a credential reaches it, never argv). A
    non-zero exit, or running out of time, is GitError."""
    return git_bytes(mirror, *arguments, deadline=deadline, env=env, stdin_text=stdin_text).decode(
        "utf-8", errors="replace"
    )


def git_bytes(
    mirror: Path,
    *arguments: str,
    deadline: float | None = None,
    env: dict[str, str] | None = None,
    stdin_text: str | None = None,
) -> bytes:
    """``git`` answering its output as bytes (a blob's content)."""
    remaining = 300.0 if deadline is None else deadline - time.monotonic()
    if remaining <= 0:
        raise GitError("the upload ran out of time")
    # Its own process group, so a timeout also stops the helpers git starts (index-pack).
    # Run in binary mode and encode UTF-8 explicitly so Windows never translates LF to CRLF
    # when piping stdin to git plumbing (hash-object, mktree).
    process = subprocess.Popen(
        ["git", "--git-dir", str(mirror), *arguments],
        stdin=subprocess.PIPE if stdin_text is not None else None,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
        env={
            **os.environ,
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            **(env or {}),
        },
    )
    payload = stdin_text.encode("utf-8") if stdin_text is not None else None
    try:
        raw_out, raw_err = process.communicate(input=payload, timeout=remaining)
    except subprocess.TimeoutExpired:
        if sys.platform == "win32":
            process.kill()
        else:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
        process.communicate()
        raise GitError("the upload ran out of time") from None
    stderr = raw_err.decode("utf-8", errors="replace")
    if process.returncode != 0:
        stdout = raw_out.decode("utf-8", errors="replace")
        raise GitError(stderr.strip() or f"git {arguments[0]} failed", stdout)
    return bytes(raw_out)


def mirror_path(data_dir: Path, repo: str) -> Path:
    owner, _, name = repo.partition("/")
    return data_dir / "mirrors" / f"{owner}__{name}.git"


def ensure_mirror(data_dir: Path, repo: str) -> Path:
    """The repository's bare mirror, created empty when missing. The GitHub adapter keeps its
    ``main`` current; until it has fetched, every commit in a bundle counts as new."""
    mirror = mirror_path(data_dir, repo)
    if not (mirror / "HEAD").exists():
        mirror.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        git(mirror, "init", "--bare", "--quiet", str(mirror))
    return mirror


def mirror_contains(data_dir: Path, repo: str, head: str, commit: str) -> bool:
    """Whether ``head`` contains ``commit`` in the repository's mirror. A commit the mirror
    lacks is not contained: the push is refused rather than guessed."""
    mirror = mirror_path(data_dir, repo)
    if not (mirror / "HEAD").exists():
        return False
    try:
        git(mirror, "merge-base", "--is-ancestor", commit, head)
    except GitError:
        return False
    return True


#: The most clean merges of main ``mirror_merged_from`` walks back through.
MAX_CARRIED_MERGES = 8
#: Seconds the whole walk may take: it runs inside a push, under the gateway's state lock.
CARRY_GIT_SECONDS = 20.0


def mirror_merged_from(
    data_dir: Path,
    repo: str,
    head: str,
    found: Callable[[str], bool] = lambda _commit: False,
) -> list[str]:
    """The commits ``head`` was made from by clean merges of main, nearest first, ending at the
    first one ``found`` accepts (the first whose review answers for the branch): while a commit
    is a two-parent merge whose second parent is on the mirror's ``main`` and whose tree is
    exactly what git's own merge of its parents writes, its first parent. A merge with a hand
    resolution, an edit or a parent not on main ends the walk, as does any git failure or
    running out of ``CARRY_GIT_SECONDS``; the links already read stand."""
    mirror = mirror_path(data_dir, repo)
    if not (mirror / "HEAD").exists():
        return []
    deadline = time.monotonic() + CARRY_GIT_SECONDS
    chain: list[str] = []
    commit = head
    with contextlib.suppress(GitError, IndexError, OSError), mirror_lock(mirror):
        for _ in range(MAX_CARRIED_MERGES):
            if git(mirror, "cat-file", "-t", commit, deadline=deadline).strip() != "commit":
                break
            line = git(mirror, "rev-list", "--parents", "-n", "1", commit, deadline=deadline)
            parents = line.split()[1:]
            if len(parents) != 2:
                break
            ours, theirs = parents
            # Each refusal below is a GitError, which ends the walk: theirs not on main, or a
            # conflict, which merge-tree reports by exiting non-zero.
            git(mirror, "merge-base", "--is-ancestor", theirs, MAIN, deadline=deadline)
            merged = git(mirror, "merge-tree", "--write-tree", ours, theirs, deadline=deadline)
            tree = git(mirror, "rev-parse", f"{commit}^{{tree}}", deadline=deadline)
            if merged.split()[0] != tree.strip():
                break
            chain.append(ours)
            if found(ours):
                break
            commit = ours
    return chain


#: The most of a branch's recorded heads ``mirror_rebased_from`` tries, newest first.
MAX_REBASE_CANDIDATES = 8


def _on(mirror: Path, commit: str, base: str, deadline: float) -> bool:
    """Whether ``commit`` is an ancestor of ``base`` (not an ancestor, or any git failure, is
    False: the checks after it refuse what this lets through)."""
    try:
        git(mirror, "merge-base", "--is-ancestor", commit, base, deadline=deadline)
    except GitError:
        return False
    return True


def mirror_rebased_from(data_dir: Path, repo: str, head: str, candidates: list[str]) -> str | None:
    """The first of ``candidates`` (a branch's reviewed heads, newest first) that ``head`` is a
    clean rebase of onto main (#4595), or None. ``head`` must have one parent, on the mirror's
    ``main``; the candidate must have one parent, an ancestor of ``head``'s; and git's own
    three-way merge of the candidate onto ``head``'s parent, from the candidate's parent, must
    be clean and write exactly ``head``'s tree. So ``head`` changes main by exactly what the
    candidate changed its base by: an edit, a hand resolution or a base not on main carries
    nothing, as does a candidate main already holds (it has landed: a re-application after its
    revert is not the change reviewed). AFD's lane and queue rebase a branch's one commit
    where Lushly's lane merges (``mirror_merged_from``). Any git failure, or running out of
    ``CARRY_GIT_SECONDS``, ends the search with what it has found: nothing."""
    mirror = mirror_path(data_dir, repo)
    if not (mirror / "HEAD").exists():
        return None
    deadline = time.monotonic() + CARRY_GIT_SECONDS

    def only_parent(commit: str) -> str:
        # A refusal (not a commit, not in the mirror, a merge or a root) is GitError.
        if git(mirror, "cat-file", "-t", commit, deadline=deadline).strip() != "commit":
            raise GitError(f"{commit} is not a commit")
        parents = git(mirror, "rev-list", "--parents", "-n", "1", commit, deadline=deadline)
        found = parents.split()[1:]
        if len(found) != 1:
            raise GitError(f"{commit} has {len(found)} parents")
        return found[0]

    with contextlib.suppress(GitError, IndexError, OSError), mirror_lock(mirror):
        # Not an ancestor is a non-zero exit, so GitError: nothing carries.
        base = only_parent(head)
        git(mirror, "merge-base", "--is-ancestor", base, MAIN, deadline=deadline)
        tree = git(mirror, "rev-parse", f"{head}^{{tree}}", deadline=deadline).strip()
        for candidate in candidates[:MAX_REBASE_CANDIDATES]:
            if time.monotonic() >= deadline:
                break
            if candidate == head or _on(mirror, candidate, base, deadline):
                # A candidate main already holds has landed: a re-application after its
                # revert, or an empty head, is not the change it reviewed.
                continue
            # Each refusal (a candidate the mirror lacks, a merge, a base main has not reached,
            # a conflict, which merge-tree reports by exiting non-zero) passes to the next.
            with contextlib.suppress(GitError, IndexError):
                reviewed_base = only_parent(candidate)
                git(mirror, "merge-base", "--is-ancestor", reviewed_base, base, deadline=deadline)
                merged = git(
                    mirror,
                    "merge-tree",
                    "--write-tree",
                    f"--merge-base={reviewed_base}",
                    base,
                    candidate,
                    deadline=deadline,
                )
                if merged.split()[0] == tree:
                    return candidate
    return None


def mirror_commit(
    data_dir: Path, repo: str, head: str, max_read_bytes: int, max_total_bytes: int
) -> dict[str, Any] | None:
    """What ``head`` is in the repository's mirror: its ``parents`` and its tree's top-level
    ``entries`` (``name``, ``mode``, ``type``, ``size``). Only when the blobs come to at most
    ``max_total_bytes`` in all, in at most ``MAX_INSPECTED_ENTRIES`` entries, is each blob of at
    most ``max_read_bytes`` read, as ``content``,
    so an oversized capture is refused from its sizes alone. None when the mirror lacks the
    object or it is not a commit (a tag is never peeled: the ref takes the object named)."""
    mirror = mirror_path(data_dir, repo)
    if not (mirror / "HEAD").exists():
        return None
    try:
        with mirror_lock(mirror):
            if git(mirror, "cat-file", "-t", head).strip() != "commit":
                return None
            line = git(mirror, "rev-list", "--parents", "-n", "1", head)
            listed = git(mirror, "ls-tree", "-l", "-z", head)
            entries: list[dict[str, Any]] = []
            shas: dict[str, str] = {}
            for row in filter(None, listed.split("\0")):
                meta, _, name = row.partition("\t")
                mode, kind, sha, size = meta.split()
                entries.append(
                    {
                        "name": name,
                        "mode": mode,
                        "type": kind,
                        "size": int(size) if size.isdigit() else 0,
                    }
                )
                shas[name] = sha
            total = sum(entry["size"] for entry in entries if entry["type"] == "blob")
            # One read per entry, so a tree of many entries is refused from its listing alone.
            if total <= max_total_bytes and len(entries) <= MAX_INSPECTED_ENTRIES:
                for entry in entries:
                    if entry["type"] == "blob" and entry["size"] <= max_read_bytes:
                        entry["content"] = git_bytes(
                            mirror, "cat-file", "blob", shas[entry["name"]]
                        )
    except (GitError, ValueError):
        return None
    return {"parents": line.split()[1:], "entries": entries}


def read_bundle(mirror: Path, bundle: Path, upload_id: str, deadline: float) -> dict[str, Any]:
    """Fetch ``bundle`` into ``mirror`` under ``refs/uploads/<id>/`` and read its heads and the
    commits it adds to main, newest first, with their authors' emails."""
    git(mirror, "bundle", "verify", "--quiet", str(bundle), deadline=deadline)
    heads = []
    for line in git(mirror, "bundle", "list-heads", str(bundle), deadline=deadline).splitlines():
        sha, _, ref = line.partition(" ")
        if sha and sha not in heads and ref != "HEAD":
            heads.append(sha)
    if not heads:
        raise GitError("the bundle names no branch")
    specs = [f"{sha}:refs/uploads/{upload_id}/{index}" for index, sha in enumerate(heads)]
    git(
        mirror,
        "-c",
        "transfer.fsckObjects=true",
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-write-fetch-head",
        str(bundle),
        *specs,
        deadline=deadline,
    )
    has_main = bool(git(mirror, "for-each-ref", MAIN, deadline=deadline).strip())
    log = git(
        mirror,
        "log",
        "--format=%H%x09%ae",
        *heads,
        *(["--not", MAIN] if has_main else []),
        deadline=deadline,
    )
    commits = []
    for line in log.splitlines():
        sha, _, email = line.partition("\t")
        commits.append({"sha": sha, "authorEmail": email})
    return {"heads": heads, "commits": commits}


class BundleUploads:
    """The gateway's upload handler: ``await uploads(route, actor, data, params)``."""

    def __init__(
        self,
        gateway: Gateway,
        data_dir: Path,
        refresh_main: Callable[[str, float], None] | None = None,
    ) -> None:
        self.gateway = gateway
        self.data_dir = data_dir
        self.directory = data_dir / "uploads"
        #: Brings a mirror's main to GitHub's before a bundle is read (the App adapter's
        #: ``fetch_main``); without it the mirror's main is whatever was last fetched.
        self.refresh_main = refresh_main

    async def __call__(
        self, route: str, actor: Actor, data: bytes, params: dict[str, Any] | None = None
    ) -> CommandResult[Any]:
        import asyncio

        return await asyncio.to_thread(self.receive, route, actor, data, params or {})

    def receive(
        self, route: str, actor: Actor, data: bytes, params: dict[str, Any]
    ) -> CommandResult[Any]:
        """Store an upload as a write: refused under an update's hold, and counted in flight
        until it returns, so the updater never stops the service mid-upload (#5040)."""
        try:
            with self.gateway.state.maintenance.admit():
                return self._receive(route, actor, data, params)
        except maintenance.Held as held:
            return maintenance.held_result(held.hold)

    def _receive(
        self, route: str, actor: Actor, data: bytes, params: dict[str, Any]
    ) -> CommandResult[Any]:
        from botcore_factory.gateway.commands import ROUTES

        try:
            writers.check_scope()  # A scope that is not a writer's stores nothing either.
        except Refusal as refusal:
            return refusal.result
        # An upload is only ever pushed: a route that cannot push may not store one either.
        if "branch-push" not in ROUTES.get(route, ()):
            pushing = ", ".join(name for name, served in ROUTES.items() if "branch-push" in served)
            return error(
                "FORBIDDEN",
                f"/{route} cannot push, so it takes no uploads",
                suggestion=f"Upload on the route that will push the bundle: one of {pushing}",
            )
        repo = params.get("repo", "")
        if repo not in self.gateway.config.repositories:
            served = ", ".join(self.gateway.config.repositories)
            return error(
                "VALIDATION_ERROR",
                f"Upload to ?repo=<owner/name>, one of: {served}",
                suggestion=f"POST the bundle to /{route}/uploads?repo=<one of: {served}>",
            )
        self.expire()
        live = [
            record
            for record in self.gateway.state.get("uploads", {}).values()
            if record.get("route") == route
            and record.get("by") == actor.id
            and not record.get("consumed")
        ]
        if len(live) >= MAX_LIVE_UPLOADS:
            return error(
                "RATE_LIMITED",
                f"You hold {len(live)} live uploads, the most a caller may",
                suggestion="Push or let the ones you hold expire (an hour), then upload again",
            )
        upload_id = f"upload-{secrets.token_hex(8)}"
        self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        bundle = self.directory / f"{upload_id}.bundle"
        descriptor = os.open(bundle, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)
        deadline = time.monotonic() + UPLOAD_GIT_SECONDS
        try:
            mirror = ensure_mirror(self.data_dir, repo)
            if self.refresh_main is not None:
                self.refresh_main(repo, deadline)
            with mirror_lock(mirror):
                read = read_bundle(mirror, bundle, upload_id, deadline)
        except GitHubUnavailable as exc:
            return unavailable(exc)
        except GitError as exc:
            self.discard(upload_id, {"repo": repo})
            return error(
                "BUNDLE_INVALID",
                f"The upload is not a bundle the gateway can read: {exc}",
                suggestion="Create it from main: git bundle create head.bundle main..<branch> "
                "(after fetching main), then upload it again",
            )
        finally:
            bundle.unlink(missing_ok=True)  # The objects are in the mirror now.
        expires = self.gateway.now() + UPLOAD_LIFETIME
        record = {
            **read,
            "repo": repo,
            "route": route,
            "by": actor.id,
            "expiresAt": iso(expires),
        }
        with self.gateway.state.lock:
            uploads = dict(self.gateway.state.get("uploads", {}))
            uploads[upload_id] = record
            self.gateway.state.put("uploads", uploads)
        return success(
            {
                "id": upload_id,
                "repo": repo,
                "heads": read["heads"],
                "commits": len(read["commits"]),
                "expiresAt": record["expiresAt"],
            },
            reasoning=f"Read {len(read['commits'])} new commit(s); pass {upload_id} to "
            "branch-push within the hour",
        )

    def discard(
        self, upload_id: str, record: dict[str, Any], keep: frozenset[str] = frozenset()
    ) -> None:
        """Delete an upload's mirror refs, first keeping each head in ``keep`` (a reviewed
        head) under ``refs/reviewed/<sha>``. A ref left behind costs disk, not correctness:
        nothing pushes from an upload the state no longer holds."""
        mirror = mirror_path(self.data_dir, record.get("repo", ""))
        if not (mirror / "HEAD").exists():
            return
        try:
            with mirror_lock(mirror):
                refs = git(
                    mirror,
                    "for-each-ref",
                    "--format=%(objectname) %(refname)",
                    f"refs/uploads/{upload_id}/",
                )
                for line in refs.splitlines():
                    sha, _, ref = line.partition(" ")
                    if sha in keep:
                        git(mirror, "update-ref", f"{REVIEWED_PREFIX}{sha}", sha)
                    git(mirror, "update-ref", "-d", ref)
        except GitError:
            pass

    def prune(self, repo: str) -> None:
        """Drop the objects only expired uploads referenced. A fetch of many objects is kept
        as a pack, which ``prune`` alone never touches, so repack first."""
        mirror = mirror_path(self.data_dir, repo)
        if not (mirror / "HEAD").exists():
            return
        try:
            with mirror_lock(mirror):
                kept = git(
                    mirror,
                    "for-each-ref",
                    "--sort=-committerdate",
                    "--format=%(refname)",
                    REVIEWED_PREFIX,
                )
                for ref in kept.split()[MAX_KEPT_REVIEWED:]:
                    git(mirror, "update-ref", "-d", ref)
                git(mirror, "repack", "-a", "-d", "-q")
                git(mirror, "prune", "--expire=now")
        except GitError:
            pass

    def expire(self) -> None:
        """Forget uploads past their hour, delete their refs and prune their mirrors."""
        now = iso(self.gateway.now())
        with self.gateway.state.lock:
            uploads = dict(self.gateway.state.get("uploads", {}))
            expired = {
                upload_id: record
                for upload_id, record in uploads.items()
                if record.get("expiresAt") and record["expiresAt"] <= now
            }
            if expired:
                self.gateway.state.put(
                    "uploads", {k: v for k, v in uploads.items() if k not in expired}
                )
            reviews = dict(self.gateway.state.get("reviews", {}))
        for upload_id, record in expired.items():
            repo = record.get("repo", "")
            reviewed = frozenset(
                head for head in record.get("heads", []) if review_key(repo, head) in reviews
            )
            self.discard(upload_id, record, reviewed)
        for repo in {record.get("repo", "") for record in expired.values()}:
            self.prune(repo)
