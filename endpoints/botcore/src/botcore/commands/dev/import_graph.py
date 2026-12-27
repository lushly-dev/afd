"""Python import scanning for the circular-imports, unused-deps and dep-graph commands."""

from __future__ import annotations

import ast
import os
from collections import defaultdict
from pathlib import Path

from botcore.utils.walk import DEFAULT_SKIP_DIRS, walk_files


def _resolve_from_import(
    module_name: str,
    is_package: bool,
    node: ast.ImportFrom,
) -> tuple[list[str], list[str], list[tuple[str, str]]]:
    """Resolve an ``ImportFrom`` node into (direct_targets, candidate_submodules, bare_relative).

    ``direct_targets`` are definitely module targets (absolute or relative named
    modules). ``candidate_submodules`` are ``target.alias`` paths kept only when
    present in the scanned module set. ``bare_relative`` holds ``(base_pkg,
    candidate_submodule)`` pairs from ``from . import NAME``: if
    ``candidate_submodule`` is a scanned module it is targeted directly,
    otherwise the import references an attribute in ``base_pkg/__init__.py`` and
    targets ``base_pkg``.
    """
    direct: list[str] = []
    candidates: list[str] = []
    bare_relative: list[tuple[str, str]] = []

    if node.level == 0:
        if not node.module:
            return direct, candidates, bare_relative
        if node.module != module_name:
            direct.append(node.module)
        for alias in node.names:
            if alias.name != "*":
                sub = f"{node.module}.{alias.name}"
                if sub != module_name:
                    candidates.append(sub)
        return direct, candidates, bare_relative

    if is_package:
        pkg_parts = [] if module_name == "__init__" else module_name.split(".")
    else:
        pkg_parts = module_name.split(".")[:-1]

    up = node.level - 1
    if up > len(pkg_parts):
        return direct, candidates, bare_relative
    base_parts = pkg_parts[: len(pkg_parts) - up]
    base_pkg = ".".join(base_parts)

    if node.module:
        target = ".".join([*base_parts, node.module])
        if target and target != module_name:
            direct.append(target)
        for alias in node.names:
            if alias.name != "*":
                sub = f"{target}.{alias.name}" if target else alias.name
                if sub != module_name:
                    candidates.append(sub)
    else:
        for alias in node.names:
            if alias.name == "*":
                if base_pkg and base_pkg != module_name:
                    direct.append(base_pkg)
                continue
            target = ".".join([*base_parts, alias.name])
            bare_relative.append((base_pkg, target))

    return direct, candidates, bare_relative


