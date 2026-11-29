"""TypeScript/JavaScript parser for ``alfred_error_contracts``.

Provenance: Re-derived under MIT from Lushly's ``scripts/check-command-error-contracts.mjs``
per owner decision (2026-11-16, see issue #2833).
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING

from alfred.commands.quality import (
    _skip_js_braces,
    _skip_js_string,
    _skip_type_arguments,
    _split_top_level,
    _string_value,
)
from alfred.commands.result_guards import _REGEX_PREV_CHARS, _REGEX_PREV_KEYWORDS

if TYPE_CHECKING:
    from alfred.commands.error_contracts import CommandContract, ReturnedError

_DEFINE_COMMAND_RE = re.compile(r"(?<![.\w$])(?:defineCommand|defineCommandWithSchema)\b")
_UPPER_CODE_RE = re.compile(r"^[A-Z][A-Z0-9_]+$")
_IDENT_RE = re.compile(r"^[A-Za-z_$][\w$]*$")
_MEMBER_RE = re.compile(r"^(?P<obj>[A-Za-z_$][\w$]*)\.(?P<prop>[A-Za-z_$][\w$]*)$")
_PROPERTY_RE = re.compile(
    r"^\s*(?:(?P<quote>['\"])(?P<qkey>[\w$]+)(?P=quote)|(?P<key>[A-Za-z_$][\w$]*))\s*:(?P<value>.*)$",
    re.DOTALL,
)
_METHOD_SHORTHAND_RE = re.compile(
    r"^\s*(?:async\s+)?(?P<key>[A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(",
    re.DOTALL,
)
_IMPORT_RE = re.compile(
    r"(?<![.\w$])import\s+(?!type\b)\{(?P<specifiers>[^}]+)\}\s*from\s*(?P<quote>['\"])(?P<source>[^'\"]+)(?P=quote)",
    re.DOTALL,
)
_TS_BUILTIN_FACTORIES: dict[str, str] = {
    "notFoundError": "NOT_FOUND",
    "validationError": "VALIDATION_ERROR",
    "rateLimitError": "RATE_LIMITED",
    "timeoutError": "TIMEOUT",
    "internalError": "INTERNAL_ERROR",
}
_RELATIVE_TS_EXTENSIONS = (".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs")


def _precedes_regex(out: list[str], index: int) -> bool:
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
        return "".join(out[start : j + 1]) in _REGEX_PREV_KEYWORDS
    return False


def _mask_ts_comments_preserving_strings(text: str) -> str:
    """Blank TS/JS comments and regex literals (keeping offsets and strings intact)."""
    out = list(text)
    i, n = 0, len(text)
    while i < n:
        ch = text[i]
        if ch in "'\"`":
            i = _skip_js_string(text, i)
        elif text.startswith("//", i):
            end = text.find("\n", i)
            end = n if end == -1 else end
            out[i:end] = [" "] * (end - i)
            i = end
        elif text.startswith("/*", i):
            end = text.find("*/", i + 2)
            end = n if end == -1 else end + 2
            out[i:end] = [c if c == "\n" else " " for c in text[i:end]]
            i = end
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
            for idx in range(start, min(i, n)):
                if out[idx] != "\n":
                    out[idx] = " "
        else:
            i += 1
    return "".join(out)


def _mask_ts_strings(code: str) -> str:
    """Replace string and template literal interiors with spaces, preserving 1:1 offsets."""
    out = list(code)
    n = len(code)

    def blank(start: int, end: int) -> None:
        for idx in range(start, end):
            if out[idx] != "\n":
                out[idx] = " "

    def scan(i: int, stop_on_rbrace: bool = False) -> int:
        brace_depth = 0
        while i < n:
            ch = code[i]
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
            if ch in "'\"":
                end = _skip_js_string(code, i)
                blank(i + 1, max(i + 1, end - 1))
                i = end
            elif ch == "`":
                i += 1
                while i < n:
                    if code[i] == "\\":
                        blank(i, min(i + 2, n))
                        i += 2
                    elif code[i] == "`":
                        i += 1
                        break
                    elif code.startswith("${", i):
                        blank(i, i + 2)
                        i = scan(i + 2, stop_on_rbrace=True)
                        if i < n and code[i] == "}":
                            out[i] = " "
                            i += 1
                    else:
                        if code[i] != "\n":
                            out[i] = " "
                        i += 1
            else:
                i += 1
        return i

    scan(0)
    return "".join(out)


def _skip_delimited(text: str, start: int, opener: str, closer: str) -> int:
    """Index just past the ``closer`` matching ``opener`` at ``start`` (string-aware)."""
    depth = 0
    i, n = start, len(text)
    while i < n:
        ch = text[i]
        if ch in "'\"`":
            i = _skip_js_string(text, i)
            continue
        if ch == opener:
            depth += 1
        elif ch == closer:
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1
    return n


def _mask_ts_success_calls(code: str) -> str:
    """Blank arguments inside ``success(...)`` calls so success payloads are ignored."""
    out = list(code)
    no_strings = _mask_ts_strings(code)
    n = len(code)
    for match in re.finditer(r"(?<![.\w$])success\b", no_strings):
        i = match.end()
        while i < n and code[i].isspace():
            i += 1
        if i < n and code[i] == "<":
            after_generics = _skip_type_arguments(code, i)
            if after_generics < 0:
                continue
            i = after_generics
            while i < n and code[i].isspace():
                i += 1
        if i >= n or code[i] != "(":
            continue
        end = _skip_delimited(code, i, "(", ")")
        for idx in range(i + 1, max(i + 1, end - 1)):
            if out[idx] != "\n":
                out[idx] = " "
    return "".join(out)


def _strip_ts_as_const(expr: str) -> str:
    return re.sub(r"\s+as\s+const\s*$", "", expr.strip())


def _parse_ts_param_names(param_text: str) -> list[str]:
    """Extract parameter identifier names from a TS parameter list."""
    names: list[str] = []
    for part in _split_top_level(param_text):
        cleaned = part.strip()
        if not cleaned:
            continue
        if cleaned.startswith("..."):
            cleaned = cleaned[3:].strip()
        m = re.match(r"^([A-Za-z_$][\w$]*)", cleaned)
        names.append(m.group(1) if m else "")
    return names


@dataclass
class _TsHelper:
    name: str
    params: list[str]
    body: str
    body_offset: int
    owner_code: str | None = None
    owner_symbols: _TsSymbols | None = None


@dataclass
class _TsSymbols:
    string_consts: dict[str, str] = field(default_factory=dict)
    array_consts: dict[str, list[str]] = field(default_factory=dict)
    object_consts: dict[tuple[str, str], str] = field(default_factory=dict)
    helpers: dict[str, _TsHelper] = field(default_factory=dict)

    def copy(self) -> _TsSymbols:
        return _TsSymbols(
            string_consts=dict(self.string_consts),
            array_consts=dict(self.array_consts),
            object_consts=dict(self.object_consts),
            helpers=dict(self.helpers),
        )


def _resolve_ts_code_expr(
    expr: str,
    symbols: _TsSymbols,
    param_bindings: dict[str, str] | None = None,
) -> str | None:
    """Resolve a TS expression to an error code string if statically determinable."""
    cleaned = _strip_ts_as_const(expr)
    if not cleaned:
        return None
    literal = _string_value(cleaned)
    if literal is not None:
        return literal
    if param_bindings and cleaned in param_bindings:
        return param_bindings[cleaned]
    if _IDENT_RE.match(cleaned):
        if cleaned in symbols.string_consts:
            return symbols.string_consts[cleaned]
        if _UPPER_CODE_RE.match(cleaned):
            return cleaned
        return None
    member = _MEMBER_RE.match(cleaned)
    if member:
        obj, prop = member.group("obj"), member.group("prop")
        if (obj, prop) in symbols.object_consts:
            return symbols.object_consts[(obj, prop)]
        if _UPPER_CODE_RE.match(prop):
            return prop
    return None


def _parse_ts_error_array(expr: str, symbols: _TsSymbols) -> list[str] | None:
    """Parse an ``errors: [...]`` array literal or named array constant into error codes."""
    cleaned = _strip_ts_as_const(expr)
    if _IDENT_RE.match(cleaned) and cleaned in symbols.array_consts:
        return list(symbols.array_consts[cleaned])
    if not cleaned.startswith("["):
        return None
    end = _skip_delimited(cleaned, 0, "[", "]")
    if end <= 1 or cleaned[end - 1] != "]":
        return None
    inner = cleaned[1 : end - 1]
    codes: list[str] = []
    for item in _split_top_level(inner):
        part = item.strip()
        if not part:
            continue
        if part.startswith("..."):
            spread_name = part[3:].strip()
            if spread_name in symbols.array_consts:
                codes.extend(symbols.array_consts[spread_name])
            continue
        resolved = _resolve_ts_code_expr(part, symbols)
        if resolved is not None:
            codes.append(resolved)
    return codes


def _find_ts_body_brace(code: str, start: int) -> int:
    """Find the ``{`` opening a function body after its ``)`` (skipping return type)."""
    i, n = start, len(code)
    depth = 0
    while i < n:
        ch = code[i]
        if ch in "'\"`":
            i = _skip_js_string(code, i)
            continue
        if ch in "(<[":
            depth += 1
        elif ch in ")>]":
            depth = max(0, depth - 1)
        elif ch == "{" and depth == 0:
            prefix = code[start:i].strip()
            if prefix.startswith(":"):
                after = _skip_js_braces(code, i)
                k = after
                while k < n and code[k].isspace():
                    k += 1
                if k < n and code[k] == "{":
                    return k
            return i
        elif ch == ";" and depth == 0:
            return -1
        i += 1
    return -1


def _find_ts_arrow(code: str, start: int) -> int:
    """Find ``=>`` after an arrow function's ``)`` (skipping optional return type)."""
    i, n = start, len(code)
    depth = 0
    while i < n:
        ch = code[i]
        if ch in "'\"`":
            i = _skip_js_string(code, i)
            continue
        if ch in "({[":
            depth += 1
        elif ch in ")}]":
            if depth == 0:
                return -1
            depth -= 1
        elif code.startswith("=>", i) and depth == 0:
            return i
        elif ch == ";" and depth == 0:
            return -1
        i += 1
    return -1


