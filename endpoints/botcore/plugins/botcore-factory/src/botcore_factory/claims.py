"""Claims live on GitHub: ``status:in-progress`` plus one claim comment per claim.

The comment names the branch, the machine and the lease expiry in a marker a person can read
past and the plugin parses back. The repository is public, so the machine goes by an alias
(``machine_alias``), never its host name. The earliest standing live claimant holds the issue.
A release ends the claims of its branch (or every claim, naming none) and leaves other branches
standing; the label stays while another branch's live claim stands, because it is that
holder's.
scripts/issue-claim.mjs writes and reads the same comments for agent sessions; change both, and
their shared histories in the software factory's scenarios/fixtures/claim-histories.json. The
factory gateway (gateway/claims.py) reads the same markers by its own rule: only the comments
its App wrote, the latest one deciding, since it is their only writer. Nothing about claims is
kept in local state.
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import secrets
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from botcore_factory.world import Comment, WorldError

ALIAS_VARIABLE = "FACTORY_MACHINE_ALIAS"
# A name that is also a valid ref name (refs/factory/hosts/<alias>): no "/", ":", "..", or
# ".lock" ending, and it starts with a letter or digit.
_ALIAS = re.compile(r"^(?!.*\.\.)(?!.*\.lock$)[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", re.ASCII)
_MARKER = re.compile(r"<!--\s*botcore-factory:(claim|release)\s+(\{.*?\})\s*-->", re.DOTALL)
_MARKER_LINE = re.compile(
    r"(?:^|\n)[ \t]*<!--\s*botcore-factory:(claim|release)\s+(\{.*?\})\s*-->[ \t]*(?:\r?\n|$)",
    re.DOTALL,
)
_PARK_HEADER = re.compile(
    r"Parked `([^`]+)` \(lease extended until [^)]+\):\s*\n\s*\n(.*)", re.DOTALL
)


@dataclass(frozen=True)
class Claim:
    """A cell's hold on an issue until ``lease_until``."""

    branch: str
    machine: str
    lease_until: str

    def expired(self, now: datetime) -> bool:
        return parse_time(self.lease_until) <= now

    def describe(self) -> dict[str, Any]:
        return {"branch": self.branch, "machine": self.machine, "leaseUntil": self.lease_until}


def alias_file() -> Path:
    """Where this user's machine alias is kept: ``~/.config/factory/machine-alias``."""
    return Path.home() / ".config" / "factory" / "machine-alias"


def machine_alias(chosen: str | None, path: Path) -> str:
    """The name a claim comment gives this machine, never derived from its host name.

    The operator's choice (``FACTORY_MACHINE_ALIAS``) when it is a plain ASCII name, which is
    written to ``path`` too, so a process started without the variable (a launchd lane) goes by
    the same alias; else the alias in ``path``; else a new random one (``host-`` and 8 hex
    digits) written there first. scripts/issue-claim.mjs reads and writes the same file, so a
    session's claims and a cell's name a machine alike, its readiness record and
    ``FACTORY_LANE_HOST`` agree across its processes, and its operator can read which it is.
    """
    kept = _read(path)
    if chosen and _ALIAS.match(chosen.strip()):
        alias = chosen.strip()
        if (kept or "").strip() != alias:
            # This process still goes by the choice if the file cannot hold it.
            with contextlib.suppress(OSError):
                if kept and _ALIAS.match(kept.strip()):
                    _remember(path, kept.strip())
                _replace(path, alias)
        return alias
    if kept and _ALIAS.match(kept.strip()):
        return kept.strip()
    try:
        return _store(path, f"host-{secrets.token_hex(4)}")
    except OSError as error:
        raise WorldError(
            f"Could not keep this machine's claim alias in {path} ({error}). Set "
            f"{ALIAS_VARIABLE} to the name its claim comments should use"
        ) from error


def _store(path: Path, alias: str) -> str:
    """Publish ``alias`` as the file whole, so no reader sees it half-written, and return what
    the file holds after: a writer that got there first keeps its alias."""
    path.parent.mkdir(parents=True, exist_ok=True)
    draft = path.with_name(f".{path.name}.{secrets.token_hex(4)}")
    draft.write_text(alias + "\n", encoding="utf-8")
    try:
        try:
            os.link(draft, path)
        except FileExistsError:
            existing = _read(path)
            if existing and _ALIAS.match(existing.strip()):
                return existing.strip()
            os.replace(draft, path)  # Not a plain name: replaced whole.
    finally:
        draft.unlink(missing_ok=True)
    held = _read(path)
    return held.strip() if held and _ALIAS.match(held.strip()) else alias


def previous_aliases(path: Path) -> list[str]:
    """The aliases this machine went by before its current one, oldest first, from
    ``<path>.previous``: it still answers to them until ``lane-host-probe`` moves its record and
    ``FACTORY_LANE_HOST`` off them."""
    text = _read(path.with_name(path.name + ".previous")) or ""
    return [line.strip() for line in text.splitlines() if _ALIAS.match(line.strip())]


def _remember(path: Path, alias: str) -> None:
    known = previous_aliases(path)
    if alias not in known:
        _write_whole(path.with_name(path.name + ".previous"), [*known, alias])


def forget_previous_aliases(path: Path) -> None:
    """Forget the aliases this machine went by before: once ``lane-host-probe`` has moved its
    record and ``FACTORY_LANE_HOST`` off them, it no longer answers to them, so another machine
    may take one."""
    path.with_name(path.name + ".previous").unlink(missing_ok=True)


