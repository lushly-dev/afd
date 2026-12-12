"""Unit declarations, input digests, and affected-unit planning for Local Trunk.

The adapter's ``units`` command has a second form for Local Trunk: invoked with
``--commit <commit>`` in a clean checkout of the **base** (never the change), it prints a
JSON declaration of each unit's input paths and the units it depends on:

    [
      {"unit": "package:parser", "paths": ["packages/parser/**"], "dependsOn": []},
      {
        "unit": "package:exporter",
        "paths": ["packages/exporter/**"],
        "dependsOn": ["package:parser"]
      }
    ]

(Or an object ``{"units": [...], "sharedPaths": [...]}``.)

For each unit ``U`` and fast check ``C``, the input digest at commit/tree ``T`` is a SHA-256
hash of:
- the git object ids of ``U``'s input paths at ``T`` (read via ``git rev-parse <T>:<path>``,
  no checkout; interior globs fall back to ``git ls-tree -r`` in the bare object store);
- the git object ids of whole-workspace ``shared_paths`` (and any unit-level ``sharedPaths``);
- the digests of every unit ``U`` depends on (computed in topological order);
- the check's name and resolved command (with ``{unit}`` substituted).

A unit is affected when its digest for at least one fast check differs between the base tip
and the candidate.
"""

from __future__ import annotations

import hashlib
import heapq
import json
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import PurePosixPath
from typing import Any

from botcore_factory.adapter import FactoryConfig, UnitCheck, matches
from botcore_factory.world import Processes, Trunk, WorldError

#: Timeout for the adapter's second-form ``units --commit <base>`` command.
UNITS_DECLARE_TIMEOUT_SECONDS = 120
#: Slot name used to check out the base commit when reading the base's unit declarations.
TRUNK_UNITS_SLOT = "units"
_GLOB_CHARS = frozenset("*?[")
_MISSING_SENTINEL = "<missing>"


class UnitDeclarationError(WorldError):
    """The base's units declaration could not be read or is structurally invalid."""


@dataclass(frozen=True)
class UnitSpec:
    """One declared unit: its name, input paths, dependencies and optional shared paths."""

    unit: str
    paths: tuple[str, ...]
    depends_on: tuple[str, ...] = ()
    shared_paths: tuple[str, ...] = ()


@dataclass(frozen=True)
class UnitGraph:
    """Validated, topologically ordered unit graph read from the base commit."""

    units: tuple[UnitSpec, ...]
    shared_paths: tuple[str, ...] = ()

    @property
    def by_name(self) -> dict[str, UnitSpec]:
        return {spec.unit: spec for spec in self.units}

    @property
    def names(self) -> list[str]:
        return [spec.unit for spec in self.units]


def _normalize_input_path(raw: Any, field_name: str) -> str:
    if not isinstance(raw, str) or not raw.strip() or "\x00" in raw:
        raise UnitDeclarationError(f"{field_name} entries must be non-empty relative path strings")
    cleaned = raw.strip().replace("\\", "/")
    if cleaned.startswith("/") or ":" in cleaned:
        raise UnitDeclarationError(f"{field_name} path {raw!r} must be relative to repository root")
    parts = PurePosixPath(cleaned).parts
    if ".." in parts:
        raise UnitDeclarationError(f"{field_name} path {raw!r} must not escape repository root")
    return cleaned


def _topological_sort(specs: Sequence[UnitSpec]) -> tuple[UnitSpec, ...]:
    """Order ``specs`` so every dependency precedes its dependents (alphabetical tie-breaking)."""
    by_name = {spec.unit: spec for spec in specs}
    in_degree: dict[str, int] = {spec.unit: 0 for spec in specs}
    dependents: dict[str, list[str]] = {spec.unit: [] for spec in specs}
    for spec in specs:
        for dep in spec.depends_on:
            if dep not in by_name:
                raise UnitDeclarationError(f"Unit {spec.unit!r} depends on unknown unit {dep!r}")
            if dep == spec.unit:
                raise UnitDeclarationError(f"Unit {spec.unit!r} cannot depend on itself")
            in_degree[spec.unit] += 1
            dependents[dep].append(spec.unit)
    ready = [name for name, deg in in_degree.items() if deg == 0]
    heapq.heapify(ready)
    ordered: list[UnitSpec] = []
    while ready:
        name = heapq.heappop(ready)
        ordered.append(by_name[name])
        for child in dependents[name]:
            in_degree[child] -= 1
            if in_degree[child] == 0:
                heapq.heappush(ready, child)
    if len(ordered) != len(specs):
        remaining = sorted(name for name, deg in in_degree.items() if deg > 0)
        raise UnitDeclarationError(f"Unit dependency cycle involving: {', '.join(remaining)}")
    return tuple(ordered)


