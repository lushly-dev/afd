"""Pre-start issue reservations and authoritative admission verification (#4976).

An authorized caller (``foreman``, ``session`` or ``owner`` — never a branch-scoped writer token)
can atomically reserve one open repository issue for an exact scope before starting work. The
reservation lives only in the gateway's own state (``state.json`` under ``reservations``) and
NEVER writes to GitHub: it never claims the issue, sets ``status:in-progress``, creates a lane
entry, or launches work.

Each active reservation issues an HMAC-SHA256 authenticated receipt signed with a persistent
service-private key (``<data_dir>/reservation.key``). The receipt binds repository, issue number,
exact scope, authenticated holder, monotonic generation and expiry.

- ``issue-reserve`` runs atomically under ``state.lock``: two simultaneous contenders yield one
  winner; an identical retry (same authenticated holder and exact scope while active) returns the
  same reservation and receipt without extending its lifetime; conflicting active ownership or
  existing admission holds (closed, ``status:parked``, unaccepted outside-author, live claim,
  ``status:in-progress``, assignees, open/merged closing PR, uncertain or stale ownership evidence)
  refuse.
- ``issue-reservation-get`` reads the current reservation and live GitHub ownership authoritatively
  (bypassing repository scan caches) without exposing the signed receipt.
- ``issue-reservation-verify`` authenticates the receipt and rejects tampered/forged receipts,
  mismatched repo/number/scope/holder (including a ``proposal`` receipt presented for
  ``implementation``), revoked holder tokens, stale generations (including after expiry and
  reacquisition or release, re-checked under ``state.lock`` after live GitHub reads), expired
  receipts, changed ownership (including intervening claim-and-release cycles), conflicting active
  ownership, and stale or unavailable ownership evidence.
- ``issue-reservation-release`` explicitly clears an active reservation while preserving the
  monotonic generation counter so previously issued receipts stay stale.
"""

from __future__ import annotations

import errno
import hashlib
import hmac
import json
import os
import secrets
import stat
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING, Any

from afd import CommandResult, success

from botcore_factory.gateway import claims as claim_rules
from botcore_factory.gateway import owner_holds, writers
from botcore_factory.gateway.admission import (
    build_admission_proof,
    epoch_ns,
    iso_lossless,
    parse_time_ns,
    valid_membership,
    validate_challenge,
)
from botcore_factory.gateway.claims import IN_PROGRESS, Claim, Release, iso
from botcore_factory.gateway.intake import read_trust, unaccepted
from botcore_factory.gateway.retained_scope import require_writable
from botcore_factory.labels import PARKED

if TYPE_CHECKING:
    from botcore_factory.gateway.service import Gateway

STATE_KEY = "reservations"
KEY_FILE = "reservation.key"
RECEIPT_VERSION = 1
#: Allowed forward clock skew when checking an upstream ``observedAt`` timestamp.
MAX_CLOCK_SKEW_SECONDS = 5


def _issue_key(repo: str, number: int) -> str:
    return f"{repo}#{number}"


def _time_or_none(raw: Any) -> datetime | None:
    """Parse an ISO 8601 timestamp requiring an explicit timezone; return None on any bad value."""
    if not isinstance(raw, str) or not raw:
        return None
    try:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return None
    return parsed.astimezone(UTC)


def _authenticated_holder(gw: Gateway) -> dict[str, Any]:
    """Derive the authenticated holder strictly from the verified token or call actor."""
    from botcore_factory.gateway.service import _actor, refuse

    caller = writers.caller_token()
    if caller is not None:
        actor = caller.actor
        token_id = caller.id
    else:
        actor = str(_actor().get("id") or "")
        token_id = ""
    if not actor:
        raise refuse(
            "HOLDER_UNAUTHENTICATED",
            "This call carries no authenticated caller identity",
            "Call through an authenticated gateway route token",
        )
    holder: dict[str, Any] = {"actor": actor, "route": gw.route}
    if token_id:
        holder["tokenId"] = token_id
    return holder


def _verify_holder_token_active(gw: Gateway, holder: dict[str, Any]) -> None:
    """Ensure a token-bound holder's token is still active in the gateway token store."""
    from botcore_factory.gateway.service import refuse

    token_id = holder.get("tokenId")
    if not token_id:
        return
    record = next((r for r in writers.store(gw).list() if r.id == token_id), None)
    if (
        record is None
        or not record.active
        or record.actor != holder.get("actor")
        or record.route != holder.get("route")
        or writers.writer_scope(record) is not None
    ):
        raise refuse(
            "HOLDER_REVOKED",
            f"Holder token {token_id} for {holder.get('actor')} is no longer active",
            "Re-authenticate with an active token and acquire a fresh reservation",
            tokenId=token_id,
            actor=holder.get("actor"),
        )


def _effective_max_age(gw: Gateway, requested: int | None) -> int:
    """Callers may only tighten the configured evidence-age ceiling, never relax it."""
    from botcore_factory.gateway.service import refuse

    configured = gw.config.reservations.max_evidence_age_seconds
    if requested is None:
        return configured
    if requested > configured:
        raise refuse(
            "VALIDATION_ERROR",
            f"max_evidence_age_seconds {requested} exceeds the configured ceiling of "
            f"{configured} seconds",
            f"Pass max_evidence_age_seconds between 1 and {configured}, or omit it to use "
            f"the configured ceiling ({configured}s)",
            maxEvidenceAgeSeconds=configured,
        )
    return requested


