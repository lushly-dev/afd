"""Small, explicit host composition and policy shared by CLI, MCP and DirectClient.

Plugins and subprocesses are trusted installed code. This is cooperative policy,
not adversarial confinement. Undeclared commands fail closed in every profile.
"""

from __future__ import annotations

import asyncio
import contextlib
import copy
import difflib
import inspect
import uuid
from collections.abc import Awaitable, Callable, Iterator
from contextvars import ContextVar
from dataclasses import asdict, dataclass, replace
from pathlib import Path, PurePath, PureWindowsPath
from typing import Any, cast

from afd import (
    Actor,
    CommandResult,
    DirectClient,
    ExposeOptions,
    error,
    success,
    system_clock,
    system_random,
)
from afd.core import open_dispatch
from afd.core.commands import (
    CommandContext,
    CommandDefinition,
    CommandMiddleware,
    CommandParameter,
    declared_secret,
)
from afd.core.result import ResultMetadata
from afd.direct import CommandInfo, DirectContext

from botcore.context import (
    PROFILE_EFFECTS,
    ExecutionContext,
    _bind_handler_human_confirmed,
    _step_human_confirmed,
    current_call,
    use_call,
    use_context,
)
from botcore.context import is_human_confirmed as is_human_confirmed
from botcore.host_inputs import check_arguments, describe_inputs, summary, validate_arguments

VERDICTS = {"passed", "failed", "skipped", "unavailable", "error"}
EFFECTS = {
    "inspect",
    "source-write",
    "config-write",
    "baseline-write",
    "artifact-write",
    "release-write",
    "history-write",
    "subprocess",
    "browser",
    "service",
}

#: ``(mutation, destructive)`` for every effect in :data:`EFFECTS`.
#: Every non-``inspect`` effect mutates state; only effects that overwrite or publish what a
#: rerun cannot put back (``source-write``, ``release-write``, ``history-write``) are destructive.
EFFECT_METADATA: dict[str, tuple[bool, bool]] = {
    "inspect": (False, False),
    "source-write": (True, True),
    "config-write": (True, False),
    "baseline-write": (True, False),
    "artifact-write": (True, False),
    "release-write": (True, True),
    "history-write": (True, True),
    "subprocess": (True, False),
    "browser": (True, False),
    "service": (True, False),
}

#: Reverse-DNS ``tool_meta`` key (``spec/mcp-tools.md`` T2) carrying Botcore's policy metadata
#: on AFD :class:`CommandDefinition` objects (mirrored into ``tools/list`` ``_meta`` and
#: ``afd-detail`` ``toolMeta``).
BOTCORE_POLICY_META_KEY = "dev.botcore/policy"


@dataclass(frozen=True)
class CommandPolicy:
    """Declared effects plus optional interpretation of an existing quality result.

    effects may depend on validated arguments (e.g. lint fix versus inspect).
    inspection permits only inspect, so subprocesses and their caches are denied.
    quality is an explicit bool/count/verdict field or the native execution adapter.
    secret declares that the command takes or returns a secret (``spec/journal.md``): AFD's
    journal behind the host never records a call to it without ``redact``.
    """

    effects: tuple[str, ...] | Callable[[dict[str, Any]], tuple[str, ...]] = ("inspect",)
    capabilities: tuple[str, ...] = ()
    paths: tuple[str, ...] = ()
    quality: str | None = None
    output_scope: str | None = None
    possible_effects: tuple[str, ...] = ()
    secret: bool = False
    contexts: tuple[str, ...] = ()
    expose: ExposeOptions | None = None
    confirm: bool | Callable[[dict[str, Any]], bool] = False
    confirm_prompt: str | None = None
    require_human: bool = False
    _confirm_rules: tuple[tuple[bool | Callable[[dict[str, Any]], bool], str | None], ...] = ()

    def __post_init__(self) -> None:
        if not isinstance(self.secret, bool):
            raise TypeError(f"secret must be a bool, got {type(self.secret).__name__}")
        if self.expose is not None and not isinstance(self.expose, ExposeOptions):
            raise TypeError(
                f"expose must be an ExposeOptions or None, got {type(self.expose).__name__}"
            )
        if not isinstance(self.confirm, bool) and not callable(self.confirm):
            raise TypeError(
                f"confirm must be a bool or callable, got {type(self.confirm).__name__}"
            )
        if not isinstance(self.require_human, bool):
            raise TypeError(
                f"require_human must be a bool, got {type(self.require_human).__name__}"
            )
        if self.require_human and self.confirm is False:
            raise ValueError("require_human=True requires confirm=True or a callable")
        if self.confirm_prompt is not None:
            if not isinstance(self.confirm_prompt, str) or not self.confirm_prompt.strip():
                raise ValueError("confirm_prompt must be a non-empty string when set")
            if self.confirm is False:
                raise ValueError("confirm_prompt requires confirm=True or a callable")

    def declared(self) -> tuple[str, ...]:
        """Every effect a call may have: the static effects, or possible_effects."""
        return tuple(self.possible_effects if callable(self.effects) else self.effects)

    def is_mutation(self) -> bool:
        """Whether any declared effect changes state (i.e. is not ``inspect``)."""
        return any(EFFECT_METADATA.get(effect, (True, True))[0] for effect in self.declared())

    def is_destructive(self) -> bool:
        """Whether any declared effect is destructive per :data:`EFFECT_METADATA`."""
        return any(EFFECT_METADATA.get(effect, (True, True))[1] for effect in self.declared())

    def is_mcp_exposed(self) -> bool:
        """Whether this command is exposed to MCP callers (default ``True`` when unset)."""
        return self.expose is None or self.expose.mcp is True

    def requires_confirmation(self) -> bool:
        """Whether this policy ever requires MCP confirmation (unconditional or conditional)."""
        return self.confirm is True or callable(self.confirm)

    def needs_confirmation(self, arguments: dict[str, Any] | None = None) -> bool:
        """Whether a call with ``arguments`` requires MCP confirmation."""
        if self.confirm is False:
            return False
        if self.confirm is True:
            return True
        return bool(self.confirm(dict(arguments) if isinstance(arguments, dict) else {}))

    def confirmation_prompt(self, name: str) -> str:
        """Human-readable confirmation prompt for ``name``."""
        return self.confirm_prompt or f"Confirm running {name}"

    def triggered_prompt(self, name: str, arguments: dict[str, Any] | None = None) -> str:
        """Prompt for the specific confirmation rule(s) that fired on ``arguments``.

        Preserves disjoint plugin vs host prompts after :func:`narrow_policy` merges two
        conditional policies so the user sees the question for the condition that matched.
        """
        rules = self._confirm_rules or ((self.confirm, self.confirm_prompt),)
        arg_dict = dict(arguments) if isinstance(arguments, dict) else {}
        matched: list[str] = []
        any_fired = False
        for condition, prompt in rules:
            if condition is False:
                continue
            fired = True
            if callable(condition):
                try:
                    fired = bool(condition(arg_dict))
                except Exception:
                    fired = True
            if fired:
                any_fired = True
                if prompt and prompt not in matched:
                    matched.append(prompt)
        if matched:
            return "; ".join(matched)
        if any_fired:
            return f"Confirm running {name}"
        return self.confirmation_prompt(name)

    def extension(self) -> dict[str, Any]:
        """Botcore policy extension carried under :data:`BOTCORE_POLICY_META_KEY`."""
        data: dict[str, Any] = {
            "effects": list(self.declared()),
            "effectsDependOnArguments": callable(self.effects),
            "capabilities": list(self.capabilities),
            "paths": list(self.paths),
            "quality": self.quality,
            "outputScope": self.output_scope,
            "secret": self.secret,
            "confirm": "conditional" if callable(self.confirm) else self.confirm,
        }
        if self.require_human:
            data["requireHuman"] = True
        if self.confirm_prompt is not None:
            data["confirmPrompt"] = self.confirm_prompt
        return data

    def describe(self) -> dict[str, Any]:
        return {
            "effects": list(self.declared()),
            "effects_depend_on_arguments": callable(self.effects),
            "capabilities": list(self.capabilities),
            "paths": list(self.paths),
            "quality": self.quality,
            "output_scope": self.output_scope,
            "secret": self.secret,
            "confirm": "conditional" if callable(self.confirm) else self.confirm,
            "confirm_prompt": self.confirm_prompt,
            "require_human": self.require_human,
        }


