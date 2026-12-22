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

Both also refuse a body that still holds a closing keyword once the lane's own ``Closes #<n>``
lines are stripped (``stray_closing_keyword``): the gateway's ``pr-open`` writes those from
``closes[]`` and refuses any other (``CLOSING_KEYWORD_IN_BODY``), so a keyword in the prose would
otherwise fail only after a whole validation run, as ``pr-failed`` (lushly-dev/afd#4034).
"""

from __future__ import annotations

import tempfile
from collections.abc import Sequence
from pathlib import Path

from botcore_factory.gateway.secrets import CLOSING_KEYWORD
from botcore_factory.real_gateway import strip_closing_lines
from botcore_factory.world import Completed, Processes

#: The placeholder the adapter's ``body_check`` names the body's file by.
BODY_FILE = "{body_file}"
#: Flag appended for each ordered review part file when multi-part findings are checked (#4506).
PART_FILE_FLAG = "--part-file"
#: The check's exit code for a refused body (``scripts/findings.mjs``'s ``REFUSED``).
BODY_REFUSED = 3
#: Seconds; the check only reads one file.
BODY_TIMEOUT = 120


def stray_closing_keyword(body: str, closes: Sequence[int]) -> str | None:
    """The first closing keyword ``pr-open`` would refuse in ``body``, or None.

    The body is stripped as the lane strips it before ``pr-open`` (``strip_closing_lines`` with
    the entry's issues), so a standalone ``Closes #<n>`` line for one of ``closes`` passes and a
    keyword anywhere else, such as ``Closes #551.`` opening a paragraph, is what is returned."""
    clean, _ = strip_closing_lines(body, list(closes))
    match = CLOSING_KEYWORD.search(clean)
    return match.group(0) if match else None


def closing_keyword_reason(keyword: str) -> str:
    """Why a body holding ``keyword`` is refused, worded as the lane and ``lane-enqueue`` say it."""
    return (
        f'the body holds the closing keyword "{keyword}", which the gateway\'s pr-open refuses '
        "(CLOSING_KEYWORD_IN_BODY): the lane writes Closes lines from the entry's issues, so "
        'drop it from the prose or write the issue as "#<n>" or "Refs #<n>"'
    )


def run_body_check(
    processes: Processes,
    command: Sequence[str],
    body: str,
    cwd: str,
    *,
    parts: Sequence[str] = (),
    node_path: Sequence[str] = (),
) -> Completed:
    """Run ``command`` in ``cwd`` on ``body`` (and optional ordered ``parts``), written to temporary
    files outside the worktree, with ``node_path`` first on its ``PATH`` (the lane's pinned Node).

    When ``parts`` is non-empty, each part is written to ``part-<k>.md`` in order and passed as
    ``--part-file <path>`` after ``command``. All temporary files are removed afterwards. Raises
    WorldError when the command cannot run or exceeds ``BODY_TIMEOUT``.
    """
    with tempfile.TemporaryDirectory(prefix="factory-pr-body-") as tmpdir:
        root = Path(tmpdir)
        body_path = root / "body.md"
        with open(body_path, "w", encoding="utf-8", newline="") as file:
            file.write(body)
        argv = [part.replace(BODY_FILE, str(body_path)) for part in command]
        for index, part_text in enumerate(parts, 1):
            part_path = root / f"part-{index}.md"
            with open(part_path, "w", encoding="utf-8", newline="") as file:
                file.write(part_text)
            argv.extend([PART_FILE_FLAG, str(part_path)])
        return processes.run(
            argv, cwd=cwd, timeout=BODY_TIMEOUT, label="body-check", path=node_path
        )
