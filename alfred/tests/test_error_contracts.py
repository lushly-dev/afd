"""Tests for alfred_error_contracts command (maintain-gates red/green/control suite)."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest
from botcore import create_host_mcp_server
from click.testing import CliRunner

from alfred.cli import main
from alfred.commands.error_contracts import (
    RULE_ID,
    alfred_error_contracts,
    parse_py_error_contracts,
    parse_ts_error_contracts,
    validate_contracts,
)
from alfred.host import build_alfred_host

REPO_ROOT = Path(__file__).resolve().parents[2]


# ─── Maintain-gates: planted fault -> red -> remove -> green + control ───────


@pytest.mark.asyncio
async def test_ts_planted_fault_red_then_green_with_noop_control(tmp_path: Path):
    """Plant an undeclared TS error code, prove red, remove/declare, prove green."""
    control = tmp_path / "control.ts"
    control.write_text(
        "export const okCmd = defineCommand({\n"
        "  name: 'item-get',\n"
        "  description: 'Get an item',\n"
        "  errors: ['NOT_FOUND'],\n"
        "  async handler(input) {\n"
        "    if (!input.id) return failure({ code: 'NOT_FOUND', message: 'missing' });\n"
        "    return success({ code: 'SUCCESS_PAYLOAD_CODE' });\n"
        "  },\n"
        "});\n",
        encoding="utf-8",
    )

    baseline = await alfred_error_contracts(str(tmp_path))
    assert baseline.success is True
    assert baseline.data["passed"] is True
    assert baseline.data["commands_checked"] == 1
    assert baseline.data["violation_count"] == 0

    # Plant violation one directory level deeper
    nested = tmp_path / "sub" / "commands"
    nested.mkdir(parents=True)
    planted = nested / "update.ts"
    planted.write_text(
        "export const updateCmd = defineCommand({\n"
        "  name: 'item-update',\n"
        "  description: 'Update an item',\n"
        "  errors: ['NOT_FOUND'],\n"
        "  async handler(input) {\n"
        "    if (input.locked) {\n"
        "      return failure({ code: 'CONFLICT', message: 'Item is locked' });\n"
        "    }\n"
        "    return success({ ok: true });\n"
        "  },\n"
        "});\n",
        encoding="utf-8",
    )

    red = await alfred_error_contracts(str(tmp_path))
    assert red.success is True
    assert red.data["passed"] is False
    assert red.data["commands_checked"] == 2
    assert red.data["violation_count"] == 1
    assert red.data["suggestion"]
    assert red.suggestions
    [violation] = red.data["violations"]
    assert violation["command"] == "item-update"
    assert violation["code"] == "CONFLICT"
    assert violation["rule"] == RULE_ID
    assert violation["file"] == str(planted)
    assert violation["line"] == 7
    assert violation["declared"] == ["NOT_FOUND"]

    # Declare the error code -> green
    planted.write_text(
        planted.read_text(encoding="utf-8").replace(
            "errors: ['NOT_FOUND']", "errors: ['NOT_FOUND', 'CONFLICT']"
        ),
        encoding="utf-8",
    )
    green = await alfred_error_contracts(str(tmp_path))
    assert green.success is True
    assert green.data["passed"] is True
    assert green.data["commands_checked"] == 2
    assert green.data["violation_count"] == 0
    assert "suggestion" not in green.data


@pytest.mark.asyncio
async def test_python_planted_fault_red_then_green_with_noop_control(tmp_path: Path):
    """Plant an undeclared Python error code, prove red, remove, prove green."""
    control = tmp_path / "control.py"
    control.write_text(
        '@server.command(name="note-get", description="Get a note", errors=["NOT_FOUND"])\n'
        "async def get_note(input):\n"
        '    if not input: return error("NOT_FOUND", "missing", suggestion="check id")\n'
        '    return success({"code": "IGNORED_IN_SUCCESS"})\n',
        encoding="utf-8",
    )
    assert (await alfred_error_contracts(str(tmp_path))).data["passed"] is True

    planted = tmp_path / "deep" / "notes.py"
    planted.parent.mkdir()
    planted.write_text(
        '@server.command(name="note-delete", description="Delete a note", errors=["NOT_FOUND"])\n'
        "async def delete_note(input):\n"
        '    return error("FORBIDDEN", "cannot delete", suggestion="ask owner")\n',
        encoding="utf-8",
    )

    red = await alfred_error_contracts(str(tmp_path))
    assert red.data["passed"] is False
    assert red.data["commands_checked"] == 2
    assert red.data["python_commands"] == 2
    assert red.data["violation_count"] == 1
    [violation] = red.data["violations"]
    assert violation["command"] == "note-delete"
    assert violation["code"] == "FORBIDDEN"
    assert violation["rule"] == RULE_ID
    assert violation["file"] == str(planted)
    assert violation["line"] == 3

    planted.write_text(
        '@server.command(name="note-delete", description="Delete a note", errors=["NOT_FOUND", "FORBIDDEN"])\n'
        "async def delete_note(input):\n"
        '    return error("FORBIDDEN", "cannot delete", suggestion="ask owner")\n',
        encoding="utf-8",
    )
    green = await alfred_error_contracts(str(tmp_path))
    assert green.data["passed"] is True
    assert green.data["violation_count"] == 0


# ─── TypeScript parser & helper resolution ───────────────────────────────────


def test_ts_helpers_factories_empty_errors_and_success_exclusion():
    source = """