@dataclass(frozen=True)
class QualityVerdict:
    status: str
    target: str
    evidence: dict[str, Any]

    def __post_init__(self) -> None:
        if self.status not in VERDICTS:
            raise ValueError(f"Unknown quality verdict: {self.status}")


def interpret_quality(result: CommandResult[Any], field: str, target: str) -> QualityVerdict:
    """Interpret an explicitly registered legacy result without changing success."""
    data = result.data if isinstance(result.data, dict) else {}
    if not result.success:
        code = result.error.code if result.error else "INVALID_RESULT"
        status = (
            "failed"
            if code in {"LINT_FAILED", "TEST_FAILED", "BUILD_FAILED", "BROKEN_LINKS"}
            else "error"
        )
        if code in {
            "NO_LINTER",
            "NO_TEST_RUNNER",
            "TOOL_NOT_FOUND",
            "TOOL_UNAVAILABLE",
            "UNAVAILABLE",
        }:
            status = "unavailable"
        return QualityVerdict(status, target, {"error": code})
    value = data.get(field)
    if field == "execution":
        status = "passed"  # Explicit adapter for native tools that encode failure in success.
    elif field == "verdict" and isinstance(value, str) and value in VERDICTS:
        status = value
    elif field in {"passed", "valid"} and isinstance(value, bool):
        status = "passed" if value else "failed"
    elif field not in {"passed", "valid"} and type(value) is int and value >= 0:
        status = "passed" if value == 0 else "failed"
    else:
        status = "error"  # Missing, malformed or unspecified evidence never passes.
    return QualityVerdict(status, target, {"field": field, "value": value})


def aggregate_quality(verdicts: list[QualityVerdict]) -> str:
    """All required checks must pass. Empty/skipped/unavailable plans never pass."""
    if not verdicts:
        return "error"
    for status in ("error", "failed", "unavailable", "skipped"):
        if any(verdict.status == status for verdict in verdicts):
            return status
    return "passed"


def kebab_name(name: str) -> str:
    """AFD's kebab-case spelling of a command name: ``issue_claim`` is ``issue-claim``."""
    return name.replace("_", "-")


def _other_spelling(name: str) -> str:
    return name.replace("-", "_") if "-" in name else name.replace("_", "-")


def _name_key(name: str) -> str:
    return "".join(character for character in name.lower() if character.isalnum())


@dataclass(frozen=True)
class HostSkills:
    """Where a managed host's served skills come from (``botcore.host_skills``).

    ``dirs`` are the folders its plugins register (``PluginRegistry.add_skills_dir``), served
    after Botcore's bundled skills when ``bundled``. ``include`` and ``skip`` are the
    workspace's ``[skills]`` filter, and a skill already seeded under ``seeded_dir`` is not
    served.
    """

    dirs: tuple[Path, ...] = ()
    include: tuple[str, ...] | None = None
    skip: tuple[str, ...] = ()
    seeded_dir: Path | None = None
    bundled: bool = True


