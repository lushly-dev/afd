"""Factory metadata ref publication (``ref-publish``) and scratch ref deletion (``ref-delete``).

A machine's readiness record (``refs/factory/hosts/<alias>``, #3851) is bound to the machine
that first writes it through the gateway: the part of the token's actor after ``@``
(``lane@<machine>``), or the whole actor when it has none. The binding is kept in the gateway's
own state, never on GitHub, so a host name never becomes public. Another machine's record is
refused; the owner route writes any.
"""

from __future__ import annotations

import json
import re
from typing import TYPE_CHECKING, Any

from afd import CommandResult, success

from botcore_factory.gateway import writers
from botcore_factory.gateway.github import HeadMoved
from botcore_factory.gateway.retained_scope import KEY as RETAINED
from botcore_factory.gateway.retained_scope import require_writable
from botcore_factory.gateway.secrets import check_text, ref_is_well_formed
from botcore_factory.review_parts import (
    MAX_REVIEW_PARTS,
    PART_FILENAME_RE,
    collect_part_json_strings,
    validate_review_parts,
)

if TYPE_CHECKING:
    from botcore_factory.gateway.service import Gateway

INBOX_PREFIX = "refs/factory/inbox/"
HANDOFF_STATUS_REF = "refs/factory/handoff/status"
HANDOFF_EJECTED_PREFIX = "refs/factory/handoff/ejected/"
HANDOFF_BRANCH_PREFIX = "refs/factory/handoff/branches/"
HOSTS_PREFIX = "refs/factory/hosts/"
#: The routes a machine's probe and the lane's capacity measurement run on.
HOST_RECORD_ROUTES = ("session", "foreman", "lane", "owner")

_MAX_INBOX_BYTES = 512 * 1024
_MAX_INBOX_PART_BYTES = 64 * 1024
_MAX_STATUS_BYTES = 512 * 1024
_MAX_EJECTION_BYTES = 256 * 1024
_MAX_LOG_BYTES = 300 * 1024
_MAX_HOST_BYTES = 16 * 1024
_SAFE_FILENAME = re.compile(r"^[A-Za-z0-9._-]+$")


def _reject_non_finite(_token: str) -> Any:
    raise ValueError("non-finite JSON constant")


def _no_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    obj: dict[str, Any] = {}
    for key, val in pairs:
        if key in obj:
            raise ValueError("duplicate JSON object key")
        obj[key] = val
    return obj


def _collect_json_strings(value: Any, out: list[str]) -> None:
    """Recursively gather decoded JSON keys and string values so escaped secrets cannot hide."""
    if isinstance(value, str):
        out.append(value)
    elif isinstance(value, dict):
        for key, item in value.items():
            if isinstance(key, str):
                out.append(key)
            _collect_json_strings(item, out)
    elif isinstance(value, list):
        for item in value:
            _collect_json_strings(item, out)


def _check_file(
    gw: Gateway,
    name: str,
    content: str,
    per_file_limit: int,
    *,
    allow_reserved_markers: bool = False,
) -> None:
    """Enforce deployment ``bodyMaxBytes`` alongside the per-file ceiling and secret rules via
    ``secrets.check_text``."""
    from botcore_factory.gateway.service import Refusal, refuse

    if not isinstance(content, str):
        raise refuse(
            "VALIDATION_ERROR",
            f"File {name!r} must be a string",
            "Pass UTF-8 text content for every file in files",
        )
    effective_limit = min(per_file_limit, gw.config.body_max_bytes)
    refusal = check_text(
        {name: content},
        gw.config.secret_patterns,
        effective_limit,
        allow_reserved_markers=allow_reserved_markers,
    )
    if refusal is not None:
        raise Refusal(refusal)


