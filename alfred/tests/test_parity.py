"""Tests for alfred_parity command."""

import json
import tempfile
from pathlib import Path

import pytest

from alfred.commands.parity import (
    CONTRACT_VERSION_SOURCES,
    VECTOR_TEST_GLOBS,
    WIRE_ROUND_TRIP_TESTS,
    _camel_to_snake,
    _diff_exports,
    _entry,
    _normalize,
    alfred_parity,
    check_contract_version,
    check_vectors,
    check_wire_fixtures,
    parse_cpp_exports,
    parse_python_exports,
    parse_rust_exports,
    parse_typescript_exports,
    read_contract_version,
)

REPO_ROOT = Path(__file__).parent.parent.parent

# ─── Unit tests for parsing ──────────────────────────────────────────────────


def test_camel_to_snake():
    assert _camel_to_snake("createError") == "create_error"
    assert _camel_to_snake("CommandResult") == "command_result"
    assert _camel_to_snake("isSuccess") == "is_success"
    assert _camel_to_snake("McpErrorCodes") == "mcp_error_codes"
    assert _camel_to_snake("isBatchRequest") == "is_batch_request"


def test_normalize_already_snake():
    assert _normalize("create_error") == "create_error"
    assert _normalize("is_success") == "is_success"


def test_normalize_camel():
    assert _normalize("createError") == "create_error"
    assert _normalize("CommandResult") == "command_result"


def test_typescript_internal_helper_exclusions_are_exact_names():
    entries = [
        _entry("CommandToolMeta", "type"),
        _entry("commandToolMeta", "function"),
        _entry("failedBatchRequest", "function"),
        _entry("unrelatedInternalHelper", "function"),
    ]

    report = _diff_exports(entries, [], [], [_entry("cppMarker", "function")])

    assert report.missing_from_python == ["unrelated_internal_helper"]
    assert report.missing_from_rust == ["unrelated_internal_helper"]
    assert report.missing_from_cpp == ["unrelated_internal_helper"]


def test_diff_exports_empty_cpp_reports_all_ts_core_missing_while_none_skips():
    ts_entries = [
        _entry("CommandResult", "type"),
        _entry("success", "function"),
        _entry("isWindows", "function"),  # TS-only platform utility, excluded from ts_core
    ]
    py_entries = [_entry("CommandResult", "type"), _entry("success", "function")]
    rs_entries = [_entry("CommandResult", "type"), _entry("success", "function")]

    empty_cpp_report = _diff_exports(ts_entries, py_entries, rs_entries, [])
    assert empty_cpp_report.cpp == []
    assert empty_cpp_report.missing_from_cpp == ["command_result", "success"]

    omitted_cpp_report = _diff_exports(ts_entries, py_entries, rs_entries, None)
    assert omitted_cpp_report.cpp == []
    assert omitted_cpp_report.missing_from_cpp == []


def _names(entries):
    return {e.name for e in entries}


def _kinds(entries):
    return {e.name: e.kind for e in entries}


def test_parse_typescript_exports():
    content = """
export type { CommandResult, ResultMetadata } from './result.js';
export { success, failure, isSuccess, isFailure } from './result.js';
export type { CommandError, ErrorCode } from './errors.js';
export { createError, validationError } from './errors.js';
"""
    entries = parse_typescript_exports(content)
    names = _names(entries)
    assert "CommandResult" in names
    assert "success" in names
    assert "createError" in names

    # Check kinds
    types = {e.name for e in entries if e.kind == "type"}
    funcs = {e.name for e in entries if e.kind == "function"}
    assert "CommandResult" in types
    assert "success" in funcs


def test_typescript_value_export_after_a_types_module_is_kept():
    # The old parser dropped a value export when the 20 characters before it
    # contained "type" (here, the './types.js' specifier).
    content = "export type { Foo } from './types.js';\nexport { bar } from './bar.js';\n"
    assert _kinds(parse_typescript_exports(content)) == {"Foo": "type", "bar": "function"}


def test_typescript_aliases_inline_types_and_comments():
    content = """
export {
    /** @deprecated Import from `./connectors`. */
    GitHubConnector,
    internalName as publicName,
    type Options,
    type Raw as Shaped,
    default as main, // re-exports the module's default export as `main`
} from './connectors/github.js';
export { local1, local2 as renamed, local3 as default };
"""
    assert _kinds(parse_typescript_exports(content)) == {
        "GitHubConnector": "function",
        "publicName": "function",
        "Options": "type",
        "Shaped": "type",
        "main": "function",
        "local1": "function",
        "renamed": "function",
    }


def test_typescript_direct_declarations():
    content = """
export function createThing() {}
export async function loadThing() {}
export const MAX_THINGS = 3;
export class ThingStore {}
export abstract class BaseThing {}
export interface ThingOptions { a: string }
export type ThingId = string;
export enum ThingKind { A }
export const enum Flags { B }
export declare const injected: number;
export default function ignoredDefault() {}
// export function commentedOut() {}
const notExported = 1;
"""
    assert _kinds(parse_typescript_exports(content)) == {
        "createThing": "function",
        "loadThing": "function",
        "MAX_THINGS": "function",
        "ThingStore": "function",
        "BaseThing": "function",
        "ThingOptions": "type",
        "ThingId": "type",
        "ThingKind": "function",
        "Flags": "function",
        "injected": "function",
    }


def test_typescript_star_exports_are_followed(tmp_path):
    (tmp_path / "utils.ts").write_text(
        "export function helper() {}\nexport type HelperOptions = {};\n", encoding="utf-8"
    )
    (tmp_path / "nested").mkdir()
    (tmp_path / "nested" / "index.ts").write_text(
        "export const nestedValue = 1;\nexport * from '../index.js';\n", encoding="utf-8"
    )
    index = (
        "export * from './utils.js';\n"
        "export * from './nested';\n"
        "export * as models from './models.js';\n"
        "export * from './missing.js';\n"
    )
    (tmp_path / "index.ts").write_text(index, encoding="utf-8")

    entries = parse_typescript_exports(index, tmp_path)

    assert _kinds(entries) == {
        "helper": "function",
        "HelperOptions": "type",
        "nestedValue": "function",
        "models": "function",
    }
    # Without a base directory, star re-exports cannot be resolved.
    assert _names(parse_typescript_exports(index)) == {"models"}


def test_parse_python_exports():
    content = """
__all__ = [
    "__version__",
    "CommandResult",
    "success",
    "failure",
    "CommandError",
    "create_error",
]
"""
    entries = parse_python_exports(content)
    names = _names(entries)
    assert "CommandResult" in names
    assert "success" in names
    assert "create_error" in names
    # __version__ should be skipped
    assert "__version__" not in names


