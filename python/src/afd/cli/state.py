"""Private on-disk state for the CLI connection."""

import contextlib
import json
import os
from pathlib import Path
from typing import Any

from afd.cli.token_store import TOKEN_DIR_MODE, restrict_state_file


def load_state(path: Path) -> dict[str, Any]:
    """Load CLI state from disk after verifying/restricting private permissions."""
    if path.exists():
        restrict_state_file(path)
        try:
            return json.loads(path.read_text())
        except (json.JSONDecodeError, OSError):
            pass
    return {}


def save_state(path: Path, state: dict[str, Any]) -> None:
    """Atomically save CLI state to disk with owner-only permissions established before writing."""
    import secrets

    from afd.cli.token_store import open_private_exclusive_file

    path.parent.mkdir(mode=TOKEN_DIR_MODE, parents=True, exist_ok=True)
    restrict_state_file(path)
    temp_path = path.parent / f".state.{secrets.token_hex(8)}.tmp"
    fd: int | None = None
    try:
        fd = open_private_exclusive_file(temp_path)
        payload = json.dumps(state, indent=2).encode("utf-8")
        view = memoryview(payload)
        written = 0
        while written < len(payload):
            n = os.write(fd, view[written:])
            if n <= 0:
                raise OSError("Short write to CLI state file")
            written += n
        os.close(fd)
        fd = None
        os.replace(temp_path, path)
    except Exception:
        if fd is not None:
            with contextlib.suppress(OSError):
                os.close(fd)
        with contextlib.suppress(OSError):
            temp_path.unlink()
        raise
