"""The invented worlds of the jobs on review findings (scenarios 04, 05 and 11): merged pull
requests of `bench-org/beds` whose bodies hold a findings block, this machine's proof record
and pnpm verify runs, decision files at the default branch's tip and, for 11, fix commits and
the issues they close. Every name, number, tree and run id is made up.

Scenario 04's thirty days: nine pull requests merged, seven with a Review section and two
without. Parity, all in `packages/beds`: #14 (a check added, its proof only claimed: no
machine's record holds the run), #12 (a check added and its proof recorded; the other
reviewer's pass found it too), #21 (left open in its block, settled `no-check` `one-off` by the
decision `beds-columns-order`) and #19 (finding 2, still open, 23 days old). #12 and #14 were
made on trees a pnpm verify run passed `beds.yml / test / pnpm test:beds` on; #19's tree had a
run stopped before that step. Logic: #23 (deferred to the open issue #41, on a tree verify
passed) and #22 (a command added as its check, `pnpm check:beds-order`, proven). #20 holds a
noise finding and a request for a test. Merged oldest first: #14, #12, #21, #19, #23, #22, #20.

Scenario 05's thirty days: #17, #16 and #15 merged, newest last, each with one interface
finding in `endpoints/shed`: #15 covered by `shed.yml / browser / pnpm test:browser`, shown
failing on its tree by a recorded proof; #16 `no-check` by judgment; #17 open. A decision file
settled #3's finding, 200 days ago, `no-check` `one-off`.

Scenario 11's sixty days: parity findings in `packages/beds` (seven: five on trees verify
passed, five checks added with a recorded proof and one claimed, one `no-check`) and
`endpoints/shed` (two, open), six logic findings in beds (one on a tree verify passed), and
fix commits closing parity bugs #27, #28 and #29 in beds and contract bugs #51 to #54 in shed,
and two fix commits with no `Found-by:` line. The decision `beds-parity-vectors`, 20 days ago,
adds `pnpm check:beds-vectors` for parity in beds, proven on four examples (three failed as
expected, one could not be replayed). Every parity finding and escape came before it.
"""

from __future__ import annotations

import hashlib
import json
from datetime import UTC, date, datetime, timedelta

from world import ARCHITECTURE, BEDS, NOW, PACKAGE, REPO, at, iso

from botcore.commands.gate_outcome.decisions import digest_of

SHED = """\
name: Shed
on: [pull_request]
jobs:
  browser:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm test:browser
"""
LEFTHOOK = """\
check:
  commands:
    boundaries:
      run: pnpm check:boundaries
"""
TEST_BEDS = "pnpm test:beds"
BEDS_CHECK = ["beds.yml", "test", "test", TEST_BEDS, f"beds.yml: {TEST_BEDS}"]


def tree(n: int) -> str:
    return f"{n:04x}" + "e" * 36


def run_id(n: int) -> str:
    return f"{n:08x}-0000-4000-8000-{n:012x}"


def ago(days: float) -> datetime:
    return NOW - timedelta(days=days)


def finding(  # noqa: PLR0913 - a finding's keys
    ident: str, cls: str, file: str, lines: str | None, disposition: str = "valid",
    label: str = "blocker", pass_: int = 1, **state: object,
) -> dict:  # fmt: skip
    """A finding as findings.mjs writes it: the common keys, then its state's."""
    out: dict = {"id": ident, "pass": pass_, "label": label, "class": cls, "file": file,
                 "lines": lines, "disposition": disposition}  # fmt: skip
    return {**out, **state}


def body(trees: list[str], findings: list[dict]) -> str:
    header = {
        "format": "afd-findings", "version": 1,
        "passes": [
            {"pass": n, "reviewer": "Bench Reviewer", "effort": "high", "tree": t}
            for n, t in enumerate(trees, start=1)
        ],
        "findings": sum(f["class"] != "missing-test" for f in findings),
        "missing_tests": sum(f["class"] == "missing-test" for f in findings),
    }  # fmt: skip
    lines = "\n".join(json.dumps(line, separators=(",", ":")) for line in [header, *findings])
    return f"Summary of the change.\n\n## Review\n\nTwo passes.\n\n```afd-findings\n{lines}\n```\n"


