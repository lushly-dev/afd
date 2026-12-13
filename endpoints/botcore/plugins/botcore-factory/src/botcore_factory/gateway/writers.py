"""Writer tokens: a credential of its own for each cell and session, bound to one branch (#4365).

A writer token is a token in the gateway's store (``tokens.json``) with a scope
``{repo, branch, kind, issuer}`` and an ``expiresAt``, so the one bearer check every call passes
(botcore's ``host_tokens``) knows it. The gateway issues it over a route, unlike the operator's
tokens:

- ``writer-issue`` on the foreman route issues a ``cell`` writer, on the session route a
  ``session`` writer, and on the owner route a ``cell`` writer. Its machine is the one the
  issuer's own actor names (``foreman@<machine>``), never an input, and its actor is
  ``<kind>:<branch>@<machine>``.
- A caller issues for a branch only when it made the branch's live claim, or nobody claims it
  (``NOT_HOLDER``). While a writer is active only its issuer issues again, which replaces it
  (``WRITER_ACTIVE`` for anyone else; its issuer or the owner revokes it). A writer token never
  issues (``WRITER_CANNOT_ISSUE``).
- A writer token's own writes are bound to its branch: ``review-record`` for that branch,
  ``branch-push`` to its queue ref, ``ref-publish`` of an inbox request for it (``WRONG_BRANCH``
  otherwise), and no claims. For a claim-maker check it acts as its issuer.

``writers.required`` (off until the rollout's last step) refuses a review from a cell or session
token that is not a writer. Revoking a writer is the gateway's own cycle (its issuer replaces it,
the lane revokes it when its entry lands or is dropped, the foreman when the cell is parked); the
operator's tokens are revoked only by the operator.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING, Any

from afd import CommandResult, success
from botcore.host_http import current_token
from botcore.host_tokens import TokenRecord, TokenStore

from botcore_factory.gateway.claims import iso, parse_time
from botcore_factory.gateway.retained_scope import require_writable

if TYPE_CHECKING:
    from botcore_factory.gateway.service import Gateway


def _actor() -> dict[str, Any]:
    from botcore_factory.gateway.service import _actor as actor

    return actor()


#: What each issuing route's writer is.
ISSUED_KIND = {"foreman": "cell", "session": "session", "owner": "cell"}
#: The route each kind of writer opens.
WRITER_ROUTE = {"cell": "cell", "session": "session"}


def store(gw: Gateway) -> TokenStore:
    return TokenStore(Path(gw.state.directory) / "tokens.json")


def caller_token() -> TokenRecord | None:
    return current_token()


def _well_formed(record: TokenRecord) -> bool:
    """A writer's scope names all four keys, and its kind is the route its token serves."""
    scope = record.scope or {}
    return (
        all(scope.get(key) for key in ("repo", "branch", "kind", "issuer"))
        and WRITER_ROUTE.get(scope["kind"]) == record.route
    )


def check_scope() -> None:
    """Refuse a call whose token carries a scope that is not a writer's.

    Run before every command: a scope the gateway cannot read is never taken for an
    unscoped token, which would open its whole route.
    """
    from botcore_factory.gateway.service import refuse

    record = caller_token()
    if record is not None and record.scope is not None and not _well_formed(record):
        raise refuse(
            "SCOPE_UNREADABLE",
            f"Token {record.id} carries a scope this gateway does not read as a writer's",
            "Ask its issuer for a new writer with writer-issue; the operator issues other "
            "tokens with factory-gateway-admin, without a scope",
        )


def writer_scope(record: TokenRecord | None = None) -> dict[str, str] | None:
    """The scope of a writer token (the call's own by default), else None.

    For the call's own token a scope that is not a writer's is refused, never read as none.
    """
    if record is None:
        check_scope()
        record = caller_token()
    if record is None or record.scope is None or not _well_formed(record):
        return None
    return record.scope


def check_retained_writer(gw: Gateway) -> None:
    record = caller_token()
    if record and (scope := writer_scope(record)):
        require_writable(gw.state, scope["repo"], scope["branch"], writer=record.id)


def machine_of(actor: str | None) -> str | None:
    head, at, machine = (actor or "").rpartition("@")
    return machine if head and at and machine else None


def issuer_actor(gw: Gateway, scope: dict[str, str]) -> str | None:
    """The actor of the token that issued a writer, for a claim-maker check."""
    issuer = scope.get("issuer")
    return next((r.actor for r in store(gw).list() if r.id == issuer), None)


