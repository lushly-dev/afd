"""The command each engine dispatch runs, for middleware that must read its declaration (internal).

The shared single-command executor (:mod:`afd.core.single_executor`) opens one
:class:`RunningCommand` per dispatch: the context object it passes down the chain and whether the
command declares ``secret``. It binds the entry to each continuation it builds for that chain, the
``next`` every middleware is handed, by the continuation's identity. The journal middleware reads
the declaration only when the ``next`` it was handed is one of those, the entry is still open and
the context is the dispatch's own: a recorder given a ``next`` of its own (one a handler or an
outer middleware runs itself with the dispatch's context, or another host's chain) reads unknown.
Because the binding travels with the continuation, it holds where a middleware moves the rest of
the chain to a worker thread with a fresh event loop. The dispatch closes the entry when it ends,
so a continuation kept or a task spawned inside it reads unknown afterwards. ``compose_middleware``
binds the continuations it builds to the entry of the ``next`` it was handed. The retry middleware
reads ``mutation`` the same way. Mirrors ``markEngineNext``, ``liveSecret`` and ``liveMutation``
in ``packages/server/src/approval-admission.ts``. No field of a context binds a continuation.

An engine of its own that runs AFD middleware outside this executor (Botcore's ``CommandHost``)
opens the same entry through the public :func:`open_dispatch`, exported from ``afd.core``. The
binding guards against accidents (a recorder handed a ``next`` of its own, a context kept past its
call), not against hostile in-process code, which could as well write to a sink itself. An engine
that serves an AFD call by running it again in its own chain says so with
:func:`continued_dispatch` around that run, so its entry counts as the AFD call's for the journal
(#3095).
"""

from __future__ import annotations

import contextlib
import inspect
import threading
import weakref
from collections.abc import Callable, Iterator
from contextvars import ContextVar
from types import TracebackType
from typing import Any, TypeVar, cast

from afd.core.secret_scope import Scope, current, deeper, entered

_Next = TypeVar("_Next", bound=Callable[..., Any])


class RunningCommand:
    """One dispatch's entry: its context, its command's ``secret``, ``mutation`` and
    ``idempotency``, whether the call carries an idempotency key (outside a task run, S11),
    whether the idempotency step reserved it (R3), and whether it is still open."""

    __slots__ = (
        "context",
        "continues",
        "has_key",
        "idempotency",
        "idempotency_reserved",
        "mutation",
        "open",
        "scope",
        "secret",
    )

    def __init__(
        self,
        context: Any,
        secret: bool,
        mutation: bool | None = None,
        idempotency: str | None = None,
    ) -> None:
        self.context = context
        self.secret = secret
        self.mutation = mutation
        self.idempotency = idempotency
        self.has_key = False
        self.idempotency_reserved = False
        self.open = True
        # The secret scope its chain runs in, taken again by each continuation (#2891).
        self.scope: Scope = ()
        # The entry of the AFD call this dispatch serves by running it again (#3095), if any.
        self.continues: RunningCommand | None = None


def same_call(first: RunningCommand | None, second: RunningCommand | None) -> bool:
    """Whether two entries are one call: the same entry, or one continues the other."""
    if first is None or second is None:
        return False
    for start, other in ((first, second), (second, first)):
        at: RunningCommand | None = start
        seen: set[int] = set()
        while at is not None and id(at) not in seen:
            if at is other:
                return True
            seen.add(id(at))
            at = at.continues
    return False


# The entry whose handler runs here, set by AFD's executor around the handler.
_HANDLING: ContextVar[RunningCommand | None] = ContextVar("afd_handling_entry", default=None)


class _Claim:
    """The AFD call a `continued_dispatch` block lets one `open_dispatch` continue. One object,
    shared by every copy of the context variable (a task or thread started in the block), so it is
    taken once; the block's end spends it."""

    __slots__ = ("entry", "lock")

    def __init__(self, entry: RunningCommand | None) -> None:
        self.entry = entry
        self.lock = threading.Lock()

    def take(self) -> RunningCommand | None:
        with self.lock:
            entry, self.entry = self.entry, None
        return entry if entry is not None and entry.open else None

    def spend(self) -> None:
        with self.lock:
            self.entry = None


