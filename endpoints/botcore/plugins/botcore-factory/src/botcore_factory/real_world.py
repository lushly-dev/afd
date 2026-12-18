"""The world as it is: GitHub through the factory gateway (and read-only ``gh`` where no
gateway read exists yet), git, the system clock, this machine, T3 Code's plan caches and
the operating system's processes.

This is the only module that starts processes. Every command is an argument list, never a
shell string, and on Windows the program is started by its resolved path (``shutil.which``),
so ``gh`` is found without a shell. Issue, pull-request, verification, variable writes,
branch/queue-ref pushes, queue-ref deletions, hand-off ref updates and host-record refs
(``ref-publish`` and ``ref-delete`` on ``refs/factory/hosts/<alias>``, #3851) go through the
factory gateway client (``real_gateway.GatewayBridge``); nothing falls back to ``gh`` or
``git push`` for those writes. (Actions reruns in #3609.)
"""

from __future__ import annotations

import errno
import json
import os
import re
import stat
import subprocess
import sys
import time
from collections.abc import Callable, Sequence
from pathlib import Path, PurePosixPath
from typing import Any

from botcore_factory.adapter import _slot_clean_path
from botcore_factory.handoff_git import _COMMIT_SHA, HandoffGitMixin
from botcore_factory.real_gateway import GatewayBridge, GatewayClient
from botcore_factory.real_github import (
    _GITHUB_ORIGIN,
    ISSUE_FIELDS,
    READ_LIMIT,
    GhGitHub,
    _gateway_check_state,
    _issue,
    _origin_repo,
    _origin_url,
    _parse_github_origin,
    _run_state,
    _worst,
)
from botcore_factory.real_run import Run, make_runner, parse_json, resolve_program, run_process
from botcore_factory.real_system import (
    HttpWebhook,
    LocalMachine,
    OsProcesses,
    SystemClock,
    T3Plans,
)
from botcore_factory.squash import (
    clean_message,
    fold_message,
    found_by_refusal,
    with_sessions,
)
from botcore_factory.validation_lock import ValidationLock
from botcore_factory.world import (
    FoldOutcome,
    HostRecord,
    MergeOutcome,
    World,
    WorldError,
)

__all__ = [
    "CliGit",
    "GatewayBridge",
    "GatewayClient",
    "GhGitHub",
    "ISSUE_FIELDS",
    "LocalMachine",
    "OsProcesses",
    "READ_LIMIT",
    "Run",
    "SystemClock",
    "T3Plans",
    "_GITHUB_ORIGIN",
    "_gateway_check_state",
    "_issue",
    "_origin_repo",
    "_origin_url",
    "_parse_github_origin",
    "_run_state",
    "_worst",
    "make_runner",
    "real_world",
    "resolve_program",
    "run_process",
]


#: ``git diff`` as plain patch text whatever the repository's config says, which a cell's
#: worktree shares and could set: no colour, external diff, text conversion, relative paths or
#: dropped context.
_PLAIN_DIFF = (
    "-c",
    "core.quotePath=false",
    "-c",
    "color.ui=never",
    "-c",
    "diff.relative=false",
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "-U3",  # Context, whatever diff.context says: patch-id ignores line numbers.
)


_WINDOWS_DRIVE = re.compile(r"^[A-Za-z]:[\\/]")
_SCP_REMOTE = re.compile(r"^[^/\\]+:")


def _is_remote_url(url: str) -> bool:
    """True for URLs with a scheme (``https://``, ``ssh://``) or Git SCP-style remotes
    (``host:org/repo.git``, ``user@host:org/repo.git``), excluding Windows drives on Windows."""
    if "://" in url:
        return True
    if os.name == "nt" and _WINDOWS_DRIVE.match(url):
        return False
    return bool(_SCP_REMOTE.match(url))


def _safe_origin_host(url: str) -> str:
    """Return only a sanitized host label (never credentials, tokens, paths, or query strings)."""
    if "://" in url:
        from urllib.parse import urlsplit

        host = urlsplit(url).hostname
        return host or "non-github remote"
    if _is_remote_url(url):
        authority = url.split(":", 1)[0]
        return authority.rsplit("@", 1)[-1] or "non-github remote"
    return "local remote"


def _resolve_local_origin(raw_url: str, checkout: str) -> Path:
    path = Path(raw_url)
    return path.resolve() if path.is_absolute() else (Path(checkout) / path).resolve()