def _require_json_object(
    gw: Gateway,
    name: str,
    content: str,
    per_file_limit: int,
    *,
    allow_reserved_markers: bool = False,
) -> dict[str, Any]:
    """Parse strict JSON (rejecting NaN/Infinity), verify it is an object, and scan both raw text
    and recursively decoded string keys/values with ``secrets.check_text``."""
    from botcore_factory.gateway.service import Refusal, refuse

    _check_file(gw, name, content, per_file_limit, allow_reserved_markers=allow_reserved_markers)
    try:
        parsed = json.loads(
            content,
            parse_constant=_reject_non_finite,
            object_pairs_hook=_no_duplicate_keys,
        )
    except ValueError as exc:
        raise refuse(
            "VALIDATION_ERROR",
            f"{name} is not valid JSON: {exc}",
            f"Pass a strict JSON object string for {name}",
            field=name,
        ) from None
    if not isinstance(parsed, dict):
        raise refuse(
            "VALIDATION_ERROR",
            f"{name} must decode to a JSON object",
            f"Pass a strict JSON object string for {name}",
            field=name,
        )
    decoded: list[str] = []
    _collect_json_strings(parsed, decoded)
    effective_limit = min(per_file_limit, gw.config.body_max_bytes)
    for text in decoded:
        try:
            text.encode("utf-8")
        except UnicodeEncodeError:
            raise refuse(
                "VALIDATION_ERROR",
                f"{name} contains non-UTF-8 surrogate code points",
                f"Encode {name} with valid UTF-8 characters only",
                field=name,
            ) from None
        refusal = check_text(
            {name: text},
            gw.config.secret_patterns,
            effective_limit,
            allow_reserved_markers=allow_reserved_markers,
        )
        if refusal is not None:
            raise Refusal(refusal)
    return parsed


def _valid_ref_suffix(suffix: str, *, allow_slash: bool) -> bool:
    """Match ``HandoffGitMixin._validate_ref_part`` so published ref ids can always be cleaned."""
    if not suffix or suffix.startswith(("-", ".", "/")) or suffix.endswith((".", "/")):
        return False
    if not allow_slash and "/" in suffix:
        return False
    return all(
        seg and not seg.startswith(".") and not seg.endswith(".") and not seg.endswith(".lock")
        for seg in suffix.split("/")
    )


def _caller_machine() -> str:
    from botcore_factory.gateway.service import _actor

    actor = str(_actor().get("id") or "")
    head, at, machine = actor.rpartition("@")
    return machine if head and at and machine else actor


def _host_record_or_refuse(gw: Gateway, repo: str, ref: str, verb: str) -> tuple[str, str]:
    """The record's alias and the caller's machine, once the caller may ``verb`` it."""
    from botcore_factory.gateway.service import refuse

    alias = ref.removeprefix(HOSTS_PREFIX)
    if not _valid_ref_suffix(alias, allow_slash=False):
        raise refuse(
            "REF_NOT_ALLOWED",
            f"{ref} must name a single machine alias",
            f"{verb.capitalize()} {HOSTS_PREFIX}<alias>, the machine's public alias",
            ref=ref,
        )
    if gw.route not in HOST_RECORD_ROUTES:
        raise refuse(
            "REF_NOT_ALLOWED",
            f"Route /{gw.route} cannot {verb} host records",
            "A machine's probe writes its record on /session, /foreman, /lane or /owner",
            ref=ref,
        )
    machine = _caller_machine()
    bound = gw.state.get("hostRecords", {}).get(f"{repo}:{alias}")
    if gw.route != "owner" and bound is not None and bound != machine:
        raise refuse(
            "FORBIDDEN",
            f"{ref} belongs to another machine; this token cannot {verb} it",
            "Write only this machine's own record (its alias); the owner route can "
            f"{verb} any record",
            ref=ref,
        )
    return alias, machine


def _bind_host_record(gw: Gateway, repo: str, alias: str, machine: str | None) -> None:
    """Bind the record to ``machine``, or forget its binding with None."""
    bindings = dict(gw.state.get("hostRecords", {}))
    key = f"{repo}:{alias}"
    if machine is None:
        bindings.pop(key, None)
    elif gw.route != "owner":
        # The owner's write binds nothing: the machine's own next write still binds it.
        bindings[key] = machine
    gw.state.put("hostRecords", bindings)