def _collect_python_imports(
    scan_path: Path,
) -> tuple[set[str], dict[str, set[str]]]:
    """Parse Python files under *scan_path* and return (modules, imports).

    Skips imports inside ``if TYPE_CHECKING:`` blocks and function/method
    bodies since those are not runtime circular-import risks.
    """
    all_modules: set[str] = set()
    imports: dict[str, set[str]] = defaultdict(set)
    candidate_submodules: dict[str, set[str]] = defaultdict(set)
    bare_relatives: dict[str, list[tuple[str, str]]] = defaultdict(list)

    for py_file in walk_files(
        scan_path,
        skip_dirs=DEFAULT_SKIP_DIRS,
        suffixes=(".py",),
        case_insensitive=os.name == "nt",
    ):
        try:
            content = py_file.read_text(encoding="utf-8")
            tree = ast.parse(content)
        except Exception:
            continue
        try:
            rel_path = py_file.relative_to(scan_path)
            is_package = rel_path.name == "__init__.py"
            module_name = str(rel_path.with_suffix("")).replace("/", ".").replace("\\", ".")
            if module_name.endswith(".__init__"):
                module_name = module_name[:-9]
        except ValueError:
            continue

        all_modules.add(module_name)
        for node in _top_level_imports(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    if alias.name != module_name:
                        imports[module_name].add(alias.name)
            elif isinstance(node, ast.ImportFrom):
                direct, candidates, bare_rel = _resolve_from_import(module_name, is_package, node)
                imports[module_name].update(direct)
                candidate_submodules[module_name].update(candidates)
                bare_relatives[module_name].extend(bare_rel)

    for mod, mod_candidates in candidate_submodules.items():
        for sub in mod_candidates:
            if sub in all_modules:
                imports[mod].add(sub)

    for mod, rel_pairs in bare_relatives.items():
        for base_pkg, target in rel_pairs:
            if target in all_modules:
                if target != mod:
                    imports[mod].add(target)
            elif base_pkg and base_pkg != mod:
                imports[mod].add(base_pkg)

    return all_modules, imports


def _top_level_imports(tree: ast.Module) -> list[ast.stmt]:
    """Return module-level import nodes, excluding TYPE_CHECKING blocks."""
    result: list[ast.stmt] = []
    for node in tree.body:
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            result.append(node)
        elif isinstance(node, ast.If) and _is_type_checking_guard(node):
            continue  # skip TYPE_CHECKING block entirely
    return result


def _is_type_checking_guard(node: ast.If) -> bool:
    """Return True when the if-test is ``TYPE_CHECKING`` or similar."""
    test = node.test
    if isinstance(test, ast.Name) and test.id == "TYPE_CHECKING":
        return True
    if isinstance(test, ast.Attribute) and test.attr == "TYPE_CHECKING":
        return True
    return False


def _find_cycles(graph: dict[str, set[str]], known_modules: set[str]) -> list[list[str]]:
    """Find cycles in the import graph via DFS."""
    cycles: list[list[str]] = []
    visited: set[str] = set()

    def dfs(node: str, path: list[str]) -> None:
        if node in path:
            cycle_start = path.index(node)
            cycle = path[cycle_start:] + [node]
            if len(set(cycle)) > 1 and cycle not in cycles:
                cycles.append(cycle)
            return

        if node in visited:
            return

        visited.add(node)
        path.append(node)

        for neighbor in graph.get(node, []):
            for mod in known_modules:
                if neighbor == mod or mod.startswith(neighbor + "."):
                    dfs(neighbor, path.copy())
                    break

    for node in graph:
        dfs(node, [])

    return cycles


# Known stdlib modules (subset) for filtering
# fmt: off
_STDLIB_MODULES = {
    "os", "sys", "re", "json", "pathlib", "typing", "asyncio", "io",
    "subprocess", "collections", "datetime", "time", "functools",
    "itertools", "contextlib", "logging", "unittest", "dataclasses",
    "abc", "copy", "tempfile", "shutil", "glob", "hashlib", "base64",
    "urllib", "http", "email", "html", "xml", "sqlite3", "csv",
    "pickle", "struct", "codecs", "locale", "gettext", "argparse",
    "configparser", "traceback", "warnings", "inspect", "importlib",
    "pkgutil", "platform", "socket", "ssl", "select", "threading",
    "multiprocessing", "queue", "concurrent", "contextvars", "enum",
    "numbers", "decimal", "fractions", "random", "statistics", "math",
    "cmath", "operator", "string", "textwrap", "difflib", "secrets",
    "uuid", "weakref", "types", "pprint", "reprlib", "graphlib",
    "heapq", "bisect", "array", "ast", "dis", "compileall", "venv",
    "zipfile", "tarfile", "gzip", "bz2", "lzma", "zlib", "signal",
    "tomllib",
}
# fmt: on


def _scan_imports(src_path: Path) -> set[str]:
    """Scan Python files for imported third-party packages."""
    used_imports: set[str] = set()

    for py_file in walk_files(
        src_path,
        skip_dirs=DEFAULT_SKIP_DIRS,
        suffixes=(".py",),
        case_insensitive=os.name == "nt",
    ):
        try:
            content = py_file.read_text(encoding="utf-8")
            tree = ast.parse(content)
        except Exception:
            continue

        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    pkg = alias.name.split(".")[0].lower().replace("-", "_")
                    if pkg not in _STDLIB_MODULES:
                        used_imports.add(pkg)
            elif isinstance(node, ast.ImportFrom):
                if node.module and node.level == 0:
                    pkg = node.module.split(".")[0].lower().replace("-", "_")
                    if pkg not in _STDLIB_MODULES:
                        used_imports.add(pkg)

    return used_imports


def _build_dep_graph_result(
    scan_path: Path,
    modules: set[str],
    graph: dict[str, list[str]],
    output: str,
) -> dict:
    """Build the result data dict for dep-graph, optionally with DOT output."""
    result_data: dict = {
        "path": str(scan_path),
        "modules": sorted(modules),
        "module_count": len(modules),
        "edges": sum(len(v) for v in graph.values()),
        "graph": dict(graph),
    }

    if output == "dot":
        dot_lines = ["digraph dependencies {", "  rankdir=LR;"]
        for src, targets in graph.items():
            for target in targets:
                dot_lines.append(f'  "{src}" -> "{target}";')
        dot_lines.append("}")
        result_data["dot"] = "\n".join(dot_lines)

    return result_data
