"""Ancestry for local failure-to-pass pairing, answered once for a pass.

`build_local_pairs` compares each verify run with every open streak of its check. Asking git
pair by pair (`git_is_ancestor`, up to three processes each) ran for hours on a week of three
machines' runs, and the hourly job stopped the step after 300 silent seconds. `head_ancestry`
answers every pair from two git processes; `_local_ancestry` falls back to asking each pair
once when git cannot give the history.
"""

from __future__ import annotations

import itertools
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

from botcore.commands.gate_outcome import pairs, pairs_diff

GIT = ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid"]
GIT += ["-c", "commit.gpgsign=false"]
MISSING = "0123456789abcdef0123456789abcdef01234567"


def _commit(repo: Path, message: str) -> str:
    subprocess.run([*GIT, "commit", "-q", "--allow-empty", "-m", message], cwd=repo, check=True)
    return subprocess.run(
        ["git", "rev-parse", "HEAD"], cwd=repo, check=True, capture_output=True, text=True
    ).stdout.strip()


@pytest.fixture
def history(tmp_path: Path) -> tuple[Path, dict[str, str]]:
    """a - b - c on main, d off a on a side branch, and m merging side into main, so that d
    reaches m through m's second parent."""
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-q", "-b", "main", str(repo)], check=True)
    heads = {"a": _commit(repo, "a")}
    heads["b"] = _commit(repo, "b")
    heads["c"] = _commit(repo, "c")
    subprocess.run(["git", "checkout", "-q", "-b", "side", heads["a"]], cwd=repo, check=True)
    heads["d"] = _commit(repo, "d")
    subprocess.run(["git", "checkout", "-q", "main"], cwd=repo, check=True)
    subprocess.run([*GIT, "merge", "-q", "--no-ff", "-m", "m", "side"], cwd=repo, check=True)
    heads["m"] = subprocess.run(
        ["git", "rev-parse", "HEAD"], cwd=repo, check=True, capture_output=True, text=True
    ).stdout.strip()
    subprocess.run([*GIT, "tag", "-a", "-m", "t", "tag-b", heads["b"]], cwd=repo, check=True)
    return repo, heads


def test_head_ancestry_agrees_with_git_for_every_pair(history: tuple[Path, dict[str, str]]) -> None:
    repo, heads = history
    # a short name and a tag for commits also named in full, beside one git does not hold
    names = [*heads.values(), heads["c"][:12], "tag-b", MISSING]
    is_ancestor = pairs_diff.head_ancestry(repo, names)
    assert is_ancestor is not None
    for earlier, later in itertools.product(names, names):
        assert is_ancestor(earlier, later) == pairs_diff.git_is_ancestor(repo, earlier, later), (
            earlier,
            later,
        )
    assert is_ancestor(heads["a"], heads["c"]) is True
    assert is_ancestor(heads["c"], heads["a"]) is False
    assert is_ancestor(heads["d"], heads["c"]) is False
    assert is_ancestor(heads["a"], heads["d"]) is True
    assert is_ancestor(heads["d"], heads["m"]) is True  # through the merge's second parent
    assert is_ancestor("tag-b", heads["c"]) is True
    assert is_ancestor(heads["c"][:12], heads["c"]) is True
    assert is_ancestor(MISSING, heads["c"]) is None


def test_head_ancestry_stops_at_a_shallow_boundary_as_git_does(
    history: tuple[Path, dict[str, str]], tmp_path: Path
) -> None:
    repo, heads = history
    shallow = tmp_path / "shallow"
    subprocess.run(
        ["git", "clone", "-q", "--depth", "2", "--branch", "main", repo.as_uri(), str(shallow)],
        check=True,
    )
    names = list(heads.values())
    is_ancestor = pairs_diff.head_ancestry(shallow, names)
    assert is_ancestor is not None
    for earlier, later in itertools.product(names, names):
        assert is_ancestor(earlier, later) == pairs_diff.git_is_ancestor(shallow, earlier, later), (
            earlier,
            later,
        )


def test_a_pass_asks_git_twice_not_once_per_pair(
    history: tuple[Path, dict[str, str]], monkeypatch: pytest.MonkeyPatch
) -> None:
    repo, heads = history
    started: list[list[str]] = []
    real_run = subprocess.run

    def counting(args: list[str], **kwargs: object) -> subprocess.CompletedProcess:
        started.append(list(args))
        return real_run(args, **kwargs)  # type: ignore[call-overload]

    monkeypatch.setattr(pairs_diff.subprocess, "run", counting)
    monkeypatch.setattr(pairs, "git_is_ancestor", lambda *_: pytest.fail("asked git for one pair"))
    observations = [SimpleNamespace(head=head) for head in heads.values()]
    is_ancestor = pairs._local_ancestry(repo, observations)  # noqa: SLF001
    assert is_ancestor is not None
    for earlier, later in itertools.product(heads.values(), heads.values()):
        is_ancestor(earlier, later)
    assert len(started) == 2  # noqa: PLR2004 - cat-file, then rev-list


def test_without_the_history_each_pair_is_asked_once(
    history: tuple[Path, dict[str, str]], monkeypatch: pytest.MonkeyPatch
) -> None:
    repo, heads = history
    asked: list[tuple[str, str]] = []

    def one(root: Path, earlier: str, later: str) -> bool | None:
        asked.append((earlier, later))
        return pairs_diff.git_is_ancestor(root, earlier, later)

    monkeypatch.setattr(pairs, "head_ancestry", lambda *_: None)
    monkeypatch.setattr(pairs, "git_is_ancestor", one)
    is_ancestor = pairs._local_ancestry(repo, [SimpleNamespace(head=h) for h in heads.values()])  # noqa: SLF001
    assert is_ancestor is not None
    for _ in range(3):
        assert is_ancestor(heads["a"], heads["c"]) is True
        assert is_ancestor(heads["d"], heads["c"]) is False
    assert asked == [(heads["a"], heads["c"]), (heads["d"], heads["c"])]


def test_head_ancestry_is_none_outside_a_repository(tmp_path: Path) -> None:
    assert pairs_diff.head_ancestry(tmp_path, [MISSING]) is None