class CliGit(HandoffGitMixin):
    """git in the target checkout. Branch and queue-ref pushes go through the factory gateway;
    host records are fetched from origin's refs/factory/hosts."""

    def __init__(
        self,
        run: Run,
        target: str = ".",
        *,
        gateway: GatewayBridge | GatewayClient | None = None,
        repository: Callable[[], str] | str | None = None,
        base_branch: str = "main",
    ) -> None:
        self.run = run
        self.target = target
        self._gateway = gateway if isinstance(gateway, GatewayBridge) else GatewayBridge(gateway)
        self._repository = repository
        self._base_branch = base_branch

    def _repo(self, worktree: str) -> str:
        configured = (
            self._repository()
            if callable(self._repository)
            else (self._repository if isinstance(self._repository, str) else "")
        )
        wt_url = _origin_url(self.run, worktree)
        wt_repo = _parse_github_origin(wt_url)
        if wt_url is not None:
            if wt_repo is not None:
                if configured and wt_repo.lower() != configured.lower():
                    raise WorldError(
                        f"Worktree origin is {wt_repo}, not configured repository "
                        f"{configured}; refusing gateway branch-push"
                    )
                return configured or wt_repo
            if _is_remote_url(wt_url):
                host = _safe_origin_host(wt_url)
                raise WorldError(
                    f"Worktree origin host ({host}) is not github.com; refusing gateway branch-push"
                )
            # Local filesystem bare origin (used in local tests): accept only when a repository
            # was explicitly configured AND the target checkout's origin is also a local path
            # resolving (relative to its own checkout) to the exact same bare repository.
            if configured:
                target_url = _origin_url(self.run, self.target)
                if (
                    target_url is None
                    or _parse_github_origin(target_url) is not None
                    or _is_remote_url(target_url)
                ):
                    raise WorldError(
                        "Worktree local origin could not be verified against target repository "
                        f"{configured}; refusing gateway branch-push"
                    )
                if _resolve_local_origin(wt_url, worktree) != _resolve_local_origin(
                    target_url, self.target
                ):
                    raise WorldError(
                        "Worktree local origin does not match target checkout's origin; "
                        "refusing gateway branch-push"
                    )
                return configured
            raise WorldError(
                "Could not determine verified github.com owner/name repository from origin for "
                "gateway branch-push"
            )
        if configured:
            if Path(worktree).is_dir():
                raise WorldError(
                    f"Worktree has no origin remote matching {configured}; "
                    "refusing gateway branch-push"
                )
            return configured
        raise WorldError(
            "Could not determine verified github.com owner/name repository from origin for "
            "gateway branch-push"
        )

    def host_records(self) -> list[HostRecord]:
        self.run(
            [
                "git",
                "fetch",
                "--quiet",
                "--no-tags",
                # A record deleted on origin (a machine's host-named one, moved to its alias)
                # leaves the local copy too; --prune touches only refs this refspec maps.
                "--prune",
                "origin",
                "+refs/factory/hosts/*:refs/factory/hosts/*",
            ]
        )
        refs = self.run(["git", "for-each-ref", "--format=%(refname)", "refs/factory/hosts"])
        return [
            HostRecord.read(
                parse_json(self.run(["git", "show", f"{ref}:host.json"]), f"git show {ref}"),
                ref.rsplit("/", 1)[-1],
            )
            for ref in refs.split()
        ]

    def head(self, worktree: str) -> str:
        return self.run(["git", "-C", worktree, "rev-parse", "HEAD"]).strip()

    def branch(self, worktree: str) -> str | None:
        try:
            return self.run(
                ["git", "-C", worktree, "symbolic-ref", "--quiet", "--short", "HEAD"]
            ).strip()
        except WorldError:
            return None  # Detached HEAD.

    def uncommitted(self, worktree: str) -> list[str]:
        out = self.run(["git", "-C", worktree, "status", "--porcelain", "--untracked-files=all"])
        # Each line is "XY path" (or "XY old -> new" for a rename); the path is what changed.
        return [line[3:].split(" -> ")[-1] for line in out.splitlines() if line.strip()]

    def changed_files(self, worktree: str, since: str | None = None) -> list[str]:
        return self._names(worktree, f"{since or 'origin/HEAD'}...HEAD")

    def repair_edits(
        self, worktree: str, base: str, since: str | None, keep: Callable[[str], bool]
    ) -> list[str]:
        now = [path for path in self._names(worktree, f"{base}...HEAD") if keep(path)]
        if since is not None and not self._has_commit(worktree, since):
            # The ejected head is gone (pruned, or never fetched here): every gate edit the
            # branch makes counts, rather than none.
            since = None
        if since is None:
            return now
        # The branch's own diff at the ejected head: from where it then left the base.
        before = [path for path in self._names(worktree, f"{base}...{since}") if keep(path)]
        edits = [path for path in now if path not in before]
        for path in before:  # A change it made, now changed or taken back: still a gate edit.
            if path not in now or self._change_id(worktree, base, "HEAD", path) != self._change_id(
                worktree, base, since, path
            ):
                edits.append(path)
        return edits

    def _has_commit(self, worktree: str, sha: str) -> bool:
        try:
            self.run(["git", "-C", worktree, "cat-file", "-e", f"{sha}^{{commit}}"])
        except WorldError:
            return False
        return True

    def branch_commit(self, branch: str, head: str, base: str) -> str | None:
        name = self._validate_ref_part(branch, allow_slash=True)
        if not _COMMIT_SHA.fullmatch(head):
            return None
        # The checkout's own branch counts: a cell's refused repair was never pushed.
        local = self.run(
            ["git", "for-each-ref", "--format=%(objectname)%09%(refname)", f"refs/heads/{name}"]
        )
        base_ref, *wanted = f"refs/heads/{base}", f"refs/heads/{name}", f"refs/factory/queue/{name}"
        listed = self.run(["git", "ls-remote", "origin", base_ref, *wanted])
        remote = self._tips(listed, [base_ref, *wanted])
        if base_ref not in remote:
            raise WorldError(f"origin has no branch {base}")
        # Their objects alone: no ref of the checkout moves, whatever its fetch config maps.
        fetch = ["git", "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--refmap="]
        self.run([*fetch, "origin", *remote])
        # Object names only: ``rev-parse <short>`` would read a ref of that name first.
        found = self.run(["git", "rev-parse", f"--disambiguate={head}"]).split()
        if len(found) != 1 or self.run(["git", "cat-file", "-t", *found]).strip() != "commit":
            return None
        [commit] = found
        if self._holds(remote.pop(base_ref), commit):
            return None
        tips = [*self._tips(local, wanted).values(), *remote.values()]
        return commit if any(self._holds(tip, commit) for tip in tips) else None

    @staticmethod
    def _tips(listing: str, wanted: Sequence[str]) -> dict[str, str]:
        """The heads of exactly the ``wanted`` refs: git also lists others its pattern matches."""
        rows = (line.split("\t", 1) for line in listing.splitlines() if "\t" in line)
        return {ref: head for head, ref in rows if ref in wanted}

    def _holds(self, tip: str, commit: str) -> bool:
        """Whether ``commit`` is ``tip`` or behind it. A failed read raises, where
        ``merge-base --is-ancestor`` would look like a no. The parents are the commits' own:
        replacements and grafts, which a cell's worktree shares, are ignored."""
        env = {"GIT_NO_REPLACE_OBJECTS": "1", "GIT_GRAFT_FILE": os.devnull}
        out = self.run(["git", "rev-list", "--max-count=1", commit, f"^{tip}"], env=env)
        return not out.strip()

    def _names(self, worktree: str, spec: str) -> list[str]:
        """Both sides of a rename, and paths unquoted, so a gate file renamed out of the gate
        globs, or one with a non-ASCII name, still matches them."""
        out = self.run(["git", "-C", worktree, *_PLAIN_DIFF, "--name-only", spec])
        return [line for line in out.splitlines() if line.strip()]

    def _change_id(self, worktree: str, base: str, head: str, path: str) -> str:
        """The branch's own change to ``path`` at ``head``, as ``git patch-id --verbatim``: equal
        for the same lines with the same context when a rebase only moves them in the file.
        Whitespace counts, since indentation changes what a YAML workflow means; main editing
        near the branch's own lines changes the context and so fails closed."""
        patch = self.run(["git", "-C", worktree, *_PLAIN_DIFF, f"{base}...{head}", "--", path])
        if not patch.strip():
            return ""
        out = self.run(["git", "-C", worktree, "patch-id", "--verbatim"], patch).split()
        if not out:  # A patch patch-id cannot read must never compare equal to another.
            raise WorldError(f"git patch-id could not read the diff of {path} at {head}")
        return out[0]

    def push_queue_ref(self, worktree: str, branch: str, head: str) -> None:
        self._gateway.push_bundle(
            self.run,
            worktree,
            self._repo(worktree),
            f"refs/factory/queue/{branch}",
            head,
            base=self._base_branch,
        )

    def queue_refs(self) -> list[dict[str, Any]]:
        out = self.run(["git", "ls-remote", "origin", "refs/factory/queue/*"])
        refs = []
        for line in out.splitlines():
            if "\t" in line:
                head, ref = line.split("\t", 1)
                refs.append({"branch": ref.removeprefix("refs/factory/queue/"), "head": head})
        return refs

    def delete_queue_ref(self, branch: str, head: str) -> None:
        safe_branch = self._validate_ref_part(branch, allow_slash=True)
        safe_head = self._validate_sha(head).lower()
        self._gateway.call(
            "ref-delete",
            {
                "repo": self._repo(self.target),
                "ref": f"refs/factory/queue/{safe_branch}",
                "expected_head": safe_head,
            },
        )

    def delete_host_record(self, host_id: str) -> None:
        # Through the gateway (already gone is done), then the local copy, so this machine
        # stops reading it before its next fetch.
        alias = self._validate_ref_part(host_id, allow_slash=False)
        self._delete_remote_ref(f"refs/factory/hosts/{alias}")

    def publish_host_record(self, record: HostRecord) -> None:
        """Publish ``host.json`` to refs/factory/hosts/<id> through the gateway, which writes
        the one-file commit; the checkout is never touched."""
        alias = self._validate_ref_part(record.id, allow_slash=False)
        body = json.dumps(record.describe(), indent=2, sort_keys=True) + "\n"
        self._gateway.call(
            "ref-publish",
            {
                "repo": self._repo(self.target),
                "ref": f"refs/factory/hosts/{alias}",
                "files": {"host.json": body},
                "message": f"Readiness of {alias}",
            },
        )

    def origin_reachable(self) -> bool:
        try:
            self.run(["git", "ls-remote", "--heads", "origin"])
        except WorldError:
            return False
        return True

    def read_file(self, worktree: str, path: str) -> str | None:
        root = Path(worktree).resolve()
        candidate = root / path
        # Refuse symlinks along the relative path inside the worktree so a linked file/directory
        # cannot supply unexpected content or diverge from git's tree paths.
        cur = root
        for part in Path(path).parts:
            cur = cur / part
            if cur.is_symlink():
                return None
        target = candidate.resolve()
        if not target.is_relative_to(root):
            return None  # Outside the worktree: never read.
        try:
            return target.read_text(encoding="utf-8")
        except (OSError, UnicodeError):
            return None

    def fetch_base(self, base: str) -> str:
        # An explicit refspec: the configured one is shared with cell worktrees, which could
        # point origin's base at their own branch.
        self.run(
            [
                "git",
                "fetch",
                "--quiet",
                "--no-tags",
                "origin",
                f"+refs/heads/{base}:refs/remotes/origin/{base}",
            ]
        )
        return self.run(["git", "rev-parse", f"refs/remotes/origin/{base}"]).strip()

    def default_branch(self) -> str:
        found = self.run(["git", "ls-remote", "--symref", "origin", "HEAD"])
        for line in found.splitlines():
            ref, _, name = line.partition("\t")
            if name == "HEAD" and ref.startswith("ref: refs/heads/"):
                return ref.removeprefix("ref: refs/heads/")
        raise WorldError("origin did not name the branch its HEAD points at")

    def file_at(self, commit: str, path: str) -> str | None:
        # ls-tree tells a path the commit does not hold (no output) from a failed read (raises).
        if not self.run(["git", "ls-tree", "--name-only", commit, "--", path]).strip():
            return None
        return self.run(["git", "show", f"{commit}:{path}"])

    def _slot_path(self, slot: str) -> str:
        """``<checkout>.factory-slots/<slot>``, beside the repository and never inside it.

        Not under ``.git``: TypeScript refuses some declarations in a project whose path has a
        ``.git`` segment (TS2883), so a slot there fails checks that pass everywhere else.
        """
        common = Path(
            self.run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"]).strip()
        )
        repository = common.parent if common.name == ".git" else common
        if not repository.name or ".git" in repository.parts:
            raise WorldError(
                f"Lane slots cannot go beside {repository}: a repository at a filesystem root or"
                " inside a .git directory (a submodule) has no place for them outside .git"
            )
        return str(repository.with_name(f"{repository.name}.factory-slots") / slot)

    def slots_dir(self) -> str:
        return str(Path(self._slot_path("slot")).parent)

    def prepare_slot(self, slot: str, branch: str, head: str) -> str:
        path = self._slot_path(slot)
        if branch:  # A queued branch; the base's coverage checks origin's head out instead.
            self.run(
                [
                    "git",
                    "fetch",
                    "--quiet",
                    "origin",
                    f"+refs/factory/queue/{branch}:refs/factory/queue/{branch}",
                ]
            )
        if not Path(path).exists():
            self.run(["git", "worktree", "add", "--force", "--detach", path, head])
        else:
            self.run(["git", "-C", path, "reset", "--hard", "--quiet"])
            self.run(["git", "-C", path, "checkout", "--force", "--detach", "--quiet", head])
        self.run(["git", "-C", path, "clean", "-fd", "--quiet"])
        return path

    def park_slot(self, slot: str, name: str) -> str:
        """Move the slot's checkout, with its git directory and the validation record kept
        there, to the lane's checkout ``name`` (``git worktree move``: a rename, so nothing is
        copied); the slot's path is free for ``prepare_slot`` to check out afresh."""
        source, target = self._slot_path(slot), self._slot_path(name)
        if Path(target).exists():
            self.remove_checkout(target)
        self.run(["git", "worktree", "move", source, target])
        return target

    def remove_checkout(self, path: str) -> None:
        """Forget one lane checkout: ``git worktree move`` renames it aside at once, keeping
        git's record of it in step, then a detached process runs ``git worktree remove --force``
        on it, so the step never waits on deleting a checkout's dependencies. Only this checkout
        is unregistered: never ``git worktree prune``, which would drop every worktree of the
        repository whose directory is missing, other sessions' among them. Absent is done."""
        place = Path(path)
        if not place.exists():
            return
        trash = place.with_name(f".removing-{place.name}-{os.getpid()}-{time.time_ns()}")
        try:
            self.run(["git", "worktree", "move", str(place), str(trash)])
        except WorldError as exc:
            if "not a working tree" not in str(exc):
                raise
            # Left behind unregistered (a crash mid-move): git has nothing to forget.
            try:
                place.rename(trash)
            except OSError as again:
                raise WorldError(f"Cannot move {path} aside to remove it: {again}") from again
        _remove_detached(self.target, trash)

    def remove_build(self, path: str) -> None:
        place = Path(path)
        if not place.exists():
            return
        trash = place.with_name(f".removing-{place.name}-{os.getpid()}-{time.time_ns()}")
        try:
            place.rename(trash)
        except OSError as exc:
            raise WorldError(f"Cannot move {path} aside to remove it: {exc}") from exc
        _remove_detached(self.target, trash, checkout=False)

    def clean_slot_paths(self, slot: str, paths: Sequence[str]) -> list[str]:
        """Remove configured ignored build directories inside ``slot``'s checkout by renaming
        each aside into the slots parent directory (never inside the worktree, where git or
        linters would see untracked ``.removing-*`` files) and deleting it in a detached process
        (lushly-dev/afd#1659).

        Only ignored directories containing no tracked files are removed; symlinks, Windows
        junctions/reparse points, mount crossings and escaping paths are never followed or
        deleted. On POSIX the walk and rename are anchored to opened ``O_NOFOLLOW`` directory
        file descriptors; on Windows each directory's reparse status and identity are verified.
        """
        if not paths:
            return []
        slot_root = Path(self._slot_path(slot))
        try:
            root_info = os.lstat(slot_root)
        except FileNotFoundError:
            return []
        except OSError as exc:
            raise WorldError(f"Cannot inspect slot checkout {slot_root}: {exc}") from exc
        if (
            _is_link_stat(root_info)
            or _is_junction(slot_root)
            or not stat.S_ISDIR(root_info.st_mode)
        ):
            return []
        safe_slot = re.sub(r"[^A-Za-z0-9._-]+", "-", slot).strip("-") or "slot"
        removed: list[str] = []
        for index, raw in enumerate(paths):
            try:
                rel = _slot_clean_path(raw)
            except ValueError as exc:
                raise WorldError(f"Invalid slot_clean_paths entry {raw!r}: {exc}") from exc
            parts = PurePosixPath(rel).parts
            # Verify the path is ignored and holds no tracked files before touching disk.
            if self.run(["git", "-C", str(slot_root), "ls-files", "--", rel]).strip():
                continue
            if not self.run(
                ["git", "-C", str(slot_root), "check-ignore", "--", rel], None, False
            ).strip():
                continue
            trash_name = (
                f".removing-slot-{safe_slot}-{index}-{parts[-1]}-{os.getpid()}-{time.time_ns()}"
            )
            trash = (
                _rename_slot_dir_posix(slot_root, parts, trash_name)
                if _DIR_FD_RENAME
                else _rename_slot_dir_windows(slot_root, parts, trash_name)
            )
            if trash is None:
                continue
            _remove_detached(self.target, trash, checkout=False)
            removed.append(rel)
        return removed

    #: The lane commits as itself. ``committer.*`` is set too: it outranks ``user.*``, so a
    #: host that configures it would otherwise commit the lane's merges as someone else.
    _IDENTITY = (
        *("-c", "user.name=botcore-factory", "-c", "user.email=factory@localhost"),
        *("-c", "committer.name=botcore-factory", "-c", "committer.email=factory@localhost"),
    )

    def _branch_author(self, path: str) -> str:
        """Who a merge of the base is authored as: the author of the branch's newest commit of
        its own (first parents only, no merges, so never an earlier merge of the lane's nor a
        commit main brought in), as ``Name <email>``.

        GitHub's own squash message credits every commit author but the pull request's with a
        ``Co-authored-by:`` line. Merging directly, the lane writes the body itself
        (``squash_body``); a merge queue writes its own and takes none, so a merge commit
        authored as ``botcore-factory`` puts that line into the queue's squash. Authored as
        the branch's own author it adds nobody. An author that cannot be read is an error,
        never a merge authored as the lane after all.
        """
        found = self.run(
            ["git", "-C", path, "log", "-1", "--first-parent", "--no-merges"]
            + ["--format=%an%n%ae", "HEAD"]
        )
        name, email = [*(line.strip() for line in found.splitlines()), "", ""][:2]
        if not name or not email:
            raise WorldError(f"The author of the branch in {path} cannot be read")
        return f"{name} <{email}>"

    def _author_merge(self, path: str, author: str) -> None:
        """Record ``author`` on the merge commit ``git merge`` just made. ``git merge`` takes no
        author, and ``GIT_AUTHOR_*`` in the lane's environment outranks any configuration;
        ``--author`` outranks both."""
        self.run(
            ["git", "-C", path, *self._IDENTITY, "commit", "--amend", "--no-edit"]
            + ["--no-verify", "--quiet", "--author", author]
        )

    def _unmerged(self, path: str) -> tuple[str, ...]:
        found = self.run(["git", "-C", path, "diff", "--name-only", "--diff-filter=U"])
        return tuple(line for line in found.splitlines() if line.strip())

    def merge_main(
        self, path: str, main: str, keep_open: Callable[[tuple[str, ...]], bool] | None = None
    ) -> MergeOutcome:
        author, before = self._branch_author(path), self.head(path)
        # A conflict exits nonzero; the unmerged paths say so, and the merge is aborted.
        # ``--no-verify`` skips the repository's pre-merge-commit and commit-msg hooks, as every
        # other commit the lane makes does: they need the hook toolchain (``npx``) on the lane
        # host's PATH, and a refusal there leaves the slot mid-merge (#4021).
        self.run(
            ["git", "-C", path, *self._IDENTITY, "merge", "--no-edit", "--no-verify", "--quiet"]
            + [main],
            None,
            False,
        )
        files = self._unmerged(path)
        if files:
            if keep_open is not None and keep_open(files):
                return MergeOutcome(False, conflicts=files, open=True)
            self.run(["git", "-C", path, "merge", "--abort"])
            return MergeOutcome(False, conflicts=files)
        # No conflict is not a merge: the base must now be in the head's history.
        if not self._ancestor(path, main):
            # A merge that stopped without conflicts (a hook refused its commit) still holds
            # MERGE_HEAD; abort it so the slot is not left mid-merge (#4021).
            self.abort_merge(path)
            raise WorldError(f"Merging {main} into the slot did not happen")
        # Only a commit this merge created is re-authored: its parents are the head it merged
        # into and the base. A fast-forward moved the head onto the base's own commit (a merge
        # commit of the base's, whose first parent may be that head, included): amending it
        # would copy main's commit, and main would no longer be in the branch's history.
        made = self.run(["git", "-C", path, "rev-list", "--parents", "-n", "1", "HEAD"]).split()
        base = self.run(["git", "-C", path, "rev-parse", "--verify", f"{main}^{{commit}}"]).strip()
        if made and made[0] not in (before, base) and made[1:] == [before, base]:
            self._author_merge(path, author)
        return MergeOutcome(True, head=self.head(path))

    def finish_merge(self, path: str) -> MergeOutcome:
        files = self._unmerged(path)
        if files:
            self.abort_merge(path)
            return MergeOutcome(False, conflicts=files)
        # A commit runs pre-commit, which a clean ``git merge`` never does: the repository's
        # hooks would check every file main brought in, before the slot is even installed.
        author = self._branch_author(path)
        self.run(
            ["git", "-C", path, *self._IDENTITY, "commit", "--no-edit", "--no-verify", "--quiet"]
            + ["--author", author]
        )
        return MergeOutcome(True, head=self.head(path))

    def abort_merge(self, path: str) -> None:
        self.run(["git", "-C", path, "merge", "--abort"], None, False)

    def _ancestor(self, path: str, commit: str) -> bool:
        try:
            self.run(["git", "-C", path, "merge-base", "--is-ancestor", commit, "HEAD"])
        except WorldError:
            return False
        return True

    def fold(self, path: str, base: str, sessions: Sequence[str] = ()) -> FoldOutcome:
        before = self.head(path)
        onto = self.run(["git", "-C", path, "rev-parse", "--verify", f"{base}^{{commit}}"]).strip()
        if not self._ancestor(path, onto):
            raise WorldError(f"The slot {path} has not merged {base}: nothing is folded")
        # The branch's own commits, oldest first: never a merge, nor a commit the base holds.
        out = self.run(
            ["git", "-C", path, "log", "--reverse", "--no-merges", "-z"]
            + ["--format=%an%x1f%ae%x1f%aI%x1f%cn%x1f%ce%x1f%B", f"{onto}..HEAD"]
        )
        own = [entry.split("\x1f", 5) for entry in out.split("\0") if entry.strip()]
        if any(len(entry) != 6 for entry in own):
            raise WorldError(f"The commits of the branch in {path} cannot be read")
        if not own:
            return FoldOutcome(
                refused=f"FOLD_REFUSED: {before} has no commit of its own past {base}, so a "
                "rebase merge would land nothing of it: commit the branch's change"
            )
        # One author is one address, whatever name each machine's git gave it.
        authors: dict[str, str] = {}
        for entry in own:
            authors.setdefault(entry[1].strip().lower(), f"{entry[0]} <{entry[1].strip()}>")
        if len(authors) > 1:
            return FoldOutcome(
                refused=f"FOLD_REFUSED: its own commits have {len(authors)} authors "
                f"({', '.join(authors.values())}), and the one commit it is folded into can "
                "credit only one: author every commit of the branch as the pull request's author"
            )
        name, email, date, committer, committer_email, _ = own[-1]
        message = fold_message([entry[5] for entry in own])
        if not message.strip():
            return FoldOutcome(
                refused="FOLD_REFUSED: its own commits fold to an empty message once "
                "Co-authored-by: lines are left out: give the branch's commit a message"
            )
        message = with_sessions(message, sessions)
        parents = self.run(["git", "-C", path, "rev-list", "--parents", "-n", "1", "HEAD"]).split()
        if (
            parents[1:] == [onto]
            and len(own) == 1
            and clean_message(own[0][5]) == message
            and self._stored_as(path, before, message)
        ):
            # Already one commit of its own on the base, whose message is the one read here.
            refusal = self._landing_refusal(path, before, message)
            return FoldOutcome(refused=refusal) if refusal else FoldOutcome(head=before)
        tree = self.tree(path)
        # ``commit-tree`` runs no hook (``git commit --no-verify`` still runs
        # ``prepare-commit-msg``, which could add a co-author), and the identity is set here:
        # ``GIT_*`` in the lane's environment would outrank any configuration.
        identity = {
            "GIT_AUTHOR_NAME": name,
            "GIT_AUTHOR_EMAIL": email,
            "GIT_AUTHOR_DATE": date,
            "GIT_COMMITTER_NAME": committer,
            "GIT_COMMITTER_EMAIL": committer_email,
        }
        made = self.run(
            ["git", "-C", path, "commit-tree", tree, "-p", onto], message, True, env=identity
        ).strip()
        found = self.run(
            ["git", "-C", path, "log", "-1", "-z"]
            + ["--format=%an%x1f%ae%x1f%cn%x1f%ce%x1f%P%x1f%T%x1f%B", made]
        ).split("\x1f", 6)
        if len(found) != 7 or found[4:6] != [onto, tree]:
            raise WorldError(f"The fold of {before} in {path} is not one commit of its tree")
        stored = [name, email, committer, committer_email]
        if found[:4] != stored:
            # git cleans an identity it stores (a quote, a stray ``;``, a leading space): one
            # another tool wrote is the branch's to fix, never a fold crediting someone else.
            return FoldOutcome(
                refused=f"FOLD_REFUSED: git would credit {found[0]} <{found[1]}> (committed by "
                f"{found[2]} <{found[3]}>) where the branch's commits say {name} <{email}> "
                f"(committed by {committer} <{committer_email}>): commit as one identity git "
                "keeps as written"
            )
        if clean_message(found[6].rstrip("\0")) != message:
            raise WorldError(f"The fold of {before} in {path} did not keep its message")
        # The commit that lands a fix says how its bug was found; the branch's own are not asked.
        refusal = self._landing_refusal(path, made, message)
        if refusal:
            return FoldOutcome(refused=refusal)
        # Moved only from the head the fold read: the slot's HEAD is detached.
        self.run(["git", "-C", path, "update-ref", "--no-deref", "HEAD", made, before])
        return FoldOutcome(head=made)

    def _stored_as(self, path: str, commit: str, message: str) -> bool:
        """Whether ``commit`` holds ``message`` byte for byte. Output is read with universal
        newlines, so a carriage return in a stored message shows as a line break; the commit is
        made again from its own headers and ``message`` (written as bytes) and compared by id."""
        raw = self.run(["git", "-C", path, "cat-file", "commit", commit])
        headers, parted, _ = raw.partition("\n\n")
        if not parted:
            return False
        args = ["git", "-C", path, "hash-object", "-t", "commit", "--stdin"]
        return self.run(args, f"{headers}\n\n{message}").strip() == commit

    def _landing_refusal(self, path: str, commit: str, message: str) -> str:
        """Why ``commit``, whose message is ``message``, cannot land: by git's subject of it."""
        subject = self.run(["git", "-C", path, "log", "-1", "--format=%s", commit])
        return found_by_refusal(message, subject.rstrip("\n"))

    def tree(self, path: str) -> str:
        return self.run(["git", "-C", path, "rev-parse", "HEAD^{tree}"]).strip()

    def diff_names(self, old: str, new: str) -> list[str]:
        out = self.run(["git", "diff", "--name-only", "-z", "--no-renames", old, new])
        return [name for name in out.split("\0") if name]

    def merges_cleanly(self, head: str, base: str) -> MergeOutcome:
        args = ["git", "merge-tree", "--write-tree", "--name-only", "--no-messages", head, base]
        try:
            out = self.run(args)  # Exit 0: clean; its first line is the merged tree.
        except WorldError:
            # Exit 1 is a conflict: the tree, then the conflicting paths. Anything else (an
            # unknown commit, a git without --write-tree) prints no conflict and is an error.
            lines = [line for line in self.run(args, None, False).splitlines() if line.strip()]
            if len(lines) < 2:
                raise
            return MergeOutcome(False, conflicts=tuple(dict.fromkeys(lines[1:])))
        lines = out.split()
        if not lines:
            raise WorldError(f"git merge-tree gave no tree for {head} onto {base}")
        return MergeOutcome(True, head=lines[0])

    def push_head(
        self, path: str, branch: str, head: str, lease: str | None, *, no_verify: bool = False
    ) -> None:
        """Push the validated checkout's exact commit to ``refs/heads/<branch>`` through the
        factory gateway (``POST /uploads`` + ``branch-push``). Never falls back to ``git push``.

        A slot stays reserved until pushed. Refuse unexpected reuse, and pass the exact head
        SHA so even a concurrent checkout change cannot substitute another commit. Because
        pushes travel as bundles through the gateway, the branch's local ``pre-push`` hook
        never runs on the lane host (satisfying ``no_verify=True`` inherently).
        """
        _ = no_verify
        if self.head(path) != head:
            raise WorldError(f"Validation checkout {path} no longer holds {head}; validate again")
        self._gateway.push_bundle(
            self.run,
            path,
            self._repo(path),
            f"refs/heads/{branch}",
            head,
            base=self._base_branch,
            expected_head=lease,
        )