def _check_ejection(gw: Gateway, ref: str, files: dict[str, str]) -> None:
    from botcore_factory.gateway.service import refuse

    suffix = ref.removeprefix(HANDOFF_EJECTED_PREFIX)
    if not _valid_ref_suffix(suffix, allow_slash=True):
        raise refuse(
            "REF_NOT_ALLOWED",
            f"{ref} must name a valid branch under {HANDOFF_EJECTED_PREFIX}",
            f"Publish to {HANDOFF_EJECTED_PREFIX}<branch>",
            ref=ref,
        )
    if gw.route not in ("lane", "owner"):
        raise refuse(
            "REF_NOT_ALLOWED",
            f"Route /{gw.route} cannot publish ejection refs",
            "Only /lane and /owner publish handoff ejections",
            ref=ref,
        )
    if "ejection.json" not in files or not set(files) <= {"ejection.json", "attempt.log"}:
        raise refuse(
            "VALIDATION_ERROR",
            f"{ref} requires ejection.json and allows only attempt.log alongside it",
            "Pass files={'ejection.json': '<json object>', 'attempt.log': '<text>'}",
        )
    # Failing test output in ejection logs/details may legitimately quote gateway markers,
    # so allow reserved markers here while still enforcing secret rules and byte ceilings.
    _require_json_object(
        gw,
        "ejection.json",
        files["ejection.json"],
        _MAX_EJECTION_BYTES,
        allow_reserved_markers=True,
    )
    if "attempt.log" in files:
        _check_file(
            gw,
            "attempt.log",
            files["attempt.log"],
            _MAX_LOG_BYTES,
            allow_reserved_markers=True,
        )


def _check_host_record(gw: Gateway, repo: str, ref: str, files: dict[str, str]) -> tuple[str, str]:
    """A machine's own ``host.json``, whose id is the alias its ref names."""
    from botcore_factory.gateway.service import refuse

    alias, machine = _host_record_or_refuse(gw, repo, ref, "publish")
    if set(files) != {"host.json"}:
        raise refuse(
            "VALIDATION_ERROR",
            f"{ref} accepts only host.json",
            "Pass files={'host.json': '<json object>'}",
        )
    record = _require_json_object(gw, "host.json", files["host.json"], _MAX_HOST_BYTES)
    if record.get("id") != alias:
        raise refuse(
            "VALIDATION_ERROR",
            f"host.json's id must be {alias!r}, the alias its ref names",
            f"Publish a record to {HOSTS_PREFIX}<its id>",
            ref=ref,
        )
    from botcore_factory.world import HostRecord

    try:  # Every machine reads it back as a HostRecord: one it cannot read breaks the list.
        HostRecord.read(record, alias)
    except (TypeError, ValueError) as exc:
        raise refuse(
            "VALIDATION_ERROR",
            f"host.json is not a readiness record every machine can read: {exc}",
            "Publish the record lane-host-probe writes (HostRecord.describe())",
            ref=ref,
        ) from None
    return alias, machine


def pushed_branch(ref: str) -> str | None:
    """The branch a pushed ref is (``refs/heads/<branch>`` or the lane's
    ``refs/factory/queue/<branch>``), the name a review record keeps; None for any other ref."""
    from botcore_factory.gateway.service import HEADS_PREFIX, QUEUE_PREFIX

    for prefix in (HEADS_PREFIX, QUEUE_PREFIX):
        if ref.startswith(prefix):
            return ref[len(prefix) :]
    return None


def target_branch(ref: str) -> str:
    return pushed_branch(ref) or ref.removeprefix(HANDOFF_BRANCH_PREFIX)


def check_retained_push(
    gw: Gateway, repo: str, ref: str, head: str, recorded: Any
) -> tuple[str | None, str | None, dict[str, Any] | None]:
    """Protect both sides of the update, including an unresolved earlier transport."""
    branch = target_branch(ref)
    require_writable(gw.state, repo, branch, head=head)
    pending = recorded.get("pending") if isinstance(recorded, dict) else None
    if gw.state.get(RETAINED, {}):
        if pending is not None:
            prior = pending.get("head") if isinstance(pending, dict) else None
            require_writable(gw.state, repo, branch, head=prior or "")
            # Only an explicit null establishes a creation with no previous tip.
            previous = pending.get("previous", "") if isinstance(pending, dict) else ""
            if previous is not None:
                require_writable(gw.state, repo, branch, head=previous)
        require_writable(gw.state, repo, branch, head=gw.github.ref(repo, ref))
    if not isinstance(recorded, dict):
        return recorded, None, None
    return (
        recorded.get("head"),
        recorded.get("previous"),
        pending if isinstance(pending, dict) else None,
    )


