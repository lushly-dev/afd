"""A validation that passed only because a suite passed on its single retry is never a silent
pass (lushly-dev/afd#2997). The validate command prints one ``botcore-factory-flaky:`` line per
such suite. The lane records them on the ``validated`` record (``flaky``), names them in the pull
request's Verification section and counts them in ``lane-report``."""

from __future__ import annotations

import pytest
from test_lane import prs, run_steps

from botcore_factory import job
from botcore_factory.records import attempts
from botcore_factory.report import lane_report
from botcore_factory.world import TAIL_LINES

BRANCH = "feat/export-csv"
LOG = "\n".join(
    [
        "[verify] summary",
        "  pass  40s  check (ci.yml)",
        "  pass  12s  loam.yml: pnpm test (failed, then passed on its one retry)",
        'botcore-factory-flaky: {"step": "loam.yml: pnpm test"}',
        "[verify] recorded the pass for b2c3d4e; pre-push will accept it",
    ]
)


@pytest.mark.parametrize(
    "tail,steps",
    [
        (LOG, ["loam.yml: pnpm test"]),
        ("all passed", []),
        (
            'botcore-factory-flaky: {"step": "a"}\nbotcore-factory-flaky: {"step": "b"}\n'
            'botcore-factory-flaky: {"step": "a"}',
            ["a", "b"],
        ),
        # Malformed or foreign lines name nothing; they never fail the read.
        ('botcore-factory-flaky: not json\nbotcore-factory-flaky: {"step": 3}', []),
        ('  botcore-factory-flaky: {"step": "indented"}', []),
    ],
    ids=["one", "none", "deduplicated", "malformed", "not-at-line-start"],
)
def test_the_flaky_lines_are_read_from_the_job_s_log(tail, steps):
    assert job.flaky(tail) == steps


def validated(run) -> list[dict]:
    return [r for r in run.store.read_records() if r["kind"] == "validated"]


def test_a_pass_on_retry_is_recorded_named_in_the_pr_and_counted(make_run):
    run = make_run("running")
    run.change_world(outcomes={"validate": {BRANCH: f"pass: {LOG}"}})
    run_steps(run, 2)
    [record] = [r for r in validated(run) if r["branch"] == BRANCH]
    assert (record["outcome"], record["flaky"]) == ("passed", ["loam.yml: pnpm test"])
    [row] = [r for r in attempts(run.store.read_records()) if r["branch"] == BRANCH]
    assert row["flaky"] == ["loam.yml: pnpm test"]
    body = prs(run)["600"]["body"]
    assert "passed only after a single retry: `loam.yml: pnpm test`" in body
    assert lane_report(run.factory(), None, None)["flakyValidations"] == 1


def test_a_clean_pass_records_no_flake(make_run):
    run = make_run("running")
    run_steps(run, 2)
    [record] = [r for r in validated(run) if r["branch"] == BRANCH]
    assert "flaky" not in record
    assert "retry" not in prs(run)["600"]["body"]
    assert lane_report(run.factory(), None, None)["flakyValidations"] == 0


def test_a_failure_that_also_had_a_flake_records_it_and_still_ejects(make_run):
    run = make_run("running")
    output = f"{LOG}\n  FAIL  9s  violet.yml: pnpm test (failed again on its one retry)"
    run.change_world(outcomes={"validate": {BRANCH: f"fail: {output}"}})
    run_steps(run, 2)
    [record] = [r for r in validated(run) if r["branch"] == BRANCH]
    assert (record["outcome"], record["flaky"]) == ("failed", ["loam.yml: pnpm test"])
    assert any(e["type"] == "ejected" for e in run.state()["events"])


def test_the_flaky_lines_are_read_from_the_whole_log_not_only_its_tail(make_run):
    # A full-scope run prints a summary line per step after the main pass; a marker pushed out of
    # the last TAIL_LINES lines must still be read, or the flake would pass silently.
    run = make_run("running")
    filler = "\n".join(f"  pass  1s  step {n}" for n in range(TAIL_LINES + 50))
    run.change_world(outcomes={"validate": {BRANCH: f"pass: {LOG}\n{filler}"}})
    run_steps(run, 2)
    [record] = [r for r in validated(run) if r["branch"] == BRANCH]
    assert record["flaky"] == ["loam.yml: pnpm test"]


