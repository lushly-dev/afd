"""alfred_result_guards — Detect silent early returns on CommandResult in tests.

Provenance: Re-derived under MIT from Lushly's ``scripts/check-test-result-guards.mjs``
per owner decision (2026-11-16, see issue #2833).

A test that writes ``if (!result.success) return;`` (TypeScript/JavaScript) or
``if not result.success: return`` (Python) exits early and passes without
running any subsequent assertions when a command fails unexpectedly.
"""

from __future__ import annotations

import ast
import os
import re
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path

from afd.core.result import CommandResult, error, success
from afd.lushx_ext.linters import AFDLinter

RULE_ID = "no-result-guard-early-return"

_JS_EXTENSIONS = {".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"}
_JS_TEST_RE = re.compile(r"\.(?:test|spec)\.(?:[cm]?[jt]sx?)$", re.IGNORECASE)
_PY_TEST_RE = re.compile(r"^(?:test_.*|.*_test)\.py$")

_RESULT_GUARD_COND_RE = re.compile(r"\.(?:success|data|error)\b|\berror\b")
_IF_KEYWORD_RE = re.compile(r"(?<![.\w$])if\b")
_ELSE_KEYWORD_RE = re.compile(r"(?<![.\w$])else\b")
_BARE_RETURN_RE = re.compile(r"(?<![.\w$])return(?![\w$])[ \t]*(?:;|\r?\n|\}|$)")
_UNCONDITIONAL_FAIL_RE = re.compile(
    r"^(?:await\s+)?(?:throw\b|expect\s*\(|assert(?:\.\w+)?\s*\(|fail\s*\()"
)
_SUITE_OR_TEST_CALL_RE = re.compile(
    r"(?<![.\w$])(?:describe|it|test|beforeEach|afterEach|beforeAll|afterAll)"
    r"(?:\.(?:only|skip|todo|concurrent|sequential|fails|each|for))*"
    r"(?:\s*\([^)]*\))?\s*\($"
)
_TEST_CASE_CALL_RE = re.compile(
    r"(?<![.\w$])(?:it|test)(?:\.(?:only|skip|todo|concurrent|sequential|fails|each|for))*"
    r"(?:\s*\([^)]*\))?\s*\($"
)
_REGEX_PREV_KEYWORDS = {
    "return",
    "case",
    "throw",
    "in",
    "of",
    "typeof",
    "void",
    "delete",
    "await",
    "yield",
    "else",
    "do",
    "new",
}
# Note: `<` is excluded so JSX closing tags (`</Tag>`) are not misread as regex literals.
_REGEX_PREV_CHARS = set("([{,;=!&|?~+-*%^>:")

_ACTIONABLE_SUGGESTION = (
    "Replace silent early returns in tests with an explicit assertion or throw "
    "(for example `expect(result.success).toBe(true); if (!result.success) throw new Error(...)` "
    "in TypeScript/JavaScript or `assert result.success` in Python) so unexpected failures "
    "cannot pass silently."
)


@dataclass(frozen=True)
class ResultGuardViolation:
    """A single silent early-return guard detected in a test file."""

    file: str
    line: int
    snippet: str
    rule: str = RULE_ID
    message: str = "Silent early return guarded on a CommandResult property in a test"
    suggestion: str = _ACTIONABLE_SUGGESTION

    def to_dict(self) -> dict[str, object]:
        return {
            "file": self.file,
            "line": self.line,
            "snippet": self.snippet,
            "rule": self.rule,
            "message": self.message,
            "suggestion": self.suggestion,
        }


# ─── File discovery & containment ────────────────────────────────────────────


def is_js_test_file(path: Path) -> bool:
    """Return True if ``path`` is a JS/TS test file (``*.test.*`` or ``*.spec.*``)."""
    return path.suffix.lower() in _JS_EXTENSIONS and bool(_JS_TEST_RE.search(path.name))


def is_py_test_file(path: Path) -> bool:
    """Return True if ``path`` is a Python test file (``test_*.py`` or ``*_test.py``)."""
    return bool(_PY_TEST_RE.match(path.name))


def _is_within_boundary(candidate: Path, boundary_resolved: Path) -> bool:
    """Return True if ``candidate`` resolves inside ``boundary_resolved``."""
    try:
        resolved = candidate.resolve(strict=True)
    except OSError:
        return False
    return resolved.is_relative_to(boundary_resolved)