def check_push_ref(gw: Gateway, repo: str, ref: str) -> None:
    """Refuse a ``branch-push`` to a ref its caller may not write: a malformed or protected
    ref, another branch's queue ref for a writer, anything but a queue ref for a cell or a
    session, and any ref outside the branch, queue and handoff-branch prefixes."""
    from botcore_factory.gateway.service import HEADS_PREFIX, QUEUE_PREFIX, refuse

    if not ref_is_well_formed(ref):
        raise refuse(
            "REF_NOT_ALLOWED",
            f"{ref} is not a well-formed full ref",
            "Pass a full ref such as refs/heads/<branch>, without '..', '//' or spaces",
            ref=ref,
        )
    if ref in gw.config.protected_refs:
        raise refuse(
            "PROTECTED_REF",
            f"{ref} is protected; no caller pushes it",
            "Push a branch, then land it through pr-open and pr-merge",
            ref=ref,
        )
    writers.check_push(gw, repo, ref)
    if gw.route in ("cell", "session") and not ref.startswith(QUEUE_PREFIX):
        raise refuse(
            "REF_NOT_ALLOWED",
            f"A {gw.route} pushes only to {QUEUE_PREFIX}<branch>, not {ref}",
            f"Push to {QUEUE_PREFIX}<your branch>; the lane pushes the branch after it "
            "validates it",
            ref=ref,
        )
    if not ref.startswith((QUEUE_PREFIX, HEADS_PREFIX, HANDOFF_BRANCH_PREFIX)):
        raise refuse(
            "REF_NOT_ALLOWED",
            f"{ref} is neither a branch nor a factory queue/handoff branch ref",
            f"Push to {HEADS_PREFIX}<branch>, {QUEUE_PREFIX}<branch>, or "
            f"{HANDOFF_BRANCH_PREFIX}<branch>",
            ref=ref,
        )


_HANDOFF_TARGETS = "retainedInboxTargets"


def _check_inbox_target(gw: Gateway, repo: str, ref: str, current: str) -> None:
    # Inbox refs are opaque. Only a known target bound to this exact commit
    # can establish that replacement or deletion is unrelated.
    known = gw.state.get(_HANDOFF_TARGETS, {}).get(f"{repo}:{ref}")
    if not isinstance(known, dict) or known.get("commit") != current:
        require_writable(gw.state, repo)
        return
    require_writable(gw.state, repo, known["branch"], head=known["head"], issues=known["issues"])


def _inbox_binding(
    gw: Gateway, repo: str, ref: str, parsed: dict[str, Any]
) -> dict[str, Any] | None:
    if not gw.state.get(RETAINED, {}):
        return None
    current = gw.github.ref(repo, ref)
    if current is not None:
        _check_inbox_target(gw, repo, ref, current)
    return {
        "branch": parsed.get("branch"),
        "head": parsed.get("head"),
        "issues": parsed.get("issues", []),
    }