def _read_private_key_bytes(path: Path) -> bytes | None:
    """Read ``path`` from one open descriptor refusing symlinks and non-owner permissions."""
    from botcore_factory.gateway.service import refuse

    if os.name == "nt":
        from botcore._windows_security import open_private

        try:
            fd = open_private(path)
        except FileNotFoundError:
            return None
        except PermissionError as exc:
            raise refuse(
                "RESERVATION_KEY_UNUSABLE",
                f"The reservation signing key is not private ({exc})",
                "Grant reservation.key only to the gateway user, SYSTEM and Administrators, "
                "and make it a regular file",
            ) from None
        with os.fdopen(fd, "rb") as handle:
            return handle.read()

    flags = os.O_RDONLY | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags)
    except FileNotFoundError:
        return None
    except OSError as exc:
        if exc.errno == getattr(errno, "ELOOP", None):
            raise refuse(
                "RESERVATION_KEY_UNUSABLE",
                "The reservation signing key path is a symbolic link",
                "Remove the symlink and let the gateway manage reservation.key as a regular file",
            ) from None
        raise
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise refuse(
                "RESERVATION_KEY_UNUSABLE",
                "The reservation signing key is not a regular file",
                "Remove reservation.key and let the gateway recreate it as a regular 0600 file",
            )
        if info.st_mode & (stat.S_IRWXG | stat.S_IRWXO):
            raise refuse(
                "RESERVATION_KEY_UNUSABLE",
                "The reservation signing key is readable by group or others",
                "Run chmod 600 on reservation.key so only the gateway service user can read it",
            )
        if hasattr(os, "getuid") and info.st_uid != os.getuid():
            raise refuse(
                "RESERVATION_KEY_UNUSABLE",
                "The reservation signing key belongs to another user",
                "Change ownership of reservation.key to the gateway service user",
            )
        with os.fdopen(fd, "rb") as handle:
            fd = -1
            return handle.read()
    finally:
        if fd >= 0:
            os.close(fd)


def _create_private_key_file(path: Path) -> None:
    """Atomically create ``path`` with 32 random bytes and owner-only permissions."""
    from botcore_factory.gateway.service import refuse

    raw = secrets.token_bytes(32)
    if os.name == "nt":
        from botcore._windows_security import open_private

        try:
            fd = open_private(path, create=True)
        except FileExistsError:
            return
        except PermissionError as exc:
            raise refuse(
                "RESERVATION_KEY_UNUSABLE",
                f"Cannot create private reservation signing key ({exc})",
                "Ensure the gateway data directory is private to the gateway user, SYSTEM "
                "and Administrators",
            ) from None
        try:
            os.write(fd, raw)
            os.fsync(fd)
        finally:
            os.close(fd)
        return

    if path.exists() or path.is_symlink():
        return
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags, 0o600)
    except FileExistsError:
        return
    try:
        os.write(fd, raw)
        if hasattr(os, "fchmod"):
            os.fchmod(fd, 0o600)
        os.fsync(fd)
    finally:
        os.close(fd)


def _signing_key(gw: Gateway, *, create: bool = True) -> bytes | None:
    """Load (and when ``create=True``, atomically create) the persistent HMAC-SHA256 key."""
    from botcore_factory.gateway.service import refuse

    with gw.state.lock:
        path = Path(gw.state.directory) / KEY_FILE
        if create:
            gw.state.directory.mkdir(parents=True, exist_ok=True)
            _create_private_key_file(path)
        data = _read_private_key_bytes(path)
        if data is None:
            return None
        if len(data) < 32:
            raise refuse(
                "RESERVATION_KEY_UNUSABLE",
                "The reservation signing key is shorter than 32 bytes",
                "Replace reservation.key with at least 32 random bytes or remove it to regenerate",
            )
        return data


def _receipt_payload(record: dict[str, Any]) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "version": RECEIPT_VERSION,
        "id": record["id"],
        "repo": record["repo"],
        "number": record["number"],
        "scope": record["scope"],
        "holder": record["holder"],
        "generation": record["generation"],
        "issuedAt": record["issuedAt"],
        "expiresAt": record["expiresAt"],
    }
    if record.get("revision") is not None:
        payload["revision"] = record["revision"]
    if record.get("membership") is not None:
        payload["membership"] = record["membership"]
    return payload


def _sign_payload(key: bytes, payload: dict[str, Any]) -> str:
    body = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hmac.new(key, body, hashlib.sha256).hexdigest()


def _make_receipt(gw: Gateway, record: dict[str, Any]) -> dict[str, Any]:
    key = _signing_key(gw, create=True)
    assert key is not None
    payload = _receipt_payload(record)
    return {**payload, "signature": _sign_payload(key, payload)}


def _normalize_receipt(receipt: dict[str, Any]) -> dict[str, Any]:
    """Normalize a validated receipt dict (stripping unset optional fields)."""
    holder = dict(receipt["holder"])
    if holder.get("tokenId") is None:
        holder.pop("tokenId", None)
    normalized: dict[str, Any] = {
        "version": receipt["version"],
        "id": receipt["id"],
        "repo": receipt["repo"],
        "number": receipt["number"],
        "scope": receipt["scope"],
        "holder": holder,
        "generation": receipt["generation"],
        "issuedAt": receipt["issuedAt"],
        "expiresAt": receipt["expiresAt"],
        "signature": receipt["signature"],
    }
    if receipt.get("revision") is not None:
        normalized["revision"] = receipt["revision"]
    if receipt.get("membership") is not None:
        normalized["membership"] = receipt["membership"]
    return normalized


def _verify_receipt_signature(gw: Gateway, receipt: dict[str, Any]) -> bytes:
    from botcore_factory.gateway.service import refuse

    key = _signing_key(gw, create=False)
    if key is None:
        raise refuse(
            "RECEIPT_INVALID",
            "No reservation signing key exists on this gateway; the receipt cannot be authentic",
            "Acquire a reservation with issue-reserve before verifying at admission",
        )
    payload = _receipt_payload(receipt)
    expected = _sign_payload(key, payload)
    presented = str(receipt.get("signature") or "")
    if not hmac.compare_digest(expected, presented):
        raise refuse(
            "RECEIPT_INVALID",
            "Reservation receipt signature is invalid or does not match its fields",
            "Pass the exact unmodified receipt returned by issue-reserve",
        )
    if parse_time_ns(receipt["issuedAt"]) is None or parse_time_ns(receipt["expiresAt"]) is None:
        raise refuse(
            "RECEIPT_INVALID",
            "Reservation receipt carries an unreadable timestamp",
            "Acquire a fresh reservation with issue-reserve",
        )
    return key