def pull(number: int, merged: datetime, text: str) -> dict:
    return {"number": number, "state": "closed", "merged_at": iso(merged),
            "updated_at": iso(merged + timedelta(minutes=5)), "body": text,
            "user": {"login": "bench-author"}}  # fmt: skip


def in_parts(text: str) -> tuple[str, list[str]]:
    """A body's block split as `findings.mjs render --parts` splits it, into one part: the
    body keeps the header, with `"parts": 1` and the findings' digest, and the part holds the
    findings."""
    opening = "```afd-findings\n"
    start = text.index(opening) + len(opening)
    end = text.index("\n```", start)
    header, *findings = text[start:end].split("\n")
    digest = "sha256:" + hashlib.sha256("\n".join(findings).encode("utf-8")).hexdigest()
    parted = json.dumps({**json.loads(header), "parts": 1, "digest": digest},
                        separators=(",", ":"))  # fmt: skip
    part = json.dumps({"format": "afd-findings-part", "version": 1, "part": 1, "of": 1},
                      separators=(",", ":"))  # fmt: skip
    block = "\n".join(["```afd-findings-part", part, *findings, "```"])
    return text[:start] + parted + text[end:], [block]


def comment(n: int, login: str, text: str) -> dict:
    return {"id": n, "html_url": f"https://github.com/{REPO}/pull/15#issuecomment-{n}",
            "user": {"login": login}, "body": text}  # fmt: skip


def proof(  # noqa: PLR0913 - a proof run's facts
    n: int, on: str, check: str, steps: list[str], items: list[dict], source: str = "review",
    commit: str | None = None, started: datetime | None = None,
) -> dict:  # fmt: skip
    return {"v": 1, "type": "proof", "run": run_id(n), "at": iso(started or ago(30)),
            "repository": "bench-org/beds", "tree": on, "commit": commit, "source": source,
            "check": check, "steps": steps, "seconds": 40, "items": items}  # fmt: skip


def item(finding_id: str | None, result: str, tests: list[str] | None = None,
         command: str | None = None, covered: bool = False) -> dict:  # fmt: skip
    out: dict = {"finding": finding_id, "kind": "command" if command else "tests",
                 "cases": [], "result": result}  # fmt: skip
    if command:
        out["command"] = command
    else:
        out["tests"] = tests or []
    if covered:
        out["covered"] = True
    return out


def verify(n: int, on: str, started: datetime, steps: list[list], status: str) -> list[dict]:
    """A pnpm verify run's lines: `steps` are [workflow, job, leg, step, name, result]."""
    run = run_id(n)
    plan = {"v": 1, "kind": "plan", "run": run, "at": iso(started), "started": iso(started),
            "runtime": {"node": "v26.1.0", "platform": "linux", "arch": "x64"},
            "head": "a" * 40, "base": None, "default_base": True, "tree": on, "clean": False,
            "scope": {"mode": "changed"}, "options": {}, "steps": [
                {"name": name, "workflow": workflow, "run": step, "cwd": None,
                 "origin": {"job": job, "leg": leg, "step": step}, "group": None}
                for workflow, job, leg, step, name, _ in steps
            ]}  # fmt: skip
    lines = [plan]
    for index, one in enumerate(steps):
        if one[5] is not None:
            lines.append({"v": 1, "kind": "step", "run": run, "at": iso(started),
                          "index": index, "result": one[5], "seconds": 30})  # fmt: skip
    lines.append({"v": 1, "kind": "end", "run": run, "at": iso(started), "status": status,
                  "finished": iso(started), "seconds": 60, "tree_at_end": on})  # fmt: skip
    return lines


def decision(entry: dict) -> str:
    full = {"format": 1, **entry}
    full["digest"] = digest_of(full)
    return json.dumps(full, indent="\t", ensure_ascii=False) + "\n"


def finding_decision(  # noqa: PLR0913 - an entry's facts
    ident: str, day: date, pr: int, number: str, sets: dict, files: list[str]
) -> dict:
    return {"id": ident, "kind": "finding", "date": day.isoformat(),
            "target": {"pull_request": pr, "finding": number}, "sets": sets, "files": files,
            "evidence": ["Read again after the merge."], "expected": "No test is added for it.",
            "look_again": (day + timedelta(days=90)).isoformat(), "replaces": None}  # fmt: skip


