"""Tests for alfred_result_guards command (maintain-gates red/green/control suite)."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest
from botcore import create_host_mcp_server
from click.testing import CliRunner

from alfred.cli import main
from alfred.commands.result_guards import (
    RULE_ID,
    alfred_result_guards,
    scan_js_result_guards,
    scan_py_result_guards,
)
from alfred.host import build_alfred_host

# ─── Maintain-gates: planted fault -> red -> remove -> green + control ───────


@pytest.mark.asyncio
async def test_js_planted_fault_red_then_green_with_noop_control(tmp_path: Path):
    """Plant a JS/TS result-guard fault, prove red with exact metadata, remove, prove green."""
    control = tmp_path / "control.test.ts"
    control.write_text(
        "import { describe, it, expect } from 'vitest';\n"
        "describe('control', () => {\n"
        "  it('asserts result', async () => {\n"
        "    const result = { success: true, data: { id: 1 } };\n"
        "    expect(result.success).toBe(true);\n"
        "    if (!result.success) throw new Error('unexpected failure');\n"
        "    expect(result.data.id).toBe(1);\n"
        "  });\n"
        "});\n",
        encoding="utf-8",
    )

    # No-op control passes
    baseline = await alfred_result_guards(str(tmp_path))
    assert baseline.success is True
    assert baseline.data["passed"] is True
    assert baseline.data["files_checked"] == 1
    assert baseline.data["violation_count"] == 0
    assert baseline.data["violations"] == []

    # Plant violation one directory level deeper to prove recursive traversal
    nested = tmp_path / "nested" / "deep"
    nested.mkdir(parents=True)
    target = nested / "widget.test.ts"
    target.write_text(
        "it('silently skips on failure', async () => {\n"
        "  const result = await runWidget();\n"
        "  if (!result.success) return;\n"
        "  expect(result.data.count).toBe(3);\n"
        "});\n",
        encoding="utf-8",
    )

    red = await alfred_result_guards(str(tmp_path))
    assert red.success is True
    assert red.data["passed"] is False
    assert red.data["files_checked"] == 2
    assert red.data["violation_count"] == 1
    assert red.data["suggestion"]
    assert red.suggestions
    [violation] = red.data["violations"]
    assert violation["file"] == str(target)
    assert violation["line"] == 3
    assert violation["rule"] == RULE_ID
    assert "if (!result.success) return;" in violation["snippet"]

    # Remove planted fault -> green
    target.write_text(
        "it('throws on failure', async () => {\n"
        "  const result = await runWidget();\n"
        "  if (!result.success) throw new Error('expected success');\n"
        "  expect(result.data.count).toBe(3);\n"
        "});\n",
        encoding="utf-8",
    )
    green = await alfred_result_guards(str(tmp_path))
    assert green.success is True
    assert green.data["passed"] is True
    assert green.data["files_checked"] == 2
    assert green.data["violation_count"] == 0
    assert "suggestion" not in green.data


@pytest.mark.asyncio
async def test_python_planted_fault_red_then_green_with_noop_control(tmp_path: Path):
    """Plant a Python result-guard fault, prove red, remove, prove green."""
    control = tmp_path / "test_control.py"
    control.write_text(
        "def test_ok():\n"
        "    result = run_cmd()\n"
        "    assert result.success\n"
        "    assert result.data['ok'] is True\n",
        encoding="utf-8",
    )
    assert (await alfred_result_guards(str(tmp_path))).data["passed"] is True

    planted = tmp_path / "sub" / "orders_test.py"
    planted.parent.mkdir()
    planted.write_text(
        "async def test_order_create():\n"
        "    result = await create_order()\n"
        "    if result.error:\n"
        "        return None\n"
        "    assert result.data['id']\n",
        encoding="utf-8",
    )

    red = await alfred_result_guards(str(tmp_path))
    assert red.success is True
    assert red.data["passed"] is False
    assert red.data["files_checked"] == 2
    assert red.data["violation_count"] == 1
    [violation] = red.data["violations"]
    assert violation["file"] == str(planted)
    assert violation["line"] == 3
    assert violation["rule"] == RULE_ID
    assert "if result.error:" in violation["snippet"]

    planted.write_text(
        "async def test_order_create():\n"
        "    result = await create_order()\n"
        "    assert not result.error\n"
        "    assert result.data['id']\n",
        encoding="utf-8",
    )
    green = await alfred_result_guards(str(tmp_path))
    assert green.data["passed"] is True
    assert green.data["violation_count"] == 0


# ─── JS/TS scanner edge cases ────────────────────────────────────────────────


def test_js_scanner_catches_all_silent_early_return_shapes():
    source = """
