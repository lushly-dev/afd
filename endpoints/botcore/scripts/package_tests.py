"""Run the tests of Botcore's sibling packages against their sources, and the scenarios that
cross them.

The siblings are the packages under ``packages/``, the ``botcore-connectors`` plugin and the
plugins under ``plugins/`` except those with a gate of their own (``OWN_GATE``: botcore-factory
has its own lock file and workflow). A new plugin's tests therefore run without a change here,
and an ``OWN_GATE`` entry whose plugin is gone stops the run.

Each package's tests run in their own pytest process, from the package's directory: they all
live in a ``tests`` package, so one process would import two ``tests.conftest`` modules and
stop, and each package's own pytest and coverage settings apply. In a full run, all suites run
concurrently and their output is printed in order. A package whose coverage
settings declare ``fail_under`` runs under coverage, so its floor holds. The packages import
each other (botcore-agents uses botcore-llm, and its connector tests the botcore-connectors
plugin), so every ``src`` directory is on the path.

Botcore's integration scenarios (``tests/integration``) drive the agents, LLM and memory
packages together, so they run here rather than with the core tests. Their ``live`` tier calls
the real Copilot CLI and needs its sign-in, so only the tier with a mocked LLM runs.

The ``packages`` dependency group installs what the siblings need beyond Botcore's extras:

    uv sync --frozen --extra dev --extra mcp --extra cdp --group packages
    uv run --frozen python scripts/package_tests.py

``--only <file>...`` runs test files of one package the way the whole run does (same process,
folder, path and arguments), listing each case and leaving out the package's coverage floor. The
repository's ``scripts/report-test-changes.mjs --prove-added`` replays added tests with it. A file
no run here holds is refused by name, with exit code ``NOT_SUPPORTED``.
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
import tempfile
import tomllib
from collections.abc import Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, replace
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PYTEST_ARGS = ("-q", "-p", "no:cacheprovider")
#: Plugins whose tests run in a workflow of their own, with their own environment.
OWN_GATE = frozenset({"botcore-factory"})
#: The integration scenarios, without the tier that needs a signed-in Copilot CLI.
INTEGRATION = ("tests/integration", "-m", "not live")
#: The exit code of ``--only`` for files it cannot replay: outside pytest's own codes (0 to 5).
NOT_SUPPORTED = 64


class UnsupportedError(Exception):
    """``--only`` was given files that no one run here holds."""


@dataclass(frozen=True)
class Run:
    """One pytest process: what it is called, where it runs and its arguments."""

    label: str
    cwd: Path
    args: tuple[str, ...]

    def command(self) -> list[str]:
        return [sys.executable, "-m", "pytest", *self.args, *PYTEST_ARGS]


def _has_tests(path: Path) -> bool:
    return (path / "tests").is_dir()


def packages(root: Path = ROOT) -> list[Path]:
    """Every sibling package with tests: ``packages/*``, the connectors and the plugins."""
    found = sorted(path for path in (root / "packages").iterdir() if _has_tests(path))
    connectors = root / "botcore-connectors"
    if _has_tests(connectors):
        found.append(connectors)
    plugins = root / "plugins"
    if plugins.is_dir():
        found.extend(
            path
            for path in sorted(plugins.iterdir())
            if _has_tests(path) and path.name not in OWN_GATE
        )
    return found


def missing_gates(root: Path = ROOT) -> list[str]:
    """Plugins named in ``OWN_GATE`` that no longer exist: the exemption has outlived them."""
    return sorted(name for name in OWN_GATE if not _has_tests(root / "plugins" / name))


def coverage_floor(package: Path) -> float | None:
    """The ``fail_under`` the package's ``pyproject.toml`` declares for coverage, if any."""
    manifest = package / "pyproject.toml"
    if not manifest.is_file():
        return None
    with manifest.open("rb") as handle:
        config = tomllib.load(handle)
    floor = config.get("tool", {}).get("coverage", {}).get("report", {}).get("fail_under")
    return float(floor) if floor is not None else None


def package_run(package: Path, root: Path = ROOT) -> Run:
    args = ("tests",)
    if coverage_floor(package) is not None:
        # pytest-cov reads the package's own [tool.coverage] settings, fail_under included.
        args += ("--cov",)
    return Run(package.relative_to(root).as_posix(), package, args)


def runs(root: Path = ROOT) -> list[Run]:
    """Each package's tests, then the integration scenarios across them."""
    found = [package_run(package, root) for package in packages(root)]
    return [*found, Run("tests/integration (not live)", root, INTEGRATION)]


def replay_run(files: Sequence[str], root: Path = ROOT) -> Run:
    """The one run of ``runs`` that holds ``files`` (relative to ``root``), limited to them."""
    chosen: Run | None = None
    names: list[str] = []
    known = runs(root)
    for file in files:
        path = Path(os.path.normpath(root / file))
        run = next((run for run in known if path.is_relative_to(run.cwd / run.args[0])), None)
        if run is None:
            raise UnsupportedError(f"{file} is in no package whose tests this script runs")
        if chosen not in (None, run):
            raise UnsupportedError(f"the files are in more than one package: {', '.join(files)}")
        chosen = run
        names.append(path.relative_to(run.cwd).as_posix())
    if chosen is None:
        raise UnsupportedError("no file was named")
    # The floor is the whole package's, so a few of its files cannot be held to it.
    rest = (arg for arg in chosen.args[1:] if arg != "--cov")
    return replace(chosen, args=(*names, *rest, "-rA"))


def _pythonpath(root: Path = ROOT) -> str:
    return os.pathsep.join(str(package / "src") for package in packages(root))


def _run_env(coverage_file: Path, pythonpath: str) -> dict[str, str]:
    return {
        **os.environ,
        "PYTHONPATH": pythonpath,
        "COVERAGE_FILE": str(coverage_file),
    }


def execute(run: Run, coverage_file: Path, root: Path = ROOT) -> int:
    """Runs one pytest process with every sibling's ``src`` on its path; its exit code."""
    print(f"== {run.label}", flush=True)
    env = _run_env(coverage_file, _pythonpath(root))
    return subprocess.run(run.command(), cwd=run.cwd, env=env, check=False).returncode


def _run_captured(
    run: Run, coverage_file: Path, pythonpath: str
) -> subprocess.CompletedProcess[str]:
    """Runs one pytest process capturing stdout and stderr for ordered output."""
    env = _run_env(coverage_file, pythonpath)
    return subprocess.run(
        run.command(),
        cwd=run.cwd,
        env=env,
        capture_output=True,
        text=True,
        errors="backslashreplace",
        check=False,
    )


def _emit(completed: subprocess.CompletedProcess[str]) -> None:
    """Prints one suite's captured output without interleaving."""
    if completed.stdout:
        sys.stdout.write(completed.stdout)
        if not completed.stdout.endswith("\n"):
            sys.stdout.write("\n")
        sys.stdout.flush()
    if completed.stderr:
        sys.stderr.write(completed.stderr)
        if not completed.stderr.endswith("\n"):
            sys.stderr.write("\n")
        sys.stderr.flush()


def main(root: Path = ROOT, only: Sequence[str] = ()) -> int:
    stale = missing_gates(root)
    if stale:
        print(f"OWN_GATE names plugins that do not exist: {', '.join(stale)}", file=sys.stderr)
        return 1
    # Coverage data goes to a scratch directory, never into the source tree.
    with tempfile.TemporaryDirectory(prefix="botcore-package-tests-") as scratch:
        if only:
            try:
                run = replay_run(only, root)
            except UnsupportedError as error:
                print(f"package_tests: not supported: {error}", file=sys.stderr)
                return NOT_SUPPORTED
            return execute(run, Path(scratch) / ".coverage", root)
        planned = runs(root)
        pythonpath = _pythonpath(root)
        failed: list[str] = []
        with ThreadPoolExecutor(max_workers=max(1, len(planned))) as pool:
            futures = [
                pool.submit(_run_captured, run, Path(scratch) / f".coverage.{index}", pythonpath)
                for index, run in enumerate(planned)
            ]
            for run, future in zip(planned, futures, strict=True):
                print(f"== {run.label}", flush=True)
                completed = future.result()
                _emit(completed)
                if completed.returncode != 0:
                    failed.append(run.label)
    if failed:
        print(f"Failed: {', '.join(failed)}", file=sys.stderr)
    return 1 if failed else 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Run the sibling packages' tests.")
    parser.add_argument(
        "--only",
        nargs="+",
        default=(),
        metavar="FILE",
        help="run only these test files, all of one package, relative to endpoints/botcore",
    )
    sys.exit(main(only=parser.parse_args().only))