function makeNotFound(id: string) {
  return { code: 'NOT_FOUND', message: `Missing ${id}` };
}

function failWith(code: string, message: string) {
  return failure({ code, message });
}

function cycleA() { return cycleB(); }
function cycleB() { return cycleA(); }

export const cmdA = defineCommandWithSchema<In, Out>({
  name: 'cmd-a',
  errors: [],
  handler: async (input) => {
    if (input.a) return failure(makeNotFound(input.a));
    if (input.b) return failWith('RATE_EXCEEDED', 'slow down');
    if (input.c) return failure(createError('BAD_STATE', 'bad'));
    if (input.d) return rateLimitError(10);
    if (input.e) return cycleA();
    return success({ code: 'FAKE_SUCCESS_CODE', warnings: [{ code: 'OLD_SEED' }] });
  },
});

export const noContract = defineCommand({
  name: 'cmd-no-errors-list',
  async handler() {
    return failure({ code: 'ANYTHING', message: 'skipped because no errors list' });
  },
});
"""
    contracts = parse_ts_error_contracts(source, "helpers.ts")
    assert [c.name for c in contracts] == ["cmd-a"]
    violations = validate_contracts(contracts)
    by_code = {v.code: v for v in violations}
    assert set(by_code) == {"NOT_FOUND", "RATE_EXCEEDED", "BAD_STATE", "RATE_LIMITED"}
    assert by_code["NOT_FOUND"].helper == "makeNotFound"
    assert by_code["RATE_EXCEEDED"].helper == "failWith"


def test_ts_universal_and_conditional_framework_codes():
    source = """
export const withOptions = defineCommand({
  name: 'with-options',
  approval: 'required',
  output: outputSchema,
  outputBudget: { defaultBytes: 1024 },
  confirmationMode: 'host-verified',
  idempotency: 'keyed',
  errors: [],
  async handler(input) {
    if (input.a) return failure({ code: 'VALIDATION_ERROR', message: 'v' });
    if (input.b) return failure({ code: 'INTERNAL_ERROR', message: 'i' });
    if (input.c) return failure({ code: 'COMMAND_EXECUTION_ERROR', message: 'c' });
    if (input.d) return failure({ code: 'APPROVAL_REQUIRED', message: 'a' });
    if (input.e) return failure({ code: 'OUTPUT_VALIDATION_ERROR', message: 'o' });
    if (input.f) return failure({ code: 'OUTPUT_BUDGET_EXCEEDED', message: 'b' });
    if (input.g) return failure({ code: 'CONFIRMATION_REQUIRED', message: 'm' });
    if (input.h) return failure({ code: 'IDEMPOTENCY_KEY_REUSED', message: 'k' });
    return success({});
  },
});