it('catches shapes', () => {
  if (!result.success) return;
  if (result.error) { return; }
  if (!res.data)
    return;
  if (error) {
    // just logging is not asserting
    console.warn(error);
    return;
  }
  if (res.success === false) return
});
"""
    violations = scan_js_result_guards(source, "sample.test.ts")
    assert [v.line for v in violations] == [3, 4, 5, 7, 12]
    assert all(v.rule == RULE_ID for v in violations)


def test_js_scanner_ignores_non_empty_returns_comments_strings_and_assertions():
    source = r"""
// if (!result.success) return;
/* if (result.error) { return; } */
const fixture = "if (!result.success) return;";
const tpl = `if (result.error) return;`;
const re = /if \(!result\.success\) 'quote'/;

function helper(result: any, error: any) {
  if (!result.success) return false;
  if (result.success) return 'accepted';
  if (error === undefined) return undefined;
  if (result.error) return expect(result.error.code).toBe('X');
  if (!result.data) return { ok: false };
}

it('handles explicit assertions and nested callbacks', () => {
  if (!result.success) {
    expect(result.error?.code).toBe('NOT_FOUND');
    return;
  }
  if (!result.success) {
    throw new Error('boom');
  }
  if (!result.success) {
    const cb = () => { return; };
    const fn = function() { return; };
    expect(cb).toBeDefined();
    expect(fn).toBeDefined();
  }
  if (result.errorMessage) return;
});
"""
    assert scan_js_result_guards(source, "clean.spec.ts") == []


# ─── Python AST scanner edge cases ───────────────────────────────────────────


def test_py_scanner_catches_guard_variants_in_tests_and_classes():
    source = """
class TestCommands:
    def test_method_guard(self):
        if not result.success:
            return

    async def test_subscript_and_get(self):
        if not result["success"]:
            return None
        if result.get("error"):
            print("ignored")
            return

def test_error_var():
    if error: return
