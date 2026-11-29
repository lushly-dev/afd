"""The adapter's ``body_check``: whether a pull request body may be posted.

The lane composes the body it posts from the cell's ``bodyFile`` (``Merging.pr_body``), so only
the lane can check that body: a ``prequeue`` stage runs before the body is resolved, and with the
branch's own copy of the check. The body is written to a file of its own, outside every worktree,
and ``{body_file}`` in the command names it, so what is checked is exactly the text the lane read
(never a link the body file may be, or an edit made after it was read). The command exits 0 to
accept and ``BODY_REFUSED`` to refuse; any other exit is a check that did not run.

``lane-enqueue`` runs it from the cell's worktree on the body file as it is, which is fast
feedback only (``BODY_INVALID``); the lane runs it again from its ``review`` slot at the base, on
the whole body it is about to post, and that run binds (``body-invalid``). AFD's adapter names
``scripts/findings.mjs check-body`` (lushly-dev/afd#3187).
"""

from __future__ import annotations

import contextlib
import os
import tempfile
from collections.abc import Sequence

from botcore_factory.world import Completed, Processes

#: The placeholder the adapter's ``body_check`` names the body's file by.
BODY_FILE = "{body_file}"
#: The check's exit code for a refused body (``scripts/findings.mjs``'s ``REFUSED``).
BODY_REFUSED = 3
#: Seconds; the check only reads one file.
BODY_TIMEOUT = 120


def run_body_check(processes: Processes, command: Sequence[str], body: str, cwd: str) -> Completed:
    """Run ``command`` in ``cwd`` on ``body``, written to a temporary file ``{body_file}`` names.

    The file is removed afterwards, whatever the check did. Raises WorldError when the command
    cannot run or exceeds ``BODY_TIMEOUT``.
    """
    handle, path = tempfile.mkstemp(prefix="factory-pr-body-", suffix=".md")
    try:
        with os.fdopen(handle, "w", encoding="utf-8", newline="") as file:
            file.write(body)
        argv = [part.replace(BODY_FILE, path) for part in command]
        return processes.run(argv, cwd=cwd, timeout=BODY_TIMEOUT, label="body-check")
    finally:
        with contextlib.suppress(OSError):
            os.unlink(path)
