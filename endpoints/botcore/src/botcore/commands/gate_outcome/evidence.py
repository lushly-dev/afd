"""The record's lines of review evidence: a merged pull request's findings, a proof's run, a
local `pnpm verify` run and the state of an issue a finding was deferred to.

- `review` (`review:<pull request>`): the findings block of a merged pull request
  (docs/operations/findings-block.md, version 1) as the collector first read it after the
  merge: `pr`, `merged`, `first_read`, `status` (`reviewed`; `unreviewed`, a body with no
  Review section; `unreadable`, a Review section whose block does not parse, with `why` from
  BLOCK_PROBLEMS), `block` (a digest of the block's lines, to tell a later edit), `edited`
  (a later read found another block, which does not replace this one), `passes` (`[pass, tree,
  reviewer, effort]`) and `findings`. A finding keeps the block's keys but the reason a
  declined improvement gives, which is prose: `id`, `pass`, `label`, `class`, `file`, `lines`,
  `disposition` and, by its state, `decision`, `reason` (for `no-check`), `covered_by`,
  `issue`, `added` and `proof`.
- `proof` (`proof:<run>`): one run of one check as the proof's own record on a machine holds
  it (docs/operations/findings-proof.md): `run`, `started`, `tree`, `commit`, `source`,
  `check`, `steps` (the commands it ran) and `items`, each `{finding, kind, tests or command,
  covered, result}`. Not its `why` or its cases.
- `verify` (`verify:<run>`): one local `pnpm verify` run as scripts/verify-runs.mjs records
  it: `run`, `started`, `tree`, `tree_at_end`, `head`, `clean`, `node`, `status` (`passed`,
  `failed`, `stopped`, or null for a run with no end line) and `steps`, each `[workflow, job,
  leg, step, name, result, cwd, commands]`, the origin's job, leg and step (null for a check of
  its own), how it ended (`passed`, `failed`, `stopped`, or null when it did not run), its
  folder (null at the top) and, for a hook group step, each command's `[name, end]`.
- `issue` (`issue:<number>`): an issue a deferred finding names: `number`, `state`, `labels`.

A review line wins over another for its pull request when it was read first, then when it knows
of an edit: the block kept is the first one read after the merge, whichever machine read it.
For the others the newest line wins, and a verify run's line with its end over one without.
"""

from __future__ import annotations

import re

from botcore.commands.gate_outcome.record import (
    CLASSES,
    DECISIONS,
    DISPOSITIONS,
    LABELS,
    NO_CHECK_REASONS,
    PROOF_RESULTS,
    TEST_REQUESTS,
    parse_time,
    path_ok,
)

REVIEW_RULES = 1  # the version of the rules a review line is made by
PROOF_RULES = 1
VERIFY_RULES = 1
ISSUE_RULES = 1
REVIEW_STATUS = ("reviewed", "unreviewed", "unreadable")
_SAFE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9 ._:+()/-]{0,99}")
# Why a Review section's block could not be read, as a fixed list: no text of the body is kept
BLOCK_PROBLEMS = (
    "no-block", "several-blocks", "several-sections", "fence", "not-closed", "not-json",
    "header", "version", "finding", "counts", "too-large",
)  # fmt: skip
PROOF_SOURCES = ("review", "example")
PROOF_KINDS = ("tests", "command")
STEP_RESULTS = ("passed", "failed", "stopped")
COMMAND_ENDS = ("passed", "failed", "not-run", "unknown")  # a group command, as verify reads it
MAX_FINDINGS = 500  # a block's findings the record keeps
MAX_ITEMS = 200
MAX_STEPS = 500
_HEX = re.compile(r"[0-9a-f]{40}(?:[0-9a-f]{24})?")
_RUN = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
_FINDING_ID = re.compile(r"[1-9][0-9]{0,5}")
_LINES = re.compile(r"([1-9][0-9]*)(?:-([1-9][0-9]*))?")
_DIGEST = re.compile(r"[0-9a-f]{24}")


def _count(value: object) -> bool:
    return type(value) is int and value >= 0


def _text(value: object, most: int = 300) -> bool:
    return path_ok(value) and len(value) <= most  # type: ignore[arg-type]


def _tree(value: object) -> bool:
    return isinstance(value, str) and _HEX.fullmatch(value) is not None


def _opt(value: object, check) -> bool:  # noqa: ANN001 - a predicate
    return value is None or check(value)


def lines_ok(value: object) -> bool:
    if value is None:
        return True
    match = _LINES.fullmatch(value) if isinstance(value, str) else None
    return match is not None and (
        match.group(2) is None or float(match.group(2)) >= float(match[1])
    )


def _proof(value: object) -> bool:
    """A cited proof: its result, and the run it names, a proof record's id (a UUID), or null
    where the block names something no proof record can hold."""
    return value is None or (
        isinstance(value, dict)
        and set(value) == {"result", "run"}
        and value["result"] in PROOF_RESULTS
        and (value["run"] is None or _is_run(value["run"]))
    )