def _iter_test_files(root: Path, boundary_resolved: Path) -> Iterator[Path]:
    """Yield contained JS/TS and Python test files under ``root``, pruning skipped directories."""
    if root.is_file():
        if (is_js_test_file(root) or is_py_test_file(root)) and _is_within_boundary(
            root, boundary_resolved
        ):
            yield root
        return

    if not _is_within_boundary(root, boundary_resolved):
        return

    skip_dirs = AFDLinter.SKIP_DIRS
    skip_patterns = AFDLinter.SKIP_PATH_PATTERNS

    def skipped(relative: str) -> bool:
        return any(pattern in relative for pattern in skip_patterns)

    for dirpath, dirnames, filenames in os.walk(root):
        relative_dir = Path(dirpath).relative_to(root).as_posix()
        prefix = "/" if relative_dir == "." else f"/{relative_dir}/"
        kept_dirs: list[str] = []
        for name in sorted(dirnames):
            if name in skip_dirs or skipped(f"{prefix}{name}/"):
                continue
            dir_candidate = Path(dirpath) / name
            if dir_candidate.is_symlink() and not _is_within_boundary(
                dir_candidate, boundary_resolved
            ):
                continue
            kept_dirs.append(name)
        dirnames[:] = kept_dirs
        for filename in sorted(filenames):
            candidate = Path(dirpath) / filename
            if skipped(f"{prefix}{filename}"):
                continue
            if not (is_js_test_file(candidate) or is_py_test_file(candidate)):
                continue
            if candidate.is_symlink() and not _is_within_boundary(candidate, boundary_resolved):
                continue
            yield candidate


def _read(path: Path) -> tuple[str | None, str | None]:
    try:
        return path.read_text(encoding="utf-8", errors="ignore"), None
    except OSError as exc:
        return None, str(exc)


# ─── JS/TS lexical masking & scanning ────────────────────────────────────────


def _precedes_regex(out: list[str], index: int) -> bool:
    """Heuristic check whether ``/`` at ``index`` starts a JS regex literal."""
    j = index - 1
    while j >= 0 and out[j].isspace():
        j -= 1
    if j < 0:
        return True
    ch = out[j]
    if ch in _REGEX_PREV_CHARS:
        return True
    if ch.isalnum() or ch in "_$":
        start = j
        while start > 0 and (out[start - 1].isalnum() or out[start - 1] in "_$"):
            start -= 1
        word = "".join(out[start : j + 1])
        return word in _REGEX_PREV_KEYWORDS
    return False


def _mask_js_non_code(text: str) -> str:
    """Replace JS/TS comments, string literals, template text and regexes with spaces.

    Newlines are preserved so character offsets map to exact 1-based line numbers.
    Expressions inside template ``${...}`` substitutions remain masked recursively
    rather than blindly blanked so code inside them is still handled consistently.
    """
    out = list(text)
    n = len(text)

    def blank(start: int, end: int) -> None:
        for idx in range(start, end):
            if out[idx] != "\n":
                out[idx] = " "

    def scan(i: int, stop_on_rbrace: bool = False) -> int:
        brace_depth = 0
        while i < n:
            ch = text[i]
            if stop_on_rbrace:
                if ch == "{":
                    brace_depth += 1
                    i += 1
                    continue
                if ch == "}":
                    if brace_depth == 0:
                        return i
                    brace_depth -= 1
                    i += 1
                    continue

            if text.startswith("//", i):
                end = text.find("\n", i)
                end = n if end == -1 else end
                blank(i, end)
                i = end
            elif text.startswith("/*", i):
                end = text.find("*/", i + 2)
                end = n if end == -1 else end + 2
                blank(i, end)
                i = end
            elif ch in "'\"":
                start = i
                i += 1
                while i < n:
                    if text[i] == "\\":
                        i += 2
                    elif text[i] == ch:
                        i += 1
                        break
                    elif text[i] == "\n":
                        break
                    else:
                        i += 1
                end = min(i, n)
                if end - start >= 2 and text[end - 1] == ch:
                    blank(start + 1, end - 1)
                else:
                    blank(start + 1, end)
            elif ch == "`":
                i += 1
                while i < n:
                    if text[i] == "\\":
                        blank(i, min(i + 2, n))
                        i += 2
                    elif text[i] == "`":
                        i += 1
                        break
                    elif text.startswith("${", i):
                        blank(i, i + 2)
                        i = scan(i + 2, stop_on_rbrace=True)
                        if i < n and text[i] == "}":
                            out[i] = " "
                            i += 1
                    else:
                        if text[i] != "\n":
                            out[i] = " "
                        i += 1
            elif ch == "/" and _precedes_regex(out, i):
                start = i
                i += 1
                in_class = False
                while i < n:
                    if text[i] == "\\":
                        i += 2
                    elif text[i] == "\n":
                        break
                    elif text[i] == "[":
                        in_class = True
                        i += 1
                    elif text[i] == "]":
                        in_class = False
                        i += 1
                    elif text[i] == "/" and not in_class:
                        i += 1
                        while i < n and text[i].isalpha():
                            i += 1
                        break
                    else:
                        i += 1
                end = min(i, n)
                if end - start >= 2:
                    blank(start + 1, end - 1)
            else:
                i += 1
        return i

    scan(0)
    return "".join(out)