def _find_ts_expr_end(code: str, start: int) -> int:
    """Find the end of a TS expression (top-level ``;``, ``,``, ``}``, or ``)``)."""
    i, n = start, len(code)
    depth = 0
    while i < n:
        ch = code[i]
        if ch in "'\"`":
            i = _skip_js_string(code, i)
            continue
        if ch in "({[":
            depth += 1
        elif ch in ")}]":
            if depth == 0:
                return i
            depth -= 1
        elif ch in ";," and depth == 0:
            return i
        i += 1
    return n


def _find_const_equals(code: str, after_name: int) -> int:
    """Find the assignment ``=`` after ``const <name>``, skipping type annotations with ``=>``."""
    i, n = after_name, len(code)
    while i < n and code[i].isspace():
        i += 1
    if i >= n:
        return -1
    if code[i] == "=" and not code.startswith("==", i) and not code.startswith("=>", i):
        return i
    if code[i] != ":":
        return -1
    i += 1
    paren = bracket = brace = angle = 0
    while i < n:
        ch = code[i]
        if ch in "'\"`":
            i = _skip_js_string(code, i)
            continue
        if code.startswith("=>", i):
            i += 2
            continue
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
        elif ch == "<":
            angle += 1
        elif ch == ">":
            angle = max(0, angle - 1)
        elif (
            ch == "="
            and paren == 0
            and bracket == 0
            and brace == 0
            and angle == 0
            and not code.startswith("==", i)
        ):
            return i
        elif ch == ";" and paren == 0 and bracket == 0 and brace == 0:
            return -1
        i += 1
    return -1


