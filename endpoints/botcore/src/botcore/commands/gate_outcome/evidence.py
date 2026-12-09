"""The record's lines of review evidence: a merged pull request's findings, a proof's run, a
local `pnpm verify` run and the state of an issue a finding was deferred to.

- `review` (`review:<pull request>`): the findings block of a merged pull request
  (docs/operations/findings-block.md, version 1) as the collector first read it after the
  merge: `pr`, `merged`, `first_read`, `status` (`reviewed`; `unreviewed`, a body with no
  Review section; `unreadable`, a Review section whose block does not parse, with `why` from
  BLOCK_PROBLEMS), `block` (a digest of the block's lines, to tell a later edit), `edited`
  (a later read found another block, which does not replace this one), `passes` (`[pass, tree,
  reviewer, effort]`) and `findings`. A finding keeps the block's keys but the reason a
  declined finding gives, which is prose: `id`, `pass`, `label`, `class`, `file`, `lines`,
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

A review line wins over another for its pull request by rules version (`REVIEW_RULES`) first,
then when it was read first, then when it knows of an edit: the block kept is the first one
read after the merge, whichever machine read it, except that a newer `REVIEW_RULES` collector
re-reads an older unreadable line whose reason it can resolve and its read wins.
For the others the newest line wins, and a verify run's line with its end over one without.
"""

from __future__ import annotations

import hashlib
import json
import re
from typing import TYPE_CHECKING

from botcore.commands.gate_outcome.block import path_problem
from botcore.commands.gate_outcome.checks import local_id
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

if TYPE_CHECKING:
    from botcore.commands.gate_outcome.checks import Known

REVIEW_RULES = 2  # 2: re-reads older unreadable lines whose reason a newer reader may resolve
PROOF_RULES = 1
VERIFY_RULES = 2  # 2: adds optional `base` commit and `failures` (lane failing test names)
ISSUE_RULES = 1
REVIEW_STATUS = ("reviewed", "unreviewed", "unreadable")
_SAFE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9 ._:+()/-]{0,99}")
_PROOF_SCOPE = re.compile(r"[A-Za-z0-9@][A-Za-z0-9 ._:+/@-]{0,99}")
DIGEST_PREFIX = "digest:"
_DIGEST_VALUE = re.compile(r"digest:[0-9a-f]{16}")
# Why a Review section's block could not be read, as a fixed list: no text of the body is kept
BLOCK_PROBLEMS = (
    "no-block", "several-blocks", "several-sections", "fence", "not-closed", "not-json",
    "header", "version", "finding", "counts", "too-large",
    # a header with parts (lushly-dev/afd#4497): its parts were not read, one is not among the
    # author's comments, one is posted twice, one is of another render, one does not parse, or
    # their findings do not match the header's digest; or three reads of them recorded nothing
    "parts-unread", "part-missing", "part-twice", "part-count", "part-unreadable", "part-digest",
    "parts-failed",
)  # fmt: skip
PROOF_SOURCES = ("review", "example")
PROOF_KINDS = ("tests", "command")
STEP_RESULTS = ("passed", "failed", "stopped", "skipped")
COMMAND_ENDS = ("passed", "failed", "not-run", "unknown")  # a group command, as verify reads it
# The most a review line may take in the record, as `record._serialize` writes it (ASCII, so its
# characters are its bytes). A bound on size, not a count of findings: a review too long for a
# pull request's body is carried in part comments (#4497), so a count cap would drop a whole
# review's dispositions (#4511). Typical findings take 100 to 300 bytes, so this holds thousands;
# at every field's bound (100 test paths of 400 characters) a finding takes about 41 KB.
MAX_REVIEW_BYTES = 2 * 1024 * 1024
_MIN_FINDING_BYTES = 90  # the smallest finding a line keeps takes more: a longer list cannot fit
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


def is_digest(value: object) -> bool:
    """Whether `value` is a deterministic digest token replacing unresolved free text."""
    return isinstance(value, str) and _DIGEST_VALUE.fullmatch(value) is not None


def digest_text(value: str) -> str:
    """A deterministic digest token for text that does not resolve to a known check or path."""
    return DIGEST_PREFIX + hashlib.sha256(value.encode("utf-8")).hexdigest()[:16]