def _is_run(value: object) -> bool:
    return isinstance(value, str) and _RUN.fullmatch(value) is not None


def kept_proof(value: object) -> object:
    """A block's proof as the record keeps it: a run that is not a UUID is no proof record's,
    so it is kept as null and the proof reads `claimed`."""
    if isinstance(value, dict) and isinstance(value.get("run"), str):
        if not _RUN.fullmatch(value["run"]):
            return {**value, "run": None}
    return value


def _added(value: object) -> bool:
    if not isinstance(value, dict) or len(value) != 1:
        return False
    if "command" in value:
        return _text(value["command"])
    tests = value.get("tests")
    return (
        isinstance(tests, list)
        and 0 < len(tests) <= 100  # noqa: PLR2004
        and all(_text(test, 400) for test in tests)
    )


def checked_finding(finding: object) -> dict | None:  # noqa: C901, PLR0911 - one check per key
    """A finding as a review line keeps it, or None."""
    if not isinstance(finding, dict):
        return None
    ident = finding.get("id")
    if not isinstance(ident, str) or not _FINDING_ID.fullmatch(ident):
        return None
    if not (type(finding.get("pass")) is int and finding["pass"] >= 1):
        return None
    if finding.get("label") not in LABELS or finding.get("class") not in (*CLASSES, *TEST_REQUESTS):
        return None
    if not _text(finding.get("file"), 400) or not lines_ok(finding.get("lines")):
        return None
    if finding.get("disposition") not in DISPOSITIONS:
        return None
    out = {key: finding.get(key) for key in ("id", "pass", "label", "class", "file", "lines")}
    out["disposition"] = finding["disposition"]
    decision = finding.get("decision")
    if decision is None:
        return out
    if decision not in DECISIONS:
        return None
    out["decision"] = decision
    if decision == "check-added":
        proof = kept_proof(finding.get("proof"))
        if not _added(finding.get("added")) or not _proof(proof):
            return None
        out["added"], out["proof"] = finding["added"], proof
    elif decision == "no-check":
        if finding.get("reason") not in NO_CHECK_REASONS:
            return None
        out["reason"] = finding["reason"]
        if finding["reason"] == "covered":
            proof = kept_proof(finding.get("proof"))
            if not _text(finding.get("covered_by")) or not _proof(proof):
                return None
            out["covered_by"], out["proof"] = finding["covered_by"], proof
    elif decision == "deferred":
        if not (type(finding.get("issue")) is int and finding["issue"] >= 1):
            return None
        out["issue"] = finding["issue"]
    return out


def _pass(value: object) -> bool:
    return (
        isinstance(value, list)
        and len(value) == 4  # noqa: PLR2004
        and type(value[0]) is int
        and value[0] >= 1
        and _tree(value[1])
        and isinstance(value[2], str)
        and isinstance(value[3], str)
        and _SAFE_NAME.fullmatch(value[2]) is not None
        and _SAFE_NAME.fullmatch(value[3]) is not None
    )


def safe_name(value: str) -> str:
    """A reviewer's or an effort's name as the record keeps it: a plain name, else `unnamed`."""
    return value if _SAFE_NAME.fullmatch(value) else "unnamed"


def _review(line: dict, base: dict) -> dict | None:  # noqa: PLR0911 - one check per field
    pr = line.get("pr")
    if not (type(pr) is int and pr >= 1) or base["id"] != f"review:{pr}":
        return None
    if parse_time(line.get("merged")) is None or parse_time(line.get("first_read")) is None:
        return None
    status = line.get("status")
    if status not in REVIEW_STATUS or type(line.get("edited")) is not bool:
        return None
    why, block = line.get("why"), line.get("block")
    if status == "unreadable" and why not in BLOCK_PROBLEMS:
        return None
    if not _opt(block, lambda b: isinstance(b, str) and _DIGEST.fullmatch(b) is not None):
        return None
    passes, findings = line.get("passes"), line.get("findings")
    if not (isinstance(passes, list) and all(_pass(p) for p in passes)):
        return None
    if not (isinstance(findings, list) and len(findings) <= MAX_FINDINGS):
        return None
    kept = [checked_finding(finding) for finding in findings]
    if any(finding is None for finding in kept):
        return None
    if status != "reviewed" and (passes or kept):
        return None
    return {**base, "pr": pr, "merged": line["merged"], "first_read": line["first_read"],
            "status": status, "why": why if status == "unreadable" else None, "block": block,
            "edited": line["edited"], "passes": passes, "findings": kept}  # fmt: skip