export const withoutOptions = defineCommand({
  name: 'without-options',
  approval: 'not-required',
  errors: [],
  async handler(input) {
    if (input.a) return failure({ code: 'APPROVAL_REQUIRED', message: 'a' });
    if (input.b) return failure({ code: 'OUTPUT_VALIDATION_ERROR', message: 'o' });
    if (input.c) return failure({ code: 'IDEMPOTENCY_KEY_REUSED', message: 'k' });
    return success({});
  },
});
"""
    contracts = parse_ts_error_contracts(source, "framework.ts")
    violations = validate_contracts(contracts)
    assert [(v.command, v.code) for v in violations] == [
        ("without-options", "APPROVAL_REQUIRED"),
        ("without-options", "OUTPUT_VALIDATION_ERROR"),
        ("without-options", "IDEMPOTENCY_KEY_REUSED"),
    ]


def test_ts_constants_spreads_handler_reference_and_raw_failure():
    source = """
const BASE = ['NOT_FOUND'] as const;
const MyErrors = { LOCKED: 'LOCKED' } as const;

async function handleDelete(input: any) {
  if (input.locked) return { success: false, error: { code: MyErrors.LOCKED, message: 'locked' } };
  if (input.missing) return failure({ code: ErrorCodes.NOT_FOUND, message: 'missing' });
  if (input.extra) return error('UNDECLARED_RAW', 'raw');
  return success({});
}

export const del = defineCommand({
  name: 'item-delete',
  errors: [...BASE, MyErrors.LOCKED],
  handler: handleDelete,
});
"""
    contracts = parse_ts_error_contracts(source, "refs.ts")
    assert len(contracts) == 1
    violations = validate_contracts(contracts)
    assert [(v.command, v.code) for v in violations] == [("item-delete", "UNDECLARED_RAW")]


# ─── Python AST parser & helper resolution ───────────────────────────────────


def test_py_helpers_define_command_and_framework_codes():
    source = """
from afd import error, failure, success

BASE_ERRORS = ["NOT_FOUND"]

def _fail(code: str, msg: str):
    return error(code, msg, suggestion="fix")

def _missing():
    return not_found_error("Item", "1")

def _cycle_a():
    return _cycle_b()

def _cycle_b():
    return _cycle_a()

def run_update(input):
    if input == 1:
        return _missing()
    if input == 2:
        return _fail("CONFLICT", "conflict")
    if input == 3:
        return failure(CommandError(code="VALIDATION_ERROR", message="v"))
    if input == 4:
        return error("APPROVAL_REQUIRED", "needs approval")
    if input == 5:
        return _cycle_a()
    return success({"code": "NOT_AN_ERROR"})

update_cmd = define_command(
    name="item-update",
    description="Update an item",
    handler=run_update,
    approval="required",
    errors=[*BASE_ERRORS],
)

@define_command(name="item-clean", description="Clean item", output_schema=dict, errors=[])
async def clean(input):
    if not input:
        return error("OUTPUT_VALIDATION_ERROR", "bad out")
    return success({})