# What the next `open_dispatch` may continue, set by `continued_dispatch`.
_CONTINUES: ContextVar[_Claim | None] = ContextVar("afd_continued_entry", default=None)


@contextlib.contextmanager
def handling(entry: RunningCommand) -> Iterator[None]:
    """``entry`` is the dispatch whose handler runs in the block (AFD's executor)."""
    token = _HANDLING.set(entry)
    try:
        yield
    finally:
        _HANDLING.reset(token)


@contextlib.contextmanager
def continued_dispatch() -> Iterator[None]:
    """Say that the next :func:`open_dispatch` in the block serves the AFD call whose handler
    runs here, by running that call again in an engine of its own (#3095).

    Botcore's AFD adapter wraps ``host.execute`` in it, so with a redacting journal on both the
    AFD server and the host, the host's off-tape step leaves AFD's entry for that same call whole.
    Only the first dispatch opened in the block continues it: a call that dispatch runs in turn,
    on the same context, is nested in it and stays off its tape. Outside an AFD handler, or once
    that dispatch has ended, it does nothing.
    """
    entry = _HANDLING.get()
    claim = _Claim(entry if entry is not None and entry.open else None)
    token = _CONTINUES.set(claim)
    try:
        yield
    finally:
        claim.spend()
        _CONTINUES.reset(token)


# Each engine-built continuation, by identity, to its dispatch's entry. Weak, so a continuation
# that is dropped takes its binding with it. Guarded by _LOCK: a chain may run on another thread.
_BOUND: weakref.WeakKeyDictionary[Any, RunningCommand] = weakref.WeakKeyDictionary()
_LOCK = threading.Lock()


def open_running_command(context: Any, command: Any) -> RunningCommand:
    """The entry of a dispatch of ``command`` on ``context``; close it when the dispatch ends."""
    idempotency = getattr(command, "idempotency", None)
    return RunningCommand(
        context,
        getattr(command, "secret", False) is True,
        getattr(command, "mutation", False) is True,
        idempotency if idempotency in ("natural", "keyed") else None,
    )


def bind_continuation(next_fn: Any, entry: RunningCommand) -> None:
    """Bind a continuation the engine built for ``entry``'s chain to that entry."""
    with _LOCK:
        _BOUND[next_fn] = entry


def bound_entry(next_fn: Any) -> RunningCommand | None:
    """The entry ``next_fn`` was bound to, or ``None``."""
    try:
        with _LOCK:
            return _BOUND.get(next_fn)
    except TypeError:  # Not weak-referenceable: never bound.
        return None


def pass_on_binding(handed: Any, built: Any) -> None:
    """Bind ``built``, a continuation a middleware composer made, to the entry of ``handed``, the
    ``next`` it was given, if that one is bound."""
    entry = bound_entry(handed)
    if entry is not None:
        bind_continuation(built, entry)


def running_command_secret(context: Any, next_fn: Any) -> bool | None:
    """Whether the command the engine's chain runs on ``context`` declares ``secret``, read through
    ``next_fn``, the continuation the reader was handed; ``None`` unless it is one the engine built
    for an open dispatch on that very context object."""
    entry = bound_entry(next_fn)
    if entry is None or not entry.open or entry.context is not context:
        return None
    return entry.secret


def running_command_mutation(context: Any, next_fn: Any) -> bool | None:
    """Whether the command the engine's chain runs on ``context`` declares ``mutation``, for the
    retry middleware, read through ``next_fn`` as :func:`running_command_secret` reads ``secret``;
    ``None`` outside an open dispatch of the engine on that very context object."""
    entry = bound_entry(next_fn)
    if entry is None or not entry.open or entry.context is not context:
        return None
    return entry.mutation


def running_command_entry(context: Any, next_fn: Any) -> RunningCommand | None:
    """The open entry of the engine's dispatch on ``context``, read through ``next_fn`` as
    :func:`running_command_mutation` reads it, or ``None``. The retry middleware reads the
    command's ``idempotency`` and whether the call carries a key from it (R1)."""
    entry = bound_entry(next_fn)
    if entry is None or not entry.open or entry.context is not context:
        return None
    return entry


