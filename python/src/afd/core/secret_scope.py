"""Secret scopes: where a recording tape refuses the reads of a secret call nested in its own.

A call to a command declaring ``secret`` runs inside a scope nested in the one current when it
started (#2891, as Rust's ``journal::secret_scope``). A recording tape remembers the scope its
call started in and refuses a read taken inside a secret call nested below it, wherever the read
came from: a host's own source wrapping a recording one, or a fresh context holding the parent's
sources. The scope is a context variable, and every continuation the engine builds for a chain
takes its dispatch's scope again when it runs, so a middleware that moves the rest of the chain to
a thread without context variables cannot take the handler out of it.
"""

from __future__ import annotations

import contextlib
import contextvars
import itertools
from collections.abc import Iterator

Scope = tuple[int, ...]

# The secret calls the current dispatch runs inside, outermost first.
_SCOPE: contextvars.ContextVar[Scope] = contextvars.ContextVar("afd_secret_scope", default=())
_IDS = itertools.count(1)


def current() -> Scope:
    """The secret scope current here: ``()`` outside every secret call."""
    return _SCOPE.get()


def reaches(scope: Scope) -> bool:
    """Whether a read taken now may reach a tape whose call started in ``scope``: only from that
    scope or one enclosing it (a non-secret call it makes, a task outside every secret call), never
    from a secret call nested below it or a sibling's."""
    now = _SCOPE.get()
    return scope[: len(now)] == now


def deeper(first: Scope, second: Scope) -> Scope:
    """The more deeply nested of two scopes on one line: ``second`` where it extends ``first``."""
    return second if second[: len(first)] == first else first


@contextlib.contextmanager
def nested() -> Iterator[Scope]:
    """A new secret scope nested in the current one, current for the block."""
    scope = (*_SCOPE.get(), next(_IDS))
    token = _SCOPE.set(scope)
    try:
        yield scope
    finally:
        _SCOPE.reset(token)


@contextlib.contextmanager
def entered(scope: Scope) -> Iterator[None]:
    """``scope`` current for the block where a thread hop lost it. A no-op where the current scope
    is ``scope`` or nested in it, so it never takes a read out of a deeper secret scope."""
    if _SCOPE.get()[: len(scope)] == scope:
        yield
        return
    token = _SCOPE.set(scope)
    try:
        yield
    finally:
        _SCOPE.reset(token)
