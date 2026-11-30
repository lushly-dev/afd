"""Alfred's explicit, per-worktree command host (cooperative policy, not a sandbox)."""

from __future__ import annotations

import inspect
import json
import shutil
from contextvars import ContextVar
from pathlib import Path
from typing import Any

from afd import error, success
from botcore import ExecutionContext, build_host
from botcore.context import current_context
from botcore.host import (
    CORE_POLICIES,
    CommandHost,
    CommandPolicy,
)

from alfred.commands.error_contracts import (
    alfred_error_contracts,
    compute_error_contracts_verdict,
    error_contracts_suggestion,
)
from alfred.commands.lint import alfred_lint
from alfred.commands.parity import alfred_parity
from alfred.commands.quality import alfred_quality
from alfred.commands.result_guards import (
    alfred_result_guards,
    compute_result_guards_verdict,
    result_guards_suggestion,
)

AFD_AREAS = (
    "packages/core",
    "packages/server",
    "packages/client",
    "packages/auth",
    "packages/cli",
    "packages/testing",
    "packages/view-state",
    "packages/adapters",
    "packages/local-db",
    "packages/rust",
    "packages/cpp",
    "packages/examples",
    "python",
    "alfred",
    "integrations",
)
AFD_COMMANDS = {
    "alfred_lint": "passed",
    "alfred_parity": "total_gaps",
    "alfred_quality": "issue_count",
    "alfred-result-guards": "verdict",
    "alfred-error-contracts": "verdict",
}
COMMON = tuple(name for name in CORE_POLICIES if not name.startswith("changeset_"))
ALIASES = {
    "info_targets": "info-targets",
    "alfred_check_plan": "alfred-check-plan",
    "alfred_result_guards": "alfred-result-guards",
    "alfred_error_contracts": "alfred-error-contracts",
}
_explicit_selection = ContextVar("alfred_explicit_selection", default=False)


def _afd_root(root: Path) -> bool:
    return (root / "spec/VERSION").is_file() and (root / "packages/core/src/index.ts").is_file()


def _packages(root: Path) -> dict[str, Path]:
    """Discover declared release distributions without loading their runtime dependencies."""
    result = {}
    inventory = root / "scripts/release/inventory.json"
    if inventory.is_file():
        for unit in json.loads(inventory.read_text(encoding="utf-8"))["units"]:
            for dist in unit.get("distributions", []):
                candidate = (root / dist["manifest"]).resolve()
                if not candidate.is_relative_to(root):
                    raise ValueError("Release inventory manifest escapes the worktree")
                if candidate.is_file():
                    result[dist["name"]] = candidate.parent
    return result


def _select(root: Path, selector: str | Path | None) -> Path:
    if selector is None or str(selector) in {".", "worktree"}:
        return root
    packages = _packages(root)
    candidate = packages.get(str(selector), root / selector).resolve(strict=True)
    if not candidate.is_dir() or not candidate.is_relative_to(root):
        raise ValueError("Select an existing package or area inside this worktree")
    return candidate


def _within(base: Path, relative: str | Path) -> Path:
    """Resolve a directory relative to the selected target without leaving it."""
    candidate = (base / relative).resolve(strict=True)
    if not candidate.is_dir() or not candidate.is_relative_to(base):
        raise ValueError("Select an existing directory inside the selected target")
    return candidate


def _native_area(root: Path, target: Path) -> bool:
    return _afd_root(root) and (
        target == root or any(target.is_relative_to(root / area) for area in AFD_AREAS)
    )


def _require_context() -> ExecutionContext:
    context = current_context()
    if context is None:
        raise RuntimeError("No active Alfred execution context")
    return context


def _require_target(context: ExecutionContext) -> Path:
    return context.target if context.target is not None else context.workspace