#: Windows ``FILE_ATTRIBUTE_REPARSE_POINT`` flag: identifies NTFS junctions and symlinks on 3.11+.
REPARSE_POINT = 0x400
_DIR_FD_RENAME = (
    os.name != "nt"
    and os.open in os.supports_dir_fd
    and os.stat in os.supports_dir_fd
    and os.rename in os.supports_dir_fd
    and hasattr(os, "O_NOFOLLOW")
)


def _is_link_stat(info: os.stat_result) -> bool:
    if stat.S_ISLNK(info.st_mode):
        return True
    return bool(getattr(info, "st_file_attributes", 0) & REPARSE_POINT)


def _is_junction(path: Path) -> bool:
    """True for Windows NTFS directory junctions/reparse points on Python 3.11+."""
    try:
        if _is_link_stat(os.lstat(path)):
            return True
    except OSError:
        return False
    check = getattr(path, "is_junction", None)
    try:
        return bool(check()) if check is not None else False
    except OSError:
        return False


def _rename_slot_dir_posix(slot_root: Path, parts: tuple[str, ...], trash_name: str) -> Path | None:
    """Walk ``parts`` inside ``slot_root`` using opened ``O_NOFOLLOW`` directory fds and
    atomically rename the final directory into ``slot_root.parent``."""
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
    parent_fd: int | None = None
    cur_fd: int | None = None
    try:
        try:
            parent_fd = os.open(slot_root.parent, flags)
            cur_fd = os.open(slot_root.name, flags, dir_fd=parent_fd)
        except FileNotFoundError:
            return None
        except OSError as exc:
            if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                return None
            raise WorldError(f"Cannot open slot checkout {slot_root}: {exc}") from exc
        parent_dev = os.fstat(parent_fd).st_dev
        root_dev = os.fstat(cur_fd).st_dev
        if parent_dev != root_dev:
            return None
        for part in parts[:-1]:
            try:
                next_fd = os.open(part, flags, dir_fd=cur_fd)
            except FileNotFoundError:
                return None
            except OSError as exc:
                if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                    return None
                raise WorldError(f"Cannot open {part} in {slot_root}: {exc}") from exc
            os.close(cur_fd)
            cur_fd = next_fd
            if os.fstat(cur_fd).st_dev != root_dev:
                return None
        leaf = parts[-1]
        try:
            info = os.stat(leaf, dir_fd=cur_fd, follow_symlinks=False)
        except FileNotFoundError:
            return None
        except OSError as exc:
            raise WorldError(f"Cannot inspect {leaf} in {slot_root}: {exc}") from exc
        if _is_link_stat(info) or not stat.S_ISDIR(info.st_mode) or info.st_dev != root_dev:
            return None
        try:
            os.rename(leaf, trash_name, src_dir_fd=cur_fd, dst_dir_fd=parent_fd)
        except FileNotFoundError:
            return None
        except OSError as exc:
            raise WorldError(f"Cannot move {slot_root.joinpath(*parts)} aside: {exc}") from exc
        return slot_root.parent / trash_name
    finally:
        if cur_fd is not None:
            os.close(cur_fd)
        if parent_fd is not None:
            os.close(parent_fd)


