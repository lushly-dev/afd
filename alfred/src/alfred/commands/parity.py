"""alfred_parity — Cross-language API surface, fixtures and contract-version sync.

Four checks:

- **Name parity.** Parses the public exports of the TypeScript, Python, Rust and
  C++ entry points, normalizes naming conventions, and reports names missing from
  each language (TypeScript is the source of truth).
- **Wire shapes.** For every golden fixture in ``spec/wire/*.json``, verifies
  that the TypeScript, Python, Rust and C++ round-trip test suites exist and
  reference it. The suites themselves assert that each language parses and
  re-serializes the fixture unchanged (see ``spec/wire/README.md``).
- **Behavior vectors.** For every vector in ``spec/vectors/*.json``, verifies
  that a test loader in each language's vector suite reads it.
- **Contract version.** Reads ``spec/VERSION`` and the contract version constant
  each language declares, and reports a constant that is missing or differs
  (see ``spec/CHANGELOG.md``).
"""

from __future__ import annotations

import ast
import json
import re
from dataclasses import dataclass, field
from pathlib import Path

from afd.core.result import CommandResult, error, success


@dataclass
class ExportEntry:
    """A single exported name from a language."""

    name: str
    normalized: str
    kind: str  # "type" or "function" (any value export)


@dataclass
class ParityReport:
    """Result of comparing exports across languages."""

    typescript: list[ExportEntry] = field(default_factory=list)
    python: list[ExportEntry] = field(default_factory=list)
    rust: list[ExportEntry] = field(default_factory=list)
    cpp: list[ExportEntry] = field(default_factory=list)
    missing_from_python: list[str] = field(default_factory=list)
    missing_from_rust: list[str] = field(default_factory=list)
    missing_from_cpp: list[str] = field(default_factory=list)
    missing_from_typescript: list[str] = field(default_factory=list)
    extra_in_python: list[str] = field(default_factory=list)
    extra_in_rust: list[str] = field(default_factory=list)
    extra_in_cpp: list[str] = field(default_factory=list)
    extra_in_typescript: list[str] = field(default_factory=list)


# ─── Name normalization ──────────────────────────────────────────────────────


def _camel_to_snake(name: str) -> str:
    """Convert camelCase/PascalCase to snake_case."""
    s1 = re.sub(r"(.)([A-Z][a-z]+)", r"\1_\2", name)
    return re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", s1).lower()


def _normalize(name: str) -> str:
    """Normalize a name to snake_case for cross-language comparison."""
    # Already snake_case (Python/Rust)
    if "_" in name and name == name.lower():
        return name
    # camelCase/PascalCase (TypeScript)
    return _camel_to_snake(name)


def _entry(name: str, kind: str) -> ExportEntry:
    return ExportEntry(name=name, normalized=_normalize(name), kind=kind)


def _dedupe(entries: list[ExportEntry]) -> list[ExportEntry]:
    """Keep the first entry per exported name."""
    seen: set[str] = set()
    unique: list[ExportEntry] = []
    for entry in entries:
        if entry.name not in seen:
            seen.add(entry.name)
            unique.append(entry)
    return unique


# The contract version constant of each language. The contract-version check compares their
# values with spec/VERSION, so name parity skips them: TypeScript's `AFD_CONTRACT_VERSION` carries
# the `afd` namespace in its name and would otherwise not match `CONTRACT_VERSION`.
_CONTRACT_VERSION_NAMES = {"AFD_CONTRACT_VERSION", "CONTRACT_VERSION", "contract_version"}

# Contract advertisement constants (#1927): TypeScript names the key with the `AFD_` prefix
# (`AFD_CONTRACT_META_KEY`) and each language names its own supported-profiles table after
# itself (`TS_SUPPORTED_PROFILES`, `PYTHON_SUPPORTED_PROFILES`, `RUST_SUPPORTED_PROFILES`,
# `cpp_supported_profiles`). Every language's shared `contract-advertisement.json` vector suite
# checks their exact values against `spec/registry.json` and `spec/capabilities/<lang>.json`.
_CONTRACT_ADVERTISEMENT_CONSTANTS = {
    "AFD_CONTRACT_META_KEY",
    "CONTRACT_META_KEY",
    "contract_meta_key",
    "TS_SUPPORTED_PROFILES",
    "PYTHON_SUPPORTED_PROFILES",
    "RUST_SUPPORTED_PROFILES",
    "CPP_SUPPORTED_PROFILES",
    "cpp_supported_profiles",
}

# Names to exclude from parity checks (language-specific internals)
_SKIP_NAMES = {
    "__version__",
    "VERSION",
    "version",
    "is_native",
    "is_wasm",
    *_CONTRACT_VERSION_NAMES,
    *_CONTRACT_ADVERTISEMENT_CONSTANTS,
}

# Normalized TypeScript names that are platform/connector APIs or language-specific internals.
_TS_ONLY_NAMES = {
    "is_windows",
    "is_mac",
    "is_linux",
    "exec",
    "find_up",
    "get_temp_dir",
    "normalize_path",
    "exec_error_code",
    "create_exec_result",
    "is_exec_error",
    "git_hub_connector",
    "package_manager_connector",
    # Shared transport-formatting helpers are exported for packages/server's TS call paths.
    # Other languages implement the behavior in their own dispatch layers and cover the
    # observable results with the shared vectors; these names are not cross-language APIs.
    "command_tool_meta",
    "failed_batch_request",
    # TypeScript reads a wire CommandError without parsing it, so it drops an unreadable
    # recovery with this helper; Python, Rust and C++ do it as they parse (spec/recovery.md,
    # rule 7), and their shared vectors check the result.
    "with_readable_recovery",
}


# ─── Source scanning helpers ─────────────────────────────────────────────────


def _strip_comments(content: str, *, rust: bool = False) -> str:
    """Blank out ``//`` and ``/* */`` comments, keeping string literals intact.

    Comment characters are replaced with spaces (newlines are kept), so
    offsets and line numbers do not change. With ``rust=True``, block comments
    nest and character literals such as ``'"'`` are skipped.
    """
    out = list(content)
    i = 0
    n = len(content)
    while i < n:
        ch = content[i]
        nxt = content[i + 1] if i + 1 < n else ""
        if ch == "/" and nxt == "/":
            end = content.find("\n", i)
            end = n if end == -1 else end
            for j in range(i, end):
                out[j] = " "
            i = end
        elif ch == "/" and nxt == "*":
            depth = 0
            j = i
            while j < n:
                if content.startswith("/*", j):
                    depth += 1 if rust or depth == 0 else 0
                    j += 2
                elif content.startswith("*/", j):
                    depth -= 1
                    j += 2
                    if depth == 0:
                        break
                else:
                    j += 1
            for k in range(i, min(j, n)):
                if out[k] != "\n":
                    out[k] = " "
            i = j
        elif ch in "\"'`" and not (rust and ch in "'`"):
            i = _skip_string(content, i, multiline=rust)
        elif rust and ch == "'":
            # A char literal ('a', '\n', '"'); a lifetime ('a) is left alone.
            m = re.match(r"'(?:\\.|[^\\'])'", content[i:])
            i += len(m.group(0)) if m else 1
        else:
            i += 1
    return "".join(out)