def test_python_all_augmentations_are_followed():
    content = """
__all__: list[str] = ["first"]
__all__ += ["second", 'third']
__all__.extend(["fourth"])
__all__.append("fifth")
__all__ = __all__ + ("sixth",)
if TYPE_CHECKING:
    __all__ += ["seventh"]
try:
    import optional
    __all__.append("eighth")
except ImportError:
    pass
names = ["not_exported"]
"""
    assert [e.name for e in parse_python_exports(content)] == [
        "first",
        "second",
        "third",
        "fourth",
        "fifth",
        "sixth",
        "seventh",
        "eighth",
    ]


def test_python_reassignment_replaces_and_bad_syntax_is_empty():
    assert _names(parse_python_exports('__all__ = ["old"]\n__all__ = ["new"]\n')) == {"new"}
    assert parse_python_exports("__all__ = [\n") == []
    assert parse_python_exports("x = 1\n") == []


def test_parse_rust_exports():
    content = """
pub use result::{
    failure, success, CommandResult, ResultMetadata,
};
pub use errors::{
    create_error, CommandError,
};
"""
    entries = parse_rust_exports(content)
    names = _names(entries)
    assert "CommandResult" in names
    assert "success" in names
    assert "create_error" in names


def test_rust_use_forms():
    content = """
//! Crate docs mention pub use fake::{Nope};
pub use single::Item;
pub use single::item_fn;
pub use aliased::Original as Renamed;
pub use nested::{inner::{DeepType, deep_fn}, other::Shallow as Alias, self};
pub use grouped::{self as grouped_mod, Member};
pub use traits::Extension as _;
pub(crate) use private::Hidden;
/* pub use commented::Out; */
pub use crate::absolute::path::{AbsoluteType};
"""
    assert _kinds(parse_rust_exports(content)) == {
        "Item": "type",
        "item_fn": "function",
        "Renamed": "type",
        "DeepType": "type",
        "deep_fn": "function",
        "Alias": "type",
        "nested": "function",
        "grouped_mod": "function",
        "Member": "type",
        "AbsoluteType": "type",
    }


def test_rust_top_level_items_and_globs(tmp_path):
    (tmp_path / "helpers.rs").write_text(
        "pub fn helper() {}\n"
        "pub struct HelperType;\n"
        "pub(crate) fn crate_only() {}\n"
        "impl HelperType {\n    pub fn method(&self) {}\n}\n",
        encoding="utf-8",
    )
    (tmp_path / "things").mkdir()
    (tmp_path / "things" / "mod.rs").write_text(
        "pub enum Thing { A }\npub use crate::helpers::*;\n", encoding="utf-8"
    )
    content = """
pub mod helpers;
pub use helpers::*;
pub use things::*;
pub const MAX_ITEMS: usize = 3;
pub const fn is_native() -> bool { true }
pub static GREETING: &str = "} not a brace {";
pub trait Plugin {
    fn run(&self);
}
pub type Alias = u32;
#[cfg(doctest)]
pub struct ReadmeDoctests;
#[cfg(test)]
mod tests {
    pub fn test_helper() {}
}
fn private_fn() {}
"""
    assert _kinds(parse_rust_exports(content, tmp_path)) == {
        "helper": "function",
        "HelperType": "type",
        "Thing": "type",
        "MAX_ITEMS": "function",
        "GREETING": "function",
        "Plugin": "type",
        "Alias": "type",
    }


# ─── C++ ─────────────────────────────────────────────────────────────────────


def _cpp_names(entries):
    return sorted(e.name for e in entries)


def test_parse_cpp_exports_namespace_scope_declarations():
    header = """
    #pragma once
    #include <string>
    namespace afd {
    /// A doc comment mentioning struct NotExported { int x; };
    struct CommandResult {
        bool success = false;
        void member_function();          // members are not exports
    };
    enum class PlanStepStatus { pending, complete };
    using CommandExecutor = std::function<void()>;
    inline constexpr std::size_t max_similarity_input_length = 128;
    class [[nodiscard]] Expected;
    [[nodiscard]] CommandResult success(Json data, ResultOptions options = {});
    CommandResult success(Json data);    // an overload counts once
    template <class Chunk>
        requires std::same_as<Chunk, StreamChunk>
    void to_json(Json& out, const Chunk& chunk) { visit(out); }
    bool is_success(const CommandResult& result) noexcept;
    namespace error_codes {
    inline constexpr char NOT_FOUND[] = "NOT_FOUND";
    }
    namespace detail {
    struct Hidden {};
    void hidden_helper();
    }
    }  // namespace afd
    namespace other { struct Elsewhere {}; }
    """
    entries = parse_cpp_exports(header)
    assert _cpp_names(entries) == [
        "CommandExecutor",
        "CommandResult",
        "PlanStepStatus",
        "error_codes",
        "is_success",
        "max_similarity_input_length",
        "success",
    ]
    kinds = {e.name: e.kind for e in entries}
    assert kinds["CommandResult"] == "type"
    assert kinds["success"] == "function"


def test_parse_cpp_exports_sees_through_versioned_inline_namespace():
    header = """
    namespace afd {
    inline namespace v0_3 {
    struct CommandResult { bool success = false; };
    bool is_success(const CommandResult& result) noexcept;
    namespace error_codes { inline constexpr char NOT_FOUND[] = "NOT_FOUND"; }
    namespace detail { struct Hidden {}; }
    }  // namespace v0_3
    }  // namespace afd
    """
    assert _cpp_names(parse_cpp_exports(header)) == [
        "CommandResult",
        "error_codes",
        "is_success",
    ]


def test_cpp_literals_and_comments_do_not_confuse_the_scanner():
    header = (
        "namespace afd {\n"
        'inline constexpr char open_brace[] = "{";\n'
        "inline constexpr char close_brace = '}';\n"
        'const char* raw() { return R"x(}; // not a comment { )x"; }\n'
        "/* struct Commented {}; */\n"
        "#define MACRO(x) struct FromMacro {}\n"
        "struct AfterLiterals {};\n"
        "}\n"
    )
    assert _cpp_names(parse_cpp_exports(header)) == [
        "AfterLiterals",
        "close_brace",
        "open_brace",
        "raw",
    ]


def test_cpp_includes_are_followed_and_idioms_skipped(tmp_path):
    include = tmp_path / "include"
    (include / "afd").mkdir(parents=True)
    (include / "afd" / "afd.hpp").write_text(
        '#include "afd/a.hpp"\n#include "afd/missing.hpp"\n#include <vector>\n', encoding="utf-8"
    )
    (include / "afd" / "a.hpp").write_text(
        '#include "afd/a.hpp"\n'  # a cycle is followed once
        "namespace afd {\n"
        "using Json = nlohmann::json;\n"
        "void to_json(Json& out, const Thing& thing);\n"
        "struct Thing {};\n"
        "}\n",
        encoding="utf-8",
    )
    entries = parse_cpp_exports((include / "afd" / "afd.hpp").read_text(encoding="utf-8"), include)
    assert _cpp_names(entries) == ["Thing"]


# ─── Wire fixture coverage ───────────────────────────────────────────────────