def _rename_slot_dir_windows(
    slot_root: Path, parts: tuple[str, ...], trash_name: str
) -> Path | None:
    """Verify non-reparse status, containment and parent identity along ``parts`` inside
    ``slot_root`` before renaming into ``slot_root.parent``."""
    try:
        root_info = os.lstat(slot_root)
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise WorldError(f"Cannot inspect slot checkout {slot_root}: {exc}") from exc
    if _is_link_stat(root_info) or _is_junction(slot_root) or not stat.S_ISDIR(root_info.st_mode):
        return None
    try:
        resolved_root = slot_root.resolve()
    except (OSError, RuntimeError) as exc:
        raise WorldError(f"Cannot resolve slot checkout {slot_root}: {exc}") from exc
    cur = slot_root
    parent_id = (root_info.st_dev, root_info.st_ino)
    for index, part in enumerate(parts):
        cur = cur / part
        try:
            info = os.lstat(cur)
        except FileNotFoundError:
            return None
        except OSError as exc:
            raise WorldError(f"Cannot inspect {cur}: {exc}") from exc
        if _is_link_stat(info) or _is_junction(cur) or not stat.S_ISDIR(info.st_mode):
            return None
        if index < len(parts) - 1:
            parent_id = (info.st_dev, info.st_ino)
    try:
        resolved_target = cur.resolve()
    except (OSError, RuntimeError) as exc:
        raise WorldError(f"Cannot resolve {cur}: {exc}") from exc
    if resolved_target == resolved_root or not resolved_target.is_relative_to(resolved_root):
        return None
    try:
        parent_now = os.lstat(cur.parent)
        target_now = os.lstat(cur)
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise WorldError(f"Cannot re-verify {cur}: {exc}") from exc
    if (
        (parent_now.st_dev, parent_now.st_ino) != parent_id
        or _is_link_stat(parent_now)
        or _is_junction(cur.parent)
        or _is_link_stat(target_now)
        or _is_junction(cur)
        or not stat.S_ISDIR(target_now.st_mode)
    ):
        return None
    trash = slot_root.parent / trash_name
    try:
        cur.rename(trash)
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise WorldError(f"Cannot move {cur} aside to remove it: {exc}") from exc
    return trash


