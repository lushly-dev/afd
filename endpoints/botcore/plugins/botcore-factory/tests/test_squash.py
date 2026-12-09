"""A squash's body: the branch's own messages, crediting no co-author."""

from __future__ import annotations

from botcore_factory.cells import threads
from botcore_factory.squash import (
    fold_message,
    found_by_refusal,
    git_subject,
    session_tag,
    squash_body,
    with_sessions,
)


def commit(message, parents=1):
    return {"parents": [{"sha": str(n)} for n in range(parents)], "commit": {"message": message}}


def test_the_body_keeps_each_commits_own_message_and_credit():
    commits = [
        commit("feat: a\n\nWhy a.\n\nAssisted-by: Claude Code"),
        commit("Merge commit 'abc' into HEAD", parents=2),
        commit("fix: b\n\nco-authored-by: botcore-factory <factory@localhost>\nAssisted-by: Codex"),
        commit("\n"),
    ]
    assert squash_body(commits) == (
        "feat: a\n\nWhy a.\n\nAssisted-by: Claude Code\n\nfix: b\n\nAssisted-by: Codex"
    )


def test_a_branch_of_merges_alone_keeps_their_messages_so_the_body_is_never_blank():
    merge = commit("Merge origin/main\n\nCo-authored-by: botcore-factory <factory@localhost>", 2)
    assert squash_body([merge]) == "Merge origin/main"


# lushly-dev/afd#1809: the message of the one commit the lane folds a branch into.


def test_one_commit_keeps_its_own_message_as_git_stores_one():
    assert fold_message(["feat: a\r\n\r\n#1809 is why.  \r\n\r\n\r\nAssisted-by: Codex\r\n"]) == (
        "feat: a\n\n#1809 is why.\n\nAssisted-by: Codex\n"
    )


def test_later_commits_add_their_subjects_and_each_trailer_once():
    messages = [
        "feat: export\n\nWhy export.\n\nAssisted-by: Claude Code",
        "fix: an edge\n\nIts body is dropped.\n\nassisted-by:   Claude Code\nRefs: #12\n  more",
        "test: cover it",
    ]
    assert fold_message(messages) == (
        "feat: export\n\nWhy export.\n\n- fix: an edge\n- test: cover it\n\n"
        "Assisted-by: Claude Code\nRefs: #12\n  more\n"
    )


def test_a_fold_credits_no_co_author_and_reads_a_trailer_only_in_the_last_paragraph():
    messages = [
        "feat: a\n\nNote: this line is body text\nand so is this.\n\n"
        "Co-authored-by: Agent <agent@example.org>\nAssisted-by: Codex",
        "fix: b\n\nCO-AUTHORED-BY: Other <other@example.org>\nCo-authored-by : Spaced <s@x.org>",
    ]
    folded = fold_message(messages)
    assert "co-authored-by" not in folded.lower()
    assert folded == (
        "feat: a\n\nNote: this line is body text\nand so is this.\n\n- fix: b\n\n"
        "Assisted-by: Codex\n"
    )


# lushly-dev/afd#1887: the fold names the cell's threads, for botcore's skill-usage-triggers.


def test_a_session_tag_is_the_one_skill_usage_triggers_matches():
    from botcore.commands.skill_usage import triggers

    thread = "thread:delegated-task:command%3Amcp%3Aabc"
    assert session_tag(thread) == triggers.session_tag(thread)
    assert session_tag(thread).startswith("sha256:") and len(session_tag(thread)) == 31
    assert thread not in session_tag(thread)


def test_the_fold_names_each_thread_once_after_the_other_trailers():
    one, two = session_tag("t1"), session_tag("t2")
    assert with_sessions("feat: a\n\nWhy.\n\nAssisted-by: Codex\n", ["t1", "t2", "t1", " "]) == (
        f"feat: a\n\nWhy.\n\nAssisted-by: Codex\nFactory-session: {one}\nFactory-session: {two}\n"
    )
    # A subject alone gets a trailer block of its own; an earlier fold's trailer stays.
    assert with_sessions("feat: a", ["t1"]) == f"feat: a\n\nFactory-session: {one}\n"
    folded = with_sessions(f"feat: a\n\nFactory-session: {one}", ["t2"])
    assert folded == f"feat: a\n\nFactory-session: {one}\nFactory-session: {two}\n"
    assert with_sessions("feat: a\n", []) == "feat: a\n"


def test_a_cells_threads_are_its_list_and_none_for_a_cell_from_before_the_list():
    assert threads(None) == [] and threads({}) == []
    # Its earlier threads are not known: naming only the latest could make a miss of a load.
    assert threads({"thread": "t1"}) == []
    assert threads({"thread": "t2", "threads": ["t1", "t2", "t1", "", 3]}) == ["t1", "t2"]


