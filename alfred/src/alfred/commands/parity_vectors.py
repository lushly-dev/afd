"""``alfred parity``'s behavior-vector check: each language loads every vector file the contract
registry requires of it (#2904). See ``check_vectors``."""

from __future__ import annotations

import ast
import json
import re
from pathlib import Path

from alfred.commands.parity_source import _strip_comments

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


# The shared loaders: ``loadVectors(name)``, and ``loadVectorsFor(name, profiles)``, which reads the
# file as an implementation that claims only some profiles runs it (#2904).
_TS_LOADERS = ("loadVectors", "loadVectorsFor")


def _typescript_loader_names(code: str) -> list[str]:
    """The names ``loadVectors`` or ``loadVectorsFor`` is called by in ``code``: each alias it is imported as from the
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
            if parts[:1] and parts[0] in _TS_LOADERS:
                names.append(parts[2] if len(parts) == 3 and parts[1] == "as" else parts[0])
    for match in _TS_NAMESPACE_IMPORT.finditer(code):
        if _is_typescript_vector_support(match.group(3)):
            names.extend(f"{match.group(1)}.{loader}" for loader in _TS_LOADERS)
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


REGISTRY_FILE = Path("spec") / "registry.json"
CAPABILITIES_DIR = Path("spec") / "capabilities"

# A language claims an owner (the core or a profile) when it implements it, or implements it in
# part: at least one of the owner's capabilities is `yes` or `partial` in its manifest. This is
# the rule spec/registry.md uses for the parity matrix, so the gate and the matrix agree.
CLAIMING_STATUSES = frozenset({"yes", "partial"})


def _entry_path(entry: object) -> str | None:
    """The path of a registry ``vectors`` entry: a path, or ``{ path, capabilities }``."""
    if isinstance(entry, str):
        return entry
    if isinstance(entry, dict) and isinstance(entry.get("path"), str):
        return entry["path"]
    return None


def _vector_name(path: str) -> str:
    """How the report names a vector file: its path under ``spec/vectors/``, else its path."""
    prefix = VECTOR_DIR.as_posix() + "/"
    return path[len(prefix) :] if path.startswith(prefix) else path


def _read_json(path: Path) -> object | None:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return None


def _capability_status(manifest: object, capability: str) -> str | None:
    if not isinstance(manifest, dict):
        return None
    entry = (manifest.get("capabilities") or {}).get(capability)
    return entry.get("status") if isinstance(entry, dict) else None


def _claims(owner_id: str, owner: dict, manifest: object) -> bool:
    if owner_id == "core":
        return True
    return any(
        _capability_status(manifest, capability) in CLAIMING_STATUSES
        for capability in owner.get("capabilities") or []
    )


def _is_test_file(relative: str) -> bool:
    """A test by where it sits or what it is named: under a ``tests/`` or ``test/`` folder, or
    named ``test_*``, ``*_test.*``, ``*.test.*`` or ``*.spec.*`` (not merely containing "test")."""
    name = relative.rsplit("/", 1)[-1]
    stem = name.split(".", 1)[0]
    return (
        "/tests/" in f"/{relative}"
        or "/test/" in f"/{relative}"
        or stem.startswith("test_")
        or stem.endswith("_test")
        or ".test." in name
        or ".spec." in name
    )


# The source files of each language's tests, by extension: a capability's evidence counts as a
# loader only for the language it is written in. TypeScript's include the JavaScript tests that
# run the TypeScript toolchain (`scripts/*.test.mjs`).
_LANGUAGE_EXTENSIONS = {
    "typescript": (".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"),
    "python": (".py",),
    "rust": (".rs",),
    "cpp": (".cpp", ".cc", ".cxx", ".hpp", ".h"),
}

# The calls that read a file by the path in their first argument, in the evidence tests the
# manifests name: TypeScript's `readFileSync(new URL(...))` and the `json(...)` helper, Rust's
# `spec(...)` helper and `.join(...)`, and the shared loaders. Any other call, such as a test's
# title (`it`, `test.skip`) or an assertion (`toBe`, `equal`), is not a read.
_READ_CALLS = frozenset(
    {"readFileSync", "readFile", "json", "spec", "join", "read_to_string", "load", "load_vectors"}
)


def _python_path_parts(node: ast.AST) -> list[str] | None:
    """The string parts of a path built with ``/`` from a root and literals
    (``ROOT / "spec" / "x.json"``), or of a single literal. Only the leftmost operand may be
    something else (the root); ``None`` when another operand is not a literal, since the path it
    builds is then not known."""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return [node.value]
    if not (isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div)):
        return None
    operands: list[ast.AST] = []
    current: ast.AST = node
    while isinstance(current, ast.BinOp) and isinstance(current.op, ast.Div):
        operands.insert(0, current.right)
        current = current.left
    parts = [] if not isinstance(current, ast.Constant) else [current.value]
    for operand in operands:
        if not (isinstance(operand, ast.Constant) and isinstance(operand.value, str)):
            return None
        parts.append(operand.value)
    return [part for part in parts if isinstance(part, str)] or None


def _python_reads_vector_path(source: str, fixture: str) -> bool:
    """A Python read of ``spec/vectors/<fixture>`` by its path: a path whose literal parts end in
    ``vectors/<fixture>``, read with ``read_text`` or ``open`` directly or through a name bound
    to it. A path to the file anywhere else does not count."""
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return False

    def is_vector_path(node: ast.AST) -> bool:
        for child in ast.walk(node):
            parts = _python_path_parts(child)
            if parts and "/".join(parts).replace("\\", "/").endswith(f"vectors/{fixture}"):
                return True
        return False

    bound: set[str] = set()
    for node in ast.walk(tree):
        value = getattr(node, "value", None)
        if (
            isinstance(node, (ast.Assign, ast.AnnAssign))
            and value is not None
            and is_vector_path(value)
        ):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            bound.update(t.id for t in targets if isinstance(t, ast.Name))

    def names(node: ast.AST) -> set[str]:
        return {child.id for child in ast.walk(node) if isinstance(child, ast.Name)}

    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        function = node.func
        if (
            isinstance(function, ast.Attribute)
            and function.attr == "read_text"
            and (is_vector_path(function.value) or names(function.value) & bound)
        ):
            return True
        if (
            isinstance(function, ast.Name)
            and function.id == "open"
            and node.args
            and (is_vector_path(node.args[0]) or names(node.args[0]) & bound)
        ):
            return True
    return False


def _evidence_loads(language: str, source: str, relative: str, fixture: str) -> bool:
    """Whether a test file named as a capability's evidence reads ``fixture`` from
    ``spec/vectors/``: written in ``language``, with a call (not a test title or an assertion)
    whose first argument is a literal path ending in ``vectors/<fixture>``, or in Python a path
    built from literals that ends there and is read."""
    if not relative.endswith(_LANGUAGE_EXTENSIONS[language]):
        return False
    if language == "python":
        return _python_reads_vector_path(source, fixture)
    code = _strip_comments(source, rust=language == "rust")
    literal = rf"(?P<q>['\"`])(?:[^'\"`\n]*[/\\])?vectors[/\\]{re.escape(fixture)}(?P=q)"
    call = rf"(?P<name>[A-Za-z_$][\w$]*)\s*(?:<[^()]*?>)?\s*\(\s*(?:new\s+URL\s*\(\s*)?{literal}"
    if any(match.group("name") in _READ_CALLS for match in re.finditer(call, code)):
        return True
    # Rust builds a path at compile time, `concat!(env!("CARGO_MANIFEST_DIR"), "/../x.json")`; like
    # the designated Rust rule, it counts with a read and a parse in the same file.
    return (
        language == "rust"
        and re.search(rf"\bconcat!\s*\([^;]*?{literal}", code) is not None
        and "read_to_string" in code
        and "serde_json::from_str" in code
    )


def check_vectors(root: Path) -> dict:
    """Check that each language loads every vector file the contract registry requires of it.

    ``spec/registry.json`` assigns each vector file to the core or one profile (#1925), and each
    language's ``spec/capabilities/<lang>.json`` says which it implements (#1738). A language must
    load every core file, and each file of a profile it claims, unless the file's registry entry
    names the capabilities it exercises and the language marks all of them ``na`` (#2904). A file of
    a profile a language does not claim is not a gap. A file under ``spec/vectors/`` that the
    registry does not assign is ``check-spec-registry.mjs``'s problem, not this one's.

    A loader is a designated vector test (``VECTOR_TEST_GLOBS``, with the language's loader rules)
    or a test file the language's manifest names as evidence for a capability the file exercises.
    Each missing language/file pair, invalid or missing file, missing or unreadable manifest, or
    missing registry is one gap.
    """
    test_files = {lang: _test_sources(root, lang) for lang in VECTOR_TEST_GLOBS}
    report: dict = {
        "vector_dir": VECTOR_DIR.as_posix(),
        "registry": REGISTRY_FILE.as_posix(),
        "fixtures": [],
        "claims": {lang: [] for lang in VECTOR_TEST_GLOBS},
        "required": {lang: [] for lang in VECTOR_TEST_GLOBS},
        "suites": {
            lang: [path.relative_to(root).as_posix() for path in paths]
            for lang, paths in test_files.items()
        },
        "missing_suites": [lang for lang, paths in test_files.items() if not paths],
        "invalid_fixtures": [],
        "missing_fixtures": [],
        "missing_manifests": [],
        "uncovered": {lang: [] for lang in VECTOR_TEST_GLOBS},
        "gaps": 0,
    }
    registry = _read_json(root / REGISTRY_FILE)
    if not isinstance(registry, dict) or not isinstance(registry.get("core"), dict):
        report["missing_registry"] = True
        report["gaps"] = 1
        return report

    owners: list[tuple[str, dict]] = [("core", registry["core"])] + [
        (str(profile["id"]), profile)
        for profile in registry.get("profiles") or []
        if isinstance(profile, dict) and isinstance(profile.get("id"), str)
    ]
    manifests = {
        lang: _read_json(root / CAPABILITIES_DIR / f"{lang}.json") for lang in VECTOR_TEST_GLOBS
    }
    # Without its manifest a language claims no profile, which would hide every profile gap, so a
    # missing or unreadable manifest is a gap of its own.
    report["missing_manifests"] = [
        lang
        for lang, manifest in manifests.items()
        if not isinstance(manifest, dict) or not isinstance(manifest.get("capabilities"), dict)
    ]

    # Every vector file in the registry: its path, its owner, the capabilities it exercises, and
    # whether its entry names them (only then can a language's `na` excuse it).
    entries: list[tuple[str, str, list[str], bool]] = []
    for owner_id, owner in owners:
        for entry in owner.get("vectors") or []:
            path = _entry_path(entry)
            if path is None:
                continue
            raw_capabilities = entry.get("capabilities") if isinstance(entry, dict) else None
            named_capabilities = (
                list(raw_capabilities)
                if isinstance(raw_capabilities, list)
                and all(isinstance(cap, str) for cap in raw_capabilities)
                else []
            )
            exercised = (
                named_capabilities if named_capabilities else list(owner.get("capabilities") or [])
            )
            # Only a profile's file that names its capabilities may be excused by `na`: every
            # core file is every language's.
            narrowed = bool(named_capabilities) and owner_id != "core"
            entries.append((path, owner_id, exercised, narrowed))
    entries.sort(key=lambda item: _vector_name(item[0]))
    report["fixtures"] = [_vector_name(path) for path, *_ in entries]

    for path, *_ in entries:
        name = _vector_name(path)
        file = root / path
        if not file.is_file():
            report["missing_fixtures"].append(name)
        elif _read_json(file) is None:
            report["invalid_fixtures"].append(name)

    for lang in VECTOR_TEST_GLOBS:
        report["claims"][lang] = [
            owner_id for owner_id, owner in owners if _claims(owner_id, owner, manifests[lang])
        ]

    sources = {
        language: [path.read_text(encoding="utf-8") for path in paths]
        for language, paths in test_files.items()
    }
    rust_shared_loader = _rust_shared_loader_reads(root)
    for language in VECTOR_TEST_GLOBS:
        manifest = manifests[language]
        claimed = set(report["claims"][language])
        for path, owner_id, exercised, narrowed in entries:
            if owner_id not in claimed:
                continue
            if (
                narrowed
                and exercised
                and all(
                    _capability_status(manifest, capability) == "na" for capability in exercised
                )
            ):
                continue
            name = _vector_name(path)
            fixture = path.rsplit("/", 1)[-1]
            report["required"][language].append(name)
            if any(
                _loads_vector(language, source, fixture, rust_shared_loader=rust_shared_loader)
                for source in sources[language]
            ):
                continue
            if _evidence_covers(root, manifest, exercised, fixture, language):
                continue
            report["uncovered"][language].append(name)

    # A registry that lists no vector file would pass every language, so it is a gap.
    report["no_vectors"] = not entries
    report["gaps"] = (
        int(report["no_vectors"])
        + len(report["missing_manifests"])
        + len(report["missing_fixtures"])
        + len(report["invalid_fixtures"])
        + sum(len(names) for names in report["uncovered"].values())
    )
    return report


def _evidence_covers(
    root: Path, manifest: object, capabilities: list[str], fixture: str, language: str
) -> bool:
    """Whether a test file named as evidence for one of ``capabilities`` reads ``fixture``."""
    if not isinstance(manifest, dict):
        return False
    seen: set[str] = set()
    for capability in capabilities:
        entry = (manifest.get("capabilities") or {}).get(capability)
        if not isinstance(entry, dict):
            continue
        for relative in entry.get("evidence") or []:
            if not isinstance(relative, str) or relative in seen or not _is_test_file(relative):
                continue
            seen.add(relative)
            file = root / relative
            if not file.is_file():
                continue
            try:
                source = file.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                continue
            if _evidence_loads(language, source, relative, fixture):
                return True
    return False