class CommandHost:
    """An isolated catalog/context implementing AFD's DirectRegistry protocol.

    Commands are served under the names they are registered with; a call may also use the
    other spelling (``issue_claim`` for ``issue-claim`` and back). ``actor`` is who a call
    without its own context is made as: a surface that verifies its caller passes a context.
    """

    def __init__(self, name: str, context: ExecutionContext, *, actor: Actor | None = None):
        self.name = name
        self.context = context
        self.actor = actor
        self._commands: dict[str, Callable[..., Any]] = {}
        self._policies: dict[str, CommandPolicy] = {}
        self.middleware: list[Callable[..., Any]] = []
        self.docs: dict[str, str] = {}
        #: The plugin instances whose commands this host serves (set by ``build_host``).
        self.plugins: dict[str, Any] = {}
        #: The host this one runs calls for, which ``info_catalog`` and ``info_docs`` describe
        #: (``serving_host``); ``None`` for itself.
        self.serves_as: CommandHost | None = None
        #: Where the skills its MCP server serves come from (set by ``build_host``); ``None``
        #: serves none. A host built from another host's commands copies it.
        self.skills: HostSkills | None = None

    async def aclose(self) -> None:
        """Release what the host's plugins hold open, calling each plugin's ``close()``."""
        for plugin in self.plugins.values():
            close = getattr(plugin, "close", None)
            if callable(close):
                outcome = close()
                if inspect.isawaitable(outcome):
                    await outcome

    def register(self, name: str, handler: Callable[..., Any], policy: CommandPolicy) -> None:
        if name in self._commands or _other_spelling(name) in self._commands:
            raise ValueError(f"Duplicate command: {name}")
        declared = policy.declared()
        if (callable(policy.effects) and not declared) or set(declared) - EFFECTS:
            raise ValueError(f"Declare known effects for {name}")
        # A handler decorated with define_command(secret=True) is secret whatever the policy.
        secret = declared_secret(name, handler, policy.secret)
        if secret != policy.secret:
            policy = replace(policy, secret=secret)
        self._commands[name] = handler
        self._policies[name] = policy

    def resolve(self, name: str) -> str | None:
        """The registered name ``name`` calls, in either spelling, or ``None``.

        Read from ``_commands`` itself, so a host that shares another's commands resolves
        the same names."""
        if not isinstance(name, str):
            return None
        for candidate in (name, _other_spelling(name)):
            if candidate in self._commands:
                return candidate
        return None

    def handler(self, name: str) -> Callable[..., Any]:
        return self._commands[self.resolve(name) or name]

    def policy(self, name: str) -> CommandPolicy:
        return self._policies[self.resolve(name) or name]

    def has_command(self, name: str) -> bool:
        return self.resolve(name) is not None

    def list_command_names(self) -> list[str]:
        return sorted(self._commands)

    def closest_command(self, name: str) -> str | None:
        """The served name a wrong one most likely meant, by spelling, else by difflib."""
        by_key = {_name_key(served): served for served in self.list_command_names()}
        key = _name_key(str(name))
        if key in by_key:
            return by_key[key]
        match = difflib.get_close_matches(key, list(by_key), n=1, cutoff=0.6)
        return by_key[match[0]] if match else None

    def list_commands(self) -> list[CommandInfo]:
        return [
            CommandInfo(name, summary(self.handler(name))) for name in self.list_command_names()
        ]

    def get_command(self, name: str) -> None:
        return None  # The shared dispatcher binds the actual Python signature.

    def catalog(self) -> list[dict[str, Any]]:
        """Each command's one-line description, input JSON Schema and policy."""
        rows = []
        for name in self.list_command_names():
            description, input_schema = describe_inputs(self.handler(name))
            rows.append(
                {
                    "name": name,
                    "description": description,
                    "input_schema": input_schema,
                    **self.policy(name).describe(),
                }
            )
        return rows

    def definition(self, name: str, *, isolated: bool = False) -> CommandDefinition:
        """Build the AFD :class:`CommandDefinition` for one registered host command.

        Maps declared effects to AFD ``mutation`` and ``destructive`` via
        :data:`EFFECT_METADATA`, carries the full policy extension in
        ``tool_meta[BOTCORE_POLICY_META_KEY]``, keeps ``effect:<name>`` tags for
        compatibility, and routes execution through :meth:`execute`.
        """
        served = self.resolve(name)
        if served is None:
            raise KeyError(f"{self.name} has no command {name}")
        description, input_schema = describe_inputs(self.handler(served))
        policy = self.policy(served)

        async def host_command_handler(
            payload: Any = None,
            context: CommandContext | None = None,
            *,
            _name: str = served,
        ) -> CommandResult[Any]:
            # The host's dispatch continues the AFD call it serves, so a redacting journal in
            # the host's chain leaves AFD's entry for the same call whole (afd#3095).
            with (
                isolated_call() if isolated else contextlib.nullcontext(),
                _continued_dispatch(),
            ):
                return await self.execute(_name, payload, context)

        return CommandDefinition(
            name=served,
            description=description or served,
            handler=host_command_handler,
            parameters=_parameters_from_schema(input_schema),
            input_schema=None,
            advertised_input_schema=input_schema,
            mutation=policy.is_mutation(),
            destructive=policy.is_destructive(),
            # Keep effect:<name> tags for one release while afd-discover filters on tags;
            # the structured policy lives in tool_meta[BOTCORE_POLICY_META_KEY].
            tags=[f"effect:{effect}" for effect in policy.declared()],
            contexts=list(policy.contexts),
            tool_meta={BOTCORE_POLICY_META_KEY: policy.extension()},
            confirm_prompt=(
                policy.confirmation_prompt(served) if policy.requires_confirmation() else None
            ),
            secret=policy.secret,
            expose=policy.expose if policy.expose is not None else ExposeOptions(mcp=True),
        )

    def definitions(self, *, isolated: bool = False) -> list[CommandDefinition]:
        """AFD :class:`CommandDefinition` for every command registered on this host."""
        return [self.definition(name, isolated=isolated) for name in self.list_command_names()]

    def direct_client(self) -> DirectClient:
        return DirectClient(self)

    def call_context(
        self, context: CommandContext | DirectContext | None = None
    ) -> CommandContext | DirectContext:
        """The per-call context middleware and handlers see: ``context`` when a surface
        built one (with the caller it verified as ``actor``), else a fresh one with a
        trace ID and this host's ``actor``."""
        if context is None:
            context = CommandContext(actor=self.actor)
        if getattr(context, "trace_id", None) is None:
            context.trace_id = uuid.uuid4().hex
        if getattr(context, "clock", None) is None:
            context.clock = system_clock
        if getattr(context, "random", None) is None:
            context.random = system_random
        return context

    def _not_found(self, name: Any) -> CommandResult[Any]:
        meant = self.closest_command(name) if isinstance(name, str) else None
        return error(
            "COMMAND_NOT_FOUND",
            f"{self.name} has no command {name}" + (f"; did you mean {meant}?" if meant else ""),
            suggestion=(f"Call {meant}, or i" if meant else "I")
            + f"nspect the host catalog ({self.name} catalog) for the commands it serves",
            details={"suggestedCommand": meant} if meant else None,
        )

    def validate_call(
        self,
        name: str,
        args: dict[str, Any] | None = None,
    ) -> tuple[str, dict[str, Any]] | CommandResult[Any]:
        """Validate command existence, arguments, policy effects and target paths.

        Returns ``(served_name, resolved_kwargs)`` when the call is admitted by this host's
        policy and execution profile, or a failure ``CommandResult`` otherwise.
        """
        registered = self.resolve(name)
        if registered is None:
            return self._not_found(name)
        served = registered
        if args is not None and not isinstance(args, dict):
            return error(
                "VALIDATION_ERROR",
                "Arguments must be an object",
                suggestion="Pass command arguments as a JSON object",
            )
        policy = self._policies[registered]
        handler = self._commands[registered]
        kwargs = dict(args or {})
        refusal = check_arguments(served, handler, kwargs)
        if refusal is not None:
            return refusal
        kwargs, refusal = validate_arguments(served, handler, kwargs)
        if refusal is not None:
            return refusal
        try:
            bound = inspect.signature(handler).bind(**kwargs)
            bound.apply_defaults()
            with use_context(self.context):
                effects = (
                    policy.effects(dict(bound.arguments))
                    if callable(policy.effects)
                    else (policy.effects)
                )
            declared = policy.declared()
            if set(effects) - set(declared):
                return error(
                    "EFFECT_DENIED",
                    f"{served} with these arguments requires: {', '.join(effects)}; "
                    f"this host admits: {', '.join(declared)}",
                    suggestion="Use arguments whose effects the host catalog lists",
                )
            admitted = PROFILE_EFFECTS[self.context.profile]
            if admitted is not None and set(effects) - admitted:
                return error(
                    "EFFECT_DENIED",
                    f"{served} requires: {', '.join(effects)}; the {self.context.profile} "
                    f"profile admits: {', '.join(sorted(admitted))}",
                    suggestion=(
                        "Call a command whose effects this host's catalog lists; this effect "
                        "is not served to remote callers"
                        if self.context.profile == "remote-caller"
                        else "Use a separately authorized trusted-local host"
                    ),
                )
            package = kwargs.get("package")
            if package and (
                not isinstance(package, str)
                or "\x00" in package
                or "\\" in package
                or ":" in package
                or package.startswith(("-", "/"))
                or ".." in package.split("/")
                or PureWindowsPath(package).is_absolute()
                or bool(PureWindowsPath(package).drive)
            ):
                raise ValueError("Package must be a declared name inside the selected target")
            for key in policy.paths:
                value = kwargs.get(key)
                if isinstance(value, (list, tuple)):  # Each folder of plugin_dirs, say.
                    kwargs[key] = [
                        Path(self.context.resolve_path(str(item)))
                        if isinstance(item, PurePath)
                        else self.context.resolve_path(item)
                        for item in value
                    ]
                elif value is not None:
                    kwargs[key] = self.context.resolve_path(value)
        except (TypeError, ValueError) as exc:
            return error(
                "INVALID_TARGET_OR_INPUT",
                str(exc),
                suggestion="Use declared arguments and paths within the host target",
            )
        return served, kwargs

    def prepare_call(
        self,
        name: str,
        args: dict[str, Any] | None = None,
    ) -> tuple[CommandHost, str, dict[str, Any] | None] | CommandResult[Any]:
        """Resolve the execution host, command name and arguments before validation.

        Subclasses that select a per-call target host (such as ``AlfredHost``) override this
        so :func:`create_host_policy_middleware` validates once against the target host's
        context and path bounds.
        """
        return self, name, args

    async def execute(
        self,
        name: str,
        args: dict[str, Any] | None = None,
        context: CommandContext | DirectContext | None = None,
    ) -> CommandResult[Any]:
        """Run one command through the host's policy middleware and handler.

        When called behind :func:`create_host_policy_middleware` for the same host, command
        and unchanged input snapshot, consumes that middleware's single-use ticket so the
        profile and effect gate runs exactly once. Direct callers (CLI, DirectClient, tests)
        pass through the same middleware automatically.

        Inside :func:`isolated_call` the host does not run a secret call off tape itself.
        """
        # Read once, for this call only: commands it runs in turn are not isolated.
        isolated = _ISOLATED.get()
        call = self.call_context(context)
        served = self.resolve(name)
        if served is None:
            return self._not_found(name)
        ticket = _VALIDATED_CALL.get()
        consumed = ticket.consume(self, served, args) if ticket is not None else None
        if consumed is not None:
            target_host, prevalidated_kwargs = consumed
            return await target_host._invoke_validated(
                served, prevalidated_kwargs, target_host.call_context(call), isolated=isolated
            )

        async def run_checked() -> CommandResult[Any]:
            active_ticket = _VALIDATED_CALL.get()
            checked_ticket = (
                active_ticket.consume(self, served, args) if active_ticket is not None else None
            )
            if checked_ticket is not None:
                target_host, checked_kwargs = checked_ticket
            else:
                prepared = self.prepare_call(name, args)
                if isinstance(prepared, CommandResult):
                    return prepared
                target_host, target_name, target_args = prepared
                checked = target_host.validate_call(target_name, target_args)
                if isinstance(checked, CommandResult):
                    return checked
                _, checked_kwargs = checked
            return await target_host._invoke_validated(
                served, checked_kwargs, target_host.call_context(call), isolated=isolated
            )

        gate = create_host_policy_middleware(self)
        return await gate(name, args, cast(CommandContext, call), run_checked)

    async def _invoke_validated(
        self,
        served: str,
        kwargs: dict[str, Any],
        call: CommandContext | DirectContext,
        *,
        isolated: bool,
    ) -> CommandResult[Any]:
        """Run an already-validated command under host context, middleware and quality."""
        policy = self._policies[served]
        handler = self._commands[served]

        async def invoke() -> Any:
            if inspect.iscoroutinefunction(handler) or inspect.iscoroutinefunction(
                getattr(handler, "__call__", None)
            ):
                return await handler(**kwargs)
            outcome = await asyncio.to_thread(handler, **kwargs)
            if inspect.isawaitable(outcome):
                return await outcome
            return outcome

        try:
            human_confirmed = _step_human_confirmed(served, policy, handler, kwargs)
            # Bind the command's `secret` to the chain's continuation, so AFD's journal behind
            # the host reads the declaration as it does behind AFD's own executor.
            with (
                use_context(self.context),
                use_call(call),
                serving_host(self.serves_as or self),
                _not_isolated(),
                _clear_validated(),
                _bind_handler_human_confirmed(human_confirmed),
                open_dispatch(call, secret=policy.secret) as dispatch,
            ):

                async def run() -> Any:
                    if not self.middleware:
                        return await invoke()
                    from afd.server.middleware import compose_middleware

                    return await compose_middleware(*self.middleware)(
                        served, kwargs, cast(CommandContext, call), dispatch.bind(invoke)
                    )

                # A secret call reads no recording parent's tape, even when no journal is in
                # the host's own chain (an outer journal records the call that runs it).
                if policy.secret and not isolated:
                    from afd.server.journal import run_off_tape

                    result = await run_off_tape(call, run)
                else:
                    result = await run()
            if not isinstance(result, CommandResult):
                return error(
                    "INVALID_COMMAND_RESULT",
                    served,
                    suggestion="Register an adapter returning CommandResult",
                )
            if policy.quality:
                verdict = interpret_quality(result, policy.quality, str(self.context.target))
                metadata = result.metadata.model_dump(exclude_none=True) if result.metadata else {}
                result = result.model_copy(
                    update={"metadata": ResultMetadata(**{**metadata, "quality": asdict(verdict)})}
                )
            return result
        except Exception as exc:
            return error(
                "COMMAND_EXECUTION_ERROR",
                str(exc),
                suggestion="Inspect the selected target and command configuration",
            )