class CommandDispatch:
    """One dispatch an external engine runs: see :func:`open_dispatch`."""

    __slots__ = ("_entry",)

    def __init__(self, entry: RunningCommand) -> None:
        self._entry = entry

    @property
    def secret(self) -> bool:
        """Whether the command this dispatch runs declares ``secret``."""
        return self._entry.secret

    @property
    def mutation(self) -> bool | None:
        """Whether the command changes state, or ``None`` when the engine did not say."""
        return self._entry.mutation

    @property
    def open(self) -> bool:
        """Whether the dispatch is still running; middleware reads unknown once it is closed."""
        return self._entry.open

    def bind(self, next_fn: _Next) -> _Next:
        """A continuation that calls ``next_fn`` and is bound to this dispatch: hand it, not
        ``next_fn``, to the middleware chain. Each call returns a new one, so a binding never
        replaces another dispatch's and a continuation kept from a closed dispatch stays
        unknown."""
        if not self._entry.open:
            raise RuntimeError("Cannot bind a continuation to a closed dispatch")

        # The secret scope it is bound in (an engine binds inside `run_off_tape`), or the deeper
        # one a journal in the chain opened for this dispatch since, taken again when it runs, so a
        # middleware that moves the chain to another thread keeps it (#2891).
        scope = current()
        entry = self._entry
        bound: Callable[..., Any]
        if inspect.iscoroutinefunction(next_fn):

            async def bound(*args: Any, **kwargs: Any) -> Any:
                with entered(deeper(scope, entry.scope)):
                    return await next_fn(*args, **kwargs)

        else:

            def bound(*args: Any, **kwargs: Any) -> Any:
                with entered(deeper(scope, entry.scope)):
                    return next_fn(*args, **kwargs)

        bind_continuation(bound, self._entry)
        return cast(_Next, bound)

    def close(self) -> None:
        """End the dispatch: every continuation bound to it reads unknown from now on."""
        self._entry.open = False

    def __enter__(self) -> CommandDispatch:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        self.close()


def open_dispatch(context: Any, *, secret: bool, mutation: bool | None = None) -> CommandDispatch:
    """Open a dispatch for an engine that runs AFD middleware outside AFD's executor.

    ``context`` is the very object the engine passes down its middleware chain, and ``secret``
    whether the command it runs declares ``secret`` (``spec/journal.md``). Bind each continuation
    the engine builds for that chain with :meth:`CommandDispatch.bind` (``compose_middleware``
    passes the binding on to its own), run the chain, and close the dispatch when it ends; as a
    context manager it closes itself. Middleware handed a bound continuation, on that context,
    while the dispatch is open, reads the declaration: ``create_journal_middleware`` then records
    a non-secret call without ``redact``, skips a secret one without it, and keeps a secret call
    off a recording parent's tape. Anything else reads unknown. An engine with no recorder in
    its own chain keeps a secret call off a parent's tape with ``afd.server.run_off_tape``.

    The declaration is the engine's word: like the rest of the process, code that can call this
    is trusted, so this is not a boundary against in-process code.

    ``mutation`` says whether the command changes state, for the retry middleware; left out, it
    reads unknown there, as outside any dispatch, so nothing is retried on a guess.

    Inside :func:`continued_dispatch`, the first dispatch opened continues the AFD call whose
    handler opened it, when both declare the same ``secret``: the journal counts the two as one
    call. A first dispatch whose ``secret`` differs uses the chance up, so a later one is nested,
    which only marks a tape ``truncated`` that need not be.

    Raises:
        TypeError: When ``secret`` is not a ``bool``, or ``mutation`` is neither a ``bool`` nor
            ``None``.
    """
    if not isinstance(secret, bool):
        raise TypeError(f"secret must be a bool, got {type(secret).__name__}")
    if mutation is not None and not isinstance(mutation, bool):
        raise TypeError(f"mutation must be a bool or None, got {type(mutation).__name__}")
    entry = RunningCommand(context, secret, mutation)
    claim = _CONTINUES.get()
    if claim is not None:
        # Taken once, by whichever copy of the context asks first, and only while the AFD call is
        # still open: a dispatch this one runs in turn is nested in it. A dispatch whose `secret`
        # differs is another call, never the same one.
        continued = claim.take()
        if continued is not None and continued.secret == secret:
            entry.continues = continued
    return CommandDispatch(entry)