def _check_inbox_parts(
    gw: Gateway, ref: str, files: dict[str, str], parsed: dict[str, Any]
) -> dict[str, str]:
    """Validate optional ``part-1.md..part-N.md`` files beside ``request.json`` on an inbox ref."""
    from botcore_factory.gateway.service import Refusal, refuse

    if "bodyParts" in parsed:
        raise refuse(
            "VALIDATION_ERROR",
            f"{ref} request.json must not carry inline bodyParts",
            "Pass review parts as contiguous part-1.md..part-N.md files beside request.json",
        )
    extra_names = [name for name in files if name != "request.json"]
    indexed: dict[int, str] = {}
    for name in extra_names:
        matched = PART_FILENAME_RE.fullmatch(name)
        if not matched:
            raise refuse(
                "VALIDATION_ERROR",
                f"{ref} accepts only request.json and optional part-<k>.md files (got {name!r})",
                "Pass request.json with optional contiguous part-1.md..part-N.md review parts",
            )
        indexed[int(matched.group(1))] = name
    count = len(indexed)
    if count > MAX_REVIEW_PARTS:
        raise refuse(
            "VALIDATION_ERROR",
            f"{ref} carries {count} review parts; at most {MAX_REVIEW_PARTS} are allowed",
            "Keep review parts within the handoff limit",
        )
    expected_indices = list(range(1, count + 1))
    if sorted(indexed) != expected_indices:
        raise refuse(
            "VALIDATION_ERROR",
            f"{ref} has non-contiguous review part files: {sorted(extra_names)}",
            "Pass contiguous part-1.md..part-N.md files without gaps",
        )
    declared = parsed.get("reviewPartsCount")
    if declared is not None:
        if type(declared) is not int or declared < 0 or declared > MAX_REVIEW_PARTS:
            raise refuse(
                "VALIDATION_ERROR",
                f"request.json reviewPartsCount must be an integer 0..{MAX_REVIEW_PARTS}",
                "Set reviewPartsCount to the exact count of part-<k>.md files",
            )
        if declared != count:
            raise refuse(
                "VALIDATION_ERROR",
                f"{ref} declares reviewPartsCount={declared}, but carries {count} part file(s)",
                "Pass every part-1.md..part-N.md file matching reviewPartsCount",
            )
    elif count > 0:
        raise refuse(
            "VALIDATION_ERROR",
            f"{ref} carries {count} part file(s) without reviewPartsCount in request.json",
            "Declare reviewPartsCount in request.json matching the part-<k>.md files",
        )
    if count == 0:
        return {}
    ordered_parts: list[str] = []
    part_files: dict[str, str] = {}
    for index in expected_indices:
        name = f"part-{index}.md"
        content = files[name]
        _check_file(gw, name, content, _MAX_INBOX_PART_BYTES)
        ordered_parts.append(content)
        part_files[name] = content
    problem = validate_review_parts(ordered_parts, max_bytes=gw.config.body_max_bytes)
    if problem is not None:
        raise refuse(
            "VALIDATION_ERROR",
            f"{ref} carries invalid review parts: {problem}",
            "Render the parts with findings.mjs render --parts and pass the complete ordered set",
        )
    effective_limit = min(_MAX_INBOX_PART_BYTES, gw.config.body_max_bytes)
    for decoded in collect_part_json_strings(ordered_parts):
        try:
            decoded.encode("utf-8")
        except UnicodeEncodeError:
            raise refuse(
                "VALIDATION_ERROR",
                f"{ref} review parts contain non-UTF-8 surrogate code points",
                "Encode every finding line with valid UTF-8 characters only",
            ) from None
        refusal = check_text({"part": decoded}, gw.config.secret_patterns, effective_limit)
        if refusal is not None:
            raise Refusal(refusal)
    return part_files


