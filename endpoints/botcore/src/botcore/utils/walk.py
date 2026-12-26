"""Pruned recursive file walking shared by Botcore commands."""

from __future__ import annotations

import os
from collections.abc import Collection
from pathlib import Path

# Directories of installed, cached, VCS or generated files that source/docs walks never enter.
DEFAULT_SKIP_DIRS: frozenset[str] = frozenset(
    {
        ".git",
        ".hg",
        ".venv",
        "venv",
        ".tox",
        ".nox",
        "node_modules",
        "__pycache__",
        "dist",
        "build",
        "target",
        ".next",
        ".turbo",
        "coverage",
    }
)


def walk_files(
    root: Path,
    *,
    skip_dirs: Collection[str] = DEFAULT_SKIP_DIRS,
    suffixes: Collection[str] | None = None,
    names: Collection[str] | None = None,
    case_insensitive: bool = False,
) -> list[Path]:
    """Return files under *root*, pruning *skip_dirs* before descending into them.

    Does not follow symlinked directories (matching ``Path.rglob``). Results are
    returned in ``Path``-sorted order, matching ``sorted(root.rglob(...))``.

    *suffixes* matches the file extension (``os.path.splitext(name)[1]``,
    matching ``Path.suffix``). *names* matches exact filenames. Set
    *case_insensitive* to compare both *suffixes* and *names* case-insensitively
    (for example ``os.name == "nt"`` to match ``Path.rglob`` on Windows).
    """
    skip = skip_dirs if isinstance(skip_dirs, (set, frozenset)) else frozenset(skip_dirs)
    suffix_set = (
        frozenset(s.lower() for s in suffixes)
        if suffixes is not None and case_insensitive
        else (frozenset(suffixes) if suffixes is not None else None)
    )
    name_set = (
        frozenset(n.lower() for n in names)
        if names is not None and case_insensitive
        else (frozenset(names) if names is not None else None)
    )

    matched: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(root, topdown=True, followlinks=False):
        if skip:
            dirnames[:] = [d for d in dirnames if d not in skip]
        base: Path | None = None
        for filename in filenames:
            if name_set is not None:
                candidate = filename.lower() if case_insensitive else filename
                if candidate not in name_set:
                    continue
            if suffix_set is not None:
                ext = os.path.splitext(filename)[1]
                if case_insensitive:
                    ext = ext.lower()
                if ext not in suffix_set:
                    continue
            if base is None:
                base = Path(dirpath)
            matched.append(base / filename)

    matched.sort()
    return matched