def _public_reservation(record: dict[str, Any], now: datetime) -> dict[str, Any]:
    expires_ns = parse_time_ns(record.get("expiresAt"))
    active = expires_ns is not None and expires_ns > epoch_ns(now)
    pub: dict[str, Any] = {
        "id": record["id"],
        "repo": record["repo"],
        "number": record["number"],
        "scope": record["scope"],
        "holder": dict(record["holder"]),
        "generation": record["generation"],
        "issuedAt": record["issuedAt"],
        "expiresAt": record["expiresAt"],
        "active": active,
    }
    if record.get("revision") is not None:
        pub["revision"] = record["revision"]
    if record.get("membership") is not None:
        pub["membership"] = record["membership"]
    return pub


def _is_active(record: dict[str, Any] | None, now: datetime) -> bool:
    if not isinstance(record, dict):
        return False
    expires_ns = parse_time_ns(record.get("expiresAt"))
    return expires_ns is not None and expires_ns > epoch_ns(now)


def _check_freshness(  # noqa: PLR0913 - structured freshness inputs
    issue: dict[str, Any],
    read_started: datetime,
    decision_now: datetime,
    max_age: int,
    uncertainties: list[dict[str, Any]],
    *,
    strict_clock: bool = False,
) -> None:
    """Verify freshness of both upstream ``observedAt`` and elapsed live read time losslessly."""
    raw_observed = issue.get("observedAt")
    decision_ns = epoch_ns(decision_now)
    read_started_ns = epoch_ns(read_started)
    oldest_ns = read_started_ns
    if raw_observed is not None:
        observed_ns = parse_time_ns(raw_observed)
        if observed_ns is None:
            uncertainties.append(
                {
                    "kind": "stale-evidence",
                    "reason": (
                        "observedAt is not a valid RFC3339 timestamp with at most nanosecond "
                        "precision"
                    ),
                    "observedAt": raw_observed,
                }
            )
            return
        future_limit_ns = 0 if strict_clock else MAX_CLOCK_SKEW_SECONDS * 1_000_000_000
        if observed_ns - decision_ns > future_limit_ns:
            uncertainties.append(
                {
                    "kind": "stale-evidence",
                    "reason": "ownership evidence timestamp is in the future",
                    "observedAt": raw_observed,
                }
            )
            return
        oldest_ns = min(observed_ns, read_started_ns)
    elapsed_ns = decision_ns - oldest_ns
    if elapsed_ns > max_age * 1_000_000_000:
        age = elapsed_ns / 1_000_000_000
        uncertainties.append(
            {
                "kind": "stale-evidence",
                "reason": f"ownership evidence is {int(age)}s old (max {max_age}s)",
                "ageSeconds": round(age, 3),
                "maxAgeSeconds": max_age,
                "observedAt": raw_observed
                if isinstance(raw_observed, str)
                else iso_lossless(read_started),
            }
        )


def _str_list(
    issue: dict[str, Any], key: str, kind: str, uncertainties: list[dict[str, Any]]
) -> list[str]:
    raw = issue.get(key, [])
    if not isinstance(raw, list) or not all(isinstance(item, str) for item in raw):
        uncertainties.append({"kind": kind})
        return []
    return sorted(raw)


def _inspect_closing_prs(
    gw: Gateway,
    repo: str,
    issue: dict[str, Any],
    conflicts: list[dict[str, Any]],
    uncertainties: list[dict[str, Any]],
) -> tuple[list[int], list[int]]:
    open_prs: list[int] = []
    merged_prs: list[int] = []
    if "closedBy" not in issue:
        uncertainties.append({"kind": "missing-closed-by"})
        return open_prs, merged_prs
    raw_closed_by = issue["closedBy"]
    if not isinstance(raw_closed_by, list):
        uncertainties.append({"kind": "invalid-closed-by"})
        return open_prs, merged_prs
    for pr_num in raw_closed_by:
        if type(pr_num) is not int or pr_num < 1:
            uncertainties.append({"kind": "linked-pr-unreadable", "pr": pr_num})
            continue
        pull = gw.github.pull(repo, pr_num)
        if pull is None:
            uncertainties.append({"kind": "linked-pr-unreadable", "pr": pr_num})
            continue
        pstate = gw.pull_state(pull)
        if pstate == "open":
            open_prs.append(pr_num)
            conflicts.append({"kind": "open-pr", "pr": pr_num})
        elif pstate == "merged":
            merged_prs.append(pr_num)
            conflicts.append({"kind": "merged-pr", "pr": pr_num})
    return sorted(open_prs), sorted(merged_prs)


def _claim_marker_fingerprint(
    standing: list[Claim],
    releases_by_holder: dict[tuple[str, str], Release],
    last_release: Release | None,
) -> dict[str, Any] | None:
    """Fingerprint of the newest authoritative claim or release marker on the issue."""
    events: list[tuple[tuple[datetime, int], dict[str, Any]]] = []
    for claim in standing:
        events.append(
            (
                (claim.at, claim.order),
                {
                    "kind": "claim",
                    "branch": claim.branch,
                    "machine": claim.machine,
                    "at": iso(claim.at),
                    "order": claim.order,
                },
            )
        )
    all_releases = list(releases_by_holder.values())
    if last_release is not None and last_release not in all_releases:
        all_releases.append(last_release)
    for rel in all_releases:
        events.append(
            (
                (rel.at, rel.order),
                {
                    "kind": "release",
                    "branch": rel.branch,
                    "machine": rel.machine,
                    "at": iso(rel.at),
                    "order": rel.order,
                },
            )
        )
    if not events:
        return None
    return max(events, key=lambda item: item[0])[1]