async def _native(command: str, path: str | None = None, **options):
    context = _require_context()
    root, target = context.workspace, Path(path) if path else _require_target(context)
    if not target.is_dir():
        return error(
            "INVALID_TARGET",
            "AFD check paths must be existing directories",
            suggestion="Select an existing AFD package or area directory",
        )
    if not _native_area(root, target):
        return error(
            "NOT_APPLICABLE",
            "AFD architectural checks require an AFD native area or integration",
            suggestion="Select an AFD area, or use dev_lint for native language tooling",
        )
    handler = {
        "alfred_lint": alfred_lint,
        "alfred_parity": alfred_parity,
        "alfred_quality": alfred_quality,
        "alfred-result-guards": alfred_result_guards,
        "alfred-error-contracts": alfred_error_contracts,
    }[command]
    if command == "alfred_parity":
        return await handler(str(root))
    targets = (
        [root / area for area in AFD_AREAS if (root / area).is_dir()]
        if target == root
        else [target]
    )
    call_options = dict(options)
    if command in {"alfred-result-guards", "alfred-error-contracts"}:
        call_options["boundary"] = root
    results = [await handler(str(area), **call_options) for area in targets]
    for result in results:
        if not result.success:
            return result
    data: dict[str, Any] = {}
    suggestions: list[str] = []
    for result in results:
        if result.suggestions:
            for item in result.suggestions:
                if item not in suggestions:
                    suggestions.append(item)
        if not isinstance(result.data, dict):
            continue
        for key, value in result.data.items():
            if isinstance(value, bool):
                data[key] = data.get(key, True) and value
            elif isinstance(value, int):
                data[key] = data.get(key, 0) + value
            elif isinstance(value, list):
                data.setdefault(key, []).extend(value)
            elif key == "suggestion" and isinstance(value, str) and value:
                data.setdefault(key, value)
            elif key == "suppressed":
                combined = data.setdefault(key, {"total": 0, "by_rule": {}, "by_reason": {}})
                combined["total"] += value["total"]
                for group in ("by_rule", "by_reason"):
                    for name, count in value[group].items():
                        combined[group][name] = combined[group].get(name, 0) + count
    if command == "alfred-result-guards":
        scan_error_count = int(data.get("scan_error_count", 0))
        verdict = compute_result_guards_verdict(
            files_checked=int(data.get("files_checked", 0)),
            violation_count=int(data.get("violation_count", 0)),
            scan_error_count=scan_error_count,
        )
        data["verdict"] = verdict
        data["passed"] = verdict == "passed"
        agg_suggestion = result_guards_suggestion(verdict, scan_error_count)
        if agg_suggestion is None:
            data.pop("suggestion", None)
            suggestions = []
        else:
            data["suggestion"] = agg_suggestion
            suggestions = [agg_suggestion]
    elif command == "alfred-error-contracts":
        scan_error_count = int(data.get("scan_error_count", 0))
        verdict = compute_error_contracts_verdict(
            commands_checked=int(data.get("commands_checked", 0)),
            violation_count=int(data.get("violation_count", 0)),
            scan_error_count=scan_error_count,
        )
        data["verdict"] = verdict
        data["passed"] = verdict == "passed"
        agg_suggestion = error_contracts_suggestion(verdict, scan_error_count)
        if agg_suggestion is None:
            data.pop("suggestion", None)
            suggestions = []
        else:
            data["suggestion"] = agg_suggestion
            suggestions = [agg_suggestion]
    return success(
        data,
        reasoning=f"Checked {len(targets)} AFD native areas",
        suggestions=suggestions or None,
    )


async def _lint(
    path: str | None = None,
    exclude_story_test_files: bool | None = None,
    rule_path_excludes: dict[str, list[str]] | None = None,
    rule_severity_overrides: dict[str, str] | None = None,
):
    return await _native(
        "alfred_lint",
        path,
        exclude_story_test_files=exclude_story_test_files,
        rule_path_excludes=rule_path_excludes,
        rule_severity_overrides=rule_severity_overrides,
    )