def writer_of(record: TokenRecord) -> dict[str, Any]:
    """What a review record keeps of the writer that made it."""
    scope = record.scope or {}
    return {
        "id": record.id,
        "kind": scope.get("kind", ""),
        "branch": scope.get("branch", ""),
        "machine": machine_of(record.actor) or "",
    }


def _public(record: TokenRecord) -> dict[str, Any]:
    scope = record.scope or {}
    row = {
        "id": record.id,
        "actor": record.actor,
        "kind": scope.get("kind", ""),
        "branch": scope.get("branch", ""),
        "machine": machine_of(record.actor) or "",
        "issuedAt": record.issued_at,
        "expiresAt": record.expires_at,
    }
    if scope.get("instance"):
        row["instance"] = scope["instance"]
    if record.revoked_at is not None:
        row["revokedAt"] = record.revoked_at
    return row


def _writers(gw: Gateway, repo: str, branch: str | None = None) -> list[TokenRecord]:
    found = []
    for record in store(gw).list():
        scope = writer_scope(record)
        if scope is None or scope.get("repo") != repo:
            continue
        if branch is None or scope.get("branch") == branch:
            found.append(record)
    return found


def _replaces(gw: Gateway, kind: str, theirs: str | None, instance: str | None) -> bool:
    """Whether a caller of ``instance`` replaces its issuer's active writer of ``theirs`` (#4829).

    One machine's sessions share its token, so the instance tells them apart: the same instance
    replaces its own writer. A writer with no instance (issued before instances, or by an older
    client) is replaced by its issuer only while ``writers.required`` is off, as before, so a
    worktree whose earlier writer named none is not locked out during the rollout. With it on,
    only the same instance replaces, and a missing one never does. A foreman's cell writers name
    no instance, and the foreman replaces its own (cell-attach again)."""
    if kind != "session":
        return theirs == instance
    if theirs is not None:
        return theirs == instance
    return not gw.config.writers.required


def refuse_writer(gw: Gateway, what: str) -> None:
    """Refuse a writer token a command writers do not open (claims, ``writer-*``)."""
    from botcore_factory.gateway.service import refuse

    if writer_scope() is not None:
        raise refuse(
            "WRITER_CANNOT_ISSUE" if what.startswith("writer") else "FORBIDDEN",
            f"A writer token cannot call {what}",
            "Call it with the token that issued this writer (the foreman's, or the "
            "session's own machine token)",
        )


def _claim_holders(gw: Gateway, repo: str, branch: str) -> set[str]:
    """The actors that made a live claim held by ``branch`` in ``repo``."""
    from botcore_factory.gateway import claim_makers

    now = gw.now()
    actors = set()
    prefix = f"{repo}#"
    for issue_key, rows in gw.state.get(claim_makers.KEY, {}).items():
        if not issue_key.startswith(prefix) or not isinstance(rows, dict):
            continue
        for holder_key, row in rows.items():
            held_by = holder_key.split("\n", 1)[0]
            until = parse_time(row.get("leaseUntil")) if isinstance(row, dict) else None
            if held_by == branch and until is not None and until > now:
                actors.add(str(row.get("actor") or ""))
    return actors


