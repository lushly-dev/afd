"""alfred_error_contracts — Verify command handlers only return declared error codes.

Provenance: Re-derived under MIT from Lushly's ``scripts/check-command-error-contracts.mjs``
per owner decision (2026-11-16, see issue #2833).

Scans TypeScript (``defineCommand`` / ``defineCommandWithSchema``) and Python
(``@server.command`` / ``define_command``) command definitions that declare an
``errors`` list, extracts error codes returned by each handler (including through
file-local and repo-local imported helper functions, while ignoring ``success(...)``
payloads and non-AFD calls such as ``logger.error(...)``), and flags any returned
code omitted from the command's declared ``errors`` plus AFD's universal framework codes.
"""

from __future__ import annotations

import ast
import os
import re
from collections.abc import Iterator
from dataclasses import dataclass, field
from pathlib import Path

from afd.core.result import CommandResult, error, success

from alfred.commands._error_contracts_ts import (
    _TsSymbols,
)
from alfred.commands._error_contracts_ts import (
    parse_ts_error_contracts as parse_ts_error_contracts,
)
from alfred.commands.result_guards import (
    _is_within_boundary,
    is_js_test_file,
    is_py_test_file,
)
from alfred.linter import AFDLinter

RULE_ID = "undeclared-error-code"

UNIVERSAL_FRAMEWORK_CODES: frozenset[str] = frozenset(
    {
        "VALIDATION_ERROR",
        "INTERNAL_ERROR",
        "COMMAND_EXECUTION_ERROR",
    }
)

_TS_EXTENSIONS = {".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"}
_UPPER_CODE_RE = re.compile(r"^[A-Z][A-Z0-9_]+$")
_PY_BUILTIN_FACTORIES: dict[str, str] = {
    "not_found_error": "NOT_FOUND",
    "validation_error": "VALIDATION_ERROR",
    "rate_limit_error": "RATE_LIMITED",
    "timeout_error": "TIMEOUT",
    "internal_error": "INTERNAL_ERROR",
}

_ACTIONABLE_SUGGESTION = (
    "Add each returned error code to the command's declared `errors` list, or return "
    "an already-declared error code (universal framework codes such as VALIDATION_ERROR, "
    "INTERNAL_ERROR, and COMMAND_EXECUTION_ERROR are allowed automatically)."
)


@dataclass(frozen=True)
class ErrorContractViolation:
    """An error code returned by a handler that is missing from its ``errors`` contract."""

    command: str
    code: str
    file: str
    line: int
    declared: list[str]
    rule: str = RULE_ID
    message: str = ""
    suggestion: str = ""
    helper: str | None = None

    def to_dict(self) -> dict[str, object]:
        payload: dict[str, object] = {
            "command": self.command,
            "code": self.code,
            "file": self.file,
            "line": self.line,
            "declared": self.declared,
            "rule": self.rule,
            "message": self.message,
            "suggestion": self.suggestion,
        }
        if self.helper is not None:
            payload["helper"] = self.helper
        return payload


@dataclass(frozen=True)
class ReturnedError:
    """A single error code observed in a handler or helper."""

    code: str
    line: int
    helper: str | None = None


@dataclass
class CommandContract:
    """A parsed command definition with an explicit ``errors`` contract."""

    name: str
    file: str
    line: int
    language: str
    declared: list[str]
    framework_codes: set[str]
    returned: list[ReturnedError] = field(default_factory=list)


# ─── File discovery & containment ────────────────────────────────────────────