_JSON_SCHEMA_TYPE_MAP = {
    "string": "string",
    "integer": "number",
    "number": "number",
    "boolean": "boolean",
    "array": "array",
    "object": "object",
    "null": "null",
}


def _parameters_from_schema(schema: dict[str, Any] | None) -> list[CommandParameter]:
    """Derive AFD :class:`CommandParameter` descriptors from an advertised JSON Schema."""
    if not isinstance(schema, dict):
        return []
    raw_properties = schema.get("properties")
    properties = raw_properties if isinstance(raw_properties, dict) else {}
    raw_required = schema.get("required")
    required = set(raw_required) if isinstance(raw_required, list) else set()
    parameters: list[CommandParameter] = []
    for prop_name, prop_schema in properties.items():
        if isinstance(prop_schema, bool):
            parameters.append(
                CommandParameter(
                    name=prop_name,
                    type="any" if prop_schema else "never",  # type: ignore[arg-type]
                    description=f"Parameter {prop_name}",
                    required=prop_name in required,
                )
            )
            continue
        if not isinstance(prop_schema, dict):
            continue
        raw_type = prop_schema.get("type", "string")
        if isinstance(raw_type, list):
            json_type = (
                " | ".join(
                    _JSON_SCHEMA_TYPE_MAP.get(item, "string") if isinstance(item, str) else "string"
                    for item in raw_type
                )
                or "string"
            )
        else:
            json_type = (
                _JSON_SCHEMA_TYPE_MAP.get(raw_type, "string")
                if isinstance(raw_type, str)
                else "string"
            )
        parameters.append(
            CommandParameter(
                name=prop_name,
                type=json_type,  # type: ignore[arg-type]
                description=prop_schema.get("description", f"Parameter {prop_name}"),
                required=prop_name in required,
                default=prop_schema.get("default"),
                enum=prop_schema.get("enum"),
                schema=prop_schema,
            )
        )
    return parameters


