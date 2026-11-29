"""Headless, local-only Health audit contract. Audits never write artifacts."""

from __future__ import annotations

import json
import math
import os
import re
import shutil
import subprocess
from collections import Counter
from collections.abc import Callable, Iterable, Mapping
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from types import MappingProxyType
from typing import Literal

from . import checks, drift, workflows
from .measures import MEASURE_DIRECTIONS, MEASURES_SCHEMA_VERSION, Measure, validate_measures

Status = Literal["passed", "failed", "warn", "skipped", "disabled", "unavailable", "error"]
Severity = Literal["required", "advisory"]
STATUSES = ("passed", "failed", "warn", "skipped", "disabled", "unavailable", "error")
SEVERITIES = ("required", "advisory")
VERDICTS = ("passed", "not_passed", "no_required_checks")
# Remediation is not implemented; a policy may only declare that it is off.
REMEDIATION_POLICIES = ("none",)
# The report contract this version emits; earlier report schemas stay readable.
SCHEMA_VERSION = "1.3"
REPORT_SCHEMA_VERSIONS = ("1.0", "1.1", "1.2", "1.3")
# Caller-owned policy and targets files have their own, separate version.
CONFIG_SCHEMA_VERSION = "1.0"
GENERATOR = {"name": "lushly-health", "version": "0.1.0"}
_IDENTIFIER = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._-]*")


@dataclass(frozen=True)
class Target:
    """One explicitly selected local directory. Health never discovers targets.

    A unit inside a larger repository names that repository's root too, because
    repository-level checks read files that live there. Without it the target is the root.
    """

    id: str
    path: Path
    language: str
    repository_root: Path | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.id, str) or not _IDENTIFIER.fullmatch(self.id):
            raise ValueError("Target id must be a stable, nonempty identifier")
        if not isinstance(self.language, str) or not _IDENTIFIER.fullmatch(self.language):
            raise ValueError("Target language must be a nonempty identifier")
        object.__setattr__(self, "path", Path(self.path).resolve())
        if self.repository_root is not None:
            root = Path(self.repository_root).resolve()
            if not self.path.is_relative_to(root):
                raise ValueError("Target path must lie within its repository_root")
            object.__setattr__(self, "repository_root", root)

    def describe(self) -> dict:
        row = {"id": self.id, "path": str(self.path), "language": self.language}
        if self.repository_root is not None:
            row["repository_root"] = str(self.repository_root)
        return row


@dataclass(frozen=True)
class Policy:
    """Select named opinionated checks; no universal baseline is assumed."""

    check_ids: tuple[str, ...]
    disabled: frozenset[str] = frozenset()
    severity: Mapping[str, Severity] = field(default_factory=dict)
    remediation: str = "none"

    def __post_init__(self) -> None:
        object.__setattr__(self, "check_ids", tuple(self.check_ids))
        object.__setattr__(self, "disabled", frozenset(self.disabled))
        if len(set(self.check_ids)) != len(self.check_ids):
            raise ValueError("Duplicate check ids are not allowed")
        if set(self.check_ids) - set(CHECKS):
            raise ValueError("Unknown check id; inspect capabilities()")
        if self.disabled - set(self.check_ids):
            raise ValueError("Disabled checks must be selected checks")
        severity = dict(self.severity)
        if set(severity) - set(self.check_ids):
            raise ValueError("Severity may only be set for selected checks")
        if set(severity.values()) - set(SEVERITIES):
            raise ValueError("Severity must be required or advisory")
        object.__setattr__(self, "severity", MappingProxyType(severity))
        if self.remediation not in REMEDIATION_POLICIES:
            raise ValueError("No remediation is implemented; remediation must be none")

    def severity_of(self, check_id: str) -> Severity:
        return self.severity.get(check_id, CHECKS[check_id].default_severity)

    def describe(self) -> dict:
        return {
            "check_ids": list(self.check_ids),
            "disabled": sorted(self.disabled),
            "severity": {key: self.severity_of(key) for key in self.check_ids},
            "remediation": self.remediation,
        }