def _find_matching_delim(text: str, start: int, opener: str, closer: str) -> int:
    """Return index of ``closer`` matching ``opener`` at ``start``, or -1."""
    depth = 0
    for idx in range(start, len(text)):
        ch = text[idx]
        if ch == opener:
            depth += 1
        elif ch == closer:
            depth -= 1
            if depth == 0:
                return idx
    return -1


def _find_enclosing_call_prefix(text: str, fn_start: int) -> str | None:
    """Return text ending at the ``(`` of the call wrapping ``fn_start``, if any."""
    depth = 0
    idx = fn_start - 1
    while idx >= 0:
        ch = text[idx]
        if ch in ")]}":
            depth += 1
        elif ch in "([{":
            if depth == 0:
                if ch == "(":
                    start = max(0, idx - 80)
                    return text[start : idx + 1]
                return None
            depth -= 1
        idx -= 1
    return None


def _blank_non_test_callbacks(masked: str) -> str:
    """Blank callback bodies passed to non-test calls (e.g. ``.forEach(...)``, ``.map(...)``).

    A ``return;`` inside an array callback or helper closure does not exit the enclosing
    test case, whereas returns directly inside ``it(...)`` / ``test(...)`` bodies do.
    """
    out = list(masked)
    n = len(masked)

    def blank_range(start: int, end: int) -> None:
        for idx in range(start, end):
            if out[idx] != "\n":
                out[idx] = " "

    def scan_region(start: int, end: int, inside_test_case: bool) -> None:
        i = start
        while i < end:
            if masked.startswith("=>", i):
                j = i + 2
                while j < end and masked[j].isspace():
                    j += 1
                if j < end and masked[j] == "{":
                    close = _find_matching_delim(masked, j, "{", "}")
                    if close < 0 or close >= end:
                        i += 2
                        continue
                    call_prefix = _find_enclosing_call_prefix(masked, i)
                    is_suite_or_test = bool(
                        call_prefix and _SUITE_OR_TEST_CALL_RE.search(call_prefix)
                    )
                    is_test_case = bool(call_prefix and _TEST_CASE_CALL_RE.search(call_prefix))
                    if inside_test_case or call_prefix is not None and not is_suite_or_test:
                        blank_range(j, close + 1)
                    else:
                        scan_region(j + 1, close, inside_test_case=is_test_case)
                    i = close + 1
                    continue
                i += 2
                continue

            if masked.startswith("function", i) and (
                (i == 0 or not (masked[i - 1].isalnum() or masked[i - 1] in "_$."))
                and (i + 8 >= end or not (masked[i + 8].isalnum() or masked[i + 8] in "_$"))
            ):
                paren = masked.find("(", i + 8, end)
                if paren >= 0:
                    close_p = _find_matching_delim(masked, paren, "(", ")")
                    if close_p >= 0 and close_p < end:
                        brace = masked.find("{", close_p + 1, end)
                        if brace >= 0:
                            close = _find_matching_delim(masked, brace, "{", "}")
                            if close >= 0 and close < end:
                                call_prefix = _find_enclosing_call_prefix(masked, i)
                                is_suite_or_test = bool(
                                    call_prefix and _SUITE_OR_TEST_CALL_RE.search(call_prefix)
                                )
                                is_test_case = bool(
                                    call_prefix and _TEST_CASE_CALL_RE.search(call_prefix)
                                )
                                if (
                                    inside_test_case
                                    or call_prefix is not None
                                    and not is_suite_or_test
                                ):
                                    blank_range(brace, close + 1)
                                else:
                                    scan_region(brace + 1, close, inside_test_case=is_test_case)
                                i = close + 1
                                continue
                i += 8
                continue
            i += 1

    scan_region(0, n, inside_test_case=False)
    return "".join(out)


def _strip_nested_js_functions(block: str) -> str:
    """Blank out nested function/arrow/class bodies inside an ``if``/``else`` block."""
    out = list(block)
    i = 0
    n = len(block)

    def blank_body(brace_start: int) -> int:
        end = _find_matching_delim(block, brace_start, "{", "}")
        if end < 0:
            return n
        for idx in range(brace_start, end + 1):
            if out[idx] != "\n":
                out[idx] = " "
        return end + 1

    while i < n:
        if block.startswith("=>", i):
            j = i + 2
            while j < n and block[j].isspace():
                j += 1
            if j < n and block[j] == "{":
                i = blank_body(j)
                continue
            i += 2
            continue

        if block.startswith("function", i) and (
            (i == 0 or not (block[i - 1].isalnum() or block[i - 1] in "_$."))
            and (i + 8 >= n or not (block[i + 8].isalnum() or block[i + 8] in "_$"))
        ):
            paren = block.find("(", i + 8)
            if paren >= 0:
                close_paren = _find_matching_delim(block, paren, "(", ")")
                if close_paren >= 0:
                    brace = block.find("{", close_paren + 1)
                    if brace >= 0:
                        i = blank_body(brace)
                        continue
            i += 8
            continue

        if block.startswith("class", i) and (
            (i == 0 or not (block[i - 1].isalnum() or block[i - 1] in "_$."))
            and (i + 5 >= n or not (block[i + 5].isalnum() or block[i + 5] in "_$"))
        ):
            brace = block.find("{", i + 5)
            if brace >= 0:
                i = blank_body(brace)
                continue
            i += 5
            continue

        i += 1
    return "".join(out)