def _extract_ts_arrow_or_fn(code: str, start: int) -> tuple[list[str], str, int] | None:
    """Given ``start`` at the RHS of ``=`` or ``:``, parse a TS function/arrow body."""
    n = len(code)
    i = start
    while i < n and code[i].isspace():
        i += 1
    if code.startswith("async", i) and (
        i + 5 >= n or not (code[i + 5].isalnum() or code[i + 5] in "_$")
    ):
        i += 5
        while i < n and code[i].isspace():
            i += 1

    if code.startswith("function", i) and (
        i + 8 >= n or not (code[i + 8].isalnum() or code[i + 8] in "_$")
    ):
        i += 8
        while i < n and code[i].isspace():
            i += 1
        while i < n and (code[i].isalnum() or code[i] in "_$"):
            i += 1
        while i < n and code[i].isspace():
            i += 1
        if i < n and code[i] == "<":
            i = _skip_type_arguments(code, i)
            if i < 0:
                return None
            while i < n and code[i].isspace():
                i += 1
        if i >= n or code[i] != "(":
            return None
        close_p = _skip_delimited(code, i, "(", ")")
        params = _parse_ts_param_names(code[i + 1 : close_p - 1])
        brace = _find_ts_body_brace(code, close_p)
        if brace < 0:
            return None
        end = _skip_js_braces(code, brace)
        return params, code[brace + 1 : end - 1], brace + 1

    if i < n and code[i] == "<":
        after_gen = _skip_type_arguments(code, i)
        if after_gen > 0:
            i = after_gen
            while i < n and code[i].isspace():
                i += 1

    if i < n and code[i] == "(":
        close_p = _skip_delimited(code, i, "(", ")")
        params = _parse_ts_param_names(code[i + 1 : close_p - 1])
        arrow = _find_ts_arrow(code, close_p)
    else:
        m = re.match(r"([A-Za-z_$][\w$]*)\s*=>", code[i:])
        if not m:
            return None
        params = [m.group(1)]
        arrow = i + m.end() - 2

    if arrow < 0:
        return None
    j = arrow + 2
    while j < n and code[j].isspace():
        j += 1
    if j >= n:
        return None
    if code[j] == "{":
        end = _skip_js_braces(code, j)
        return params, code[j + 1 : end - 1], j + 1
    expr_end = _find_ts_expr_end(code, j)
    return params, code[j:expr_end], j


