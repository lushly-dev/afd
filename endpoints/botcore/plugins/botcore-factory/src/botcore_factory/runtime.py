"""What every command receives: the world, the lane's state, the adapter and the target.

A host binds one ``Factory`` when it is built. ``bind`` is the injection seam: a test or the
scenario harness builds a host inside ``bind(world=...)`` and every command of that host uses
that world; a host built without it uses the real world of its target checkout.
"""

from __future__ import annotations

import contextlib
import tomllib
from collections.abc import Callable, Iterator
from contextvars import ContextVar
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from botcore_factory.scope_hold import ScopeAuthority

from afd import CommandError, CommandResult, Recovery, error, failure

from botcore_factory.adapter import FactoryConfig
from botcore_factory.changes import ChangeStore
from botcore_factory.labels import (
    DefinitionsError,
    Trust,
    load_definitions,
    load_trusted_authors,
    load_windows,
    trusted_authors_from,
)
from botcore_factory.state import StateError, StateLocked, StateStore
from botcore_factory.trunk_results import ResultStore
from botcore_factory.world import GatewayUnavailable, World, WorldError

DEFAULT_LIMIT = 100
MAX_LIMIT = 500


@dataclass(frozen=True)
class Bindings:
    world: World | None = None
    state_base: Path | None = None
    default_route: str | None = None


_NONE = Bindings()
_bindings: ContextVar[Bindings | None] = ContextVar("botcore_factory_bindings", default=None)


@contextlib.contextmanager
def bind(
    world: World | None = None,
    state_base: Path | None = None,
    *,
    default_route: str | None = None,
) -> Iterator[None]:
    """Build hosts inside this block to give their commands ``world`` and a state directory."""
    token = _bindings.set(Bindings(world, state_base, default_route))
    try:
        yield
    finally:
        _bindings.reset(token)


def current_bindings() -> Bindings:
    return _bindings.get() or _NONE


class Refusal(Exception):
    """A command's named refusal, raised from deep in its logic and returned as an error.

    ``recovery`` is the step the suggestion describes, structured so a program can follow it and
    a scenario can check it (``spec/recovery.md``); a ``call`` names a command the factory serves
    and the suggestion names it too.
    """

    def __init__(
        self,
        code: str,
        message: str,
        suggestion: str,
        *,
        recovery: Recovery | None = None,
        **details: Any,
    ) -> None:
        super().__init__(message)
        self.code, self.message, self.suggestion, self.details = code, message, suggestion, details
        self.recovery = recovery

    def result(self) -> CommandResult[Any]:
        return failure(
            CommandError(
                code=self.code,
                message=self.message,
                suggestion=self.suggestion,
                retryable=True if self.code == "GATEWAY_UNAVAILABLE" else None,
                recovery=self.recovery,
                details=self.details or None,
            )
        )


def call(command: str, **fields: Any) -> Recovery:
    """A recovery that calls ``command`` next (``spec/recovery.md``)."""
    return Recovery(kind="call", command=command, **fields)


def fix_input(*needs: str) -> Recovery:
    """A recovery that calls the same command again with new values for ``needs``."""
    return Recovery(kind="fix-input", needs=list(needs) or None)


EXTERNAL = Recovery(kind="external")
"""A recovery outside the command surface: a person, a skill, git or GitHub."""

STOP = Recovery(kind="stop")
"""Nothing makes the call succeed; do something else."""

RETRY = Recovery(kind="retry")
"""The same call may succeed once a transient condition passes; the error is retryable."""