def _skip_string(content: str, start: int, *, multiline: bool = False) -> int:
    """Index just past the string literal that starts at ``start``.

    JavaScript ``'``/``"`` strings end at a newline; template literals and,
    with ``multiline=True``, Rust strings may span lines.
    """
    quote = content[start]
    i = start + 1
    n = len(content)
    while i < n:
        ch = content[i]
        if ch == "\\":
            i += 2
            continue
        if ch == quote:
            return i + 1
        if quote != "`" and not multiline and ch == "\n":
            return i  # unterminated single-line string
        i += 1
    return n


# ─── TypeScript ──────────────────────────────────────────────────────────────

_TS_BRACE_EXPORT_RE = re.compile(
    r"\bexport\s*(type\s+)?\{([^{}]*)\}(?:\s*from\s*(['\"])([^'\"]+)\3)?"
)
_TS_STAR_EXPORT_RE = re.compile(
    r"\bexport\s+(type\s+)?\*\s*(?:as\s+([A-Za-z_$][\w$]*)\s+)?from\s*(['\"])([^'\"]+)\3"
)
# `export default ...` is not matched: its exported name is `default`.
_TS_DECLARATION_RE = re.compile(
    r"\bexport\s+(?:declare\s+)?"
    r"(?P<keyword>async\s+function\*?|function\*?|abstract\s+class|class|interface|"
    r"type|const\s+enum|enum|const|let|var|namespace)\s+(?P<name>[A-Za-z_$][\w$]*)"
)
_TS_TYPE_KEYWORDS = {"interface", "type"}


def _resolve_ts_module(base_dir: Path, specifier: str) -> Path | None:
    """Resolve a relative module specifier (``./foo.js``) to a source file."""
    if not specifier.startswith("."):
        return None
    target = (base_dir / specifier).resolve()
    stem = target.with_suffix("") if target.suffix in {".js", ".mjs", ".cjs"} else target
    candidates = [
        stem.with_suffix(".ts"),
        stem.with_suffix(".tsx"),
        stem.with_suffix(".d.ts"),
        target,
        stem / "index.ts",
        stem / "index.tsx",
    ]
    return next((path for path in candidates if path.is_file()), None)


def parse_typescript_exports(
    content: str,
    base_dir: Path | None = None,
    _visited: set[Path] | None = None,
) -> list[ExportEntry]:
    """Parse the exports of a TypeScript module (e.g. ``index.ts``).

    Handles ``export { a, b as c } from``, ``export type { ... }``, inline
    ``type`` modifiers, local ``export { ... }`` lists, direct declarations
    (``export function``, ``export const``, ``export class``, ``export
    interface``, ``export type X =``, ``export enum``), ``export * as ns
    from`` and ``export * from``. Star re-exports are followed into the
    target module when ``base_dir`` (the module's directory) is given.
    Comments are ignored.
    """
    code = _strip_comments(content)
    visited = _visited if _visited is not None else set()
    entries: list[ExportEntry] = []

    for m in _TS_BRACE_EXPORT_RE.finditer(code):
        statement_is_type = m.group(1) is not None
        for raw in m.group(2).split(","):
            item = raw.strip()
            if not item:
                continue
            inline_type = False
            if re.match(r"type\s+", item):
                inline_type = True
                item = re.sub(r"^type\s+", "", item)
            parts = re.split(r"\s+as\s+", item)
            name = parts[-1].strip()
            if not re.fullmatch(r"[A-Za-z_$][\w$]*", name) or name == "default":
                continue
            if name in _SKIP_NAMES:
                continue
            kind = "type" if statement_is_type or inline_type else "function"
            entries.append(_entry(name, kind))

    for m in _TS_STAR_EXPORT_RE.finditer(code):
        statement_is_type = m.group(1) is not None
        namespace = m.group(2)
        if namespace:
            if namespace not in _SKIP_NAMES:
                entries.append(_entry(namespace, "type" if statement_is_type else "function"))
            continue
        if base_dir is None:
            continue
        module = _resolve_ts_module(base_dir, m.group(4))
        if module is None or module in visited:
            continue
        visited.add(module)
        nested = parse_typescript_exports(
            module.read_text(encoding="utf-8"), module.parent, visited
        )
        if statement_is_type:
            nested = [_entry(e.name, "type") for e in nested]
        entries.extend(nested)

    for m in _TS_DECLARATION_RE.finditer(code):
        name = m.group("name")
        if name in _SKIP_NAMES:
            continue
        keyword = m.group("keyword").split()[0]
        entries.append(_entry(name, "type" if keyword in _TS_TYPE_KEYWORDS else "function"))

    return _dedupe(entries)


# ─── Python ──────────────────────────────────────────────────────────────────


def _string_list(node: ast.AST) -> list[str] | None:
    """The strings of a list/tuple literal of string constants, else None."""
    if isinstance(node, (ast.List, ast.Tuple)):
        values = []
        for element in node.elts:
            if not (isinstance(element, ast.Constant) and isinstance(element.value, str)):
                return None
            values.append(element.value)
        return values
    return None


def _all_value(node: ast.AST, current: list[str]) -> list[str] | None:
    """Evaluate an ``__all__`` expression: literals, ``__all__`` and ``+``."""
    literal = _string_list(node)
    if literal is not None:
        return literal
    if isinstance(node, ast.Name) and node.id == "__all__":
        return list(current)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        left = _all_value(node.left, current)
        right = _all_value(node.right, current)
        if left is not None and right is not None:
            return left + right
    return None