def _split_js_top_statements(block: str) -> list[str]:
    """Split a masked JS block into top-level statement texts (preserving nested blocks)."""
    stmts: list[str] = []
    n = len(block)
    i = 0
    start = 0
    paren = 0
    bracket = 0
    brace = 0

    while i < n:
        ch = block[i]
        if ch == "(":
            paren += 1
        elif ch == ")":
            paren = max(0, paren - 1)
        elif ch == "[":
            bracket += 1
        elif ch == "]":
            bracket = max(0, bracket - 1)
        elif ch == "{":
            brace += 1
        elif ch == "}":
            brace = max(0, brace - 1)
            if paren == 0 and bracket == 0 and brace == 0:
                # Keep `else ...` or `catch`/`finally` attached to the same statement?
                # Splitting right after `}` is fine because `else`/`catch` still starts
                # as a conditional statement, not an unconditional throw/assert.
                stmts.append(block[start : i + 1].strip())
                start = i + 1
        elif ch == ";" and paren == 0 and bracket == 0 and brace == 0:
            stmts.append(block[start : i + 1].strip())
            start = i + 1
        i += 1

    tail = block[start:].strip()
    if tail:
        stmts.append(tail)
    return [s for s in stmts if s]


def _js_block_has_silent_return(block: str) -> bool:
    """Return True if ``block`` can hit a bare ``return`` without an unconditional fail/assert.

    An assertion or ``throw`` nested inside a conditional (e.g. ``if (debug) throw ...;``)
    does not protect a subsequent ``return;`` along the non-throwing path.
    """
    stripped = _strip_nested_js_functions(block)
    if not _BARE_RETURN_RE.search(stripped):
        return False

    for stmt in _split_js_top_statements(stripped):
        if _UNCONDITIONAL_FAIL_RE.match(stmt):
            return False
        if _BARE_RETURN_RE.match(stmt):
            return True
        if _BARE_RETURN_RE.search(stmt):
            # Nested control flow (if/try/catch/for/while/switch) with a return inside.
            brace_idx = stmt.find("{")
            if brace_idx >= 0:
                close_idx = _find_matching_delim(stmt, brace_idx, "{", "}")
                if close_idx > brace_idx and _js_block_has_silent_return(
                    stmt[brace_idx + 1 : close_idx]
                ):
                    return True
            else:
                # Single-statement conditional like `if (cond) return;`
                return True
    return False


def _prev_js_statement(masked: str, pos: int) -> str:
    """Return the immediately preceding statement in the same block before ``pos``."""
    # Walk backwards to the preceding `;`, `{`, or start of file.
    i = pos - 1
    while i >= 0 and masked[i].isspace():
        i -= 1
    if i < 0:
        return ""
    end = i + 1
    if masked[i] == ";":
        end = i
        i -= 1
    depth = 0
    while i >= 0:
        ch = masked[i]
        if ch in ")]}":
            depth += 1
        elif ch in "([{":
            if depth == 0:
                return masked[i + 1 : end].strip()
            depth -= 1
        elif ch == ";" and depth == 0:
            return masked[i + 1 : end].strip()
        i -= 1
    return masked[0:end].strip()


def _parse_js_condition_subject(condition: str) -> tuple[str, bool] | None:
    """Parse a simple condition into ``(subject_expr, checks_falsy)`` if recognized.

    Returns ``(expr, True)`` for ``!expr`` / ``expr === false`` / ``expr == null`` /
    ``expr === undefined``, and ``(expr, False)`` for ``expr`` / ``expr === true``.
    """
    cond = condition.strip()
    while cond.startswith("(") and cond.endswith(")"):
        if _find_matching_delim(cond, 0, "(", ")") == len(cond) - 1:
            cond = cond[1:-1].strip()
        else:
            break

    m = re.fullmatch(r"!\s*([A-Za-z_$][\w$.?]*)", cond)
    if m:
        return m.group(1), True
    m = re.fullmatch(r"([A-Za-z_$][\w$.?]*)\s*===?\s*(?:false|null|undefined)", cond)
    if m:
        return m.group(1), True
    m = re.fullmatch(r"([A-Za-z_$][\w$.?]*)\s*!==?\s*true", cond)
    if m:
        return m.group(1), True
    m = re.fullmatch(r"([A-Za-z_$][\w$.?]*)\s*===?\s*true", cond)
    if m:
        return m.group(1), False
    m = re.fullmatch(r"([A-Za-z_$][\w$.?]*)", cond)
    if m:
        return m.group(1), False
    return None