def _inspect_ownership(
    gw: Gateway,
    repo: str,
    number: int,
    *,
    max_evidence_age_seconds: int | None = None,
    strict_clock: bool = False,
) -> tuple[dict[str, Any], dict[str, Any], Any, dict[str, Any] | None, datetime, int]:
    """Read live GitHub ownership and admission gates authoritatively (never from scan cache)."""
    max_age = _effective_max_age(gw, max_evidence_age_seconds)
    read_started = gw.now()
    issue = gw.issue_or_refuse(repo, number)
    uncertainties: list[dict[str, Any]] = []
    conflicts: list[dict[str, Any]] = []

    issue_state = issue.get("state")
    if issue_state not in ("open", "closed"):
        uncertainties.append({"kind": "invalid-state", "state": issue_state})
    if issue.get("commentsTruncated") is True:
        uncertainties.append({"kind": "truncated-comments"})
    if issue.get("closedByTruncated") is True:
        uncertainties.append({"kind": "truncated-closed-by"})

    labels = _str_list(issue, "labels", "invalid-labels", uncertainties)
    assignees = _str_list(issue, "assignees", "invalid-assignees", uncertainties)

    raw_comments = issue.get("comments", [])
    if not isinstance(raw_comments, list):
        uncertainties.append({"kind": "invalid-comments"})
        comments: list[dict[str, Any]] = []
    else:
        comments = raw_comments

    open_prs, merged_prs = _inspect_closing_prs(gw, repo, issue, conflicts, uncertainties)
    trust = read_trust(gw.github, gw.config, repo)

    # Evaluate claims and freshness against decision time after all live GitHub reads complete.
    decision_now = gw.now()
    _check_freshness(
        issue, read_started, decision_now, max_age, uncertainties, strict_clock=strict_clock
    )

    standing, releases_by_holder, last_release = claim_rules.read_claims(
        number,
        comments,
        gw.config,
        decision_now,
        closed_at=claim_rules.reopened_close_at(issue),
        void=claim_rules.void(gw.state),
    )
    claim_marker = _claim_marker_fingerprint(standing, releases_by_holder, last_release)
    live_claims = [c for c in standing if not c.stale(decision_now)]
    for claim in live_claims:
        conflicts.append(
            {
                "kind": "claim",
                "holder": claim.holder(),
                "leaseUntil": iso(claim.lease_until),
            }
        )
    if IN_PROGRESS in labels:
        conflicts.append({"kind": "in-progress-label", "label": IN_PROGRESS})
    if assignees:
        conflicts.append({"kind": "assigned", "assignees": assignees})

    parked = PARKED in labels
    outside = unaccepted(issue, trust)
    status_labels = [lbl for lbl in labels if lbl.startswith("status:")]
    authoritative = not uncertainties
    clear = (
        authoritative and issue_state == "open" and not parked and outside is None and not conflicts
    )
    raw_observed = issue.get("observedAt")
    ownership: dict[str, Any] = {
        "authoritative": authoritative,
        "observedAt": raw_observed if isinstance(raw_observed, str) else iso_lossless(read_started),
        "issueState": issue_state,
        "parked": parked,
        "unacceptedOutside": outside is not None,
        "assignees": assignees,
        "labels": labels,
        "statusLabels": status_labels,
        "liveClaims": [
            {"holder": c.holder(), "leaseUntil": iso(c.lease_until)} for c in live_claims
        ],
        "openLinkedPrs": open_prs,
        "mergedLinkedPrs": merged_prs,
        "conflicts": conflicts,
        "uncertainties": uncertainties,
        "clear": clear,
    }
    if outside is not None:
        ownership["outsideReason"] = outside
    return ownership, issue, trust, claim_marker, read_started, max_age


def _enforce_ownership(  # noqa: PLR0913 - structured ownership enforcement inputs
    ownership: dict[str, Any],
    issue: dict[str, Any],
    trust: Any,
    *,
    number: int,
    done: str,
    claim_marker: dict[str, Any] | None = None,
    snapshot: dict[str, Any] | None = None,
) -> None:
    """Refuse admission or reservation when ownership evidence is uncertain, stale, ineligible,
    conflicting, or changed since reservation."""
    from botcore_factory.gateway.service import refuse

    uncertainties = ownership["uncertainties"]
    if uncertainties:
        stale = [u for u in uncertainties if u.get("kind") == "stale-evidence"]
        if stale:
            raise refuse(
                "OWNERSHIP_EVIDENCE_STALE",
                f"Ownership evidence for issue {number} is stale; nothing was {done}",
                "Re-read live ownership from GitHub and retry once fresh evidence is available",
                number=number,
                uncertainties=uncertainties,
            )
        raise refuse(
            "OWNERSHIP_UNCERTAIN",
            f"Ownership evidence for issue {number} is incomplete or unreadable; "
            f"nothing was {done}",
            "Resolve the incomplete GitHub evidence (truncated comments/closing PRs or unreadable "
            "linked pull requests) before admitting work",
            number=number,
            uncertainties=uncertainties,
        )
    if ownership["issueState"] != "open":
        raise refuse(
            "ISSUE_CLOSED",
            f"Issue {number} is closed; nothing was {done}",
            "Call issue-get to check the issue's state and choose an open issue",
            number=number,
        )
    owner_holds.parked_or_refuse(issue, done=done)
    owner_holds.outside_or_refuse(issue, trust, done=done)
    if ownership["conflicts"]:
        kinds = ", ".join(sorted({str(c["kind"]) for c in ownership["conflicts"]}))
        raise refuse(
            "OWNERSHIP_CONFLICT",
            f"Issue {number} has conflicting active ownership ({kinds}); nothing was {done}",
            "Call issue-reservation-get or claim-list to inspect active ownership "
            "before proceeding",
            number=number,
            conflicts=ownership["conflicts"],
        )
    if snapshot is not None:
        reserved_assignees = snapshot.get("assignees")
        if reserved_assignees is not None and ownership["assignees"] != reserved_assignees:
            raise refuse(
                "OWNERSHIP_CHANGED",
                f"Issue {number} assignees changed since reservation; nothing was {done}",
                "Inspect the issue with issue-reservation-get and acquire a fresh reservation "
                "if the new assignment is expected",
                number=number,
                field="assignees",
                reserved=reserved_assignees,
                current=ownership["assignees"],
            )
        reserved_status = snapshot.get("statusLabels")
        if reserved_status is not None and ownership["statusLabels"] != reserved_status:
            raise refuse(
                "OWNERSHIP_CHANGED",
                f"Issue {number} status labels changed since reservation; nothing was {done}",
                "Inspect the issue with issue-reservation-get and acquire a fresh reservation "
                "if the new status is expected",
                number=number,
                field="statusLabels",
                reserved=reserved_status,
                current=ownership["statusLabels"],
            )
        if "claimMarker" in snapshot and claim_marker != snapshot.get("claimMarker"):
            raise refuse(
                "OWNERSHIP_CHANGED",
                f"Issue {number} had an intervening claim or release since reservation; "
                f"nothing was {done}",
                "Inspect the issue with issue-reservation-get and acquire a fresh reservation "
                "if the issue is clear again",
                number=number,
                field="claimHistory",
                reserved=snapshot.get("claimMarker"),
                current=claim_marker,
            )
        if "lastClosedAt" in snapshot and issue.get("lastClosedAt") != snapshot.get("lastClosedAt"):
            raise refuse(
                "OWNERSHIP_CHANGED",
                f"Issue {number} was closed and reopened since reservation; nothing was {done}",
                "Inspect the issue with issue-reservation-get and acquire a fresh reservation "
                "if the reopened issue should be worked",
                number=number,
                field="lastClosedAt",
                reserved=snapshot.get("lastClosedAt"),
                current=issue.get("lastClosedAt"),
            )