def parse_unit_declarations(raw: Any, *, extra_shared_paths: Sequence[str] = ()) -> UnitGraph:
    """Validate and topologically sort a second-form ``units`` JSON payload."""
    shared: list[str] = []
    if isinstance(raw, dict):
        items = raw.get("units")
        raw_shared = raw.get("sharedPaths") or []
        if not isinstance(raw_shared, list):
            raise UnitDeclarationError("units declaration 'sharedPaths' must be a list")
        shared.extend(_normalize_input_path(p, "sharedPaths") for p in raw_shared)
    elif isinstance(raw, list):
        items = raw
    else:
        raise UnitDeclarationError(
            "Second-form units declaration must be a JSON list of units or {units: [...]}"
        )
    if not isinstance(items, list):
        raise UnitDeclarationError("units declaration 'units' must be a JSON list")

    for path in extra_shared_paths:
        shared.append(_normalize_input_path(path, "shared_paths"))
    dedup_shared = tuple(dict.fromkeys(shared))

    seen: set[str] = set()
    specs: list[UnitSpec] = []
    for entry in items:
        if not isinstance(entry, dict):
            raise UnitDeclarationError("Each unit declaration must be a JSON object")
        unit_name = entry.get("unit")
        if not isinstance(unit_name, str) or not unit_name.strip():
            raise UnitDeclarationError("Each unit declaration must have a non-empty 'unit' string")
        unit_name = unit_name.strip()
        if unit_name in seen:
            raise UnitDeclarationError(f"Duplicate unit declaration: {unit_name!r}")
        seen.add(unit_name)
        raw_paths = entry.get("paths")
        if not isinstance(raw_paths, list) or not raw_paths:
            raise UnitDeclarationError(f"Unit {unit_name!r} must declare a non-empty 'paths' list")
        paths = tuple(
            dict.fromkeys(_normalize_input_path(p, f"{unit_name}.paths") for p in raw_paths)
        )
        raw_deps = entry.get("dependsOn")
        if raw_deps is None:
            deps: tuple[str, ...] = ()
        elif isinstance(raw_deps, list) and all(isinstance(d, str) and d.strip() for d in raw_deps):
            deps = tuple(dict.fromkeys(d.strip() for d in raw_deps))
        else:
            raise UnitDeclarationError(f"Unit {unit_name!r} 'dependsOn' must be a list of strings")
        raw_unit_shared = entry.get("sharedPaths") or []
        if not isinstance(raw_unit_shared, list):
            raise UnitDeclarationError(f"Unit {unit_name!r} 'sharedPaths' must be a list")
        unit_shared = tuple(
            dict.fromkeys(
                _normalize_input_path(p, f"{unit_name}.sharedPaths") for p in raw_unit_shared
            )
        )
        specs.append(
            UnitSpec(unit=unit_name, paths=paths, depends_on=deps, shared_paths=unit_shared)
        )

    return UnitGraph(units=_topological_sort(specs), shared_paths=dedup_shared)


def resolve_unit_command(check: UnitCheck, unit: str) -> list[str]:
    """Substitute ``{unit}`` into ``check.run`` for ``unit``."""
    return [part.replace("{unit}", unit) for part in check.run]


def read_base_units(
    trunk: Trunk,
    processes: Processes,
    config: FactoryConfig,
    base: str,
    *,
    node_path: Sequence[str] = (),
) -> UnitGraph:
    """Read unit declarations from ``base`` (never from a change's branch or candidate).

    For a fixture trunk, reads the fixture's ``units`` and ``sharedPaths`` through the same
    validator. For a real bare trunk, checks out ``base`` into the clean ``units`` slot and
    runs ``[*config.units, "--commit", base]`` there so a change cannot narrow its own inputs.
    """
    from botcore_factory.fixture_trunk import FixtureTrunk

    if isinstance(trunk, FixtureTrunk):
        raw_units, raw_shared = trunk.fixture_units()
        return parse_unit_declarations(
            raw_units,
            extra_shared_paths=[*config.shared_paths, *raw_shared],
        )
    if not config.units:
        return UnitGraph(units=(), shared_paths=tuple(dict.fromkeys(config.shared_paths)))
    with trunk.with_slot(TRUNK_UNITS_SLOT, base) as checkout:
        done = processes.run(
            [*config.units, "--commit", base],
            cwd=checkout,
            timeout=UNITS_DECLARE_TIMEOUT_SECONDS,
            label="units-declare",
            path=node_path,
        )
    if done.returncode != 0:
        detail = (done.stderr.strip() or done.stdout.strip())[:240]
        raise UnitDeclarationError(
            f"units --commit {base[:12]} exited {done.returncode}: {detail or 'no output'}"
        )
    try:
        parsed = json.loads(done.stdout)
    except ValueError as exc:
        raise UnitDeclarationError("units --commit printed invalid JSON") from exc
    return parse_unit_declarations(parsed, extra_shared_paths=config.shared_paths)