def _write_wire_repo(root: Path, fixtures=("result-a.json", "batch-b.json")) -> None:
    wire = root / "spec" / "wire"
    wire.mkdir(parents=True)
    for name in fixtures:
        (wire / name).write_text('{"success": true}', encoding="utf-8")
    references = "\n".join(f'load("{name}")' for name in fixtures)
    for relative in WIRE_ROUND_TRIP_TESTS.values():
        suite = root / relative
        suite.parent.mkdir(parents=True, exist_ok=True)
        suite.write_text(references + "\n", encoding="utf-8")


def test_wire_fixtures_fully_covered(tmp_path):
    _write_wire_repo(tmp_path)
    report = check_wire_fixtures(tmp_path)
    assert report["fixtures"] == ["batch-b.json", "result-a.json"]
    assert report["gaps"] == 0
    assert report["uncovered"] == {"typescript": [], "python": [], "rust": [], "cpp": []}


def test_wire_fixture_missing_from_one_suite(tmp_path):
    _write_wire_repo(tmp_path)
    rust_suite = tmp_path / WIRE_ROUND_TRIP_TESTS["rust"]
    # Mentioning the name outside a string literal does not count.
    rust_suite.write_text(
        'round_trip("result-a.json");\n// batch-b.json is todo\n', encoding="utf-8"
    )
    report = check_wire_fixtures(tmp_path)
    assert report["uncovered"]["rust"] == ["batch-b.json"]
    assert report["uncovered"]["python"] == []
    assert report["gaps"] == 1


def test_wire_missing_suite_invalid_fixture_and_missing_dir(tmp_path):
    _write_wire_repo(tmp_path)
    (tmp_path / WIRE_ROUND_TRIP_TESTS["python"]).unlink()
    (tmp_path / "spec" / "wire" / "broken.json").write_text("{not json", encoding="utf-8")

    report = check_wire_fixtures(tmp_path)

    assert report["missing_suites"] == ["python"]
    assert report["invalid_fixtures"] == ["broken.json"]
    assert report["uncovered"]["python"] == ["batch-b.json", "broken.json", "result-a.json"]
    # broken.json is invalid (1) and unreferenced by TS, Rust and C++ (3); Python misses all 3.
    assert report["gaps"] == 1 + 3 + 3

    empty = tmp_path / "empty"
    empty.mkdir()
    missing = check_wire_fixtures(empty)
    assert missing["missing_fixture_dir"] is True
    assert missing["gaps"] == 1


# ─── Behavior vector coverage ───────────────────────────────────────────────

_VECTOR_TEST_FILES = {
    "typescript": Path("packages/core/src/vectors-vectors.test.ts"),
    "python": Path("python/tests/test_behavior_vectors.py"),
    "rust": Path("packages/rust/tests/vectors.rs"),
    "cpp": Path("packages/cpp/tests/vectors_test.cpp"),
}
_VECTOR_NON_TEST_LOADERS = {
    "typescript": (
        Path("packages/core/src/vector-loader.ts"),
        "readFileSync(new URL('new-vector.json', import.meta.url));",
    ),
    "python": (
        Path("python/src/afd/vector_loader.py"),
        "(Path(__file__).parent / 'new-vector.json').read_text()",
    ),
    "rust": (
        Path("packages/rust/src/vector_loader.rs"),
        'let path = PathBuf::from(".").join("new-vector.json"); '
        "let _ = std::fs::read_to_string(path);",
    ),
    "cpp": (
        Path("packages/cpp/src/vector_loader.cpp"),
        'auto vectors = load_vectors("new-vector.json");',
    ),
}


def _registry(root: Path) -> dict:
    return json.loads((root / "spec" / "registry.json").read_text(encoding="utf-8"))


def _write_registry(root: Path, registry: dict) -> None:
    (root / "spec" / "registry.json").write_text(json.dumps(registry), encoding="utf-8")


def _add_vector(root: Path, name: str, content: str = "{}", owner: str = "core") -> None:
    """Write a vector file under spec/vectors/ and assign it to `owner` in the registry."""
    (root / "spec" / "vectors" / name).write_text(content, encoding="utf-8")
    registry = _registry(root)
    target = (
        registry["core"]
        if owner == "core"
        else next(profile for profile in registry["profiles"] if profile["id"] == owner)
    )
    target["vectors"].append(f"spec/vectors/{name}")
    _write_registry(root, registry)


def _write_manifest(root: Path, language: str, statuses: dict[str, str], evidence=None) -> None:
    directory = root / "spec" / "capabilities"
    directory.mkdir(parents=True, exist_ok=True)
    capabilities = {
        capability: {"status": status, "evidence": list((evidence or {}).get(capability, []))}
        for capability, status in statuses.items()
    }
    (directory / f"{language}.json").write_text(
        json.dumps({"language": language, "capabilities": capabilities}), encoding="utf-8"
    )


def _write_vector_repo(root: Path, fixtures=("pipeline.json", "catalog.json")) -> None:
    vector_dir = root / "spec" / "vectors"
    vector_dir.mkdir(parents=True)
    for fixture in fixtures:
        (vector_dir / fixture).write_text('{"cases": []}', encoding="utf-8")
    _write_registry(
        root,
        {
            "core": {
                "vectors": [f"spec/vectors/{fixture}" for fixture in fixtures],
                "capabilities": ["core.one"],
            },
            "profiles": [
                {"id": "gates", "vectors": [], "capabilities": ["gates.one", "gates.two"]}
            ],
        },
    )
    for language in VECTOR_TEST_GLOBS:
        _write_manifest(root, language, {"core.one": "yes", "gates.one": "no", "gates.two": "no"})

    for language, relative in _VECTOR_TEST_FILES.items():
        suite = root / relative
        suite.parent.mkdir(parents=True, exist_ok=True)
        if language == "typescript":
            source = "import { readFileSync } from 'node:fs';\n" + "".join(
                f"JSON.parse(readFileSync(new URL('../../../spec/vectors/{fixture}', import.meta.url), 'utf8'));\n"
                for fixture in fixtures
            )
        elif language == "python":
            source = "import json\nfrom pathlib import Path\n" + "".join(
                f"VECTORS_{index} = json.loads((Path(__file__).parent / '{fixture}').read_text())\n"
                for index, fixture in enumerate(fixtures)
            )
        elif language == "rust":
            source = "use std::path::PathBuf;\n" + "".join(
                f'let path = PathBuf::from(".").join("{fixture}");\n'
                "let text = std::fs::read_to_string(path).unwrap();\n"
                "let vectors: serde_json::Value = serde_json::from_str(&text).unwrap();\n"
                for fixture in fixtures
            )
        else:
            source = "".join(
                f'auto vectors_{index} = load_vectors("{fixture}");\n'
                for index, fixture in enumerate(fixtures)
            )
        suite.write_text(source, encoding="utf-8")