"""
    contracts = parse_py_error_contracts(source, "commands.py")
    assert [c.name for c in contracts] == ["item-update", "item-clean"]
    violations = validate_contracts(contracts)
    assert len(violations) == 1
    assert violations[0].command == "item-update"
    assert violations[0].code == "CONFLICT"
    assert violations[0].helper == "_fail"


def test_py_skips_unparsable_file():
    assert parse_py_error_contracts("def broken(:\n", "broken.py") == []


# ─── Real AFD repo population & zero-violation check ─────────────────────────


@pytest.mark.asyncio
async def test_error_contracts_on_real_afd_repo():
    """Real AFD native areas have a non-empty contract population and zero violations."""
    if not (REPO_ROOT / "packages/examples").is_dir():
        pytest.skip("Not running from the AFD repo")
    host = build_alfred_host(REPO_ROOT)
    result = await host.direct_client().call("alfred_error_contracts")
    assert result.success is True
    assert result.data["commands_checked"] >= 50
    assert result.data["passed"] is True
    assert result.data["violation_count"] == 0
    assert result.metadata.quality["status"] == "passed"


# ─── File filtering, errors, host, MCP, CLI & check-plan integration ─────────


@pytest.mark.asyncio
async def test_error_contracts_skips_test_files_and_missing_path(tmp_path: Path):
    (tmp_path / "sample.test.ts").write_text(
        "defineCommand({ name: 'toy', errors: [], handler: () => failure({ code: 'X' }) });\n",
        encoding="utf-8",
    )
    res = await alfred_error_contracts(str(tmp_path))
    assert res.success is True
    assert res.data["commands_checked"] == 0
    assert res.data["verdict"] == "unavailable"
    assert res.data["passed"] is False

    missing = await alfred_error_contracts("/nonexistent/path/error-contracts-xyz")
    assert missing.success is False
    assert missing.error is not None
    assert missing.error.code == "NOT_FOUND"
    assert missing.error.suggestion


@pytest.mark.asyncio
async def test_error_contracts_host_mcp_cli_and_plan_routes(tmp_path: Path):
    (tmp_path / "packages/core/src").mkdir(parents=True)
    (tmp_path / "packages/core/src/index.ts").write_text("export const v = 1;\n", encoding="utf-8")
    (tmp_path / "spec").mkdir()
    (tmp_path / "spec/VERSION").write_text("1.0.0\n", encoding="utf-8")
    cmd_file = tmp_path / "packages/core/src/cmd.ts"
    cmd_file.write_text(
        "export const c = defineCommand({\n"
        "  name: 'core-ping',\n"
        "  errors: [],\n"
        "  async handler() { return failure({ code: 'OFFLINE', message: 'offline' }); },\n"
        "});\n",
        encoding="utf-8",
    )

    host = build_alfred_host(tmp_path)
    direct = await host.direct_client().call("alfred_error_contracts")
    kebab = await host.direct_client().call("alfred-error-contracts")
    assert direct.success is True
    assert direct.data["passed"] is False
    assert direct.data["violation_count"] == 1
    assert direct.metadata.quality["status"] == "failed"
    assert kebab.data == direct.data

    mcp_raw = await create_host_mcp_server(host).call_tool(
        "afd-call", {"command": "alfred-error-contracts"}
    )
    blocks = mcp_raw.content if hasattr(mcp_raw, "content") else mcp_raw[0]
    mcp_payload = json.loads(blocks[0].text)
    assert mcp_payload["metadata"]["quality"]["status"] == "failed"
    assert mcp_payload["data"]["violations"][0]["code"] == "OFFLINE"

    cli = await asyncio.to_thread(
        CliRunner().invoke, main, ["--workspace", str(tmp_path), "error-contracts"]
    )
    assert cli.exit_code == 1
    assert json.loads(cli.output)["metadata"]["quality"]["status"] == "failed"

    plan = await host.execute(
        "alfred-check-plan", {"checks": [{"command": "alfred_error_contracts"}]}
    )
    assert plan.metadata.quality["status"] == "failed"

    # Empty applicable area returns unavailable, never passed.
    empty_area = tmp_path / "packages/cpp/include"
    empty_area.mkdir(parents=True)
    empty_res = await host.execute("alfred-error-contracts", {"path": str(empty_area)})
    assert empty_res.success is True
    assert empty_res.metadata.quality["status"] == "unavailable"
    assert empty_res.data["passed"] is False

    cmd_file.write_text(
        cmd_file.read_text(encoding="utf-8").replace("errors: []", "errors: ['OFFLINE']"),
        encoding="utf-8",
    )
    cli_ok = await asyncio.to_thread(
        CliRunner().invoke, main, ["--workspace", str(tmp_path), "error-contracts"]
    )
    assert cli_ok.exit_code == 0, cli_ok.output
    assert json.loads(cli_ok.output)["metadata"]["quality"]["status"] == "passed"


# ─── Review-hardened regressions (cross-file helpers, false positives, scoping, symlinks) ──


def test_real_seed_library_variety_retire_catches_removed_conflict_via_imported_refuse():
    repo_root = Path(__file__).resolve().parents[2]
    varieties = repo_root / "packages/examples/seed-library/src/commands/varieties.ts"
    original = varieties.read_text(encoding="utf-8")
    mutated = original.replace(
        "errors: ['NOT_FOUND', 'CONFLICT', 'CONFIRMATION_REQUIRED', 'FORBIDDEN'],",
        "errors: ['NOT_FOUND', 'CONFIRMATION_REQUIRED', 'FORBIDDEN'],",
    )
    assert mutated != original

    contracts = parse_ts_error_contracts(mutated, str(varieties), boundary=repo_root)
    violations = validate_contracts(contracts)
    assert any(v.command == "variety-retire" and v.code == "CONFLICT" for v in violations)


def test_ts_string_literals_named_array_scoping_generics_and_typed_arrows():
    src = """
    const SHARED_ERRORS = ['EXPECTED'] as const;
    const typedHelper: (c: string) => CommandResult<never> = (c) => error<string>(c, 'msg');
    const makeErrObj = (c: string) => ({ code: c, message: 'obj' });

    const cmdA = defineCommand({
      name: 'cmd-a',
      errors: SHARED_ERRORS,
      async handler() {
        const LOCAL_CODE = 'EXPECTED';
        const doc = "example: failure({ code: 'FAKE_IN_STRING' })";
        if (Math.random() > 0.5) return typedHelper(LOCAL_CODE);
        return failure(makeErrObj('UNDECLARED_OBJ'));
      },
    });

    const cmdB = defineCommand({
      name: 'cmd-b',
      errors: [],
      async handler() {
        const LOCAL_CODE = 'LEAK_CHECK';
        return error<never>(LOCAL_CODE, 'boom');
      },
    });
    """
    contracts = parse_ts_error_contracts(src, "sample.ts")
    assert {c.name for c in contracts} == {"cmd-a", "cmd-b"}
    violations = validate_contracts(contracts)
    pairs = {(v.command, v.code) for v in violations}
    assert ("cmd-a", "FAKE_IN_STRING") not in pairs
    assert ("cmd-a", "EXPECTED") not in pairs
    assert ("cmd-a", "UNDECLARED_OBJ") in pairs
    assert ("cmd-b", "LEAK_CHECK") in pairs
    assert ("cmd-b", "EXPECTED") not in pairs


def test_py_ignores_logger_error_and_catches_failure_err_kwarg():
    src = """