def checked_item(item: object) -> dict | None:
    if not isinstance(item, dict) or item.get("kind") not in PROOF_KINDS:
        return None
    finding = item.get("finding")
    if not _opt(finding, lambda f: isinstance(f, str) and _FINDING_ID.fullmatch(f) is not None):
        return None
    if item.get("result") not in PROOF_RESULTS:
        return None
    out: dict = {"finding": finding, "kind": item["kind"], "result": item["result"],
                 "covered": item.get("covered") is True}  # fmt: skip
    if item["kind"] == "command":
        if not _text(item.get("command")):
            return None
        out["command"] = item["command"]
    else:
        tests = item.get("tests")
        if not isinstance(tests, list) or len(tests) > 100:  # noqa: PLR2004
            return None
        if not all(_text(test, 400) for test in tests):
            return None
        out["tests"] = tests
    return out


def _proof_line(line: dict, base: dict) -> dict | None:  # noqa: PLR0911 - one check per field
    run = line.get("run")
    if not isinstance(run, str) or not _RUN.fullmatch(run) or base["id"] != f"proof:{run}":
        return None
    if parse_time(line.get("started")) is None or not _tree(line.get("tree")):
        return None
    if not _opt(line.get("commit"), _tree) or line.get("source") not in PROOF_SOURCES:
        return None
    if not _opt(line.get("check"), _text):
        return None
    steps, items = line.get("steps"), line.get("items")
    if not (isinstance(steps, list) and len(steps) <= MAX_STEPS and all(map(_text, steps))):
        return None
    if not (isinstance(items, list) and len(items) <= MAX_ITEMS):
        return None
    kept = [checked_item(item) for item in items]
    if any(item is None for item in kept):
        return None
    return {**base, "run": run, "started": line["started"], "tree": line["tree"],
            "commit": line.get("commit"), "source": line["source"], "check": line.get("check"),
            "steps": steps, "items": kept}  # fmt: skip


def _command(value: object) -> bool:
    return (
        isinstance(value, list)
        and len(value) == 2  # noqa: PLR2004
        and _text(value[0], 100)
        and value[1] in COMMAND_ENDS
    )


def _step(value: object) -> bool:
    if not (isinstance(value, list) and len(value) == 8):  # noqa: PLR2004
        return False
    workflow, job, leg, step, name, result, cwd, commands = value
    if not _opt(cwd, _text) or not _opt(
        commands, lambda c: isinstance(c, list) and all(map(_command, c))
    ):
        return False
    if not _text(workflow) or not _text(name):
        return False
    if job is None and (leg is not None or step is not None):
        return False
    if job is not None and not (_text(job) and _opt(leg, _text) and _text(step)):
        return False
    return result is None or result in STEP_RESULTS


def _verify(line: dict, base: dict) -> dict | None:  # noqa: PLR0911 - one check per field
    run = line.get("run")
    if not isinstance(run, str) or not _RUN.fullmatch(run) or base["id"] != f"verify:{run}":
        return None
    if parse_time(line.get("started")) is None:
        return None
    if not _opt(line.get("tree"), _tree) or not _opt(line.get("tree_at_end"), _tree):
        return None
    if not _opt(line.get("head"), _tree) or type(line.get("clean")) is not bool:
        return None
    if not _opt(line.get("node"), lambda n: _text(n, 40)):
        return None
    status = line.get("status")
    if status is not None and status not in STEP_RESULTS:
        return None
    steps = line.get("steps")
    if not (isinstance(steps, list) and len(steps) <= MAX_STEPS and all(map(_step, steps))):
        return None
    keys = ("run", "started", "tree", "tree_at_end", "head", "clean", "node", "status", "steps")
    return {**base, **{key: line.get(key) for key in keys}}


def _issue(line: dict, base: dict) -> dict | None:
    number, labels = line.get("number"), line.get("labels")
    if not (type(number) is int and number >= 1) or base["id"] != f"issue:{number}":
        return None
    if line.get("state") not in ("open", "closed"):
        return None
    if not (isinstance(labels, list) and all(_text(label, 100) for label in labels)):
        return None
    return {**base, "number": number, "state": line["state"], "labels": labels}


def checked_evidence(line: dict) -> dict | None:
    """An evidence line as this botcore can use it, unknown fields dropped, or None."""
    identifier = line.get("id")
    if not isinstance(identifier, str) or not _count(line.get("v")):
        return None
    if parse_time(line.get("at")) is None:
        return None
    base = {"id": identifier, "kind": line["kind"], "v": line["v"], "at": line["at"]}
    return {"review": _review, "proof": _proof_line, "verify": _verify, "issue": _issue}[
        line["kind"]
    ](line, base)


def evidence_rank(line: dict) -> tuple:
    """What, after the rules' version, makes one evidence line win over another for its id."""
    if line["kind"] == "review":  # the first read wins; of one read, the copy that knows an edit
        read = parse_time(line["first_read"])
        return (-(read.timestamp() if read else 0.0), line["edited"])
    if line["kind"] == "verify":
        return (line["status"] is not None, 0.0)
    return (True, 0.0)
