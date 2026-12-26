"""The sibling-package runner finds every package's tests and holds declared coverage floors."""

from __future__ import annotations

import importlib.util
import subprocess
import sys
import threading
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "package_tests.py"


@pytest.fixture
def runner(monkeypatch):
    spec = importlib.util.spec_from_file_location("botcore_package_tests", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    # Dataclasses resolve their annotations through the module's entry in sys.modules.
    monkeypatch.setitem(sys.modules, spec.name, module)
    spec.loader.exec_module(module)
    return module


def _package(path: Path, pyproject: str | None = None) -> Path:
    (path / "tests").mkdir(parents=True)
    if pyproject is not None:
        (path / "pyproject.toml").write_text(pyproject, encoding="utf-8")
    return path


def test_the_real_tree_runs_connectors_and_teams_but_not_the_factory(runner):
    found = {path.relative_to(SCRIPT.parents[1]).as_posix() for path in runner.packages()}
    assert {"botcore-connectors", "plugins/botcore-teams"} <= found
    assert any(name.startswith("packages/") for name in found)
    assert "plugins/botcore-factory" not in found
    assert runner.missing_gates() == []


def test_a_new_plugin_runs_without_being_listed(runner, tmp_path):
    _package(tmp_path / "packages" / "botcore-one")
    (tmp_path / "packages" / "no-tests").mkdir()
    _package(tmp_path / "botcore-connectors")
    _package(tmp_path / "plugins" / "botcore-factory")
    _package(tmp_path / "plugins" / "botcore-new")
    found = [path.relative_to(tmp_path).as_posix() for path in runner.packages(tmp_path)]
    assert found == ["packages/botcore-one", "botcore-connectors", "plugins/botcore-new"]


def test_an_own_gate_exemption_for_a_removed_plugin_stops_the_run(runner, tmp_path):
    (tmp_path / "plugins").mkdir()
    assert runner.missing_gates(tmp_path) == ["botcore-factory"]


def test_a_declared_coverage_floor_runs_under_coverage(runner, tmp_path):
    floored = _package(
        tmp_path / "floored", "[tool.coverage.report]\nfail_under = 80\nshow_missing = true\n"
    )
    plain = _package(tmp_path / "plain", "[tool.pytest.ini_options]\ntestpaths = ['tests']\n")
    bare = _package(tmp_path / "bare")
    assert runner.coverage_floor(floored) == 80.0
    assert runner.package_run(floored, tmp_path).args == ("tests", "--cov")
    for package in (plain, bare):
        assert runner.coverage_floor(package) is None
        assert runner.package_run(package, tmp_path).args == ("tests",)
    run = runner.package_run(plain, tmp_path)
    assert run.cwd == plain
    assert run.command()[:4] == [sys.executable, "-m", "pytest", "tests"]


def test_the_integration_scenarios_run_last_without_the_live_tier(runner, tmp_path):
    _package(tmp_path / "packages" / "botcore-one")
    (tmp_path / "plugins").mkdir()
    last = runner.runs(tmp_path)[-1]
    assert last.cwd == tmp_path
    assert last.args == ("tests/integration", "-m", "not live")
    assert (SCRIPT.parents[1] / "tests" / "integration").is_dir()


def test_teams_declares_the_floor_the_runner_enforces(runner):
    teams = SCRIPT.parents[1] / "plugins" / "botcore-teams"
    assert runner.coverage_floor(teams) == 80.0


def _tree(root: Path, *, failing: bool = False, empty: bool = False) -> None:
    """A Botcore-shaped tree: one package, the exempt factory and the integration scenarios."""
    one = _package(root / "packages" / "botcore-one")
    (one / "src").mkdir()
    if not empty:
        verdict = "False" if failing else "True"
        (one / "tests" / "test_one.py").write_text(
            f"def test_one():\n    assert {verdict}\n", encoding="utf-8"
        )
    _package(root / "plugins" / "botcore-factory")
    integration = root / "tests" / "integration"
    integration.mkdir(parents=True)
    (integration / "test_scenario.py").write_text(
        "import pytest\n\n\ndef test_mocked():\n    assert True\n\n\n"
        "@pytest.mark.live\ndef test_live():\n    raise AssertionError('live ran')\n",
        encoding="utf-8",
    )
    (integration / "conftest.py").write_text(
        "def pytest_configure(config):\n    config.addinivalue_line('markers', 'live: real LLM')\n",
        encoding="utf-8",
    )


def test_a_passing_tree_passes_without_running_the_live_tier(runner, tmp_path, capsys):
    _tree(tmp_path)
    assert runner.main(tmp_path) == 0
    out = capsys.readouterr().out
    assert "== packages/botcore-one" in out
    assert "== tests/integration (not live)" in out


def test_a_failing_package_fails_the_run_and_is_named(runner, tmp_path, capsys):
    _tree(tmp_path, failing=True)
    assert runner.main(tmp_path) == 1
    assert "Failed: packages/botcore-one" in capsys.readouterr().err


def test_a_package_whose_tests_collect_nothing_fails_the_run(runner, tmp_path, capsys):
    _tree(tmp_path, empty=True)
    assert runner.main(tmp_path) == 1
    assert "Failed: packages/botcore-one" in capsys.readouterr().err


def test_a_stale_own_gate_stops_the_run_before_any_test(runner, tmp_path, capsys):
    _tree(tmp_path)
    (tmp_path / "plugins" / "botcore-factory" / "tests").rmdir()
    assert runner.main(tmp_path) == 1
    captured = capsys.readouterr()
    assert "OWN_GATE names plugins that do not exist: botcore-factory" in captured.err
    assert "==" not in captured.out


def _run_line(out: str) -> list[str]:
    return [line for line in out.splitlines() if line.startswith("== ")]


def test_only_runs_the_named_files_as_their_package_does(runner):
    """Every sibling package, and the integration scenarios, replay from the one definition."""
    root = SCRIPT.parents[1]
    whole = runner.runs()
    assert len(whole) == len(runner.packages()) + 1
    for run in whole:
        file = next((run.cwd / run.args[0]).rglob("test_*.py"))
        replay = runner.replay_run([file.relative_to(root).as_posix()])
        rest = tuple(arg for arg in run.args[1:] if arg != "--cov")
        assert (replay.label, replay.cwd) == (run.label, run.cwd)
        # The same arguments, with the files for the folder: a file cannot meet a package's floor.
        assert replay.args == (file.relative_to(run.cwd).as_posix(), *rest, "-rA")


@pytest.mark.parametrize("failing", [False, True])
def test_only_reports_each_case_and_ignores_the_coverage_floor(runner, tmp_path, capfd, failing):
    _tree(tmp_path, failing=failing)
    one = tmp_path / "packages" / "botcore-one"
    (one / "pyproject.toml").write_text(
        "[tool.pytest.ini_options]\n[tool.coverage.report]\nfail_under = 100\n", encoding="utf-8"
    )
    (one / "tests" / "test_two.py").write_text("raise RuntimeError\n", encoding="utf-8")
    assert runner.main(tmp_path, ["packages/botcore-one/tests/test_one.py"]) == int(failing)
    out = capfd.readouterr().out
    assert _run_line(out)[0] == "== packages/botcore-one"
    assert f"{'FAILED' if failing else 'PASSED'} tests/test_one.py::test_one" in out
    assert "test_two" not in out and "test_scenario" not in out


@pytest.mark.parametrize(
    ("files", "named"),
    [
        (["plugins/botcore-factory/tests/test_a.py"], "plugins/botcore-factory"),
        (["packages/botcore-gone/tests/test_a.py"], "packages/botcore-gone"),
        (["packages/botcore-one/tests/../../../x.py"], "x.py"),
        (["packages/botcore-one/src/a.py"], "packages/botcore-one/src/a.py"),
        (
            ["packages/botcore-one/tests/test_one.py", "tests/integration/test_scenario.py"],
            "more than one package",
        ),
    ],
)
def test_only_refuses_by_name_what_it_cannot_replay(runner, tmp_path, capfd, files, named):
    _tree(tmp_path)
    assert runner.main(tmp_path, files) == runner.NOT_SUPPORTED
    captured = capfd.readouterr()
    assert captured.err.startswith("package_tests: not supported: ")
    assert named in captured.err
    assert "==" not in captured.out


def _concurrent_tree(root: Path, *, beta_fails: bool = False) -> None:
    """Two sibling packages where alpha waits for beta, forcing reverse completion order."""
    gate = root / "gate"
    gate.mkdir()
    alpha = _package(root / "packages" / "botcore-alpha")
    (alpha / "src").mkdir()
    (alpha / "tests" / "test_alpha.py").write_text(
        "import time\n"
        "from pathlib import Path\n\n\n"
        "def test_alpha():\n"
        f"    marker = Path({str(gate / 'beta.done')!r})\n"
        "    deadline = time.monotonic() + 10.0\n"
        "    while not marker.exists() and time.monotonic() < deadline:\n"
        "        time.sleep(0.02)\n"
        "    assert marker.exists(), 'beta did not run concurrently with alpha'\n",
        encoding="utf-8",
    )
    beta = _package(root / "packages" / "botcore-beta")
    (beta / "src").mkdir()
    beta_conftest = (
        "import sys\n"
        "from pathlib import Path\n\n\n"
        "def pytest_sessionfinish(session, exitstatus):\n"
        f"    Path({str(gate / 'beta.done')!r}).write_text('done', encoding='utf-8')\n"
    )
    if beta_fails:
        beta_conftest += (
            "\n\ndef pytest_configure(config):\n    sys.stderr.write('beta stderr note\\n')\n"
        )
        beta_body = "def test_beta():\n    assert False, 'beta boom'\n"
    else:
        beta_body = "def test_beta():\n    assert True\n"
    (beta / "tests" / "conftest.py").write_text(beta_conftest, encoding="utf-8")
    (beta / "tests" / "test_beta.py").write_text(beta_body, encoding="utf-8")
    _package(root / "plugins" / "botcore-factory")
    integration = root / "tests" / "integration"
    integration.mkdir(parents=True)
    (integration / "test_scenario.py").write_text(
        "def test_mocked():\n    assert True\n", encoding="utf-8"
    )


def _sections(out: str) -> list[str]:
    sections: list[str] = []
    for line in out.splitlines(keepends=True):
        if line.startswith("== "):
            sections.append(line[3:])
        else:
            assert sections, f"unexpected output before first header: {line!r}"
            sections[-1] += line
    return sections


def test_suites_run_concurrently_and_print_in_order(runner, tmp_path, capsys):
    _concurrent_tree(tmp_path)
    assert runner.main(tmp_path) == 0
    out = capsys.readouterr().out
    assert _run_line(out) == [
        "== packages/botcore-alpha",
        "== packages/botcore-beta",
        "== tests/integration (not live)",
    ]
    sections = _sections(out)
    assert len(sections) == 3
    for label, section in zip(
        ("packages/botcore-alpha", "packages/botcore-beta", "tests/integration (not live)"),
        sections,
        strict=True,
    ):
        assert section.startswith(f"{label}\n")
        assert "1 passed" in section


def test_a_failing_concurrent_suite_shows_output_and_keeps_order(runner, tmp_path, capsys):
    _concurrent_tree(tmp_path, beta_fails=True)
    assert runner.main(tmp_path) == 1
    captured = capsys.readouterr()
    assert _run_line(captured.out) == [
        "== packages/botcore-alpha",
        "== packages/botcore-beta",
        "== tests/integration (not live)",
    ]
    alpha, beta, integration = _sections(captured.out)
    assert alpha.startswith("packages/botcore-alpha\n") and "1 passed" in alpha
    assert beta.startswith("packages/botcore-beta\n") and "beta boom" in beta and "1 failed" in beta
    assert integration.startswith("tests/integration (not live)\n") and "1 passed" in integration
    assert "beta stderr note" in captured.err
    assert "Failed: packages/botcore-beta" in captured.err
    assert "packages/botcore-alpha" not in captured.err


def test_header_prints_before_waiting_on_suite(runner, tmp_path, monkeypatch):
    _tree(tmp_path)
    header_seen = threading.Event()
    real_stdout = sys.stdout

    class _WatchStdout:
        def write(self, text: str) -> int:
            if "== packages/botcore-one" in text:
                header_seen.set()
            return real_stdout.write(text)

        def flush(self) -> None:
            real_stdout.flush()

    monkeypatch.setattr(sys, "stdout", _WatchStdout())

    def fake_run(command, cwd=None, **kwargs):
        if cwd is not None and Path(cwd).name == "botcore-one":
            assert header_seen.wait(timeout=2.0), "header was not printed before waiting"
        return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

    monkeypatch.setattr(runner.subprocess, "run", fake_run)
    assert runner.main(tmp_path) == 0