def _validate_active_slot(
    gw: Gateway, repo: str, number: int, normalized: dict[str, Any], now: datetime
) -> dict[str, Any]:
    """Validate that ``normalized`` matches the authoritative, non-expired slot in ``gw.state``."""
    from botcore_factory.gateway import claim_commit
    from botcore_factory.gateway.service import refuse

    with gw.state.lock:
        claim_commit.clear_pending(gw, repo, {number})
        slot = dict(gw.state.get(STATE_KEY, {}).get(_issue_key(repo, number)) or {})
    if not slot:
        raise refuse(
            "RESERVATION_NOT_FOUND",
            f"No reservation exists for {repo}#{number}",
            "Acquire a reservation with issue-reserve before admission",
            number=number,
        )
    current_gen = int(slot.get("generation") or 0)
    active = slot.get("active")
    if normalized["generation"] != current_gen or not isinstance(active, dict):
        raise refuse(
            "RESERVATION_STALE",
            f"Receipt generation {normalized['generation']} is stale "
            f"(current generation {current_gen}, "
            f"{'released' if active is None else 'superseded'})",
            "Call issue-reservation-get and acquire a fresh reservation if the issue is free",
            number=number,
            receiptGeneration=normalized["generation"],
            currentGeneration=current_gen,
        )
    if active.get("id") != normalized["id"] or active.get("generation") != normalized["generation"]:
        raise refuse(
            "RESERVATION_STALE",
            f"Receipt {normalized['id']} does not match the active reservation on {repo}#{number}",
            "Call issue-reservation-get and acquire a fresh reservation if the issue is free",
            number=number,
            receiptGeneration=normalized["generation"],
            currentGeneration=current_gen,
        )
    for field in (
        "repo",
        "number",
        "scope",
        "revision",
        "membership",
        "holder",
        "issuedAt",
        "expiresAt",
    ):
        if active.get(field) != normalized.get(field):
            raise refuse(
                "RECEIPT_MISMATCH",
                f"Receipt field {field} does not match the authoritative reservation record",
                "Call issue-reservation-get and present the current reservation receipt",
                field=field,
            )
    now_ns = epoch_ns(now)
    expires_ns = parse_time_ns(active.get("expiresAt"))
    receipt_expires_ns = parse_time_ns(normalized.get("expiresAt"))
    if (
        expires_ns is None
        or receipt_expires_ns is None
        or now_ns >= expires_ns
        or now_ns >= receipt_expires_ns
    ):
        raise refuse(
            "RESERVATION_EXPIRED",
            f"Reservation {active['id']} on {repo}#{number} expired at {active['expiresAt']}",
            "Re-check ownership with issue-reservation-get and acquire a new reservation",
            number=number,
            generation=active["generation"],
            expiresAt=active["expiresAt"],
            now=iso_lossless(now),
        )
    return dict(active)