def base_files() -> dict[str, str]:
    return {".github/workflows/beds.yml": BEDS, ".github/workflows/shed.yml": SHED,
            "package.json": PACKAGE, "lefthook.yml": LEFTHOOK, "architecture.json": ARCHITECTURE,
            "packages/beds/package.json": '{"name": "beds"}\n',
            "endpoints/shed/package.json": '{"name": "shed"}\n'}  # fmt: skip


def no_runs(**extra: object) -> dict:
    return {"runs": [], "attempts": {}, "jobs": {}, "logs": {}, **extra}


def scenario_04() -> dict:
    rows = "packages/beds/src/rows.ts"
    t12, t14, t19, t21, t22, t23, t20 = (tree(n) for n in (12, 14, 19, 21, 22, 23, 20))
    proven = {"result": "failed-as-expected", "run": run_id(1012)}
    pulls = [
        pull(14, ago(28), body([t14], [finding("1", "parity", rows, "60-64", decision="check-added",
             added={"tests": ["packages/beds/src/cols.test.ts"]},
             proof={"result": "failed-as-expected", "run": run_id(9014)})])),
        pull(12, ago(27), body([t12, t12], [
            finding("1", "parity", rows, "40-52", decision="check-added",
                    added={"tests": ["packages/beds/src/rows.test.ts"]}, proof=proven),
            finding("2", "parity", rows, "40-52", disposition="overlap", pass_=2)])),
        pull(21, ago(25), body([t21], [finding("1", "parity", rows, "70", decision="open")])),
        pull(19, ago(23.5), body([t19], [finding("2", "parity", rows, "80-90", decision="open")])),
        pull(23, ago(20), body([t23], [finding("1", "logic", "packages/beds/src/water.ts", "5",
                                              decision="deferred", issue=41)])),
        pull(22, ago(15), body([t22], [finding("1", "logic", "packages/beds/src/order.ts", "9",
             decision="check-added", added={"command": "pnpm check:beds-order"},
             proof={"result": "failed-as-expected", "run": run_id(1022)})])),
        pull(20, ago(12), body([t20], [
            finding("1", "logic", "packages/beds/src/a.ts", "3", disposition="noise"),
            finding("2", "missing-test", "packages/beds/src/b.ts", None, label="improvement")])),
        pull(24, ago(5), "A release, with no Review section.\n"),
        pull(25, ago(3), "Bumps a dependency.\n"),
    ]  # fmt: skip
    proofs = [
        proof(1012, t12, "beds.yml", [TEST_BEDS],
              [item("1", "failed-as-expected", ["packages/beds/src/rows.test.ts"])]),
        proof(1022, t22, "command: pnpm check:beds-order", ["pnpm check:beds-order"],
              [item("1", "failed-as-expected", command="pnpm check:beds-order")]),
    ]  # fmt: skip
    runs = [
        *verify(1, t12, ago(27.5), [[*BEDS_CHECK, "passed"]], "passed"),
        *verify(2, t14, ago(28.5), [[*BEDS_CHECK, "passed"]], "passed"),
        *verify(3, t19, ago(24), [[*BEDS_CHECK, None]], "stopped"),
        *verify(4, t23, ago(20.5), [[*BEDS_CHECK, "passed"]], "passed"),
    ]
    files = base_files()
    files["package.json"] = (
        json.dumps(
            {
                "scripts": {
                    "check": "lefthook run check",
                    "check:beds-order": "node scripts/order.mjs",
                }
            },
            indent=2,
        )
        + "\n"
    )
    files["scripts/policy/gate-decisions/beds-columns-order.json"] = decision(finding_decision(
        "beds-columns-order", ago(10).date(), 21, "1",
        {"class": "parity", "disposition": "valid", "decision": "no-check", "reason": "one-off"},
        [f"{rows}:70"],
    ))  # fmt: skip
    github = no_runs(pull_list=pulls, issues={"41": ["open", ["type:bug"]]}, pulls={})
    return {"files": files, "github": {"now": iso(NOW), "github": github}, "proofs": proofs,
            "verify": runs}  # fmt: skip


