"""The repository adapter: what each repository states about its own lane.

Botcore validates ``[tool.botcore.plugins.factory]`` in ``pyproject.toml`` or
``[plugins.factory]`` in ``botcore.toml`` against ``FactoryConfig`` and hands the result to the
plugin. Commands are argument lists, never shell strings. Intake reads ``labels`` and
``trusted_authors`` (a repository that names no list has no author rule); enqueue reads
``prequeue`` (named stages), ``review_evidence`` (``{head}`` stands for the head being enqueued,
``{worktree}`` for the cell's worktree; the lane runs it again from its ``review`` slot at the
base before each validation, and that run binds; with ``review_source = "gateway"`` both
read the factory gateway's ``review-get`` for the head instead), ``body_check``
(``{body_file}`` for the pull request body; the lane runs it again before it posts the body,
``body_check.py``) and ``gate_paths``. When the base moves under a
validated branch, the lane reads ``units``, ``shared_paths``, ``gate_paths`` and
``unshared_gate_paths`` to decide whether
it may advance the branch without validating it again (``revalidate_paths`` past
``lane.maxBaseReruns``), and ``main_checks`` to watch main after such a merge. When the merge
queue removes the lane's entry with a failed check, the lane runs ``attribution``
(``lane_attribution.py``). The other keys
are parsed and validated now so the lane's later commands find them checked.
"""

from __future__ import annotations

import ipaddress
import re
from fnmatch import fnmatchcase
from functools import lru_cache
from pathlib import PurePosixPath
from typing import Any, Literal
from urllib.parse import urlparse

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

Argv = list[str]
#: Maximum machine step timeout (6 hours, matching Loam OS steps.max_timeout_seconds).
MAX_MACHINE_TIMEOUT_SECONDS = 21600


def is_loopback_host(host: str | None) -> bool:
    """Return True when ``host`` is ``localhost`` or a loopback IP address."""
    if not host:
        return False
    if host.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _required_argv(value: list[str], key: str) -> list[str]:
    if not value or any(not isinstance(part, str) or not part for part in value):
        raise ValueError(f"{key} must be a non-empty list of non-empty strings (an argument list)")
    return value


def _argv(value: list[str] | None, key: str) -> list[str] | None:
    if value is None:
        return None
    return _required_argv(value, key)


def _relative(value: str, key: str) -> str:
    path = PurePosixPath(value.replace("\\", "/"))
    if not value or path.is_absolute() or ".." in path.parts or ":" in value:
        raise ValueError(f"{key} must be a path inside the repository, relative to its root")
    return str(path)