def _extract_first_call_arg(args_text: str) -> str:
    """Return the first top-level comma-separated argument from a call's inner text."""
    depth = 0
    for idx, ch in enumerate(args_text):
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth = max(0, depth - 1)
        elif ch == "," and depth == 0:
            return args_text[:idx].strip()
    return args_text.strip()


def _js_prev_stmt_rules_out(prev_stmt: str, subject: str, branch_expects_falsy: bool) -> bool:
    """Return True if ``prev_stmt`` is an unconditional assertion that rules out the branch."""
    if not prev_stmt:
        return False
    compact = re.sub(r"\s+", "", prev_stmt)
    compact_subj = re.sub(r"\s+", "", subject)

    # Match `expect(<subject>[, <message>]).<matcher>` (Vitest/Jest custom failure message form).
    expect_match = re.match(r"^(?:await)?expect\(", compact)
    if expect_match:
        open_idx = expect_match.end() - 1
        close_idx = _find_matching_delim(compact, open_idx, "(", ")")
        if close_idx > open_idx:
            first_arg = _extract_first_call_arg(compact[open_idx + 1 : close_idx])
            suffix = compact[close_idx + 1 :]
            if first_arg == compact_subj:
                if branch_expects_falsy:
                    return bool(
                        re.match(
                            r"^\.(?:toBe\(true\)|toEqual\(true\)|toStrictEqual\(true\)"
                            r"|toBeTruthy\(\)|toBeDefined\(\))$",
                            suffix,
                        )
                        or re.match(
                            r"^\.not\.(?:toBe\(false\)|toBeFalsy\(\)|toBeUndefined\(\)"
                            r"|toBeNull\(\)|toBeNil\(\))$",
                            suffix,
                        )
                    )
                return bool(
                    re.match(
                        r"^\.(?:toBe\(false\)|toEqual\(false\)|toStrictEqual\(false\)"
                        r"|toBeFalsy\(\)|toBeNull\(\)|toBeUndefined\(\))$",
                        suffix,
                    )
                    or re.match(r"^\.not\.(?:toBe\(true\)|toBeTruthy\(\))$", suffix)
                )

    # Match `assert(<subject>[, <message>])` / `assert.ok(<subject>[, <message>])`.
    assert_match = re.match(r"^assert(?:\.ok)?\(", compact)
    if assert_match:
        open_idx = assert_match.end() - 1
        close_idx = _find_matching_delim(compact, open_idx, "(", ")")
        if close_idx == len(compact) - 1:
            first_arg = _extract_first_call_arg(compact[open_idx + 1 : close_idx])
            expected_arg = compact_subj if branch_expects_falsy else f"!{compact_subj}"
            return first_arg == expected_arg

    return False


def _advance_js_single_stmt(masked: str, start: int) -> int:
    """Return index just after a single JS statement starting at ``start``."""
    n = len(masked)
    i = start
    depth = 0
    while i < n:
        ch = masked[i]
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            if depth == 0:
                return i
            depth -= 1
        elif ch == ";" and depth == 0 or ch == "\n" and depth == 0:
            return i + 1
        i += 1
    return n


def _line_snippet(lines: list[str], line_no: int) -> str:
    if 1 <= line_no <= len(lines):
        return lines[line_no - 1].strip()
    return ""