def test_vectors_fully_covered(tmp_path):
    _write_vector_repo(tmp_path)

    report = check_vectors(tmp_path)

    assert report["fixtures"] == ["catalog.json", "pipeline.json"]
    assert report["missing_suites"] == []
    assert report["gaps"] == 0
    assert report["uncovered"] == {language: [] for language in VECTOR_TEST_GLOBS}


def test_new_vector_is_uncovered_until_every_language_loads_it(tmp_path):
    _write_vector_repo(tmp_path)
    _add_vector(tmp_path, "new-vector.json")

    report = check_vectors(tmp_path)

    assert report["uncovered"] == {
        "typescript": ["new-vector.json"],
        "python": ["new-vector.json"],
        "rust": ["new-vector.json"],
        "cpp": ["new-vector.json"],
    }
    assert report["gaps"] == 4


def test_python_shared_loader_covers_the_file_it_names(tmp_path):
    _write_vector_repo(tmp_path)
    _add_vector(tmp_path, "new-vector.json")
    suite = tmp_path / _VECTOR_TEST_FILES["python"]
    suite.write_text(
        suite.read_text(encoding="utf-8")
        + "from tests.vector_support import load as load_vectors\n"
        + "VECTORS = load_vectors('new-vector.json')\n",
        encoding="utf-8",
    )

    report = check_vectors(tmp_path)

    assert report["uncovered"]["python"] == []


@pytest.mark.parametrize(
    "source",
    [
        # A function named load that is not the shared loader.
        "def load(name):\n    return name\nVECTORS = load('new-vector.json')\n",
        # The shared loader, given another file's name.
        "from tests.vector_support import load\nVECTORS = load('other-vector.json')\n",
        # The shared loader, named in a docstring only.
        'from tests.vector_support import load\n"""load(\'new-vector.json\')"""\n',
    ],
)
def test_python_shared_loader_must_be_imported_and_called_with_the_file(tmp_path, source):
    _write_vector_repo(tmp_path)
    _add_vector(tmp_path, "new-vector.json")
    suite = tmp_path / _VECTOR_TEST_FILES["python"]
    suite.write_text(suite.read_text(encoding="utf-8") + source, encoding="utf-8")

    report = check_vectors(tmp_path)

    assert report["uncovered"]["python"] == ["new-vector.json"]


def test_dropped_vector_loader_is_a_language_gap(tmp_path):
    _write_vector_repo(tmp_path)
    (tmp_path / _VECTOR_TEST_FILES["rust"]).write_text(
        'let path = PathBuf::from(".").join("pipeline.json");\n'
        "let text = std::fs::read_to_string(path).unwrap();\n"
        "let vectors: serde_json::Value = serde_json::from_str(&text).unwrap();\n",
        encoding="utf-8",
    )

    report = check_vectors(tmp_path)

    assert report["uncovered"]["rust"] == ["catalog.json"]
    assert report["gaps"] == 1


_RUST_SHARED_LOADER = (
    'fn path(name: &str) -> PathBuf { PathBuf::from("../../spec/vectors").join(name) }\n'
    "pub fn load(name: &str) -> Value {\n"
    "    let text = std::fs::read_to_string(path(name)).unwrap();\n"
    "    serde_json::from_str(&text).unwrap()\n"
    "}\n"
)


def _use_rust_shared_loader(root: Path, loader: str | None) -> None:
    """Rewrite the Rust suite to load every fixture through `spec_vectors::load`."""
    (root / _VECTOR_TEST_FILES["rust"]).write_text(
        "mod spec_vectors;\n"
        + "".join(
            f'let vectors = spec_vectors::load("{fixture}");\n'
            for fixture in ("pipeline.json", "catalog.json")
        )
        + '// spec_vectors::load("new-vector.json");\n',
        encoding="utf-8",
    )
    if loader is not None:
        module = root / "packages" / "rust" / "tests" / "spec_vectors" / "mod.rs"
        module.parent.mkdir(parents=True)
        module.write_text(loader, encoding="utf-8")


def test_rust_suite_may_load_through_the_shared_loader(tmp_path):
    _write_vector_repo(tmp_path)
    _add_vector(tmp_path, "new-vector.json")
    _use_rust_shared_loader(tmp_path, _RUST_SHARED_LOADER)

    report = check_vectors(tmp_path)

    # The commented-out call does not count.
    assert report["uncovered"]["rust"] == ["new-vector.json"]


@pytest.mark.parametrize(
    "loader",
    [
        None,
        "pub fn load(name: &str) -> Value { Value::Null }\n",
        _RUST_SHARED_LOADER.replace("pub fn load(", "pub fn read("),
        _RUST_SHARED_LOADER.replace("serde_json::from_str", "serde_yaml::from_str"),
        "pub fn load(name: &str) -> Value { Value::Null }\n/*\n" + _RUST_SHARED_LOADER + "*/\n",
    ],
)
def test_rust_shared_loader_counts_only_while_it_reads_the_file(tmp_path, loader):
    _write_vector_repo(tmp_path)
    _use_rust_shared_loader(tmp_path, loader)

    report = check_vectors(tmp_path)

    assert report["uncovered"]["rust"] == ["catalog.json", "pipeline.json"]


def test_rust_shared_loader_counts_only_while_it_reads_spec_vectors(tmp_path):
    _write_vector_repo(tmp_path)
    _use_rust_shared_loader(tmp_path, _RUST_SHARED_LOADER.replace("spec/vectors", "spec/other"))

    report = check_vectors(tmp_path)

    assert report["uncovered"]["rust"] == ["catalog.json", "pipeline.json"]


@pytest.mark.parametrize(
    ("language", "comment"),
    [
        ("typescript", "// readFileSync(new URL('new-vector.json', import.meta.url));\n"),
        ("python", '"""json.loads((Path(__file__).parent / \'new-vector.json\').read_text())"""\n'),
        ("rust", '// load_vectors("new-vector.json");\n'),
        ("cpp", '// auto vectors = load_vectors("new-vector.json");\n'),
    ],
)
def test_vector_coverage_ignores_comments_and_non_test_sources(tmp_path, language, comment):
    _write_vector_repo(tmp_path)
    _add_vector(tmp_path, "new-vector.json")
    suite = tmp_path / _VECTOR_TEST_FILES[language]
    suite.write_text(suite.read_text(encoding="utf-8") + comment, encoding="utf-8")
    non_test_relative, loader = _VECTOR_NON_TEST_LOADERS[language]
    non_test = tmp_path / non_test_relative
    non_test.parent.mkdir(parents=True, exist_ok=True)
    non_test.write_text(loader, encoding="utf-8")

    report = check_vectors(tmp_path)

    assert report["uncovered"][language] == ["new-vector.json"]