def issue_reserve(  # noqa: PLR0913 - reservation acquisition inputs
    gw: Gateway,
    repo: str,
    number: int,
    scope: str,
    ttl_seconds: int | None = None,
    revision: str | None = None,
    membership: str | None = None,
) -> CommandResult[Any]:
    """Atomically reserve one repository issue for an exact scope without modifying GitHub."""
    from botcore_factory.gateway.service import refuse

    with gw.state.lock:
        gw.repo(repo)
        writers.refuse_writer(gw, "issue-reserve")
        gw.text(scope=scope, revision=revision, membership=membership)
        if revision is not None and (
            not isinstance(revision, str)
            or not revision
            or revision.strip() != revision
            or len(revision) > 128
        ):
            raise refuse(
                "VALIDATION_ERROR",
                "revision must be a non-empty trimmed string of at most 128 characters",
                "Pass a canonical trimmed revision identifier or omit revision",
                field="revision",
            )
        if membership is not None and not valid_membership(membership, number):
            raise refuse(
                "VALIDATION_ERROR",
                f"membership {membership!r} must be a canonical ascending issue list containing "
                f"{number}",
                "Pass a sorted comma-separated list of positive issue numbers including this issue",
                field="membership",
            )
        from botcore_factory.gateway import claim_commit

        holder = _authenticated_holder(gw)
        require_writable(
            gw.state,
            repo,
            issues=[int(n) for n in membership.split(",")] if membership else [number],
        )
        ttl = ttl_seconds if ttl_seconds is not None else gw.config.reservations.ttl_seconds
        max_ttl = gw.config.reservations.max_ttl_seconds
        if ttl > max_ttl:
            raise refuse(
                "VALIDATION_ERROR",
                f"ttl_seconds {ttl} exceeds the configured maximum of {max_ttl} seconds",
                f"Pass ttl_seconds between 1 and {max_ttl}, or omit it for the default "
                f"({gw.config.reservations.ttl_seconds}s)",
                maxTtlSeconds=max_ttl,
            )

        evidence: list[tuple[dict[str, Any], datetime, int]] = []
        members = claim_commit.reserve_members(gw, repo, number, membership, evidence)
        ownership, issue, trust, claim_marker, _, _ = _inspect_ownership(gw, repo, number)
        _enforce_ownership(
            ownership, issue, trust, number=number, done="reserved", claim_marker=claim_marker
        )
        now = gw.now()

        reservations = dict(gw.state.get(STATE_KEY, {}))
        key = _issue_key(repo, number)
        slot = dict(reservations.get(key) or {})
        active = slot.get("active")

        if _is_active(active, now):
            assert isinstance(active, dict)
            if (
                active.get("holder") == holder
                and active.get("scope") == scope
                and active.get("revision") == revision
                and active.get("membership") == membership
            ):
                # Identical retry: return the exact same reservation without extending lifetime.
                receipt = _make_receipt(gw, active)
                return success(
                    {
                        "reservation": _public_reservation(active, now),
                        "receipt": receipt,
                        "ownership": ownership,
                        "created": False,
                    },
                    reasoning=(
                        f"Returned existing reservation {active['id']} (generation "
                        f"{active['generation']}) on {repo}#{number} for scope {scope} "
                        f"until {active['expiresAt']}"
                    ),
                )
            raise refuse(
                "ALREADY_RESERVED",
                f"Issue {number} is already reserved by {active['holder']['actor']} "
                f"for scope {active['scope']} (generation {active['generation']}) "
                f"until {active['expiresAt']}",
                "Call issue-reservation-get to inspect the active reservation, wait for expiry, "
                "or have its holder release it with issue-reservation-release",
                number=number,
                scope=active["scope"],
                holder=active["holder"],
                generation=active["generation"],
                expiresAt=active["expiresAt"],
            )

        claim_commit.check_age(gw, evidence)
        gw.spend("issue-reserve")
        generation = int(slot.get("generation") or 0) + 1
        expires_at = iso_lossless(now + timedelta(seconds=ttl))
        record: dict[str, Any] = {
            "id": f"res_{secrets.token_hex(12)}",
            "repo": repo,
            "number": number,
            "scope": scope,
            "holder": holder,
            "generation": generation,
            "issuedAt": iso_lossless(now),
            "expiresAt": expires_at,
            "ownership": {
                "state": ownership["issueState"],
                "assignees": list(ownership["assignees"]),
                "statusLabels": list(ownership["statusLabels"]),
                "claimMarker": claim_marker,
                "lastClosedAt": issue.get("lastClosedAt"),
            },
        }
        if revision is not None:
            record["revision"] = revision
        if membership is not None:
            record["membership"] = membership
        if members:
            record["memberOwnership"] = members
        receipt = _make_receipt(gw, record)
        reservations[key] = {"generation": generation, "active": record}
        gw.state.put(STATE_KEY, reservations)
        return success(
            {
                "reservation": _public_reservation(record, now),
                "receipt": receipt,
                "ownership": ownership,
                "created": True,
            },
            reasoning=(
                f"Reserved {repo}#{number} for scope {scope} (generation {generation}) "
                f"until {expires_at}"
            ),
        )


def issue_reservation_get(
    gw: Gateway,
    repo: str,
    number: int,
    max_evidence_age_seconds: int | None = None,
) -> CommandResult[Any]:
    """Authoritatively read the current reservation state and live GitHub ownership."""
    gw.repo(repo)
    from botcore_factory.gateway import claim_commit

    ownership, _, _, _, _, _ = _inspect_ownership(
        gw, repo, number, max_evidence_age_seconds=max_evidence_age_seconds
    )
    with gw.state.lock:
        now = gw.now()
        covers = claim_commit._overlap(gw, repo, {number})
        if len(covers) > 1:
            raise claim_commit.uncertain()
        key = _issue_key(repo, covers[0]["number"] if covers else number)
        slot = dict(gw.state.get(STATE_KEY, {}).get(key) or {})
    generation = int(slot.get("generation") or 0)
    active = slot.get("active")
    if isinstance(active, dict):
        pub = _public_reservation(active, now)
        status = "active" if pub["active"] else "expired"
    else:
        pub = None
        status = "none"
    data: dict[str, Any] = {
        "repo": repo,
        "number": number,
        "generation": generation,
        "status": status,
        "ownership": ownership,
    }
    if pub is not None:
        data["reservation"] = pub
    return success(
        data,
        reasoning=(
            f"Issue {repo}#{number} reservation is {status} (generation {generation}); "
            f"ownership {'clear' if ownership['clear'] else 'not clear'}"
        ),
    )


