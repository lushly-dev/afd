"""One foreman per lane (lushly-dev/afd#1432).

Two foreman sessions on one lane race for seats, may each answer an event and change a dial under
each other. A foreman names its session (its T3 Code thread id) on ``cell-register``,
``lane-wait`` as ``foreman`` and ``dial-set``; the first such call takes the lane's lease
(``lane.foreman``: ``session``, ``since``, ``until``), and each later one from that session
renews it for ``foreman.leaseMinutes``; a ``lane-wait`` with a timeout keeps it while it
waits. While the lease is live, another session's foreman commands are refused with
``FOREMAN_BUSY``, naming the holder and when the lease runs out, and telling it to stop and tell
the owner. A session that has ended frees the lane once its last wait has timed out and its lease
has run out. A call that names no session
takes no lease: the owner's ``dial-set`` works as before, and any other foreman command without
one is refused while a session holds it.
``gate-allow`` and ``ejection-excuse`` go further: they need the session that holds a live lease
now, so a call naming none, or made while no foreman holds the lane, is refused.

A session another one took the lane from is superseded (``lane.supersededForemen``): a scheduled
foreman that woke after a usage-limit reset took an expired lease and acted on an outdated
brief after a newer foreman had done the work (lushly-dev/afd#1595). A superseded session's
foreman commands are refused ``FOREMAN_STALE``, whether or not anyone holds the lease now; a
foreman that should come back starts in a new session, which reads ``lane-status`` first. A
session bound to one thread for good, such as the webhook wake's, cannot start a new one, so
``foreman-handoff`` naming it as ``to`` clears its supersession: the session handing over (or,
once the lease ran out, the owner) gives the lane back to it (lushly-dev/afd#4004).

Only the session holding a live lease hands it over (lushly-dev/afd#2609). A session's name is no
proof: ``FOREMAN_BUSY`` names the holder, and the factory host cannot tell one local caller from
another. So the call that takes the lease is handed a token, ``foremanToken`` in its successful
result and nowhere else (``runtime.hand_back``); the lane keeps only its SHA-256 digest
(``lane.foremanProof``), never the token, apart from the lease ``lane-status`` shows. While the
lease is live, ``foreman-handoff`` needs the holder's session and that token, or, with
``owner``, a person's confirmation through an MCP client (the owner's way to free a live lease;
the factory's command line confirms nothing, since every foreman calls it too, and no MCP server
serves the factory host yet, so until one does the owner waits for the lease to lapse). A lapsed
lease frees as before, for anyone. A renewal hands back nothing, so a caller that knows the
holder's session never gets its token by renewing, and a holder whose taking call was refused has
none: its lease runs out by itself, so a foreman takes the lane first with a ``lane-wait`` of
``timeout_ms`` 0, which refuses nothing once it has taken the lease but a failure to read or
write the lane's state.
The token keeps the lane from a caller that follows the factory's answers, not from one that
edits the lane's state files, which every process of the lane's user can, or reads the holder's
transcript, where its taking call's result shows the token.

The lease is checked twice (lushly-dev/afd#1633): ``hold`` before a command acts, so a refusal
comes before anything else is read, and ``check`` again inside the store transaction that acts
(``guard`` makes one for a mutation), so a session that lost the lane between the two acts on
nothing. A pending ``lane-wait`` checks there too before it marks events delivered, so a wait
left open by a superseded session cannot take its successor's events.
"""

from __future__ import annotations

import hashlib
import hmac
import secrets
from collections.abc import Callable
from datetime import datetime, timedelta
from typing import Any

from botcore.host import is_human_confirmed

from botcore_factory import dials
from botcore_factory.claims import format_time, parse_time
from botcore_factory.runtime import (
    EXTERNAL,
    STOP,
    Factory,
    Refusal,
    call,
    fix_input,
    hand_back,
)

LEASE_DIAL = "foreman.leaseMinutes"
#: Superseded sessions kept; the longest superseded are forgotten first.
SUPERSEDED_KEPT = 500
#: Where the lane keeps the live lease's token digest, apart from the lease ``lane-status`` shows.
PROOF = "foremanProof"
#: The field of a taking call's result that carries the lease's token.
TOKEN = "foremanToken"