def _snapshot_input(value: Any) -> tuple[bool, Any]:
    """Deep-copy ``value`` so downstream middleware mutations cannot bypass validation."""
    if value is None:
        return True, None
    try:
        return True, copy.deepcopy(value)
    except Exception:
        return False, value


def _exact_equal(left: Any, right: Any) -> bool:
    """Recursive equality that preserves ``bool`` vs ``int`` distinction."""
    if type(left) is not type(right):
        return False
    if isinstance(left, dict):
        if len(left) != len(right) or left.keys() != right.keys():
            return False
        return all(_exact_equal(left[k], right[k]) for k in left)
    if isinstance(left, (list, tuple)):
        if len(left) != len(right):
            return False
        return all(_exact_equal(a, b) for a, b in zip(left, right, strict=True))
    try:
        return bool(left == right)
    except Exception:
        return False


@dataclass
class _ValidatedTicket:
    """Single-use, dispatch-scoped proof that ``create_host_policy_middleware`` validated a call.

    Consumed on first match and invalidated when the middleware dispatch exits, so neither
    retries nor child tasks inheriting a copied ``ContextVar`` can reuse an expired admission.
    """

    host: CommandHost
    target_host: CommandHost
    served: str
    snapshot: Any
    kwargs: dict[str, Any]
    active: bool = True

    def consume(
        self, host: CommandHost, served: str | None, args: Any
    ) -> tuple[CommandHost, dict[str, Any]] | None:
        if not self.active or self.host is not host or served is None or self.served != served:
            return None
        if not _exact_equal(self.snapshot, args):
            return None
        self.active = False
        return self.target_host, self.kwargs


_ISOLATED: ContextVar[bool] = ContextVar("botcore_isolated_call", default=False)
_VALIDATED_CALL: ContextVar[_ValidatedTicket | None] = ContextVar(
    "botcore_validated_call", default=None
)


def _continued_dispatch() -> contextlib.AbstractContextManager[None]:
    """``afd.core.continued_dispatch()``, or nothing on an ``afd`` that predates it."""
    import afd.core

    continued = getattr(afd.core, "continued_dispatch", None)
    return continued() if continued is not None else contextlib.nullcontext()


@contextlib.contextmanager
def _clear_validated() -> Iterator[None]:
    """Clear the prevalidated call before entering a handler so nested calls re-enter the gate."""
    token = _VALIDATED_CALL.set(None)
    try:
        yield
    finally:
        _VALIDATED_CALL.reset(token)


@contextlib.contextmanager
def isolated_call() -> Iterator[None]:
    """Mark the next ``host.execute`` as already kept off its parents' tapes.

    The caller's engine does that, and may be recording the call on its own entry: AFD's journal
    does for the command ``create_host_mcp_server`` registers when it is in the server's
    middleware. The host then does not run a secret call off tape again, which would strip that
    recording's own tape. A context variable, not an argument, so subclasses that override
    ``execute`` keep working.
    """
    token = _ISOLATED.set(True)
    try:
        yield
    finally:
        _ISOLATED.reset(token)


_SERVING: ContextVar[CommandHost | None] = ContextVar("botcore_serving_host", default=None)


@contextlib.contextmanager
def serving_host(host: CommandHost) -> Iterator[None]:
    """Name ``host`` as the one serving the calls made inside; the innermost name wins.

    ``info_catalog`` and ``info_docs`` describe it. ``CommandHost.execute`` names its
    ``serves_as`` host, else itself, so a host that runs its calls on a child host (as
    Alfred's does, for each call's target) sets the child's ``serves_as`` to itself.
    """
    token = _SERVING.set(host)
    try:
        yield
    finally:
        _SERVING.reset(token)


@contextlib.contextmanager
def _not_isolated() -> Iterator[None]:
    token = _ISOLATED.set(False)
    try:
        yield
    finally:
        _ISOLATED.reset(token)


def create_host_policy_middleware(host: CommandHost) -> CommandMiddleware:
    """AFD middleware enforcing a managed host's policy, execution profile and path bounds.

    Runs before downstream AFD middleware and command handlers so calls refused by the
    host's profile, declared effects, argument schema or target path bounds short-circuit
    at the AFD middleware boundary without reaching handlers or approval prompts.
    """

    async def host_policy_middleware(
        command_name: str,
        input: Any,
        context: CommandContext,
        next_fn: Callable[[], Awaitable[CommandResult[Any]]],
    ) -> CommandResult[Any]:
        if not host.has_command(command_name):
            return await next_fn()
        snapshotted, snapshot = _snapshot_input(input)
        prepared = host.prepare_call(command_name, snapshot)
        if isinstance(prepared, CommandResult):
            return prepared
        target_host, target_name, target_args = prepared
        checked = target_host.validate_call(target_name, target_args)
        if isinstance(checked, CommandResult):
            return checked
        served, kwargs = checked
        ticket = (
            _ValidatedTicket(host, target_host, served, snapshot, kwargs) if snapshotted else None
        )
        token = _VALIDATED_CALL.set(ticket)
        try:
            return await next_fn()
        finally:
            if ticket is not None:
                ticket.active = False
            _VALIDATED_CALL.reset(token)

    return host_policy_middleware


# Audited common commands. No AFD architectural policy is imposed on consumers.
CORE_POLICIES = {
    **{name: CommandPolicy() for name in ("info_workspace", "info_scripts", "info_env")},
    **{name: CommandPolicy(paths=("path",), quality="valid") for name in ("spec_validate",)},
    "spec_status": CommandPolicy(paths=("path",)),
    **{
        name: CommandPolicy(("source-write",), paths=("path",))
        for name in ("spec_create", "spec_delete")
    },
    **{
        name: CommandPolicy(("release-write",))
        for name in ("changeset_create", "changeset_consume", "changeset_delete")
    },
    "changeset_status": CommandPolicy(),
    "dev_lint": CommandPolicy(
        lambda args: ("subprocess", "source-write") if args.get("fix") else ("subprocess",),
        capabilities=("subprocess",),
        paths=("path",),
        quality="execution",
        possible_effects=("subprocess", "source-write"),
    ),
    "dev_test": CommandPolicy(
        ("subprocess", "artifact-write"),
        ("subprocess",),
        paths=("path",),
        quality="execution",
        output_scope="target",
    ),
    "dev_build": CommandPolicy(
        ("subprocess", "artifact-write"),
        ("subprocess",),
        paths=("path",),
        quality="execution",
        output_scope="target",
    ),
}

_SUBPROCESS = ("subprocess",)
_GITHUB = ("subprocess", "github")


def _python_only(arguments: dict[str, Any]) -> bool:
    """A dev analysis limited to Python, which reads the AST rather than running a tool.
    ``language=None`` runs every configured language, so it may run one."""
    return arguments.get("language") == "python"