RETRIED_LOG = "\n".join(
    [
        "FAIL src/flaky.test.ts > recovers on its retry",
        "error: No space left on device (os error 28)",
        "FAIL src/broken.test.ts > fails every time",
        'botcore-factory-retries: {"steps": ["loam.yml: pnpm test", "violet.yml: pnpm test"]}',
        "[verify] retrying once: loam.yml: pnpm test",
        "[verify] retrying once: violet.yml: pnpm test",
        "FAIL src/broken.test.ts > fails every time",
        "[verify] summary",
        "  pass  12s  loam.yml: pnpm test (failed, then passed on its one retry)",
        "  FAIL  9s  violet.yml: pnpm test (failed again on its one retry)",
        'botcore-factory-flaky: {"step": "loam.yml: pnpm test"}',
    ]
)


def test_failures_are_read_from_the_final_attempts_when_the_log_has_retries():
    final = job.final_attempts(RETRIED_LOG)
    assert "flaky.test.ts" not in final and "No space left" not in final
    assert final.count("broken.test.ts") == 1
    assert job.final_attempts("FAIL a\nno retries here") == "FAIL a\nno retries here"
    # A retries line a test printed in its first attempt hides nothing: the last one counts.
    forged = f'botcore-factory-retries: {{"steps": []}}\nFAIL src/early.test.ts\n{RETRIED_LOG}'
    assert "early.test.ts" not in job.final_attempts(forged)
    assert job.final_attempts(forged) == job.final_attempts(RETRIED_LOG)


def test_an_ejection_names_only_the_tests_that_failed_their_retry_and_never_pauses_for_disk(
    make_run,
):
    run = make_run("running")
    run.change_world(outcomes={"validate": {BRANCH: f"fail: {RETRIED_LOG}"}})
    run_steps(run, 2)
    assert not run.state()["lane"].get("paused")
    [record] = [r for r in run.store.read_records() if r["kind"] == "ejected"]
    assert record["cause"] == "final-failed"
    assert record["failures"] == ["src/broken.test.ts > fails every time"]


def test_a_flake_on_the_pr_s_head_is_commented_on_the_pr(make_run):
    run = make_run("running")
    run.change_world(outcomes={"validate": {BRANCH: f"pass: {LOG}"}})
    run_steps(run, 2)
    [comment] = prs(run)["600"]["comments"]
    assert "b2c3d4e+main-0" in comment["body"]
    assert "passed only after a single retry: `loam.yml: pnpm test`" in comment["body"]


ADAPTER = {"units": ["units"], "shared_paths": ["pnpm-lock.yaml"]}


def revalidate(run, first: str, second: str) -> None:
    """Validate ``first``, open the PR, move main through a shared input, validate ``second``."""
    run.change_world(
        units={"packages/a/": ["package:a"]},
        outcomes={"checks": {BRANCH: "pending"}, "validate": {BRANCH: first}},
    )
    run_steps(run, 2, **ADAPTER)
    assert prs(run)["600"]["head"] == "b2c3d4e+main-0"
    run.change_world(
        main={"head": "main-human", "changes": {"main-human": ["pnpm-lock.yaml"]}},
        outcomes={"checks": {BRANCH: "success"}, "validate": {BRANCH: second}},
    )
    assert "rerun feat/export-csv (main-moved)" in run_steps(run, **ADAPTER)
    run_steps(run, 3, **ADAPTER)


def test_a_flake_on_a_revalidation_reaches_the_already_open_pr(make_run):
    run = make_run("running")
    revalidate(run, "pass", f"pass: {LOG}")
    [comment] = prs(run)["600"]["comments"]
    assert "b2c3d4e+main-human" in comment["body"]
    assert "loam.yml: pnpm test" in comment["body"]


def test_a_clean_revalidation_clears_the_earlier_flake(make_run):
    run = make_run("running")
    revalidate(run, f"pass: {LOG}", "pass")
    first, second = [r for r in validated(run) if r["branch"] == BRANCH]
    assert first["flaky"] == ["loam.yml: pnpm test"] and "flaky" not in second
    [row] = [r for r in attempts(run.store.read_records()) if r["branch"] == BRANCH]
    assert "flaky" not in row
    entry = next((e for e in run.state()["queue"] if e["branch"] == BRANCH), {})
    assert "flaky" not in entry


def test_a_requeue_clears_the_entry_s_flake():
    from botcore_factory.lane_base import VALIDATION_FIELDS

    assert "flaky" in VALIDATION_FIELDS


def test_a_comment_github_refuses_leaves_a_note_and_never_pauses_the_lane(make_run):
    run = make_run("running")
    run.change_world(outcomes={"validate": {BRANCH: f"pass: {LOG}"}, "commentPr": "fail: HTTP 502"})
    actions = run_steps(run, 2)
    assert any(a.startswith("could not comment the flake on PR 600") for a in actions)
    assert not run.state()["lane"].get("paused")
    assert "comments" not in prs(run)["600"]