def _python_all_names(tree: ast.Module) -> list[str]:
    """Names in ``__all__``, following assignments in source order.

    Supports ``__all__ = [...]``/``(...)``, annotated assignment,
    ``__all__ += [...]``, ``__all__ = __all__ + [...]``, and
    ``__all__.extend([...])`` / ``__all__.append("x")``, including inside
    ``if``/``try`` blocks at module level.
    """
    names: list[str] = []

    def is_all(target: ast.AST) -> bool:
        return isinstance(target, ast.Name) and target.id == "__all__"

    def visit(statements: list[ast.stmt]) -> None:
        nonlocal names
        for stmt in statements:
            if (isinstance(stmt, ast.Assign) and any(is_all(t) for t in stmt.targets)) or (
                isinstance(stmt, ast.AnnAssign) and is_all(stmt.target) and stmt.value is not None
            ):
                if stmt.value is not None:
                    value = _all_value(stmt.value, names)
                    if value is not None:
                        names = value
            elif (
                isinstance(stmt, ast.AugAssign)
                and is_all(stmt.target)
                and isinstance(stmt.op, ast.Add)
            ):
                value = _all_value(stmt.value, names)
                if value is not None:
                    names = names + value
            elif (
                isinstance(stmt, ast.Expr)
                and isinstance(stmt.value, ast.Call)
                and isinstance(stmt.value.func, ast.Attribute)
                and is_all(stmt.value.func.value)
                and stmt.value.args
            ):
                method = stmt.value.func.attr
                argument = stmt.value.args[0]
                if method == "extend":
                    value = _string_list(argument)
                    if value is not None:
                        names = names + value
                elif (
                    method == "append"
                    and isinstance(argument, ast.Constant)
                    and isinstance(argument.value, str)
                ):
                    names = names + [argument.value]
            elif isinstance(stmt, ast.If):
                visit(stmt.body)
                visit(stmt.orelse)
            elif isinstance(stmt, ast.Try):
                visit(stmt.body)
                for handler in stmt.handlers:
                    visit(handler.body)
                visit(stmt.orelse)
                visit(stmt.finalbody)

    visit(tree.body)
    return names


def parse_python_exports(content: str) -> list[ExportEntry]:
    """Parse the ``__all__`` of a Python module (e.g. ``__init__.py``)."""
    try:
        tree = ast.parse(content)
    except SyntaxError:
        return []

    entries: list[ExportEntry] = []
    for name in _python_all_names(tree):
        if name in _SKIP_NAMES:
            continue
        # Heuristic: uppercase first letter = type, otherwise function
        entries.append(_entry(name, "type" if name[0].isupper() else "function"))
    return _dedupe(entries)


# ─── Rust ────────────────────────────────────────────────────────────────────

_RUST_PUB_USE_RE = re.compile(r"\bpub\s+use\s+([^;]+);")
_RUST_ITEM_RE = re.compile(
    r"\bpub\s+(?:(?:const|async|unsafe|extern\s+\"[^\"]*\")\s+)*"
    r"(?P<keyword>fn|struct|enum|trait|type|union|const|static(?:\s+mut)?)\s+"
    r"(?P<name>[A-Za-z_]\w*)"
)
_RUST_TOKEN_RE = re.compile(r"r#[A-Za-z_]\w*|[A-Za-z_]\w*|::|[{},*]")
# Outer attributes directly before an item, such as `#[cfg(test)]`.
_RUST_TRAILING_ATTRIBUTES_RE = re.compile(r"(?:#\[(?:[^\[\]]|\[[^\[\]]*\])*\]\s*)+$")
_RUST_TEST_ONLY_RE = re.compile(r"\bcfg\s*\(\s*(?:test|doctest)\s*\)")


def _rust_depths(code: str) -> list[int]:
    """Brace depth at every offset of comment-free Rust code.

    Braces inside string and character literals do not count.
    """
    depths = [0] * len(code)
    depth = 0
    i = 0
    n = len(code)
    while i < n:
        ch = code[i]
        literal_end = i
        if ch == '"':
            literal_end = _skip_string(code, i, multiline=True)
        elif ch == "'":
            m = re.match(r"'(?:\\.|[^\\'])'", code[i:])
            literal_end = i + len(m.group(0)) if m else i
        if literal_end > i:
            for j in range(i, literal_end):
                depths[j] = depth
            i = literal_end
            continue
        if ch == "}":
            depth -= 1
        depths[i] = depth
        if ch == "{":
            depth += 1
        i += 1
    return depths


def _is_test_only(code: str, start: int) -> bool:
    """Whether the item at ``start`` has a ``#[cfg(test)]``/``#[cfg(doctest)]``."""
    attributes = _RUST_TRAILING_ATTRIBUTES_RE.search(code[max(0, start - 500) : start])
    return attributes is not None and _RUST_TEST_ONLY_RE.search(attributes.group(0)) is not None


def _parse_use_tree(tokens: list[str], pos: int, prefix: list[str]):
    """Parse one use tree; return ``(exports, next_pos)``.

    ``exports`` holds ``(exported_name, path, is_glob)`` tuples.
    """
    path = list(prefix)
    exports: list[tuple[str, list[str], bool]] = []
    while pos < len(tokens):
        token = tokens[pos]
        if token == "::":
            pos += 1
        elif token == "{":
            pos += 1
            while pos < len(tokens) and tokens[pos] != "}":
                sub, pos = _parse_use_tree(tokens, pos, path)
                exports.extend(sub)
                if pos < len(tokens) and tokens[pos] == ",":
                    pos += 1
            return exports, pos + 1
        elif token == "*":
            exports.append(("*", path, True))
            return exports, pos + 1
        elif token in {",", "}"}:
            break
        elif token == "as":
            alias = tokens[pos + 1] if pos + 1 < len(tokens) else "_"
            if alias != "_" and path:
                exports.append((alias.removeprefix("r#"), path, False))
            return exports, pos + 2
        else:
            path = path + [token]
            pos += 1
    if path and path[-1] == "self":
        path = path[:-1]
    if len(path) > len(prefix) or (path and path == prefix):
        exports.append((path[-1].removeprefix("r#"), path, False))
    return exports, pos


def _rust_module_file(base_dir: Path, path: list[str]) -> Path | None:
    """The file of module ``path`` (relative to the crate root ``src/``)."""
    segments = [s for s in path if s not in {"crate", "self"}]
    if not segments or "super" in segments:
        return None
    candidates = [
        base_dir.joinpath(*segments).with_suffix(".rs"),
        base_dir.joinpath(*segments, "mod.rs"),
    ]
    return next((p for p in candidates if p.is_file()), None)