# Audited workspace, machine and repository tools: every other core command. Not in
# `build_host`'s default `core_commands`, so an existing host's catalog stays as it was
# (Alfred derives its own set from CORE_POLICIES and registers its own docs_lint and
# skill_* commands); pass `core_commands=(*CORE_POLICIES, *TOOL_POLICIES)` or single names
# to admit them. `botcore`'s CLI admits all of them (botcore.cli).
#
# Paths: `disk_*` paths and repositories, `skill_usage_*` checkouts and stores, and
# skill_lint's skills-directory-relative path legitimately lie outside the target, so
# they are not confined; a host that must keep a caller inside its target leaves those
# commands out. No command here takes or returns a secret: `gh` and OPENAI_API_KEY are
# ambient credentials.
TOOL_POLICIES = {
    # dev_*: `path` lies inside the target (default <workspace>/src).
    "dev_skill_lint": CommandPolicy(),
    "dev_check_paths": CommandPolicy(paths=("path",)),
    "dev_check_size": CommandPolicy(
        lambda args: _SUBPROCESS if args.get("staged_only") else ("inspect",),  # git diff
        _SUBPROCESS,
        paths=("path",),
        possible_effects=("inspect", "subprocess"),
    ),
    # Runs the test suite, which writes coverage data and build output.
    "dev_check_coverage": CommandPolicy(
        ("subprocess", "artifact-write"), _SUBPROCESS, output_scope="target"
    ),
    # git diff, pip show, npm and cargo outdated, and PyPI's JSON API.
    "dev_check_deps": CommandPolicy(("subprocess", "service"), _SUBPROCESS),
    "dev_circular_imports": CommandPolicy(
        lambda args: ("inspect",) if _python_only(args) else _SUBPROCESS,  # npx madge
        _SUBPROCESS,
        paths=("path",),
        possible_effects=("inspect", "subprocess"),
    ),
    # vulture, knip, or cargo udeps, which builds target/.
    "dev_dead_code": CommandPolicy(
        lambda args: _SUBPROCESS if _python_only(args) else ("subprocess", "artifact-write"),
        _SUBPROCESS,
        paths=("path",),
        possible_effects=("subprocess", "artifact-write"),
    ),
    "dev_dep_graph": CommandPolicy(
        lambda args: ("inspect",) if _python_only(args) else _SUBPROCESS,  # madge, cargo modules
        _SUBPROCESS,
        paths=("path",),
        possible_effects=("inspect", "subprocess"),
    ),
    "dev_unused_deps": CommandPolicy(
        lambda args: ("inspect",) if _python_only(args) else ("subprocess", "artifact-write"),
        _SUBPROCESS,
        possible_effects=("inspect", "subprocess", "artifact-write"),
    ),
    "dev_snapshot": CommandPolicy(_SUBPROCESS, _SUBPROCESS, paths=("path",)),  # read-only git
    # disk_*: settings, receipts and the lock live in the user's home; paths name worktrees
    # and repositories anywhere on the machine.
    "disk_report": CommandPolicy(("subprocess", "service"), _SUBPROCESS),  # git, ps, gh pr list
    "disk_status": CommandPolicy(_SUBPROCESS, _SUBPROCESS),  # queries the scheduler
    # A dry run still takes the run lock and writes a receipt and status; --apply deletes
    # build output and caches, and with tier 2 removes worktrees (git worktree remove).
    "disk_reclaim": CommandPolicy(
        lambda args: (
            ("subprocess", "service", "history-write", "artifact-write")
            if args.get("apply")
            else ("subprocess", "service", "history-write")
        ),
        _SUBPROCESS,
        possible_effects=("subprocess", "service", "history-write", "artifact-write"),
    ),
    # Installing the job also starts it, which runs an applying reclaim out of process.
    "disk_setup": CommandPolicy(
        lambda args: (
            ("subprocess", "config-write")
            if args.get("uninstall") or not args.get("install_schedule")
            else ("subprocess", "config-write", "history-write", "artifact-write", "service")
        ),
        _SUBPROCESS,
        possible_effects=(
            "subprocess",
            "config-write",
            "history-write",
            "artifact-write",
            "service",
        ),
    ),
    # The scheduled job: may reclaim with --apply, collect skill usage and gate outcomes,
    # and sets the process's PATH; serve it only where that process is the job's own.
    "disk_run": CommandPolicy(
        ("subprocess", "artifact-write", "history-write", "service"), _SUBPROCESS
    ),
    "disk_keep": CommandPolicy(("subprocess", "config-write"), _SUBPROCESS),  # git worktree lock
    "disk_unkeep": CommandPolicy(("subprocess", "config-write"), _SUBPROCESS),
    "disk_restore": CommandPolicy(("subprocess", "artifact-write"), _SUBPROCESS),  # worktree add
    # git worktree remove, only of a worktree the test-effectiveness proof marked.
    "disk_remove_proof": CommandPolicy(("subprocess", "artifact-write"), _SUBPROCESS),
    "docs_lint": CommandPolicy(paths=("path",)),
    "docs_check_changelog": CommandPolicy(_SUBPROCESS, _SUBPROCESS),  # git diff --cached
    "docs_check_agents": CommandPolicy(_SUBPROCESS, _SUBPROCESS),
    # Runs docs_check_changelog and docs_check_agents through the serving host: admit them too.
    "docs_preflight": CommandPolicy(_SUBPROCESS, _SUBPROCESS),
    # gh api and git fetch, appended to the gate outcome record in the user's home.
    "gate_outcome_collect": CommandPolicy(("subprocess", "service", "history-write"), _GITHUB),
    "gate_outcome_replay": CommandPolicy(
        lambda args: (
            ("subprocess", "source-write") if args.get("decision_out") else ("subprocess",)
        ),
        _SUBPROCESS,
        paths=("decision_out",),
        possible_effects=("subprocess", "source-write"),
    ),
    # git remote, git show; comparing two periods also asks GitHub for the pull requests of
    # commits that name none, and keeps them. It finishes without GitHub: no such capability.
    "gate_outcome_report": CommandPolicy(
        lambda args: (
            _SUBPROCESS
            if args.get("compare_ending_days_ago") is None
            else ("subprocess", "service", "artifact-write")
        ),
        _SUBPROCESS,
        possible_effects=("subprocess", "service", "artifact-write"),
    ),
    # Reads one log, given as text or a file inside the target (the handler checks): read-only.
    "failing_tests_read": CommandPolicy(),
    "pr_status": CommandPolicy(("subprocess", "service"), _GITHUB),
    "pr_drift": CommandPolicy(("subprocess", "service"), _GITHUB),  # fetch also moves origin refs
    # on_event is a callable only a CLI or in-process caller passes; a JSON caller cannot.
    "pr_wait": CommandPolicy(
        lambda args: (
            ("subprocess", "service", "history-write")
            if args.get("persist_state")
            else ("subprocess", "service")
        ),
        _GITHUB,
        possible_effects=("subprocess", "service", "history-write"),
    ),
    "research_query": CommandPolicy(("service",), ("openai",)),
    # Yields chunks rather than returning a CommandResult, so a host call to it fails with
    # INVALID_COMMAND_RESULT until a surface serves streams; declared so it can be admitted.
    "research_stream": CommandPolicy(("service",), ("openai",)),
    # plugin_dirs: skill folders to read (and, for skill_seed, copy) beside the bundled ones.
    "skill_list": CommandPolicy(paths=("plugin_dirs",)),
    "skill_status": CommandPolicy(paths=("plugin_dirs",)),
    "skill_lint": CommandPolicy(),  # path is relative to the skills directory, or absolute
    "skill_lint_spec": CommandPolicy(paths=("path",)),
    "skill_seed": CommandPolicy(
        lambda args: ("inspect",) if args.get("dry_run") else ("source-write",),
        paths=("plugin_dirs",),
        possible_effects=("inspect", "source-write"),
    ),
    "skill_adopt": CommandPolicy(("source-write",)),  # rewrites a SKILL.md's frontmatter
    "skill_unadopt": CommandPolicy(("source-write",)),
    "skill_index": CommandPolicy(
        lambda args: ("source-write",) if args.get("write") else ("inspect",),
        possible_effects=("inspect", "source-write"),
    ),
    # The usage record lives in the user's home; collect runs git on the projects it finds.
    "skill_usage_collect": CommandPolicy(("subprocess", "history-write"), _SUBPROCESS),
    "skill_usage_report": CommandPolicy(),
    # read-only git, and both ask GitHub as gate_outcome_report's comparison does
    "skill_usage_triggers": CommandPolicy(("subprocess", "service", "artifact-write"), _SUBPROCESS),
    "skill_usage_effect": CommandPolicy(("subprocess", "service", "artifact-write"), _SUBPROCESS),
    "undo_status": CommandPolicy(),
    "undo_clear": CommandPolicy(("history-write",)),  # deletes the undo history file
}