def fast_unit_checks(trunk: Trunk, config: FactoryConfig) -> list[UnitCheck]:
    """The fast-tier unit checks to compute digests for and run.

    Returns ``[]`` on a real trunk when no ``checks`` are configured so the lane never runs a
    placeholder command or fabricates passing evidence.
    """
    from botcore_factory.fixture_trunk import FixtureTrunk

    if config.checks:
        return list(config.checks)
    if isinstance(trunk, FixtureTrunk):
        names = trunk.fixture_fast_checks()
        return [UnitCheck(name=name, run=["fixture-check", name, "{unit}"]) for name in names]
    return []


def _plain_git_path(path: str) -> str | None:
    """Strip a trailing ``/**`` or ``/`` if the remaining path has no wildcard characters.

    Returns ``""`` for repository root (``"."`` or ``"**"``), the relative path for a plain
    file or directory tree, or ``None`` when the path contains interior globs.
    """
    cleaned = path.strip().replace("\\", "/")
    if cleaned in (".", "./", "**", "./**"):
        return ""
    if cleaned.endswith("/**"):
        cleaned = cleaned[:-3]
    cleaned = cleaned.rstrip("/")
    if not cleaned:
        return ""
    if any(ch in _GLOB_CHARS for ch in cleaned):
        return None
    return cleaned


def _resolve_input_oids(
    trunk: Trunk,
    ref: str,
    paths: Sequence[str],
    *,
    worktree: str | None = None,
    tree_cache: list[tuple[str, str]] | None = None,
) -> tuple[list[list[str]], list[tuple[str, str]] | None]:
    """Resolve each declared input path at ``ref`` to its git object id without a checkout."""
    entries: list[list[str]] = []
    cached = tree_cache
    for path in sorted(set(paths)):
        plain = _plain_git_path(path)
        if plain is not None:
            oid = trunk.object_id(ref, plain, worktree=worktree)
            entries.append([path, oid if oid is not None else _MISSING_SENTINEL])
        else:
            if cached is None:
                cached = trunk.list_tree(ref, worktree=worktree)
            matched = [[rel, oid] for rel, oid in cached if matches(rel, [path])]
            digest = hashlib.sha256(
                json.dumps(matched, separators=(",", ":")).encode("utf-8")
            ).hexdigest()
            entries.append([path, f"glob:{digest}"])
    return entries, cached


