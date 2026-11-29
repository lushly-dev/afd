"""Reading a pull request's findings block (docs/operations/findings-block.md, version 1) as
`scripts/findings.mjs check-body` reads it: the body's Review section, the one fenced
`afd-findings` block inside it, its header and its findings. A body that script would refuse
is `unreadable` here, with why from a fixed list (evidence.BLOCK_PROBLEMS); a body with no
Review section is `unreviewed`. A test holds the two readers to the same answers.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
from dataclasses import dataclass, field

from botcore.commands.gate_outcome.record import (
    CLASSES,
    DECISIONS,
    DISPOSITIONS,
    LABELS,
    MISSING_TEST,
    NO_CHECK_REASONS,
    PROOF_RESULTS,
    TEST_REQUESTS,
)

FENCE = "afd-findings"
BLOCK_VERSION = 1
# JavaScript's whitespace (`\s`, `trim`) and what its `.` does not match, which Python's differ
# from: JavaScript leaves out \x1c to \x1f and \x85, and takes \ufeff
_JS_SPACE = (
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007"
    "\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)
_S = f"[{_JS_SPACE}]"
_NOT_S = f"[^{_JS_SPACE}"
_DOT = "[^\n\r\u2028\u2029]"
_HEADING = re.compile(rf"^ {{0,3}}(#{{1,6}})[ \t]+({_DOT}*?)[ \t]*#*[ \t]*$")
_FENCE_OPEN = re.compile(rf"^ {{0,3}}(`{{3,}}|~{{3,}})[ \t]*({_NOT_S}`]*)[^`]*$")
_REVIEW = re.compile(r"^review\b", re.IGNORECASE | re.ASCII)
_OBJECT_ID = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")
_LINES = re.compile(r"([1-9]\d*)(?:-([1-9]\d*))?", re.ASCII)
_FINDING_ID = re.compile(r"[1-9]\d{0,5}", re.ASCII)
_SPACE = re.compile(f"[{_JS_SPACE}`:]")


def js_trim(value: str) -> str:
    """JavaScript's `String.prototype.trim`."""
    return value.strip(_JS_SPACE)


_HEADER_KEYS = ("format", "version", "passes", "findings", "missing_tests")
_PASS_KEYS = ("pass", "reviewer", "effort", "tree")
_FINDING_WORDS = (*CLASSES, *TEST_REQUESTS)


@dataclass
class Fence:
    marker: str
    info: str
    open: str
    lines: list[str] = field(default_factory=list)
    closed: bool = False
    close: str = ""


@dataclass
class Read:
    """What a body holds: `status` reviewed, unreviewed or unreadable (with `why`)."""

    status: str
    why: str | None = None
    passes: list[dict] = field(default_factory=list)
    findings: list[dict] = field(default_factory=list)
    digest: str | None = None  # of the block's lines, to tell a later edit


def _text(value: object, most: int = 200) -> bool:
    """findings.mjs's `text`: one line of text that is not blank, at most `most` long."""
    return (
        isinstance(value, str)
        and js_trim(value) != ""
        and len(value.encode("utf-16-le", "surrogatepass")) // 2 <= most
        and "\r" not in value
        and "\n" not in value
    )


def _whole(value: object) -> bool:
    """A whole number from 1, as JavaScript's Number.isInteger reads JSON."""
    if isinstance(value, bool):
        return False
    number = _number(value)
    return number is not None and number != math.inf and number.is_integer() and number >= 1


def _number(value: object) -> float | None:
    """A JSON number as JavaScript reads it: past a float's range, Infinity."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        return float(value)
    except OverflowError:
        return math.inf if value > 0 else -math.inf


def path_problem(path: object) -> bool:
    """Whether findings.mjs's `checkPath` refuses `path`."""
    if not _text(path, 400):
        return True
    assert isinstance(path, str)
    if path.startswith(("/", "\\")) or re.match(r"^[A-Za-z]:", path) or "\\" in path:
        return True
    if any(part in ("..", ".", "") for part in path.split("/")):
        return True
    return _SPACE.search(path) is not None