async def _parity(path: str | None = None):
    return await _native("alfred_parity", path)


async def _quality(path: str | None = None):
    return await _native("alfred_quality", path)


async def _result_guards(path: str | None = None):
    """Detect silent early returns guarded on CommandResult properties in test files."""
    return await _native("alfred-result-guards", path)


async def _error_contracts(path: str | None = None):
    """Verify command handlers only return error codes declared in their errors contract."""
    return await _native("alfred-error-contracts", path)


async def _info_env():
    import sys

    context = _require_context()
    return success(
        {
            "python_version": sys.version,
            "platform": sys.platform,
            "workspace": str(context.workspace),
            "target": str(_require_target(context)),
        }
    )


async def _skills_list(show_source: bool = False):
    from alfred.skill_profiles import profile_list, uses_profile

    context = current_context()
    if context is not None and uses_profile(context):
        return await profile_list(_require_target(context), show_source)
    from botcore.commands.skill.list import skill_list

    return await skill_list(show_source, plugin_dirs=[])


async def _skills_status():
    from alfred.skill_profiles import profile_status, uses_profile

    context = current_context()
    if context is not None and uses_profile(context):
        return await profile_status(_require_target(context))
    from botcore.commands.skill.status import skill_status

    return await skill_status(plugin_dirs=[])


async def _skills_lint(path: str | None = None, strict: bool = False):
    """Lint all skills, or one skill named relative to Botcore's configured skills directory."""
    if path is not None and (Path(path).is_absolute() or ".." in Path(path).parts):
        return error(
            "INVALID_TARGET_OR_INPUT",
            "Name a skill inside the skills directory",
            suggestion='Pass a skill name such as "review", or omit path to lint every skill',
        )
    from alfred.skill_profiles import profile_lint, uses_profile

    context = current_context()
    if context is not None and uses_profile(context):
        return await profile_lint(_require_target(context), path, strict)
    from botcore.commands.skill.lint import skill_lint

    result = await skill_lint(path, strict)
    if result.success and result.data is not None:
        result.data["verdict"] = "passed" if result.data["success"] else "failed"
    return result


def _build_failure(result):
    code = {
        "unavailable": "TOOL_UNAVAILABLE",
        "error": "TOOL_EXECUTION_ERROR",
        "failed": "BUILD_FAILED",
    }.get(result.get("failure_kind"), "TOOL_EXECUTION_ERROR")
    return error(
        code,
        result.get("error") or result.get("output") or "Build did not complete",
        suggestion="Inspect the selected project build output and toolchain",
    )


async def _dev_build(language: str | None = None, path: str | None = None):
    """Build the selected Python package directly, or use Botcore's native dispatcher."""
    context = _require_context()
    target = _require_target(context)
    if language == "python" or (language is None and (target / "pyproject.toml").is_file()):
        from botcore.utils.runner import run_command

        uv = shutil.which("uv")
        if not uv:
            return error(
                "TOOL_NOT_FOUND",
                "uv is required for a selected Python package build",
                suggestion="Install the repository-pinned uv toolchain",
            )
        result = await run_command([uv, "build", "--out-dir", str(target / "dist")], cwd=target)
        if result.get("success"):
            return success(result)
        return _build_failure(result)
    if language in ("typescript", "javascript", "node") or (
        language is None and (target / "package.json").is_file()
    ):
        from botcore.utils.runner import run_command

        manifest = json.loads((target / "package.json").read_text(encoding="utf-8"))
        script = manifest.get("scripts", {}).get("build")
        if not isinstance(script, str) or not script.strip():
            return error(
                "UNAVAILABLE",
                "Selected Node project has no build script",
                suggestion="Declare a build script in the selected package manifest",
            )
        manager = manifest.get("packageManager")
        if manager is None and (context.workspace / "package.json").is_file():
            manager = json.loads(
                (context.workspace / "package.json").read_text(encoding="utf-8")
            ).get("packageManager")
        manager = manager.split("@", 1)[0] if isinstance(manager, str) else "npm"
        if manager not in ("npm", "pnpm", "yarn"):
            return error(
                "UNAVAILABLE",
                "Unsupported declared package manager",
                suggestion="Use an admitted npm, pnpm or yarn build route",
            )
        # The resolved path: Windows installs npm, pnpm and yarn as .cmd files, which a
        # process started by bare name cannot find. The arguments are fixed literals.
        executable = shutil.which(manager)
        if not executable:
            return error(
                "TOOL_NOT_FOUND",
                f"{manager} is unavailable",
                suggestion="Activate the declared package manager toolchain",
            )
        result = await run_command([executable, "run", "build"], cwd=target)
        if result.get("success"):
            return success(result)
        return _build_failure(result)
    from botcore.commands.dev.core import dev_build

    return await dev_build(language=language, path=path)


