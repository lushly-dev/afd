"""Shared fixtures: scenario fixtures as fixture worlds, and factory hosts over them.

Nothing here reaches GitHub, git remotes or T3 Code: every host is built over a FixtureWorld.
The target repository is the example repository the job fixtures describe: the adapter in
``scenarios/repository/botcore.toml`` with AFD's own ``.github/labels.json``, as run.mjs builds it.
"""

from __future__ import annotations

import dataclasses
import json
import shutil
import sys
import tomllib
from pathlib import Path

import pytest
from botcore._test_temp import configure_pytest_temp
from botcore.context import ExecutionContext

from botcore_factory.adapter import FactoryConfig
from botcore_factory.fixture_world import FixtureWorld, deep_merge, load_fixture, open_run
from botcore_factory.hosts import build_factory_host
from botcore_factory.runtime import Factory

REPO_ROOT = Path(__file__).resolve().parents[5]
SCENARIOS = REPO_ROOT / "docs/features/active/software-factory/scenarios"
FIXTURES = SCENARIOS / "fixtures"
EXAMPLE = Path(__file__).resolve().parents[1] / "scenarios" / "repository"
#: The foreman session tests hold the lane with (``Run.take_lane``).
FOREMAN = "thread-foreman"
#: A command that succeeds on every host. ``true`` is not one: a Windows host without Git's
#: ``usr/bin`` on PATH has none, and a test that ran it failed there alone (#4780).
NO_OP = [sys.executable, "-c", "pass"]


def pytest_configure(config: pytest.Config) -> None:
    """On Windows, move ``tmp_path`` off a ``%TEMP%`` the token store refuses (#2696)."""
    configure_pytest_temp(config)


def example_repository(directory: Path) -> Path:
    """The example repository: its adapter, and AFD's label definitions."""
    (directory / ".github").mkdir(parents=True, exist_ok=True)
    shutil.copyfile(EXAMPLE / "botcore.toml", directory / "botcore.toml")
    shutil.copyfile(REPO_ROOT / ".github/labels.json", directory / ".github/labels.json")
    return directory


def fixture(name: str = "fresh", base: str | None = "fresh.json", **overrides) -> dict:
    """A scenario fixture merged over its base, as AFD's fixture loader merges them."""
    base = None if name == "fresh" else base
    return load_fixture(FIXTURES / f"{name}.json", base, overrides or None)


class Run:
    """One scenario run's world file and lane state, and hosts built over them."""

    def __init__(self, directory: Path, data: dict, target: Path) -> None:
        self.directory = directory
        self.target = target
        self.world_path = directory / "world.json"
        self.state_base = directory / "state"
        self.world, self.store = open_run(self.world_path, self.state_base, data)
        #: The foreman lease's token each session's taking call was handed (#2609).
        self.tokens: dict[str, str] = {}

    def host(
        self,
        name: str = "factory",
        *,
        target: Path | None = None,
        profile="trusted-local",
        **replace,
    ):
        world = FixtureWorld(self.world_path).world()
        # Without the world's baseFiles, the base holds what the checkout does (#4164).
        world.git.checkout = str(target or self.target)
        if replace:
            world = dataclasses.replace(world, **replace)
        return build_factory_host(
            name,
            ExecutionContext(target or self.target, profile=profile),
            world=world,
            state_base=self.state_base,
        )

    def factory(self, target: Path | None = None) -> Factory:
        """A Factory over the current world file, as a host's commands get one."""
        root = target or self.target
        config = tomllib.loads((root / "botcore.toml").read_text(encoding="utf-8"))
        world = FixtureWorld(self.world_path).world()
        world.git.checkout = str(root)  # Without baseFiles, the base holds the checkout's files.
        return Factory(
            world,
            FactoryConfig(**config["plugins"]["factory"]),
            root,
            self.state_base,
        )

    def change_world(self, **changes) -> None:
        """Merge changes into the world file (outcomes, now, prs...), as the outside changes."""
        data = deep_merge(self.world_data(), changes)
        self.world_path.write_text(json.dumps(data), encoding="utf-8")

    async def call(self, command: str, host=None, **arguments):
        return await (host or self.host()).execute(command, arguments)

    async def take_lane(self, session: str = FOREMAN) -> str:
        """Hold the lane as its foreman, as gate-allow and ejection-excuse need; the session."""
        taken = await self.call("lane_wait", consumer="foreman", timeout_ms=1, session=session)
        assert taken.success, taken.error
        if "foremanToken" in taken.data:  # A renewal hands back none.
            self.tokens[session] = taken.data["foremanToken"]
        return session

    async def hand_over(self, session: str = FOREMAN, **arguments):
        """``foreman-handoff`` as the holder: its session and the token ``take_lane`` kept."""
        return await self.call(
            "foreman_handoff", session=session, token=self.tokens.get(session), **arguments
        )

    def world_data(self) -> dict:
        return json.loads(self.world_path.read_text(encoding="utf-8"))

    def state(self) -> dict:
        return self.store.read()

    def snapshot(self) -> tuple[str, str, list]:
        """Everything a command could write: the world, the state and the log."""
        state_file = self.store.state_path
        return (
            self.world_path.read_text(encoding="utf-8"),
            state_file.read_text(encoding="utf-8") if state_file.exists() else "",
            self.store.read_log(),
        )


@pytest.fixture(scope="session")
def example_repo(tmp_path_factory) -> Path:
    return example_repository(tmp_path_factory.mktemp("example-repo"))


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


@pytest.fixture
def make_run(tmp_path, example_repo):
    counter = iter(range(1000))

    def make(name: str = "fresh", base: str | None = "fresh.json", **overrides) -> Run:
        directory = tmp_path / f"run-{next(counter)}"
        directory.mkdir()
        return Run(directory, fixture(name, base, **overrides), example_repo)

    return make