def test_vector_missing_suite_invalid_fixture_and_missing_dir(tmp_path):
    _write_vector_repo(tmp_path)
    (tmp_path / _VECTOR_TEST_FILES["python"]).unlink()
    _add_vector(tmp_path, "broken.json", "{not json")

    report = check_vectors(tmp_path)

    assert report["missing_suites"] == ["python"]
    assert report["invalid_fixtures"] == ["broken.json"]
    assert report["uncovered"]["python"] == ["broken.json", "catalog.json", "pipeline.json"]
    assert report["gaps"] == 1 + 3 + 3

    empty = tmp_path / "empty"
    empty.mkdir()
    missing = check_vectors(empty)
    assert missing["missing_registry"] is True
    assert missing["gaps"] == 1


@pytest.mark.parametrize(
    "source",
    [
        # The shared loader, by its own name, with the file's name and no extension.
        "import { loadVectors } from '../test-support/vectors.js';\n"
        "const vectors = loadVectors('new-vector');\n",
        # Imported under another name, from another package, with type arguments over lines.
        "import { expectNoGap, loadVectors as load } from '../../core/test-support/vectors.js';\n"
        "const vectors = load<{\n\tcases: Array<{ name: string }>;\n}>('new-vector.json');\n",
        # A namespace import.
        "import * as support from '../test-support/vectors.js';\n"
        "const vectors = support.loadVectors('new-vector');\n",
    ],
)
def test_typescript_shared_loader_covers_the_file_it_names(tmp_path, source):
    _write_vector_repo(tmp_path)
    _add_vector(tmp_path, "new-vector.json")
    suite = tmp_path / _VECTOR_TEST_FILES["typescript"]
    suite.write_text(suite.read_text(encoding="utf-8") + source, encoding="utf-8")

    report = check_vectors(tmp_path)

    assert report["uncovered"]["typescript"] == []


@pytest.mark.parametrize(
    "source",
    [
        # A function named loadVectors that is not the shared loader.
        "const loadVectors = (name: string) => name;\nloadVectors('new-vector');\n",
        # The same name, imported from another module.
        "import { loadVectors } from '../fixtures/vectors.js';\nloadVectors('new-vector');\n",
        # The shared loader, given another file's name.
        "import { loadVectors } from '../test-support/vectors.js';\nloadVectors('other-vector');\n",
        # The shared loader, called with the file's name in a comment only.
        "import { loadVectors } from '../test-support/vectors.js';\n// loadVectors('new-vector');\n",
        # A type-only import, which cannot be called.
        "import type { loadVectors } from '../test-support/vectors.js';\nloadVectors('new-vector');\n",
        # Another helper of the module, which loads no vector file.
        "import { loadSpec } from '../test-support/vectors.js';\nloadSpec('new-vector.json');\n",
        # An inline type-only member, which cannot be called either.
        "import { type loadVectors } from '../test-support/vectors.js';\nloadVectors('new-vector');\n",
        # A method or a longer name that ends in loadVectors, beside the real import.
        "import { loadVectors } from '../test-support/vectors.js';\nfoo.loadVectors('new-vector');\n",
        "import { loadVectors } from '../test-support/vectors.js';\nmyloadVectors('new-vector');\n",
    ],
)
def test_typescript_shared_loader_must_be_imported_and_called_with_the_file(tmp_path, source):
    _write_vector_repo(tmp_path)
    _add_vector(tmp_path, "new-vector.json")
    suite = tmp_path / _VECTOR_TEST_FILES["typescript"]
    suite.write_text(suite.read_text(encoding="utf-8") + source, encoding="utf-8")

    report = check_vectors(tmp_path)

    assert report["uncovered"]["typescript"] == ["new-vector.json"]


def _gates_vector(root: Path, name: str = "gates.json", capabilities=None) -> None:
    """A profile vector file no suite loads, owned by `gates`."""
    (root / "spec" / "vectors" / name).write_text("{}", encoding="utf-8")
    registry = _registry(root)
    entry = (
        f"spec/vectors/{name}"
        if capabilities is None
        else {
            "path": f"spec/vectors/{name}",
            "capabilities": capabilities,
        }
    )
    registry["profiles"][0]["vectors"].append(entry)
    _write_registry(root, registry)


def test_a_profile_file_is_required_only_of_languages_that_claim_the_profile(tmp_path):
    _write_vector_repo(tmp_path)
    _gates_vector(tmp_path)
    _write_manifest(
        tmp_path, "rust", {"core.one": "yes", "gates.one": "partial", "gates.two": "no"}
    )
    _write_manifest(tmp_path, "cpp", {"core.one": "yes", "gates.one": "planned", "gates.two": "na"})

    report = check_vectors(tmp_path)

    assert report["claims"]["rust"] == ["core", "gates"]
    assert report["claims"]["cpp"] == ["core"]
    assert report["uncovered"] == {
        "typescript": [],
        "python": [],
        "rust": ["gates.json"],
        "cpp": [],
    }
    assert report["gaps"] == 1


def test_a_file_naming_its_capabilities_is_excused_where_all_are_na(tmp_path):
    _write_vector_repo(tmp_path)
    _gates_vector(tmp_path, capabilities=["gates.two"])
    _write_manifest(tmp_path, "rust", {"core.one": "yes", "gates.one": "yes", "gates.two": "na"})
    _write_manifest(tmp_path, "cpp", {"core.one": "yes", "gates.one": "yes", "gates.two": "yes"})

    report = check_vectors(tmp_path)

    assert "gates.json" not in report["required"]["rust"]
    assert report["uncovered"]["rust"] == []
    assert report["uncovered"]["cpp"] == ["gates.json"]


def test_a_core_file_is_never_excused_by_na(tmp_path):
    _write_vector_repo(tmp_path)
    registry = _registry(tmp_path)
    registry["core"]["vectors"].append(
        {"path": "spec/vectors/core.json", "capabilities": ["core.one"]}
    )
    _write_registry(tmp_path, registry)
    (tmp_path / "spec" / "vectors" / "core.json").write_text("{}", encoding="utf-8")
    _write_manifest(tmp_path, "cpp", {"core.one": "na", "gates.one": "no", "gates.two": "no"})

    report = check_vectors(tmp_path)

    assert report["uncovered"]["cpp"] == ["core.json"]


def test_a_file_the_registry_does_not_assign_is_not_this_gates_gap(tmp_path):
    _write_vector_repo(tmp_path)
    (tmp_path / "spec" / "vectors" / "stray.json").write_text("{}", encoding="utf-8")

    report = check_vectors(tmp_path)

    assert "stray.json" not in report["fixtures"]
    assert report["gaps"] == 0


def test_a_registry_file_that_does_not_exist_is_a_gap(tmp_path):
    _write_vector_repo(tmp_path)
    registry = _registry(tmp_path)
    registry["core"]["vectors"].append("spec/vectors/gone.json")
    _write_registry(tmp_path, registry)

    report = check_vectors(tmp_path)

    assert report["missing_fixtures"] == ["gone.json"]
    assert report["uncovered"]["cpp"] == ["gone.json"]
    assert report["gaps"] == 1 + 4