def _iter_command_files(root: Path, boundary_resolved: Path) -> Iterator[Path]:
    """Yield contained non-test TS/JS and Python files under ``root``."""
    if root.is_file():
        if (root.suffix.lower() in _TS_EXTENSIONS or root.suffix.lower() == ".py") and (
            _is_within_boundary(root, boundary_resolved)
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
            if is_js_test_file(candidate) or is_py_test_file(candidate):
                continue
            suffix = candidate.suffix.lower()
            if suffix not in _TS_EXTENSIONS and suffix != ".py":
                continue
            if candidate.is_symlink() and not _is_within_boundary(candidate, boundary_resolved):
                continue
            yield candidate


def _read(path: Path) -> tuple[str | None, str | None]:
    try:
        return path.read_text(encoding="utf-8", errors="ignore"), None
    except OSError as exc:
        return None, str(exc)


# ─── Python AST scanning ─────────────────────────────────────────────────────


def _is_py_command_factory(func: ast.expr) -> bool:
    if isinstance(func, ast.Name):
        return func.id == "define_command"
    if isinstance(func, ast.Attribute):
        return func.attr in {"command", "define_command"}
    return False


def _py_str_const(node: ast.expr | None) -> str | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    return None


@dataclass
class _PyHelper:
    node: ast.FunctionDef | ast.AsyncFunctionDef
    owner_symbols: _PySymbols


@dataclass
class _PySymbols:
    string_consts: dict[str, str] = field(default_factory=dict)
    list_consts: dict[str, list[str]] = field(default_factory=dict)
    class_consts: dict[tuple[str, str], str] = field(default_factory=dict)
    helpers: dict[str, _PyHelper] = field(default_factory=dict)
    afd_module_aliases: set[str] = field(default_factory=set)


def _resolve_py_code_node(
    node: ast.expr | None,
    symbols: _PySymbols,
    param_bindings: dict[str, str] | None = None,
) -> str | None:
    if node is None:
        return None
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.Name):
        if param_bindings and node.id in param_bindings:
            return param_bindings[node.id]
        if node.id in symbols.string_consts:
            return symbols.string_consts[node.id]
        if _UPPER_CODE_RE.match(node.id):
            return node.id
        return None
    if isinstance(node, ast.Attribute):
        if isinstance(node.value, ast.Name) and (node.value.id, node.attr) in symbols.class_consts:
            return symbols.class_consts[(node.value.id, node.attr)]
        if _UPPER_CODE_RE.match(node.attr):
            return node.attr
    return None


def _parse_py_errors_arg(node: ast.expr | None, symbols: _PySymbols) -> list[str] | None:
    if isinstance(node, ast.Name) and node.id in symbols.list_consts:
        return list(symbols.list_consts[node.id])
    if not isinstance(node, (ast.List, ast.Tuple, ast.Set)):
        return None
    codes: list[str] = []
    for elt in node.elts:
        if isinstance(elt, ast.Starred):
            if isinstance(elt.value, ast.Name) and elt.value.id in symbols.list_consts:
                codes.extend(symbols.list_consts[elt.value.id])
            continue
        resolved = _resolve_py_code_node(elt, symbols)
        if resolved is not None:
            codes.append(resolved)
    return codes