def scan_js_result_guards(content: str, file: str = "") -> list[ResultGuardViolation]:
    """Scan JavaScript/TypeScript test source for silent early-return result guards."""
    masked = _blank_non_test_callbacks(_mask_js_non_code(content))
    lines = content.splitlines()
    violations: list[ResultGuardViolation] = []
    n = len(masked)

    for match in _IF_KEYWORD_RE.finditer(masked):
        i = match.end()
        while i < n and masked[i].isspace():
            i += 1
        if i >= n or masked[i] != "(":
            continue
        close_paren = _find_matching_delim(masked, i, "(", ")")
        if close_paren < 0:
            continue
        condition = masked[i + 1 : close_paren]
        if not _RESULT_GUARD_COND_RE.search(condition):
            continue

        body_start = close_paren + 1
        while body_start < n and masked[body_start].isspace():
            body_start += 1
        if body_start >= n:
            continue

        prev_stmt = _prev_js_statement(masked, match.start())
        parsed_cond = _parse_js_condition_subject(condition)

        line_no = masked[: match.start()].count("\n") + 1
        then_silent = False
        if masked[body_start] == "{":
            close_brace = _find_matching_delim(masked, body_start, "{", "}")
            if close_brace < 0:
                continue
            then_block = masked[body_start + 1 : close_brace]
            then_silent = _js_block_has_silent_return(then_block)
            after_then = close_brace + 1
        else:
            then_silent = bool(_BARE_RETURN_RE.match(masked, body_start))
            after_then = _advance_js_single_stmt(masked, body_start)

        if then_silent:
            ruled_out = bool(
                parsed_cond and _js_prev_stmt_rules_out(prev_stmt, parsed_cond[0], parsed_cond[1])
            )
            if not ruled_out:
                violations.append(
                    ResultGuardViolation(
                        file=file,
                        line=line_no,
                        snippet=_line_snippet(lines, line_no),
                    )
                )

        # Also inspect a trailing bare `else` branch (not `else if`, which is scanned as its own `if`).
        k = after_then
        while k < n and masked[k].isspace():
            k += 1
        else_match = _ELSE_KEYWORD_RE.match(masked, k)
        if not else_match:
            continue
        else_body_start = else_match.end()
        while else_body_start < n and masked[else_body_start].isspace():
            else_body_start += 1
        if else_body_start >= n or _IF_KEYWORD_RE.match(masked, else_body_start):
            continue

        else_silent = False
        if masked[else_body_start] == "{":
            else_close = _find_matching_delim(masked, else_body_start, "{", "}")
            if else_close >= 0:
                else_silent = _js_block_has_silent_return(masked[else_body_start + 1 : else_close])
        else:
            else_silent = bool(_BARE_RETURN_RE.match(masked, else_body_start))

        if else_silent:
            # The else branch runs when the condition is negated.
            else_ruled_out = bool(
                parsed_cond
                and _js_prev_stmt_rules_out(prev_stmt, parsed_cond[0], not parsed_cond[1])
            )
            if not else_ruled_out:
                else_line = masked[: else_match.start()].count("\n") + 1
                violations.append(
                    ResultGuardViolation(
                        file=file,
                        line=else_line,
                        snippet=_line_snippet(lines, else_line),
                    )
                )

    return violations


# ─── Python AST scanning ─────────────────────────────────────────────────────


def _py_expr_checks_result(expr: ast.expr) -> bool:
    """Return True if ``expr`` inspects ``.success``, ``.data``, ``.error`` or ``error``."""
    for node in ast.walk(expr):
        if isinstance(node, ast.Attribute) and node.attr in {"success", "data", "error"}:
            return True
        if isinstance(node, ast.Name) and node.id == "error":
            return True
        if isinstance(node, ast.Subscript):
            slc = node.slice
            if isinstance(slc, ast.Constant) and slc.value in {"success", "data", "error"}:
                return True
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "get"
            and node.args
            and isinstance(node.args[0], ast.Constant)
            and node.args[0].value in {"success", "data", "error"}
        ):
            return True
    return False


def _py_is_bare_return(stmt: ast.stmt) -> bool:
    """Return True for ``return`` or ``return None``."""
    if not isinstance(stmt, ast.Return):
        return False
    if stmt.value is None:
        return True
    return isinstance(stmt.value, ast.Constant) and stmt.value.value is None


def _py_stmt_asserts_or_fails(stmt: ast.stmt) -> bool:
    """Return True if ``stmt`` asserts, raises, or calls ``fail`` / ``assert_*``."""
    if isinstance(stmt, (ast.Assert, ast.Raise)):
        return True
    if isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Call):
        func = stmt.value.func
        name = (
            func.id
            if isinstance(func, ast.Name)
            else (func.attr if isinstance(func, ast.Attribute) else "")
        )
        if name == "fail" or name.startswith("assert"):
            return True
    return False


def _py_parse_cond_subject(expr: ast.expr) -> tuple[str, bool] | None:
    """Extract ``(subject_unparsed, expects_falsy)`` from a simple Python test expression."""
    if isinstance(expr, ast.UnaryOp) and isinstance(expr.op, ast.Not):
        return ast.unparse(expr.operand), True
    if isinstance(expr, ast.Compare) and len(expr.ops) == 1 and len(expr.comparators) == 1:
        op = expr.ops[0]
        comp = expr.comparators[0]
        if isinstance(comp, ast.Constant):
            if isinstance(op, (ast.Is, ast.Eq)) and comp.value in (False, None):
                return ast.unparse(expr.left), True
            if isinstance(op, (ast.IsNot, ast.NotEq)) and comp.value is True:
                return ast.unparse(expr.left), True
            if isinstance(op, (ast.Is, ast.Eq)) and comp.value is True:
                return ast.unparse(expr.left), False
            if isinstance(op, (ast.IsNot, ast.NotEq)) and comp.value is None:
                return ast.unparse(expr.left), False
    if isinstance(expr, (ast.Name, ast.Attribute, ast.Subscript)):
        return ast.unparse(expr), False
    return None