@dataclass(frozen=True)
class CheckSpec:
    run: Callable[[Path, str], dict]
    languages: frozenset[str] | None = None
    tools: tuple[str, ...] = ()
    evidence_paths: tuple[str, ...] = ()
    # "repository" checks read the target's repository_root when it declares one, and so
    # do "target" checks for these languages, whose configuration lives at the root.
    scope: Literal["target", "repository"] = "target"
    repository_languages: frozenset[str] = frozenset()
    # Inputs found by the check itself; declared globs would visit trees it never reads.
    find_inputs: Callable[[Path], list[Path]] | None = None
    default_severity: Severity = "required"
    # Optional target-scoped runner that also receives the target's declared repository_root.
    run_with_root: Callable[[Path, str, Path | None], dict] | None = None
    # Additional repository-root inputs read when a target declares repository_root.
    repository_evidence_paths: tuple[str, ...] = ()
    repository_evidence_languages: frozenset[str] = frozenset()


@dataclass(frozen=True)
class Outcome:
    check_id: str
    target: str
    status: Status
    severity: Severity
    message: str
    evidence: dict = field(default_factory=dict)
    remediation: str | None = None
    schema_version: str = SCHEMA_VERSION


def _last_commit(path: Path, language: str) -> dict:
    # Adapted from the source's read-only git metric: bounded execution and no age policy.
    if not (path / ".git").exists():
        # Never report an enclosing repository's history for a nested directory.
        return {
            "status": "unavailable",
            "message": "Target is not the root of a Git checkout",
            "suggestion": "Select the checkout root or disable this check",
        }
    result = subprocess.run(
        ["git", "--no-optional-locks", "log", "-1", "--format=%ct"],
        cwd=path,
        # Inherited GIT_* routing (for example from a hook) could select another repository.
        env={key: value for key, value in os.environ.items() if not key.startswith("GIT_")},
        capture_output=True,
        text=True,
        timeout=5,
        check=False,
    )
    if result.returncode or not result.stdout.strip():
        return {
            "status": "unavailable",
            "message": "No commit timestamp available",
            "suggestion": "Use a Git checkout with at least one commit",
        }
    timestamp = int(result.stdout.strip())
    return {
        "status": "pass",
        "message": "Latest checkout commit timestamp observed",
        "metric": str(timestamp),
    }


def _node_alignment(path: Path, language: str) -> dict:
    """Keep the source major-alignment check while exposing unsupported inputs."""
    package = path / "package.json"
    if package.exists():
        manifest = json.loads(package.read_text())
        engine = manifest.get("engines", {}).get("node")
        if engine is not None and (
            not isinstance(engine, str) or not re.fullmatch(r">=\d+(?:\.\d+){0,2}", engine.strip())
        ):
            return {
                "status": "warn",
                "message": "Node engine range exceeds the major-floor heuristic",
                "suggestion": "Evaluate this engine range with a semver-aware tool",
            }
    for name in (".nvmrc", ".node-version"):
        version = path / name
        if version.exists() and not re.fullmatch(
            r"v?\d+(?:\.\d+){0,2}", version.read_text().strip()
        ):
            return {
                "status": "warn",
                "message": "Node version declaration is not a literal version",
                "suggestion": "Resolve the declaration to a concrete Node major before comparison",
            }
    majors, unreadable = workflows.ci_node_majors(path / ".github/workflows")
    if unreadable:
        return {
            "status": "warn",
            "message": f"CI Node version in {unreadable} could not be resolved",
            "suggestion": "Resolve the CI expression before comparing Node majors",
        }
    result = checks.check_node_version_alignment(path, language)
    local = checks._read_local_node_majors(path)
    if not majors or len(set(local.values())) != 1:
        return result
    message = result.get("message") or ""
    if result["status"] != "pass" and "does not match CI" not in message:
        return result
    # The source function misreads lists and misses matrix expressions and folded values,
    # so the CI comparison is decided here. It stops at that comparison, so engines follow.
    declared = next(iter(local.values()))
    if declared not in majors:
        return {
            "status": "fail",
            "message": f"Local Node version {declared} does not match CI versions {sorted(majors)}",
            "suggestion": "Align .nvmrc/.node-version with the Node version used in GitHub Actions",
        }
    floor = checks._read_package_engines_node_major(path)
    if floor is not None and declared < floor:
        return {
            "status": "fail",
            "message": (
                f"Local Node version {declared} is below package.json engines minimum {floor}"
            ),
            "suggestion": "Raise .nvmrc/.node-version to satisfy package.json engines.node",
        }
    sources = ", ".join(f"{name}={major}" for name, major in sorted(local.items()))
    engines = f", engines>={floor}" if floor is not None else ""
    return {
        "status": "pass",
        "message": f"Node version declarations aligned ({sources}, CI={sorted(majors)}{engines})",
        "metric": str(declared),
    }