def _record_ts_const(code: str, name: str, rhs_start: int, symbols: _TsSymbols) -> None:
    """Populate ``symbols`` from the RHS of a ``const <name> = ...`` declaration."""
    n = len(code)
    while rhs_start < n and code[rhs_start].isspace():
        rhs_start += 1
    if rhs_start >= n or _DEFINE_COMMAND_RE.match(code, rhs_start):
        return

    fn_info = _extract_ts_arrow_or_fn(code, rhs_start)
    if fn_info is not None:
        params, body, offset = fn_info
        if name not in symbols.helpers:
            symbols.helpers[name] = _TsHelper(
                name=name,
                params=params,
                body=body,
                body_offset=offset,
                owner_code=code,
                owner_symbols=symbols,
            )
        return

    if code[rhs_start] == "{":
        end = _skip_js_braces(code, rhs_start)
        for part in _split_top_level(code[rhs_start + 1 : end - 1]):
            pm = _PROPERTY_RE.match(part)
            if not pm:
                continue
            key = pm.group("qkey") or pm.group("key")
            val = _string_value(pm.group("value"))
            if val is not None:
                symbols.object_consts[(name, key)] = val
        return

    if code[rhs_start] == "[":
        end = _skip_delimited(code, rhs_start, "[", "]")
        arr = _parse_ts_error_array(code[rhs_start:end], symbols)
        if arr is not None:
            symbols.array_consts[name] = arr
        return

    expr_end = _find_ts_expr_end(code, rhs_start)
    str_val = _string_value(code[rhs_start:expr_end])
    if str_val is not None:
        symbols.string_consts[name] = str_val


def _collect_ts_symbols_in_scope(code: str, *, include_functions: bool = True) -> _TsSymbols:
    """Collect top-level (brace-depth 0) constants and helpers from comment-masked TS source."""
    symbols = _TsSymbols()
    no_strings = _mask_ts_strings(code)
    n = len(code)
    i = 0
    brace_depth = 0
    paren_depth = 0
    bracket_depth = 0

    while i < n:
        ch = no_strings[i]
        if ch == "{":
            brace_depth += 1
            i += 1
            continue
        if ch == "}":
            brace_depth = max(0, brace_depth - 1)
            i += 1
            continue
        if ch == "(":
            paren_depth += 1
            i += 1
            continue
        if ch == ")":
            paren_depth = max(0, paren_depth - 1)
            i += 1
            continue
        if ch == "[":
            bracket_depth += 1
            i += 1
            continue
        if ch == "]":
            bracket_depth = max(0, bracket_depth - 1)
            i += 1
            continue

        if brace_depth == 0 and paren_depth == 0 and bracket_depth == 0:
            if include_functions and (
                i == 0 or not (no_strings[i - 1].isalnum() or no_strings[i - 1] in "_$.")
            ):
                fm = re.match(
                    r"(?:async\s+)?function\s+(?P<name>[A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(",
                    no_strings[i:],
                )
                if fm:
                    name = fm.group("name")
                    paren = i + fm.end() - 1
                    close_p = _skip_delimited(code, paren, "(", ")")
                    params = _parse_ts_param_names(code[paren + 1 : close_p - 1])
                    brace = _find_ts_body_brace(code, close_p)
                    if brace >= 0:
                        end = _skip_js_braces(code, brace)
                        if name not in symbols.helpers:
                            symbols.helpers[name] = _TsHelper(
                                name=name,
                                params=params,
                                body=code[brace + 1 : end - 1],
                                body_offset=brace + 1,
                                owner_code=code,
                                owner_symbols=symbols,
                            )
                        i = end
                        continue

            if i == 0 or not (no_strings[i - 1].isalnum() or no_strings[i - 1] in "_$."):
                cm = re.match(r"const\s+(?P<name>[A-Za-z_$][\w$]*)\b", no_strings[i:])
                if cm:
                    eq = _find_const_equals(code, i + cm.end())
                    if eq >= 0:
                        _record_ts_const(code, cm.group("name"), eq + 1, symbols)
                        # Advance past `=` so nested declarations inside a function RHS
                        # are skipped by the brace_depth tracker.
                        i = eq + 1
                        continue
        i += 1

    return symbols


def _resolve_relative_ts_module(
    source_file: Path, specifier: str, boundary_resolved: Path
) -> Path | None:
    """Resolve a repo-local relative TS/JS import specifier within ``boundary_resolved``."""
    if not specifier.startswith("."):
        return None
    base = source_file.parent / specifier
    candidates: list[Path] = []
    if base.suffix.lower() in {".js", ".mjs", ".cjs"}:
        stem = base.with_suffix("")
        for ext in _RELATIVE_TS_EXTENSIONS:
            candidates.append(stem.with_suffix(ext))
    else:
        candidates.append(base)
        for ext in _RELATIVE_TS_EXTENSIONS:
            candidates.append(Path(f"{base}{ext}"))
        for idx_ext in (".ts", ".tsx", ".js", ".mjs"):
            candidates.append(base / f"index{idx_ext}")

    for candidate in candidates:
        try:
            resolved = candidate.resolve(strict=True)
        except OSError:
            continue
        if resolved.is_file() and resolved.is_relative_to(boundary_resolved):
            return resolved
    return None