def _py_prev_stmt_rules_out(
    prev: ast.stmt | None, subject: str, branch_expects_falsy: bool
) -> bool:
    """Return True if ``prev`` is an ``assert`` statement ruling out the guarded branch."""
    if not isinstance(prev, ast.Assert):
        return False
    parsed = _py_parse_cond_subject(prev.test)
    if parsed is None:
        return False
    prev_subject, prev_expects_falsy = parsed
    # `assert x` (`prev_expects_falsy=False`) rules out `if not x` (`branch_expects_falsy=True`).
    return prev_subject == subject and prev_expects_falsy != branch_expects_falsy


def _py_body_has_silent_return(stmts: list[ast.stmt]) -> bool:
    """Check whether a guarded ``if``/``else`` body can execute a bare return without asserting."""
    for stmt in stmts:
        if _py_stmt_asserts_or_fails(stmt):
            return False
        if _py_is_bare_return(stmt):
            return True
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            continue
        if isinstance(stmt, (ast.If, ast.For, ast.AsyncFor, ast.While)) and (
            _py_body_has_silent_return(stmt.body) or _py_body_has_silent_return(stmt.orelse)
        ):
            return True
        if isinstance(stmt, (ast.With, ast.AsyncWith)) and _py_body_has_silent_return(stmt.body):
            return True
        if isinstance(stmt, ast.Try) and (
            _py_body_has_silent_return(stmt.body)
            or any(_py_body_has_silent_return(h.body) for h in stmt.handlers)
            or _py_body_has_silent_return(stmt.orelse)
            or _py_body_has_silent_return(stmt.finalbody)
        ):
            return True
        if isinstance(stmt, ast.Match) and any(
            _py_body_has_silent_return(case.body) for case in stmt.cases
        ):
            return True
    return False


def _walk_py_test_statements(
    stmts: list[ast.stmt],
    lines: list[str],
    file: str,
    violations: list[ResultGuardViolation],
) -> None:
    """Walk statements belonging directly to a Python test function."""
    for idx, stmt in enumerate(stmts):
        prev = stmts[idx - 1] if idx > 0 else None
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            continue
        if isinstance(stmt, ast.If):
            checks_result = _py_expr_checks_result(stmt.test)
            parsed_cond = _py_parse_cond_subject(stmt.test) if checks_result else None

            if checks_result and _py_body_has_silent_return(stmt.body):
                ruled_out = bool(
                    parsed_cond and _py_prev_stmt_rules_out(prev, parsed_cond[0], parsed_cond[1])
                )
                if not ruled_out:
                    violations.append(
                        ResultGuardViolation(
                            file=file,
                            line=stmt.lineno,
                            snippet=_line_snippet(lines, stmt.lineno),
                        )
                    )
            else:
                _walk_py_test_statements(stmt.body, lines, file, violations)

            # Check bare `else:` branch (an `elif` is represented as `orelse == [ast.If(...)]`).
            is_elif = len(stmt.orelse) == 1 and isinstance(stmt.orelse[0], ast.If)
            if (
                checks_result
                and stmt.orelse
                and not is_elif
                and _py_body_has_silent_return(stmt.orelse)
            ):
                else_ruled_out = bool(
                    parsed_cond
                    and _py_prev_stmt_rules_out(prev, parsed_cond[0], not parsed_cond[1])
                )
                if not else_ruled_out:
                    else_line = stmt.orelse[0].lineno
                    violations.append(
                        ResultGuardViolation(
                            file=file,
                            line=else_line,
                            snippet=_line_snippet(lines, else_line),
                        )
                    )
            else:
                _walk_py_test_statements(stmt.orelse, lines, file, violations)
        elif isinstance(stmt, (ast.For, ast.AsyncFor, ast.While)):
            _walk_py_test_statements(stmt.body, lines, file, violations)
            _walk_py_test_statements(stmt.orelse, lines, file, violations)
        elif isinstance(stmt, (ast.With, ast.AsyncWith)):
            _walk_py_test_statements(stmt.body, lines, file, violations)
        elif isinstance(stmt, ast.Try):
            _walk_py_test_statements(stmt.body, lines, file, violations)
            for handler in stmt.handlers:
                _walk_py_test_statements(handler.body, lines, file, violations)
            _walk_py_test_statements(stmt.orelse, lines, file, violations)
            _walk_py_test_statements(stmt.finalbody, lines, file, violations)
        elif isinstance(stmt, ast.Match):
            for case in stmt.cases:
                _walk_py_test_statements(case.body, lines, file, violations)


