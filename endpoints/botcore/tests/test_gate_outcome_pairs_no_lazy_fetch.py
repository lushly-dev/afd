"""Pairing never fetches a commit it does not hold.

Heads in a gate-outcome record come from every collecting machine, so a checkout often lacks
some. In a partial clone, git fetches a missing object from the promisor remote when asked
about it: one request per object, sending the commit id out, which on Hero's checkout slowed
the first 0.19.0 collection to about a second a head. Pairing only asks whether the checkout
holds a commit, so it reads a missing one as missing.
"""

from __future__ import annotations

import os
import subprocess
from pathlib import Path

import pytest

from botcore.commands.gate_outcome import pairs_diff

GIT = ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid"]
GIT += ["-c", "commit.gpgsign=false"]


def _git_version() -> tuple[int, ...]:
    out = subprocess.run(["git", "--version"], capture_output=True, text=True, check=True).stdout
    return tuple(int(part) for part in out.split()[2].split(".")[:2])


# git ignores GIT_NO_LAZY_FETCH before 2.44, and fetches as it always did
pytestmark = pytest.mark.skipif(_git_version() < (2, 44), reason="GIT_NO_LAZY_FETCH needs git 2.44")


def _commit(repo: Path, message: str) -> str:
    subprocess.run([*GIT, "commit", "-q", "--allow-empty", "-m", message], cwd=repo, check=True)
    return subprocess.run(
        ["git", "rev-parse", "HEAD"], cwd=repo, check=True, capture_output=True, text=True
    ).stdout.strip()


def _partial_clone_missing_a_commit(tmp_path: Path) -> tuple[Path, str, str]:
    upstream = tmp_path / "upstream"
    subprocess.run(["git", "init", "-q", "-b", "main", str(upstream)], check=True)
    for key in ("uploadpack.allowFilter", "uploadpack.allowAnySHA1InWant"):
        subprocess.run(["git", "config", key, "true"], cwd=upstream, check=True)
    held = _commit(upstream, "held")
    clone = tmp_path / "clone"
    subprocess.run(
        ["git", "clone", "-q", "--filter=blob:none", upstream.as_uri(), str(clone)], check=True
    )
    missing = _commit(upstream, "only upstream")
    return clone, held, missing


def _holds(repo: Path, sha: str) -> bool:
    return (
        subprocess.run(
            ["git", "cat-file", "-e", f"{sha}^{{object}}"],
            cwd=repo,
            env={**os.environ, "GIT_NO_LAZY_FETCH": "1"},
            capture_output=True,
            check=False,
        ).returncode
        == 0
    )


def test_a_missing_commit_is_missing_and_never_fetched(tmp_path: Path) -> None:
    clone, held, missing = _partial_clone_missing_a_commit(tmp_path)
    assert pairs_diff.git_has_object(clone, held) is True
    assert pairs_diff.git_has_object(clone, missing) is False
    assert pairs_diff.git_is_ancestor(clone, held, missing) is None
    assert not _holds(clone, missing)  # the checks above fetched nothing


def test_head_ancestry_reads_a_missing_head_as_missing(tmp_path: Path) -> None:
    clone, held, missing = _partial_clone_missing_a_commit(tmp_path)
    is_ancestor = pairs_diff.head_ancestry(clone, [held, missing])
    assert is_ancestor is not None
    assert is_ancestor(held, held) is True
    assert is_ancestor(held, missing) is None
    assert not _holds(clone, missing)


def test_a_diff_git_cannot_read_is_unreadable_not_unchanged(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    subprocess.run(["git", "init", "-q", "-b", "main", str(repo)], check=True)
    (repo / "tests").mkdir()
    test_file = repo / "tests" / "test_x.py"
    test_file.write_text("def test_x():\n    assert True\n", encoding="utf-8")
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
    failed = _commit(repo, "failed")
    test_file.write_text("def test_x():\n    pass\n", encoding="utf-8")
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
    passed = _commit(repo, "passed")
    real = pairs_diff._git_run  # noqa: SLF001

    def without_blobs(root: Path, args: list[str]) -> str | None:
        return None if args[0] == "diff" else real(root, args)

    monkeypatch.setattr(pairs_diff, "_git_run", without_blobs)
    read = pairs_diff._compute_local_git_diff(  # noqa: SLF001
        repo, failed, passed, None, "ci.yml", None, []
    )
    assert read is None  # the caller falls back, rather than reading no test change
