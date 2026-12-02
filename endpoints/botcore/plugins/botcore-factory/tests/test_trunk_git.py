"""Real bare-repository git tests for Local Trunk: fold, merge-tree and atomic CAS.

Every test builds a throwaway bare repository in ``tmp_path`` with invented fixture commits.
No network, remote or private repository data is touched.
"""

from __future__ import annotations

import os
import threading
from pathlib import Path

import pytest

from botcore_factory.real_run import make_runner
from botcore_factory.trunk_git import (
    GREEN_REF,
    BareTrunk,
    land_candidate,
    rewrite_closing_keywords,
    with_change_trailers,
)


def _clean_git_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in list(os.environ):
        if key.startswith("GIT_"):
            monkeypatch.delenv(key)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)


def _setup_bare_and_seed(tmp_path: Path) -> tuple[Path, Path, str]:
    """Create a bare repo with an initial commit on ``refs/heads/main`` and a seed checkout."""
    bare = tmp_path / "trunk.git"
    seed = tmp_path / "seed"
    seed.mkdir()
    run = make_runner(str(tmp_path))
    run(["git", "init", "--bare", "--initial-branch=main", str(bare)])
    run(["git", "init", "--initial-branch=main", str(seed)])
    srun = make_runner(str(seed))
    srun(["git", "config", "user.name", "Owner Name"])
    srun(["git", "config", "user.email", "owner@example.test"])
    srun(["git", "remote", "add", "origin", str(bare)])
    (seed / "shared.txt").write_text("line1\nline2\n", encoding="utf-8")
    (seed / "alpha.txt").write_text("alpha-base\n", encoding="utf-8")
    (seed / "beta.txt").write_text("beta-base\n", encoding="utf-8")
    srun(["git", "add", "."])
    srun(["git", "commit", "-m", "chore: initial base"])
    srun(["git", "push", "origin", "main"])
    base = srun(["git", "rev-parse", "HEAD"]).strip()
    return bare, seed, base


def _commit_branch(
    bare: Path,
    tmp_path: Path,
    name: str,
    base: str,
    files: dict[str, str],
    message: str,
    *,
    author: tuple[str, str] = ("Owner Name", "owner@example.test"),
    push: bool = True,
) -> tuple[Path, str]:
    wt = tmp_path / f"wt-{name}"
    run = make_runner(str(tmp_path))
    run(["git", "clone", str(bare), str(wt)])
    wrun = make_runner(str(wt))
    author_name, author_email = author
    wrun(["git", "config", "user.name", author_name])
    wrun(["git", "config", "user.email", author_email])
    wrun(["git", "checkout", "-b", name, base])
    for rel, content in files.items():
        path = wt / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
    wrun(["git", "add", "."])
    wrun(["git", "commit", "-m", message])
    head = wrun(["git", "rev-parse", "HEAD"]).strip()
    if push:
        wrun(["git", "push", "origin", f"{head}:refs/factory/queue/{name}"])
    return wt, head