@dataclass
class Factory:
    """One host's view of its repository."""

    world: World
    config: FactoryConfig
    target: Path
    state_base: Path | None = None
    _store: StateStore | None = field(default=None, repr=False)
    _changes: ChangeStore | None = field(default=None, repr=False)
    _results: ResultStore | None = field(default=None, repr=False)

    scope_authority: ScopeAuthority | None = field(default=None, repr=False)

    @property
    def trunk_mode(self) -> bool:
        """True when this repository lands onto a local bare trunk instead of GitHub's queue."""
        return self.world.trunk is not None

    @property
    def changes(self) -> ChangeStore:
        """The permanent change record store beside ``state.json``."""
        if self._changes is None:
            self._changes = ChangeStore(self.store.root)
        return self._changes

    @property
    def results(self) -> ResultStore:
        """The digest-keyed unit-check result store beside ``changes.sqlite3``."""
        if self._results is None:
            self._results = ResultStore(self.store.root)
        return self._results

    @property
    def store(self) -> StateStore:
        """The lane state of this repository (its name read once from GitHub)."""
        if self._store is None:
            try:
                repository = self.world.github.repository()
            except WorldError as exc:
                raise Refusal(
                    "READ_FAILED",
                    f"Could not read the repository's name from GitHub: {exc}",
                    "Check `gh auth status` and the checkout's origin, then retry",
                    recovery=EXTERNAL,
                ) from exc
            self._store = StateStore.for_repository(
                repository, self.world.processes, self.world.clock, base=self.state_base
            )
        return self._store

    def definitions(self) -> list[dict[str, Any]]:
        if not self.config.labels:
            raise Refusal(
                "NOT_CONFIGURED",
                "The repository adapter does not say where the label definitions live",
                "Set labels under [plugins.factory] in botcore.toml (or "
                "[tool.botcore.plugins.factory] in pyproject.toml), e.g. .github/labels.json",
                recovery=EXTERNAL,
            )
        try:
            return load_definitions(self.target / self.config.labels)
        except DefinitionsError as exc:
            raise Refusal(
                "ADAPTER_INVALID",
                f"{self.config.labels}: {exc}",
                "Fix the label definitions file the adapter names, then retry",
                recovery=EXTERNAL,
            ) from exc

    def trust(self) -> Trust | None:
        """The trusted authors of issues, or None when the adapter names no list. A named list
        that cannot be used trusts no one (its ``problem`` says why); it never raises."""
        if self.config.trusted_authors is None:
            return None
        return load_trusted_authors(self.target / self.config.trusted_authors)

    def base_trust(self) -> Trust | None:
        """The trusted authors as origin's default branch names them: the branch is origin's
        own (``git ls-remote --symref``), and the adapter's ``trusted_authors`` key and the list
        it names are both read from its head, never from this checkout, whose adapter or list
        an agent could have edited to lift its own hold (#4164). ``source`` names the copy read.
        None only when that head's adapter names no list; one that cannot be parsed, or a list
        that is missing or misshapen, trusts no one, and so does a base that cannot be read
        (``transient``: it may pass). Never raises."""
        try:
            base = self.world.git.default_branch()
            head = self.world.git.fetch_base(base)
            path = _base_trusted_authors_key(self.world.git.file_at, head)
        except WorldError as exc:
            problem = f"cannot read the trusted-author list from origin's default branch: {exc}"
            return Trust((), problem, "origin's default branch", transient=True)
        except ValueError as exc:
            problem = f"cannot read the trusted-author list from {base}: {exc}"
            return Trust((), problem, f"{base} at {head[:12]}")
        if path is None:
            return None
        source = f"{base} at {head[:12]}: {path}"
        try:
            text = self.world.git.file_at(head, path)
        except WorldError as exc:
            return Trust((), f"cannot use the trusted-author list: {exc}", source, transient=True)
        if text is None:
            return Trust((), f"cannot use the trusted-author list: {base} has no {path}", source)
        if "\ufffd" in text:
            # The runner decodes git's output leniently; a list that was not UTF-8 trusts no one,
            # as scripts/issue-labels.mjs's strict reader holds.
            return Trust((), "cannot use the trusted-author list: it is not UTF-8", source)
        return trusted_authors_from(text, source)

    def windows(self) -> dict[str, Any] | None:
        """The major windows file the adapter names, as written; None when it names none, or the
        file is missing or unreadable: every ``breaking`` issue is then held."""
        path = self.config.major_windows
        return load_windows(self.target / path if path else None)


def _base_trusted_authors_key(read: Callable[[str, str], str | None], head: str) -> str | None:
    """The factory adapter's ``trusted_authors`` at ``head``, as Botcore finds the adapter:
    ``[tool.botcore]`` in a ``pyproject.toml`` that parses wins wholesale, else ``botcore.toml``.
    None when the adapter there names no list. Raises ValueError for a ``botcore.toml`` that does
    not parse, a ``plugins`` or ``plugins.factory`` that is not a table, or a key that is not a
    relative path inside the repository: a base whose adapter cannot be read trusts no one."""
    for name, prefix in (("pyproject.toml", ("tool", "botcore")), ("botcore.toml", ())):
        text = read(head, name)
        if text is None:
            continue
        try:
            table: Any = tomllib.loads(text)
        except (tomllib.TOMLDecodeError, UnicodeError) as exc:
            if name == "pyproject.toml":
                continue  # Botcore falls through a pyproject.toml that does not parse.
            raise ValueError(f"{name} does not parse: {exc}") from exc
        for key in prefix:
            table = table.get(key) if isinstance(table, dict) else None
        if not isinstance(table, dict):
            continue
        plugins = table.get("plugins", {})
        factory = plugins.get("factory", {}) if isinstance(plugins, dict) else None
        if not isinstance(factory, dict):
            raise ValueError(f"{name} has a plugins.factory that is not a table")
        value = factory.get("trusted_authors")
        if value is None:
            return None
        if (
            not isinstance(value, str)
            or not value
            or value.startswith("/")
            or ".." in value.split("/")
        ):
            raise ValueError(f"{name} names trusted_authors {value!r}, not a path inside it")
        return value
    return None