def parse_rust_exports(
    content: str,
    base_dir: Path | None = None,
    _visited: set[Path] | None = None,
) -> list[ExportEntry]:
    """Parse the public surface of a Rust module (e.g. ``lib.rs``).

    Handles ``pub use`` in every form (single items, groups, nested groups,
    ``self``, ``as`` aliases, ``_``) and top-level ``pub fn``/``struct``/
    ``enum``/``trait``/``type``/``const``/``static`` items. ``pub(crate)``
    items and items inside blocks (such as methods) are ignored. Glob
    re-exports (``pub use foo::*``) are followed into the module file when
    ``base_dir`` (the crate's ``src/``) is given. Comments are ignored.
    """
    code = _strip_comments(content, rust=True)
    depths = _rust_depths(code)
    visited = _visited if _visited is not None else set()
    entries: list[ExportEntry] = []

    for m in _RUST_PUB_USE_RE.finditer(code):
        if depths[m.start()] != 0 or _is_test_only(code, m.start()):
            continue
        tokens = _RUST_TOKEN_RE.findall(m.group(1))
        exports, _ = _parse_use_tree(tokens, 0, [])
        for name, path, is_glob in exports:
            if is_glob:
                if base_dir is None:
                    continue
                module = _rust_module_file(base_dir, path)
                if module is None or module in visited:
                    continue
                visited.add(module)
                entries.extend(
                    parse_rust_exports(module.read_text(encoding="utf-8"), base_dir, visited)
                )
                continue
            if name in _SKIP_NAMES or name == "self":
                continue
            # Rust: uppercase first letter = struct/enum (type), lowercase = function
            entries.append(_entry(name, "type" if name[0].isupper() else "function"))

    for m in _RUST_ITEM_RE.finditer(code):
        if depths[m.start()] != 0 or _is_test_only(code, m.start()):
            continue
        name = m.group("name")
        if name in _SKIP_NAMES:
            continue
        keyword = m.group("keyword").split()[0]
        kind = "type" if keyword in {"struct", "enum", "trait", "type", "union"} else "function"
        entries.append(_entry(name, kind))

    return _dedupe(entries)


# ─── C++ ─────────────────────────────────────────────────────────────────────

_CPP_INCLUDE_RE = re.compile(r'^[ \t]*#[ \t]*include[ \t]*"(afd/[^"]+)"', re.M)
_CPP_IDENTIFIER_RE = re.compile(r"[A-Za-z_]\w*")
_CPP_ATTRIBUTE_RE = re.compile(r"\[\[.*?\]\]", re.S)
_CPP_NAMESPACE_RE = re.compile(r"\b(inline\s+)?namespace\s+([A-Za-z_][\w:]*)?\s*$")
_CPP_ABI_NAMESPACE_RE = re.compile(r"^v\d+_\d+$")
_CPP_NOT_A_NAME = {
    "if",
    "for",
    "while",
    "switch",
    "return",
    "sizeof",
    "decltype",
    "alignas",
    "alignof",
    "noexcept",
    "requires",
    "static_assert",
    "operator",
    "typename",
    "new",
    "delete",
    "catch",
}
# C++ idioms with no TypeScript counterpart: nlohmann's ADL hooks, the JSON alias, the C++23
# std::expected stand-in, and the version constants.
_CPP_SKIP_NAMES = {
    "to_json",
    "from_json",
    "Json",
    "Expected",
    "Unexpected",
    "unexpected",
    "header_version",
    "library_version",
}


def _blank_cpp_code(content: str) -> str:
    """Blank out C++ comments, string and character literal contents, and preprocessor lines.

    Handles raw strings (``R"x(...)x"``) and keeps newlines, so a ``{``, ``}``, ``;`` or ``//``
    inside a literal never reaches the scope scanner.
    """
    out = list(content)
    i, n = 0, len(content)

    def blank(start: int, end: int) -> None:
        for j in range(start, min(end, n)):
            if out[j] != "\n":
                out[j] = " "

    at_line_start = True
    while i < n:
        ch = content[i]
        if at_line_start and ch == "#":
            end = i
            while end < n and content[end] != "\n":  # directives may continue with a backslash
                end += 2 if content[end] == "\\" and end + 1 < n else 1
            blank(i, end)
            i = end
            continue
        if ch == "\n":
            at_line_start = True
            i += 1
            continue
        if not ch.isspace():
            at_line_start = False
        if content.startswith("//", i):
            end = content.find("\n", i)
            end = n if end < 0 else end
            blank(i, end)
            i = end
        elif content.startswith("/*", i):
            end = content.find("*/", i + 2)
            end = n if end < 0 else end + 2
            blank(i, end)
            i = end
        elif (
            ch == "R"
            and content.startswith('"', i + 1)
            and (i == 0 or not content[i - 1].isalnum())
        ):
            open_paren = content.find("(", i + 2)
            delimiter = content[i + 2 : open_paren] if open_paren >= 0 else ""
            close = content.find(")" + delimiter + '"', open_paren)
            end = n if open_paren < 0 or close < 0 else close + len(delimiter) + 2
            blank(i + 2, end - 1)
            i = end
        elif ch == '"' or (ch == "'" and not (i > 0 and content[i - 1].isalnum())):
            j = i + 1
            while j < n and content[j] != ch and content[j] != "\n":
                j += 2 if content[j] == "\\" else 1
            blank(i + 1, j)
            i = j + 1
        else:
            i += 1
    return "".join(out)


def _strip_template_heads(statement: str) -> str:
    """Remove leading ``template <...>`` heads (angle brackets balanced)."""
    s = statement.lstrip()
    while s.startswith("template"):
        start = s.find("<")
        if start < 0:
            break
        depth, j = 0, start
        while j < len(s):
            depth += {"<": 1, ">": -1}.get(s[j], 0)
            j += 1
            if depth == 0:
                break
        s = s[j:].lstrip()
    return s


def _cpp_declared_name(statement: str) -> tuple[str, str] | None:
    """The ``(name, kind)`` a namespace-scope C++ declaration introduces, if any."""
    s = _strip_template_heads(_CPP_ATTRIBUTE_RE.sub(" ", statement)).strip()
    if not s or s.startswith(("using namespace", "static_assert", "friend", "extern")):
        return None
    if m := re.match(r"(?:struct|class|union)\s+([A-Za-z_]\w*)", s):
        return m.group(1), "type"
    if m := re.match(r"enum\s+(?:class\s+|struct\s+)?([A-Za-z_]\w*)", s):
        return m.group(1), "type"
    if m := re.match(r"using\s+([A-Za-z_]\w*)\s*=", s):
        return m.group(1), "type"
    if m := re.search(r"\bconstexpr\b[^=(]*?\b([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*=", s):
        return m.group(1), "function"
    if "(" in s:
        names = _CPP_IDENTIFIER_RE.findall(s[: s.index("(")])
        if names and names[-1] not in _CPP_NOT_A_NAME and "operator" not in names:
            return names[-1], "function"
    return None


