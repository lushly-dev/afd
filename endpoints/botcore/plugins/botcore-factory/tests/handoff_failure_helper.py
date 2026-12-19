"""Fail a lane test with the whole, redacted detail of one branch's failure (#5393)."""

from __future__ import annotations

import re
import socket
from pathlib import Path
from typing import NoReturn

import pytest
from conftest import REPO_ROOT

from botcore_factory.events import open_events
from botcore_factory.handoff import redact_public
from botcore_factory.runtime import Factory


def _sanitize(text: str, factory: Factory, tmp_path: Path) -> str:
    """``redact_public``, and what only a test's output holds: its folders and the host's name."""
    # Home last, since the others may be under it and the temp folder's name carries the user's.
    roots = ((tmp_path, "<tmp>"), (REPO_ROOT, "<checkout>"), (Path.home(), "<home>"))
    for root, shown in roots:
        # A container's home can be "/", which would match every separator.
        paths = {str(p) for p in (root, root.resolve()) if len(str(p)) >= 4}
        # As written, with forward slashes, and as JSON or a repr escapes a Windows path.
        spellings = {s for p in paths for s in (p, p.replace("\\", "/"), p.replace("\\", "\\\\"))}
        for spelling in sorted(spellings, key=len, reverse=True):
            text = re.sub(re.escape(spelling), lambda _m, s=shown: s, text, flags=re.IGNORECASE)
    text = redact_public(text, factory)
    host = socket.gethostname()
    for name in (host, host.split(".")[0]):
        if name:
            text = re.sub(rf"(?<!\w){re.escape(name)}(?!\w)", "<host>", text, flags=re.IGNORECASE)
    return text


def fail_with_branch_failure(
    factory: Factory, branch: str, tmp_path: Path, expected: str
) -> NoReturn:
    """Fail, printing in full the lane's open events for ``branch`` and any lane error, or where
    the branch stands when there are none, as when its validation is still running.

    Pytest abbreviates a tuple it prints, and a traceback shows the test's arguments, ``tmp_path``
    among them; a string failed without a traceback is printed whole and alone.
    """
    state = factory.store.read()
    report = [f"{branch}: {expected}"]
    for event in open_events(state):
        if event.get("branch") != branch and event["type"] != "lane-error":
            continue
        detail = str(event.get("detail") or "")
        rest = [str(line) for line in event.get("lines") or [] if line != detail]
        report += [f"{event['type']} ({event.get('reason') or 'no reason'}): {detail}", *rest]
    if len(report) == 1:
        report.append("no event is open for it")
    for place in ("queue", "held"):
        for entry in state[place]:
            if entry.get("branch") == branch:
                where = f"{entry.get('state', 'queued')}, attempt {entry.get('attempt', 1)}"
                report.append(f"in the {place}: {where}")
    pytest.fail(_sanitize("\n".join(report), factory, tmp_path), pytrace=False)