def _check_verify_bindings(  # noqa: PLR0913 - exact verification binding inputs
    gw: Gateway,
    repo: str,
    number: int,
    scope: str,
    revision: str | None,
    membership: str | None,
    normalized: dict[str, Any],
    caller: dict[str, Any],
    target_holder: dict[str, Any] | None,
) -> None:
    """Enforce exact repository, issue, scope, revision, membership, and holder bindings."""
    from botcore_factory.gateway.service import refuse

    if normalized["repo"] != repo:
        raise refuse(
            "RECEIPT_MISMATCH",
            f"Receipt is bound to {normalized['repo']}, not {repo}",
            "Present a reservation receipt issued for this exact repository",
            field="repo",
            expected=repo,
            actual=normalized["repo"],
        )
    if normalized["number"] != number:
        raise refuse(
            "RECEIPT_MISMATCH",
            f"Receipt is bound to issue {normalized['number']}, not {number}",
            "Present a reservation receipt issued for this exact issue number",
            field="number",
            expected=number,
            actual=normalized["number"],
        )
    if normalized["scope"] != scope:
        raise refuse(
            "RECEIPT_MISMATCH",
            f"Receipt is bound to scope {normalized['scope']!r}, not {scope!r}",
            "Acquire a reservation for the exact scope being admitted; a proposal receipt "
            "cannot authorize implementation",
            field="scope",
            expected=scope,
            actual=normalized["scope"],
        )
    if normalized.get("revision") != revision:
        raise refuse(
            "RECEIPT_MISMATCH",
            f"Receipt is bound to revision {normalized.get('revision')!r}, not {revision!r}",
            "Present a reservation receipt issued for this exact selection revision",
            field="revision",
            expected=revision,
            actual=normalized.get("revision"),
        )
    if normalized.get("membership") != membership:
        raise refuse(
            "RECEIPT_MISMATCH",
            f"Receipt is bound to membership {normalized.get('membership')!r}, not {membership!r}",
            "Present a reservation receipt issued for this exact selection membership",
            field="membership",
            expected=membership,
            actual=normalized.get("membership"),
        )
    if target_holder is not None:
        if gw.route not in ("lane", "owner"):
            if target_holder != caller or normalized["holder"] != caller:
                raise refuse(
                    "RECEIPT_MISMATCH",
                    "Only the lane or owner route may verify a reservation for another holder",
                    "Verify your own reservation receipt or verify from the lane/owner route",
                    field="holder",
                    expected=target_holder,
                    actual=normalized["holder"],
                )
        elif normalized["holder"] != target_holder:
            raise refuse(
                "RECEIPT_MISMATCH",
                f"Receipt holder {normalized['holder']['actor']} does not match expected "
                f"{target_holder['actor']}",
                "Present a reservation receipt bound to the exact expected authenticated "
                "holder (including tokenId when token-bound)",
                field="holder",
                expected=target_holder,
                actual=normalized["holder"],
            )
    elif normalized["holder"] != caller:
        raise refuse(
            "RECEIPT_MISMATCH",
            f"Receipt is bound to holder {normalized['holder']['actor']}, not {caller['actor']}",
            "Verify with the authenticated holder that acquired the reservation, or pass "
            "expected_holder on the lane/owner route",
            field="holder",
            expected=caller,
            actual=normalized["holder"],
        )


def _sign_refusal_error(  # noqa: PLR0913 - structured refusal proof attachment
    gw: Gateway,
    exc: Any,
    *,
    verified_key: bytes | None,
    challenge: str,
    decision_now: datetime | None,
    repo: str,
    number: int,
    scope: str,
    revision: str | None,
    membership: str | None,
    normalized: dict[str, Any],
    target_holder: dict[str, Any] | None,
    max_evidence_age_seconds: int | None,
    effective_max_age: int,
    caller: dict[str, Any],
    authenticated_holder: dict[str, Any] | None,
    public: dict[str, Any] | None,
    ownership: dict[str, Any] | None,
) -> Any:
    """Attach a gateway-signed refusal ``admissionProof`` to ``exc`` when a key is available."""
    from botcore_factory.gateway.service import Refusal, refuse

    if exc.result.error is None:
        return exc
    key = verified_key
    if key is None:
        try:
            key = _signing_key(gw, create=False)
        except Refusal:
            key = None
    if key is None:
        return exc
    refusal_proof = build_admission_proof(
        key,
        challenge=challenge,
        decision_now=decision_now if decision_now is not None else gw.now(),
        repo=repo,
        number=number,
        scope=scope,
        revision=revision,
        membership=membership,
        receipt=normalized,
        expected_holder=target_holder,
        requested_max_evidence_age_seconds=max_evidence_age_seconds,
        effective_max_evidence_age_seconds=effective_max_age,
        caller=caller,
        holder=authenticated_holder,
        admitted=False,
        refusal_code=exc.result.error.code,
        reservation=public,
        ownership=ownership,
    )
    details = dict(exc.result.error.details or {})
    details["admissionProof"] = refusal_proof
    return refuse(
        exc.result.error.code,
        exc.result.error.message,
        exc.result.error.suggestion or "",
        **details,
    )