def _remove_detached(repository: str, path: Path, *, checkout: bool = True) -> None:
    """``git worktree remove --force`` the checkout at ``path`` (only a ``checkout``) in a
    process of its own that outlives the lane step, then delete whatever is left (best effort:
    a leftover ``.removing-*`` directory holds no lane state)."""
    options: dict[str, Any]
    if sys.platform == "win32":
        options = {
            "creationflags": subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
        }
    else:
        options = {"start_new_session": True}
    code = (
        "import os, shutil, stat, subprocess, sys\n"
        "path = sys.argv[2]\n"
        "if sys.argv[3] == 'checkout':\n"
        "    subprocess.run(['git', '-C', sys.argv[1], 'worktree', 'remove', '--force',"
        " path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)\n"
        "def _unlink_reparse(p):\n"
        "    try:\n"
        "        info = os.lstat(p)\n"
        "    except OSError:\n"
        "        return False\n"
        "    is_link = stat.S_ISLNK(info.st_mode) or bool(\n"
        "        getattr(info, 'st_file_attributes', 0) & 0x400\n"
        "    )\n"
        "    if not is_link:\n"
        "        return False\n"
        "    try:\n"
        "        os.rmdir(p) if stat.S_ISDIR(info.st_mode) else os.unlink(p)\n"
        "    except OSError:\n"
        "        pass\n"
        "    return True\n"
        "def _rm(root):\n"
        "    if _unlink_reparse(root):\n"
        "        return\n"
        "    if os.path.isfile(root):\n"
        "        try:\n"
        "            os.unlink(root)\n"
        "        except OSError:\n"
        "            pass\n"
        "        return\n"
        "    if os.name == 'nt':\n"
        "        for cur, dirs, _files in os.walk(root, topdown=True, followlinks=False):\n"
        "            keep = []\n"
        "            for d in dirs:\n"
        "                full = os.path.join(cur, d)\n"
        "                if not _unlink_reparse(full):\n"
        "                    keep.append(d)\n"
        "            dirs[:] = keep\n"
        "    shutil.rmtree(root, ignore_errors=True)\n"
        "_rm(path)\n"
    )
    try:
        subprocess.Popen(  # noqa: S603 - an argument list, no shell
            [sys.executable, "-c", code, repository, str(path), "checkout" if checkout else "dir"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            **options,
        )
    except OSError as exc:
        raise WorldError(f"Cannot start removing {path}: {exc}") from exc


def real_world(
    target: Path,
    *,
    caches: Path | None = None,
    config: Any | None = None,
    gateway: GatewayClient | None = None,
    default_route: str | None = None,
    base_branch: str | None = None,
) -> World:
    """The world for a repository checked out at ``target``."""
    from botcore_factory.cell_instances import HostInstanceInspector
    from botcore_factory.loam_os import HttpLoamOsHost, default_workspace

    run = make_runner(str(target))
    clock = SystemClock()
    processes = OsProcesses()
    resolved_base = (
        base_branch
        if base_branch is not None
        else str(getattr(config, "base_branch", "main") or "main")
    )
    bridge = GatewayBridge(gateway, default_route=default_route)
    github = GhGitHub(run, gateway=bridge)
    loam_os = None
    if config is not None and getattr(config, "validate_in", "slot") == "machine":
        loam_os = HttpLoamOsHost(
            default_workspace(config), explicit_url=getattr(config, "machine_url", None)
        )
    trunk = None
    if config is not None and getattr(config, "landing", "github") == "trunk":
        trunk_repo = getattr(config, "trunk_repo", None)
        if not trunk_repo:
            raise WorldError("landing='trunk' requires trunk_repo in [plugins.factory]")
        from botcore_factory.trunk_git import BareTrunk

        # Note: real-repository cut-over also requires gateway branch-push targeting the trunk
        # host (tracked separately from T1 job 01 / #3848).
        trunk = BareTrunk(
            trunk_repo,
            owner_emails=getattr(config, "trunk_owner_emails", ()),
        )
    plans = T3Plans(clock, caches)
    return World(
        github=github,
        git=CliGit(
            run,
            str(target),
            gateway=bridge,
            repository=github.repository,
            base_branch=resolved_base,
        ),
        clock=clock,
        machine=LocalMachine(run),
        plans=plans,
        processes=processes,
        validation_lock=ValidationLock(processes=processes, clock=clock),
        webhook=HttpWebhook(),
        loam_os=loam_os,
        trunk=trunk,
        instance_inspector=HostInstanceInspector(settings_path=plans.settings),
    )