# Audited browser automation commands. Not included in `build_host`'s default `core_commands`
# so non-browser hosts stay small; pass `core_commands=(*CORE_POLICIES, *CDP_POLICIES)` (or
# individual names) to admit them with their declared `"browser"` effect and path confinement.
CDP_POLICIES = {
    **{
        name: CommandPolicy(("browser",), capabilities=("browser",))
        for name in (
            "cdp_close",
            "cdp_navigate",
            "cdp_wait",
            "cdp_click",
            "cdp_hover",
            "cdp_scroll",
            "cdp_drag",
            "cdp_type",
            "cdp_press",
            "cdp_inspect",
            "cdp_query",
            "cdp_snapshot",
            "cdp_fill",
            "cdp_fill_form",
            "cdp_handle_dialog",
            "cdp_list_pages",
            "cdp_select_page",
            "cdp_new_page",
            "cdp_close_page",
            "cdp_resize",
            "cdp_console",
            "cdp_get_console_message",
            "cdp_eval",
            "cdp_list_network",
            "cdp_get_network",
            "cdp_emulate",
        )
    },
    "cdp_launch": CommandPolicy(("browser",), capabilities=("browser",), paths=("profile_dir",)),
    "cdp_attach": CommandPolicy(("browser",), capabilities=("browser",), paths=("profile_dir",)),
    "cdp_upload": CommandPolicy(("browser",), capabilities=("browser",), paths=("file_path",)),
    "cdp_screenshot": CommandPolicy(("browser",), capabilities=("browser",), paths=("path",)),
    "cdp_trace_capture": CommandPolicy(("browser",), capabilities=("browser",), paths=("path",)),
    "cdp_trace_summary": CommandPolicy(("browser",), capabilities=("browser",), paths=("path",)),
    "cdp_trace_query": CommandPolicy(("browser",), capabilities=("browser",), paths=("path",)),
}


def narrow_policy(name: str, plugin: CommandPolicy, host: CommandPolicy) -> CommandPolicy:
    """Apply an explicit host policy to a plugin-declared one, which it may only narrow.

    The host may admit a subset of the plugin's possible effects and confine more path
    arguments. It may not add an effect, stop confining a path, or leave out an effect
    the command always has. The plugin's per-argument effects still apply, so a call
    whose effects fall outside the host's set is denied. The host's capabilities,
    quality and output scope replace the plugin's where the host sets them. Either may
    declare the command secret or require confirmation (including ``require_human``); the
    host may only tighten confirmation (composing conditional predicates with logical OR
    and preserving each triggering policy's prompt) and never relax the plugin's setting.
    """
    plugin_effects, host_effects = set(plugin.declared()), set(host.declared())
    always = set() if callable(plugin.effects) else plugin_effects
    problems = [
        f"{problem}: {', '.join(sorted(names))}"
        for problem, names in (
            ("adds effects the plugin does not declare", host_effects - plugin_effects),
            ("leaves out effects the command always has", always - host_effects),
            ("stops confining path arguments", set(plugin.paths) - set(host.paths)),
        )
        if names
    ]
    if plugin.contexts and host.contexts:
        widened_contexts = set(host.contexts) - set(plugin.contexts)
        if widened_contexts:
            problems.append(
                f"adds contexts the plugin does not admit: {', '.join(sorted(widened_contexts))}"
            )
    if host.expose is not None:
        plugin_expose = plugin.expose if plugin.expose is not None else ExposeOptions(mcp=True)
        widened_expose = [
            field
            for field in ("palette", "mcp", "agent", "cli", "apps")
            if not getattr(plugin_expose, field, False) and getattr(host.expose, field, False)
        ]
        if widened_expose:
            problems.append(f"widens interface exposure: {', '.join(sorted(widened_expose))}")
    if problems:
        raise ValueError(
            f"Host policy for {name} {'; '.join(problems)}; "
            "a host policy may only narrow the plugin's"
        )

    effects: tuple[str, ...] | Callable[[dict[str, Any]], tuple[str, ...]]
    if callable(plugin.effects):
        plugin_fn = plugin.effects

        def per_call(arguments: dict[str, Any]) -> tuple[str, ...]:
            extra = host.effects(arguments) if callable(host.effects) else host.effects
            return tuple(sorted({*plugin_fn(arguments), *extra}))

        effects = per_call
        dynamic = True
    else:
        effects = plugin.effects
        dynamic = False  # A static plugin set equals the host's here.
    confirm: bool | Callable[[dict[str, Any]], bool]
    if plugin.confirm is True or host.confirm is True:
        confirm = True
    elif callable(plugin.confirm) and callable(host.confirm):
        plugin_confirm = plugin.confirm
        host_confirm = host.confirm

        def per_call_confirm(arguments: dict[str, Any]) -> bool:
            return bool(plugin_confirm(arguments)) or bool(host_confirm(arguments))

        confirm = per_call_confirm
    elif callable(plugin.confirm):
        confirm = plugin.confirm
    elif callable(host.confirm):
        confirm = host.confirm
    else:
        confirm = False
    plugin_rules = plugin._confirm_rules or (
        ((plugin.confirm, plugin.confirm_prompt),) if plugin.requires_confirmation() else ()
    )
    host_rules = host._confirm_rules or (
        ((host.confirm, host.confirm_prompt),) if host.requires_confirmation() else ()
    )
    confirm_rules = (*plugin_rules, *host_rules)
    confirm_prompt = host.confirm_prompt or plugin.confirm_prompt
    require_human = plugin.require_human or host.require_human
    return CommandPolicy(
        effects,
        host.capabilities or plugin.capabilities,
        host.paths,
        host.quality or plugin.quality,
        host.output_scope or plugin.output_scope,
        tuple(sorted(host_effects)) if dynamic else (),
        plugin.secret or host.secret,
        host.contexts or plugin.contexts,
        host.expose if host.expose is not None else plugin.expose,
        confirm,
        confirm_prompt,
        require_human,
        confirm_rules,
    )