def _repo_path(value: object, limit: int = 400) -> bool:
    """A path-shaped repository path safe for the record: no control characters, spaces or
    traversal."""
    return _text(value, limit) and not path_problem(value)


def _path_list(value: str) -> str | None:
    """A comma-separated list of path-shaped repository paths (each holding `/` or `.`),
    within the 300-character finding-text limit, or None."""
    parts = [part.strip() for part in value.split(",")]
    if not parts or any(
        not _repo_path(part) or ("/" not in part and "." not in part) for part in parts
    ):
        return None
    joined = ", ".join(parts)
    if len(joined) <= 300:  # noqa: PLR2004
        return joined
    compact = ",".join(parts)
    return compact if len(compact) <= 300 else None  # noqa: PLR2004


def resolve_covered_by(
    value: str, known: Known | None, seen: dict[str, set[str]] | None = None
) -> str:
    """Keep `covered_by` when it names a known check or valid repository test path(s);
    otherwise replace it with a deterministic digest token."""
    if is_digest(value):
        return value
    if known is not None and not known.error and known.has_check(value, seen):
        return value
    paths = _path_list(value)
    if paths is not None:
        return paths
    return digest_text(value)


def resolve_command(
    value: str, known: Known | None, seen: dict[str, set[str]] | None = None
) -> str:
    """Keep a command string when it resolves to a known check or command at the default
    branch's tip; otherwise replace it with a deterministic digest token."""
    if is_digest(value):
        return value
    if known is not None and not known.error:
        if known.has_check(value, seen) or value in known.commands:
            return value
    return digest_text(value)


def resolve_proof_check(
    value: str | None, known: Known | None, seen: dict[str, set[str]] | None = None
) -> str | None:
    """Keep a proof's `check` when it is null, a known check/workflow (with optional safe
    scope), or `command: <known command>`; digest anything unresolved."""
    if value is None or is_digest(value):
        return value
    if value.startswith("command: "):
        cmd = value.removeprefix("command: ")
        return f"command: {resolve_command(cmd, known, seen)}"
    if known is not None and not known.error:
        if known.has_check(value, seen) or value in known.files:
            return value
        if value.endswith(")") and " (" in value:
            workflow, _, rest = value.partition(" (")
            scope = rest[:-1]
            if (
                workflow in known.files
                and _PROOF_SCOPE.fullmatch(scope) is not None
                and len(scope.split()) <= 3  # noqa: PLR2004
            ):
                return value
    return digest_text(value)


def resolve_proof_step(
    value: str, known: Known | None, seen: dict[str, set[str]] | None = None
) -> str:
    """Keep a proof step command when it is known at the default branch's tip, else digest."""
    return resolve_command(value, known, seen)


def resolve_verify_step_name(workflow: str, job: str | None, name: str, known: Known | None) -> str:
    """Keep a verify step's `name` when it names a known local check or workflow step;
    otherwise replace it with a deterministic digest token."""
    if is_digest(name):
        return name
    if known is not None and not known.error:
        if job is None:
            if local_id(name) in known.local_entries or local_id(name) in known.local:
                return name
        elif known.has_step_name(workflow, name):
            return name
    return digest_text(name)