def ref_publish(
    gw: Gateway, repo: str, ref: str, files: dict[str, str], message: str
) -> CommandResult[Any]:
    """Publish validated factory handoff metadata files to a caller-scoped ``refs/factory/*``
    ref without granting arbitrary git push access."""
    from botcore_factory.gateway.service import refuse

    gw.repo(repo)
    gw.text(ref=ref, message=message)
    inbox: dict[str, Any] | None = None
    if not ref_is_well_formed(ref):
        raise refuse(
            "REF_NOT_ALLOWED",
            f"{ref} is not a well-formed full ref",
            "Pass a full factory handoff ref without '..', '//' or spaces",
            ref=ref,
        )
    if ref in gw.config.protected_refs:
        raise refuse(
            "PROTECTED_REF",
            f"{ref} is protected; no caller publishes it",
            "Publish only to refs/factory/inbox/<id> or refs/factory/handoff/*",
            ref=ref,
        )
    if not files:
        raise refuse(
            "VALIDATION_ERROR",
            "ref-publish requires at least one file",
            "Pass the required metadata file(s) for this factory ref",
        )
    for name in files:
        if not _SAFE_FILENAME.fullmatch(name) or name in {".", ".."}:
            raise refuse(
                "VALIDATION_ERROR",
                f"Invalid file name {name!r}",
                "Pass flat file names without paths or control characters",
            )

    if ref.startswith(INBOX_PREFIX):
        suffix = ref.removeprefix(INBOX_PREFIX)
        if not _valid_ref_suffix(suffix, allow_slash=False):
            raise refuse(
                "REF_NOT_ALLOWED",
                f"{ref} must name a single valid inbox request id (no leading '-' or '/')",
                f"Publish to {INBOX_PREFIX}<request-id> without slashes or leading hyphens",
                ref=ref,
            )
        if gw.route not in ("cell", "session", "lane", "owner"):
            raise refuse(
                "REF_NOT_ALLOWED",
                f"Route /{gw.route} cannot publish inbox handoff refs",
                "Use /cell, /session, /lane, or /owner for refs/factory/inbox/<id>",
                ref=ref,
            )
        if "request.json" not in files:
            raise refuse(
                "VALIDATION_ERROR",
                f"{ref} requires request.json",
                "Pass files={'request.json': '<json object>'} (with optional part-<k>.md files)",
            )
        parsed = _require_json_object(gw, "request.json", files["request.json"], _MAX_INBOX_BYTES)
        part_files = _check_inbox_parts(gw, ref, files, parsed)
        writers.check_inbox(gw, repo, parsed)
        inbox = _inbox_binding(gw, repo, ref, parsed)
        if gw.route == "cell" and parsed.get("session") is True:
            raise refuse(
                "FORBIDDEN",
                "Route /cell cannot publish session handoff requests",
                "Use /session for interactive session hand-offs, or omit session for fleet cells",
                ref=ref,
            )
        claimed_route = parsed.get("gatewayRoute")
        if claimed_route is not None and claimed_route != gw.route:
            raise refuse(
                "FORBIDDEN",
                f"gatewayRoute must match the authenticated route ({gw.route!r})",
                "Omit gatewayRoute so the gateway records the authenticated route",
                ref=ref,
            )
        stamped = json.dumps({**parsed, "gatewayRoute": gw.route}, indent=2, sort_keys=True) + "\n"
        _check_file(gw, "request.json", stamped, _MAX_INBOX_BYTES)
        files = {"request.json": stamped, **part_files}
    elif ref == HANDOFF_STATUS_REF:
        writers.check_ref(gw)
        if gw.route not in ("lane", "owner"):
            raise refuse(
                "REF_NOT_ALLOWED",
                f"Route /{gw.route} cannot publish {HANDOFF_STATUS_REF}",
                "Only /lane and /owner publish handoff status",
                ref=ref,
            )
        if set(files) != {"status.json"}:
            raise refuse(
                "VALIDATION_ERROR",
                f"{HANDOFF_STATUS_REF} accepts only status.json",
                "Pass files={'status.json': '<json object>'}",
            )
        _require_json_object(gw, "status.json", files["status.json"], _MAX_STATUS_BYTES)
    elif ref.startswith(HANDOFF_EJECTED_PREFIX):
        writers.check_ref(gw)
        require_writable(gw.state, repo, ref.removeprefix(HANDOFF_EJECTED_PREFIX))
        _check_ejection(gw, ref, files)
    elif ref.startswith(HOSTS_PREFIX):
        writers.check_ref(gw)
        alias, machine = _check_host_record(gw, repo, ref, files)
    else:
        raise refuse(
            "REF_NOT_ALLOWED",
            f"{ref} is not a factory handoff metadata ref",
            f"Publish only to {INBOX_PREFIX}<id>, {HANDOFF_STATUS_REF}, "
            f"{HANDOFF_EJECTED_PREFIX}<branch> or {HOSTS_PREFIX}<alias>",
            ref=ref,
        )

    gw.spend("ref-publish")
    if ref.startswith(HOSTS_PREFIX):
        # Bound before the write, so a write GitHub made but did not answer stays this
        # machine's; a write that failed leaves only a binding the same machine retries under.
        _bind_host_record(gw, repo, alias, machine)
    head = gw.github.write_ref_files(repo, ref, dict(files), message)
    if inbox is not None:
        gw.state.put(
            _HANDOFF_TARGETS,
            {**gw.state.get(_HANDOFF_TARGETS, {}), f"{repo}:{ref}": {**inbox, "commit": head}},
        )
    return success(
        {"ref": ref, "head": head, "changed": True, "by": gw.config.bot},
        reasoning=f"Published {ref} at {head[:12]}",
    )