def test_the_repository_registry_has_no_vector_gaps():
    root = Path(__file__).resolve().parents[2]
    report = check_vectors(root)

    assert report["gaps"] == 0, report["uncovered"]
    # Profiles a language marks entirely na are not required of it (#2904).
    assert "plugin-manifest.json" not in report["required"]["python"]
    assert "authorization-client.json" not in report["required"]["rust"]
    assert "http.json" not in report["required"]["cpp"]


# ─── Contract version ────────────────────────────────────────────────────────

_CONTRACT_DECLARATIONS = {
    "typescript": "export const AFD_CONTRACT_VERSION = '{v}';",
    "python": 'CONTRACT_VERSION: str = "{v}"',
    "rust": 'pub const CONTRACT_VERSION: &str = "{v}";',
    "cpp": 'namespace afd { inline constexpr std::string_view contract_version = "{v}"; }',
}


def _write_contract_repo(root: Path, version: str = "1.0", **overrides: str) -> None:
    """Write spec/VERSION and each language's constant (``overrides`` sets one language's).

    A source that already exists, such as the fake repo's ``lib.rs``, keeps its other lines.
    """
    (root / "spec").mkdir(parents=True, exist_ok=True)
    (root / "spec" / "VERSION").write_text(f"{version}\n", encoding="utf-8")
    for lang, relative in CONTRACT_VERSION_SOURCES.items():
        source = root / relative
        source.parent.mkdir(parents=True, exist_ok=True)
        kept = []
        if source.is_file():
            kept = [
                line
                for line in source.read_text(encoding="utf-8").splitlines()
                if "contract_version" not in line.lower()
            ]
        declaration = _CONTRACT_DECLARATIONS[lang].replace("{v}", overrides.get(lang, version))
        source.write_text("\n".join([*kept, declaration]) + "\n", encoding="utf-8")


def test_read_contract_version_in_every_language():
    assert (
        read_contract_version("typescript", 'export const AFD_CONTRACT_VERSION: string = "2.1";')
        == "2.1"
    )
    assert read_contract_version("python", "CONTRACT_VERSION = '2.1'\n") == "2.1"
    assert read_contract_version("python", "CONTRACT_VERSION: Final[str] = '2.1'\n") == "2.1"
    assert (
        read_contract_version("rust", 'pub const CONTRACT_VERSION: &\'static str = "2.1";') == "2.1"
    )
    assert (
        read_contract_version("cpp", 'inline constexpr std::string_view contract_version = "2.1";')
        == "2.1"
    )


def test_read_contract_version_ignores_comments_and_other_names():
    assert (
        read_contract_version("typescript", "// export const AFD_CONTRACT_VERSION = '0.9';") is None
    )
    assert (
        read_contract_version("typescript", "export const AFD_CONTRACT_VERSION_X = '0.9';") is None
    )
    assert read_contract_version("python", "# CONTRACT_VERSION = '0.9'\nOTHER = '1.0'\n") is None
    assert read_contract_version("python", "def f(:\n") is None
    assert read_contract_version("rust", '/* pub const CONTRACT_VERSION: &str = "0.9"; */') is None
    assert (
        read_contract_version(
            "cpp", '// inline constexpr std::string_view contract_version = "0.9";'
        )
        is None
    )


def test_contract_version_all_match(tmp_path):
    _write_contract_repo(tmp_path, "1.0-rc")
    report = check_contract_version(tmp_path)
    assert report["expected"] == "1.0-rc"
    assert report["versions"] == dict.fromkeys(CONTRACT_VERSION_SOURCES, "1.0-rc")
    assert report["missing"] == []
    assert report["mismatched"] == []
    assert report["gaps"] == 0


def test_contract_version_mismatched_and_missing_constants(tmp_path):
    _write_contract_repo(tmp_path, "1.1", rust="1.0")
    (tmp_path / CONTRACT_VERSION_SOURCES["cpp"]).unlink()

    report = check_contract_version(tmp_path)

    assert report["versions"]["rust"] == "1.0"
    assert report["versions"]["cpp"] is None
    assert report["mismatched"] == ["rust"]
    assert report["missing"] == ["cpp"]
    assert report["gaps"] == 2


def test_contract_version_without_spec_version(tmp_path):
    _write_contract_repo(tmp_path, "1.0")
    (tmp_path / "spec" / "VERSION").unlink()

    report = check_contract_version(tmp_path)

    assert report["missing_spec_version"] is True
    assert report["expected"] is None
    assert report["mismatched"] == []
    assert report["gaps"] == 1


def test_contract_version_constants_are_not_name_parity_exports():
    """The contract check compares these by value; name parity would never match them."""
    assert parse_typescript_exports("export const AFD_CONTRACT_VERSION = '1.0';") == []
    assert parse_python_exports('__all__ = ["CONTRACT_VERSION"]') == []
    assert parse_rust_exports('pub const CONTRACT_VERSION: &str = "1.0";') == []
    assert (
        parse_cpp_exports(
            'namespace afd {\ninline constexpr std::string_view contract_version = "1.0";\n}\n'
        )
        == []
    )


# ─── Integration tests ───────────────────────────────────────────────────────


@pytest.fixture
def fake_repo(tmp_path):
    """Create a minimal fake repo structure with exports, fixtures and vectors."""
    ts_dir = tmp_path / "packages" / "core" / "src"
    ts_dir.mkdir(parents=True)
    (ts_dir / "index.ts").write_text(
        "export type { CommandResult } from './result.js';\n"
        "export { success, failure } from './result.js';\n",
        encoding="utf-8",
    )

    py_dir = tmp_path / "python" / "src" / "afd"
    py_dir.mkdir(parents=True)
    (py_dir / "__init__.py").write_text(
        '__all__ = [\n    "CommandResult",\n    "success",\n    "failure",\n]\n',
        encoding="utf-8",
    )

    rs_dir = tmp_path / "packages" / "rust" / "src"
    rs_dir.mkdir(parents=True)
    (rs_dir / "lib.rs").write_text(
        "pub use result::{\n    success, failure, CommandResult,\n};\n",
        encoding="utf-8",
    )

    cpp_dir = tmp_path / "packages" / "cpp" / "include" / "afd"
    cpp_dir.mkdir(parents=True)
    (cpp_dir / "afd.hpp").write_text('#include "afd/result.hpp"\n', encoding="utf-8")
    (cpp_dir / "result.hpp").write_text(
        "namespace afd {\n"
        "struct CommandResult { bool success = false; };\n"
        "CommandResult success(Json data);\n"
        "CommandResult failure(CommandError error);\n"
        "}  // namespace afd\n",
        encoding="utf-8",
    )

    _write_wire_repo(tmp_path)
    _write_vector_repo(tmp_path)
    _write_contract_repo(tmp_path)
    return tmp_path


@pytest.mark.asyncio
async def test_parity_all_match(fake_repo):
    """When all languages export the same names, gaps should be zero."""
    result = await alfred_parity(str(fake_repo))
    assert result.success is True
    assert result.data["total_gaps"] == 0
    assert result.data["name_gaps"] == 0
    assert result.data["wire_fixtures"]["gaps"] == 0
    assert result.data["vectors"]["gaps"] == 0
    assert result.confidence == 1.0