def parse_cpp_exports(
    content: str,
    include_dir: Path | None = None,
    _visited: set[Path] | None = None,
) -> list[ExportEntry]:
    """Parse the public surface of a C++ header (e.g. ``afd/afd.hpp``).

    Collects what is declared directly in ``namespace afd``: classes, structs, enums, ``using``
    aliases, ``constexpr`` constants and free functions (overloads count once). A nested public
    namespace (``afd::error_codes``) is one export under its own name; ``afd::detail`` is skipped.
    Class members and function bodies are ignored. ``#include "afd/..."`` directives are followed
    into ``include_dir`` when given; missing headers (such as the generated ``version.hpp``) are
    skipped. Comments, string contents and preprocessor lines are ignored.
    """
    visited = _visited if _visited is not None else set()
    entries: list[ExportEntry] = []

    if include_dir is not None:
        for m in _CPP_INCLUDE_RE.finditer(content):
            header = include_dir / m.group(1)
            if header.is_file() and header not in visited:
                visited.add(header)
                entries.extend(
                    parse_cpp_exports(header.read_text(encoding="utf-8"), include_dir, visited)
                )

    code = _blank_cpp_code(content)
    scopes: list[str | None] = []  # a namespace name, or None for any other brace scope
    statement_start = 0
    parens = 0

    def in_afd() -> bool:
        return scopes == ["afd"] or (
            len(scopes) == 2
            and scopes[0] == "afd"
            and bool(_CPP_ABI_NAMESPACE_RE.match(scopes[1] or ""))
        )

    def record(name: str, kind: str) -> None:
        if name not in _CPP_SKIP_NAMES and name not in _SKIP_NAMES:
            entries.append(_entry(name, kind))

    for i, ch in enumerate(code):
        if ch == "(":
            parens += 1
        elif ch == ")":
            parens = max(0, parens - 1)
        elif parens > 0:
            continue  # braces and semicolons inside parentheses belong to the statement
        elif ch == "{":
            head = code[statement_start:i]
            namespace = _CPP_NAMESPACE_RE.search(head)
            if namespace:
                is_inline = bool(namespace.group(1))
                names = (namespace.group(2) or "").split("::")
                is_abi_ns = (
                    is_inline
                    and scopes == ["afd"]
                    and len(names) == 1
                    and bool(_CPP_ABI_NAMESPACE_RE.match(names[0]))
                )
                if in_afd() and not is_abi_ns and names[0] and names[0] != "detail":
                    record(names[0], "function")
                scopes.append("::".join(names))  # `namespace a::b {` closes with one brace
            else:
                if in_afd() and (declared := _cpp_declared_name(head)):
                    record(*declared)
                scopes.append(None)
            statement_start = i + 1
        elif ch == "}":
            if scopes:
                scopes.pop()
            statement_start = i + 1
        elif ch == ";":
            if in_afd() and (declared := _cpp_declared_name(code[statement_start:i])):
                record(*declared)
            statement_start = i + 1

    return _dedupe(entries)


# ─── Wire fixture coverage ───────────────────────────────────────────────────

WIRE_FIXTURE_DIR = Path("spec") / "wire"

# The round-trip test of each language (see spec/wire/README.md).
WIRE_ROUND_TRIP_TESTS = {
    "typescript": Path("packages") / "server" / "src" / "wire-fixtures.test.ts",
    "python": Path("python") / "tests" / "test_wire_fixtures.py",
    "rust": Path("packages") / "rust" / "tests" / "wire_fixtures.rs",
    "cpp": Path("packages") / "cpp" / "tests" / "wire_fixtures_test.cpp",
}


def _references(test_source: str, fixture: str) -> bool:
    """Whether ``test_source`` names ``fixture`` in a string literal."""
    return re.search(rf"([\"'`]){re.escape(fixture)}\1", test_source) is not None