def _refuse_foreign_policies(
    plugin_name: str, registry: Any, commands: set[str], policies: set[str]
) -> None:
    registered = {command.__name__ for command in registry.commands} - commands
    foreign = set(registry.policies) - policies - registered
    if foreign:
        raise ValueError(
            f"Plugin {plugin_name} declares policies for commands it does not register: "
            f"{', '.join(sorted(foreign))}"
        )


def build_host(
    name: str,
    context: ExecutionContext,
    *,
    plugins: tuple[str, ...] = (),
    extra_commands: tuple[Callable[..., Any], ...] = (),
    policies: dict[str, CommandPolicy] | None = None,
    core_commands: tuple[str, ...] = tuple(CORE_POLICIES),
    kebab_names: bool = False,
    include_docs: bool = True,
) -> CommandHost:
    """Explicit plugins only. Unadapted plugin commands fail catalog construction.

    A command's policy comes from its plugin (PluginRegistry.add_policy) or from
    `policies`. Where both declare one, the host's may only narrow the plugin's
    (narrow_policy); a conflict that would widen effects refuses construction.
    ``kebab_names`` serves every command under AFD's kebab-case name (``issue-claim``)
    instead of its Python function's (``issue_claim``); either spelling calls it.
    """
    from botcore import commands
    from botcore.config import load_config
    from botcore.plugin import PluginRegistry, discover_plugins, load_plugins

    registry = PluginRegistry(cli_name=name, mcp_name=name)
    loaded_config: list[Any] = []

    def configs(selected: dict[str, Any]) -> dict[str, Any]:
        config = load_config(workspace=context.target, discovered_plugins=selected, selection=True)
        loaded_config.append(config)
        return config.plugins

    def admit(plugin_name: str, plugin: Any) -> None:
        if getattr(plugin, "host_context_safe", False) is not True:
            raise ValueError(
                f"Plugin {plugin_name} needs a per-host adapter declaring host_context_safe"
            )

    def check(plugin_name: str, own: PluginRegistry) -> None:
        _refuse_foreign_policies(plugin_name, own, set(), set())

    with use_context(context):
        # An explicit selection: any plugin that fails to load refuses the host.
        selected = load_plugins(
            plugins,
            registry=registry,
            configs=configs,
            admit=admit,
            check=check,
            discover=discover_plugins,
        ).plugins
    config = loaded_config[0]
    host = CommandHost(name, context)
    host.plugins = dict(selected)
    host.skills = HostSkills(
        dirs=tuple(registry.skills_dirs),
        include=None if config.skills.include is None else tuple(config.skills.include),
        skip=tuple(config.skills.skip),
        # Seeding writes at the worktree's root, whatever folder the host targets.
        seeded_dir=context.workspace / config.skills.source_dir,
    )
    if include_docs:
        from botcore.server import build_docs

        host.docs = build_docs(registry)
    host.middleware = registry.middleware
    explicit = policies or {}
    command_policies = {**CORE_POLICIES, **TOOL_POLICIES, **CDP_POLICIES, **explicit}
    for command_name, declared in registry.policies.items():
        command_policies[command_name] = (
            narrow_policy(command_name, declared, explicit[command_name])
            if command_name in explicit
            else declared
        )
    handlers = [getattr(commands, command_name) for command_name in core_commands]
    for handler in [*handlers, *registry.commands, *extra_commands]:
        command_name = handler.__name__
        if command_name not in command_policies:
            raise ValueError(f"Declare command effects before admission: {command_name}")
        served = kebab_name(command_name) if kebab_names else command_name
        host.register(served, handler, command_policies[command_name])
    for handler in HOST_COMMANDS:
        served = kebab_name(handler.__name__) if kebab_names else handler.__name__
        host.register(served, handler, CommandPolicy())
    return host


def _serving() -> CommandHost | None:
    return _SERVING.get()


def _served(host: CommandHost, name: str) -> str:
    return host.resolve(name) or name


def _is_mcp_call() -> bool:
    """Whether the active host call arrived over MCP (including ``{name}-run``)."""
    call = current_call()
    extra = getattr(call, "extra", None)
    return isinstance(extra, dict) and extra.get("interface") == "mcp"


async def info_catalog() -> CommandResult[dict[str, Any]]:
    """List this host's commands with their inputs, effects and policy, and its profile.

    Each row is one of ``host.catalog()``'s, as the host CLI's ``catalog`` prints it, less
    the commands the caller's authorization or MCP exposure hides. No paths:
    ``info_workspace`` has those.
    """
    host = _serving()
    if host is None:
        return _outside_a_host("info_catalog")
    shown = _shown_to_caller()
    mcp_only = _is_mcp_call()
    return success(
        {
            "name": host.name,
            "profile": host.context.profile,
            "commands": [
                row
                for row in host.catalog()
                if shown(row["name"])
                and (not mcp_only or host.policy(row["name"]).is_mcp_exposed())
            ],
            "topics": sorted(host.docs),
        }
    )


def _shown_to_caller() -> Callable[[str], bool]:
    """Whether the calling surface's authorization shows a command (spec/authorization.md M6).

    A surface that authorizes its callers binds a scope view to the call's context; without
    one, every command is shown, as in ``host.catalog()``.
    """
    try:
        from afd.server.auth_view import scope_view_of
    except ImportError:  # afd without the server extra: no surface binds a view
        return lambda _name: True
    view = scope_view_of(current_call())
    if view is None:
        return lambda _name: True
    return lambda name: bool(view.shown(name))


async def info_docs(topic: str = "overview") -> CommandResult[dict[str, Any]]:
    """Read one of this host's documentation topics, such as a plugin's call signatures.

    ``overview`` lists every topic with its first line.
    """
    from botcore.server import render_docs_topic

    host = _serving()
    if host is None:
        return _outside_a_host("info_docs")
    text, found = render_docs_topic(host.docs, topic, name=host.name)
    if not found:
        return error(
            "UNKNOWN_TOPIC",
            text,
            suggestion=f"Call {_served(host, 'info_docs')} without a topic to list the topics",
        )
    return success({"topic": topic, "text": text})


def _outside_a_host(name: str) -> CommandResult[dict[str, Any]]:
    return error(
        "NO_HOST",
        f"{name} describes the host serving the call, and none is",
        suggestion=f"Call {name} through a host (CommandHost.execute or one of its surfaces)",
    )


#: The commands every host ``build_host`` makes serves, whatever ``core_commands`` selects.
#: They replaced the ``{name}-start`` and ``{name}-docs`` MCP tools (#2505).
HOST_COMMANDS: tuple[Callable[..., Awaitable[CommandResult[dict[str, Any]]]], ...] = (
    info_catalog,
    info_docs,
)