def _slot_clean_path(value: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError("slot_clean_paths entries must be non-empty relative paths")
    if "\x00" in value:
        raise ValueError("slot_clean_paths entries must not contain NUL bytes")
    normalized = _relative(value.strip(), "slot_clean_paths")
    path = PurePosixPath(normalized)
    if normalized == "." or not path.parts:
        raise ValueError("slot_clean_paths must name a path inside the repository, not its root")
    if any(part.rstrip(". ").lower() == ".git" for part in path.parts):
        raise ValueError("slot_clean_paths must not target .git")
    if any(ch in normalized for ch in "*?[]"):
        raise ValueError("slot_clean_paths entries must be literal relative paths, not globs")
    return normalized


class Stage(BaseModel):
    """One cheap check run before a branch joins the queue."""

    model_config = ConfigDict(extra="forbid")

    name: str = Field(pattern=r"^[a-z0-9][a-z0-9-]*$", description="Shown when the stage fails")
    run: Argv = Field(description="The argument list, run in the cell's worktree")

    @field_validator("run")
    @classmethod
    def _run(cls, value: list[str]) -> list[str]:
        return _required_argv(value, "run")


class Regenerate(BaseModel):
    """Files the lane writes again, rather than eject, when they are a merge's only conflicts."""

    model_config = ConfigDict(extra="forbid")

    name: str = Field(pattern=r"^[a-z0-9][a-z0-9-]*$", description="Named in the records")
    paths: list[str] = Field(min_length=1, description="Globs of the generated files")
    run: Argv = Field(
        description=(
            "Run in the validation checkout while the merge of the base is open: it writes the"
            " conflicting files and stages them, or exits non-zero"
        )
    )

    @field_validator("run")
    @classmethod
    def _run(cls, value: list[str]) -> list[str]:
        return _required_argv(value, "run")

    @field_validator("paths")
    @classmethod
    def _paths(cls, value: list[str]) -> list[str]:
        return [_relative(glob, "paths") for glob in value]


class UnitCheck(BaseModel):
    """One fast-tier unit check run on each affected unit in a candidate checkout."""

    model_config = ConfigDict(extra="forbid")

    name: str = Field(pattern=r"^[a-z0-9][a-z0-9-]*$", description="Check name (e.g. 'unit')")
    run: Argv = Field(
        description=(
            "Argument list run in the candidate slot for each affected unit; "
            "'{unit}' is substituted with the unit name"
        )
    )
    timeout_seconds: int = Field(
        default=600,
        ge=1,
        le=MAX_MACHINE_TIMEOUT_SECONDS,
        description="Per-unit check timeout in seconds",
    )

    @field_validator("run")
    @classmethod
    def _run(cls, value: list[str]) -> list[str]:
        return _required_argv(value, "run")


class TreeCheck(BaseModel):
    """One whole-tree check run on the exact candidate just before landing, within a budget."""

    model_config = ConfigDict(extra="forbid")

    name: str = Field(pattern=r"^[a-z0-9][a-z0-9-]*$", description="Tree check name")
    run: Argv = Field(
        description="Argument list run on the exact candidate checkout before landing"
    )

    @field_validator("run")
    @classmethod
    def _run(cls, value: list[str]) -> list[str]:
        return _required_argv(value, "run")


@lru_cache(maxsize=256)
def _pattern(glob: str) -> re.Pattern[str]:
    """``**`` crosses directories, ``*`` and ``?`` stay within one."""
    parts = re.split(r"(\*\*/?|\*|\?)", glob)
    table = {"**": ".*", "**/": "(?:.*/)?", "*": "[^/]*", "?": "[^/]"}
    return re.compile("".join(table.get(part, re.escape(part)) for part in parts), re.DOTALL)


def matches(path: str, globs: list[str]) -> bool:
    """Whether ``path`` or a directory above it matches one of ``globs``.

    A directory match covers what is inside it, so ``scripts/affected*`` covers
    ``scripts/affected/suites.mjs``.
    """
    parts = path.replace("\\", "/").split("/")
    candidates = ["/".join(parts[:end]) for end in range(len(parts), 0, -1)]
    return any(_pattern(glob).fullmatch(candidate) for glob in globs for candidate in candidates)


def check_selected(name: str, globs: list[str]) -> bool:
    """Whether the check run ``name`` counts: it matches an include glob (every name when there
    is none) and no ``!`` exclusion."""
    include = [glob for glob in globs if not glob.startswith("!")] or ["*"]
    exclude = [glob[1:] for glob in globs if glob.startswith("!")]
    return any(fnmatchcase(name, glob) for glob in include) and not any(
        fnmatchcase(name, glob) for glob in exclude
    )


class FactoryConfig(BaseModel):
    """``[plugins.factory]``: one repository's contract with the lane."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    labels: str | None = Field(
        default=None,
        description="The label definitions file intake reads (AFD: .github/labels.json)",
    )
    trusted_authors: str | None = Field(
        default=None,
        description=(
            "The accounts whose issues intake trusts as written (AFD: "
            "scripts/policy/trusted-authors.json). Unset, there is no author rule; set, an issue "
            "from any other account, or one whose author or list cannot be read, is not "
            "dispatchable until the owner adds intake:accepted"
        ),
    )
    major_windows: str | None = Field(
        default=None,
        description=(
            "The major windows file that holds `breaking` issues until their unit's window "
            "opens (AFD: scripts/release/major-windows.json)"
        ),
    )
    validate_command: Argv | None = Field(
        default=None, alias="validate", description="The full validation of a branch"
    )
    slow_step: Argv | None = Field(
        default=None,
        description=(
            "Optional single-unit slow-tier command used when bisecting a failed full suite in "
            "local trunk mode; '{unit}' is substituted with the failing unit name. Unset, "
            "bisection re-runs validate"
        ),
    )
    revalidate_command: Argv | None = Field(
        default=None,
        alias="revalidate",
        description=(
            "The validation of a branch again after only main moved under its last full pass,"
            " in a Loam OS machine: {carry_from} is that pass's head, and a last argument"
            " {moved} becomes every file the new head differs in. It may carry steps that"
            " pass's record holds, which the verify-record check binds with --prior"
            " (lushly-dev/afd#4789). Unset: every rerun is the full validation"
        ),
    )
    prequeue: list[Stage] = Field(default_factory=list, description="The cheap checks, in order")
    coverage: Argv | None = Field(default=None, description="Coverage run on main")
    install: Argv | None = Field(default=None, description="Installs dependencies")
    required_check: str | None = Field(default=None, description="The aggregate required check")
    base_branch: str = Field(
        default="main",
        pattern=r"^[A-Za-z0-9._/-]+$",
        description="The branch the lane merges into, validates against and runs coverage on",
    )
    gate_paths: list[str] = Field(default_factory=list, description="Globs of gate files")
    regenerate: list[Regenerate] = Field(
        default_factory=list,
        description=(
            "Generated files, such as provenance records, the lane writes again when a merge's"
            " only conflicts are in them (lushly-dev/afd#1410)"
        ),
    )
    units: Argv | None = Field(
        default=None,
        description=(
            "Names the units changed paths affect: run in the checkout with the paths appended, it"
            ' prints a JSON list of unit names ("*" for all). Without it, a moved base always'
            " means validating again"
        ),
    )
    shared_paths: list[str] = Field(
        default_factory=list,
        description="Globs of inputs every unit reads; main changing one means validating again",
    )
    unshared_gate_paths: list[str] = Field(
        default_factory=list,
        description=(
            "Globs of gate_paths that stay repair-protected but are not shared inputs when main"
            " moves: a move confined to them goes through the ordinary units comparison instead"
            " of invalidating every validated branch (shared_paths still wins, and a waiting"
            " branch whose own diff touches shared_paths or gate_paths still validates again;"
            " lushly-dev/afd#4906)"
        ),
    )
    revalidate_paths: list[str] | None = Field(
        default=None,
        description=(
            "Globs of lockfiles, dependency manifests and toolchain pins: past"
            " lane.maxBaseReruns, main changing one still means validating again, while main"
            " changing any other path, workflows and CI gate files among them, lets the required"
            " check on the merge ref stand in. Unset: every gate_paths change validates again"
        ),
    )
    main_checks: list[str] = Field(
        default_factory=list,
        description=(
            "Check-run names (globs; a leading ! excludes) whose result on main's merge commit"
            " confirms a merge that was not validated again; empty: every check run"
        ),
    )
    review_evidence: Argv | None = Field(default=None, description="Verifies a head's review")
    review_source: Literal["evidence", "gateway"] = Field(
        default="evidence",
        description=(
            "Where a head's review is read: evidence runs review_evidence; gateway reads the"
            " factory gateway's review-get for the exact head, which passes only for a passing"
            " record (factory gateway G2)"
        ),
    )

    review_writer: Literal["any", "bound"] = Field(
        default="any",
        description=(
            "With review_source gateway, which record the lane accepts: any passing record, or"
            " (bound) only one whose branch is the queued entry's and whose writer token was bound"
            " to it, a session writer for a session's hand-off and a cell writer otherwise"
            " (factory gateway G2's amendment, #4365)"
        ),
    )

    @property
    def checks_reviews(self) -> bool:
        """Whether the lane checks a head's review at all: from the gateway, or by a command."""
        return self.review_source == "gateway" or bool(self.review_evidence)

    attribution: Argv | None = Field(
        default=None,
        description=(
            "Names the queued pull request whose change broke a merge-queue final: run from the"
            " lane's review slot at the base with --report <report.json> --logs <dir> --entries"
            " <entries.json> appended (the lane's own report: lane_attribution.py), it prints"
            " {action: dequeue|none, culprit, matched, evidence}. Unset, a failed final ejects"
            " the lane's entry as before"
        ),
    )
    attribution_timeout_minutes: int = Field(
        default=10,
        ge=1,
        le=60,
        description="How long the attribution hook may run; the lane waits on it meanwhile",
    )
    body_check: Argv | None = Field(
        default=None,
        description=(
            "Checks a pull request body before it is posted: {body_file} names a file holding"
            " the body; exits 0 to accept and 3 to refuse. lane-enqueue runs it from the cell's"
            " worktree on the body file; the lane runs it again from its review slot at the base"
            " on the whole body it posts, and that run binds"
        ),
    )
    test_changes: Argv | None = Field(
        default=None,
        description=(
            "Reports what a branch did to its tests (report-test-changes.mjs --json): {base},"
            " {head} and {worktree} are substituted; the lane runs it from a clean checkout of"
            " the base, attaches the report to the cell and attempt records, and reads it for"
            " Phase 5's gate-change hold (lushly-dev/afd#1387)"
        ),
    )
    receipt: Argv | None = Field(default=None, description="Confirms an earlier validation")
    ui_paths: list[str] = Field(default_factory=list, description="Globs of UI source")
    screens: Argv | None = Field(default=None, description="Captures before and after screens")
    preview: Argv | None = Field(default=None, description="Serves the app for a commit")
    ignore_branches: list[str] = Field(default_factory=list, description="Never the lane's")
    slot_clean_paths: list[str] = Field(
        default_factory=list,
        description=(
            "Literal relative paths inside a slot checkout whose ignored build output (such as a"
            " tool that overrides CARGO_TARGET_DIR) the lane removes when recycling or sweeping"
            " a slot (lushly-dev/afd#1659)"
        ),
    )
    measure_paths: list[str] = Field(default_factory=list, description="The loop's own measures")
    trend_issue: int | None = Field(default=None, gt=0, description="The trend issue")
    validate_in: Literal["slot", "machine"] = Field(
        default="slot",
        description=(
            "Where validation and coverage run: 'slot' (local lane slot) or 'machine' "
            "(Loam OS host over loopback MCP; lushly-dev/afd#2923)"
        ),
    )
    machine_repository: str | None = Field(
        default=None,
        description="Repository name configured on the Loam OS host (defaults to repo short name)",
    )
    machine_workspace: str | None = Field(
        default=None,
        description="Loam OS host workspace path holding state/loamos/server.json and http.token",
    )
    machine_url: str | None = Field(
        default=None,
        description="Optional explicit loopback MCP URL for the Loam OS host",
    )
    machine_checkpoints: bool = Field(
        default=False,
        strict=True,
        description="Build and use Loam OS checkpoints in the machine lane",
    )
    machine_image: str | None = Field(
        default=None, description="Optional Loam OS image name override for machine-create"
    )
    machine_size: str | None = Field(
        default=None, description="Optional Loam OS size name override for machine-create"
    )
    machine_step_policies: dict[str, str] = Field(
        default_factory=dict,
        description=(
            "Per-step Loam OS network policy names (e.g. install='registries', validate='none')"
        ),
    )
    machine_step_timeouts: dict[str, int] = Field(
        default_factory=dict,
        description="Per-step Loam OS timeouts in seconds (1 to 21600)",
    )
    machine_step_pass_lines: dict[str, str] = Field(
        default_factory=dict,
        description=(
            "Per-step lines a Loam OS step must print to pass, sent as its passLine: an exit "
            "of 0 without the line fails (e.g. validate='[verify] summary', lushly-dev/afd#3475)"
        ),
    )
    machine_verify_record: str | None = Field(
        default=".git/afd-verify-record.json",
        description=(
            "Workspace-relative verify-record output path requested from machine runs and "
            "verified before hook-free push (required when validate_in='machine')"
        ),
    )
    verify_record_check: Argv | None = Field(
        default=None,
        description=(
            "Command run from the clean review slot at base to run main's acceptRecord on "
            "a machine run's external verify record ({record_file}, {worktree}, {updates})"
        ),
    )
    landing: Literal["github", "trunk"] = Field(
        default="github",
        description=(
            "How the lane lands validated changes: 'github' (GitHub PR / merge queue, the "
            "default) or 'trunk' (compare-and-swap on a local bare trunk repository)"
        ),
    )
    trunk_repo: str | None = Field(
        default=None,
        description=(
            "Path to the bare trunk repository on the trunk host (required when landing='trunk')"
        ),
    )
    trunk_owner_emails: list[str] = Field(
        default_factory=list,
        description=(
            "Owner email addresses allowed to author and commit folded commits on the local trunk"
        ),
    )
    checks: list[UnitCheck] = Field(
        default_factory=list,
        description=(
            "Fast-tier unit checks run on affected units in local trunk mode, keyed by input digest"
        ),
    )
    tree_checks: list[TreeCheck] = Field(
        default_factory=list,
        description=(
            "Whole-tree checks run on the exact candidate just before landing on the local trunk"
        ),
    )
    tree_check_budget_seconds: float = Field(
        default=15.0,
        gt=0,
        le=300.0,
        description=(
            "Total wall-clock time budget in seconds for all tree_checks on one candidate; "
            "a check that exceeds it belongs in the slow tier"
        ),
    )

    @field_validator("trunk_repo")
    @classmethod
    def _trunk_repo_non_empty(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if not value.strip() or "\x00" in value:
            raise ValueError("trunk_repo must be a non-empty path without NUL bytes")
        return value.strip()

    @model_validator(mode="after")
    def _require_trunk_repo_in_trunk_mode(self) -> FactoryConfig:
        if self.landing == "trunk" and not self.trunk_repo:
            raise ValueError("trunk_repo must be set when landing is 'trunk'")
        return self

    @field_validator("labels")
    @classmethod
    def _labels_inside(cls, value: str | None) -> str | None:
        return None if value is None else _relative(value, "labels")

    @field_validator("trusted_authors")
    @classmethod
    def _trusted_authors_inside(cls, value: str | None) -> str | None:
        return None if value is None else _relative(value, "trusted_authors")

    @field_validator("major_windows")
    @classmethod
    def _major_windows_inside(cls, value: str | None) -> str | None:
        return None if value is None else _relative(value, "major_windows")

    @field_validator("machine_verify_record")
    @classmethod
    def _verify_record_inside(cls, value: str | None) -> str | None:
        return None if value is None else _relative(value, "machine_verify_record")

    @model_validator(mode="after")
    def _require_verify_record_in_machine_mode(self) -> FactoryConfig:
        if self.validate_in == "machine" and not self.machine_verify_record:
            raise ValueError(
                "machine_verify_record must be set when validate_in is 'machine' so hook-free "
                "push always runs main's verify-record check"
            )
        return self

    @model_validator(mode="after")
    def _revalidate_shape(self) -> FactoryConfig:
        command = self.revalidate_command
        if command is None:
            return self
        if self.validate_in != "machine":
            raise ValueError(
                "revalidate needs validate_in = 'machine': only the machine push's verify-record"
                " check binds the steps it carries"
            )
        if command.count("{carry_from}") != 1 or command[-1] != "{moved}":
            raise ValueError(
                "revalidate must name {carry_from} once, as an argument of its own, and end"
                " with {moved}"
            )
        if command.count("{moved}") != 1:
            raise ValueError("revalidate names {moved} only as its last argument")
        return self

    @field_validator("machine_url")
    @classmethod
    def _machine_url_loopback(cls, value: str | None) -> str | None:
        if value is None:
            return None
        parsed = urlparse(value)
        if parsed.scheme != "http" or not is_loopback_host(parsed.hostname) or not parsed.port:
            raise ValueError("machine_url must be a loopback http:// URL with an explicit port")
        return value

    @field_validator("machine_step_pass_lines")
    @classmethod
    def _step_pass_lines_one_line(cls, value: dict[str, str]) -> dict[str, str]:
        for step_label, line in value.items():
            if (
                not step_label.strip()
                or not isinstance(line, str)
                or not line.strip()
                or len(line) > 200
                or "\n" in line
                or "\r" in line
            ):
                raise ValueError(
                    "machine_step_pass_lines must map non-empty step labels to one line of "
                    "1 to 200 characters"
                )
        return {k.strip(): v for k, v in value.items()}

    @field_validator("machine_step_policies")
    @classmethod
    def _step_policies_non_empty(cls, value: dict[str, str]) -> dict[str, str]:
        for step_label, policy in value.items():
            if not step_label.strip() or not isinstance(policy, str) or not policy.strip():
                raise ValueError(
                    "machine_step_policies must map non-empty step labels to non-empty policy names"
                )
        return {k.strip(): v.strip() for k, v in value.items()}

    @field_validator("machine_step_timeouts")
    @classmethod
    def _step_timeouts_range(cls, value: dict[str, int]) -> dict[str, int]:
        for step_label, seconds in value.items():
            if (
                not step_label.strip()
                or isinstance(seconds, bool)
                or not (1 <= seconds <= MAX_MACHINE_TIMEOUT_SECONDS)
            ):
                raise ValueError(
                    f"machine_step_timeouts[{step_label!r}] must be between 1 and "
                    f"{MAX_MACHINE_TIMEOUT_SECONDS} seconds"
                )
        return {k.strip(): int(v) for k, v in value.items()}

    @field_validator(
        "validate_command",
        "slow_step",
        "revalidate_command",
        "units",
        "coverage",
        "install",
        "review_evidence",
        "attribution",
        "body_check",
        "test_changes",
        "receipt",
        "screens",
        "preview",
        "verify_record_check",
    )
    @classmethod
    def _commands(cls, value: list[str] | None, info: Any) -> list[str] | None:
        return _argv(value, info.field_name)

    @field_validator("body_check")
    @classmethod
    def _body_file_named(cls, value: list[str] | None) -> list[str] | None:
        if value is not None and not any("{body_file}" in part for part in value):
            raise ValueError("body_check must name {body_file}, the file that holds the body")
        return value

    @field_validator("slow_step")
    @classmethod
    def _slow_step_unit_named(cls, value: list[str] | None) -> list[str] | None:
        if value is not None and not any("{unit}" in part for part in value):
            raise ValueError("slow_step must name {unit}, the failing unit to re-run")
        return value

    @field_validator("prequeue")
    @classmethod
    def _stages(cls, value: list[Stage]) -> list[Stage]:
        names = [stage.name for stage in value]
        if len(set(names)) != len(names):
            raise ValueError("prequeue stage names must be unique")
        return value

    @field_validator("regenerate")
    @classmethod
    def _regenerate_names(cls, value: list[Regenerate]) -> list[Regenerate]:
        names = [spec.name for spec in value]
        if len(set(names)) != len(names):
            raise ValueError("regenerate names must be unique")
        return value

    @field_validator("checks")
    @classmethod
    def _check_names(cls, value: list[UnitCheck]) -> list[UnitCheck]:
        names = [spec.name for spec in value]
        if len(set(names)) != len(names):
            raise ValueError("checks names must be unique")
        return value

    @field_validator("tree_checks")
    @classmethod
    def _tree_check_names(cls, value: list[TreeCheck]) -> list[TreeCheck]:
        names = [spec.name for spec in value]
        if len(set(names)) != len(names):
            raise ValueError("tree_checks names must be unique")
        return value

    @field_validator("slot_clean_paths")
    @classmethod
    def _clean_paths(cls, value: list[str]) -> list[str]:
        return list(dict.fromkeys(_slot_clean_path(item) for item in value))

    @field_validator(
        "gate_paths",
        "shared_paths",
        "unshared_gate_paths",
        "revalidate_paths",
        "main_checks",
        "ui_paths",
        "measure_paths",
        "ignore_branches",
    )
    @classmethod
    def _patterns(cls, value: list[str] | None, info: Any) -> list[str] | None:
        if value is None:
            return None
        if any(not isinstance(item, str) or not item.strip() for item in value):
            raise ValueError(f"{info.field_name} entries must be non-empty strings")
        return value