def _collect_py_symbols(tree: ast.Module) -> _PySymbols:
    symbols = _PySymbols()
    for node in tree.body:
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name == "afd" or alias.name.startswith("afd."):
                    symbols.afd_module_aliases.add(alias.asname or alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            if mod == "afd" or mod.startswith("afd."):
                for alias in node.names:
                    if alias.name in {"core", "result", "errors"}:
                        symbols.afd_module_aliases.add(alias.asname or alias.name)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            symbols.helpers[node.name] = _PyHelper(node=node, owner_symbols=symbols)
        elif isinstance(node, ast.ClassDef):
            for item in node.body:
                if isinstance(item, ast.Assign) and len(item.targets) == 1:
                    target = item.targets[0]
                    val = _py_str_const(item.value)
                    if isinstance(target, ast.Name) and val is not None:
                        symbols.class_consts[(node.name, target.id)] = val
        elif (
            isinstance(node, ast.Assign)
            and len(node.targets) == 1
            and isinstance(node.targets[0], ast.Name)
        ):
            name = node.targets[0].id
            str_val = _py_str_const(node.value)
            if str_val is not None:
                symbols.string_consts[name] = str_val
            elif isinstance(node.value, (ast.List, ast.Tuple, ast.Set)):
                parsed = _parse_py_errors_arg(node.value, symbols)
                if parsed is not None:
                    symbols.list_consts[name] = parsed
        elif (
            isinstance(node, ast.AnnAssign)
            and isinstance(node.target, ast.Name)
            and node.value is not None
        ):
            name = node.target.id
            str_val = _py_str_const(node.value)
            if str_val is not None:
                symbols.string_consts[name] = str_val
    return symbols


def _resolve_relative_py_module(
    source_file: Path, level: int, module: str | None, boundary_resolved: Path
) -> Path | None:
    """Resolve a repo-local relative Python import within ``boundary_resolved``."""
    if level <= 0:
        return None
    base = source_file.parent
    for _ in range(level - 1):
        base = base.parent
    if module:
        for part in module.split("."):
            base = base / part
    candidates = [base.with_suffix(".py"), base / "__init__.py"]
    for candidate in candidates:
        try:
            resolved = candidate.resolve(strict=True)
        except OSError:
            continue
        if resolved.is_file() and resolved.is_relative_to(boundary_resolved):
            return resolved
    return None


def _load_imported_py_symbols(
    tree: ast.Module,
    file_path: Path,
    boundary_resolved: Path,
    symbols: _PySymbols,
    module_cache: dict[Path, _PySymbols],
    loading: set[Path],
) -> None:
    """Merge helpers/constants imported via relative Python imports into ``symbols``."""
    for node in tree.body:
        if not isinstance(node, ast.ImportFrom) or node.level <= 0:
            continue
        target = _resolve_relative_py_module(file_path, node.level, node.module, boundary_resolved)
        if target is None or target in loading:
            continue
        target_symbols = module_cache.get(target)
        if target_symbols is None:
            raw, _ = _read(target)
            if raw is None:
                continue
            try:
                target_tree = ast.parse(raw)
            except (SyntaxError, ValueError):
                continue
            target_symbols = _collect_py_symbols(target_tree)
            loading.add(target)
            try:
                _load_imported_py_symbols(
                    target_tree, target, boundary_resolved, target_symbols, module_cache, loading
                )
            finally:
                loading.discard(target)
            module_cache[target] = target_symbols

        for alias in node.names:
            orig = alias.name
            local = alias.asname or orig
            if orig in target_symbols.helpers and local not in symbols.helpers:
                symbols.helpers[local] = target_symbols.helpers[orig]
            if orig in target_symbols.string_consts and local not in symbols.string_consts:
                symbols.string_consts[local] = target_symbols.string_consts[orig]
            if orig in target_symbols.list_consts and local not in symbols.list_consts:
                symbols.list_consts[local] = target_symbols.list_consts[orig]
            for (cls_name, attr), val in target_symbols.class_consts.items():
                if cls_name == orig and (local, attr) not in symbols.class_consts:
                    symbols.class_consts[(local, attr)] = val


def _py_afd_call_name(call: ast.Call, symbols: _PySymbols) -> str | None:
    """Return the AFD error/result function name if ``call`` invokes an AFD constructor.

    Matches bare names (``error(...)``, ``failure(...)``, ``CommandError(...)``) or
    attributes on an imported AFD module alias (``afd.error(...)``), never arbitrary
    method calls like ``logger.error(...)`` or ``self.error(...)``.
    """
    if isinstance(call.func, ast.Name):
        return call.func.id
    if isinstance(call.func, ast.Attribute):
        # Walk receiver chain root (e.g. `afd.core.result.error` -> root `afd`).
        root: ast.expr = call.func.value
        while isinstance(root, ast.Attribute):
            root = root.value
        if isinstance(root, ast.Name) and root.id in symbols.afd_module_aliases:
            return call.func.attr
    return None


def _py_arg_value(call: ast.Call, pos: int, *kw_names: str) -> ast.expr | None:
    for kw in call.keywords:
        if kw.arg in kw_names:
            return kw.value
    if pos < len(call.args):
        return call.args[pos]
    return None


def _py_func_params(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> list[str]:
    return [arg.arg for arg in (*fn.args.posonlyargs, *fn.args.args)]


def _collect_py_errors(
    node: ast.AST,
    symbols: _PySymbols,
    local_helpers: dict[str, _PyHelper],
    param_bindings: dict[str, str] | None = None,
    visited: set[tuple[str, tuple[tuple[str, str], ...]]] | None = None,
    caller_line: int | None = None,
    helper_name: str | None = None,
) -> list[ReturnedError]:
    """Walk a Python handler/helper AST collecting returned error codes."""
    if visited is None:
        visited = set()

    found: list[ReturnedError] = []

    scoped_helpers = dict(local_helpers)
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
        for stmt in node.body:
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                scoped_helpers[stmt.name] = _PyHelper(node=stmt, owner_symbols=symbols)

    def visit(cur: ast.AST) -> None:
        if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            return
        if isinstance(cur, ast.Call):
            fn_name = _py_afd_call_name(cur, symbols)
            if fn_name == "success":
                return

            line = caller_line if caller_line is not None else cur.lineno

            if fn_name in _PY_BUILTIN_FACTORIES:
                found.append(ReturnedError(_PY_BUILTIN_FACTORIES[fn_name], line, helper_name))
                return

            if fn_name in {"error", "create_error", "CommandError"}:
                code_node = _py_arg_value(cur, 0, "code")
                resolved = _resolve_py_code_node(code_node, symbols, param_bindings)
                if resolved is not None:
                    found.append(ReturnedError(resolved, line, helper_name))
                return

            if fn_name == "failure":
                code_node = _py_arg_value(cur, 0, "err", "error", "code")
                if isinstance(code_node, ast.Call):
                    visit(code_node)
                    return
                if isinstance(code_node, ast.Dict):
                    for k, v in zip(code_node.keys, code_node.values, strict=False):
                        if _py_str_const(k) == "code":
                            resolved = _resolve_py_code_node(v, symbols, param_bindings)
                            if resolved is not None:
                                found.append(ReturnedError(resolved, line, helper_name))
                    return
                resolved = _resolve_py_code_node(code_node, symbols, param_bindings)
                if resolved is not None:
                    found.append(ReturnedError(resolved, line, helper_name))
                return

            if isinstance(cur.func, ast.Name) and cur.func.id in scoped_helpers:
                helper = scoped_helpers[cur.func.id]
                target_fn = helper.node
                next_bindings: dict[str, str] = {}
                param_names = _py_func_params(target_fn)
                for idx, arg_node in enumerate(cur.args):
                    if idx < len(param_names):
                        resolved = _resolve_py_code_node(arg_node, symbols, param_bindings)
                        if resolved is not None:
                            next_bindings[param_names[idx]] = resolved
                for kw in cur.keywords:
                    if kw.arg:
                        resolved = _resolve_py_code_node(kw.value, symbols, param_bindings)
                        if resolved is not None:
                            next_bindings[kw.arg] = resolved

                visit_key = (target_fn.name, tuple(sorted(next_bindings.items())))
                if visit_key not in visited:
                    visited.add(visit_key)
                    target_syms = helper.owner_symbols
                    target_helpers = (
                        target_syms.helpers if target_syms is not symbols else scoped_helpers
                    )
                    found.extend(
                        _collect_py_errors(
                            target_fn,
                            target_syms,
                            target_helpers,
                            next_bindings or None,
                            visited,
                            caller_line=line,
                            helper_name=helper_name or target_fn.name,
                        )
                    )
                for child in ast.iter_child_nodes(cur):
                    visit(child)
                return

        for child in ast.iter_child_nodes(cur):
            visit(child)

    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
        for stmt in node.body:
            visit(stmt)
    elif isinstance(node, ast.Lambda):
        visit(node.body)
    else:
        visit(node)

    return found


def _py_kwarg_active(node: ast.expr | None, inactive: set[str]) -> bool:
    if node is None:
        return False
    if isinstance(node, ast.Constant):
        if node.value is None or node.value is False:
            return False
        if isinstance(node.value, str) and node.value in inactive:
            return False
    return True


def parse_py_error_contracts(
    content: str,
    file: str = "",
    *,
    boundary: Path | None = None,
    module_cache: dict[Path, _PySymbols] | None = None,
    parse_errors: list[dict[str, object]] | None = None,
) -> list[CommandContract]:
    """Parse Python ``@server.command(...)`` and ``define_command(...)`` error contracts."""
    try:
        tree = ast.parse(content)
    except (SyntaxError, ValueError) as exc:
        if parse_errors is not None:
            parse_errors.append({"file": file, "kind": "parse_error", "error": str(exc)})
        return []

    symbols = _collect_py_symbols(tree)
    if file:
        file_path = Path(file)
        if file_path.exists():
            resolved_file = file_path.resolve()
            resolved_boundary = (boundary or resolved_file.parent).resolve()
            cache = module_cache if module_cache is not None else {}
            _load_imported_py_symbols(
                tree, resolved_file, resolved_boundary, symbols, cache, loading={resolved_file}
            )

    contracts: list[CommandContract] = []
    seen_calls: set[int] = set()

    def build_contract(
        call: ast.Call,
        handler_node: ast.AST | None,
        local_helpers: dict[str, _PyHelper],
    ) -> None:
        if id(call) in seen_calls:
            return
        seen_calls.add(id(call))

        keywords = {kw.arg: kw.value for kw in call.keywords if kw.arg}
        if "errors" not in keywords:
            return
        declared = _parse_py_errors_arg(keywords["errors"], symbols)
        if declared is None:
            return

        name = _py_str_const(keywords.get("name")) or _py_str_const(
            call.args[0] if call.args else None
        )
        if name is None:
            return

        handler_symbols = symbols
        handler_helpers = local_helpers
        handler_caller_line: int | None = None
        handler_helper_name: str | None = None
        if handler_node is None and "handler" in keywords:
            h_arg = keywords["handler"]
            if isinstance(h_arg, ast.Name):
                found_helper = local_helpers.get(h_arg.id) or symbols.helpers.get(h_arg.id)
                if found_helper is not None:
                    handler_node = found_helper.node
                    if found_helper.owner_symbols is not symbols:
                        handler_symbols = found_helper.owner_symbols
                        handler_helpers = found_helper.owner_symbols.helpers
                        handler_caller_line = call.lineno
                        handler_helper_name = h_arg.id
            elif isinstance(h_arg, ast.Lambda):
                handler_node = h_arg

        framework_codes = set(UNIVERSAL_FRAMEWORK_CODES)
        if _py_kwarg_active(keywords.get("approval"), {"not-required", "none"}):
            framework_codes.update({"APPROVAL_REQUIRED", "APPROVAL_UNAVAILABLE"})
        if _py_kwarg_active(keywords.get("confirmation_mode"), {"none"}) or _py_kwarg_active(
            keywords.get("confirm_prompt"), set()
        ):
            framework_codes.update({"CONFIRMATION_REQUIRED", "CONFIRMATION_DECLINED"})
        if _py_kwarg_active(keywords.get("output_schema"), set()) or _py_kwarg_active(
            keywords.get("output_json_schema"), set()
        ):
            framework_codes.add("OUTPUT_VALIDATION_ERROR")
        if _py_kwarg_active(keywords.get("output_budget"), set()):
            framework_codes.add("OUTPUT_BUDGET_EXCEEDED")
        if _py_str_const(keywords.get("idempotency")) == "keyed":
            framework_codes.update(
                {"IDEMPOTENCY_KEY_REUSED", "IDEMPOTENCY_IN_PROGRESS", "OUTCOME_UNKNOWN"}
            )

        returned: list[ReturnedError] = []
        if handler_node is not None:
            returned = _collect_py_errors(
                handler_node,
                handler_symbols,
                handler_helpers,
                caller_line=handler_caller_line,
                helper_name=handler_helper_name,
            )

        contracts.append(
            CommandContract(
                name=name,
                file=file,
                line=call.lineno,
                language="python",
                declared=declared,
                framework_codes=framework_codes,
                returned=returned,
            )
        )

    def walk_scope(
        stmts: list[ast.stmt],
        parent_helpers: dict[str, _PyHelper],
    ) -> None:
        scope_helpers = dict(parent_helpers)
        for stmt in stmts:
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                scope_helpers[stmt.name] = _PyHelper(node=stmt, owner_symbols=symbols)

        for stmt in stmts:
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                for dec in stmt.decorator_list:
                    if isinstance(dec, ast.Call) and _is_py_command_factory(dec.func):
                        build_contract(dec, stmt, scope_helpers)
                walk_scope(stmt.body, scope_helpers)
            elif isinstance(stmt, ast.ClassDef):
                walk_scope(stmt.body, scope_helpers)
            else:
                for sub in ast.walk(stmt):
                    if (
                        isinstance(sub, ast.Call)
                        and isinstance(sub.func, (ast.Name, ast.Attribute))
                        and getattr(sub.func, "id", getattr(sub.func, "attr", None))
                        == "define_command"
                    ):
                        build_contract(sub, None, scope_helpers)

    walk_scope(tree.body, symbols.helpers)
    contracts.sort(key=lambda c: c.line)
    return contracts


# ─── Contract validation, verdict & command ──────────────────────────────────


def validate_contracts(contracts: list[CommandContract]) -> list[ErrorContractViolation]:
    """Compare each command's returned error codes against its declared + framework codes."""
    violations: list[ErrorContractViolation] = []
    for contract in contracts:
        allowed = set(contract.declared) | contract.framework_codes
        seen_codes: set[str] = set()
        for returned in contract.returned:
            if returned.code in allowed or returned.code in seen_codes:
                continue
            seen_codes.add(returned.code)
            via = f" (via helper `{returned.helper}`)" if returned.helper else ""
            violations.append(
                ErrorContractViolation(
                    command=contract.name,
                    code=returned.code,
                    file=contract.file,
                    line=returned.line,
                    declared=list(contract.declared),
                    message=(
                        f"Command '{contract.name}' returns undeclared error code "
                        f"'{returned.code}'{via}"
                    ),
                    suggestion=(
                        f"Add '{returned.code}' to the `errors` list of command "
                        f"'{contract.name}', or return one of its declared codes"
                    ),
                    helper=returned.helper,
                )
            )
    return violations


def compute_error_contracts_verdict(
    *, commands_checked: int, violation_count: int, scan_error_count: int
) -> str:
    """Compute a Botcore quality verdict for error-contract scan counts."""
    if violation_count > 0:
        return "failed"
    if scan_error_count > 0 or commands_checked == 0:
        return "unavailable"
    return "passed"


def error_contracts_suggestion(verdict: str, scan_error_count: int) -> str | None:
    """Return the actionable suggestion matching an aggregated error-contracts verdict."""
    if verdict == "failed":
        return _ACTIONABLE_SUGGESTION
    if verdict == "unavailable":
        if scan_error_count > 0:
            return "Fix unreadable or unparseable source files before treating error-contracts as passed."
        return "Select a target containing commands with declared `errors` lists; an empty scan cannot pass."
    return None


async def alfred_error_contracts(
    path: str | None = None, *, boundary: Path | None = None
) -> CommandResult[dict]:
    """Verify command handlers only return error codes declared in their ``errors`` list.

    Scans TypeScript (``defineCommand`` / ``defineCommandWithSchema``) and Python
    (``@server.command`` / ``define_command``) command definitions that declare an
    ``errors`` list. Universal framework codes (``VALIDATION_ERROR``,
    ``INTERNAL_ERROR``, ``COMMAND_EXECUTION_ERROR``) and option-implied framework
    codes (``APPROVAL_REQUIRED`` when ``approval`` is active,
    ``OUTPUT_VALIDATION_ERROR`` when an output schema is declared, etc.) are
    permitted automatically.

    Args:
        path: Directory (or single source file) to scan. Defaults to current directory.
        boundary: Optional containment root; defaults to the target directory or file's parent.

    Returns:
        CommandResult containing ``verdict``, ``passed``, ``commands_checked``,
        ``typescript_commands``, ``python_commands``, ``violation_count``,
        ``violations``, ``scan_error_count``, ``scan_errors``, and an actionable
        ``suggestion`` when failing.
    """
    target = Path(path) if path else Path(".")
    if not target.exists():
        return error(
            "NOT_FOUND",
            f"Directory '{target}' not found",
            suggestion=f"Check the path exists: {target.resolve()}",
        )

    if boundary is None:
        boundary = target.parent if target.is_file() else target
    boundary_resolved = boundary.resolve()
    contracts: list[CommandContract] = []
    scan_errors: list[dict[str, object]] = []
    ts_module_cache: dict[Path, tuple[str, _TsSymbols]] = {}
    py_module_cache: dict[Path, _PySymbols] = {}

    for source_file in _iter_command_files(target, boundary_resolved):
        content, read_err = _read(source_file)
        file_str = str(source_file)
        if content is None:
            scan_errors.append({"file": file_str, "kind": "read_error", "error": read_err or ""})
            continue
        if source_file.suffix.lower() == ".py":
            if "errors" in content and "command" in content:
                contracts.extend(
                    parse_py_error_contracts(
                        content,
                        file_str,
                        boundary=boundary_resolved,
                        module_cache=py_module_cache,
                        parse_errors=scan_errors,
                    )
                )
        else:
            if "errors" in content and "defineCommand" in content:
                contracts.extend(
                    parse_ts_error_contracts(
                        content,
                        file_str,
                        boundary=boundary_resolved,
                        module_cache=ts_module_cache,
                    )
                )

    violations = validate_contracts(contracts)
    ts_count = sum(1 for c in contracts if c.language == "typescript")
    py_count = sum(1 for c in contracts if c.language == "python")
    verdict = compute_error_contracts_verdict(
        commands_checked=len(contracts),
        violation_count=len(violations),
        scan_error_count=len(scan_errors),
    )
    passed = verdict == "passed"

    data: dict[str, object] = {
        "verdict": verdict,
        "passed": passed,
        "commands_checked": len(contracts),
        "typescript_commands": ts_count,
        "python_commands": py_count,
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
                "Fix unreadable or unparseable source files before treating error-contracts as passed."
            )
        else:
            data["suggestion"] = (
                "Select a target containing commands with declared `errors` lists; an empty scan cannot pass."
            )

    return success(
        data=data,
        confidence=1.0,
        reasoning=(
            f"Checked {len(contracts)} command error contracts "
            f"({ts_count} TS, {py_count} Python): {len(violations)} violation(s), "
            f"{len(scan_errors)} scan error(s) ({verdict})"
        ),
        suggestions=[str(data["suggestion"])] if "suggestion" in data else None,
    )