def _lines_problem(lines: object) -> bool:
    if lines is None:
        return False
    match = _LINES.fullmatch(lines) if isinstance(lines, str) else None
    # compared as JavaScript's Number compares them, past 2**53 too
    return match is None or (match.group(2) is not None and float(match[2]) < float(match[1]))


def _proof_problem(proof: object) -> bool:
    if proof is None:
        return False
    if not isinstance(proof, dict) or set(proof) - {"result", "run"}:
        return True
    return proof.get("result") not in PROOF_RESULTS or not _text(proof.get("run"), 100)


def _decides(finding: dict) -> bool:
    return finding.get("disposition") == "valid" and finding.get("class") != MISSING_TEST


def _keys_for(finding: dict) -> list[str]:
    keys = ["id", "pass", "label", "class", "file", "lines", "disposition"]
    if finding.get("disposition") == "declined":
        keys.append("reason")
    if not _decides(finding):
        return keys
    keys.append("decision")
    decision = finding.get("decision")
    if decision == "check-added":
        keys += ["added", "proof"]
    if decision == "no-check":
        keys.append("reason")
        if finding.get("reason") == "covered":
            keys += ["covered_by", "proof"]
    if decision == "deferred":
        keys.append("issue")
    return keys


def finding_problem(finding: object) -> bool:  # noqa: C901, PLR0911, PLR0912 - findings.mjs's checks
    """Whether findings.mjs's `checkFinding` refuses a finding."""
    if not isinstance(finding, dict):
        return True
    ident = finding.get("id")
    if not isinstance(ident, str) or not _FINDING_ID.fullmatch(ident):
        return True
    if not _whole(finding.get("pass")) or finding.get("label") not in LABELS:
        return True
    if finding.get("class") not in _FINDING_WORDS or path_problem(finding.get("file")):
        return True
    if _lines_problem(finding.get("lines")) or finding.get("disposition") not in DISPOSITIONS:
        return True
    if finding["disposition"] == "declined" and (
        finding["label"] == "blocker" or not _text(finding.get("reason"), 300)
    ):
        return True
    if _decides(finding):
        if finding.get("decision") not in DECISIONS:
            return True
        if finding["decision"] == "no-check" and finding.get("reason") not in NO_CHECK_REASONS:
            return True
    allowed = _keys_for(finding)
    if set(finding) - set(allowed) or any(key not in finding for key in allowed):
        return True
    if "added" in finding:
        added = finding["added"]
        shape = list(added) if isinstance(added, dict) else []
        if len(shape) != 1 or shape[0] not in ("tests", "command"):
            return True
        if shape[0] == "command" and not _text(added["command"], 300):
            return True
        if shape[0] == "tests":
            tests = added["tests"]
            if not isinstance(tests, list) or not tests or any(map(path_problem, tests)):
                return True
            if len(set(tests)) != len(tests):
                return True
    if "covered_by" in finding and not _text(finding["covered_by"], 300):
        return True
    if "issue" in finding and not _whole(finding["issue"]):
        return True
    return "proof" in finding and _proof_problem(finding["proof"])


def _reject_constant(name: str) -> object:
    raise ValueError(f"{name} is not JSON")


def _loads(line: str) -> object:
    return json.loads(line, parse_constant=_reject_constant)