def test_a_fix_that_lands_says_how_its_bug_was_found_and_nothing_else_is_asked():
    """lushly-dev/afd#3185: the folded message of a ``fix`` needs a ``Found-by:`` line botcore's
    fix-commit inventory reads, one per issue, and none it cannot; any other type needs none,
    nor does a branch's own review fix listed under the subject."""
    assert found_by_refusal("fix: mend\n\nFound-by: review logic\n") == ""
    assert found_by_refusal("fix(lane)!: mend\n\nfound-by: Use Contract #12\n") == ""
    several = "Found-by: use contract #12\nFound-by: check parity #13\n"
    assert found_by_refusal(f"fix: mend\n\nAssisted-by: Codex\n{several}") == ""
    for message in ("feat: add\n", 'Revert "fix: mend"\n', "feat: add\n\n- fix: review\n"):
        assert found_by_refusal(message) == ""
    missing = found_by_refusal("fix: mend\n\nAssisted-by: Codex\n")
    assert missing.startswith("FOLD_REFUSED:") and "has no Found-by: line" in missing
    assert "review, check, daily, use, sweep, unknown" in missing
    assert "logic, contract, parity, claim, security, concurrency, interface, other" in missing
    for line in (
        "Found-by: luck logic",
        "Found-by: review bug",
        "Found-by: review",
        "Found-by: review logic 12",
        "Found-by: review logic #12 more",
    ):
        refused = found_by_refusal(f"fix: mend\n\nFound-by: use contract\n{line}\n")
        assert f"to replace or remove: `{line}`." in refused, line
    # A line written as "Found-by :" is no line at all to the inventory, so the fix has none.
    assert "has no Found-by: line" in found_by_refusal("fix: mend\n\nFound-by : review logic\n")


def test_a_fix_is_told_by_gits_subject_of_the_commit():
    """The inventory reads ``%s``: blank lines at the start skipped and the first paragraph's
    lines joined, so a fix there is asked however its first line reads."""
    assert git_subject("\n \t\nfix: leading blank lines\n\nbody\n") == "fix: leading blank lines"
    assert git_subject("fix(one\ntwo):  wrapped \t\n\nbody\n") == "fix(one two):  wrapped"
    assert git_subject("") == ""
    # git's own isspace leaves out vertical tab and form feed, as %s shows
    assert git_subject("\f\nfix: b\n") == "\f fix: b"
    assert git_subject("fix(a\n\f\nb): x\n") == "fix(a \f b): x"
    assert git_subject("fix: a\v\n") == "fix: a\v"
    for message in ("\nfix: missing\n", "fix(one\ntwo): missing\n"):
        assert "has no Found-by: line" in found_by_refusal(message), message
    assert found_by_refusal("fix: m\n", "feat: m") == "", "the subject given decides"


def test_fold_message_rewrites_closing_keywords_in_single_and_multi_commits():
    """#4682: folded commits in GitHub mode must not close issues the queue entry did not list."""
    single = fold_message(
        [
            "feat: quiet change\n\n"
            "Closes #42\nFixes owner/other#99\n"
            "Resolves https://github.com/o/r/issues/7\n"
        ]
    )
    assert single == (
        "feat: quiet change\n\n"
        "Refs #42\nRefs owner/other#99\n"
        "Refs https://github.com/o/r/issues/7\n"
    )
    multi = fold_message(
        [
            "feat: first\n\nFixes #10.\n\nCloses: #11",
            "fix: closes #12 in subject\n\nResolves: #13",
        ]
    )
    assert "Closes" not in multi and "Fixes" not in multi and "Resolves" not in multi
    assert "Refs #10" in multi
    assert "Refs: #11" in multi
    assert "- fix: Refs #12 in subject" in multi
    assert "Refs: #13" in multi


def test_fold_preserves_conventional_fix_prefix_and_trailer_block():
    """#4682 review: ``fix: #123`` stays classified as a fix for ``Found-by``, and trailer
    ``Closes: #11`` keeps its colon so ``with_sessions`` stays in one trailer block."""
    folded_fix = fold_message(["fix: #123\n"])
    assert folded_fix == "fix: Refs #123\n"
    assert "has no Found-by: line" in found_by_refusal(folded_fix)

    scoped_fix = fold_message(["fix(lane)!: #456\n\nFound-by: review logic #456\n"])
    assert scoped_fix.startswith("fix(lane)!: Refs #456\n")
    assert found_by_refusal(scoped_fix) == ""

    with_trailer = fold_message(["feat: change\n\nBody.\n\nCloses: #11\nAssisted-by: Codex\n"])
    sessioned = with_sessions(with_trailer, ["t1"])
    assert sessioned == (
        "feat: change\n\nBody.\n\nRefs: #11\nAssisted-by: Codex\n"
        f"Factory-session: {session_tag('t1')}\n"
    )