@pytest.mark.asyncio
async def test_parity_detects_missing(fake_repo):
    """When Python is missing an export, it should be reported."""
    py_init = fake_repo / "python" / "src" / "afd" / "__init__.py"
    py_init.write_text(
        '__all__ = [\n    "CommandResult",\n    "success",\n]\n',
        encoding="utf-8",
    )
    result = await alfred_parity(str(fake_repo))
    assert result.success is True
    assert "failure" in result.data["missing_from_python"]
    assert result.data["total_gaps"] > 0
    assert result.confidence < 1.0


@pytest.mark.asyncio
async def test_parity_detects_empty_cpp_exports(fake_repo):
    """When afd.hpp yields no C++ exports, all TS core exports are reported missing."""
    cpp_header = fake_repo / "packages" / "cpp" / "include" / "afd" / "afd.hpp"
    cpp_header.write_text("// empty header\n", encoding="utf-8")

    result = await alfred_parity(str(fake_repo))

    assert result.success is True
    assert result.data["counts"]["cpp"] == 0
    assert result.data["missing_from_cpp"] == ["command_result", "failure", "success"]
    assert result.data["name_gaps"] == 3
    assert result.data["total_gaps"] == 3
    assert result.confidence < 1.0


@pytest.mark.asyncio
async def test_parity_counts_uncovered_wire_fixtures(fake_repo):
    """A fixture no suite round-trips is a gap, so `alfred parity` exits 1."""
    (fake_repo / "spec" / "wire" / "new-shape.json").write_text("{}", encoding="utf-8")
    result = await alfred_parity(str(fake_repo))
    assert result.data["name_gaps"] == 0
    assert result.data["wire_fixtures"]["uncovered"] == {
        "typescript": ["new-shape.json"],
        "python": ["new-shape.json"],
        "rust": ["new-shape.json"],
        "cpp": ["new-shape.json"],
    }
    assert result.data["total_gaps"] == 4
    assert result.confidence < 1.0


@pytest.mark.asyncio
async def test_parity_counts_uncovered_vectors(fake_repo):
    """A new vector with no language loaders is four parity gaps."""
    _add_vector(fake_repo, "new-vector.json")

    result = await alfred_parity(str(fake_repo))

    assert result.data["name_gaps"] == 0
    assert result.data["vectors"]["uncovered"] == {
        "typescript": ["new-vector.json"],
        "python": ["new-vector.json"],
        "rust": ["new-vector.json"],
        "cpp": ["new-vector.json"],
    }
    assert result.data["total_gaps"] == 4
    assert result.confidence < 1.0


@pytest.mark.asyncio
async def test_parity_counts_contract_version_mismatches(fake_repo):
    """A constant that differs from spec/VERSION is a gap, so `alfred parity` exits 1."""
    _write_contract_repo(fake_repo, "1.0", python="0.9")
    result = await alfred_parity(str(fake_repo))
    assert result.data["name_gaps"] == 0
    assert result.data["contract_version"]["mismatched"] == ["python"]
    assert result.data["total_gaps"] == 1
    assert "python 0.9" in result.reasoning
    assert result.confidence < 1.0


@pytest.mark.asyncio
async def test_parity_missing_files():
    """Running parity on a dir without export files should error."""
    with tempfile.TemporaryDirectory() as d:
        result = await alfred_parity(d)
        assert result.success is False
        assert result.error.code == "NOT_FOUND"


# Name-gap budgets for the real repo. They only go down: lower them when a gap
# closes. Raising one means a language fell further behind TypeScript; do it
# only with a reason in the pull request.
NAME_GAP_BUDGET = {
    # 97 → 98 and 9 → 10: TypeScript's StreamExecutorOptions (the executeStream
    # timeout). Neither language has an executor options type, like ExecutorOptions.
    # 98 → 97: 2.0 removed TypeScript's deprecated resolveReference alias.
    # Rust 10 → 9: afd exports execution_failure.
    # 97 → 88 (#348): afd exports CommandHandler, CommandRegistry,
    # create_command_registry, CommandMiddleware, WarningSeverity, ErrorCode,
    # TimeoutController, create_timeout_controller and create_progress_chunk_with_steps.
    # Python 88 → 103, Rust 9 → 24, C++ 75 → 85: TypeScript's context primitives (#271, #274):
    # Actor, ActorKind, ACTOR_KINDS, isActor, isActorKind, ContextDefaults,
    # withContextDefaults, Clock, ClockInstant, ManualClock, RandomSource, fixedClock,
    # seededRandom, systemClock, systemRandom. Parity tracked in #400 (Python), #401 (Rust)
    # and #402 (C++, which already has a Clock).
    # Python 103 → 88 (#400): all 15 context primitives exported.
    # Rust 24 → 9 (#401): afd exports all 15 context primitives.
    # C++ 85 → 76 (#402): Actor, ActorKind, actor_kinds, is_actor, is_actor_kind,
    # ContextDefaults, with_context_defaults, fixed_clock and SystemRandom. ClockInstant stays
    # missing: C++ clocks take epoch milliseconds only.
    # Python 88 → 101, Rust 9 → 22, C++ 76 → 89: TypeScript's command journal (#273):
    # JournalEntry, JournalRecord, JournalRange, JournalSink, JournalTape,
    # JournalContextDigest, MemoryJournalSink, createContextDigest, journalActor,
    # isJournalEntry, serializeJournal, serializeJournalEntry and parseJournal. Parity tracked
    # in #425 (Python), #426 (Rust) and #427 (C++).
    # Python 101 → 104, Rust 22 → 25, C++ 89 → 92: TypeScript's approval policy (#272):
    # ApprovalDecision, ApprovalPolicy and approvalMode. Parity tracked in #420 (Python),
    # #421 (Rust) and #422 (C++).
    # Python 104 → 91 (#425): the 13 command journal names.
    # Rust 25 → 12 (#426): afd exports the 13 command journal names.
    # Rust 12 → 9 (#421): afd exports ApprovalDecision, ApprovalPolicy and approval_mode.
    # C++ 92 → 79 (#427): afd-cpp exports all 13 command-journal names.
    # Python 91 → 88 (#420): ApprovalDecision, ApprovalPolicy and approval_mode.
    # C++ 79 → 76 (#422): afd-cpp exports ApprovalDecision, ApprovalPolicy and approval_mode.
    # #460 adds client-layer approval hooks; these core-export budgets stay unchanged.
    # D1 (Rust server strategies, meta-tools and contexts) adds Rust-only server and context
    # exports (ContextConfig, ContextStack, register_context_commands, ...): Rust stays at 9.
    # Python 88 → 93, C++ 71 → 76 (Loam phase 5 step 0c): the approval display rules in
    # TypeScript and Rust (approvalDisplay, ApprovalDisplayRefusal, APPROVAL_DISPLAY_LIMITS,
    # hidesCharacters, isHiddenCodePoint). Parity tracked in #1466; lower both when it closes.
    # Python 93 → 94, C++ 76 → 77 (#1971): TaskSupport in TypeScript (matching Rust's TaskSupport).
    # Python 94 → 93 (#1972): TaskSupport exported from afd; MCP Tasks are N/A for C++.
    # Rust 9 → 7 (#1601): afd exports execute_stream and StreamExecutorOptions.
    # Python 93 → 98 (#1758): afd.direct's colliding CommandContext, CommandDefinition,
    # CommandParameter, PipelineStep and PipelineResult were renamed to Direct* with a
    # one-minor deprecation __getattr__ instead of squatting in afd.__all__. Tracked in
    # #550 (Wave 3) to lower once the core types take the root names.
    # Python 98 → 99 (#2263) → 98 (#2264): CommandConfirmationMode now exported in Python, matching
    # TypeScript and Rust; HumanRelay is N/A for C++.
    # Python 98 → 89 (#1535) → 10 (#550 PR 1): executor/exposure exports (#1535) plus Wave 2
    # (handoff reconnect policy + MCP codes/types/helpers), Wave 3 (all non-colliding pipeline
    # types, condition guards and helpers), Wave 4 (similarity helpers) and execution_failure.
    # Remaining 10: the 5 colliding root names deferred to #550 PR 2 until Botcore drops the #2455
    # deprecation shim, plus the 5 approval-display helpers tracked in #1466.
    # Python 10 → 5 (#1466): approval_display, ApprovalDisplayRefusal, APPROVAL_DISPLAY_LIMITS,
    # hides_characters and is_hidden_code_point exported from afd.
    "missing_from_python": 5,
    "missing_from_rust": 7,
    # 73 at first measurement (Phase 5 of the C++ plan). The deferred groups: MCP JSON-RPC
    # types and helpers; the typed pipeline-condition structs and their guards (C++ keeps
    # conditions as validated JSON); telemetry; timeout controllers and streamable commands;
    # the pipeline aggregation helpers; CommandParameter and createCommandRegistry.
    # 73 → 75: commandToolAnnotations and commandResultOutputSchema (MCP tool fields), in
    # the deferred MCP helpers group; the C++ todo backend derives them inline.
    # 76 → 71 (#465): commandResultOutputSchema, in afd/mcp.hpp, closes one gap; the budget had
    # stayed at 76 after the measured count fell to 72 (docs/language-parity.md).
    # 77 → 73 (#547): TelemetryEvent, TelemetrySink, create_telemetry_event and is_telemetry_event
    # in afd/telemetry.hpp close the 4 telemetry core-export gaps.
    # 73 → 74 (#1989): OutputBudget, AFD_OUTPUT_BUDGET_META_KEY, MAX_OUTPUT_BUDGET_BYTES in
    # TypeScript (Python #2186 and Rust export all three; C++ #2187 exports OutputBudget and
    # MAX_OUTPUT_BUDGET_BYTES, using output_budget_meta_key without the afd_ prefix).
    # 74 → 75 (#2263): CommandConfirmationMode in TypeScript (matching Rust; HumanRelay is N/A for C++).
    # 75 → 70 (#1466): approval_display, ApprovalDisplayRefusal, approval_display_limits,
    # hides_characters and is_hidden_code_point exported from afd/approval_display.hpp.
    "missing_from_cpp": 70,
}

