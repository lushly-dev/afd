"""The factory's dials: defaults, kinds and the range ``dial-set`` accepts.

The lane state keeps only the values someone set; every other dial reads its default. The
``review.*`` dials belong to the owner: ``dial-set`` declares a conditional confirmation
policy on them so MCP callers must confirm through AFD's confirmation gate before changing
the improvement loop.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import PureWindowsPath
from typing import Any


@dataclass(frozen=True)
class Dial:
    key: str
    default: Any
    kind: str  # "int", "number", "percent", "bool", "path" or "providers"
    minimum: float | None = None
    maximum: float | None = None
    trades: str = ""
    owner_only: bool = False

    def describe(self, value: Any) -> dict[str, Any]:
        return {"key": self.key, "value": value, "default": self.default}


#: The provider families a cell's plan may come from, each with the T3 Code drivers and provider
#: names that are that family. A cache's provider is its ``driver`` (every Claude instance, as
#: ``claudeAgent_2``, has ``claudeAgent``), else the cache's file name.
PROVIDER_FAMILIES: dict[str, frozenset[str]] = {
    "claude": frozenset({"claude", "claudeAgent", "anthropic"}),
    "antigravity": frozenset({"antigravity", "google"}),
    "codex": frozenset({"codex", "openai"}),
}

#: Model routing (docs/operations/model-routing.md) admits Opus on Claude plans and Neon on
#: Antigravity plans for unattended cells, and never Codex plans (lushly-dev/afd#2371).
DEFAULT_CELL_PROVIDERS = "claude,antigravity"


def _int(key: str, default: int, low: int, high: int | None, trades: str) -> Dial:
    return Dial(key, default, "int", low, high, trades)


DIALS: dict[str, Dial] = {
    dial.key: dial
    for dial in (
        # lane.slots' maximum is the lane host's suggestedSlots; see slots_ceiling.
        _int("lane.slots", 1, 1, None, "Validation concurrency against re-runs when main moves"),
        _int("cells.max", 3, 1, 32, "Ready branches against host load and allowance"),
        _int("cells.issuesMax", 1, 1, 5, "Small PRs against fewer cells for related issues"),
        Dial("host.minFreeGb", 8, "number", 0, 1024, "Room kept free on the host for validation"),
        Dial(
            "host.minFreeDiskGb",
            20,
            "number",
            0,
            100000,
            "Disk kept free for cells' and slots' build output against refusing work",
        ),
        Dial(
            "host.buildDir",
            "",
            "path",
            trades="Where the lane's slots keep their Rust build output (a data volume) against "
            "the slots' own volume; empty keeps it beside the slots",
        ),
        _int("lane.queueTarget", 2, 1, 100, "When the foreman starts another cell"),
        _int("lane.queueMax", 10, 1, 100, "Queued branches before new ones are held"),
        Dial("plans.ceiling", 85, "percent", 1, 100, "Factory use of a plan's week"),
        Dial(
            "cells.providers",
            DEFAULT_CELL_PROVIDERS,
            "providers",
            trades="Which providers' plans cells start on: model routing admits Claude (Opus) and "
            "Antigravity (Neon) for unattended cells and keeps Codex for review",
        ),
        _int("lane.coverageEvery", 5, 1, 100, "Merges between coverage runs on main"),
        _int(
            "lane.checkTimeoutMinutes",
            90,
            5,
            1440,
            "How long a PR's required check may run, and then how long the PR may wait in a "
            "merge queue, before it is the lane's trouble",
        ),
        _int(
            "lane.maxBaseReruns",
            2,
            1,
            100,
            "Local re-validations on a moved main before the PR's required check stands in",
        ),
        Dial("claims.leaseHours", 24, "number", 1, 168, "How long a silent claim holds an issue"),
        _int(
            "foreman.leaseMinutes",
            30,
            5,
            240,
            "How long a silent foreman keeps the lane from another session",
        ),
        Dial(
            "foreman.webhook",
            False,
            "bool",
            trades="Waking a fresh foreman session per event through the T3 Code webhook in "
            "the lane's webhook.json, against the foreman's own background lane-wait",
        ),
        _int("cells.maxEjections", 3, 1, 10, "Repair attempts before a branch is parked"),
        Dial("experience.hold", False, "bool", trades="Merging UI changes at once or seeing them"),
        Dial("lane.autostart", True, "bool", trades="Restarting the lane with the host"),
        _int("logs.keepDays", 30, 1, 365, "Disk against history"),
        Dial("review.enabled", True, "bool", trades="The improvement loop at all", owner_only=True),
        *(
            Dial(key, default, "int", 1, high, owner_only=True)
            for key, default, high in (
                ("review.minHours", 12, 168),
                ("review.baselineDays", 7, 90),
                ("review.minMerges", 10, 1000),
                ("review.minLaneHours", 4, 168),
                ("review.maxChecks", 4, 52),
                ("review.memoryDays", 30, 365),
                ("review.maxBadVerdicts", 3, 20),
                ("review.cellsMax", 1, 32),
                ("review.issuesMax", 3, 50),
            )
        ),
    )
}


def values(overrides: dict[str, Any]) -> dict[str, Any]:
    """Every dial's current value: the set value, else the default."""
    return {key: overrides.get(key, dial.default) for key, dial in DIALS.items()}