def _load_imported_ts_symbols(
    code: str,
    file_path: Path,
    boundary_resolved: Path,
    symbols: _TsSymbols,
    module_cache: dict[Path, tuple[str, _TsSymbols]],
    loading: set[Path],
) -> None:
    """Merge named exports imported from repo-local relative TS/JS modules into ``symbols``."""
    no_strings = _mask_ts_strings(code)
    for match in _IMPORT_RE.finditer(code):
        # Skip matches that appeared inside string literals.
        if not no_strings.startswith("import", match.start()):
            continue
        specifier = match.group("source")
        target = _resolve_relative_ts_module(file_path, specifier, boundary_resolved)
        if target is None or target in loading:
            continue

        cached = module_cache.get(target)
        if cached is None:
            try:
                raw = target.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            target_code = _mask_ts_comments_preserving_strings(raw)
            target_symbols = _collect_ts_symbols_in_scope(target_code)
            loading.add(target)
            try:
                _load_imported_ts_symbols(
                    target_code, target, boundary_resolved, target_symbols, module_cache, loading
                )
            finally:
                loading.discard(target)
            module_cache[target] = (target_code, target_symbols)
        else:
            _, target_symbols = cached

        for item in match.group("specifiers").split(","):
            spec = item.strip()
            if not spec or spec.startswith("type "):
                continue
            parts = re.split(r"\s+as\s+", spec)
            orig = parts[0].strip()
            local = parts[1].strip() if len(parts) == 2 else orig
            if orig in target_symbols.helpers and local not in symbols.helpers:
                symbols.helpers[local] = target_symbols.helpers[orig]
            if orig in target_symbols.string_consts and local not in symbols.string_consts:
                symbols.string_consts[local] = target_symbols.string_consts[orig]
            if orig in target_symbols.array_consts and local not in symbols.array_consts:
                symbols.array_consts[local] = target_symbols.array_consts[orig]
            for (obj_name, prop), val in target_symbols.object_consts.items():
                if obj_name == orig and (local, prop) not in symbols.object_consts:
                    symbols.object_consts[(local, prop)] = val


def _extract_ts_error_object_returns(
    region: str,
    base_offset: int,
    full_code: str,
    symbols: _TsSymbols,
    param_bindings: dict[str, str] | None = None,
    helper_name: str | None = None,
) -> list[ReturnedError]:
    """Extract ``code`` from ``return { code: ... }`` or concise ``({ code: ... })`` helpers."""
    from alfred.commands.error_contracts import ReturnedError

    found: list[ReturnedError] = []
    no_strings = _mask_ts_strings(region)
    n = len(region)

    def collect_obj(brace: int, line_pos: int) -> None:
        if brace >= n or region[brace] != "{":
            return
        end = _skip_js_braces(region, brace)
        for prop in _split_top_level(region[brace + 1 : end - 1]):
            pm = _PROPERTY_RE.match(prop)
            if pm and (pm.group("qkey") or pm.group("key")) == "code":
                val = _resolve_ts_code_expr(pm.group("value"), symbols, param_bindings)
                if val is not None:
                    line = full_code[: base_offset + line_pos].count("\n") + 1
                    found.append(ReturnedError(val, line, helper_name))
            elif prop.strip() == "code" and param_bindings and "code" in param_bindings:
                line = full_code[: base_offset + line_pos].count("\n") + 1
                found.append(ReturnedError(param_bindings["code"], line, helper_name))

    for match in re.finditer(r"(?<![.\w$])return\s*\{", no_strings):
        collect_obj(match.end() - 1, match.start())

    # Concise arrow body returning an object literal: `(...) => ({ code: ... })`
    stripped = region.lstrip()
    leading = len(region) - len(stripped)
    if stripped.startswith("("):
        inner_i = leading + 1
        while inner_i < n and region[inner_i].isspace():
            inner_i += 1
        if inner_i < n and region[inner_i] == "{":
            collect_obj(inner_i, leading)
    elif stripped.startswith("{"):
        collect_obj(leading, leading)

    return found


def _find_enclosing_brace(text: str, pos: int) -> int:
    """Find the nearest unmatched ``{`` preceding ``pos``."""
    depth = 0
    for idx in range(pos - 1, -1, -1):
        ch = text[idx]
        if ch == "}":
            depth += 1
        elif ch == "{":
            if depth == 0:
                return idx
            depth -= 1
    return -1


