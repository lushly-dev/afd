"""Regression for #6051: botcore-memory tests stay isolated from a seeded home folder."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from botcore_memory.commands import configure, get_store
from botcore_memory.local_store import LocalMemoryStore
from botcore_memory.models import MemoryConfig, MemoryEntry


def _snapshot(root: Path) -> dict[str, bytes]:
    return {
        path.relative_to(root).as_posix(): path.read_bytes()
        for path in sorted(root.rglob("*"))
        if path.is_file()
    }


def test_configure_without_local_path_stays_under_pytest_basetemp(
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    """Calling configure() without local_path resolves inside pytest's temp tree, not real ~."""
    config = MemoryConfig()
    assert config.local_path == "~/.botcore/memory"

    configure(config)
    store = get_store()
    assert isinstance(store, LocalMemoryStore)

    basetemp = tmp_path_factory.getbasetemp().resolve()
    assert store._base_path.resolve().is_relative_to(basetemp)


def test_package_passes_and_leaves_a_seeded_home_unchanged(tmp_path: Path) -> None:
    """With HOME pointed at a pre-seeded temp home, the package passes and leaves it unchanged."""
    fake_home = tmp_path / "fake-home"
    seeded_file = fake_home / ".botcore" / "memory" / "agent" / "test-agent.json"
    seeded_file.parent.mkdir(parents=True)
    existing = MemoryEntry(
        id="mem_preexisting",
        scope="agent",
        scope_id="test-agent",
        key="preexisting",
        value="keep-untouched",
        created_at="2026-01-01T00:00:00+00:00",
        updated_at="2026-01-01T00:00:00+00:00",
        created_by="test-agent",
    )
    seeded_file.write_text(
        json.dumps({existing.key: existing.to_dict()}, indent=2),
        encoding="utf-8",
    )
    before = _snapshot(fake_home)

    package_root = Path(__file__).resolve().parents[1]
    env = os.environ.copy()
    env["HOME"] = str(fake_home)
    env["USERPROFILE"] = str(fake_home)
    for var in ("HOMEDRIVE", "HOMEPATH", "COVERAGE_FILE", "PYTEST_ADDOPTS", "PYTEST_CURRENT_TEST"):
        env.pop(var, None)

    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            "-q",
            "-p",
            "no:cacheprovider",
            f"--basetemp={tmp_path / 'basetemp'}",
            f"--ignore={Path(__file__).resolve()}",
            "tests",
        ],
        cwd=package_root,
        env=env,
        capture_output=True,
        text=True,
        errors="backslashreplace",
        check=False,
    )

    assert result.returncode == 0, f"{result.stdout}\n{result.stderr}"
    assert _snapshot(fake_home) == before