def scan_py_result_guards(
    content: str,
    file: str = "",
    *,
    parse_errors: list[dict[str, object]] | None = None,
) -> list[ResultGuardViolation]:
    """Scan Python test source with ``ast`` for silent early-return result guards."""
    try:
        tree = ast.parse(content)
    except (SyntaxError, ValueError) as exc:
        if parse_errors is not None:
            parse_errors.append({"file": file, "kind": "parse_error", "error": str(exc)})
        return []

    lines = content.splitlines()
    violations: list[ResultGuardViolation] = []

    def visit_container(stmts: list[ast.stmt]) -> None:
        for node in stmts:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                if node.name.startswith("test_"):
                    _walk_py_test_statements(node.body, lines, file, violations)
            elif isinstance(node, ast.ClassDef):
                visit_container(node.body)

    visit_container(tree.body)
    violations.sort(key=lambda v: v.line)
    return violations


# ─── Verdict & Command ───────────────────────────────────────────────────────


def compute_result_guards_verdict(
    *, files_checked: int, violation_count: int, scan_error_count: int
) -> str:
    """Compute a Botcore quality verdict for result-guard scan counts."""
    if violation_count > 0:
        return "failed"
    if scan_error_count > 0 or files_checked == 0:
        return "unavailable"
    return "passed"


def result_guards_suggestion(verdict: str, scan_error_count: int) -> str | None:
    """Return the actionable suggestion matching an aggregated result-guards verdict."""
    if verdict == "failed":
        return _ACTIONABLE_SUGGESTION
    if verdict == "unavailable":
        if scan_error_count > 0:
            return (
                "Fix unreadable or unparseable test files before treating result-guards as passed."
            )
        return "Select a target containing JS/TS or Python test files; an empty scan cannot pass."
    return None


async def alfred_result_guards(
    path: str | None = None, *, boundary: Path | None = None
) -> CommandResult[dict]:
    """Check test files for silent early returns guarded on CommandResult properties.

    Scans JavaScript/TypeScript (``*.test.*``, ``*.spec.*``) and Python
    (``test_*.py``, ``*_test.py``) test files for bare early returns guarded by
    checks on ``.success``, ``.data``, ``.error``, or ``error`` (in either ``if``
    or ``else`` branches).

    Args:
        path: Directory (or single test file) to scan. Defaults to current directory.
        boundary: Optional containment root; defaults to ``target.resolve()``.

    Returns:
        CommandResult containing ``verdict``, ``passed``, ``files_checked``,
        ``violation_count``, ``violations``, ``scan_error_count``, ``scan_errors``,
        and an actionable ``suggestion`` when failing.
    """
    target = Path(path) if path else Path(".")
    if not target.exists():
        return error(
            "NOT_FOUND",
            f"Directory '{target}' not found",
            suggestion=f"Check the path exists: {target.resolve()}",
        )

    boundary_resolved = (boundary or target).resolve()
    files_checked = 0
    violations: list[ResultGuardViolation] = []
    scan_errors: list[dict[str, object]] = []

    for test_file in _iter_test_files(target, boundary_resolved):
        content, read_err = _read(test_file)
        file_str = str(test_file)
        if content is None:
            scan_errors.append({"file": file_str, "kind": "read_error", "error": read_err or ""})
            continue
        files_checked += 1
        if is_py_test_file(test_file):
            violations.extend(scan_py_result_guards(content, file_str, parse_errors=scan_errors))
        else:
            violations.extend(scan_js_result_guards(content, file_str))

    verdict = compute_result_guards_verdict(
        files_checked=files_checked,
        violation_count=len(violations),
        scan_error_count=len(scan_errors),
    )
    passed = verdict == "passed"
    data: dict[str, object] = {
        "verdict": verdict,
        "passed": passed,
        "files_checked": files_checked,
        "violation_count": len(violations),
        "violations": [v.to_dict() for v in violations],
        "scan_error_count": len(scan_errors),
        "scan_errors": scan_errors,
    }
    if verdict == "failed":
        data["suggestion"] = _ACTIONABLE_SUGGESTION
    elif verdict == "unavailable":
        if scan_errors:
            data["suggestion"] = (
                "Fix unreadable or unparseable test files before treating result-guards as passed."
            )
        else:
            data["suggestion"] = (
                "Select a target containing JS/TS or Python test files; an empty scan cannot pass."
            )

    return success(
        data=data,
        confidence=1.0,
        reasoning=(
            f"Checked {files_checked} test files: {len(violations)} result-guard violation(s), "
            f"{len(scan_errors)} scan error(s) ({verdict})"
        ),
        suggestions=[str(data["suggestion"])] if "suggestion" in data else None,
    )