def writer_issue(
    gw: Gateway, repo: str, branch: str, instance: str | None = None
) -> CommandResult[Any]:
    from botcore_factory.gateway.secrets import ref_is_well_formed
    from botcore_factory.gateway.service import QUEUE_PREFIX, refuse

    gw.repo(repo)
    gw.text(branch=branch)
    refuse_writer(gw, "writer-issue")
    caller = caller_token()
    actor = caller.actor if caller is not None else str(_actor().get("id") or "")
    if not ref_is_well_formed(QUEUE_PREFIX + branch):
        raise refuse(
            "VALIDATION_ERROR",
            f"{branch!r} is not a branch name git accepts",
            "Pass the branch the writer will push and review, as git names it",
        )
    machine = machine_of(actor)
    if machine is None:
        raise refuse(
            "MACHINE_UNNAMED",
            f"The token calling ({actor or gw.route}) names no machine, and a writer's machine "
            "is its issuer's",
            "Ask the operator to issue this caller's token again with an actor that names its "
            "machine (foreman@<machine>, session@<machine>)",
        )
    require_writable(gw.state, repo, branch)
    holders = _claim_holders(gw, repo, branch)
    if holders and actor not in holders and gw.route != "owner":
        raise refuse(
            "NOT_HOLDER",
            f"{branch} is held by a claim another token made ({', '.join(sorted(holders))})",
            "Issue a writer only for a branch whose claim you made; the foreman issues a cell's",
        )
    kind = ISSUED_KIND[gw.route]
    issuer = caller.id if caller is not None else actor
    active = [record for record in _writers(gw, repo, branch) if record.active]
    replaced = None
    for record in active:
        theirs = (record.scope or {}).get("instance")
        if (record.scope or {}).get("issuer") != issuer:
            raise refuse(
                "WRITER_ACTIVE",
                f"{branch} already has an active writer ({record.actor}, {record.id}) that "
                "another token issued",
                f"Its issuer or the owner revokes it with writer-revoke {record.id}, or wait "
                f"until it lapses at {record.expires_at}",
                writer=record.id,
                instance=theirs or "",
            )
        if not _replaces(gw, kind, theirs, instance):
            raise refuse(
                "WRITER_ACTIVE",
                f"{branch} already has an active writer ({record.actor}, {record.id}) that "
                f"another session on this machine holds (instance {theirs or 'none'})",
                "Two sessions are working on one branch: stop this one, or, if the other is "
                f"gone, revoke its writer with writer-revoke {record.id} and issue again; it "
                f"lapses at {record.expires_at}",
                writer=record.id,
                instance=theirs or "",
            )
    gw.spend("writer-issue")
    tokens = store(gw)
    for record in active:  # The caller's own: replaced, so one writer stays active.
        tokens.revoke(record.id)
        replaced = record.id
    # Wall-clock time, as the token store checks expiry on every call.
    expires = iso(datetime.now(UTC) + timedelta(hours=gw.config.writers.lease_hours))
    record, secret = tokens.issue(
        WRITER_ROUTE[kind],
        "agent",
        f"{kind}:{branch}@{machine}",
        f"writer for {branch}",
        scope={
            "repo": repo,
            "branch": branch,
            "kind": kind,
            "issuer": issuer,
            **({"instance": instance} if instance else {}),
        },
        expires_at=expires,
    )
    data = {**_public(record), "token": secret}
    if replaced is not None:
        data["replaced"] = replaced
    return success(
        data,
        reasoning=f"Issued {record.actor} ({record.id}) until {expires}"
        + (f", replacing {replaced}" if replaced else ""),
    )


def writer_revoke(gw: Gateway, writer_id: str) -> CommandResult[Any]:
    from botcore_factory.gateway.service import refuse

    refuse_writer(gw, "writer-revoke")
    tokens = store(gw)
    record = next((r for r in tokens.list() if r.id == writer_id), None)
    if record is None or writer_scope(record) is None:
        raise refuse(
            "NOT_FOUND",
            f"No writer token {writer_id}",
            "List writers with writer-list; the operator's own tokens are revoked only with "
            "factory-gateway-admin",
        )
    if gw.route not in ("lane", "owner"):  # They revoke writers of a repo no longer served.
        gw.repo((record.scope or {}).get("repo", ""))
    caller = caller_token()
    mine = caller.id if caller is not None else str(_actor().get("id") or "")
    if gw.route in ("foreman", "session") and (record.scope or {}).get("issuer") != mine:
        raise refuse(
            "NOT_YOURS",
            f"Writer {writer_id} was issued by another token",
            "Its issuer, the lane or the owner revokes it",
        )
    if not record.active:
        return success(
            {
                "id": record.id,
                "revokedAt": record.revoked_at or record.expires_at,
                "changed": False,
            },
            reasoning=f"Writer {writer_id} was already revoked or had lapsed",
        )
    scope = record.scope or {}
    require_writable(gw.state, scope.get("repo", ""), scope.get("branch", ""), writer=writer_id)
    gw.spend("writer-revoke")
    revoked = tokens.revoke(writer_id)
    at = revoked.revoked_at if revoked is not None else iso(gw.now())
    return success(
        {"id": writer_id, "revokedAt": at, "changed": True},
        reasoning=f"Revoked writer {writer_id} ({record.actor})",
    )


def writer_list(gw: Gateway, repo: str, branch: str | None = None) -> CommandResult[Any]:
    """The writers of ``repo`` (of ``branch``), never a token. A session sees only the writers
    it issued, so it learns no other machine's cells."""
    gw.repo(repo)
    found = _writers(gw, repo, branch)
    if gw.route == "session":
        caller = caller_token()
        mine = caller.id if caller is not None else str(_actor().get("id") or "")
        found = [r for r in found if (r.scope or {}).get("issuer") == mine]
    rows = [_public(r) for r in found]
    active = sum(1 for r in found if r.active)
    return success({"writers": rows}, reasoning=f"{len(rows)} writer(s), {active} active")