def _ci_present(path: Path, language: str) -> dict:
    """Keep the source check's failures, but only a workflow that runs on changes is CI."""
    result = checks.check_ci_present(path, language)
    if result["status"] != "pass":
        return result
    found = workflows.find_ci_workflow(path / ".github/workflows")
    if found is None:
        return {
            "status": "fail",
            "message": "Workflows mention test and build but none runs on pushes or pull requests",
            "suggestion": "Add a workflow that tests and builds pull requests or branch pushes",
        }
    return {**result, "message": f"CI workflow found: {found}"}


def _agent_skills_mirror(path: Path, language: str) -> dict:
    """Want .agents/skills as a live mirror of .claude/skills; a .codex/skills one only warns.

    Codex and other agents document .agents/skills for repository skills, and Claude Code
    reads only .claude/skills. The source check still judges a legacy .codex/skills mirror,
    but every suggestion points at .agents/skills, and a leftover .codex/skills warns.
    """
    canonical = path / ".claude" / "skills"
    mirror = path / ".agents" / "skills"
    legacy = path / ".codex" / "skills"
    create = "Create .agents/skills as a symlink or junction to .claude/skills"
    replace = "Replace .agents/skills with a symlink or junction to .claude/skills"
    if not canonical.is_dir():
        return {
            "status": "fail",
            "message": ".claude/skills/ directory not found",
            "suggestion": "Run 'botcore skill-seed' before creating the .agents/skills mirror",
        }
    if not os.path.lexists(mirror):
        if not os.path.lexists(legacy):
            return {
                "status": "fail",
                "message": ".agents/skills mirror not found",
                "suggestion": create,
            }
        result = checks.check_codex_skills_mirror(path, language)
        if result["status"] != "pass":
            return {
                **result,
                "suggestion": "Move any changes only in .codex/skills into .claude/skills, "
                f"{create[0].lower()}{create[1:]}, then remove .codex/skills",
            }
        return {
            "status": "warn",
            "message": ".codex/skills mirrors .claude/skills, but Codex now reads .agents/skills",
            "suggestion": f"{create}, then remove .codex/skills",
            "metric": "legacy_mirror",
        }
    try:
        live = os.path.samefile(mirror, canonical)
    except OSError:
        live = False
    if live:
        if os.path.lexists(legacy):
            return {
                "status": "warn",
                "message": ".agents/skills mirrors .claude/skills, but .codex/skills remains",
                "suggestion": "Remove .codex/skills; Codex also loads it",
                "metric": "legacy_mirror_present",
            }
        return {
            "status": "pass",
            "message": ".agents/skills mirrors .claude/skills",
            "metric": "mirrored",
        }
    if not mirror.is_dir():
        return {
            "status": "fail",
            "message": ".agents/skills exists but is not a directory mirror",
            "suggestion": replace,
        }
    found = [
        "Mirror-only" + item[len("Codex-only") :] if item.startswith("Codex-only") else item
        for item in checks._summarize_skill_tree_drift(canonical, mirror)
    ]
    if found:
        return {
            "status": "fail",
            "message": ".agents/skills is a standalone copy and has content to migrate: "
            + "; ".join(found),
            "suggestion": "Move mirror-only changes into .claude/skills, then replace "
            ".agents/skills with a symlink or junction",
        }
    return {
        "status": "fail",
        "message": ".agents/skills exists separately and is not a live mirror of .claude/skills",
        "suggestion": replace,
    }


COVERAGE_RATCHETS_PATH = "scripts/policy/coverage-ratchets.json"
_COVERAGE_RATCHET_METRICS = frozenset({"statements", "branches", "functions", "lines"})


def _coverage_ratchets_roots(target_path: Path, repository_root: Path | None) -> list[Path]:
    """Return directories from target_path up to repository_root (inclusive), failing closed."""
    current = target_path.resolve()
    stop = repository_root.resolve() if repository_root is not None else current
    if not current.is_relative_to(stop):
        return [current]
    roots: list[Path] = [current]
    while current != stop:
        parent = current.parent
        if parent == current:
            break
        current = parent
        roots.append(current)
    return roots