def issue_reservation_verify(  # noqa: PLR0913 - admission verification inputs
    gw: Gateway,
    repo: str,
    number: int,
    scope: str,
    receipt: dict[str, Any],
    expected_holder: dict[str, Any] | None = None,
    max_evidence_age_seconds: int | None = None,
    challenge: str | None = None,
    revision: str | None = None,
    membership: str | None = None,
) -> CommandResult[Any]:
    """Verify an authenticated reservation receipt against current state and live ownership.

    When ``challenge`` is provided (a fresh unpredictable 32-128 character URL-safe caller nonce),
    attaches an additive, versioned HMAC-SHA256 ``admissionProof`` binding the challenge, exact
    verification inputs, authenticated caller/holder, lossless decision timestamp, live ownership
    observation and verdict (including signed refusal proofs on domain refusals, which can never
    authorize action).
    """
    from botcore_factory.gateway.service import Refusal, refuse

    gw.repo(repo)
    if challenge is not None and validate_challenge(challenge) is None:
        raise refuse(
            "VALIDATION_ERROR",
            "challenge must be an unpredictable 32 to 128 character URL-safe token",
            "Generate a fresh random challenge (such as secrets.token_urlsafe(32)) per request",
            field="challenge",
        )
    effective_max_age = _effective_max_age(gw, max_evidence_age_seconds)
    normalized = _normalize_receipt(receipt)
    caller = _authenticated_holder(gw)
    target_holder: dict[str, Any] | None = None
    if expected_holder is not None:
        target_holder = dict(expected_holder)
        if target_holder.get("tokenId") is None:
            target_holder.pop("tokenId", None)

    verified_key: bytes | None = None
    ownership: dict[str, Any] | None = None
    public: dict[str, Any] | None = None
    # Leave authenticated holder absent until the receipt authenticator is verified.
    authenticated_holder: dict[str, Any] | None = None
    decision_now: datetime | None = None

    try:
        verified_key = _verify_receipt_signature(gw, normalized)
        authenticated_holder = dict(normalized["holder"])
        _check_verify_bindings(
            gw,
            repo,
            number,
            scope,
            revision,
            membership,
            normalized,
            caller,
            target_holder,
        )

        # 2. Fast-fail pre-I/O checks (token still active, slot still current and unexpired).
        _verify_holder_token_active(gw, normalized["holder"])
        _validate_active_slot(gw, repo, number, normalized, gw.now())

        # 3. Authoritative live GitHub ownership & admission gate check (bypassing scan caches).
        ownership, issue, trust, claim_marker, read_started, max_age = _inspect_ownership(
            gw,
            repo,
            number,
            max_evidence_age_seconds=max_evidence_age_seconds,
            strict_clock=challenge is not None,
        )

        # 4. Re-validate slot, expiry, token and evidence freshness under state.lock at decision
        # time.
        with gw.state.lock:
            decision_now = gw.now()
            _verify_holder_token_active(gw, normalized["holder"])
            active = _validate_active_slot(gw, repo, number, normalized, decision_now)
            authenticated_holder = dict(active["holder"])
            public = _public_reservation(active, decision_now)
            if not any(u.get("kind") == "stale-evidence" for u in ownership["uncertainties"]):
                _check_freshness(
                    issue,
                    read_started,
                    decision_now,
                    max_age,
                    ownership["uncertainties"],
                    strict_clock=challenge is not None,
                )
                if ownership["uncertainties"]:
                    ownership["authoritative"] = False
                    ownership["clear"] = False
            _enforce_ownership(
                ownership,
                issue,
                trust,
                number=number,
                done="admitted",
                claim_marker=claim_marker,
                snapshot=active.get("ownership"),
            )
            proof: dict[str, Any] | None = None
            if challenge is not None:
                proof = build_admission_proof(
                    verified_key,
                    challenge=challenge,
                    decision_now=decision_now,
                    repo=repo,
                    number=number,
                    scope=scope,
                    revision=revision,
                    membership=membership,
                    receipt=normalized,
                    expected_holder=target_holder,
                    requested_max_evidence_age_seconds=max_evidence_age_seconds,
                    effective_max_evidence_age_seconds=effective_max_age,
                    caller=caller,
                    holder=authenticated_holder,
                    admitted=True,
                    refusal_code=None,
                    reservation=public,
                    ownership=ownership,
                )
    except Refusal as exc:
        if challenge is not None:
            raise _sign_refusal_error(
                gw,
                exc,
                verified_key=verified_key,
                challenge=challenge,
                decision_now=decision_now,
                repo=repo,
                number=number,
                scope=scope,
                revision=revision,
                membership=membership,
                normalized=normalized,
                target_holder=target_holder,
                max_evidence_age_seconds=max_evidence_age_seconds,
                effective_max_age=effective_max_age,
                caller=caller,
                authenticated_holder=authenticated_holder,
                public=public,
                ownership=ownership,
            ) from None
        raise

    data: dict[str, Any] = {
        "admitted": True,
        "reservation": public,
        "ownership": ownership,
    }
    if proof is not None:
        data["checkedAt"] = proof["checkedAt"]
        data["admissionProof"] = proof
    return success(
        data,
        reasoning=(
            f"Verified reservation {active['id']} (generation {active['generation']}, "
            f"scope {scope}) on {repo}#{number}"
        ),
    )


def issue_reservation_release(
    gw: Gateway,
    repo: str,
    number: int,
    generation: int | None = None,
    force: bool = False,
) -> CommandResult[Any]:
    """Release an active reservation while preserving its monotonic generation counter."""
    from botcore_factory.gateway.service import refuse

    with gw.state.lock:
        gw.repo(repo)
        require_writable(gw.state, repo, issues=[number])
        writers.refuse_writer(gw, "issue-reservation-release")
        from botcore_factory.gateway import claim_commit

        claim_commit.clear_pending(gw, repo, {number})
        holder = _authenticated_holder(gw)
        now = gw.now()
        reservations = dict(gw.state.get(STATE_KEY, {}))
        key = _issue_key(repo, number)
        slot = dict(reservations.get(key) or {})
        current_gen = int(slot.get("generation") or 0)
        active = slot.get("active")

        if not _is_active(active, now):
            return success(
                {"released": True, "changed": False, "generation": current_gen},
                reasoning=f"Issue {repo}#{number} has no active reservation to release",
            )
        assert isinstance(active, dict)
        require_writable(gw.state, repo, issues=sorted(claim_commit._members(active)))
        if active.get("holder") != holder and not (gw.route == "owner" and force):
            raise refuse(
                "NOT_HOLDER",
                f"Issue {number} is reserved by {active['holder']['actor']}, not {holder['actor']}",
                "Only the authenticated holder (or the owner with force) may release a reservation",
                number=number,
                holder=active["holder"],
                generation=active["generation"],
            )
        if generation is not None and active.get("generation") != generation:
            raise refuse(
                "RESERVATION_STALE",
                f"Active reservation on {repo}#{number} is generation {active['generation']}, "
                f"not {generation}",
                "Read the current generation with issue-reservation-get before releasing",
                number=number,
                expectedGeneration=generation,
                currentGeneration=active["generation"],
            )
        gw.spend("issue-reservation-release")
        previous_id = active["id"]
        reservations[key] = {"generation": current_gen, "active": None}
        gw.state.put(STATE_KEY, reservations)
        return success(
            {
                "released": True,
                "changed": True,
                "generation": current_gen,
                "previousId": previous_id,
            },
            reasoning=(
                f"Released reservation {previous_id} (generation {current_gen}) on {repo}#{number}"
                + (" by force" if force else "")
            ),
        )