def _extract_ts_direct_errors(
    region: str,
    base_offset: int,
    full_code: str,
    symbols: _TsSymbols,
    param_bindings: dict[str, str] | None = None,
    helper_name: str | None = None,
) -> list[ReturnedError]:
    """Extract error codes directly constructed in a TS region (with strings & success masked)."""
    from alfred.commands.error_contracts import ReturnedError

    cleaned = _mask_ts_success_calls(region)
    no_strings = _mask_ts_strings(cleaned)
    found: list[ReturnedError] = []
    n = len(cleaned)

    def line_of(local_pos: int) -> int:
        return full_code[: base_offset + local_pos].count("\n") + 1

    # 1. `failure(...)` calls
    for match in re.finditer(r"(?<![.\w$])failure\b", no_strings):
        i = match.end()
        while i < n and cleaned[i].isspace():
            i += 1
        if i < n and cleaned[i] == "<":
            after_gen = _skip_type_arguments(cleaned, i)
            if after_gen < 0:
                continue
            i = after_gen
            while i < n and cleaned[i].isspace():
                i += 1
        if i >= n or cleaned[i] != "(":
            continue
        end = _skip_delimited(cleaned, i, "(", ")")
        args = _split_top_level(cleaned[i + 1 : end - 1])
        if not args:
            continue
        arg0 = args[0].strip()
        if arg0.startswith("{"):
            obj_end = _skip_js_braces(arg0, 0)
            for prop in _split_top_level(arg0[1 : obj_end - 1]):
                pm = _PROPERTY_RE.match(prop)
                if pm:
                    key = pm.group("qkey") or pm.group("key")
                    if key == "code":
                        val = _resolve_ts_code_expr(pm.group("value"), symbols, param_bindings)
                        if val is not None:
                            found.append(ReturnedError(val, line_of(match.start()), helper_name))
                elif prop.strip() == "code" and param_bindings and "code" in param_bindings:
                    found.append(
                        ReturnedError(param_bindings["code"], line_of(match.start()), helper_name)
                    )
        else:
            hm = re.match(r"^(?P<fn>[A-Za-z_$][\w$]*)\s*\(", arg0)
            if hm and hm.group("fn") in symbols.helpers:
                helper = symbols.helpers[hm.group("fn")]
                hparen = hm.end() - 1
                hend = _skip_delimited(arg0, hparen, "(", ")")
                hargs = _split_top_level(arg0[hparen + 1 : hend - 1])
                hbindings: dict[str, str] = {}
                for idx, pname in enumerate(helper.params):
                    if pname and idx < len(hargs):
                        resolved = _resolve_ts_code_expr(hargs[idx], symbols, param_bindings)
                        if resolved is not None:
                            hbindings[pname] = resolved
                helper_code = helper.owner_code if helper.owner_code is not None else full_code
                helper_syms = helper.owner_symbols if helper.owner_symbols is not None else symbols
                for item in _extract_ts_error_object_returns(
                    helper.body,
                    helper.body_offset,
                    helper_code,
                    helper_syms,
                    hbindings or None,
                    helper_name or helper.name,
                ):
                    found.append(ReturnedError(item.code, line_of(match.start()), item.helper))

    # 2. `error<T>(code, ...)` and `createError<T>(code, ...)` calls
    for match in re.finditer(r"(?<![.\w$])(?:error|createError)\b", no_strings):
        i = match.end()
        while i < n and cleaned[i].isspace():
            i += 1
        if i < n and cleaned[i] == "<":
            after_gen = _skip_type_arguments(cleaned, i)
            if after_gen < 0:
                continue
            i = after_gen
            while i < n and cleaned[i].isspace():
                i += 1
        if i >= n or cleaned[i] != "(":
            continue
        end = _skip_delimited(cleaned, i, "(", ")")
        args = _split_top_level(cleaned[i + 1 : end - 1])
        if not args:
            continue
        val = _resolve_ts_code_expr(args[0], symbols, param_bindings)
        if val is not None:
            found.append(ReturnedError(val, line_of(match.start()), helper_name))

    # 3. Built-in AFD error factories
    factory_pattern = "|".join(_TS_BUILTIN_FACTORIES)
    for match in re.finditer(rf"(?<![.\w$])(?P<fn>{factory_pattern})\s*\(", no_strings):
        code_val = _TS_BUILTIN_FACTORIES[match.group("fn")]
        found.append(ReturnedError(code_val, line_of(match.start()), helper_name))

    # 4. Raw failure objects: `{ success: false, error: { code: '...' } }`
    for match in re.finditer(r"\bsuccess\s*:\s*false\b", no_strings):
        brace_pos = _find_enclosing_brace(no_strings, match.start())
        if brace_pos < 0:
            continue
        obj_end = _skip_js_braces(cleaned, brace_pos)
        for prop in _split_top_level(cleaned[brace_pos + 1 : obj_end - 1]):
            pm = _PROPERTY_RE.match(prop)
            if not pm or (pm.group("qkey") or pm.group("key")) != "error":
                continue
            err_val = pm.group("value").strip()
            if err_val.startswith("{"):
                err_end = _skip_js_braces(err_val, 0)
                for eprop in _split_top_level(err_val[1 : err_end - 1]):
                    epm = _PROPERTY_RE.match(eprop)
                    if epm and (epm.group("qkey") or epm.group("key")) == "code":
                        val = _resolve_ts_code_expr(epm.group("value"), symbols, param_bindings)
                        if val is not None:
                            found.append(ReturnedError(val, line_of(match.start()), helper_name))

    return found


def _merge_local_scope_symbols(region: str, parent: _TsSymbols) -> _TsSymbols:
    """Collect local ``const`` / helper declarations in ``region`` without mutating ``parent``."""
    local = _collect_ts_symbols_in_scope(region)
    if not (local.string_consts or local.array_consts or local.object_consts or local.helpers):
        return parent
    merged = parent.copy()
    merged.string_consts.update(local.string_consts)
    merged.array_consts.update(local.array_consts)
    merged.object_consts.update(local.object_consts)
    merged.helpers.update(local.helpers)
    return merged


