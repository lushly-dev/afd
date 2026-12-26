"""Shared test fixtures for botcore."""

from __future__ import annotations

import contextlib
import os
import sys
import threading
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest
from pydantic import BaseModel, ConfigDict

from botcore._test_temp import configure_pytest_temp
from botcore.plugin import PluginRegistry


@pytest.fixture(autouse=True)
def _no_real_skill_usage(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """No test reads this machine's T3 Code store or its Claude Code transcripts, or writes
    its skill usage record, its shared folder least of all: the scheduled job collects, and
    several tests run that job."""
    monkeypatch.setenv("BOTCORE_SKILL_USAGE_T3_STORE", "")
    monkeypatch.setenv("BOTCORE_SKILL_USAGE_CLAUDE_DIR", "")
    monkeypatch.setenv("BOTCORE_SKILL_USAGE_USER_DIRS", "")
    monkeypatch.setenv("BOTCORE_SKILL_USAGE_STATE", str(tmp_path / "skill-usage-record"))
    monkeypatch.setenv("BOTCORE_SKILL_USAGE_SHARED", "")
    monkeypatch.setenv("BOTCORE_SKILL_USAGE_AWAY", "")
    monkeypatch.setenv("BOTCORE_SKILL_USAGE_MACHINE", "bench")
    # nor the gate outcome record
    monkeypatch.setenv("BOTCORE_GATE_OUTCOME_STATE", str(tmp_path / "gate-outcome-record"))
    # The proof's record and pnpm verify's runs, which the reviews and runs sources read
    monkeypatch.setenv("BOTCORE_PROOF_STATE", str(tmp_path / "proof-record"))
    monkeypatch.setenv("AFD_VERIFY_RUNS_STATE", str(tmp_path / "verify-runs"))


@pytest.fixture(autouse=True)
def _no_real_pull_request_lookup(monkeypatch: pytest.MonkeyPatch) -> None:
    """No test asks GitHub which pull request merged a commit: one that reaches the lookup
    replaces `github.call`, and one that did not fails here."""
    from botcore.commands.gate_outcome import change_numbers, github, main

    real = github.call

    def ask(*args: Any) -> dict:
        assert github.call is not real, "a test asked the real GitHub for a pull request"
        return main.ask(*args)

    monkeypatch.setattr(change_numbers, "ask", ask)


@pytest.fixture(autouse=True)
def _no_real_schedule(monkeypatch: pytest.MonkeyPatch) -> None:
    """No test asks this machine's scheduler whether the job is installed: on a development
    machine it is, and on a build machine it is not. A test that needs one says so."""
    from botcore.commands.disk import schedule

    monkeypatch.setattr(
        schedule,
        "current",
        lambda: schedule.ScheduleState(platform="test", installed=False, where=None),
    )


@pytest.fixture()
def tmp_workspace(tmp_path: Path) -> Path:
    """Create a temp workspace with a valid pyproject.toml [tool.botcore] section."""
    pyproject = tmp_path / "pyproject.toml"
    pyproject.write_text(
        """\
[project]
name = "test-project"
version = "0.1.0"

[build-system]
requires = ["hatchling"]
build-backend = "hatchling.build"

[tool.botcore]
file_size_warn = 400
coverage_threshold = 70
""",
        encoding="utf-8",
    )
    return tmp_path


@pytest.fixture()
def tmp_workspace_with_typo(tmp_path: Path) -> Path:
    """Create a temp workspace with an invalid config field (typo)."""
    pyproject = tmp_path / "pyproject.toml"
    pyproject.write_text(
        """\
[project]
name = "test-project"
version = "0.1.0"

[tool.botcore]
file_size_wran = 300
""",
        encoding="utf-8",
    )
    return tmp_path


@pytest.fixture()
def tmp_workspace_botcore_toml(tmp_path: Path) -> Path:
    """Create a temp workspace with botcore.toml (no pyproject.toml)."""
    toml_file = tmp_path / "botcore.toml"
    toml_file.write_text(
        """\
file_size_warn = 600
coverage_threshold = 90
""",
        encoding="utf-8",
    )
    # Add a .git dir so find_workspace can find it
    (tmp_path / ".git").mkdir()
    return tmp_path


@pytest.fixture()
def tmp_workspace_with_packages(tmp_path: Path) -> Path:
    """Create a workspace with multiple packages."""
    pyproject = tmp_path / "pyproject.toml"
    pyproject.write_text(
        """\
[project]
name = "test-monorepo"
version = "0.1.0"

[tool.botcore]
coverage_threshold = 80

[tool.botcore.packages."@test/core"]
coverage_threshold = 95

[tool.botcore.packages."@test/data"]
file_size_warn = 800
coverage_threshold = 60
""",
        encoding="utf-8",
    )

    # Create packages
    pkg_core = tmp_path / "packages" / "core"
    pkg_core.mkdir(parents=True)
    (pkg_core / "package.json").write_text(
        '{"name": "@test/core", "version": "1.0.0"}',
        encoding="utf-8",
    )

    pkg_data = tmp_path / "packages" / "data"
    pkg_data.mkdir(parents=True)
    (pkg_data / "package.json").write_text(
        '{"name": "@test/data", "version": "1.0.0"}',
        encoding="utf-8",
    )

    pkg_utils = tmp_path / "packages" / "utils"
    pkg_utils.mkdir(parents=True)
    (pkg_utils / "package.json").write_text(
        '{"name": "@test/utils", "version": "1.0.0"}',
        encoding="utf-8",
    )

    return tmp_path


@pytest.fixture()
def tmp_workspace_multilang(tmp_path: Path) -> Path:
    """Create a workspace with multi-language config (TS + Python + Rust)."""
    pyproject = tmp_path / "pyproject.toml"
    pyproject.write_text(
        """\
[project]
name = "multi-lang-project"
version = "0.1.0"

[build-system]
requires = ["hatchling"]
build-backend = "hatchling.build"

[tool.botcore]
language = "typescript"

[tool.botcore.language_config.typescript]

[tool.botcore.language_config.python]
root = "python/"

[tool.botcore.language_config.rust]
root = "packages/rust/"
""",
        encoding="utf-8",
    )
    # Create subdirectories
    (tmp_path / "python" / "src").mkdir(parents=True)
    (tmp_path / "packages" / "rust" / "src").mkdir(parents=True)
    (tmp_path / "src").mkdir(parents=True)
    return tmp_path


class _TestPluginConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")
    greeting: str = "hello"


class MockPlugin:
    """A test plugin implementing the BotCorePlugin protocol."""

    def register(self, registry: PluginRegistry) -> None:
        async def test_command() -> dict[str, Any]:
            return {"message": "from mock plugin"}

        registry.add_commands([test_command])
        registry.set_cli_name("test-bot")

    def config_schema(self) -> type[BaseModel] | None:
        return _TestPluginConfig


@pytest.fixture()
def mock_plugin() -> MockPlugin:
    return MockPlugin()


def isolate_cargo_configs(monkeypatch: pytest.MonkeyPatch, root: Path) -> None:
    """Confine Cargo config discovery to `root` so host configs above TMPDIR never leak."""
    from botcore.commands.disk import cargo

    resolved = root.resolve()
    real_in_folder = cargo._Configs.in_folder

    def in_root(self: cargo._Configs, cargo_dir: Path) -> Path | None:
        try:
            if not cargo_dir.resolve().is_relative_to(resolved):
                return None
        except OSError:
            return None
        return real_in_folder(self, cargo_dir)

    monkeypatch.setattr(cargo._Configs, "in_folder", in_root)


@pytest.fixture(autouse=True)
def _no_host_cargo_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep host Cargo configs out of tests when TMPDIR sits inside $HOME
    (lushly-dev/afd#1954): Cargo's ancestor walk from tmp_path would otherwise reach
    ~/.cargo/config.toml."""
    isolate_cargo_configs(monkeypatch, tmp_path)


@pytest.fixture(autouse=True)
def _isolate_git_routing(monkeypatch):
    """Keep hook-injected Git routing out of child fixtures; restore caller state."""
    import os

    for key in tuple(os.environ):
        if key.startswith("GIT_"):
            monkeypatch.delenv(key)


def pytest_configure(config: pytest.Config) -> None:
    """On Windows, move ``tmp_path`` off a ``%TEMP%`` the token store refuses (#2713)."""
    configure_pytest_temp(config)


@pytest.fixture(autouse=True)
def _no_global_plugin_load(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep ``get_client()`` from loading every installed plugin into the global registry in
    unit tests (lushly-dev/afd#1795); tests of that load reset ``_loaded`` themselves."""
    import importlib

    monkeypatch.setattr(importlib.import_module("botcore.registry"), "_loaded", True)


class _Released(threading.Event):
    """An event that stays set once the test body has ended: a worker that clears it to wait
    again goes straight on.

    `gate` is a lock held while the event is clear. A worker that must wait with its stack
    standing still, for another thread to read it, waits by acquiring the gate (one C call,
    no Python frame) and passes it on at once; `Event.wait` runs Python frames first."""

    ended = False

    def __init__(self) -> None:
        super().__init__()
        self.gate = threading.Lock()
        self.gate.acquire()
        self._changing = threading.Lock()  # one set or clear at a time: the gate moves once

    def set(self) -> None:
        with self._changing:
            was = self.is_set()
            super().set()
            if not was:
                self.gate.release()

    def clear(self) -> None:
        with self._changing:
            if not self.ended and self.is_set():
                super().clear()
                self.gate.acquire(timeout=5)  # (a worker passing it on holds it a moment)


_LET_GO = pytest.StashKey[tuple[list[_Released], set[threading.Thread]]]()
_JOIN_SECONDS = 5.0


@pytest.fixture
def let_go(request: pytest.FixtureRequest) -> Callable[[], threading.Event]:
    """An event a worker thread waits on, set when the test body ends however it ends, a
    failed assertion included, and never cleared after. When the body failed, the threads the
    test started are then given a moment to end, so pytest reports the failure with none of
    them still running: one crashed reporting it while two waited (lushly-dev/afd#4656)."""
    made, _before = request.node.stash.setdefault(_LET_GO, ([], set(threading.enumerate())))

    def event() -> threading.Event:
        made.append(_Released())
        return made[-1]

    return event


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_call(item: pytest.Item) -> Iterator[None]:
    """Set every `let_go` event once the test body has run, before its report is made."""
    outcome = yield
    made, before = item.stash.get(_LET_GO, ([], set()))
    for event in made:
        event.ended = True
        event.set()
    if made and outcome.excinfo is not None:
        until = time.monotonic() + _JOIN_SECONDS
        for thread in set(threading.enumerate()) - before:
            if not isinstance(thread, threading._DummyThread):  # noqa: SLF001 - cannot be joined
                thread.join(max(until - time.monotonic(), 0))


_SCANDIR_CAPTURE: list[tuple[str, str, list[Path]]] = []
_SCANDIR_HOOK_INSTALLED = False


def _scandir_audit_hook(event: str, args: tuple[Any, ...]) -> None:
    if event != "os.scandir" or not _SCANDIR_CAPTURE:
        return
    raw = args[0]
    if not isinstance(raw, (str, bytes, os.PathLike)):
        return
    try:
        resolved = str(Path(os.fsdecode(raw)).resolve())
    except OSError:
        return
    for prefix, prefix_sep, bucket in _SCANDIR_CAPTURE:
        if resolved == prefix or resolved.startswith(prefix_sep):
            bucket.append(Path(resolved))


@pytest.fixture()
def record_scandirs() -> Callable[[Path], contextlib.AbstractContextManager[list[Path]]]:
    """Record resolved paths passed to ``os.scandir`` at or under a root directory."""
    global _SCANDIR_HOOK_INSTALLED
    if not _SCANDIR_HOOK_INSTALLED:
        sys.addaudithook(_scandir_audit_hook)
        _SCANDIR_HOOK_INSTALLED = True

    @contextlib.contextmanager
    def _capture(root: Path) -> Iterator[list[Path]]:
        bucket: list[Path] = []
        prefix = str(root.resolve())
        prefix_sep = prefix if prefix.endswith(os.sep) else prefix + os.sep
        entry = (prefix, prefix_sep, bucket)
        _SCANDIR_CAPTURE.append(entry)
        try:
            yield bucket
        finally:
            _SCANDIR_CAPTURE.remove(entry)

    return _capture