def parse_block(content: str) -> Read:  # noqa: C901, PLR0911, PLR0912 - findings.mjs's parseBlock
    """The header and findings of a block's lines, as findings.mjs's `parseBlock` reads them."""
    lines = [line for line in re.split(r"\r?\n", content) if js_trim(line) != ""]
    if not lines:
        return Read("unreadable", "header")
    parsed = []
    for line in lines:
        try:
            parsed.append(_loads(line))
        except (ValueError, RecursionError):  # nesting JavaScript reads and Python cannot
            return Read("unreadable", "not-json")
    header, findings = parsed[0], parsed[1:]
    if not isinstance(header, dict) or header.get("format") != FENCE:
        return Read("unreadable", "header")
    version = _number(header.get("version"))
    if version != BLOCK_VERSION:
        return Read("unreadable", "version")
    if set(header) - set(_HEADER_KEYS):
        return Read("unreadable", "header")
    passes = header.get("passes")
    if not isinstance(passes, list) or not passes:
        return Read("unreadable", "header")
    for index, entry in enumerate(passes):
        if not isinstance(entry, dict) or set(entry) - set(_PASS_KEYS):
            return Read("unreadable", "header")
        if _number(entry.get("pass")) != index + 1:
            return Read("unreadable", "header")
        if not _text(entry.get("reviewer"), 100) or not _text(entry.get("effort"), 100):
            return Read("unreadable", "header")
        if not isinstance(entry.get("tree"), str) or not _OBJECT_ID.fullmatch(entry["tree"]):
            return Read("unreadable", "header")
    seen: set[str] = set()
    for finding in findings:
        if finding_problem(finding):
            return Read("unreadable", "finding")
        assert isinstance(finding, dict)
        if finding["id"] in seen or (_number(finding["pass"]) or 0) > len(passes):
            return Read("unreadable", "finding")
        seen.add(finding["id"])
    counted = sum(finding["class"] != MISSING_TEST for finding in findings)  # type: ignore[index]
    if _number(header.get("findings")) != counted or _number(header.get("missing_tests")) != (
        len(findings) - counted
    ):
        return Read("unreadable", "counts")
    digest = hashlib.sha256("\n".join(lines).encode("utf-8")).hexdigest()[:24]
    kept_passes = [
        {
            "pass": index + 1,
            "tree": entry["tree"],
            "reviewer": entry["reviewer"],
            "effort": entry["effort"],
        }  # fmt: skip
        for index, entry in enumerate(passes)
    ]
    kept = []
    for finding in findings:
        assert isinstance(finding, dict)
        one = dict(finding)
        one["pass"] = int(one["pass"])
        if "issue" in one:
            one["issue"] = int(one["issue"])
        if one.get("disposition") == "declined":
            one.pop("reason", None)  # prose: the record keeps no reason a person wrote
        kept.append(one)
    return Read("reviewed", None, kept_passes, kept, digest)


def review_sections(body: str) -> list[list[Fence]]:
    """The fenced blocks of each Review section of a body, as findings.mjs's
    `reviewSections` finds them. A heading inside a fence is not a heading."""
    sections: list[list[Fence]] = []
    current: dict | None = None
    fence: Fence | None = None
    for line in re.split(r"\r?\n", body):
        if fence is not None:
            mark = re.escape(fence.marker[0])
            if re.match(rf"^ {{0,3}}{mark}{{{len(fence.marker)},}}[ \t]*$", line):
                fence.closed, fence.close = True, line
                fence = None
            else:
                fence.lines.append(line)
            continue
        opened = _FENCE_OPEN.match(line)
        if opened:
            fence = Fence(opened.group(1), opened.group(2), line)
            if current is not None:
                current["fences"].append(fence)
            continue
        heading = _HEADING.match(line)
        if not heading:
            continue
        level = len(heading.group(1))
        if current is not None and level <= current["level"]:
            current = None
        if current is None and _REVIEW.match(js_trim(re.sub(r"[*_`]", "", heading.group(2)))):
            current = {"level": level, "fences": []}
            sections.append(current["fences"])
    return sections


def read_body(body: object) -> Read:
    """A merged pull request's body as the record keeps it. It never raises: one body this
    cannot read is `unreadable`, and the collection goes on."""
    try:
        return _read_body(body)
    except (ValueError, TypeError, OverflowError, RecursionError):
        return Read("unreadable", "not-json")


def _read_body(body: object) -> Read:
    sections = review_sections(body if isinstance(body, str) else "")
    if not sections:
        return Read("unreviewed")
    reads = []
    for fences in sections:
        found = [fence for fence in fences if fence.info == FENCE]
        if any(fence.open != f"```{FENCE}" for fence in found):
            return Read("unreadable", "fence")
        if any(fence.closed and fence.close != "```" for fence in found):
            return Read("unreadable", "fence")
        if not found:
            return Read("unreadable", "no-block")
        if len(found) > 1:
            return Read("unreadable", "several-blocks")
        if not found[0].closed:
            return Read("unreadable", "not-closed")
        read = parse_block("\n".join(found[0].lines))
        if read.status != "reviewed":
            return read
        reads.append(read)
    if len(reads) > 1:
        return Read("unreadable", "several-sections")
    return reads[0]
