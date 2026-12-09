"""Reading a pull request's findings block (docs/operations/findings-block.md, version 1) as
`scripts/findings.mjs check-body` reads it: the body's Review section, the one fenced
`afd-findings` block inside it, its header and its findings. A body that script would refuse
is `unreadable` here, with why from a fixed list (evidence.BLOCK_PROBLEMS); a body with no
Review section is `unreviewed`. A test holds the two readers to the same answers.

A long review's block holds its header alone, with `"parts": N`, and its findings follow in N
`afd-findings-part` blocks, each a comment by the pull request's author: `read_body` asks for
those comments only for such a header, and joins them as findings-parts.mjs's `joinParts` does,
refusing parts whose findings do not match the header's `digest`. Such a record's digest is the
body's block's, the header alone, which binds its parts.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
from collections.abc import Callable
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
PART_FENCE = "afd-findings-part"
PART_VERSION = 1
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
_PARTS_DIGEST = re.compile(r"sha256:[0-9a-f]{64}")


def js_trim(value: str) -> str:
    """JavaScript's `String.prototype.trim`."""
    return value.strip(_JS_SPACE)


_HEADER_KEYS = ("format", "version", "passes", "findings", "missing_tests", "parts", "digest")
_PART_KEYS = ("format", "version", "part", "of")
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
    parts: int | None = None  # a header with parts, before its parts are joined to it
    bound: str | None = None  # that header's digest of its parts' findings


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
    if finding["disposition"] == "declined" and not _text(finding.get("reason"), 300):
        return True  # a declined blocker is allowed, as findings.mjs allows it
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


def _digest(lines: list[str]) -> str:
    """The record's digest of a block's lines."""
    return hashlib.sha256("\n".join(lines).encode("utf-8")).hexdigest()[:24]


def parts_digest(lines: list[str]) -> str:
    """A parts header's `digest`, as findings-parts.mjs's `partsDigest` writes it: SHA-256 of
    the findings' lines as the parts hold them, in order, joined with a line feed."""
    return "sha256:" + hashlib.sha256("\n".join(lines).encode("utf-8")).hexdigest()


def parse_block(  # noqa: C901, PLR0911, PLR0912 - findings.mjs's parseBlock
    content: str, *, joined: bool = False
) -> Read:
    """The header and findings of a block's lines, as findings.mjs's `parseBlock` reads them.
    A header with `parts` holds no findings: it reads as status `parts`, with `parts`, and the
    record is read once its parts are joined to it (`joined`)."""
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
    parted = "parts" in header
    if parted and (not _whole(header["parts"]) or (not joined and findings)):
        return Read("unreadable", "header")
    bound = header.get("digest")
    if parted != ("digest" in header) or (
        parted and not (isinstance(bound, str) and _PARTS_DIGEST.fullmatch(bound))
    ):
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
    if parted and not joined:
        for key in ("findings", "missing_tests"):
            count = _number(header.get(key))
            if count is None or not count.is_integer() or count < 0:
                return Read("unreadable", "header")
        return Read("parts", parts=int(_number(header["parts"]) or 0), digest=_digest(lines),
                    bound=str(bound))  # fmt: skip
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
    digest = _digest(lines)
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


def top_fences(text: str) -> tuple[list[Fence], list[str]]:
    """The fences of a text outside any other, and its other lines that are not blank, as
    findings.mjs's `topFences` finds them."""
    fences: list[Fence] = []
    outside: list[str] = []
    fence: Fence | None = None
    for line in re.split(r"\r?\n", text):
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
            fences.append(fence)
        elif js_trim(line) != "":
            outside.append(line)
    return fences, outside


@dataclass
class Part:
    """One continuation part: `part` of `of`, and its findings' lines."""

    part: int
    of: int
    lines: list[str]


def parse_part(text: str) -> Part | str | None:  # noqa: PLR0911 - findings.mjs's parsePart
    """A comment's part, None for a comment with no part block, or "part-unreadable" for one
    findings.mjs's `parsePart` refuses."""
    fences, outside = top_fences(text)
    found = [fence for fence in fences if fence.info == PART_FENCE]
    if not found:
        return None
    bad = "part-unreadable"
    if len(found) > 1 or found[0].open != f"```{PART_FENCE}":
        return bad
    if not found[0].closed or found[0].close != "```" or len(fences) > 1 or outside:
        return bad
    lines = [line for line in found[0].lines if js_trim(line) != ""]
    if not lines:
        return bad
    try:
        header = _loads(lines[0])
    except (ValueError, RecursionError):
        return bad
    if not isinstance(header, dict) or header.get("format") != PART_FENCE:
        return bad
    if _number(header.get("version")) != PART_VERSION or set(header) - set(_PART_KEYS):
        return bad
    part, of = header.get("part"), header.get("of")
    if not _whole(part) or not _whole(of) or float(part) > float(of):  # type: ignore[arg-type]
        return bad
    return Part(int(float(part)), int(float(of)), lines[1:])  # type: ignore[arg-type]


def join_parts(header: Read, header_line: str, comments: list[str]) -> Read:
    """The record a header with parts (`header`, its block read alone) and the author's comments
    make together, as findings.mjs's `joinParts` reads them: a comment with no part block is
    passed over, and the parts' findings must match the header's digest."""
    count = header.parts or 0
    by_part: dict[int, list[str]] = {}
    for text in comments:
        part = parse_part(text)
        if part is None:
            continue
        if isinstance(part, str):
            return Read("unreadable", part)
        if part.of != count:
            return Read("unreadable", "part-count")
        if part.part in by_part:
            return Read("unreadable", "part-twice")
        by_part[part.part] = part.lines
    if len(by_part) != count:  # each part held is one of 1 to count, once
        return Read("unreadable", "part-missing")
    findings: list[str] = []
    for number in range(1, count + 1):
        findings += by_part[number]
    if parts_digest(findings) != header.bound:
        return Read("unreadable", "part-digest")
    return parse_block("\n".join([header_line, *findings]), joined=True)


def read_body(body: object, comments: Callable[[], list[str]] | None = None) -> Read:
    """A merged pull request's body as the record keeps it. A block whose header has parts
    is read with `comments()`, the bodies of the pull request author's comments, oldest first;
    without it, it is `unreadable` (`parts-unread`). It never raises but what `comments` raises:
    one body this cannot read is `unreadable`, and the collection goes on."""
    try:
        return _read_body(body, comments)
    except (ValueError, TypeError, OverflowError, RecursionError):
        return Read("unreadable", "not-json")


def _read_body(body: object, comments: Callable[[], list[str]] | None) -> Read:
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
        if read.status not in ("reviewed", "parts"):
            return read
        reads.append((read, found[0].lines))
    if len(reads) > 1:
        return Read("unreadable", "several-sections")
    read, lines = reads[0]
    if read.parts is None:
        return read
    if comments is None:
        return Read("unreadable", "parts-unread", digest=read.digest)
    header_line = next(line for line in lines if js_trim(line) != "")
    joined = join_parts(read, header_line, comments())
    joined.digest = read.digest  # the body's block, the header alone, which binds its parts
    return joined