def _digest(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _new_token() -> str:
    return secrets.token_urlsafe(32)


def _issue(lane: dict[str, Any], session: str) -> None:
    """Inside the transaction that takes a new lease: make its token, keep only its digest and
    hand the token back to this call's caller."""
    token = _new_token()
    lane[PROOF] = {"session": session, "digest": _digest(token)}
    hand_back(TOKEN, token)


def _proven(lane: dict[str, Any], lease: dict[str, Any], token: str | None) -> bool:
    """Whether ``token`` is the one handed to the session that took ``lease``."""
    proof = lane.get(PROOF)
    return (
        token is not None
        and isinstance(proof, dict)
        and proof.get("session") == lease["session"]
        and isinstance(proof.get("digest"), str)
        and hmac.compare_digest(proof["digest"], _digest(token))
    )


def _live(lease: dict[str, Any] | None, now: datetime) -> bool:
    return lease is not None and parse_time(lease["until"]) > now


def _busy(lease: dict[str, Any], command: str) -> Refusal:
    return Refusal(
        "FOREMAN_BUSY",
        f"Session {lease['session']} is this lane's foreman until {lease['until']}; "
        f"{command} is its call",
        "One foreman per lane: stop here and tell the owner. If that session has ended, its "
        "lease runs out by itself, or the owner frees the lane with foreman-handoff",
        recovery=STOP,
        holder=lease["session"],
        until=lease["until"],
    )


def _stale(lane: dict[str, Any], session: str, command: str) -> Refusal | None:
    superseded = (lane.get("supersededForemen") or {}).get(session)
    if superseded is None:
        return None
    return Refusal(
        "FOREMAN_STALE",
        f"Session {session} stopped being this lane's foreman when {superseded['by']} took the "
        f"lane at {superseded['at']}; its brief may be out of date, so {command} is refused",
        "Stop here and report to the owner without acting: read lane-status and lane-report "
        "for what the newer foreman did. A foreman that should run again starts in a new "
        "session",
        recovery=STOP,
        supersededBy=superseded["by"],
        at=superseded["at"],
    )


def _supersede(lane: dict[str, Any], previous: str | None, session: str, at: str) -> None:
    """Record that ``session`` took the lane from ``previous``."""
    superseded = lane.setdefault("supersededForemen", {})
    if previous and previous != session:
        superseded[previous] = {"by": session, "at": at}
        # By time, not by key order: the state file is written with its keys sorted.
        while len(superseded) > SUPERSEDED_KEPT:
            superseded.pop(min(superseded, key=lambda key: superseded[key]["at"]))


def hold(
    factory: Factory, session: str | None, command: str, owner_may: bool = False
) -> dict[str, Any] | None:
    """Take or renew the lease for ``session`` before ``command`` acts; the lease, or None when
    no session is named. Refuses ``FOREMAN_STALE`` for a session another took the lane from,
    ``FOREMAN_BUSY`` for another session, and for a call that names none unless ``owner_may``
    (the owner's own ``dial-set``)."""
    if session is not None and not session.strip():
        raise Refusal(
            "VALIDATION_ERROR",
            "session is empty",
            "Pass your T3 Code thread id",
            recovery=fix_input("session"),
        )
    now = factory.world.clock.now()
    lane = factory.store.read()["lane"]
    current = lane.get("foreman")
    if session is None and owner_may:
        return None
    if session is not None and (stale := _stale(lane, session, command)):
        raise stale
    if _live(current, now) and current["session"] != session:
        raise _busy(current, command)
    if session is None:
        return None
    with factory.store.update(f"{command} (foreman {session})") as state:
        return take(state, session, command, now)


def take(state: dict[str, Any], session: str, command: str, now: datetime) -> dict[str, Any]:
    """Inside a store transaction: refuse a superseded session or another's live lease, else
    take or renew the lease for ``session``; the lease."""
    lease = state["lane"].get("foreman")
    if stale := _stale(state["lane"], session, command):
        raise stale
    if _live(lease, now) and lease["session"] != session:
        raise _busy(lease, command)
    minutes = dials.value(state["dials"], LEASE_DIAL)
    kept = _live(lease, now) and lease["session"] == session
    previous = (lease or {}).get("session") or state["lane"].get("lastForeman")
    if not kept:
        _supersede(state["lane"], previous, session, format_time(now))
        state["lane"].pop("lastForeman", None)
        _issue(state["lane"], session)
    state["lane"]["foreman"] = {
        "session": session,
        "since": lease["since"] if kept else format_time(now),
        "until": format_time(now + timedelta(minutes=minutes)),
    }
    return dict(state["lane"]["foreman"])


def check(
    state: dict[str, Any],
    session: str | None,
    command: str,
    now: datetime,
    owner_may: bool = False,
) -> None:
    """``hold``'s refusals again, inside the transaction that acts: a named session must not be
    superseded and must still hold a live lease, which is renewed; it never takes the lane
    here, so one whose lease was handed over or ran out since ``hold`` is refused
    ``FOREMAN_LOST``. A call that names none is refused while a session holds the lane,
    unless ``owner_may``."""
    lease = state["lane"].get("foreman")
    if session is None:
        if not owner_may and _live(lease, now):
            raise _busy(lease, command)
        return
    if stale := _stale(state["lane"], session, command):
        raise stale
    if _live(lease, now) and lease["session"] != session:
        raise _busy(lease, command)
    if not _live(lease, now):
        raise Refusal(
            "FOREMAN_LOST",
            f"Session {session} no longer holds the lane (its lease was handed over or ran out "
            f"before {command} acted); nothing was changed",
            "Read lane-status first: if the owner handed the lane over, stop and report; "
            "otherwise take the lane again with lane-wait, then call again",
            recovery=call("lane-status"),
            session=session,
        )
    take(state, session, command, now)


def guard(
    factory: Factory, session: str | None, command: str, owner_may: bool = False
) -> Callable[[dict[str, Any]], None]:
    """``check`` for ``command``, to run first inside its own store transaction."""
    return lambda state: check(state, session, command, factory.world.clock.now(), owner_may)


def acting(
    factory: Factory, session: str | None, command: str, owner_may: bool = False
) -> Callable[[dict[str, Any]], None]:
    """``hold`` before ``command`` acts; the ``guard`` to run inside its transaction."""
    hold(factory, session, command, owner_may)
    return guard(factory, session, command, owner_may)


def _not_the_foreman(command: str, session: str | None, reason: str) -> Refusal:
    """A foreman-only refusal that names neither the holder's session nor a way to take the lane."""
    return Refusal(
        "FOREMAN_REQUIRED",
        f"{command} is the lane's foreman's call, and {reason}",
        # Never how to take the lane or whose session holds it: following this leads to the
        # foreman, not to its record.
        "Only the lane's live foreman records this, after its own diagnosis: a cell that thinks "
        "it needs it stops and reports to its foreman, and a foreman refused here stops and "
        "tells the owner",
        recovery=STOP,
        **({"session": session} if session else {}),
    )


def require(factory: Factory, session: str | None, command: str) -> None:
    """Before a command only the lane's live foreman may call (``gate-allow``,
    ``ejection-excuse``): ``session`` must already hold a live lease. It never takes the lane,
    and every refusal is ``FOREMAN_REQUIRED`` or ``FOREMAN_STALE``, naming neither the holder's
    session nor a way to take the lane, so following one leads to the foreman, not to its
    record. The session is not a secret from ``factory call``; this keeps the foreman's record
    from a caller that follows the factory's own answers, not from one set on taking it."""
    if session is None:
        raise _not_the_foreman(command, None, "the call named no session")
    if not session.strip():
        raise Refusal(
            "VALIDATION_ERROR",
            "session is empty",
            "Pass your T3 Code thread id",
            recovery=fix_input("session"),
        )
    lane, now = factory.store.read()["lane"], factory.world.clock.now()
    if stale := _stale(lane, session, command):
        raise stale
    lease = lane.get("foreman")
    if not _live(lease, now):
        raise _not_the_foreman(command, session, "no foreman holds the lane")
    if lease["session"] != session:
        raise _not_the_foreman(command, session, "another session holds the lane")


def leased(factory: Factory, session: str | None, command: str) -> Callable[[dict[str, Any]], None]:
    """``require`` before ``command`` acts; the ``guard`` to run inside its transaction, which
    refuses again if the lease was handed over or ran out in between, without naming the
    session that holds it now."""
    require(factory, session, command)

    def inside(state: dict[str, Any]) -> None:
        try:
            check(state, session, command, factory.world.clock.now())
        except Refusal as refused:
            if refused.code == "FOREMAN_BUSY":
                raise _not_the_foreman(command, session, "another session holds the lane") from None
            raise

    return inside


def live(lease: dict[str, Any] | None, now: datetime) -> bool:
    """Whether ``lease`` (``lane.foreman``) still holds the lane at ``now``."""
    return _live(lease, now)


def wait_guard(
    factory: Factory, consumer: str, session: str | None
) -> Callable[[dict[str, Any]], None] | None:
    """What ``lane-wait`` checks inside the transaction that marks events delivered: the
    foreman's session again; nothing for any other consumer."""
    return guard(factory, session, "lane-wait") if consumer == "foreman" else None


def waiting(
    factory: Factory, consumer: str, session: str | None, timeout_ms: int | None
) -> Callable[[], None] | None:
    """Before ``lane-wait``: a foreman takes or renews the lease, and gets back what keeps it
    while waiting. Only a wait with a timeout keeps it, so a wait left behind by a session that
    has ended holds the lane at most until it times out and the lease runs out after it; None for
    any other consumer, a foreman that names no session, or a wait without a limit."""
    if consumer != "foreman":
        return None
    hold(factory, session, "lane-wait")
    if session is None or timeout_ms is None:
        return None
    return lambda: renew(factory, session)


def renew(factory: Factory, session: str) -> None:
    """Keep a waiting foreman's lease: renewed once less than half of it is left."""
    now = factory.world.clock.now()
    lease = factory.store.read()["lane"].get("foreman")
    if not _live(lease, now) or lease["session"] != session:
        return
    minutes = dials.value(factory.store.read()["dials"], LEASE_DIAL)
    if parse_time(lease["until"]) - now < timedelta(minutes=minutes / 2):
        hold(factory, session, "lane-wait")


def handoff(
    factory: Factory,
    session: str,
    to: str | None = None,
    token: str | None = None,
    owner: bool = False,
) -> dict[str, Any]:
    """Release the lease: a live one with the holder's session and the token its taking call was
    handed (or, with ``owner``, a person's confirmation through MCP), a lapsed one for anyone.
    With ``to``,
    that session is no longer superseded, so it may take the lane again (a webhook-bound
    thread, whose session never changes); ``restored`` says whether it was. ``to`` needs the
    session that holds the lane, or held it last, whether or not its lease ran out."""
    if not session.strip():
        raise Refusal(
            "VALIDATION_ERROR",
            "session is empty",
            "Pass the holder's session",
            recovery=fix_input("session"),
        )
    if token is not None and not token.strip():
        raise Refusal(
            "VALIDATION_ERROR",
            "token is empty",
            "Pass the foremanToken your call that took the lane returned, or leave it out",
            recovery=fix_input("token"),
        )
    if to is not None and (not to.strip() or to == session):
        raise Refusal(
            "VALIDATION_ERROR",
            "to is empty" if not to.strip() else "to names the session handing over",
            "Pass the session that should take the lane next, such as the webhook wake's",
            recovery=fix_input("to"),
        )
    now = factory.world.clock.now()
    with factory.store.update(f"foreman-handoff {session}") as state:
        lease = state["lane"].get("foreman")
        if to is not None:
            # Only the session that holds the lane, or held it last, gives it back: a lease that
            # ran out frees the lane for anyone, but never lets anyone lift a supersession.
            holder = lease["session"] if lease else state["lane"].get("lastForeman")
            if holder != session:
                raise Refusal(
                    "NOT_FOREMAN",
                    f"Session {session} does not hold the lane and was not its last foreman "
                    f"({holder or 'none is recorded'}), so it cannot give the lane to {to}",
                    "Only the session that holds the lane, or held it last, names to: ask that "
                    "session, or have a foreman take the lane and hand it over with to",
                    recovery=STOP,
                    holder=holder,
                )
        if lease is None:
            return {"released": None, **_restore(factory, state, session, to)}
        if _live(lease, now) and lease["session"] != session:
            raise Refusal(
                "NOT_FOREMAN",
                f"Session {lease['session']} holds the lane until {lease['until']}, not {session}",
                "Only the holder hands over; otherwise wait for its lease to run out",
                recovery=STOP,
                holder=lease["session"],
                until=lease["until"],
            )
        if _live(lease, now) and not _proven(state["lane"], lease, token):
            if owner and token is None and is_human_confirmed():
                factory.store.log({"kind": "foreman-handoff-confirmed", "session": session})
            elif owner and token is None:
                raise Refusal(
                    "CONFIRMATION_REQUIRED",
                    f"Freeing session {session}'s live lease without its token needs a person's "
                    "confirmation",
                    "Stop and ask the owner: only a person confirms this, in their own MCP "
                    "client; otherwise wait for the lease to run out",
                    recovery=EXTERNAL,
                )
            else:
                raise Refusal(
                    "NOT_FOREMAN",
                    f"Session {session} holds the lane until {lease['until']}, and handing a "
                    "live lease over needs the token its holder was given when it took the lane",
                    "Only the holder hands over, with the foremanToken its taking call returned; "
                    "otherwise wait for its lease to run out",
                    recovery=STOP,
                    holder=lease["session"],
                    until=lease["until"],
                )
        state["lane"].pop("foreman")
        state["lane"].pop(PROOF, None)
        # The next session to take the lane supersedes this one.
        state["lane"]["lastForeman"] = lease["session"]
        factory.store.log({"kind": "foreman-handoff", "session": lease["session"]})
        return {"released": lease, **_restore(factory, state, session, to)}


def _restore(
    factory: Factory, state: dict[str, Any], session: str, to: str | None
) -> dict[str, Any]:
    """Inside ``handoff``'s transaction: clear ``to``'s supersession; nothing without ``to``."""
    if to is None:
        return {}
    restored = (state["lane"].get("supersededForemen") or {}).pop(to, None) is not None
    if restored:
        factory.store.log({"kind": "foreman-restored", "session": to, "by": session})
    return {"restored": to if restored else None}