def _collect_ts_errors_with_helpers(
    region: str,
    base_offset: int,
    full_code: str,
    symbols: _TsSymbols,
    param_bindings: dict[str, str] | None = None,
    visited: set[tuple[str, tuple[tuple[str, str], ...]]] | None = None,
    caller_line: int | None = None,
    helper_name: str | None = None,
) -> list[ReturnedError]:
    """Collect error codes from a TS region and transitively from local/imported helpers."""
    from alfred.commands.error_contracts import ReturnedError

    if visited is None:
        visited = set()

    scoped_symbols = _merge_local_scope_symbols(region, symbols)

    results = _extract_ts_direct_errors(
        region, base_offset, full_code, scoped_symbols, param_bindings, helper_name
    )
    if caller_line is not None:
        results = [ReturnedError(r.code, caller_line, helper_name) for r in results]

    if not scoped_symbols.helpers:
        return results

    cleaned = _mask_ts_success_calls(region)
    no_strings = _mask_ts_strings(cleaned)
    n = len(cleaned)
    for match in re.finditer(r"(?<![.\w$])(?P<fn>[A-Za-z_$][\w$]*)\s*\(", no_strings):
        fn_name = match.group("fn")
        if fn_name not in scoped_symbols.helpers:
            continue
        before = no_strings[max(0, match.start() - 12) : match.start()]
        if re.search(r"\bfunction\s+$", before):
            continue
        helper = scoped_symbols.helpers[fn_name]
        paren = match.end() - 1
        if paren >= n or cleaned[paren] != "(":
            continue
        end = _skip_delimited(cleaned, paren, "(", ")")
        call_args = _split_top_level(cleaned[paren + 1 : end - 1])
        next_bindings: dict[str, str] = {}
        for idx, param_name in enumerate(helper.params):
            if param_name and idx < len(call_args):
                resolved = _resolve_ts_code_expr(call_args[idx], scoped_symbols, param_bindings)
                if resolved is not None:
                    next_bindings[param_name] = resolved
        visit_key = (fn_name, tuple(sorted(next_bindings.items())))
        if visit_key in visited:
            continue
        visited.add(visit_key)
        site_line = (
            caller_line
            if caller_line is not None
            else full_code[: base_offset + match.start()].count("\n") + 1
        )
        target_code = helper.owner_code if helper.owner_code is not None else full_code
        target_symbols = (
            helper.owner_symbols if helper.owner_symbols is not None else scoped_symbols
        )
        results.extend(
            _collect_ts_errors_with_helpers(
                helper.body,
                helper.body_offset,
                target_code,
                target_symbols,
                next_bindings or None,
                visited,
                caller_line=site_line,
                helper_name=helper_name or fn_name,
            )
        )

    return results


def _ts_option_is_active(raw_value: str | None, inactive_literals: set[str]) -> bool:
    if raw_value is None:
        return False
    cleaned = _strip_ts_as_const(raw_value)
    if not cleaned or cleaned in {"undefined", "null", "false"}:
        return False
    literal = _string_value(cleaned)
    return literal is None or literal not in inactive_literals


def _split_top_level_with_offsets(body: str, base_offset: int) -> list[tuple[str, int]]:
    """Split an object literal body at top-level commas, keeping each part's offset."""
    parts: list[tuple[str, int]] = []
    depth = 0
    last = 0
    i, n = 0, len(body)
    while i < n:
        ch = body[i]
        if ch in "'\"`":
            i = _skip_js_string(body, i)
            continue
        if ch in "{[(":
            depth += 1
        elif ch in "}])":
            depth -= 1
        elif ch == "," and depth == 0:
            parts.append((body[last:i], base_offset + last))
            last = i + 1
        i += 1
    parts.append((body[last:], base_offset + last))
    return parts