def check_wire_fixtures(root: Path) -> dict:
    """Check that every golden wire fixture is round-tripped in every language.

    Each fixture in ``spec/wire/*.json`` must be valid JSON, and each
    language's round-trip test must exist and reference the fixture by file
    name. Every problem counts as one gap.
    """
    wire_dir = root / WIRE_FIXTURE_DIR
    report: dict = {
        "fixture_dir": WIRE_FIXTURE_DIR.as_posix(),
        "fixtures": [],
        "suites": {lang: path.as_posix() for lang, path in WIRE_ROUND_TRIP_TESTS.items()},
        "missing_suites": [],
        "invalid_fixtures": [],
        "uncovered": {lang: [] for lang in WIRE_ROUND_TRIP_TESTS},
        "gaps": 0,
    }
    if not wire_dir.is_dir():
        report["missing_fixture_dir"] = True
        report["gaps"] = 1
        return report

    fixtures = sorted(path.name for path in wire_dir.glob("*.json"))
    report["fixtures"] = fixtures
    for name in fixtures:
        try:
            json.loads((wire_dir / name).read_text(encoding="utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError):
            report["invalid_fixtures"].append(name)

    for lang, relative in WIRE_ROUND_TRIP_TESTS.items():
        suite = root / relative
        if not suite.is_file():
            report["missing_suites"].append(lang)
            report["uncovered"][lang] = list(fixtures)
            continue
        source = suite.read_text(encoding="utf-8")
        report["uncovered"][lang] = [name for name in fixtures if not _references(source, name)]

    report["gaps"] = (
        (0 if fixtures else 1)
        + len(report["invalid_fixtures"])
        + sum(len(names) for names in report["uncovered"].values())
    )
    return report


# ─── Behavior vector coverage ───────────────────────────────────────────────

VECTOR_DIR = Path("spec") / "vectors"

# Only test files that exercise the shared vectors count. This avoids treating
# documentation, production code, or unrelated tests as vector-loader evidence.
VECTOR_TEST_GLOBS = {
    "typescript": (
        "packages/core/src/*-vectors.test.ts",
        "packages/core/src/errors.test.ts",
        "packages/server/src/*-vectors.test.ts",
    ),
    "python": (
        "python/tests/test_*_vectors.py",
        "python/tests/test_error_codes.py",
    ),
    "rust": (
        "packages/rust/tests/*vectors.rs",
        "packages/rust/tests/error_codes.rs",
    ),
    "cpp": ("packages/cpp/tests/*vectors_test.cpp",),
}

# Rust's shared vector loader (`spec_vectors::load`): a suite that calls it loads the file only
# while the module itself reads and parses the path.
RUST_SHARED_VECTOR_LOADER = Path("packages/rust/tests/spec_vectors/mod.rs")


def _test_sources(root: Path, language: str) -> list[Path]:
    """The language's test files designated to exercise shared behavior vectors."""
    paths = {
        path
        for pattern in VECTOR_TEST_GLOBS[language]
        for path in root.glob(pattern)
        if path.is_file()
    }
    return sorted(paths)


PYTHON_VECTOR_SUPPORT = "tests.vector_support"
"""The module holding Python's shared vector loader, ``load(file)``."""


def _literal_matches_vector(value: str, fixture: str) -> bool:
    normalized = value.replace("\\", "/")
    return normalized == fixture or normalized.endswith(f"/{fixture}")


def _python_loads_vector(source: str, fixture: str) -> bool:
    """Find a vector path that is read by Python test code, ignoring comments/docstrings."""
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return False

    def contains_vector(node: ast.AST) -> bool:
        return any(
            isinstance(child, ast.Constant)
            and isinstance(child.value, str)
            and _literal_matches_vector(child.value, fixture)
            for child in ast.walk(node)
        )

    def names(node: ast.AST) -> set[str]:
        return {child.id for child in ast.walk(node) if isinstance(child, ast.Name)}

    # A few suites bind the path once (for example CATALOG = Path(...) / "...json")
    # and read it from a test below. Track only names assigned a path containing the
    # fixture, then require a read call on that path.
    path_names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign) and contains_vector(node.value):
            path_names.update(target.id for target in node.targets if isinstance(target, ast.Name))
        elif (
            isinstance(node, ast.AnnAssign)
            and node.value is not None
            and contains_vector(node.value)
            and isinstance(node.target, ast.Name)
        ):
            path_names.add(node.target.id)

    # The shared loader in python/tests/vector_support.py (#3156), called by the name it is
    # imported as with the fixture's file name: ``from tests.vector_support import load``.
    loaders = {
        alias.asname or alias.name
        for node in ast.walk(tree)
        if isinstance(node, ast.ImportFrom) and node.module == PYTHON_VECTOR_SUPPORT
        for alias in node.names
        if alias.name == "load"
    }

    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        function = node.func
        if (
            isinstance(function, ast.Name)
            and function.id in loaders
            and node.args
            and isinstance(node.args[0], ast.Constant)
            and isinstance(node.args[0].value, str)
            and _literal_matches_vector(node.args[0].value, fixture)
        ):
            return True
        if (
            isinstance(function, ast.Attribute)
            and function.attr == "read_text"
            and (contains_vector(function.value) or names(function.value) & path_names)
        ):
            return True
        if (
            isinstance(function, ast.Name)
            and function.id == "open"
            and node.args
            and (contains_vector(node.args[0]) or names(node.args[0]) & path_names)
        ):
            return True
    return False


TYPESCRIPT_VECTOR_SUPPORT = "test-support/vectors"
"""The module holding TypeScript's shared vector loader, ``loadVectors(name)``
(``packages/core/test-support/vectors.ts``), imported by a relative path ending in it."""

_TS_NAMED_IMPORT = re.compile(
    r"\bimport\s+(?:type\s+)?\{([^}]*)\}\s*from\s*(['\"])(\.{1,2}/[^'\"]*)\2"
)
_TS_NAMESPACE_IMPORT = re.compile(
    r"\bimport\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s*(['\"])(\.{1,2}/[^'\"]*)\2"
)


def _is_typescript_vector_support(specifier: str) -> bool:
    stem = re.sub(r"\.(?:js|ts|mjs|mts)$", "", specifier)
    return stem.endswith(f"/{TYPESCRIPT_VECTOR_SUPPORT}")


def _typescript_loader_names(code: str) -> list[str]:
    """The names ``loadVectors`` is called by in ``code``: each alias it is imported as from the
    shared vector support module, and ``<namespace>.loadVectors`` for a namespace import of it.
    A type-only import does not count, since it cannot be called."""
    names: list[str] = []
    for match in _TS_NAMED_IMPORT.finditer(code):
        if match.group(0).split("{", 1)[0].split()[-1] == "type":
            continue
        if not _is_typescript_vector_support(match.group(3)):
            continue
        for member in match.group(1).split(","):
            parts = member.split()
            if parts[:1] == ["type"]:
                continue
            if parts[:1] == ["loadVectors"]:
                names.append(parts[2] if len(parts) == 3 and parts[1] == "as" else "loadVectors")
    for match in _TS_NAMESPACE_IMPORT.finditer(code):
        if _is_typescript_vector_support(match.group(3)):
            names.append(f"{match.group(1)}.loadVectors")
    return names


def _typescript_loads_vector(code: str, fixture: str) -> bool:
    """Find a TypeScript read of a vector file, in ``code`` with its comments blanked.

    Either ``readFileSync(new URL('<path to the file>', ...))``, or a call of the shared loader
    (#3156) by a name it is imported as, with the file's name, ``.json`` optional, as its literal
    first argument: ``loadVectors('app-calls')`` or ``loadVectors<Vectors>('app-calls.json')``.
    Type arguments that hold parentheses are not followed."""
    literal = rf"(['\"`])(?:[^'\"`]*[/\\])?{re.escape(fixture)}\1"
    if re.search(rf"\breadFileSync\s*\(\s*new\s+URL\s*\(\s*{literal}", code):
        return True
    stem = fixture.removesuffix(".json")
    name = rf"(['\"`]){re.escape(stem)}(?:\.json)?\1"
    return any(
        re.search(
            rf"(?<![\w$.]){re.escape(loader)}\s*(?:<[^()]*?>)?\s*\(\s*{name}", code, re.DOTALL
        )
        for loader in _typescript_loader_names(code)
    )


def _rust_shared_loader_reads(root: Path) -> bool:
    """Whether Rust's shared vector loader reads and parses the `spec/vectors/` file it is given."""
    path = root / RUST_SHARED_VECTOR_LOADER
    if not path.is_file():
        return False
    code = _strip_comments(path.read_text(encoding="utf-8"), rust=True)
    return all(
        needle in code
        for needle in ("pub fn load(", "spec/vectors", "read_to_string", "serde_json::from_str")
    )


def _loads_vector(
    language: str, source: str, fixture: str, *, rust_shared_loader: bool = False
) -> bool:
    """Whether a designated test suite actually invokes its language's vector loader.

    ``rust_shared_loader`` says Rust's shared loader reads what it is given, so a Rust suite may
    load a file through ``spec_vectors::load`` instead of reading it itself.
    """
    if language == "python":
        return _python_loads_vector(source, fixture)

    code = _strip_comments(source, rust=language == "rust")
    if language == "typescript":
        return _typescript_loads_vector(code, fixture)
    literal = rf"(['\"`])(?:[^'\"`]*[/\\])?{re.escape(fixture)}\1"
    if language == "rust":
        path_load = re.search(rf"\.join\s*\(\s*{literal}", code) is not None
        helper_load = re.search(rf"\bload_vectors\s*\(\s*{literal}", code) is not None
        shared_load = re.search(rf"\bspec_vectors::load\s*\(\s*{literal}", code) is not None
        return (rust_shared_loader and shared_load) or (
            (path_load or helper_load)
            and "read_to_string" in code
            and "serde_json::from_str" in code
        )
    if language == "cpp":
        return (
            re.search(rf"\b(?:load_vectors|[A-Za-z_]\w*::load)\s*\(\s*{literal}", code) is not None
        )
    raise ValueError(f"Unknown vector-test language: {language}")


def check_vectors(root: Path) -> dict:
    """Check that every behavior vector is loaded by a test suite in all four languages.

    Only designated vector test paths are scanned, and a filename must appear in
    the language's loader expression. Each missing language/vector pair, invalid
    JSON file, missing vector directory, or empty vector directory is one gap.
    """
    vector_dir = root / VECTOR_DIR
    test_files = {lang: _test_sources(root, lang) for lang in VECTOR_TEST_GLOBS}
    report: dict = {
        "vector_dir": VECTOR_DIR.as_posix(),
        "fixtures": [],
        "suites": {
            lang: [path.relative_to(root).as_posix() for path in paths]
            for lang, paths in test_files.items()
        },
        "missing_suites": [lang for lang, paths in test_files.items() if not paths],
        "invalid_fixtures": [],
        "uncovered": {lang: [] for lang in VECTOR_TEST_GLOBS},
        "gaps": 0,
    }
    if not vector_dir.is_dir():
        report["missing_vector_dir"] = True
        report["gaps"] = 1
        return report

    fixtures = sorted(path.name for path in vector_dir.glob("*.json"))
    report["fixtures"] = fixtures
    for fixture in fixtures:
        try:
            json.loads((vector_dir / fixture).read_text(encoding="utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError):
            report["invalid_fixtures"].append(fixture)

    sources = {
        language: [path.read_text(encoding="utf-8") for path in paths]
        for language, paths in test_files.items()
    }
    rust_shared_loader = _rust_shared_loader_reads(root)
    for language, test_sources in sources.items():
        report["uncovered"][language] = [
            fixture
            for fixture in fixtures
            if not any(
                _loads_vector(language, source, fixture, rust_shared_loader=rust_shared_loader)
                for source in test_sources
            )
        ]

    report["gaps"] = (
        (0 if fixtures else 1)
        + len(report["invalid_fixtures"])
        + sum(len(names) for names in report["uncovered"].values())
    )
    return report


# ─── Contract version ────────────────────────────────────────────────────────

CONTRACT_VERSION_FILE = Path("spec") / "VERSION"

# Where each language declares the AFD contract version it implements, and how to read it.
CONTRACT_VERSION_SOURCES = {
    "typescript": Path("packages") / "core" / "src" / "contract.ts",
    "python": Path("python") / "src" / "afd" / "core" / "contract.py",
    "rust": Path("packages") / "rust" / "src" / "lib.rs",
    "cpp": Path("packages") / "cpp" / "cmake" / "version.hpp.in",
}
_CONTRACT_VERSION_PATTERNS = {
    "typescript": re.compile(
        r"\bexport\s+const\s+AFD_CONTRACT_VERSION\b[^=]*=\s*(['\"])([^'\"\n]*)\1"
    ),
    "rust": re.compile(r"\bpub\s+const\s+CONTRACT_VERSION\s*:[^=]*=\s*(\")([^\"\n]*)\""),
    "cpp": re.compile(r"\bconstexpr\b[^;=]*\bcontract_version\s*=\s*(\")([^\"\n]*)\""),
}


def _python_contract_version(content: str) -> str | None:
    """The string assigned to a module-level ``CONTRACT_VERSION``, if any."""
    try:
        tree = ast.parse(content)
    except SyntaxError:
        return None
    for stmt in tree.body:
        if isinstance(stmt, ast.Assign):
            targets, value = stmt.targets, stmt.value
        elif isinstance(stmt, ast.AnnAssign) and stmt.value is not None:
            targets, value = [stmt.target], stmt.value
        else:
            continue
        if any(isinstance(t, ast.Name) and t.id == "CONTRACT_VERSION" for t in targets) and (
            isinstance(value, ast.Constant) and isinstance(value.value, str)
        ):
            return value.value
    return None


def read_contract_version(language: str, content: str) -> str | None:
    """The contract version ``content`` (a source file of ``language``) declares, if any.

    Comments are ignored, so a commented-out declaration does not count.
    """
    if language == "python":
        return _python_contract_version(content)
    code = _strip_comments(content, rust=language == "rust")
    m = _CONTRACT_VERSION_PATTERNS[language].search(code)
    return m.group(2) if m else None


def check_contract_version(root: Path) -> dict:
    """Check that every language declares the contract version in ``spec/VERSION``.

    A missing or empty ``spec/VERSION``, a language whose constant is not found, and a
    language whose constant differs each count as one gap.
    """
    report: dict = {
        "spec_file": CONTRACT_VERSION_FILE.as_posix(),
        "expected": None,
        "sources": {lang: path.as_posix() for lang, path in CONTRACT_VERSION_SOURCES.items()},
        "versions": {},
        "missing": [],
        "mismatched": [],
        "gaps": 0,
    }
    spec_file = root / CONTRACT_VERSION_FILE
    expected = spec_file.read_text(encoding="utf-8").strip() if spec_file.is_file() else ""
    if expected:
        report["expected"] = expected
    else:
        report["missing_spec_version"] = True

    for lang, relative in CONTRACT_VERSION_SOURCES.items():
        source = root / relative
        version = (
            read_contract_version(lang, source.read_text(encoding="utf-8"))
            if source.is_file()
            else None
        )
        report["versions"][lang] = version
        if version is None:
            report["missing"].append(lang)
        elif expected and version != expected:
            report["mismatched"].append(lang)

    report["gaps"] = (0 if expected else 1) + len(report["missing"]) + len(report["mismatched"])
    return report


# ─── Diffing ─────────────────────────────────────────────────────────────────


def _diff_exports(
    ts: list[ExportEntry],
    py: list[ExportEntry],
    rs: list[ExportEntry],
    cpp: list[ExportEntry] | None = None,
) -> ParityReport:
    """Compare normalized export sets across languages."""
    cpp = cpp or []
    report = ParityReport(typescript=ts, python=py, rust=rs, cpp=cpp)

    ts_names = {e.normalized for e in ts}
    py_names = {e.normalized for e in py}
    rs_names = {e.normalized for e in rs}
    cpp_names = {e.normalized for e in cpp}

    # Filter out TS-only platform utilities
    ts_core = {n for n in ts_names if n not in _TS_ONLY_NAMES}

    # Missing from each language (relative to TS as source of truth)
    report.missing_from_python = sorted(ts_core - py_names)
    report.missing_from_rust = sorted(ts_core - rs_names)
    report.missing_from_cpp = sorted(ts_core - cpp_names) if cpp else []
    report.missing_from_typescript = sorted((py_names | rs_names | cpp_names) - ts_names)

    # Extra in each language (not in TS core)
    report.extra_in_python = sorted(py_names - ts_core)
    report.extra_in_rust = sorted(rs_names - ts_core)
    report.extra_in_cpp = sorted(cpp_names - ts_core)
    report.extra_in_typescript = sorted(ts_names - ts_core - py_names - rs_names - cpp_names)

    return report


# ─── Command ─────────────────────────────────────────────────────────────────


async def alfred_parity(path: str | None = None) -> CommandResult[dict]:
    """Check cross-language API surface, fixtures, vectors and contract-version parity.

    Parses public exports from each language's entry point (TS, Python, Rust,
    C++), normalizes naming conventions (camelCase → snake_case), and reports
    gaps. Also checks that every golden fixture in ``spec/wire`` is
    round-tripped by the TypeScript, Python, Rust and C++ test suites, and that
    every behavior vector in ``spec/vectors`` is loaded by a test in all four
    languages, and that each language's contract version constant equals
    ``spec/VERSION``.

    Args:
        path: Root of the AFD repo. Defaults to current working directory.

    Returns:
        CommandResult with gap report per language. ``total_gaps`` is
        ``name_gaps`` plus ``wire_fixtures.gaps``, ``vectors.gaps`` and
        ``contract_version.gaps``.
    """
    root = Path(path) if path else Path(".")

    ts_file = root / "packages" / "core" / "src" / "index.ts"
    py_file = root / "python" / "src" / "afd" / "__init__.py"
    rs_file = root / "packages" / "rust" / "src" / "lib.rs"
    cpp_file = root / "packages" / "cpp" / "include" / "afd" / "afd.hpp"

    missing_files = [str(f) for f in (ts_file, py_file, rs_file, cpp_file) if not f.exists()]
    if missing_files:
        return error(
            "NOT_FOUND",
            f"Export files not found: {', '.join(missing_files)}",
            suggestion="Run from the AFD repo root, or pass --path /path/to/afd",
        )

    ts_exports = parse_typescript_exports(ts_file.read_text(encoding="utf-8"), ts_file.parent)
    py_exports = parse_python_exports(py_file.read_text(encoding="utf-8"))
    rs_exports = parse_rust_exports(rs_file.read_text(encoding="utf-8"), rs_file.parent)
    # Includes are "afd/<name>.hpp", relative to packages/cpp/include.
    cpp_exports = parse_cpp_exports(cpp_file.read_text(encoding="utf-8"), cpp_file.parent.parent)

    report = _diff_exports(ts_exports, py_exports, rs_exports, cpp_exports)
    wire = check_wire_fixtures(root)
    vectors = check_vectors(root)
    contract = check_contract_version(root)

    name_gaps = (
        len(report.missing_from_python)
        + len(report.missing_from_rust)
        + len(report.missing_from_cpp)
        + len(report.missing_from_typescript)
    )
    total_gaps = name_gaps + wire["gaps"] + vectors["gaps"] + contract["gaps"]
    total_checks = max(
        len(ts_exports)
        + len(wire["fixtures"]) * len(WIRE_ROUND_TRIP_TESTS)
        + len(vectors["fixtures"]) * len(VECTOR_TEST_GLOBS)
        + len(CONTRACT_VERSION_SOURCES),
        1,
    )
    confidence = max(0.0, 1.0 - (total_gaps / total_checks))
    contract_problems = [
        f"{lang} {contract['versions'][lang] or 'missing'}"
        for lang in contract["missing"] + contract["mismatched"]
    ]
    if not contract["expected"]:
        contract_problems.insert(0, f"{contract['spec_file']} missing")
    contract_summary = f"Contract version {contract['expected'] or '(none)'}: " + (
        ", ".join(contract_problems) or "all four languages match"
    )

    return success(
        data={
            "counts": {
                "typescript": len(ts_exports),
                "python": len(py_exports),
                "rust": len(rs_exports),
                "cpp": len(cpp_exports),
            },
            "missing_from_python": report.missing_from_python,
            "missing_from_rust": report.missing_from_rust,
            "missing_from_cpp": report.missing_from_cpp,
            "missing_from_typescript": report.missing_from_typescript,
            "extra_in_python": report.extra_in_python,
            "extra_in_rust": report.extra_in_rust,
            "extra_in_cpp": report.extra_in_cpp,
            "extra_in_typescript": report.extra_in_typescript,
            "name_gaps": name_gaps,
            "wire_fixtures": wire,
            "vectors": vectors,
            "contract_version": contract,
            "total_gaps": total_gaps,
        },
        confidence=confidence,
        reasoning=(
            f"Parsed {len(ts_exports)} TS, {len(py_exports)} Python, {len(rs_exports)} Rust, "
            f"{len(cpp_exports)} C++ exports: {name_gaps} name gaps. Checked {len(wire['fixtures'])} wire fixtures "
            f"against {len(WIRE_ROUND_TRIP_TESTS)} round-trip suites: {wire['gaps']} gaps. "
            f"Checked {len(vectors['fixtures'])} behavior vectors across {len(VECTOR_TEST_GLOBS)} languages: "
            f"{vectors['gaps']} gaps. "
            f"{contract_summary}."
        ),
    )