def check_review(gw: Gateway, repo: str, branch: str, existing: dict[str, Any] | None) -> None:
    """Refuse a review the caller's token may not record (``review-record``)."""
    from botcore_factory.gateway.service import refuse

    scope = writer_scope()
    if scope is not None and (scope.get("repo") != repo or scope.get("branch") != branch):
        raise refuse(
            "WRONG_BRANCH",
            f"This writer is bound to {scope.get('branch')} in {scope.get('repo')}, not "
            f"{branch} in {repo}",
            "Record the review of the branch this writer was issued for",
        )
    if scope is None and gw.route in WRITER_ROUTE and gw.config.writers.required:
        raise refuse(
            "WRITER_REQUIRED",
            "Reviews are recorded with a writer token bound to their branch",
            "A cell asks its foreman to attach it (cell-attach issues its writer); a session "
            "issues its own with writer-issue",
        )
    theirs = (existing or {}).get("writer")
    if (
        gw.route != "owner"
        and isinstance(theirs, dict)
        and (scope is None or theirs.get("branch") != scope.get("branch"))
    ):
        raise refuse(
            "RECORD_NOT_YOURS",
            f"This head's review was recorded by the writer of {theirs.get('branch')}",
            "Only a writer of that branch records it again. If this head is your branch's "
            "too, commit on it and review the new head, which has no record yet",
        )


def check_push(gw: Gateway, repo: str, ref: str) -> None:
    """Bind a writer's ``branch-push`` to its own queue ref."""
    from botcore_factory.gateway.service import QUEUE_PREFIX, refuse

    scope = writer_scope()
    if scope is not None and (
        scope.get("repo") != repo or ref != QUEUE_PREFIX + str(scope.get("branch"))
    ):
        raise refuse(
            "WRONG_BRANCH",
            f"This writer pushes only {QUEUE_PREFIX}{scope.get('branch')} in {scope.get('repo')}",
            "Push your own branch's queue ref",
            ref=ref,
        )
    if scope is None and ref.startswith(QUEUE_PREFIX):
        _require_session_writer(gw, "pushed to the merge lane's queue")


def check_inbox(gw: Gateway, repo: str, request: dict[str, Any]) -> None:
    """Bind a writer's inbox request to its own branch (``ref-publish``)."""
    from botcore_factory.gateway.service import refuse

    require_writable(
        gw.state,
        repo,
        request.get("branch") or "",
        head=request.get("head"),
        issues=request.get("issues", []),
    )
    scope = writer_scope()
    if scope is not None and (
        scope.get("repo") != repo or request.get("branch") != scope["branch"]
    ):
        raise refuse(
            "WRONG_BRANCH",
            f"This writer hands over only {scope.get('branch')} in {scope.get('repo')}",
            "Publish the inbox request of your own branch",
        )
    if scope is None:
        _require_session_writer(gw, "handed over to the merge lane")


def _require_session_writer(gw: Gateway, what: str) -> None:
    """With ``writers.required``, a session's queue push or inbox hand-off is made with its own
    writer, so a second session cannot replace the first one's queued head (#4829)."""
    from botcore_factory.gateway.service import refuse

    if gw.route == "session" and gw.config.writers.required:
        raise refuse(
            "WRITER_REQUIRED",
            f"A session's branch is {what} with a writer token bound to that branch",
            "Issue your own with writer-issue (factory-cell does so at its first queue push or "
            "hand-off) and push or hand over with it",
        )


def check_ref(gw: Gateway) -> None:
    """A writer publishes only inbox requests (``ref-publish`` of any other ref) and deletes
    no ref (``ref-delete``)."""
    from botcore_factory.gateway.service import refuse

    if writer_scope() is not None:
        raise refuse(
            "WRONG_BRANCH",
            "A writer token publishes only its own branch's inbox request, and deletes no ref",
            "Publish refs/factory/inbox/<id> with request.json for your branch; the issuing "
            "token deletes refs",
        )


def check_holder(gw: Gateway, repo: str, holder: dict[str, Any]) -> None:
    """Bind a writer's ``evidence-publish`` to a claim its own branch holds."""
    from botcore_factory.gateway.service import refuse

    scope = writer_scope()
    if scope is not None and (scope.get("repo") != repo or holder.get("branch") != scope["branch"]):
        raise refuse(
            "WRONG_BRANCH",
            f"This writer publishes evidence only for {scope.get('branch')} in "
            f"{scope.get('repo')}, not for {holder.get('branch')}",
            "Publish the captures of an issue your own branch holds",
        )