def scenario_05() -> dict:
    shed = "endpoints/shed/src"
    t15, t16, t17 = tree(15), tree(16), tree(17)
    covered = {"result": "failed-as-expected", "run": run_id(1015)}
    # Pull request 15's review is in parts: its body keeps the header, and its author's comment,
    # on the second page past a hundred others, holds the finding. A part another login posted
    # would be a second part 1 if it counted.
    parted, (part,) = in_parts(body([t15], [finding("1", "interface", f"{shed}/panel.ts",
        "12-30", decision="no-check", reason="covered",
        covered_by="shed.yml / browser / pnpm test:browser", proof=covered)]))  # fmt: skip
    forged = part.replace("12-30", "1-2")
    comments = {
        "15": [
            *(comment(n, "bench-author", f"Note {n}.") for n in range(1, 101)),
            comment(101, "someone-else", forged),
            comment(102, "bench-author", part),
        ]
    }
    pulls = [
        pull(17, ago(20), body([t17], [finding("1", "interface", f"{shed}/tabs.ts", "4",
                                              decision="open")])),
        pull(16, ago(12), body([t16], [finding("1", "interface", f"{shed}/menu.ts", "88-90",
                                              decision="no-check", reason="judgment")])),
        pull(15, ago(6), parted),
    ]  # fmt: skip
    proofs = [
        proof(1015, t15, "shed.yml", ["pnpm test:browser"],
              [item("1", "failed-as-expected", ["endpoints/shed/test/panel.test.ts"],
                    covered=True)]),
    ]  # fmt: skip
    files = base_files()
    files["scripts/policy/gate-decisions/shed-panel-once.json"] = decision(finding_decision(
        "shed-panel-once", ago(200).date(), 3, "1",
        {"class": "interface", "disposition": "valid", "decision": "no-check",
         "reason": "one-off"},
        [f"{shed}/panel.ts:44-51"],
    ))  # fmt: skip
    github = no_runs(pull_list=pulls, comments=comments)
    return {"files": files, "github": {"now": iso(NOW), "github": github}, "proofs": proofs}