def ref_delete(
    gw: Gateway, repo: str, ref: str, expected_head: str | None = None
) -> CommandResult[Any]:
    """Delete a caller-scoped factory scratch/handoff ref (never ``refs/heads/*`` or tags).

    Queue-ref deletion (``refs/factory/queue/*``) requires ``expected_head`` so a newer queued
    commit is never deleted. Deleting an already-absent ref succeeds idempotently with
    ``changed: false`` and spends no write budget.
    """
    from botcore_factory.gateway.service import QUEUE_PREFIX, refuse

    gw.repo(repo)
    gw.text(ref=ref)
    writers.check_ref(gw)
    if not ref_is_well_formed(ref):
        raise refuse(
            "REF_NOT_ALLOWED",
            f"{ref} is not a well-formed full ref",
            "Pass a full factory ref without '..', '//' or spaces",
            ref=ref,
        )
    if ref in gw.config.protected_refs:
        raise refuse(
            "PROTECTED_REF",
            f"{ref} is protected; no caller deletes it",
            "Only factory queue, inbox, and handoff ejection/branch refs may be deleted",
            ref=ref,
        )
    if ref.startswith(HOSTS_PREFIX):
        return _host_record_delete(gw, repo, ref, expected_head)
    allowed: tuple[str, ...]
    if gw.route in ("lane", "owner"):
        allowed = (QUEUE_PREFIX, INBOX_PREFIX, HANDOFF_EJECTED_PREFIX, HANDOFF_BRANCH_PREFIX)
    elif gw.route == "foreman":
        allowed = (QUEUE_PREFIX, HANDOFF_EJECTED_PREFIX, HANDOFF_BRANCH_PREFIX)
    else:
        allowed = ()

    matched = next((prefix for prefix in allowed if ref.startswith(prefix)), None)
    if matched is None or not ref.removeprefix(matched):
        raise refuse(
            "REF_NOT_ALLOWED",
            f"Route /{gw.route} cannot delete {ref}",
            "Delete only allowed factory queue/inbox/handoff refs from /lane, /foreman, or /owner",
            ref=ref,
        )
    if matched == QUEUE_PREFIX and not expected_head:
        raise refuse(
            "VALIDATION_ERROR",
            f"Deleting {ref} requires expected_head",
            "Pass expected_head with the queued commit SHA so a newer queue push is not deleted",
            ref=ref,
        )

    current = gw.github.ref(repo, ref)
    if current is None:
        return success(
            {"ref": ref, "deleted": False, "changed": False},
            reasoning=f"{ref} is already absent",
        )
    if expected_head is not None and current != expected_head:
        raise refuse(
            "HEAD_MOVED",
            f"{ref} is at {current}, not expected {expected_head}; nothing was deleted",
            "Read the queue ref again before deleting it",
            head=current,
        )
    if matched == INBOX_PREFIX:
        _check_inbox_target(gw, repo, ref, current)
    else:
        require_writable(gw.state, repo, ref.removeprefix(matched), head=current)
    gw.spend("ref-delete")
    try:
        gw.github.delete_ref(repo, ref, current)
    except HeadMoved as moved:
        raise refuse(
            "HEAD_MOVED",
            f"{ref} moved to {moved.head or 'nothing'} during delete; nothing was deleted",
            "Read the ref again and retry if it still holds the expected commit",
            head=moved.head,
        ) from None
    return success(
        {"ref": ref, "deleted": True, "changed": True, "previous": current, "by": gw.config.bot},
        reasoning=f"Deleted {ref}",
    )


def _host_record_delete(
    gw: Gateway, repo: str, ref: str, expected_head: str | None
) -> CommandResult[Any]:
    """Delete a machine's record (a probe moving it to a new alias); absent is done, and with
    ``expected_head`` a record that moved since is left as it is."""
    from botcore_factory.gateway.service import refuse

    alias, _machine = _host_record_or_refuse(gw, repo, ref, "delete")
    current = gw.github.ref(repo, ref)
    if current is None:
        _bind_host_record(gw, repo, alias, None)
        return success(
            {"ref": ref, "deleted": False, "changed": False},
            reasoning=f"{ref} is already absent",
        )
    if expected_head is not None and current != expected_head:
        raise refuse(
            "HEAD_MOVED",
            f"{ref} is at {current}, not expected {expected_head}; nothing was deleted",
            "Read the record again before deleting it",
            head=current,
        )
    gw.spend("ref-delete")
    try:
        gw.github.delete_ref(repo, ref, current)
    except HeadMoved as moved:
        raise refuse(
            "HEAD_MOVED",
            f"{ref} moved to {moved.head or 'nothing'} during delete; nothing was deleted",
            "Read the record again and retry",
            head=moved.head,
        ) from None
    _bind_host_record(gw, repo, alias, None)
    return success(
        {"ref": ref, "deleted": True, "changed": True, "previous": current, "by": gw.config.bot},
        reasoning=f"Deleted {ref}",
    )