def _valid_ratchet_unit_path(config_root: Path, raw_path: object) -> Path | None:
    if not isinstance(raw_path, str) or not raw_path or "\\" in raw_path:
        return None
    parts = raw_path.split("/")
    if raw_path.startswith("/") or ".." in parts or (len(raw_path) >= 2 and raw_path[1] == ":"):
        return None
    resolved = (config_root / raw_path).resolve()
    if not resolved.is_relative_to(config_root):
        return None
    return resolved


def _unit_has_positive_floors(groups: object) -> bool:
    if not isinstance(groups, list) or not groups:
        return False
    for group in groups:
        if not isinstance(group, dict):
            return False
        floors = group.get("floors")
        if not isinstance(floors, dict) or not floors:
            return False
        for metric, value in floors.items():
            if metric not in _COVERAGE_RATCHET_METRICS:
                return False
            if (
                isinstance(value, bool)
                or not isinstance(value, int | float)
                or not math.isfinite(value)
                or value <= 0
                or value > 100
            ):
                return False
    return True


def _read_coverage_ratchets(config_root: Path) -> set[Path] | None:
    """Read gated unit directories from scripts/policy/coverage-ratchets.json if present."""
    config_file = config_root / COVERAGE_RATCHETS_PATH
    if not config_file.is_file():
        return None
    data = json.loads(config_file.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not isinstance(data.get("units"), list):
        raise ValueError("coverage-ratchets config must declare a units list")
    resolved_root = config_root.resolve()
    units: set[Path] = set()
    for entry in data["units"]:
        if not isinstance(entry, dict):
            continue
        unit_path = _valid_ratchet_unit_path(resolved_root, entry.get("path"))
        if unit_path is not None and _unit_has_positive_floors(entry.get("groups")):
            units.add(unit_path)
    return units


def _coverage_thresholds(path: Path, language: str, repository_root: Path | None = None) -> dict:
    """Keep the source coverage check while counting units gated by coverage-ratchets.json."""
    if language != "typescript":
        return checks.check_coverage_thresholds(path, language)

    # Check target's own root vitest.config.ts before reading any ratchets config so an
    # unrelated malformed ancestor ratchets file cannot break a self-gated target.
    vitest = path / "vitest.config.ts"
    if vitest.exists() and "thresholds" in vitest.read_text(encoding="utf-8"):
        return {
            "status": "pass",
            "message": "vitest.config.ts has coverage thresholds",
            "metric": "yes",
        }

    target_resolved = path.resolve()
    repo_root_resolved = repository_root.resolve() if repository_root is not None else None
    roots = _coverage_ratchets_roots(target_resolved, repo_root_resolved)
    own_ratchets = _read_coverage_ratchets(roots[0])
    ancestor_ratchets: list[tuple[Path, set[Path]]] = []
    for ancestor in roots[1:]:
        found = _read_coverage_ratchets(ancestor)
        if found is not None:
            ancestor_ratchets.append((ancestor, found))

    all_ratchets: set[Path] = set(own_ratchets or ())
    for _, found in ancestor_ratchets:
        all_ratchets.update(found)

    if own_ratchets is not None and target_resolved in own_ratchets:
        return {
            "status": "pass",
            "message": f"Coverage floors configured in {COVERAGE_RATCHETS_PATH}",
            "metric": "yes",
        }
    for ancestor, found in ancestor_ratchets:
        if target_resolved in found:
            rel = target_resolved.relative_to(ancestor).as_posix()
            rel_config = (
                (ancestor / COVERAGE_RATCHETS_PATH).relative_to(repo_root_resolved).as_posix()
                if repo_root_resolved is not None
                else COVERAGE_RATCHETS_PATH
            )
            return {
                "status": "pass",
                "message": f"Coverage floors configured in {rel_config} ({rel})",
                "metric": "yes",
                "_evidence_base": "repository_root",
                "_evidence_paths": [rel_config],
            }

    pkg_configs = sorted(path.glob("packages/*/vitest.config.ts"))
    if pkg_configs:
        vitest_gated = {c for c in pkg_configs if "thresholds" in c.read_text(encoding="utf-8")}
        ratchet_gated = {
            c for c in pkg_configs if c not in vitest_gated and c.parent.resolve() in all_ratchets
        }
        gated_count = len(vitest_gated) + len(ratchet_gated)
        if gated_count:
            uses_ancestor = bool(
                ratchet_gated
                and repo_root_resolved is not None
                and not (
                    own_ratchets is not None
                    and all(c.parent.resolve() in own_ratchets for c in ratchet_gated)
                )
            )
            if ratchet_gated and uses_ancestor and repo_root_resolved is not None:
                matched_configs: list[str] = []
                if own_ratchets is not None and any(
                    c.parent.resolve() in own_ratchets for c in ratchet_gated
                ):
                    matched_configs.append(
                        (target_resolved / COVERAGE_RATCHETS_PATH)
                        .relative_to(repo_root_resolved)
                        .as_posix()
                    )
                for ancestor, found in ancestor_ratchets:
                    if any(c.parent.resolve() in found for c in ratchet_gated):
                        matched_configs.append(
                            (ancestor / COVERAGE_RATCHETS_PATH)
                            .relative_to(repo_root_resolved)
                            .as_posix()
                        )
                rel_target = target_resolved.relative_to(repo_root_resolved).as_posix()
                pkg_glob = (
                    f"{rel_target}/packages/*/vitest.config.ts"
                    if rel_target != "."
                    else "packages/*/vitest.config.ts"
                )
                config_list = ", ".join(matched_configs)
                return {
                    "status": "pass",
                    "message": (
                        f"{gated_count}/{len(pkg_configs)} package configs have thresholds "
                        f"({len(ratchet_gated)} via {config_list})"
                    ),
                    "metric": f"{gated_count}/{len(pkg_configs)}",
                    "_evidence_base": "repository_root",
                    "_evidence_paths": [pkg_glob, *matched_configs],
                }
            if ratchet_gated:
                message = (
                    f"{gated_count}/{len(pkg_configs)} package configs have thresholds "
                    f"({len(ratchet_gated)} via {COVERAGE_RATCHETS_PATH})"
                )
            else:
                message = f"{gated_count}/{len(pkg_configs)} package configs have thresholds"
            return {
                "status": "pass",
                "message": message,
                "metric": f"{gated_count}/{len(pkg_configs)}",
            }
        fail_result: dict = {
            "status": "fail",
            "message": f"{len(pkg_configs)} package vitest configs but none have thresholds",
            "suggestion": (
                "Add coverage.thresholds to package vitest configs or register units in "
                f"{COVERAGE_RATCHETS_PATH}"
            ),
        }
        if ancestor_ratchets and repo_root_resolved is not None:
            rel_target = target_resolved.relative_to(repo_root_resolved).as_posix()
            prefix = f"{rel_target}/" if rel_target != "." else ""
            fail_result["_evidence_base"] = "repository_root"
            fail_result["_evidence_paths"] = [
                f"{prefix}packages/*/vitest.config.ts",
                *[
                    (ancestor / COVERAGE_RATCHETS_PATH).relative_to(repo_root_resolved).as_posix()
                    for ancestor, _ in ancestor_ratchets
                ],
            ]
        return fail_result

    if own_ratchets:
        existing_ts_units = [
            unit
            for unit in own_ratchets
            if unit.is_dir()
            and ((unit / "package.json").is_file() or (unit / "vitest.config.ts").is_file())
        ]
        if existing_ts_units:
            count = len(existing_ts_units)
            return {
                "status": "pass",
                "message": f"{count} unit(s) configured in {COVERAGE_RATCHETS_PATH}",
                "metric": str(count),
            }

    fallback = checks.check_coverage_thresholds(path, language)
    if fallback.get("status") == "fail" and ancestor_ratchets and repo_root_resolved is not None:
        rel_target = target_resolved.relative_to(repo_root_resolved).as_posix()
        prefix = f"{rel_target}/" if rel_target != "." else ""
        return {
            **fallback,
            "_evidence_base": "repository_root",
            "_evidence_paths": [
                f"{prefix}vitest.config.ts",
                f"{prefix}packages/*/vitest.config.ts",
                f"{prefix}botcore.toml",
                *[
                    (ancestor / COVERAGE_RATCHETS_PATH).relative_to(repo_root_resolved).as_posix()
                    for ancestor, _ in ancestor_ratchets
                ],
            ],
        }
    return fallback


CHECKS: dict[str, CheckSpec] = {
    "node_version_alignment": CheckSpec(
        _node_alignment,
        frozenset({"typescript"}),
        evidence_paths=(".nvmrc", ".node-version", "package.json", ".github/workflows"),
        scope="repository",
    ),
    "agent_skills_mirror": CheckSpec(
        _agent_skills_mirror,
        evidence_paths=(".claude/skills", ".agents/skills", ".codex/skills"),
        scope="repository",
    ),
    "lefthook_configured": CheckSpec(
        checks.check_lefthook_configured, evidence_paths=("lefthook.yml",), scope="repository"
    ),
    "linter_strict": CheckSpec(
        checks.check_linter_strict,
        frozenset({"typescript", "python"}),
        evidence_paths=("biome.json", "pyproject.toml"),
        repository_languages=frozenset({"typescript"}),
    ),
    "ci_present": CheckSpec(_ci_present, evidence_paths=(".github/workflows",), scope="repository"),
    "dependabot_configured": CheckSpec(
        checks.check_dependabot_configured,
        evidence_paths=(".github/dependabot.yml",),
        scope="repository",
    ),
    "commitlint_configured": CheckSpec(
        checks.check_commitlint_configured,
        frozenset({"typescript"}),
        evidence_paths=("commitlint.config.mjs", "commitlint.config.js"),
        scope="repository",
    ),
    "coverage_thresholds": CheckSpec(
        _coverage_thresholds,
        frozenset({"typescript", "python"}),
        evidence_paths=(
            "vitest.config.ts",
            "packages/*/vitest.config.ts",
            "botcore.toml",
            COVERAGE_RATCHETS_PATH,
        ),
        run_with_root=_coverage_thresholds,
        repository_evidence_paths=(COVERAGE_RATCHETS_PATH,),
        repository_evidence_languages=frozenset({"typescript"}),
    ),
    "dead_code_tool": CheckSpec(
        checks.check_dead_code_tool,
        frozenset({"typescript", "python"}),
        evidence_paths=("package.json", "pyproject.toml"),
        repository_languages=frozenset({"typescript"}),
    ),
    "gitattributes_lf": CheckSpec(
        checks.check_gitattributes_lf, evidence_paths=(".gitattributes",), scope="repository"
    ),
    "changesets_configured": CheckSpec(
        checks.check_changesets_configured,
        evidence_paths=(".changeset", "package.json"),
        scope="repository",
    ),
    "last_commit": CheckSpec(
        _last_commit, tools=("git",), evidence_paths=(".git",), scope="repository"
    ),
    "dependency_version_drift": CheckSpec(
        drift.check_dependency_version_drift,
        evidence_paths=drift.EVIDENCE_PATHS,
        scope="repository",
        default_severity="advisory",
        find_inputs=drift.find_lockfiles,
    ),
}


def capabilities() -> dict:
    return {
        "schema_version": SCHEMA_VERSION,
        "generator": dict(GENERATOR),
        "config_schema_version": CONFIG_SCHEMA_VERSION,
        "measures_schema_version": MEASURES_SCHEMA_VERSION,
        "statuses": list(STATUSES),
        "severities": list(SEVERITIES),
        "verdicts": list(VERDICTS),
        "measure_directions": list(MEASURE_DIRECTIONS),
        "remediation_policies": list(REMEDIATION_POLICIES),
        "checks": [
            {
                "check_id": key,
                "languages": sorted(spec.languages) if spec.languages else None,
                "required_tools": list(spec.tools),
                "effects": ["target_read", "subprocess"] if spec.tools else ["target_read"],
                "network": False,
                "scope": spec.scope,
                "repository_languages": sorted(spec.repository_languages),
                "default_severity": spec.default_severity,
            }
            for key, spec in CHECKS.items()
        ],
        "commands": {
            "audit": {"effects": ["target_read"], "subprocess_when_selected": ["last_commit"]},
            "write_report": {"effects": ["artifact_write"], "explicit_scope_required": True},
            "onboard": {"effects": ["artifact_write"], "explicit_scope_required": True},
        },
    }


def _target_issue(path: Path) -> str | None:
    return None if path.is_dir() else "Target directory is unavailable"


def _escapes(root: Path, candidate: Path) -> bool:
    return (
        candidate.exists() or candidate.is_symlink()
    ) and not candidate.resolve().is_relative_to(root)


def _boundary_issue(root: Path, spec: CheckSpec, repository_root: Path | None = None) -> str | None:
    """Refuse a check whose declared inputs resolve outside the selected target.

    Only the inputs a check reads are inspected, so unrelated links (for example a
    local virtual environment's interpreter) do not affect it. Git metadata is
    read by git itself and only its top-level entry is inspected.
    """
    if spec.find_inputs is not None:
        if any(_escapes(root, found) for found in spec.find_inputs(root)):
            return "A declared input resolves outside the selected target"
        return None
    for declared in spec.evidence_paths:
        candidates = list(root.glob(declared)) if "*" in declared else [root / declared]
        for candidate in candidates:
            if _escapes(root, candidate):
                return "A declared input resolves outside the selected target"
            # A directory input may itself be an internal link; inspect what it resolves to.
            if (
                declared != ".git"
                and candidate.is_dir()
                and any(_escapes(root, entry) for entry in candidate.resolve().rglob("*"))
            ):
                return "A declared input resolves outside the selected target"
    if repository_root is not None and spec.repository_evidence_paths:
        repo_boundary = repository_root.resolve()
        for ancestor in _coverage_ratchets_roots(root, repo_boundary)[1:]:
            for declared in spec.repository_evidence_paths:
                candidates = (
                    list(ancestor.glob(declared)) if "*" in declared else [ancestor / declared]
                )
                for candidate in candidates:
                    if _escapes(repo_boundary, candidate):
                        return "A declared input resolves outside the selected target"
    return None


def _evaluate(target: Target, check_id: str, spec: CheckSpec, policy: Policy, issue):
    evidence = {
        "paths": list(spec.evidence_paths),
        "required_tools": list(spec.tools),
        "kind": "local_configuration_heuristic",
    }
    remediation = None
    base = target.path
    reads_root = spec.scope == "repository" or target.language in spec.repository_languages
    if reads_root and target.repository_root is not None:
        base = target.repository_root
        evidence["base"] = "repository_root"
    if check_id in policy.disabled:
        return "disabled", "Explicitly disabled by selected policy", evidence, None
    try:
        repo_boundary_root = (
            target.repository_root
            if not reads_root
            and (
                not spec.repository_evidence_languages
                or target.language in spec.repository_evidence_languages
            )
            else None
        )
        boundary = issue or _boundary_issue(base, spec, repo_boundary_root)
    except (OSError, RuntimeError):
        boundary = "Target boundary could not be inspected"
    if boundary:
        remediation = "Provide an accessible target with configuration confined to its root"
        return "unavailable", boundary, evidence, remediation
    if spec.languages and target.language not in spec.languages:
        return "skipped", "Check does not apply to the selected language", evidence, None
    if any(shutil.which(tool) is None for tool in spec.tools):
        remediation = "Install the declared tool or disable this check explicitly"
        return "unavailable", "A declared required tool is unavailable", evidence, remediation
    try:
        if spec.run_with_root is not None and not reads_root:
            result = spec.run_with_root(base, target.language, target.repository_root)
        else:
            result = spec.run(base, target.language)
        status = {"pass": "passed", "fail": "failed"}.get(result["status"], result["status"])
        if status not in STATUSES:
            raise ValueError("Invalid check outcome")
        if result.get("_evidence_base") is not None:
            evidence["base"] = result["_evidence_base"]
        if result.get("_evidence_paths") is not None:
            evidence["paths"] = list(result["_evidence_paths"])
        if result.get("metric") is not None:
            evidence["metric"] = str(result["metric"])
        return status, result["message"], evidence, result.get("suggestion")
    except FileNotFoundError:
        remediation = "Restore the declared input and rerun the audit"
        return (
            "unavailable",
            "A required input or tool disappeared during audit",
            evidence,
            (remediation),
        )
    except subprocess.TimeoutExpired:
        remediation = "Check the declared tool and rerun the audit"
        return "unavailable", "Required tool exceeded the audit timeout", evidence, remediation
    except Exception as exc:
        evidence["error_type"] = type(exc).__name__
        remediation = "Validate configuration syntax and inspect the check implementation"
        return "error", "Check could not complete", evidence, remediation


def aggregate_verdict(outcomes: list[dict]) -> dict:
    """Overall result under the platform's aggregate rule.

    A report passes only when it has at least one counted required check and every
    counted required check passed. Required checks disabled by policy are not counted;
    any other non-passing required status (including ``skipped``) blocks a pass.
    Advisory results never affect the verdict.
    """
    counted = [o for o in outcomes if o["severity"] == "required" and o["status"] != "disabled"]
    blocking = sum(o["status"] != "passed" for o in counted)
    status = "no_required_checks" if not counted else "not_passed" if blocking else "passed"
    return {"status": status, "required_count": len(counted), "blocking_count": blocking}


def _timestamp(moment: datetime | None) -> str:
    moment = datetime.now(UTC) if moment is None else moment
    if moment.tzinfo is None:
        raise ValueError("generated_at must be timezone-aware")
    return moment.astimezone(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def audit(
    targets: tuple[Target, ...],
    policy: Policy,
    *,
    generated_at: datetime | None = None,
    measures: Iterable[Measure] = (),
) -> dict:
    """Read the explicitly selected targets and return a versioned report (no writes).

    ``generated_at`` defaults to now; pass a fixed time for reproducible output.
    ``measures`` carries numeric trend observations read from producer-written files;
    they do not affect the verdict.
    """
    targets = tuple(targets)
    timestamp = _timestamp(generated_at)
    if len({t.id for t in targets}) != len(targets):
        raise ValueError("Target ids must be unique")
    validated_measures = validate_measures(measures, known_targets={t.id for t in targets})
    outcomes = []
    for target in targets:
        issue = _target_issue(target.path)
        for check_id in policy.check_ids:
            status, message, evidence, remediation = _evaluate(
                target, check_id, CHECKS[check_id], policy, issue
            )
            outcome = Outcome(
                check_id,
                target.id,
                status,
                policy.severity_of(check_id),
                message,
                evidence,
                remediation,
            )
            outcomes.append(asdict(outcome))
    counts = Counter(item["status"] for item in outcomes)
    return {
        "schema_version": SCHEMA_VERSION,
        "generator": dict(GENERATOR),
        "generated_at": timestamp,
        "targets": [t.describe() for t in targets],
        "policy": policy.describe(),
        "outcomes": outcomes,
        "measures": [measure.describe() for measure in validated_measures],
        "summary": {status: counts[status] for status in STATUSES},
        "verdict": aggregate_verdict(outcomes),
        "effects": ["target_read"],
        "artifacts_written": [],
    }


@dataclass(frozen=True)
class ArtifactScope:
    """An explicit output directory; it must lie outside every audited target."""

    root: Path

    def __post_init__(self) -> None:
        object.__setattr__(self, "root", Path(self.root).resolve())


def _write_artifact(data: dict, scope: ArtifactScope, name: str, targets: tuple[Path, ...]) -> dict:
    """Write one JSON artifact; the receipt names the version of what was written."""
    if Path(name).name != name or name in ("", ".", ".."):
        raise ValueError("Artifact name must be a single filename")
    if any(scope.root.is_relative_to(path.resolve()) for path in targets):
        raise ValueError("Artifact scope must be outside audited targets")
    scope.root.mkdir(parents=True, exist_ok=True)
    destination = scope.root / name
    # Exclusive create prevents overwrites and preexisting file symlink escapes.
    with destination.open("x", encoding="utf-8") as stream:
        json.dump(data, stream, indent=2)
        stream.write("\n")
    return {
        "schema_version": data["schema_version"],
        "effects": ["artifact_write"],
        "artifacts_written": [str(destination)],
    }


def write_report(report: dict, scope: ArtifactScope, name: str = "health-report.json") -> dict:
    """Write an already computed audit; never implicitly rerun checks or open a browser."""
    if report.get("schema_version") != SCHEMA_VERSION:
        raise ValueError("Unsupported audit schema version")
    audited = tuple(Path(t.get("repository_root", t["path"])) for t in report["targets"])
    return _write_artifact(report, scope, name, audited)


def onboard(
    target: Target,
    scope: ArtifactScope,
    *,
    selected: bool = False,
    name: str = "health-targets.json",
) -> dict:
    """Explicitly save one selected target declaration outside the target itself.

    The file uses the targets format that load_targets() reads; it is the caller's
    own inventory and never part of the distributed package.
    """
    if not selected:
        raise ValueError("Onboarding requires explicit selection")
    checkout = target.repository_root or target.path
    if not target.path.is_dir() or not (checkout / ".git").exists():
        raise ValueError("Onboarding requires an existing Git repository")
    return _write_artifact(
        {
            "schema_version": CONFIG_SCHEMA_VERSION,
            "targets": [target.describe()],
        },
        scope,
        name,
        (checkout,),
    )
