"""The suite never reads or writes the real ``~/.afd`` (#3276).

``conftest.py`` points the home folder and the CLI's ``STATE_FILE`` at a temporary
folder for every test. The guard runs in-process CLI tests in a child pytest whose
home is a stand-in with a loose ``.afd`` (mode ``0o755``, files ``0o644``), which the
token store refuses, and checks they pass and leave the stand-in as it was.
"""

import os
import stat
import subprocess
import sys
from pathlib import Path

import pytest

import afd.cli.main  # noqa: F401
from afd.cli.token_store import get_token_store_path

_cli_main = sys.modules["afd.cli.main"]
ROOT = Path(__file__).resolve().parents[1]


def test_each_test_sees_a_temporary_home(_isolated_home: Path):
    assert Path.home() == _isolated_home
    assert _isolated_home / ".afd" / "state.json" == _cli_main.STATE_FILE
    assert get_token_store_path() == _isolated_home / ".afd" / "tokens.json"


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX modes")
def test_in_process_cli_tests_pass_beside_a_loose_real_afd_folder(tmp_path: Path):
    real = tmp_path / "real-home"
    afd_dir = real / ".afd"
    afd_dir.mkdir(parents=True)
    afd_dir.chmod(0o755)
    (afd_dir / "tokens.json").write_text("{}")
    (afd_dir / "state.json").write_text('{"server": "http://127.0.0.1:9/mcp"}')
    for name in ("tokens.json", "state.json"):
        (afd_dir / name).chmod(0o644)
    before = {p.name: (stat.S_IMODE(p.stat().st_mode), p.read_text()) for p in afd_dir.iterdir()}

    env = dict(os.environ, HOME=str(real), USERPROFILE=str(real), NO_COLOR="1")
    outcome = subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            "-q",
            "-p",
            "no:cacheprovider",
            "tests/test_cli_batch_stream.py",
            "-k",
            "test_batch_json_prints_the_batch_result or test_the_global_json_flag_selects_json_too",
        ],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        timeout=120,
    )

    assert outcome.returncode == 0, outcome.stdout + outcome.stderr
    assert stat.S_IMODE(afd_dir.stat().st_mode) == 0o755
    after = {p.name: (stat.S_IMODE(p.stat().st_mode), p.read_text()) for p in afd_dir.iterdir()}
    assert after == before