class TargetRequiredError(ValueError):
    """A monorepo generic command needs an explicit target."""


class _AlfredPreparedHost(CommandHost):
    """Per-call child host that binds ``_explicit_selection`` while validating."""

    def __init__(self, name, context, *, explicit_selection: bool):
        super().__init__(name, context)
        self._explicit_selection = explicit_selection

    def validate_call(self, name, args=None):
        token = _explicit_selection.set(self._explicit_selection)
        try:
            return super().validate_call(name, args)
        finally:
            _explicit_selection.reset(token)


class AlfredHost(CommandHost):
    """Resolve selections per invocation; never mutate a shared host context or cwd."""

    def __init__(self, context, *, explicit_target=False, npm_controller=None):
        super().__init__("alfred", context)
        self.explicit_target = explicit_target
        self.npm_controller = npm_controller

    def selection_is_explicit(self):
        return self.explicit_target or _explicit_selection.get()

    def resolve_command(self, name):
        # The registered name, so target selection below sees it whichever spelling was called.
        name = ALIASES.get(name, name)
        return self.resolve(name) or name

    def has_command(self, name):
        return super().has_command(self.resolve_command(name))

    def catalog(self):
        rows = super().catalog()
        target = _require_target(self.context)
        for row in rows:
            native = row["name"] in AFD_COMMANDS
            row.update(
                target=str(target),
                applicability=(
                    "applicable"
                    if not native or _native_area(self.context.workspace, target)
                    else "not-applicable"
                ),
                target_selection=["package-name", "area-path", "worktree"],
            )
            if row["name"].startswith("dev_"):
                row["capabilities"] = ["native-toolchain"]
                row["tool_availability"] = {
                    name: bool(shutil.which(name)) for name in ("node", "uv", "cargo")
                }
            if row["name"].startswith("skill_"):
                from alfred.skill_profiles import uses_profile

                row["profile_validation"] = uses_profile(self.context)
                row["selected_effects"] = (
                    ["subprocess"] if row["profile_validation"] else ["inspect"]
                )
            if row["name"].startswith("changeset_"):
                row["release_controller"] = (
                    "approved-root-npm" if self.npm_controller else "unavailable"
                )
        return rows

    def resolve_invocation(self, name, args):
        """Pure target/argument preparation shared by calls and complete plan preflight."""
        if not isinstance(args, dict):
            raise ValueError("Arguments must be an object")
        args = dict(args)
        if name == "spec_create" and isinstance(args.get("path"), str):
            path = Path(args["path"])
            if not path.is_absolute() and not path.suffix:
                args["path"] = str(path.with_suffix(".md"))
        selector = args.pop("target", None)
        subpath = None
        if name.startswith("dev_"):
            # package selects like target; path narrows within the selected target.
            package, subpath = args.pop("package", None), args.pop("path", None)
            if selector is not None and package is not None:
                raise ValueError("Use one target selector")
            selector = package if package is not None else selector
        selected = (
            _select(self.context.workspace, selector)
            if selector is not None
            else _require_target(self.context)
        )
        if subpath is not None:
            selected = _within(selected, subpath)
        invocation = ExecutionContext(self.context.workspace, selected, self.context.profile)
        ambiguous = (
            selected == self.context.workspace
            and not (self.explicit_target or selector is not None or subpath is not None)
            and (
                bool(_packages(self.context.workspace))
                or (self.context.workspace / "pnpm-workspace.yaml").exists()
            )
        )
        if ambiguous and name.startswith(("dev_", "docs_", "spec_", "skill_")):
            raise TargetRequiredError(
                "This worktree has several areas; pass a package, area, or worktree target"
            )
        return invocation, args

    def prepare_call(self, name, args=None):
        """Resolve target and invocation arguments before policy validation."""
        name = self.resolve_command(name)
        if args is not None and not isinstance(args, dict):
            return self, name, args
        explicit = self.explicit_target or (
            isinstance(args, dict) and args.get("target") is not None
        )
        try:
            invocation, resolved_args = self.resolve_invocation(name, args or {})
        except TargetRequiredError as exc:
            return error(
                "TARGET_REQUIRED", str(exc), suggestion="Select a package, area path, or worktree"
            )
        except (ValueError, OSError, KeyError, TypeError) as exc:
            return error(
                "INVALID_TARGET_OR_INPUT",
                str(exc),
                suggestion="Select an existing package, area, or worktree within this host",
            )
        child = _AlfredPreparedHost(self.name, invocation, explicit_selection=explicit)
        child._commands = self._commands
        child._policies = self._policies
        child.middleware = self.middleware
        # info_catalog and info_docs then describe Alfred, not the child (Botcore 0.11+).
        child.serves_as = self
        return child, name, resolved_args

    async def execute(self, name, args=None, context=None):
        name = self.resolve_command(name)
        explicit = self.explicit_target or (
            isinstance(args, dict) and args.get("target") is not None
        )
        token = _explicit_selection.set(explicit)
        try:
            return await super().execute(name, args, context)
        finally:
            _explicit_selection.reset(token)