def value(overrides: dict[str, Any], key: str) -> Any:
    return overrides.get(key, DIALS[key].default)


def check(dial: Dial, raw: Any, maximum: float | None = None) -> str | None:
    """Why ``raw`` is not a value ``dial`` accepts, or None when it is."""
    high = dial.maximum if maximum is None else maximum
    if dial.kind == "path":
        if not isinstance(raw, str):
            return f"{dial.key} takes a directory path, or an empty string for the default"
        path = raw.strip()
        if path and not (path.startswith("/") or PureWindowsPath(path).is_absolute()):
            return f"{dial.key} takes an absolute directory path; {raw!r} is relative"
        return None
    if dial.kind == "bool":
        return None if isinstance(raw, bool) else f"{dial.key} takes true or false"
    if dial.kind == "providers":
        known = ", ".join(PROVIDER_FAMILIES)
        if not isinstance(raw, str) or not provider_list(raw):
            return f"{dial.key} takes a comma-separated list of providers from: {known}"
        unknown = [name for name in provider_list(raw) if name not in PROVIDER_FAMILIES]
        if unknown:
            return f"{dial.key} names unknown providers ({', '.join(unknown)}); known: {known}"
        return None
    if isinstance(raw, bool) or not isinstance(raw, int | float):
        return f"{dial.key} takes a number"
    if dial.kind == "int" and not float(raw).is_integer():
        return f"{dial.key} takes a whole number"
    if (dial.minimum is not None and raw < dial.minimum) or (high is not None and raw > high):
        bounds = f"between {_show(dial.minimum)} and {_show(high)}"
        return f"{dial.key} must be {bounds}; {_show(raw)} is out of range"
    return None


def provider_list(raw: Any) -> list[str]:
    """A ``providers`` dial's value as its families, lower-cased, in order, each once. A value
    that is not a string (a hand-edited state) reads as the default."""
    if not isinstance(raw, str):
        raw = DEFAULT_CELL_PROVIDERS
    names = [name.strip().lower() for name in raw.split(",")]
    return list(dict.fromkeys(name for name in names if name))


def normalize(dial: Dial, raw: Any) -> Any:
    if dial.kind == "path":
        return raw.strip()
    if dial.kind == "providers":
        return ",".join(provider_list(raw))
    return int(raw) if dial.kind == "int" else raw


def _show(number: float | None) -> str:
    if number is None:
        return "unbounded"
    return str(int(number)) if float(number).is_integer() else str(number)