# Exports every language must have; if one disappears the parser is broken.
CORE_EXPORTS = {
    "command_result",
    "command_error",
    "success",
    "failure",
    "batch_result",
    "pipeline_result",
    "stream_chunk",
    "create_batch_result",
    "handoff_result",
}


@pytest.mark.asyncio
async def test_parity_on_real_repo():
    """Run parity on the actual AFD repo and hold it to real budgets."""
    ts_file = REPO_ROOT / "packages" / "core" / "src" / "index.ts"
    if not ts_file.exists():
        pytest.skip("Not running from AFD repo root")

    result = await alfred_parity(str(REPO_ROOT))
    assert result.success is True
    data = result.data

    # Every golden wire fixture is round-tripped by all four suites.
    wire = data["wire_fixtures"]
    on_disk = sorted(p.name for p in (REPO_ROOT / "spec" / "wire").glob("*.json"))
    assert wire["fixtures"] == on_disk
    assert len(on_disk) >= 6
    assert wire["missing_suites"] == []
    assert wire["invalid_fixtures"] == []
    assert wire["uncovered"] == {"typescript": [], "python": [], "rust": [], "cpp": []}
    assert wire["gaps"] == 0

    # Every behavior vector is loaded by a designated test suite in all four languages.
    vectors = data["vectors"]
    vectors_on_disk = sorted(p.name for p in (REPO_ROOT / "spec" / "vectors").glob("*.json"))
    assert vectors["fixtures"] == vectors_on_disk
    assert vectors["missing_suites"] == []
    assert vectors["invalid_fixtures"] == []
    assert vectors["uncovered"] == {"typescript": [], "python": [], "rust": [], "cpp": []}
    assert vectors["gaps"] == 0

    # The parsers find the core surface in every language.
    for language, entries in (
        (
            "typescript",
            parse_typescript_exports(ts_file.read_text(encoding="utf-8"), ts_file.parent),
        ),
        (
            "python",
            parse_python_exports(
                (REPO_ROOT / "python/src/afd/__init__.py").read_text(encoding="utf-8")
            ),
        ),
        (
            "rust",
            parse_rust_exports(
                (REPO_ROOT / "packages/rust/src/lib.rs").read_text(encoding="utf-8"),
                REPO_ROOT / "packages/rust/src",
            ),
        ),
        (
            "cpp",
            parse_cpp_exports(
                (REPO_ROOT / "packages/cpp/include/afd/afd.hpp").read_text(encoding="utf-8"),
                REPO_ROOT / "packages/cpp/include",
            ),
        ),
    ):
        # Python's root PipelineResult was previously afd.direct's colliding dataclass (#1758);
        # it stays in __getattr__ with a deprecation warning until #550 Wave 3 exports the core type.
        expected_core = CORE_EXPORTS - ({"pipeline_result"} if language == "python" else set())
        missing = expected_core - {e.normalized for e in entries}
        assert not missing, f"{language} parser lost core exports: {sorted(missing)}"
        assert all(e.name.isidentifier() for e in entries), language

    # Every language declares the contract version in spec/VERSION.
    contract = data["contract_version"]
    assert (
        contract["expected"] == (REPO_ROOT / "spec" / "VERSION").read_text(encoding="utf-8").strip()
    )
    assert contract["missing"] == []
    assert contract["mismatched"] == []
    assert contract["gaps"] == 0

    # Name gaps stay within budget.
    for key, budget in NAME_GAP_BUDGET.items():
        assert len(data[key]) <= budget, (
            f"{key} grew to {len(data[key])} (budget {budget}): {data[key]}"
        )