def scenario_11() -> dict:  # noqa: PLR0915 - one invented history
    beds, shed = "packages/beds/src", "endpoints/shed/src"
    pulls, proofs, runs = [], [], []
    # Parity in beds, newest first: #12 (the newest that got through) and four more that did
    found = [
        (12, 22, "check-added", "passed", True), (13, 26, "check-added", "passed", True),
        (14, 28, "check-added", "passed", True), (15, 30, "check-added", "passed", True),
        (16, 32, "check-added", "passed", False), (17, 34, "check-added", None, True),
        (18, 36, "no-check", None, True),
    ]  # fmt: skip
    for number, days, kind, ran, recorded in found:
        on = tree(number)
        state: dict = {"decision": kind}
        if kind == "check-added":
            test = f"{beds}/rows{number}.test.ts"
            state.update(
                added={"tests": [test]},
                proof={"result": "failed-as-expected", "run": run_id(2000 + number)},
            )
            if recorded:
                proofs.append(
                    proof(
                        2000 + number,
                        on,
                        "beds.yml",
                        [TEST_BEDS],
                        [item("1", "failed-as-expected", [test])],
                    )
                )
            else:
                state["decision"] = "check-added"  # its proof is cited, and no record holds it
        else:
            state["reason"] = "judgment"
        lines = "40-52" if number == 12 else str(number)
        pulls.append(
            pull(
                number,
                ago(days),
                body([on], [finding("1", "parity", f"{beds}/rows.ts", lines, **state)]),
            )
        )
        if ran:
            runs += verify(number, on, ago(days + 0.5), [[*BEDS_CHECK, ran]], "passed")
    for number, days in ((40, 25), (41, 27)):  # parity in shed, still open
        pulls.append(
            pull(
                number,
                ago(days),
                body(
                    [tree(number)],
                    [finding("1", "parity", f"{shed}/door.ts", "7", decision="open")],
                ),
            )
        )
    for n in range(6):  # logic in beds, one on a tree verify passed
        number = 60 + n
        pulls.append(
            pull(
                number,
                ago(40 + n),
                body(
                    [tree(number)],
                    [finding("1", "logic", f"{beds}/water.ts", str(n + 1), decision="open")],
                ),
            )
        )
    runs += verify(60, tree(60), ago(40.5), [[*BEDS_CHECK, "passed"]], "passed")
    # Fix commits: parity bugs in beds, contract bugs in shed, two with no Found-by line
    fixes = [
        (ago(23), 31, "packages/beds/src/rows.ts", "use parity #27", [27]),
        (ago(29), 32, "packages/beds/src/cols.ts", "review parity #28", [28]),
        (ago(31), 33, "packages/beds/src/beds.ts", "use parity #29", [29]),
        *((ago(10 + n), 41 + n, f"{shed}/door{n}.ts", f"use contract #{51 + n}", [51 + n])
          for n in range(4)),
        (ago(5), 45, "packages/beds/src/x.ts", None, []),
        (ago(4), 46, "endpoints/shed/src/y.ts", None, []),
    ]  # fmt: skip
    commits = [{"at": at(datetime(2026, 1, 2, 10, tzinfo=UTC)), "message": "chore: plant the beds",
                "files": {
                    **base_files(),
                    "package.json": json.dumps(
                        {
                            "scripts": {
                                "check": "lefthook run check",
                                "check:beds-vectors": "node scripts/vectors.mjs",
                            }
                        },
                        indent=2,
                    )
                    + "\n",
                }}]  # fmt: skip
    for moment, number, path, line, closes in sorted(fixes):
        trailer = f"\n\nFound-by: {line}\n" if line else "\n"
        commits.append({"at": at(moment), "message": f"fix: mend the garden (#{number}){trailer}",
                        "files": {path: f"export const n = {number};\n"}})  # fmt: skip
    examples = [
        {"pull_request": 12, "finding": "1", "tree": tree(12),
         "proof": {"result": "failed-as-expected", "run": run_id(3001)}},
        {"pull_request": 13, "finding": "1", "tree": tree(13),
         "proof": {"result": "failed-as-expected", "run": run_id(3002)}},
        {"issue": 27, "commit": "c" * 40,
         "proof": {"result": "failed-as-expected", "run": run_id(3003)}},
        {"issue": 28, "commit": "d" * 40,
         "proof": {"result": "could-not-replay", "run": run_id(3004)}},
    ]  # fmt: skip
    for n, example in enumerate(examples, start=3001):
        proofs.append(proof(n, example.get("tree") or tree(n), "command: pnpm check:beds-vectors",
                            ["pnpm check:beds-vectors"],
                            [item(None, example["proof"]["result"],
                                  command="pnpm check:beds-vectors")],
                            source="example", commit=example.get("commit")))  # fmt: skip
    day = ago(20).date()
    entry = {"id": "beds-parity-vectors", "kind": "check-added", "date": day.isoformat(),
             "target": {"class": "parity", "area": "packages/beds"},
             "added": {"command": "pnpm check:beds-vectors"}, "examples": examples,
             "files": ["packages/beds/src/rows.ts"],
             "evidence": ["Parity keeps getting through in packages/beds."],
             "expected": "Parity defects in packages/beds fail the vectors check.",
             "look_again": (day + timedelta(days=60)).isoformat(), "replaces": None}  # fmt: skip
    commits.append({"at": at(ago(20)), "message": "chore: add the beds' parity vectors\n",
                    "files": {"scripts/policy/gate-decisions/beds-parity-vectors.json":
                              decision(entry)}})  # fmt: skip
    issues = {str(n): ["closed", ["type:bug"]] for n in (27, 28, 29, 51, 52, 53, 54)}
    pull_closes = {str(number): closes for _, number, _, _, closes in fixes}
    github = no_runs(pull_list=pulls, issues=issues, pulls=pull_closes)
    return {"commits": commits, "github": {"now": iso(NOW), "github": github},
            "proofs": proofs, "verify": runs}  # fmt: skip


WORLDS = {"04-": scenario_04, "05-": scenario_05, "11-": scenario_11}