def _added(value: object) -> bool:
    if not isinstance(value, dict) or len(value) != 1:
        return False
    if "command" in value:
        return _text(value["command"])
    tests = value.get("tests")
    return (
        isinstance(tests, list)
        and 0 < len(tests) <= 100  # noqa: PLR2004
        and all(_repo_path(test) for test in tests)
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
    if not _repo_path(finding.get("file")) or not lines_ok(finding.get("lines")):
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
    if not (isinstance(findings, list) and len(findings) <= MAX_REVIEW_BYTES // _MIN_FINDING_BYTES):
        return None
    kept = [checked_finding(finding) for finding in findings]
    if any(finding is None for finding in kept):
        return None
    if status != "reviewed" and (passes or kept):
        return None
    out = {**base, "pr": pr, "merged": line["merged"], "first_read": line["first_read"],
           "status": status, "why": why if status == "unreadable" else None, "block": block,
           "edited": line["edited"], "passes": passes, "findings": kept}  # fmt: skip
    if len(json.dumps(out, separators=(",", ":"))) > MAX_REVIEW_BYTES:
        return None
    return out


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
        if not all(_repo_path(test) for test in tests):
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


def _step_seconds(value: object) -> bool:
    return value is None or (
        isinstance(value, (int, float)) and not isinstance(value, bool) and 0 <= value < 10**6  # noqa: PLR2004
    )


def _verify_test_name_ok(value: object) -> bool:
    from botcore.commands.gate_outcome.pairs import is_kept_test_name

    return is_kept_test_name(value)


def _verify_failures(value: object, step_count: int) -> bool:
    if value is None:
        return True
    if not isinstance(value, dict) or set(value) != {"tests", "total", "by_step"}:
        return False
    tests, total, by_step = value["tests"], value["total"], value["by_step"]
    if not (
        isinstance(tests, list)
        and len(tests) <= 50  # noqa: PLR2004
        and all(_verify_test_name_ok(name) for name in tests)
        and _count(total)
        and isinstance(by_step, list)
        and len(by_step) <= step_count
    ):
        return False
    for entry in by_step:
        if not (
            isinstance(entry, list)
            and len(entry) == 2  # noqa: PLR2004
            and type(entry[0]) is int
            and 0 <= entry[0] < step_count
            and isinstance(entry[1], list)
            and len(entry[1]) <= 50  # noqa: PLR2004
            and all(_verify_test_name_ok(name) for name in entry[1])
        ):
            return False
    return True


_SCOPE_DIGEST = re.compile(r"[0-9a-f]{16}")


def _verify(line: dict, base: dict) -> dict | None:  # noqa: PLR0911 - one check per field
    run = line.get("run")
    if not isinstance(run, str) or not _RUN.fullmatch(run) or base["id"] != f"verify:{run}":
        return None
    if parse_time(line.get("started")) is None:
        return None
    if not _opt(line.get("tree"), _tree) or not _opt(line.get("tree_at_end"), _tree):
        return None
    if not _opt(line.get("head"), _tree) or not _opt(line.get("base"), _tree):
        return None
    if not _opt(
        line.get("scope_id"),
        lambda s: isinstance(s, str) and _SCOPE_DIGEST.fullmatch(s) is not None,
    ):
        return None
    if type(line.get("clean")) is not bool:
        return None
    if not _opt(line.get("node"), lambda n: _text(n, 40)):
        return None
    status = line.get("status")
    if status is not None and status not in STEP_RESULTS:
        return None
    steps = line.get("steps")
    if not (isinstance(steps, list) and len(steps) <= MAX_STEPS and all(map(_step, steps))):
        return None
    seconds = line.get("seconds")
    if seconds is not None and not (
        isinstance(seconds, list)
        and len(seconds) == len(steps)
        and all(map(_step_seconds, seconds))
    ):
        return None
    failures = line.get("failures")
    if not _verify_failures(failures, len(steps)):
        return None
    keys = ("run", "started", "tree", "tree_at_end", "head", "clean", "node", "status", "steps")
    out = {**base, **{key: line.get(key) for key in keys}}
    if line.get("base") is not None:
        out["base"] = line["base"]
    if line.get("scope_id") is not None:
        out["scope_id"] = line["scope_id"]
    if seconds is not None:
        out["seconds"] = seconds
    if failures is not None:
        out["failures"] = failures
    return out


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
    if line["kind"] == "pair":
        from botcore.commands.gate_outcome.pairs import checked_pair

        return checked_pair(line, base)
    return {"review": _review, "proof": _proof_line, "verify": _verify, "issue": _issue}[
        line["kind"]
    ](line, base)


def evidence_rank(line: dict) -> tuple:
    """What, after the rules' version, makes one evidence line win over another for its id."""
    if line["kind"] == "review":  # the first read wins; of one read, the copy that knows an edit
        read = parse_time(line["first_read"])
        return (-(read.timestamp() if read else 0.0), line["edited"])
    if line["kind"] == "verify":
        return (line["status"] is not None, line.get("failures") is not None)
    if line["kind"] == "pair":
        from botcore.commands.gate_outcome.pairs import pair_rank

        return pair_rank(line)
    return (True, 0.0)