def parse_ts_error_contracts(
    content: str,
    file: str = "",
    *,
    boundary: Path | None = None,
    module_cache: dict[Path, tuple[str, _TsSymbols]] | None = None,
) -> list[CommandContract]:
    """Parse TS/JS ``defineCommand`` / ``defineCommandWithSchema`` error contracts."""
    from alfred.commands.error_contracts import (
        UNIVERSAL_FRAMEWORK_CODES,
        CommandContract,
    )

    code = _mask_ts_comments_preserving_strings(content)
    no_strings = _mask_ts_strings(code)
    symbols = _collect_ts_symbols_in_scope(code)

    if file:
        file_path = Path(file)
        if file_path.exists():
            resolved_file = file_path.resolve()
            resolved_boundary = (boundary or resolved_file.parent).resolve()
            cache = module_cache if module_cache is not None else {}
            _load_imported_ts_symbols(
                code,
                resolved_file,
                resolved_boundary,
                symbols,
                cache,
                loading={resolved_file},
            )

    contracts: list[CommandContract] = []
    n = len(code)

    for match in _DEFINE_COMMAND_RE.finditer(no_strings):
        i = match.end()
        while i < n and code[i].isspace():
            i += 1
        if i < n and code[i] == "<":
            i = _skip_type_arguments(code, i)
            if i < 0:
                continue
            while i < n and code[i].isspace():
                i += 1
        if i >= n or code[i] != "(":
            continue
        i += 1
        while i < n and code[i].isspace():
            i += 1
        if i >= n or code[i] != "{":
            continue
        obj_end = _skip_js_braces(code, i)
        obj_body = code[i + 1 : obj_end - 1]
        obj_offset = i + 1

        props: dict[str, tuple[str, int]] = {}
        handler_body: tuple[str, int] | None = None

        for part, part_offset in _split_top_level_with_offsets(obj_body, obj_offset):
            pm = _PROPERTY_RE.match(part)
            if pm:
                key = pm.group("qkey") or pm.group("key")
                props[key] = (pm.group("value"), part_offset + pm.start("value"))
                continue
            mm = _METHOD_SHORTHAND_RE.match(part)
            if mm and mm.group("key") == "handler":
                paren_pos = part_offset + mm.end() - 1
                close_p = _skip_delimited(code, paren_pos, "(", ")")
                brace = _find_ts_body_brace(code, close_p)
                if brace >= 0:
                    end_brace = _skip_js_braces(code, brace)
                    handler_body = (code[brace + 1 : end_brace - 1], brace + 1)
                continue
            if part.strip() == "handler":
                props["handler"] = ("handler", part_offset)

        if "name" not in props or "errors" not in props:
            continue
        cmd_name = _string_value(props["name"][0])
        if cmd_name is None:
            continue

        # Also check enclosing function scope (e.g. `export function varietyCommands(...) { const ERRORS = ...; defineCommand({ errors: ERRORS, ... }) }`).
        enclosing_brace = _find_enclosing_brace(no_strings, match.start())
        cmd_symbols = symbols
        if enclosing_brace >= 0:
            enclosing_end = _skip_js_braces(code, enclosing_brace)
            cmd_symbols = _merge_local_scope_symbols(
                code[enclosing_brace + 1 : enclosing_end - 1], symbols
            )

        declared = _parse_ts_error_array(props["errors"][0], cmd_symbols)
        if declared is None:
            continue

        cmd_line = code[: match.start()].count("\n") + 1
        handler_code = code
        handler_symbols = cmd_symbols
        handler_caller_line: int | None = None
        handler_helper_name: str | None = None
        if handler_body is None and "handler" in props:
            raw_handler, handler_offset = props["handler"]
            fn_info = _extract_ts_arrow_or_fn(code, handler_offset)
            if fn_info is not None:
                _, h_body, h_offset = fn_info
                handler_body = (h_body, h_offset)
            else:
                ref = raw_handler.strip()
                if ref in cmd_symbols.helpers:
                    helper = cmd_symbols.helpers[ref]
                    handler_body = (helper.body, helper.body_offset)
                    if helper.owner_code is not None and helper.owner_code is not code:
                        handler_code = helper.owner_code
                        handler_caller_line = cmd_line
                        handler_helper_name = ref
                    if helper.owner_symbols is not None:
                        handler_symbols = helper.owner_symbols

        framework_codes = set(UNIVERSAL_FRAMEWORK_CODES)
        if _ts_option_is_active(
            props["approval"][0] if "approval" in props else None,
            {"not-required", "none"},
        ):
            framework_codes.update({"APPROVAL_REQUIRED", "APPROVAL_UNAVAILABLE"})
        if _ts_option_is_active(
            props["confirmationMode"][0] if "confirmationMode" in props else None,
            {"none"},
        ) or _ts_option_is_active(
            props["confirmPrompt"][0] if "confirmPrompt" in props else None,
            set(),
        ):
            framework_codes.update({"CONFIRMATION_REQUIRED", "CONFIRMATION_DECLINED"})
        if _ts_option_is_active(
            props["output"][0] if "output" in props else None, set()
        ) or _ts_option_is_active(
            props["outputJsonSchema"][0] if "outputJsonSchema" in props else None, set()
        ):
            framework_codes.add("OUTPUT_VALIDATION_ERROR")
        if _ts_option_is_active(
            props["outputBudget"][0] if "outputBudget" in props else None, set()
        ):
            framework_codes.add("OUTPUT_BUDGET_EXCEEDED")
        if "idempotency" in props and _string_value(props["idempotency"][0]) == "keyed":
            framework_codes.update(
                {"IDEMPOTENCY_KEY_REUSED", "IDEMPOTENCY_IN_PROGRESS", "OUTCOME_UNKNOWN"}
            )

        returned: list[ReturnedError] = []
        if handler_body is not None:
            returned = _collect_ts_errors_with_helpers(
                handler_body[0],
                handler_body[1],
                handler_code,
                handler_symbols,
                caller_line=handler_caller_line,
                helper_name=handler_helper_name,
            )

        contracts.append(
            CommandContract(
                name=cmd_name,
                file=file,
                line=cmd_line,
                language="typescript",
                declared=declared,
                framework_codes=framework_codes,
                returned=returned,
            )
        )

    return contracts