def compute_unit_digests(
    trunk: Trunk,
    graph: UnitGraph,
    checks: Sequence[UnitCheck],
    ref: str,
    *,
    shared_paths: Sequence[str] = (),
    worktree: str | None = None,
) -> dict[tuple[str, str], str]:
    """Compute ``{(unit, check_name): digest}`` at git commit or tree ``ref`` (no checkout).

    A unit's digest hashes:
    - the git object ids of its declared input paths (``git rev-parse <ref>:<path>``);
    - the git object ids of whole-workspace and unit shared paths;
    - the digests of the units it depends on (already computed in topological order);
    - the check's name and resolved command.
    """
    all_shared = tuple(dict.fromkeys([*graph.shared_paths, *shared_paths]))
    tree_cache: list[tuple[str, str]] | None = None
    shared_oids, tree_cache = _resolve_input_oids(
        trunk, ref, all_shared, worktree=worktree, tree_cache=tree_cache
    )
    own_oids_by_unit: dict[str, list[list[str]]] = {}
    unit_shared_by_unit: dict[str, list[list[str]]] = {}
    for spec in graph.units:
        own_oids, tree_cache = _resolve_input_oids(
            trunk, ref, spec.paths, worktree=worktree, tree_cache=tree_cache
        )
        own_oids_by_unit[spec.unit] = own_oids
        if spec.shared_paths:
            u_shared, tree_cache = _resolve_input_oids(
                trunk, ref, spec.shared_paths, worktree=worktree, tree_cache=tree_cache
            )
            unit_shared_by_unit[spec.unit] = u_shared
        else:
            unit_shared_by_unit[spec.unit] = []

    digests: dict[tuple[str, str], str] = {}
    if not checks:
        # No unit checks configured: compute structural input digests under check name "" so
        # affected_units still reports which units changed without fabricating check evidence.
        for spec in graph.units:
            dep_digests = [[dep, digests[(dep, "")]] for dep in sorted(spec.depends_on)]
            payload = {
                "v": 1,
                "unit": spec.unit,
                "inputs": own_oids_by_unit[spec.unit],
                "shared": [*shared_oids, *unit_shared_by_unit[spec.unit]],
                "dependsOn": dep_digests,
            }
            canonical = json.dumps(payload, separators=(",", ":"), sort_keys=True)
            digests[(spec.unit, "")] = (
                "sha256:" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()
            )
        return digests
    for check in checks:
        for spec in graph.units:
            dep_digests = [[dep, digests[(dep, check.name)]] for dep in sorted(spec.depends_on)]
            payload = {
                "v": 1,
                "unit": spec.unit,
                "check": check.name,
                "command": resolve_unit_command(check, spec.unit),
                "inputs": own_oids_by_unit[spec.unit],
                "shared": [*shared_oids, *unit_shared_by_unit[spec.unit]],
                "dependsOn": dep_digests,
            }
            canonical = json.dumps(payload, separators=(",", ":"), sort_keys=True)
            digests[(spec.unit, check.name)] = (
                "sha256:" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()
            )
    return digests


def affected_units(
    graph: UnitGraph,
    tip_digests: dict[tuple[str, str], str],
    candidate_digests: dict[tuple[str, str], str],
) -> list[str]:
    """Units (in topological order) whose digest differs between tip and candidate."""
    changed: list[str] = []
    for spec in graph.units:
        unit_keys = [key for key in candidate_digests if key[0] == spec.unit]
        if any(candidate_digests[key] != tip_digests.get(key) for key in unit_keys):
            changed.append(spec.unit)
    return changed


@dataclass(frozen=True)
class CandidateUnitPlan:
    """Affected units and their per-check digests at ``candidate`` relative to ``tip``."""

    graph: UnitGraph
    checks: tuple[UnitCheck, ...]
    affected: tuple[str, ...]
    tip_digests: dict[tuple[str, str], str]
    candidate_digests: dict[tuple[str, str], str]


@dataclass(frozen=True)
class CandidateContext:
    """Inputs identifying a candidate relative to ``tip`` for unit-digest planning."""

    tip: str
    candidate_ref: str
    changed_paths: Sequence[str] = ()
    head: str = ""
    attempt: int = 1
    worktree: str | None = None
    node_path: Sequence[str] = ()


def plan_candidate_units(
    trunk: Trunk,
    processes: Processes,
    config: FactoryConfig,
    ctx: CandidateContext,
) -> CandidateUnitPlan:
    """Compute the affected units and digests for ``ctx.candidate_ref`` against ``ctx.tip``.

    Reads the units declaration strictly from ``ctx.tip`` (the base), never from the change.
    """
    from botcore_factory.fixture_trunk import FixtureTrunk

    graph = read_base_units(trunk, processes, config, ctx.tip, node_path=ctx.node_path)
    checks = tuple(fast_unit_checks(trunk, config))
    if not graph.units:
        return CandidateUnitPlan(
            graph=graph,
            checks=checks,
            affected=(),
            tip_digests={},
            candidate_digests={},
        )
    if isinstance(trunk, FixtureTrunk):
        tip_digests, candidate_digests = trunk.fixture_digests(
            graph,
            checks,
            tip=ctx.tip,
            head=ctx.head or ctx.candidate_ref,
            changed_paths=ctx.changed_paths,
            attempt=ctx.attempt,
        )
    else:
        tip_digests = compute_unit_digests(trunk, graph, checks, ctx.tip, worktree=ctx.worktree)
        candidate_digests = compute_unit_digests(
            trunk, graph, checks, ctx.candidate_ref, worktree=ctx.worktree
        )
    affected = tuple(affected_units(graph, tip_digests, candidate_digests))
    return CandidateUnitPlan(
        graph=graph,
        checks=checks,
        affected=affected,
        tip_digests=tip_digests,
        candidate_digests=candidate_digests,
    )