import logging
from afd import CommandError, failure, success

logger = logging.getLogger(__name__)

@server.command(name="py-log-ok", errors=[])
async def py_log_ok():
    logger.error("Cache miss")
    logging.error("Background notice")
    return success({"ok": True})

@server.command(name="py-failure-kwarg", errors=[])
async def py_failure_kwarg():
    return failure(err=CommandError("MISSING_CODE", "boom"))
"""
    contracts = parse_py_error_contracts(src, "sample.py")
    violations = validate_contracts(contracts)
    assert [(v.command, v.code) for v in violations] == [("py-failure-kwarg", "MISSING_CODE")]


@pytest.mark.asyncio
async def test_error_contracts_symlink_escape_and_parse_error(tmp_path: Path):
    outside = tmp_path / "outside"
    outside.mkdir()
    secret = outside / "escaped.ts"
    secret.write_text(
        "export const c = defineCommand({ name: 'esc', errors: [], handler: () => failure({ code: 'SECRET' }) });\n",
        encoding="utf-8",
    )

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "ok.ts").write_text(
        "export const ok = defineCommand({ name: 'ok', errors: ['BAD'], handler: () => error('BAD', 'bad') });\n",
        encoding="utf-8",
    )
    (workspace / "link.ts").symlink_to(secret)

    contained = await alfred_error_contracts(str(workspace))
    assert contained.data["passed"] is True
    assert contained.data["commands_checked"] == 1
    assert contained.data["violations"] == []

    # Python syntax error in a file with command+errors marks verdict unavailable.
    (workspace / "broken.py").write_text("@server.command(errors=[\n", encoding="utf-8")
    broken = await alfred_error_contracts(str(workspace))
    assert broken.data["verdict"] == "unavailable"
    assert broken.data["passed"] is False
    assert broken.data["scan_error_count"] == 1


@pytest.mark.asyncio
async def test_imported_handlers_and_multi_area_failure_suggestion(tmp_path: Path):
    # TS imported `handler: runCmd` calling a helper private to `handlers.ts`
    ts_dir = tmp_path / "packages/examples/src"
    ts_dir.mkdir(parents=True)
    (tmp_path / "packages/core/src").mkdir(parents=True)
    (tmp_path / "packages/core/src/index.ts").write_text("export const v = 1;\n", encoding="utf-8")
    (tmp_path / "spec").mkdir()
    (tmp_path / "spec/VERSION").write_text("1.0.0\n", encoding="utf-8")

    (ts_dir / "handlers.ts").write_text(
        "function privateFail() { return error('PRIVATE_ERR', 'boom'); }\n"
        "export async function runCmd() { return privateFail(); }\n",
        encoding="utf-8",
    )
    (ts_dir / "cmd.ts").write_text(
        "import { runCmd } from './handlers.js';\n"
        "export const c = defineCommand({\n"
        "  name: 'imported-ts',\n"
        "  errors: [],\n"
        "  handler: runCmd,\n"
        "});\n",
        encoding="utf-8",
    )

    # Python relative import helper AND imported `handler=run_cmd`
    py_dir = tmp_path / "python/pkg"
    py_dir.mkdir(parents=True)
    (py_dir / "__init__.py").write_text("", encoding="utf-8")
    (py_dir / "handlers.py").write_text(
        "from afd import error\n"
        "def _private_py():\n"
        "    return error('PY_PRIVATE_ERR', 'boom')\n"
        "async def run_cmd():\n"
        "    return _private_py()\n",
        encoding="utf-8",
    )
    (py_dir / "cmd.py").write_text(
        "from .handlers import run_cmd\n"
        "define_command(name='imported-py', errors=[], handler=run_cmd)\n",
        encoding="utf-8",
    )

    host = build_alfred_host(tmp_path)
    res = await host.execute("alfred-error-contracts")
    assert res.success is True
    assert res.data["verdict"] == "failed"
    assert res.data["passed"] is False
    codes = {(v["command"], v["code"]) for v in res.data["violations"]}
    assert ("imported-ts", "PRIVATE_ERR") in codes
    assert ("imported-py", "PY_PRIVATE_ERR") in codes
    # Must report the undeclared-error suggestion, NOT packages/core's empty-scan suggestion.
    assert "declared `errors` list" in res.data["suggestion"]
    assert "empty scan" not in res.data["suggestion"].lower()
    assert res.suggestions == [res.data["suggestion"]]


@pytest.mark.asyncio
@pytest.mark.parametrize("filename", ["cmd.ts", "cmd.py"])
async def test_single_file_sibling_helper(tmp_path: Path, filename: str):
    (tmp_path / "helper.ts").write_text(
        "export function failHelper() { return error('UNDECLARED', 'boom'); }",
        encoding="utf-8",
    )
    (tmp_path / "cmd.ts").write_text(
        "import { failHelper } from './helper';\n"
        "defineCommand({ name: 'note-get', errors: [], handler: () => failHelper() });",
        encoding="utf-8",
    )
    (tmp_path / "helper.py").write_text(
        "def fail_helper(): return error('UNDECLARED', 'boom')\n", encoding="utf-8"
    )
    (tmp_path / "cmd.py").write_text(
        "from .helper import fail_helper\n"
        "@server.command(name='note-get', errors=[])\n"
        "async def get_note(): return fail_helper()\n",
        encoding="utf-8",
    )

    target = tmp_path / filename
    result = await alfred_error_contracts(str(target))
    assert result.success
    assert result.data["verdict"] == "failed"
    assert [v["code"] for v in result.data["violations"]] == ["UNDECLARED"]

    restricted = await alfred_error_contracts(str(target), boundary=target)
    assert restricted.success
    assert restricted.data["commands_checked"] == 1
    assert restricted.data["violation_count"] == 0