def test_clean_landing_folds_commit_strips_coauthor_and_rewrites_closing_keywords(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, _, base = _setup_bare_and_seed(tmp_path)
    msg = (
        "feat: update alpha\n\nCloses #42\n\n"
        "Assisted-by: Claude Code\nCo-authored-by: Bot <bot@example.test>\n"
    )
    wt, _ = _commit_branch(
        bare,
        tmp_path,
        "feat-clean",
        base,
        {"alpha.txt": "alpha-v1\n"},
        msg,
        push=False,
    )
    wrun = make_runner(str(wt))
    (wt / "alpha.txt").write_text("alpha-v2\n", encoding="utf-8")
    wrun(["git", "add", "alpha.txt"])
    wrun(["git", "commit", "-m", "chore: polish alpha"])
    head = wrun(["git", "rev-parse", "HEAD"]).strip()
    wrun(["git", "push", "origin", f"{head}:refs/factory/queue/feat-clean"])

    trunk = BareTrunk(bare, owner_emails=("owner@example.test",))
    assert trunk.tip() == base
    assert trunk.green() is None

    outcome = land_candidate(
        trunk,
        head,
        change="c-101",
        issues=[42],
        sessions=["thread-1"],
    )
    assert outcome.landed is True
    assert outcome.attempts == 1
    assert outcome.base == base
    assert trunk.tip() == outcome.commit

    brun = make_runner(str(bare))
    # One parent (base), zero checkouts, exact folded content and message rules.
    parents = brun(
        ["git", "--git-dir", str(bare), "log", "-1", "--format=%P", outcome.commit]
    ).strip()
    assert parents == base
    author = brun(
        ["git", "--git-dir", str(bare), "log", "-1", "--format=%an <%ae>", outcome.commit]
    ).strip()
    assert author == "Owner Name <owner@example.test>"
    body = brun(["git", "--git-dir", str(bare), "log", "-1", "--format=%B", outcome.commit])
    assert "Co-authored-by" not in body
    assert "Closes #42" not in body
    assert "Refs #42" in body
    assert "Change: c-101" in body
    assert "Assisted-by: Claude Code" in body
    assert "Factory-session: sha256:" in body
    content = brun(["git", "--git-dir", str(bare), "show", f"{outcome.commit}:alpha.txt"])
    assert content == "alpha-v2\n"
    # Setting green ref is readable via trunk.green().
    brun(["git", "--git-dir", str(bare), "update-ref", GREEN_REF, outcome.commit])
    assert trunk.green() == outcome.commit


def test_conflict_names_conflicting_files_in_bare_and_worktree_check(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, _, base = _setup_bare_and_seed(tmp_path)
    _, first_head = _commit_branch(
        bare, tmp_path, "first", base, {"shared.txt": "first-edit\nline2\n"}, "feat: first edit"
    )
    wt_second, second_head = _commit_branch(
        bare,
        tmp_path,
        "second",
        base,
        {"shared.txt": "second-edit\nline2\n"},
        "feat: second edit",
        push=False,
    )
    trunk = BareTrunk(bare)
    first = land_candidate(trunk, first_head, change="c-1")
    assert first.landed is True
    new_tip = trunk.tip()

    # Worktree check_merge finds the conflict without mutating bare refs or requiring push.
    checked = trunk.check_merge(second_head, new_tip, worktree=str(wt_second))
    assert checked.clean is False
    assert checked.conflicts == ("shared.txt",)
    assert trunk.tip() == new_tip

    # Pushing and building candidate in bare repo also reports the exact conflicting file.
    wrun = make_runner(str(wt_second))
    wrun(["git", "push", "origin", f"{second_head}:refs/factory/queue/second"])
    cand = trunk.build_candidate(second_head, new_tip, change="c-2")
    assert cand.clean is False
    assert cand.conflicts == ("shared.txt",)
    assert trunk.tip() == new_tip


def test_compare_and_swap_loses_to_moved_main_and_rebuilds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, _, base = _setup_bare_and_seed(tmp_path)
    _, head_a = _commit_branch(
        bare, tmp_path, "branch-a", base, {"alpha.txt": "alpha-new\n"}, "feat: change alpha"
    )
    _, head_b = _commit_branch(
        bare, tmp_path, "branch-b", base, {"beta.txt": "beta-new\n"}, "feat: change beta"
    )
    trunk = BareTrunk(bare)
    # Land A first, moving main past base.
    res_a = land_candidate(trunk, head_a, change="c-1")
    assert res_a.landed is True
    tip_after_a = trunk.tip()
    assert tip_after_a != base

    # Build B against stale base: direct CAS loses, reporting tip_after_a.
    stale_cand = trunk.build_candidate(head_b, base, change="c-2")
    assert stale_cand.clean is True
    lost = trunk.compare_and_swap("refs/heads/main", stale_cand.commit, base)
    assert lost.landed is False
    assert lost.current == tip_after_a

    # land_candidate starting from the stale base detects the loss, rebuilds on tip_after_a, lands.
    res_b = land_candidate(trunk, head_b, change="c-2", expected_base=base)
    assert res_b.landed is True
    assert res_b.attempts == 2
    assert res_b.base == tip_after_a
    assert trunk.tip() == res_b.commit

    brun = make_runner(str(bare))
    assert (
        brun(["git", "--git-dir", str(bare), "show", f"{res_b.commit}:alpha.txt"]) == "alpha-new\n"
    )
    assert brun(["git", "--git-dir", str(bare), "show", f"{res_b.commit}:beta.txt"]) == "beta-new\n"


def test_two_landers_racing_exactly_one_wins_and_other_rebuilds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, _, base = _setup_bare_and_seed(tmp_path)
    _, head_a = _commit_branch(
        bare, tmp_path, "race-a", base, {"alpha.txt": "race-alpha\n"}, "feat: race alpha"
    )
    _, head_b = _commit_branch(
        bare, tmp_path, "race-b", base, {"beta.txt": "race-beta\n"}, "feat: race beta"
    )

    barrier = threading.Barrier(2)
    first_cas_results: dict[str, bool] = {}
    outcomes: dict[str, object] = {}
    errors: list[BaseException] = []

    class SynchronizedTrunk(BareTrunk):
        def __init__(self, bare_dir: Path, label: str) -> None:
            super().__init__(bare_dir)
            self._label = label
            self._first = True

        def compare_and_swap(self, ref: str, new_sha: str, old_sha: str):
            if self._first:
                self._first = False
                # Hold both landers until both have built candidates on the exact same base.
                barrier.wait(timeout=15)
                result = super().compare_and_swap(ref, new_sha, old_sha)
                first_cas_results[self._label] = result.landed
                return result
            return super().compare_and_swap(ref, new_sha, old_sha)

    def worker(label: str, head: str, change_id: str) -> None:
        try:
            outcomes[label] = land_candidate(
                SynchronizedTrunk(bare, label), head, change=change_id, expected_base=base
            )
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    t_a = threading.Thread(target=worker, args=("a", head_a, "c-10"))
    t_b = threading.Thread(target=worker, args=("b", head_b, "c-11"))
    t_a.start()
    t_b.start()
    t_a.join(timeout=30)
    t_b.join(timeout=30)

    assert not errors, errors
    assert sorted(first_cas_results.values()) == [False, True]
    out_a = outcomes["a"]
    out_b = outcomes["b"]
    assert out_a.landed is True and out_b.landed is True  # type: ignore[attr-defined]
    assert sorted([out_a.attempts, out_b.attempts]) == [1, 2]  # type: ignore[attr-defined]

    # Final tip contains both edits and linear history base -> winner -> rebuilt loser.
    brun = make_runner(str(bare))
    final_tip = BareTrunk(bare).tip()
    assert brun(["git", "--git-dir", str(bare), "show", f"{final_tip}:alpha.txt"]) == "race-alpha\n"
    assert brun(["git", "--git-dir", str(bare), "show", f"{final_tip}:beta.txt"]) == "race-beta\n"
    history = brun(["git", "--git-dir", str(bare), "rev-list", f"{base}..{final_tip}"]).splitlines()
    assert len(history) == 2


def test_fold_refusals_for_empty_branch_multi_author_and_fix_without_found_by(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, _, base = _setup_bare_and_seed(tmp_path)
    trunk = BareTrunk(bare, owner_emails=("owner@example.test",))

    # Empty branch (same commit as base)
    empty = trunk.build_candidate(base, base, change="c-1")
    assert empty.clean is False and "FOLD_REFUSED" in empty.refused

    # Wrong author
    _, other_head = _commit_branch(
        bare,
        tmp_path,
        "other-author",
        base,
        {"alpha.txt": "other\n"},
        "feat: other author",
        author=("Other", "other@example.test"),
    )
    wrong = trunk.build_candidate(other_head, base, change="c-2")
    assert wrong.clean is False and "owner" in wrong.refused.lower()

    # fix: without Found-by:
    _, fix_head = _commit_branch(
        bare, tmp_path, "bad-fix", base, {"alpha.txt": "fixed\n"}, "fix: missing found-by"
    )
    no_fb = trunk.build_candidate(fix_head, base, change="c-3")
    assert no_fb.clean is False and "Found-by" in no_fb.refused


def test_rewrite_closing_keywords() -> None:
    text = (
        "Summary\n\n"
        "Closes #12\n"
        "Fixes: #34 and resolves #56.\n"
        "Closes lushly-dev/afd#3848\n"
        "Fixes https://github.com/lushly-dev/afd/issues/99\n"
    )
    rewritten = rewrite_closing_keywords(text)
    assert "Closes" not in rewritten and "Fixes" not in rewritten and "resolves" not in rewritten
    assert "Refs #12" in rewritten and "Refs #34" in rewritten and "Refs #56" in rewritten
    assert "Refs lushly-dev/afd#3848" in rewritten
    assert "Refs https://github.com/lushly-dev/afd/issues/99" in rewritten

    # Word-boundary issue check: #12 is still added when the message only mentions #123.
    with_trailers = with_change_trailers("feat: touch #123", "c-5", issues=[12, 123])
    assert "Refs: #12" in with_trailers
    assert "Refs: #123" not in with_trailers


def test_changed_files_reads_moved_bare_tip_with_relative_bare_dir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, _, base = _setup_bare_and_seed(tmp_path)
    _, head_a = _commit_branch(
        bare, tmp_path, "first", base, {"alpha.txt": "alpha-moved\n"}, "feat: advance main"
    )
    wt_b, _ = _commit_branch(
        bare,
        tmp_path,
        "second",
        base,
        {"beta.txt": "beta-changed\n"},
        "feat: touch beta",
        push=False,
    )
    # Land first into bare trunk so bare main advances past what wt_b knows about.
    monkeypatch.chdir(tmp_path)
    trunk = BareTrunk(Path("trunk.git"))
    assert land_candidate(trunk, head_a, change="c-1").landed is True
    moved_tip = trunk.tip()
    assert moved_tip != base

    # BareTrunk.changed_files resolves moved_tip via bare_dir alternates from a relative path.
    assert trunk.changed_files(str(wt_b), moved_tip) == ["beta.txt"]


def test_build_candidate_refuses_no_op_tree_and_disallowed_committer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, _, base = _setup_bare_and_seed(tmp_path)
    # Branch that edits alpha.txt, lands, and then tries to build_candidate again onto the tip.
    _, head = _commit_branch(
        bare, tmp_path, "dup", base, {"alpha.txt": "alpha-once\n"}, "feat: change alpha once"
    )
    trunk = BareTrunk(bare, owner_emails=("owner@example.test",))
    landed = land_candidate(trunk, head, change="c-1")
    assert landed.landed is True
    dup = trunk.build_candidate(head, landed.commit, change="c-1")
    assert dup.clean is False and "no tree change" in dup.refused

    # Branch authored by owner but committed by a non-owner email is refused.
    wt = tmp_path / "wt-bad-committer"
    run = make_runner(str(tmp_path))
    run(["git", "clone", str(bare), str(wt)])
    wrun = make_runner(str(wt))
    wrun(["git", "checkout", "-b", "bad-committer", landed.commit])
    (wt / "beta.txt").write_text("beta-edit\n", encoding="utf-8")
    wrun(["git", "add", "beta.txt"])
    wrun(
        ["git", "commit", "-m", "feat: bad committer"],
        env={
            "GIT_AUTHOR_NAME": "Owner Name",
            "GIT_AUTHOR_EMAIL": "owner@example.test",
            "GIT_COMMITTER_NAME": "Agent Bot",
            "GIT_COMMITTER_EMAIL": "bot@example.test",
        },
    )
    bad_head = wrun(["git", "rev-parse", "HEAD"]).strip()
    wrun(["git", "push", "origin", f"{bad_head}:refs/factory/queue/bad-committer"])
    refused = trunk.build_candidate(bad_head, landed.commit, change="c-2")
    assert refused.clean is False and "committer" in refused.refused.lower()


def test_check_merge_preserves_non_ascii_conflict_paths_unquoted(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clean_git_env(monkeypatch)
    bare, _, base = _setup_bare_and_seed(tmp_path)
    filename = "café note.txt"
    _, head_a = _commit_branch(
        bare, tmp_path, "unicode-a", base, {filename: "version-a\n"}, "feat: unicode a"
    )
    wt_b, head_b = _commit_branch(
        bare,
        tmp_path,
        "unicode-b",
        base,
        {filename: "version-b\n"},
        "feat: unicode b",
        push=False,
    )
    trunk = BareTrunk(bare)
    assert land_candidate(trunk, head_a, change="c-1").landed is True
    merged = trunk.check_merge(head_b, trunk.tip(), worktree=str(wt_b))
    assert merged.clean is False
    assert merged.conflicts == (filename,)
