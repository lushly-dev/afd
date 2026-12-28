"""Test configuration for AFD Python tests."""

import gc
import sys
from pathlib import Path

import pytest


@pytest.fixture(scope="module", autouse=True)
def _frozen_heap() -> None:
    # Full GCs skip what pytest collection and earlier files left: scanning it can outlast a deadline.
    gc.collect()
    gc.freeze()


@pytest.fixture(autouse=True)
def _isolated_home(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> Path:
    """Point the home folder, and the CLI's state and token files, at a temporary folder.

    The CLI reads ``~/.afd/state.json`` and ``~/.afd/tokens.json`` and refuses a token
    folder or file open to group or others, so a test that runs it in process against
    the real home fails on a machine whose ``~/.afd`` is loose, and can rewrite it (#3276).
    ``STATE_FILE`` is fixed when ``afd.cli.main`` is imported, so once it is, it is patched too.
    Tests that set their own ``STATE_FILE`` or ``HOME`` still win, since they patch later.
    """
    home = tmp_path_factory.mktemp("home")
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    # A CLI imported later in the test reads the patched home; one imported already is patched.
    main = sys.modules.get("afd.cli.main")
    if main is not None:
        monkeypatch.setattr(main, "STATE_FILE", home / ".afd" / "state.json")
    return home