"""
    violations = scan_py_result_guards(source, "test_sample.py")
    assert [v.line for v in violations] == [4, 8, 10, 15]


def test_py_scanner_ignores_helpers_nested_defs_assertions_strings_and_values():
    source = '''
"""Docstring: if not result.success: return"""
# Comment: if result.error: return

def _helper(result):
    if not result.success:
        return None
    return result.data

def test_clean_cases():
    snippet = "if not result.success: return"
    def callback(result):
        if not result.success:
            return
    if not result.success:
        return False
    if result.error:
        assert result.error.code == "NOT_FOUND"
        return
    if not result.data:
        raise AssertionError("no data")
    if result.error:
        pytest.fail("failed")
'''
    assert scan_py_result_guards(source, "test_clean.py") == []


def test_py_scanner_skips_unparsable_file():
    assert scan_py_result_guards("def test_broken(:\n", "test_broken.py") == []


# ─── File filtering & error handling ─────────────────────────────────────────


@pytest.mark.asyncio
async def test_result_guards_skips_non_test_files_and_ignored_dirs(tmp_path: Path):
    (tmp_path / "prod.ts").write_text("if (!result.success) return;\n", encoding="utf-8")
    (tmp_path / "prod.py").write_text(
        "def test_prod():\n    if not result.success: return\n", encoding="utf-8"
    )
    vendor = tmp_path / "node_modules" / "pkg"
    vendor.mkdir(parents=True)
    (vendor / "vendor.test.ts").write_text("if (!result.success) return;\n", encoding="utf-8")

    result = await alfred_result_guards(str(tmp_path))
    assert result.success is True
    assert result.data["files_checked"] == 0
    assert result.data["verdict"] == "unavailable"
    assert result.data["passed"] is False


@pytest.mark.asyncio
async def test_result_guards_missing_path_returns_not_found():
    result = await alfred_result_guards("/nonexistent/path/result-guards-xyz")
    assert result.success is False
    assert result.error is not None
    assert result.error.code == "NOT_FOUND"
    assert result.error.suggestion


# ─── Host, MCP, CLI & check-plan integration ─────────────────────────────────


@pytest.mark.asyncio
async def test_result_guards_host_mcp_cli_and_plan_routes(tmp_path: Path):
    (tmp_path / "packages/core/src").mkdir(parents=True)
    (tmp_path / "packages/core/src/index.ts").write_text("export const v = 1;\n", encoding="utf-8")
    (tmp_path / "spec").mkdir()
    (tmp_path / "spec/VERSION").write_text("1.0.0\n", encoding="utf-8")
    bad_test = tmp_path / "packages/core/src/sample.test.ts"
    bad_test.write_text(
        "it('bad', () => {\n  if (!result.success) return;\n});\n",
        encoding="utf-8",
    )

    host = build_alfred_host(tmp_path)
    direct = await host.direct_client().call("alfred_result_guards")
    kebab = await host.direct_client().call("alfred-result-guards")
    assert direct.success is True
    assert direct.data["passed"] is False
    assert direct.data["violation_count"] == 1
    assert direct.metadata.quality["status"] == "failed"
    assert kebab.data == direct.data

    mcp_raw = await create_host_mcp_server(host).call_tool(
        "afd-call", {"command": "alfred-result-guards"}
    )
    blocks = mcp_raw.content if hasattr(mcp_raw, "content") else mcp_raw[0]
    mcp_payload = json.loads(blocks[0].text)
    assert mcp_payload["metadata"]["quality"]["status"] == "failed"
    assert mcp_payload["data"]["violation_count"] == 1

    cli = await asyncio.to_thread(
        CliRunner().invoke, main, ["--workspace", str(tmp_path), "result-guards"]
    )
    assert cli.exit_code == 1
    assert json.loads(cli.output)["metadata"]["quality"]["status"] == "failed"

    plan = await host.execute(
        "alfred-check-plan", {"checks": [{"command": "alfred_result_guards"}]}
    )
    assert plan.metadata.quality["status"] == "failed"

    # Empty applicable area returns unavailable, never passed.
    empty_area = tmp_path / "packages/cpp/include"
    empty_area.mkdir(parents=True)
    empty_res = await host.execute("alfred-result-guards", {"path": str(empty_area)})
    assert empty_res.success is True
    assert empty_res.metadata.quality["status"] == "unavailable"
    assert empty_res.data["passed"] is False

    # Remove violation -> passes across CLI and plan
    bad_test.write_text(
        "it('good', () => {\n  if (!result.success) throw new Error('fail');\n});\n",
        encoding="utf-8",
    )
    cli_ok = await asyncio.to_thread(
        CliRunner().invoke, main, ["--workspace", str(tmp_path), "result-guards"]
    )
    assert cli_ok.exit_code == 0, cli_ok.output
    assert json.loads(cli_ok.output)["metadata"]["quality"]["status"] == "passed"


# ─── Review-hardened regressions (else, conditional throw, narrowing, symlinks, real repo) ──


def test_js_catches_else_branch_and_conditional_throw_before_return():
    else_src = """
    it('returns silently in else', async () => {
      const result = await call();
      if (result.success) {
        expect(result.data).toBeDefined();
      } else {
        return;
      }
    });
    """
    else_hits = scan_js_result_guards(else_src, "else.test.ts")
    assert len(else_hits) == 1

    cond_throw_src = """
    it('conditional throw does not protect return', async () => {
      const result = await call();
      if (!result.success) {
        if (debug) throw new Error('debug');
        return;
      }
    });
    """
    cond_hits = scan_js_result_guards(cond_throw_src, "cond.test.ts")
    assert len(cond_hits) == 1


def test_js_allows_narrowing_after_throwing_assertion_and_foreach_callback_and_jsx():
    safe_src = """
    it('narrows after expect and uses forEach and JSX', async () => {
      const parsed = parse();
      expect(parsed.success).toBe(true);
      if (!parsed.success) return;

      const parsedWithMsg = parse();
      expect(parsedWithMsg.success, parsedWithMsg.success ? '' : parsedWithMsg.error).toBe(true);
      if (!parsedWithMsg.success) return;

      const error = findError();
      expect(error).toBeDefined();
      if (!error) return;

      items.forEach((item) => {
        if (!item.error) return;
        seen.push(item.error);
      });

      const el = <Button>Ok</Button>;
      expect(el).toBeDefined();
    });
    """
    assert scan_js_result_guards(safe_src, "safe.test.tsx") == []


def test_py_catches_else_branch_and_try_except_and_allows_assert_narrowing():
    bad_else = (
        "def test_else():\n"
        "    if result.success:\n"
        "        assert result.data\n"
        "    else:\n"
        "        return\n"
    )
    assert len(scan_py_result_guards(bad_else, "test_else.py")) == 1

    bad_try = (
        "def test_try_except():\n"
        "    if not result.success:\n"
        "        try:\n"
        "            log()\n"
        "        except RuntimeError:\n"
        "            return\n"
    )
    assert len(scan_py_result_guards(bad_try, "test_try.py")) == 1

    safe_narrow = (
        "def test_narrow():\n"
        "    assert result.success\n"
        "    if not result.success:\n"
        "        return\n"
    )
    assert scan_py_result_guards(safe_narrow, "test_narrow.py") == []


@pytest.mark.asyncio
async def test_result_guards_containment_parse_error_and_real_repo(tmp_path: Path):
    outside = tmp_path / "outside"
    outside.mkdir()
    secret = outside / "secret.test.ts"
    secret.write_text("if (!result.success) return; // SECRET_OUTSIDE_LINE\n", encoding="utf-8")

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "good.test.ts").write_text(
        "it('ok', () => { expect(1).toBe(1); });\n", encoding="utf-8"
    )
    (workspace / "escape.test.ts").symlink_to(secret)

    contained = await alfred_result_guards(str(workspace))
    assert contained.data["passed"] is True
    assert contained.data["files_checked"] == 1
    assert contained.data["violations"] == []

    # Direct symlinked root directory escaping an explicit boundary is refused cleanly.
    linked_dir = workspace / "linked-outside"
    linked_dir.symlink_to(outside)
    escaped_root = await alfred_result_guards(str(linked_dir), boundary=workspace)
    assert escaped_root.data["files_checked"] == 0
    assert escaped_root.data["verdict"] == "unavailable"
    assert escaped_root.data["violations"] == []

    # Python syntax error marks verdict unavailable rather than passed.
    (workspace / "test_broken.py").write_text("def test_bad(:\n", encoding="utf-8")
    broken = await alfred_result_guards(str(workspace))
    assert broken.data["verdict"] == "unavailable"
    assert broken.data["passed"] is False
    assert broken.data["scan_error_count"] == 1

    # Real AFD repository passes with >= 500 test files checked.
    repo_root = Path(__file__).resolve().parents[2]
    host = build_alfred_host(repo_root)
    real_res = await host.execute("alfred-result-guards")
    assert real_res.success is True
    assert real_res.data["files_checked"] >= 500
    assert real_res.data["violation_count"] == 0
    assert real_res.metadata.quality["status"] == "passed"
