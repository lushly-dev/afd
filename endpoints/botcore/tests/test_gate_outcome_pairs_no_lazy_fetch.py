"""Pairing never fetches a commit it does not hold.

Heads in a gate-outcome record come from every collecting machine, so a checkout often lacks
some. In a partial clone, git fetches a missing object from the promisor remote when asked
about it: one request per object, sending the commit id out, which on Hero's checkout slowed
the first 0.19.0 collection to about a second a head. Pairing only asks whether the checkout
holds a commit, so it reads a missing one as missing: on git 2.44 and later because it sets
`GIT_NO_LAZY_FETCH`, and on an older git, which ignores that, because the fetch git starts is
refused every transport (lushly-dev/afd#4643).
"""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

from botcore.commands.gate_outcome import pairs_diff

GIT = ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid"]
GIT += ["-c", "commit.gpgsign=false"]


_REAL_ENV = pairs_diff._git_env  # noqa: SLF001


@pytest.fixture(params=["as set", "ignored"])
def lazy_fetch_variable(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> str:
    """Each test runs as this machine's git takes `GIT_NO_LAZY_FETCH`, and once as a git older
    than 2.44 does, which ignores it: the variable is not given at all. There the caller also
    allows the transport in every way it can, and pairing's refusal still stands."""
    if request.param == "ignored":
        monkeypatch.setenv("GIT_ALLOW_PROTOCOL", "file")
        monkeypatch.setenv("GIT_CONFIG_PARAMETERS", "'protocol.file.allow'='always'")

        def without() -> dict[str, str]:
            env = _REAL_ENV()
            del env["GIT_NO_LAZY_FETCH"]
            return env

        monkeypatch.setattr(pairs_diff, "_git_env", without)
    return str(request.param)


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
    """Whether `repo` has `sha` in its own object store. Listing the store fetches nothing,
    on any git."""
    listed = subprocess.run(
        ["git", "cat-file", "--batch-all-objects", "--batch-check=%(objectname)"],
        cwd=repo,
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    return sha in listed.split()


def test_a_missing_commit_is_missing_and_never_fetched(tmp_path: Path, lazy_fetch_variable) -> None:
    clone, held, missing = _partial_clone_missing_a_commit(tmp_path)
    assert pairs_diff.git_has_object(clone, held) is True
    assert pairs_diff.git_has_object(clone, missing) is False
    assert pairs_diff.git_is_ancestor(clone, held, missing) is None
    assert _holds(clone, held) and not _holds(clone, missing)  # the checks fetched nothing


def test_head_ancestry_reads_a_missing_head_as_missing(tmp_path: Path, lazy_fetch_variable) -> None:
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