#: What the command in progress gives back to its own caller only (``hand_back``).
_HANDED_BACK: ContextVar[dict[str, str] | None] = ContextVar(
    "botcore_factory_handed_back", default=None
)


def hand_back(key: str, value: str) -> None:
    """Give ``value`` to the caller of the command in progress, as ``key`` in its successful
    result's data and nowhere else: a refusal or failure drops it, and outside a command (a
    direct Python call) it goes nowhere. For a secret only that caller may hold, such as the
    foreman lease's hand-over token (lushly-dev/afd#2609)."""
    handed = _HANDED_BACK.get()
    if handed is not None:
        handed[key] = value


def guarded(run: Callable[[], CommandResult[Any]]) -> CommandResult[Any]:
    """Run a command body, turning named refusals and outside failures into errors. What the body
    hands back (``hand_back``) joins its successful result's data."""
    handed: dict[str, str] = {}
    token = _HANDED_BACK.set(handed)
    try:
        result = _guarded(run)
    finally:
        _HANDED_BACK.reset(token)
    if handed and result.success:
        if not isinstance(result.data, dict):
            # Never a success without it: a caller that took the lease must get its token.
            raise TypeError(f"{', '.join(handed)} handed back by a result whose data is no object")
        result.data.update(handed)
    return result


def _guarded(run: Callable[[], CommandResult[Any]]) -> CommandResult[Any]:
    try:
        return run()
    except Refusal as refusal:
        return refusal.result()
    except GatewayUnavailable as exc:
        return error(
            "GATEWAY_UNAVAILABLE",
            str(exc),
            suggestion=exc.suggestion
            or "Start or check the factory gateway (docs/operations/factory-gateway.md) and "
            "retry; do not write through gh",
            retryable=True,
            recovery=RETRY,
            details=exc.details or None,
        )
    except WorldError as exc:
        return error(
            "READ_FAILED",
            str(exc),
            suggestion="Check `gh auth status`, the network and the checkout, then retry; "
            "a failed read is never reported as nothing to do",
            recovery=EXTERNAL,
        )
    except StateLocked as exc:
        return error(
            "STATE_LOCKED",
            str(exc),
            suggestion="Another factory command is writing the lane's state; retry in a moment",
            retryable=True,
            recovery=RETRY,
        )
    except (StateError, OSError) as exc:
        return error(
            "STATE_UNAVAILABLE",
            str(exc),
            suggestion="Check the lane's data directory (BOTCORE_FACTORY_DATA_DIR overrides it)",
            recovery=EXTERNAL,
        )


def page(items: list[Any], limit: int | None, cursor: str | None) -> tuple[list[Any], int]:
    """One page of ``items`` and the offset after it."""
    start = parse_cursor(cursor)
    size = DEFAULT_LIMIT if limit is None else limit
    if size < 1 or size > MAX_LIMIT:
        raise Refusal(
            "VALIDATION_ERROR",
            f"limit must be between 1 and {MAX_LIMIT}; got {size}",
            f"Pass a limit from 1 to {MAX_LIMIT}, or leave it out for {DEFAULT_LIMIT}",
            recovery=fix_input("limit"),
        )
    return items[start : start + size], start + size


def paginate(lists: dict[str, list[Any]], limit: int | None, cursor: str | None) -> dict[str, Any]:
    """Bound every list to one page; ``nextCursor`` continues them, ``total`` counts them."""
    out: dict[str, Any] = {}
    more = False
    end = 0
    for key, items in lists.items():
        out[key], end = page(items, limit, cursor)
        more = more or len(items) > end
    out["total"] = {key: len(items) for key, items in lists.items()}
    if more:
        out["nextCursor"] = str(end)
    return out


def parse_cursor(cursor: str | None) -> int:
    if cursor is None:
        return 0
    if not cursor.isdigit():
        raise Refusal(
            "VALIDATION_ERROR",
            f"Not a cursor this command returned: {cursor!r}",
            "Pass the nextCursor of the previous page, or leave cursor out for the first page",
            recovery=fix_input("cursor"),
        )
    return int(cursor)