def _write_whole(path: Path, lines: list[str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    draft = path.with_name(f".{path.name}.{secrets.token_hex(4)}")
    draft.write_text("".join(line + "\n" for line in lines), encoding="utf-8")
    try:
        os.replace(draft, path)
    finally:
        draft.unlink(missing_ok=True)


def _replace(path: Path, alias: str) -> None:
    _write_whole(path, [alias])


def _read(path: Path) -> str | None:
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None


def parse_time(value: str) -> datetime:
    """An ISO 8601 time; a value without a zone is taken as UTC."""
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def format_time(value: datetime) -> str:
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z")


def claim_body(claim: Claim) -> str:
    """The claim comment: a parseable marker, then one sentence for people."""
    marker = json.dumps(claim.describe(), sort_keys=True)
    return (
        f"<!-- botcore-factory:claim {marker} -->\n"
        f"Claimed by the software factory for branch `{claim.branch}` on `{claim.machine}`; "
        f"the lease runs until {claim.lease_until}."
    )


def release_body(branch: str, reason: str) -> str:
    marker = json.dumps({"branch": branch}, sort_keys=True)
    return f"<!-- botcore-factory:release {marker} -->\nReleased `{branch}`: {reason}"


def park_comment_body(claim: Claim, question: str) -> str:
    """Plain park question comment without a reserved claim marker (for gateway ``issue-comment``
    paired with ``issue-claim`` lease renewal)."""
    return f"Parked `{claim.branch}` (lease extended until {claim.lease_until}):\n\n{question}"


def park_body(claim: Claim, question: str) -> str:
    """One comment that renews a parked cell's claim lease and poses its question to the owner."""
    marker = json.dumps(claim.describe(), sort_keys=True)
    return f"<!-- botcore-factory:claim {marker} -->\n{park_comment_body(claim, question)}"


def is_factory_comment(body: str) -> bool:
    """True when ``body`` carries a botcore-factory claim or release marker on its own line
    (either at the top, as written by ``claim_body``/``release_body``, or after a prose header,
    as written by the factory gateway). Quoted lines (``> <!-- ...``) never match."""
    return _MARKER_LINE.search(body) is not None


def parse_park_question(body: str) -> tuple[str, str] | None:
    """Extract ``(branch, question)`` from a comment written by ``park_body`` or
    ``park_comment_body``, else None. Quoted replies (``> Parked ...``) never match."""
    stripped = body.lstrip()
    if is_factory_comment(stripped):
        parsed = _parse(stripped)
        if parsed is None or parsed[0] != "claim":
            return None
        match = _PARK_HEADER.search(stripped)
        return (match[1], match[2].strip()) if match else None
    match = _PARK_HEADER.match(stripped)
    return (match[1], match[2].strip()) if match else None


def _parse(body: str) -> tuple[str, dict[str, Any]] | None:
    match = _MARKER.search(body)
    if not match:
        return None
    try:
        data = json.loads(match[2])
    except ValueError:
        return None
    return (match[1], data) if isinstance(data, dict) else None


def standing_claims(comments: list[Comment]) -> list[Claim]:
    """The claims no later release ended, oldest first.

    A session that loses a claim race releases its own claim; the earlier claim it lost to must
    still stand, so a release ends only its branch's claims.
    """
    standing: list[Claim] = []
    for comment in comments:
        parsed = _parse(comment.body)
        if parsed is None:
            continue
        kind, data = parsed
        if kind == "release":
            branch = data.get("branch")
            standing = [c for c in standing if branch is not None and c.branch != branch]
            continue
        branch, machine, lease = data.get("branch"), data.get("machine"), data.get("leaseUntil")
        if (
            isinstance(branch, str)
            and branch
            and isinstance(machine, str)
            and machine
            and isinstance(lease, str)
            and lease
        ):
            try:
                parse_time(lease)
            except ValueError:
                continue  # A marker with an unreadable lease is not a claim this plugin wrote.
            standing.append(Claim(branch, machine, lease))
    return standing


def _holder(standing: list[Claim], now: datetime) -> Claim | None:
    # A branch holds its place from its first live claim, and its latest live claim says which
    # lease and machine to report, so a renewal shows the current expiry. Once that first claim
    # lapses the branch's place is its next live one: a rival that claimed in between holds.
    live_by_branch = {claim.branch: claim for claim in standing if not claim.expired(now)}
    return next(iter(live_by_branch.values()), standing[-1] if standing else None)


def current_claim(comments: list[Comment], now: datetime) -> Claim | None:
    """The earliest standing live claimant, or the latest stale record for intake."""
    return _holder(standing_claims(comments), now)


def live_claim_beside(
    comments: list[Comment],
    branch: str,
    now: datetime,
    open_pr_branches: frozenset[str] = frozenset(),
) -> Claim | None:
    """The live claim that holds the issue once ``branch`` gives up its own, if there is one.

    A lapsed claim whose branch has an open pull request counts here, though not for
    ``current_claim``: scripts/issue-claim.mjs reads it as live, so a release that took the
    label away would hide it from that reader.
    """
    live = [
        claim
        for claim in standing_claims(comments)
        if claim.branch != branch and (not claim.expired(now) or claim.branch in open_pr_branches)
    ]
    if not live:
        return None
    return next(claim for claim in reversed(live) if claim.branch == live[0].branch)