def build_alfred_host(
    workspace: str | Path,
    target: str | Path | None = None,
    *,
    profile="inspection",
    plugins=(),
    policies=None,
    npm_controller=None,
):
    """Create one Alfred catalog. Plugins require explicit Botcore admission and effects."""
    root = Path(workspace).resolve(strict=True)
    context = ExecutionContext(root, _select(root, target), profile)
    if npm_controller is None:
        from alfred.release_controller import bind_npm_controller

        npm_controller = bind_npm_controller(root)
    base = build_host("alfred", context, plugins=plugins, policies=policies, core_commands=COMMON)
    host = AlfredHost(context, explicit_target=target is not None, npm_controller=npm_controller)
    for name in base.list_command_names():
        if name in ALIASES:
            raise ValueError(f"Command {name} collides with the Alfred alias for {ALIASES[name]}")
        host.register(name, base._commands[name], base._policies[name])
    host.docs, host.middleware = base.docs, base.middleware
    # The skills its MCP server serves (lushly-botcore 0.11+; absent before).
    host.skills = getattr(base, "skills", None)
    # Override contextual environment reporting before construction-time collision checks.
    host._commands["info_env"] = _info_env
    host._commands["dev_build"] = _dev_build
    for name, handler in (
        ("alfred_lint", _lint),
        ("alfred_parity", _parity),
        ("alfred_quality", _quality),
        ("alfred-result-guards", _result_guards),
        ("alfred-error-contracts", _error_contracts),
    ):
        host.register(name, handler, CommandPolicy(paths=("path",), quality=AFD_COMMANDS[name]))
    from botcore.commands.docs import docs_lint

    host.register("docs_lint", docs_lint, CommandPolicy(paths=("path",), quality="passed"))
    from alfred.skill_profiles import effects as skill_effects

    for name, skill_handler in (
        ("skill_list", _skills_list),
        ("skill_status", _skills_status),
        ("skill_lint", _skills_lint),
    ):
        host.register(
            name,
            skill_handler,
            CommandPolicy(
                effects=skill_effects,
                possible_effects=("inspect", "subprocess"),
                capabilities=("repository-profile-checker-if-present",),
                quality="verdict" if name == "skill_lint" else None,
            ),
        )

    async def info_targets():
        inventory = root / "scripts/release/inventory.json"
        units = (
            json.loads(inventory.read_text(encoding="utf-8"))["units"]
            if inventory.is_file()
            else []
        )
        return success(
            {
                "workspace": str(root),
                "selected_target": str(_require_target(_require_context())),
                "packages": {
                    name: str(path.relative_to(root)) for name, path in _packages(root).items()
                },
                "units": [
                    {
                        "id": unit["id"],
                        "family": unit.get("family"),
                        "state": unit.get("state"),
                        "protocol": unit.get("protocol"),
                        "gates": unit.get("gates", []),
                        "distributions": unit.get("distributions", []),
                    }
                    for unit in units
                ],
                "afd_areas": [area for area in AFD_AREAS if (root / area).is_dir()],
                "extension_policy": "Future foundation commands require explicit plugins and policies",
            }
        )

    host.register("info-targets", info_targets, CommandPolicy())

    async def changeset_status(unit: str):
        return await release("status", unit, {})

    async def changeset_create(unit: str, packages: dict[str, str], summary: str):
        return await release("create", unit, {"packages": packages, "summary": summary})

    async def changeset_consume(unit: str):
        return await release("consume", unit, {})

    async def changeset_delete(unit: str, fragment: str):
        return await release("delete", unit, {"fragment": fragment})

    async def release(operation, unit, arguments):
        if npm_controller is None:
            return error(
                "RELEASE_CONTROLLER_UNAVAILABLE",
                "This worktree has no approved AFD npm controller",
                suggestion="Use the project release protocol, or bind a verified AFD root controller",
            )
        inventory = root / "scripts/release/inventory.json"
        units = (
            json.loads(inventory.read_text(encoding="utf-8"))["units"]
            if inventory.is_file()
            else []
        )
        selected = next((item for item in units if item["id"] == unit), None)
        if (
            not selected
            or selected.get("protocol") != "npm-changesets"
            or selected.get("state") != "admitted"
        ):
            return error(
                "RELEASE_UNIT_NOT_ADMITTED",
                unit,
                suggestion="Select an admitted npm unit from root release inventory",
            )
        result = npm_controller(root, operation, unit, arguments)
        return await result if inspect.isawaitable(result) else result

    for release_handler in (
        changeset_status,
        changeset_create,
        changeset_consume,
        changeset_delete,
    ):
        effects = (
            ("subprocess", "service")
            if release_handler.__name__ == "changeset_status"
            else ("subprocess", "service", "release-write")
        )
        host.register(
            release_handler.__name__,
            release_handler,
            CommandPolicy(
                effects,
                capabilities=("approved-root-npm-controller", "unit:npm-changesets"),
                output_scope="worktree-root-release-controller",
            ),
        )

    from alfred.plans import execute_plan, plan_effects

    async def alfred_check_plan(checks: list[dict]):
        return await execute_plan(host, checks)

    from botcore.host import EFFECTS

    host.register(
        "alfred-check-plan",
        alfred_check_plan,
        CommandPolicy(
            effects=lambda arguments: plan_effects(host, arguments["checks"]),
            possible_effects=tuple(sorted(EFFECTS)),
            quality="verdict",
        ),
    )
    host.docs["alfred-host"] = (
        "Use info-targets for release units and alfred-check-plan for fully preflighted required/optional checks. Select target by package name, area path, or worktree. AFD checks apply to AFD native areas. Managed profiles are cooperative policy, not a sandbox. npm requires the approved root controller."
    )
    return host
