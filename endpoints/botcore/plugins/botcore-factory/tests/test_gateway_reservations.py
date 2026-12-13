"""Pre-start issue reservations and authoritative admission verification (#4976).

Covers:
- receipt and record bindings (repo, number, exact scope, authenticated holder, generation, expiry);
- preserved route permissions and admission gates (writer tokens, cell/lane/heartbeat routes,
  closed, status:parked, unaccepted outside authors);
- atomic contention across simultaneous threads, idempotent retries without lifetime extension,
  and scope conflicts;
- conflicting active ownership (live claim, status:in-progress, open/merged closing PR);
- expiry, safe reacquisition with monotonic generations, and proving previous receipts cannot
  admit work after reacquisition or explicit release;
- tampered/forged receipts and mismatched repo, number, scope (proposal vs implementation), and
  holder (including rotated tokenId);
- changed ownership between reservation and admission;
- unavailable, truncated, stale, and scan-cached ownership evidence;
- non-side-effect invariant (no claim, no status:in-progress, no lane entry, zero GitHub writes);
- persistence across gateway restarts.
"""

from __future__ import annotations

import copy
import json
import threading
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from afd import Actor
from afd.core.commands import CommandContext
from botcore.context import ExecutionContext
from botcore.host_http import _CURRENT_TOKEN
from botcore.host_tokens import TokenRecord, TokenStore

from botcore_factory.gateway.cache import WRITES as GITHUB_WRITE_METHODS
from botcore_factory.gateway.cache import CachedGitHub
from botcore_factory.gateway.claims import claim_body
from botcore_factory.gateway.commands import ROUTES
from botcore_factory.gateway.config import GatewayConfig
from botcore_factory.gateway.github import FakeGitHub, fake_world
from botcore_factory.gateway.hosts import build_gateway_host
from botcore_factory.gateway.state import GatewayState

REPO = "lushly-dev/lushly"
OTHER_REPO = "lushly-dev/afd"
OWNER = "Falkicon"
BOT = "factory-bot[bot]"
START = datetime(2026, 12, 12, 10, 0, 0, tzinfo=UTC)


class Clock:
    """Mutable deterministic UTC clock shared by every route host in a test."""

    def __init__(self, current: datetime = START) -> None:
        self.current = current

    def __call__(self) -> datetime:
        return self.current

    def advance(self, **delta: float) -> datetime:
        self.current = self.current + timedelta(**delta)
        return self.current


class Harness:
    """Multi-route gateway test harness with real TokenStore, CachedGitHub and mutable clock."""

    def __init__(
        self,
        root: Path,
        *,
        issues: list[dict[str, Any]] | None = None,
        pulls: list[dict[str, Any]] | None = None,
        files: dict[str, str] | None = None,
        config_extra: dict[str, Any] | None = None,
        repos: list[str] | None = None,
    ) -> None:
        self.root = root
        self.data_dir = root / "data"
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.github_path = self.data_dir / "github.json"
        self.clock = Clock()
        repositories = repos or [REPO, OTHER_REPO]
        self.config = GatewayConfig(
            repositories=repositories,
            owner=OWNER,
            bot=BOT,
            owner_emails=["owner@example.com"],
            **(config_extra or {}),
        )
        default_issues = issues if issues is not None else [self._open_issue(4128)]
        fixture: dict[str, Any] = {
            "app": "factory-gateway",
            "now": self.clock.current.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "repositories": repositories,
            "bot": BOT,
            "owner": OWNER,
            "ownerEmails": ["owner@example.com"],
            "labels": [
                "status:triage",
                "status:planned",
                "status:in-progress",
                "status:deferred",
                "status:parked",
                "intake:accepted",
            ],
            "issues": default_issues,
            "pullRequests": pulls or [],
            "files": files or {},
        }
        world = fake_world(fixture, REPO)
        self.github_path.write_text(json.dumps(world, indent=2), encoding="utf-8")
        self.raw_github = FakeGitHub(self.github_path, bot=BOT)
        self.github = CachedGitHub(self.raw_github, self.config.cache.graphql_seconds)
        self.state = GatewayState(self.data_dir)
        self.store = TokenStore(self.data_dir / "tokens.json")
        self.foreman_a = self.store.issue("foreman", "agent", "foreman@shadow-1")[0]
        self.foreman_b = self.store.issue("foreman", "agent", "foreman@shadow-2")[0]
        self.session_a = self.store.issue("session", "agent", "session@shadow-1")[0]
        self.lane = self.store.issue("lane", "service", "lane@ghostwheel")[0]
        self.owner = self.store.issue("owner", "human", OWNER)[0]
        self.cell = self.store.issue("cell", "agent", "cell@shadow-1")[0]
        self._build_hosts()

    @staticmethod
    def _open_issue(number: int, **extra: Any) -> dict[str, Any]:
        return {
            "number": number,
            "state": "open",
            "title": f"Issue {number}",
            "author": {"login": OWNER, "type": "User", "id": 1, "association": "OWNER"},
            "labels": ["status:planned"],
            "assignees": [],
            "comments": [],
            "body": "Work item.",
            **extra,
        }

    def _build_hosts(self) -> None:
        ctx = ExecutionContext(self.data_dir, profile="remote-caller")
        self.hosts = {
            route: build_gateway_host(
                route,
                ctx,
                github=self.github,  # type: ignore[arg-type]
                config=self.config,
                state=self.state,
                clock=self.clock,
            )
            for route in ROUTES
        }

    def restart(self) -> None:
        """Simulate a gateway process restart reading persisted state.json and reservation.key."""
        self.state = GatewayState(self.data_dir)
        self._build_hosts()

    def edit_world(self, mutate: Any) -> None:
        data = json.loads(self.github_path.read_text(encoding="utf-8"))
        mutate(data)
        self.github_path.write_text(json.dumps(data, indent=2), encoding="utf-8")
        self.raw_github.refresh()

    def call(
        self, token: TokenRecord, command: str, *, repo: str = REPO, **arguments: Any
    ) -> dict[str, Any]:
        import asyncio

        host = self.hosts[token.route]
        actor = Actor(kind=token.kind, id=token.actor)
        ctx = CommandContext(actor=actor)
        tok = _CURRENT_TOKEN.set(token)
        try:
            result = asyncio.run(host.execute(command, {"repo": repo, **arguments}, ctx))
        finally:
            _CURRENT_TOKEN.reset(tok)
        return result.model_dump(mode="json", exclude_none=True)


def code(result: dict[str, Any]) -> str | None:
    return (result.get("error") or {}).get("code")


@pytest.fixture
def h(tmp_path: Path) -> Harness:
    return Harness(
        tmp_path,
        issues=[Harness._open_issue(4128), Harness._open_issue(4129)],
    )


# ── Bindings, readback, and non-side-effect invariant ────────────────────


def test_reserve_binds_all_fields_and_never_writes_to_github(h: Harness, monkeypatch):
    writes_called: list[str] = []
    for method in GITHUB_WRITE_METHODS:
        original = getattr(h.raw_github, method)

        def trap(*args, _name=method, _orig=original, **kwargs):
            writes_called.append(_name)
            return _orig(*args, **kwargs)

        monkeypatch.setattr(h.raw_github, method, trap)

    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    assert res["success"], res
    data = res["data"]
    assert data["created"] is True
    record = data["reservation"]
    receipt = data["receipt"]
    assert record["repo"] == REPO
    assert record["number"] == 4128
    assert record["scope"] == "proposal"
    assert record["generation"] == 1
    assert record["holder"] == {
        "actor": h.foreman_a.actor,
        "route": "foreman",
        "tokenId": h.foreman_a.id,
    }
    assert record["issuedAt"] == "2026-12-12T10:00:00Z"
    assert record["expiresAt"] == "2026-12-12T10:10:00Z"
    assert record["active"] is True
    for field in ("id", "repo", "number", "scope", "holder", "generation", "issuedAt", "expiresAt"):
        assert receipt[field] == record[field]
    assert len(receipt["signature"]) == 64

    # Authoritative readback reports reservation and live ownership, never the signed receipt.
    got = h.call(h.lane, "issue-reservation-get", number=4128)
    assert got["success"], got
    assert got["data"]["status"] == "active"
    assert got["data"]["generation"] == 1
    assert "receipt" not in got["data"]
    assert "signature" not in got["data"]["reservation"]
    assert got["data"]["ownership"]["authoritative"] is True
    assert got["data"]["ownership"]["clear"] is True

    # Reservation alone never claims the issue, adds status:in-progress, or creates a lane entry.
    assert writes_called == []
    issue = h.call(h.foreman_a, "issue-get", number=4128)
    assert issue["data"]["labels"] == ["status:planned"]
    assert "claim" not in issue["data"]
    assert h.raw_github.ref(REPO, "refs/factory/queue/4128") is None


# ── Preserved permissions and admission gates ────────────────────────────


def test_route_permissions_and_writer_tokens_are_preserved(h: Harness):
    assert "issue-reserve" not in ROUTES["cell"]
    assert "issue-reserve" not in ROUTES["lane"]
    assert "issue-reserve" not in ROUTES["heartbeat"]
    assert "issue-reservation-release" not in ROUTES["cell"]
    assert "issue-reservation-release" not in ROUTES["lane"]
    assert "issue-reservation-get" not in ROUTES["heartbeat"]
    assert "issue-reservation-verify" not in ROUTES["heartbeat"]

    assert code(h.call(h.cell, "issue-reserve", number=4128, scope="proposal")) == (
        "COMMAND_NOT_FOUND"
    )
    assert code(h.call(h.lane, "issue-reserve", number=4128, scope="proposal")) == (
        "COMMAND_NOT_FOUND"
    )

    # Branch-scoped writer tokens cannot reserve or release issues.
    issued = h.call(h.session_a, "writer-issue", branch="fix/x")
    writer = h.store.verify(issued["data"]["token"])
    assert writer is not None
    assert code(h.call(writer, "issue-reserve", number=4128, scope="proposal")) == "FORBIDDEN"
    assert code(h.call(writer, "issue-reservation-release", number=4128)) == "FORBIDDEN"


def test_existing_admission_gates_block_reservation(tmp_path: Path):
    trust_json = json.dumps(
        {
            "schemaVersion": 1,
            "issues": [{"kind": "user", "login": OWNER, "id": 1}],
        }
    )
    harness = Harness(
        tmp_path,
        issues=[
            Harness._open_issue(1, state="closed"),
            Harness._open_issue(2, labels=["status:parked"]),
            Harness._open_issue(
                3,
                author={"login": "outsider", "type": "User", "id": 999, "association": "NONE"},
                labels=["status:planned"],
            ),
            Harness._open_issue(
                4,
                author={"login": "outsider", "type": "User", "id": 999, "association": "NONE"},
                labels=["status:planned", "intake:accepted"],
                acceptedAt="2026-12-12T09:00:00Z",
                editedAt="2026-12-12T09:30:00Z",  # Edited after acceptance -> void.
            ),
        ],
        files={"scripts/policy/trusted-authors.json": trust_json},
        config_extra={"trustedAuthors": {REPO: "scripts/policy/trusted-authors.json"}},
    )
    assert code(harness.call(harness.foreman_a, "issue-reserve", number=1, scope="proposal")) == (
        "ISSUE_CLOSED"
    )
    assert code(harness.call(harness.foreman_a, "issue-reserve", number=2, scope="proposal")) == (
        "NOT_DISPATCHABLE"
    )
    assert code(harness.call(harness.foreman_a, "issue-reserve", number=3, scope="proposal")) == (
        "NOT_DISPATCHABLE"
    )
    assert code(harness.call(harness.foreman_a, "issue-reserve", number=4, scope="proposal")) == (
        "NOT_DISPATCHABLE"
    )
    assert code(harness.call(harness.foreman_a, "issue-reserve", number=999, scope="proposal")) == (
        "NOT_FOUND"
    )
    assert (
        code(
            harness.call(
                harness.foreman_a,
                "issue-reserve",
                repo="other/unserved",
                number=1,
                scope="proposal",
            )
        )
        == "REPO_NOT_ALLOWED"
    )
    assert (
        code(
            harness.call(
                harness.foreman_a,
                "issue-reserve",
                number=4,
                scope="proposal",
                ttl_seconds=7200,  # > default maxTtlSeconds (3600)
            )
        )
        == "VALIDATION_ERROR"
    )


# ── Atomicity, contention, and idempotent retry ──────────────────────────


def test_simultaneous_contenders_yield_exactly_one_winner(h: Harness):
    contenders = [
        h.foreman_a,
        h.foreman_b,
        h.session_a,
        h.owner,
    ]
    barrier = threading.Barrier(len(contenders))
    outcomes: list[dict[str, Any]] = [{} for _ in contenders]

    def worker(idx: int, token: TokenRecord) -> None:
        barrier.wait()
        outcomes[idx] = h.call(token, "issue-reserve", number=4128, scope="proposal")

    threads = [threading.Thread(target=worker, args=(i, tok)) for i, tok in enumerate(contenders)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=10)

    winners = [o for o in outcomes if o.get("success") is True]
    losers = [o for o in outcomes if o.get("success") is False]
    assert len(winners) == 1, outcomes
    assert len(losers) == len(contenders) - 1
    assert winners[0]["data"]["reservation"]["generation"] == 1
    assert all(code(loser) == "ALREADY_RESERVED" for loser in losers)


def test_idempotent_retry_returns_same_reservation_without_extending_lifetime(h: Harness):
    first = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    assert first["success"]
    h.clock.advance(seconds=240)  # 4 minutes later, still active.

    retry = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=1800)
    assert retry["success"]
    assert retry["data"]["created"] is False
    assert retry["data"]["reservation"] == first["data"]["reservation"]
    assert retry["data"]["receipt"] == first["data"]["receipt"]
    assert retry["data"]["reservation"]["expiresAt"] == "2026-12-12T10:10:00Z"

    # Same holder requesting a different scope is a conflict, not an idempotent retry.
    diff_scope = h.call(h.foreman_a, "issue-reserve", number=4128, scope="implementation")
    assert code(diff_scope) == "ALREADY_RESERVED"

    # Different holder requesting the same scope is also a conflict.
    diff_holder = h.call(h.foreman_b, "issue-reserve", number=4128, scope="proposal")
    assert code(diff_holder) == "ALREADY_RESERVED"


# ── Conflicting active ownership at reserve time ─────────────────────────


def test_conflicting_active_ownership_rejects_reservation(tmp_path: Path):
    live_claim_comment = {
        "id": 1001,
        "author": BOT,
        "at": "2026-12-12T09:30:00Z",
        "body": claim_body(
            {"branch": "fleet/10", "machine": "shadow-1"},
            START + timedelta(hours=12),
            status="status:planned",
        ),
    }
    harness = Harness(
        tmp_path,
        issues=[
            Harness._open_issue(10, comments=[live_claim_comment]),
            Harness._open_issue(11, labels=["status:in-progress"]),
            Harness._open_issue(12),
            Harness._open_issue(13),
            Harness._open_issue(14),
        ],
        pulls=[
            {"number": 50, "state": "open", "head": "a" * 40, "closes": [12]},
            {
                "number": 51,
                "state": "merged",
                "mergedAt": "2026-12-12T09:00:00Z",
                "head": "b" * 40,
                "closes": [13],
            },
            {"number": 52, "state": "closed", "merged": False, "head": "c" * 40, "closes": [14]},
        ],
    )
    # Live claim, manual status:in-progress, open PR, and merged PR all conflict.
    for num, expected_kind in (
        (10, "claim"),
        (11, "in-progress-label"),
        (12, "open-pr"),
        (13, "merged-pr"),
    ):
        res = harness.call(harness.foreman_a, "issue-reserve", number=num, scope="proposal")
        assert code(res) == "OWNERSHIP_CONFLICT", (num, res)
        kinds = {c["kind"] for c in res["error"]["details"]["conflicts"]}
        assert expected_kind in kinds

    # An unmerged closed PR does NOT block reservation.
    ok = harness.call(harness.foreman_a, "issue-reserve", number=14, scope="proposal")
    assert ok["success"], ok


# ── Expiry, release, safe reacquisition, and stale receipts ──────────────


def test_expiry_and_reacquisition_invalidate_previous_receipt(h: Harness):
    first = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=300)
    assert first["success"]
    receipt_gen1 = first["data"]["receipt"]

    # Valid before expiry.
    ok = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt_gen1,
    )
    assert ok["success"] and ok["data"]["admitted"] is True

    # At exact expiry boundary, receipt is expired (fail closed).
    h.clock.advance(seconds=300)
    expired = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt_gen1,
    )
    assert code(expired) == "RESERVATION_EXPIRED"
    got = h.call(h.foreman_a, "issue-reservation-get", number=4128)
    assert got["data"]["status"] == "expired"

    # Safe reacquisition by a new contender bumps generation to 2.
    second = h.call(h.foreman_b, "issue-reserve", number=4128, scope="proposal", ttl_seconds=300)
    assert second["success"] and second["data"]["created"] is True
    assert second["data"]["reservation"]["generation"] == 2
    receipt_gen2 = second["data"]["receipt"]

    # Generation 1 receipt cannot admit work after reacquisition (even checked by owner/lane).
    stale_owner = h.call(
        h.owner,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt_gen1,
        expected_holder=receipt_gen1["holder"],
    )
    assert code(stale_owner) == "RESERVATION_STALE"
    assert stale_owner["error"]["details"]["receiptGeneration"] == 1
    assert stale_owner["error"]["details"]["currentGeneration"] == 2

    # Generation 2 receipt admits work for foreman_b.
    admitted = h.call(
        h.foreman_b,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt_gen2,
    )
    assert admitted["success"] and admitted["data"]["admitted"] is True

    # Even when the SAME holder reacquires the SAME scope after expiry, gen 2 receipt is stale.
    h.clock.advance(seconds=301)
    third = h.call(h.foreman_b, "issue-reserve", number=4128, scope="proposal", ttl_seconds=300)
    assert third["success"] and third["data"]["reservation"]["generation"] == 3
    old_same_holder = h.call(
        h.foreman_b,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt_gen2,
    )
    assert code(old_same_holder) == "RESERVATION_STALE"


def test_release_guards_holder_and_keeps_generation_monotonic(h: Harness):
    first = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=300)
    receipt1 = first["data"]["receipt"]

    # Non-holder cannot release.
    assert code(h.call(h.foreman_b, "issue-reservation-release", number=4128)) == "NOT_HOLDER"
    # Wrong expected generation is refused.
    assert (
        code(h.call(h.foreman_a, "issue-reservation-release", number=4128, generation=2))
        == "RESERVATION_STALE"
    )

    # Holder releases cleanly; retry is idempotent with changed=False.
    rel = h.call(h.foreman_a, "issue-reservation-release", number=4128, generation=1)
    assert rel["success"] and rel["data"]["changed"] is True and rel["data"]["generation"] == 1
    again = h.call(h.foreman_a, "issue-reservation-release", number=4128)
    assert again["success"] and again["data"]["changed"] is False

    # Released receipt cannot admit work.
    assert (
        code(
            h.call(
                h.foreman_a,
                "issue-reservation-verify",
                number=4128,
                scope="proposal",
                receipt=receipt1,
            )
        )
        == "RESERVATION_STALE"
    )

    # Reacquisition increments generation to 2, and owner can force-release it.
    second = h.call(h.foreman_b, "issue-reserve", number=4128, scope="implementation")
    assert second["success"] and second["data"]["reservation"]["generation"] == 2
    forced = h.call(h.owner, "issue-reservation-release", number=4128, force=True)
    assert forced["success"] and forced["data"]["changed"] is True


# ── Tampered receipts and mismatched admission fields ────────────────────


def test_tampered_and_mismatched_receipts_are_rejected(h: Harness):
    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]

    # Forged signature.
    bad_sig = {**receipt, "signature": "0" * 64}
    assert (
        code(
            h.call(
                h.foreman_a,
                "issue-reservation-verify",
                number=4128,
                scope="proposal",
                receipt=bad_sig,
            )
        )
        == "RECEIPT_INVALID"
    )

    # Mutated bound field with original signature.
    for mutated in (
        {**receipt, "scope": "implementation"},
        {**receipt, "number": 4129},
        {**receipt, "generation": 2},
        {**receipt, "expiresAt": "2026-12-12T23:59:59Z"},
        {**receipt, "holder": {**receipt["holder"], "actor": h.foreman_b.actor}},
    ):
        assert (
            code(
                h.call(
                    h.foreman_a,
                    "issue-reservation-verify",
                    number=4128,
                    scope="proposal",
                    receipt=mutated,
                )
            )
            == "RECEIPT_INVALID"
        )

    # Proposal receipt CANNOT authorize implementation.
    wrong_scope = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="implementation",
        receipt=receipt,
    )
    assert code(wrong_scope) == "RECEIPT_MISMATCH"
    assert wrong_scope["error"]["details"]["field"] == "scope"

    # Mismatched issue number.
    wrong_num = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4129,
        scope="proposal",
        receipt=receipt,
    )
    assert code(wrong_num) == "RECEIPT_MISMATCH"
    assert wrong_num["error"]["details"]["field"] == "number"

    # Mismatched repository.
    wrong_repo = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        repo=OTHER_REPO,
        number=4128,
        scope="proposal",
        receipt=receipt,
    )
    assert code(wrong_repo) == "RECEIPT_MISMATCH"
    assert wrong_repo["error"]["details"]["field"] == "repo"

    # Mismatched authenticated holder (different actor AND rotated token with same actor).
    wrong_holder = h.call(
        h.foreman_b,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
    )
    assert code(wrong_holder) == "RECEIPT_MISMATCH"
    assert wrong_holder["error"]["details"]["field"] == "holder"

    rotated_same_actor = h.store.issue("foreman", "agent", h.foreman_a.actor)[0]
    assert (
        code(
            h.call(
                rotated_same_actor,
                "issue-reservation-verify",
                number=4128,
                scope="proposal",
                receipt=receipt,
            )
        )
        == "RECEIPT_MISMATCH"
    )
    # Passing expected_holder without tokenId from a non-lane/owner route cannot loosen tokenId.
    assert (
        code(
            h.call(
                rotated_same_actor,
                "issue-reservation-verify",
                number=4128,
                scope="proposal",
                receipt=receipt,
                expected_holder={"actor": h.foreman_a.actor, "route": "foreman"},
            )
        )
        == "RECEIPT_MISMATCH"
    )

    # Lane verifies on behalf of foreman_a with matching expected_holder, rejects wrong holder.
    lane_ok = h.call(
        h.lane,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        expected_holder=receipt["holder"],
    )
    assert lane_ok["success"] and lane_ok["data"]["admitted"] is True
    lane_wrong = h.call(
        h.lane,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        expected_holder={"actor": h.foreman_b.actor, "route": "foreman"},
    )
    assert code(lane_wrong) == "RECEIPT_MISMATCH"


# ── Changed ownership between reservation and admission ──────────────────


@pytest.mark.parametrize(
    "mutation,expected_code",
    [
        ("claim", "OWNERSHIP_CONFLICT"),
        ("in_progress", "OWNERSHIP_CONFLICT"),
        ("open_pr", "OWNERSHIP_CONFLICT"),
        ("closed", "ISSUE_CLOSED"),
        ("parked", "NOT_DISPATCHABLE"),
        ("assigned", "OWNERSHIP_CONFLICT"),
        ("deferred", "OWNERSHIP_CHANGED"),
    ],
)
def test_changed_ownership_rejects_admission(h: Harness, mutation: str, expected_code: str):
    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]

    def mutate(data: dict[str, Any]) -> None:
        issue = next(i for i in data["issues"] if i["number"] == 4128)
        if mutation == "claim":
            issue["comments"].append(
                {
                    "id": 9901,
                    "author": BOT,
                    "at": "2026-12-12T10:02:00Z",
                    "body": claim_body(
                        {"branch": "lush/manual", "machine": "shadow-2"},
                        START + timedelta(hours=12),
                        status="status:planned",
                    ),
                }
            )
        elif mutation == "in_progress":
            issue["labels"] = ["status:in-progress"]
        elif mutation == "open_pr":
            data["pullRequests"].append(
                {"number": 77, "state": "open", "head": "d" * 40, "closes": [4128]}
            )
        elif mutation == "closed":
            issue["state"] = "closed"
        elif mutation == "parked":
            issue["labels"] = ["status:parked"]
        elif mutation == "assigned":
            issue["assignees"] = [OWNER]
        elif mutation == "deferred":
            issue["labels"] = ["status:deferred"]

    h.edit_world(mutate)
    verdict = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
    )
    assert code(verdict) == expected_code, (mutation, verdict)


# ── Unavailable, uncertain, stale, and scan-cached ownership evidence ────


def test_unavailable_uncertain_and_stale_ownership_evidence_fail_closed(h: Harness, monkeypatch):
    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]

    # 1. GitHub unavailable fails closed on reserve, readback, and verify.
    h.edit_world(lambda d: d.__setitem__("githubUnavailable", True))
    for cmd, extra in (
        ("issue-reserve", {"number": 4129, "scope": "proposal"}),
        ("issue-reservation-get", {"number": 4128}),
        ("issue-reservation-verify", {"number": 4128, "scope": "proposal", "receipt": receipt}),
    ):
        out = h.call(h.foreman_a, cmd, **extra)
        assert code(out) == "GITHUB_UNAVAILABLE" and out["error"]["retryable"] is True
    h.edit_world(lambda d: d.__setitem__("githubUnavailable", False))

    # 2. Truncated comments -> OWNERSHIP_UNCERTAIN.
    h.edit_world(
        lambda d: next(i for i in d["issues"] if i["number"] == 4128).__setitem__(
            "commentsTruncated", True
        )
    )
    got = h.call(h.foreman_a, "issue-reservation-get", number=4128)
    assert got["data"]["ownership"]["authoritative"] is False
    assert (
        code(
            h.call(
                h.foreman_a,
                "issue-reservation-verify",
                number=4128,
                scope="proposal",
                receipt=receipt,
            )
        )
        == "OWNERSHIP_UNCERTAIN"
    )
    h.edit_world(
        lambda d: next(i for i in d["issues"] if i["number"] == 4128).pop("commentsTruncated")
    )

    # 3. Truncated closedBy -> OWNERSHIP_UNCERTAIN.
    h.edit_world(
        lambda d: next(i for i in d["issues"] if i["number"] == 4128).__setitem__(
            "closedByTruncated", True
        )
    )
    assert (
        code(
            h.call(
                h.foreman_a,
                "issue-reservation-verify",
                number=4128,
                scope="proposal",
                receipt=receipt,
            )
        )
        == "OWNERSHIP_UNCERTAIN"
    )
    h.edit_world(
        lambda d: next(i for i in d["issues"] if i["number"] == 4128).pop("closedByTruncated")
    )

    # 4. Unreadable linked PR (pull() returns None for a PR number listed in closedBy).
    real_issue = h.raw_github.issue

    def issue_with_ghost_pr(repo: str, number: int) -> dict[str, Any] | None:
        item = real_issue(repo, number)
        if item is not None and number == 4128:
            item["closedBy"] = [9999]
        return item

    monkeypatch.setattr(h.raw_github, "issue", issue_with_ghost_pr)
    assert (
        code(
            h.call(
                h.foreman_a,
                "issue-reservation-verify",
                number=4128,
                scope="proposal",
                receipt=receipt,
            )
        )
        == "OWNERSHIP_UNCERTAIN"
    )
    monkeypatch.setattr(h.raw_github, "issue", real_issue)

    # 5. Stale observedAt timestamp -> OWNERSHIP_EVIDENCE_STALE.
    h.edit_world(
        lambda d: next(i for i in d["issues"] if i["number"] == 4128).__setitem__(
            "observedAt",
            "2026-12-12T09:50:00Z",  # 600s old > default 30s
        )
    )
    stale_out = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
    )
    assert code(stale_out) == "OWNERSHIP_EVIDENCE_STALE"

    # 6. Future observedAt past clock skew -> OWNERSHIP_EVIDENCE_STALE.
    h.edit_world(
        lambda d: next(i for i in d["issues"] if i["number"] == 4128).__setitem__(
            "observedAt", "2026-12-12T10:05:00Z"
        )
    )
    assert (
        code(
            h.call(
                h.foreman_a,
                "issue-reservation-verify",
                number=4128,
                scope="proposal",
                receipt=receipt,
            )
        )
        == "OWNERSHIP_EVIDENCE_STALE"
    )


def test_readback_and_verify_bypass_stale_repository_scan_cache(h: Harness):
    # Warm CachedGitHub's scan cache while issue 4128 is clean.
    assert h.call(h.foreman_a, "claim-list")["data"]["claims"] == []
    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]

    # An outside claim lands on GitHub while CachedGitHub's scan cache still shows no claims.
    h.edit_world(
        lambda d: next(i for i in d["issues"] if i["number"] == 4128)["comments"].append(
            {
                "id": 9955,
                "author": BOT,
                "at": "2026-12-12T10:00:05Z",
                "body": claim_body(
                    {"branch": "lush/outside", "machine": "shadow-3"},
                    START + timedelta(hours=12),
                    status="status:planned",
                ),
            }
        )
    )
    assert h.call(h.foreman_a, "claim-list")["data"]["claims"] == []  # Scan cache is still stale.

    # Authoritative readback and verify bypass the scan cache and see the live claim.
    got = h.call(h.foreman_a, "issue-reservation-get", number=4128)
    assert got["data"]["ownership"]["clear"] is False
    assert len(got["data"]["ownership"]["liveClaims"]) == 1
    assert (
        code(
            h.call(
                h.foreman_a,
                "issue-reservation-verify",
                number=4128,
                scope="proposal",
                receipt=receipt,
            )
        )
        == "OWNERSHIP_CONFLICT"
    )


# ── Persistence across gateway restart ───────────────────────────────────


def test_reservations_generation_and_signing_key_survive_restart(h: Harness):
    first = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=300)
    receipt1 = copy.deepcopy(first["data"]["receipt"])

    h.restart()

    verified = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt1,
    )
    assert verified["success"] and verified["data"]["admitted"] is True

    h.clock.advance(seconds=301)
    reacquired = h.call(h.foreman_b, "issue-reserve", number=4128, scope="proposal")
    assert reacquired["success"] and reacquired["data"]["reservation"]["generation"] == 2
    assert (
        code(
            h.call(
                h.owner,
                "issue-reservation-verify",
                number=4128,
                scope="proposal",
                receipt=receipt1,
                expected_holder=receipt1["holder"],
            )
        )
        == "RESERVATION_STALE"
    )


# ── Review regression tests (concurrency, security, evidence, crash safety) ──


def test_malformed_and_naive_observed_at_fail_closed(h: Harness):
    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]

    for bad_stamp in ("not-a-timestamp", "2026-12-12T10:00:00"):
        h.edit_world(
            lambda d, s=bad_stamp: next(i for i in d["issues"] if i["number"] == 4128).__setitem__(
                "observedAt", s
            )
        )
        verdict = h.call(
            h.foreman_a,
            "issue-reservation-verify",
            number=4128,
            scope="proposal",
            receipt=receipt,
        )
        assert code(verdict) == "OWNERSHIP_EVIDENCE_STALE", (bad_stamp, verdict)


@pytest.mark.parametrize("during_read", ["release", "expire", "reacquire"])
def test_verify_rechecks_slot_after_github_read(h: Harness, monkeypatch, during_read: str):
    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=300)
    receipt = res["data"]["receipt"]
    real_issue = h.raw_github.issue
    fired = {"done": False}

    def slow_issue(repo: str, number: int) -> dict[str, Any] | None:
        item = real_issue(repo, number)
        if not fired["done"] and number == 4128:
            fired["done"] = True
            if during_read == "release":
                rel = h.call(h.foreman_a, "issue-reservation-release", number=4128)
                assert rel["success"] and rel["data"]["changed"] is True
            elif during_read == "expire":
                h.clock.advance(seconds=300)
            elif during_read == "reacquire":
                rel = h.call(h.foreman_a, "issue-reservation-release", number=4128)
                assert rel["success"]
                re = h.call(h.foreman_b, "issue-reserve", number=4128, scope="proposal")
                assert re["success"] and re["data"]["reservation"]["generation"] == 2
        return item

    monkeypatch.setattr(h.raw_github, "issue", slow_issue)
    verdict = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
    )
    expected = "RESERVATION_EXPIRED" if during_read == "expire" else "RESERVATION_STALE"
    assert code(verdict) == expected, (during_read, verdict)


def test_verify_does_not_create_signing_key_and_refuses_insecure_key_files(h: Harness):
    key_path = h.data_dir / "reservation.key"
    assert not key_path.exists()
    fake_receipt = {
        "version": 1,
        "id": "res_000000000000000000000000",
        "repo": REPO,
        "number": 4128,
        "scope": "proposal",
        "holder": {"actor": h.foreman_a.actor, "route": "foreman", "tokenId": h.foreman_a.id},
        "generation": 1,
        "issuedAt": "2026-12-12T10:00:00Z",
        "expiresAt": "2026-12-12T10:15:00Z",
        "signature": "0" * 64,
    }
    res = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=fake_receipt,
    )
    assert code(res) == "RECEIPT_INVALID"
    assert not key_path.exists()

    import os

    if os.name != "nt":
        key_path.write_bytes(b"k" * 32)
        os.chmod(key_path, 0o644)
        bad_perm = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal")
        assert code(bad_perm) == "RESERVATION_KEY_UNUSABLE"
        key_path.unlink()

        target = h.data_dir / "other.key"
        target.write_bytes(b"k" * 32)
        os.chmod(target, 0o600)
        key_path.symlink_to(target)
        bad_link = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal")
        assert code(bad_link) == "RESERVATION_KEY_UNUSABLE"


def test_fixture_reservations_config_does_not_collide_with_state_seed(tmp_path: Path):
    from botcore_factory.gateway.harness import apply_fixture

    fixture = {
        "app": "factory-gateway",
        "now": "2030-02-03T10:00:00Z",
        "repositories": [REPO],
        "bot": BOT,
        "owner": OWNER,
        "ownerEmails": ["owner@example.com"],
        "reservations": {"ttlSeconds": 600, "maxTtlSeconds": 1200, "maxEvidenceAgeSeconds": 20},
        "issues": [Harness._open_issue(4128)],
    }
    run_dir = tmp_path / "run"
    applied = apply_fixture(run_dir, {"fixture": fixture})
    assert applied.success, applied
    state_json = json.loads((run_dir / "state" / "state.json").read_text(encoding="utf-8"))
    assert state_json["reservations"] == {}
    cfg = GatewayConfig.model_validate_json((run_dir / "config.json").read_text(encoding="utf-8"))
    assert cfg.reservations.ttl_seconds == 600


def test_missing_closed_by_fails_uncertain_and_parked_reserve_wording(h: Harness, monkeypatch):
    real_issue = h.raw_github.issue

    def issue_without_closed_by(repo: str, number: int) -> dict[str, Any] | None:
        item = real_issue(repo, number)
        if item is not None and number == 4128:
            item.pop("closedBy", None)
        return item

    monkeypatch.setattr(h.raw_github, "issue", issue_without_closed_by)
    missing = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal")
    assert code(missing) == "OWNERSHIP_UNCERTAIN"
    assert missing["error"]["details"]["uncertainties"][0]["kind"] == "missing-closed-by"
    monkeypatch.setattr(h.raw_github, "issue", real_issue)

    h.edit_world(
        lambda d: next(i for i in d["issues"] if i["number"] == 4128).__setitem__(
            "labels", ["status:parked"]
        )
    )
    parked = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal")
    assert code(parked) == "NOT_DISPATCHABLE"
    assert "nothing was reserved" in parked["error"]["message"]


def test_pre_existing_assignee_rejects_reservation_as_ownership_conflict(tmp_path: Path):
    harness = Harness(tmp_path, issues=[Harness._open_issue(4128, assignees=[OWNER])])
    res = harness.call(harness.foreman_a, "issue-reserve", number=4128, scope="proposal")
    assert code(res) == "OWNERSHIP_CONFLICT"
    assert any(c["kind"] == "assigned" for c in res["error"]["details"]["conflicts"])
    got = harness.call(harness.foreman_a, "issue-reservation-get", number=4128)
    assert got["data"]["ownership"]["clear"] is False


def test_evidence_age_ceiling_cannot_be_relaxed_and_slow_reads_fail_stale(h: Harness, monkeypatch):
    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]

    # Caller cannot relax max_evidence_age_seconds past the configured ceiling.
    relaxed = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        max_evidence_age_seconds=120,
    )
    assert code(relaxed) == "VALIDATION_ERROR"

    # A slow live GitHub read without observedAt still fails closed when elapsed time > max_age.
    real_issue = h.raw_github.issue

    def slow_issue(repo: str, number: int) -> dict[str, Any] | None:
        item = real_issue(repo, number)
        h.clock.advance(seconds=45)  # Exceeds default 30s ceiling during the read.
        return item

    monkeypatch.setattr(h.raw_github, "issue", slow_issue)
    stale = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
    )
    assert code(stale) == "OWNERSHIP_EVIDENCE_STALE"


def test_delegated_verify_requires_exact_token_id_and_rejects_revoked_holder(h: Harness):
    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]

    # Omitting tokenId on delegated lane verification fails closed.
    no_tid = h.call(
        h.lane,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        expected_holder={"actor": h.foreman_a.actor, "route": "foreman"},
    )
    assert code(no_tid) == "RECEIPT_MISMATCH"
    assert no_tid["error"]["details"]["field"] == "holder"

    # Revoking the holder's token between acquisition and delegated lane verification rejects it.
    h.store.revoke(h.foreman_a.id)
    revoked = h.call(
        h.lane,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        expected_holder=receipt["holder"],
    )
    assert code(revoked) == "HOLDER_REVOKED"


def test_intervening_claim_and_release_cycle_rejects_admission(h: Harness):
    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]

    # The gateway refuses the rival. Simulate an out-of-band marker from an older writer.
    holder = {"branch": "lush/intervening", "machine": "shadow-2"}
    claimed = h.call(h.foreman_b, "issue-claim", numbers=[4128], holder=holder)
    assert code(claimed) == "RESERVATION_CONFLICT"

    def inject(data):
        issue = next(i for i in data["issues"] if i["number"] == 4128)
        issue["labels"] = ["status:in-progress"]
        issue["comments"].append(
            {
                "id": 1,
                "author": BOT,
                "at": "2026-12-12T09:59:59Z",
                "body": claim_body(holder, START + timedelta(hours=12), status="status:planned"),
            }
        )

    h.edit_world(inject)
    h.clock.advance(seconds=10)
    released = h.call(h.foreman_b, "issue-release", number=4128, holder=holder, reason="abandoned")
    assert released["success"] and released["data"]["changed"] is True

    # Labels and assignees match again, but the intervening claim/release invalidates receipt.
    verdict = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
    )
    assert code(verdict) == "OWNERSHIP_CHANGED"
    assert verdict["error"]["details"]["field"] == "claimHistory"


def test_failed_state_write_does_not_poison_memory_or_acknowledge_retry(h: Harness, monkeypatch):
    import os

    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]
    real_replace = os.replace
    calls = {"n": 0}

    def flaky_replace(src, dst):
        calls["n"] += 1
        # Call 1 writes "writes" (spend); call 2 writes "reservations".
        if calls["n"] == 2:
            raise OSError("disk full")
        return real_replace(src, dst)

    monkeypatch.setattr(os, "replace", flaky_replace)
    failed = h.call(h.foreman_a, "issue-reservation-release", number=4128)
    assert failed["success"] is False and code(failed) == "COMMAND_EXECUTION_ERROR"

    # In-memory state was NOT mutated: the reservation is still active and verifiable.
    still_active = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
    )
    assert still_active["success"] and still_active["data"]["admitted"] is True

    # Retrying after the fault clears actually performs the release (changed=True).
    retried = h.call(h.foreman_a, "issue-reservation-release", number=4128)
    assert retried["success"] and retried["data"]["changed"] is True

    # And a restart agrees the reservation is released.
    h.restart()
    after_restart = h.call(h.foreman_a, "issue-reservation-get", number=4128)
    assert after_restart["data"]["status"] == "none"


def test_windows_signing_key_uses_open_private_and_refuses_acl_violation(h: Harness, monkeypatch):
    import os
    import sys
    import types

    from botcore_factory.gateway import reservations as res_mod

    calls: list[tuple[Path, bool]] = []

    def fake_open_private(path: Path, *, create: bool = False, lock: bool = False) -> int:
        calls.append((path, create))
        raise PermissionError("non-private DACL")

    class _NtOs:
        name = "nt"

        def __getattr__(self, item: str) -> Any:
            return getattr(os, item)

    fake_mod = types.ModuleType("botcore._windows_security")
    fake_mod.open_private = fake_open_private  # type: ignore[attr-defined]
    monkeypatch.setattr(res_mod, "os", _NtOs())
    monkeypatch.setitem(sys.modules, "botcore._windows_security", fake_mod)

    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal")
    assert code(res) == "RESERVATION_KEY_UNUSABLE"
    assert calls == [(h.data_dir / "reservation.key", True)]


def test_verify_rechecks_evidence_freshness_under_lock_at_decision_time(h: Harness, monkeypatch):
    from botcore_factory.gateway import reservations as res_mod

    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]
    real_inspect = res_mod._inspect_ownership

    def inspect_then_wait_on_lock(*args, **kwargs):
        result = real_inspect(*args, **kwargs)
        # Simulate waiting on state.lock for 45s after live reads already finished.
        h.clock.advance(seconds=45)
        return result

    monkeypatch.setattr(res_mod, "_inspect_ownership", inspect_then_wait_on_lock)
    stale = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
    )
    assert code(stale) == "OWNERSHIP_EVIDENCE_STALE"


def test_intervening_close_and_reopen_rejects_admission(h: Harness):
    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]

    # An intervening claim, close, and reopen hides the pre-close claim from read_claims,
    # but lastClosedAt changes and invalidates the pre-close reservation.
    h.edit_world(
        lambda d: next(i for i in d["issues"] if i["number"] == 4128).update(
            {
                "state": "open",
                "labels": ["status:planned"],
                "lastClosedAt": "2026-12-12T10:02:00Z",
                "comments": [
                    {
                        "id": 9910,
                        "author": BOT,
                        "at": "2026-12-12T10:01:00Z",
                        "body": claim_body(
                            {"branch": "lush/closed", "machine": "shadow-2"},
                            START + timedelta(hours=12),
                            status="status:planned",
                        ),
                    }
                ],
            }
        )
    )
    verdict = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
    )
    assert code(verdict) == "OWNERSHIP_CHANGED"
    assert verdict["error"]["details"]["field"] == "lastClosedAt"


# ── Request-bound authenticated admission (#5019) ───────────────────────


def _selection(
    receipt: dict[str, Any],
    *,
    repo: str = REPO,
    number: int = 4128,
    scope: str = "proposal",
    revision: str | None = None,
    purpose: str | None = "proposal",
    membership: str | None = None,
    holder: dict[str, Any] | None = None,
) -> Any:
    from botcore_factory.gateway.admission import AdmissionSelection

    return AdmissionSelection(
        repo=repo,
        number=number,
        scope=scope,
        revision=revision,
        purpose=purpose,
        membership=membership,
        holder=holder if holder is not None else copy.deepcopy(receipt["holder"]),
    )


def _resign_proof(key: bytes, proof: dict[str, Any]) -> dict[str, Any]:
    from botcore_factory.gateway.admission import sign_admission_payload

    payload = {k: v for k, v in proof.items() if k != "signature"}
    return {**payload, "signature": sign_admission_payload(key, payload)}


def test_receipt_and_local_correlation_alone_cannot_establish_request_bound_admission(
    h: Harness,
):
    """First regression (#5019): a valid reusable receipt, precise ownership observation,
    and local callback correlation alone cannot establish request-bound authenticated admission;
    the gateway must sign a versioned admission proof over a fresh one-use caller challenge."""
    from botcore_factory.gateway.admission import (
        AdmissionTrustAnchor,
        ReservationAdmissionVerifier,
    )

    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    assert res["success"], res
    receipt = res["data"]["receipt"]
    selection = _selection(receipt)
    trust = AdmissionTrustAnchor.from_key_file(h.data_dir / "reservation.key")
    verifier = ReservationAdmissionVerifier(trust)

    # 1. Legacy receipt-only verify (even with precise ownership observation) is rejected.
    legacy_ticket = verifier.begin(selection, receipt=receipt, started_at=h.clock())
    legacy_response = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
    )
    assert legacy_response["success"] and legacy_response["data"]["admitted"] is True
    assert "admissionProof" not in legacy_response["data"]
    legacy_verdict = verifier.verify(legacy_ticket, legacy_response, finished_at=h.clock())
    assert legacy_verdict.authorized is False
    assert legacy_verdict.code == "LEGACY_EVIDENCE_REJECTED"

    # 2. Local callback correlation + caller-asserted authenticated=True + valid receipt is also
    #    rejected without a gateway-signed request-bound admissionProof.
    corr_ticket = verifier.begin(selection, receipt=receipt, started_at=h.clock())
    local_only = {
        "selected": {"repo": REPO, "number": 4128, "scope": "proposal"},
        "receipt": receipt,
        "current": legacy_response["data"]["reservation"],
        "ownership": legacy_response["data"]["ownership"],
        "active": True,
        "authenticated": True,
        "observation": object(),
        "checkedAtMs": int(h.clock().timestamp() * 1000),
    }
    corr_verdict = verifier.verify(corr_ticket, local_only, finished_at=h.clock())
    assert corr_verdict.authorized is False
    assert corr_verdict.code == "LEGACY_EVIDENCE_REJECTED"

    # 3. Challenge-bound verification succeeds once with an authentic versioned admissionProof.
    ticket = verifier.begin(selection, receipt=receipt, started_at=h.clock())
    response = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        challenge=ticket.challenge,
    )
    assert response["success"], response
    proof = response["data"]["admissionProof"]
    assert proof["version"] == 1
    assert proof["kind"] == "reservation-admission-proof"
    assert proof["challenge"] == ticket.challenge
    verdict = verifier.verify(ticket, response, finished_at=h.clock())
    assert verdict.authorized is True, verdict
    assert verdict.code == "ADMITTED"
    assert verifier.outstanding_count() == 0


def test_challenge_bound_proof_rejects_versions_downgrade_legacy_malformed_and_missing_trust(
    h: Harness,
):
    from botcore_factory.gateway.admission import (
        AdmissionTrustAnchor,
        ReservationAdmissionVerifier,
        key_id_for,
    )

    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]
    selection = _selection(receipt)
    key_bytes = (h.data_dir / "reservation.key").read_bytes()
    trust = AdmissionTrustAnchor.from_key_bytes(key_bytes)
    verifier = ReservationAdmissionVerifier(trust)

    # Gateway rejects malformed/weak challenges before running verification.
    for bad_challenge in (
        "",
        "short",
        "a" * 31,
        "a" * 129,
        "bad challenge with spaces " + "x" * 20,
    ):
        rejected = h.call(
            h.foreman_a,
            "issue-reservation-verify",
            number=4128,
            scope="proposal",
            receipt=receipt,
            challenge=bad_challenge,
        )
        assert rejected["success"] is False
        assert code(rejected) == "VALIDATION_ERROR"

    def fresh_valid() -> tuple[Any, dict[str, Any]]:
        ticket = verifier.begin(selection, receipt=receipt, started_at=h.clock())
        resp = h.call(
            h.foreman_a,
            "issue-reservation-verify",
            number=4128,
            scope="proposal",
            receipt=receipt,
            challenge=ticket.challenge,
        )
        assert resp["success"], resp
        return ticket, resp

    # Missing, downgraded, future, string, and boolean versions are all rejected.
    for mutate, expected_code in [
        (lambda p: p.pop("version"), "UNSUPPORTED_VERSION"),
        (lambda p: p.__setitem__("version", 0), "UNSUPPORTED_VERSION"),
        (lambda p: p.__setitem__("version", 2), "UNSUPPORTED_VERSION"),
        (lambda p: p.__setitem__("version", "1"), "UNSUPPORTED_VERSION"),
        (lambda p: p.__setitem__("version", True), "UNSUPPORTED_VERSION"),
        (lambda p: p.__setitem__("kind", "receipt"), "MALFORMED_PROOF"),
        (lambda p: p.__setitem__("algorithm", "none"), "UNSUPPORTED_ALGORITHM"),
        (lambda p: p.__setitem__("extra", "nope"), "MALFORMED_PROOF"),
        (lambda p: p.pop("inputs"), "MALFORMED_PROOF"),
    ]:
        ticket, resp = fresh_valid()
        proof = copy.deepcopy(resp["data"]["admissionProof"])
        mutate(proof)
        proof = _resign_proof(key_bytes, proof)
        verdict = verifier.verify(ticket, proof, finished_at=h.clock())
        assert verdict.authorized is False, expected_code
        assert verdict.code == expected_code

    # Tampered signature fails cryptographic verification.
    ticket, resp = fresh_valid()
    tampered = copy.deepcopy(resp["data"]["admissionProof"])
    tampered["signature"] = ("0" if tampered["signature"][0] != "0" else "1") + tampered[
        "signature"
    ][1:]
    v_sig = verifier.verify(ticket, tampered, finished_at=h.clock())
    assert v_sig.authorized is False and v_sig.code == "INVALID_SIGNATURE"

    # Raw receipt presented alone is rejected as legacy evidence.
    ticket, _ = fresh_valid()
    v_legacy = verifier.verify(ticket, receipt, finished_at=h.clock())
    assert v_legacy.authorized is False and v_legacy.code == "LEGACY_EVIDENCE_REJECTED"

    # Outer CommandResult wrapper tampering disagrees with signed proof.
    ticket, resp = fresh_valid()
    spoofed_wrapper = copy.deepcopy(resp)
    spoofed_wrapper["data"]["ownership"]["clear"] = False
    v_wrap = verifier.verify(ticket, spoofed_wrapper, finished_at=h.clock())
    assert v_wrap.authorized is False and v_wrap.code == "RESPONSE_MISMATCH"

    # Missing trust anchor, empty trust anchor, wrong key, and pinned keyId mismatch all fail.
    for bad_trust, expected in [
        (None, "MISSING_TRUST"),
        (AdmissionTrustAnchor(), "MISSING_TRUST"),
        (AdmissionTrustAnchor.from_key_bytes(b"z" * 32), "UNTRUSTED_KEY"),
        (
            AdmissionTrustAnchor.from_key_bytes(key_bytes, pinned_key_id=key_id_for(b"y" * 32)),
            "UNTRUSTED_KEY",
        ),
    ]:
        untrusted = ReservationAdmissionVerifier(bad_trust)
        ticket = untrusted.begin(selection, receipt=receipt, started_at=h.clock())
        resp = h.call(
            h.foreman_a,
            "issue-reservation-verify",
            number=4128,
            scope="proposal",
            receipt=receipt,
            challenge=ticket.challenge,
        )
        verdict = untrusted.verify(ticket, resp, finished_at=h.clock())
        assert verdict.authorized is False and verdict.code == expected


def test_challenge_bound_proof_rejects_altered_inputs_results_and_holder_substitution(
    h: Harness,
):
    from botcore_factory.gateway.admission import (
        AdmissionTrustAnchor,
        ReservationAdmissionVerifier,
    )

    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]
    selection = _selection(receipt)
    key_bytes = (h.data_dir / "reservation.key").read_bytes()
    verifier = ReservationAdmissionVerifier(AdmissionTrustAnchor.from_key_bytes(key_bytes))

    other_holder = {"actor": h.foreman_b.actor, "route": "foreman", "tokenId": h.foreman_b.id}
    no_token_holder = {"actor": h.foreman_a.actor, "route": "foreman"}

    # Even with a valid signature (testing verifier-side binding checks directly), any altered
    # input, holder substitution, inactive reservation, or non-clear ownership is rejected.
    cases: list[tuple[Any, str]] = [
        (lambda p: p["inputs"].__setitem__("repo", OTHER_REPO), "INPUT_MISMATCH"),
        (lambda p: p["inputs"].__setitem__("number", 4129), "INPUT_MISMATCH"),
        (lambda p: p["inputs"].__setitem__("scope", "implementation"), "SCOPE_MISMATCH"),
        (lambda p: p["inputs"].__setitem__("receiptId", "res_other"), "INPUT_MISMATCH"),
        (lambda p: p["inputs"].__setitem__("generation", 2), "GENERATION_MISMATCH"),
        (
            lambda p: p["inputs"].__setitem__("receiptExpiresAt", "2026-12-12T10:20:00Z"),
            "EXPIRY_MISMATCH",
        ),
        (lambda p: p["inputs"].__setitem__("receiptHolder", other_holder), "HOLDER_MISMATCH"),
        (lambda p: p["inputs"].__setitem__("maxEvidenceAgeSeconds", 15), "INPUT_MISMATCH"),
        (lambda p: p.__setitem__("holder", other_holder), "HOLDER_MISMATCH"),
        (lambda p: p.__setitem__("holder", no_token_holder), "HOLDER_MISMATCH"),
        (lambda p: p.__setitem__("caller", other_holder), "HOLDER_MISMATCH"),
        (lambda p: p["result"]["reservation"].__setitem__("active", False), "INACTIVE_RESERVATION"),
        (lambda p: p["result"]["reservation"].__setitem__("generation", 2), "RESERVATION_MISMATCH"),
        (
            lambda p: p["result"]["reservation"].__setitem__("holder", other_holder),
            "RESERVATION_MISMATCH",
        ),
        (lambda p: p["result"]["ownership"].__setitem__("clear", False), "OWNERSHIP_CONFLICT"),
        (
            lambda p: p["result"]["ownership"].__setitem__("authoritative", False),
            "OWNERSHIP_UNCERTAIN",
        ),
        (
            lambda p: p["result"]["ownership"].__setitem__(
                "uncertainties", [{"kind": "truncated-comments"}]
            ),
            "OWNERSHIP_UNCERTAIN",
        ),
        (
            lambda p: p["result"]["ownership"].__setitem__(
                "liveClaims", [{"holder": {"branch": "b", "machine": "m"}}]
            ),
            "OWNERSHIP_CONFLICT",
        ),
        (
            lambda p: p["result"]["ownership"].__setitem__("openLinkedPrs", [99]),
            "OWNERSHIP_CONFLICT",
        ),
        (
            lambda p: p["result"]["ownership"].__setitem__("assignees", [OWNER]),
            "OWNERSHIP_CONFLICT",
        ),
        (
            lambda p: p["result"]["ownership"].update(
                {"labels": ["status:in-progress"], "statusLabels": ["status:in-progress"]}
            ),
            "OWNERSHIP_CONFLICT",
        ),
        (lambda p: p["result"]["ownership"].__setitem__("parked", True), "OWNERSHIP_CONFLICT"),
        (
            lambda p: p["result"]["ownership"].__setitem__("issueState", "closed"),
            "OWNERSHIP_CONFLICT",
        ),
    ]
    for mutate, expected_code in cases:
        ticket = verifier.begin(selection, receipt=receipt, started_at=h.clock())
        resp = h.call(
            h.foreman_a,
            "issue-reservation-verify",
            number=4128,
            scope="proposal",
            receipt=receipt,
            challenge=ticket.challenge,
        )
        assert resp["success"], resp
        altered = copy.deepcopy(resp["data"]["admissionProof"])
        mutate(altered)
        signed = _resign_proof(key_bytes, altered)
        verdict = verifier.verify(ticket, signed, finished_at=h.clock())
        assert verdict.authorized is False, expected_code
        assert verdict.code == expected_code

    # Delegated lane verification succeeds when expected_holder is bound on both sides.
    delegated_ticket = verifier.begin(
        selection,
        receipt=receipt,
        started_at=h.clock(),
        expected_holder=receipt["holder"],
    )
    delegated_resp = h.call(
        h.lane,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        expected_holder=receipt["holder"],
        challenge=delegated_ticket.challenge,
    )
    assert delegated_resp["success"], delegated_resp
    delegated_verdict = verifier.verify(delegated_ticket, delegated_resp, finished_at=h.clock())
    assert delegated_verdict.authorized is True and delegated_verdict.code == "ADMITTED"


def test_challenge_replay_and_concurrent_reuse_rejected_at_same_timestamp_and_generation(
    h: Harness,
):
    from botcore_factory.gateway.admission import (
        AdmissionTrustAnchor,
        ReservationAdmissionVerifier,
    )

    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]
    selection = _selection(receipt)
    verifier = ReservationAdmissionVerifier(
        AdmissionTrustAnchor.from_key_file(h.data_dir / "reservation.key")
    )

    # 1. Sequential replay at the exact same timestamp and generation is rejected.
    ticket1 = verifier.begin(selection, receipt=receipt, started_at=h.clock())
    resp1 = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        challenge=ticket1.challenge,
    )
    first = verifier.verify(ticket1, resp1, finished_at=h.clock())
    replay = verifier.verify(ticket1, resp1, finished_at=h.clock())
    assert first.authorized is True and first.code == "ADMITTED"
    assert replay.authorized is False and replay.code == "CHALLENGE_REPLAY_OR_UNKNOWN"

    # 2. A fresh verification at the same timestamp and generation requires a fresh challenge.
    ticket2 = verifier.begin(selection, receipt=receipt, started_at=h.clock())
    assert ticket2.challenge != ticket1.challenge
    # Presenting ticket1's proof against ticket2 fails CHALLENGE_MISMATCH and burns ticket2.
    cross = verifier.verify(ticket2, resp1, finished_at=h.clock())
    assert cross.authorized is False and cross.code == "CHALLENGE_MISMATCH"
    # Even a fresh proof for ticket2 cannot reuse ticket2 once it was burned.
    resp2 = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        challenge=ticket2.challenge,
    )
    burned = verifier.verify(ticket2, resp2, finished_at=h.clock())
    assert burned.authorized is False and burned.code == "CHALLENGE_REPLAY_OR_UNKNOWN"

    # 3. Concurrent reuse across threads admits at most one winner at identical clock/generation.
    ticket3 = verifier.begin(selection, receipt=receipt, started_at=h.clock())
    resp3 = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        challenge=ticket3.challenge,
    )
    workers = 8
    barrier = threading.Barrier(workers)
    verdicts: list[Any] = [None] * workers

    def race(idx: int) -> None:
        barrier.wait()
        verdicts[idx] = verifier.verify(ticket3, resp3, finished_at=h.clock())

    threads = [threading.Thread(target=race, args=(i,)) for i in range(workers)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    winners = [v for v in verdicts if v.authorized]
    losers = [v for v in verdicts if not v.authorized]
    assert len(winners) == 1 and winners[0].code == "ADMITTED"
    assert len(losers) == workers - 1
    assert all(v.code == "CHALLENGE_REPLAY_OR_UNKNOWN" for v in losers)


def test_lossless_expiry_request_interval_zero_grace_and_selection_vectors(h: Harness):
    """Covers Trillium's lossless boundary vectors: expiresAt - 1ms/1us vs expiresAt,
    lossless request interval [started, finished], zero clock-skew grace, and exact selection."""
    from botcore_factory.gateway.admission import (
        AdmissionTrustAnchor,
        ReservationAdmissionVerifier,
    )

    # Start on a sub-second timestamp so any whole-second truncation would be caught immediately.
    h.clock.current = datetime(2026, 12, 12, 10, 0, 0, 250_000, tzinfo=UTC)
    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    assert res["success"], res
    receipt = res["data"]["receipt"]
    assert receipt["issuedAt"] == "2026-12-12T10:00:00.250000Z"
    assert receipt["expiresAt"] == "2026-12-12T10:10:00.250000Z"

    selection = _selection(receipt)
    key_bytes = (h.data_dir / "reservation.key").read_bytes()
    verifier = ReservationAdmissionVerifier(AdmissionTrustAnchor.from_key_bytes(key_bytes))

    # 1. Exact expiresAt - 1ms and expiresAt - 1us are valid; exact expiresAt is expired.
    for delta in (timedelta(milliseconds=1), timedelta(microseconds=1)):
        h.clock.current = datetime(2026, 12, 12, 10, 10, 0, 250_000, tzinfo=UTC) - delta
        ticket = verifier.begin(selection, receipt=receipt, started_at=h.clock())
        resp = h.call(
            h.foreman_a,
            "issue-reservation-verify",
            number=4128,
            scope="proposal",
            receipt=receipt,
            challenge=ticket.challenge,
        )
        assert resp["success"], resp
        verdict = verifier.verify(ticket, resp, finished_at=h.clock())
        assert verdict.authorized is True, verdict

    # Proof checked at expiresAt - 1us but finished at exact expiresAt -> RESERVATION_EXPIRED.
    h.clock.current = datetime(2026, 12, 12, 10, 10, 0, 249_999, tzinfo=UTC)
    t_edge = verifier.begin(selection, receipt=receipt, started_at=h.clock())
    r_edge = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        challenge=t_edge.challenge,
    )
    assert r_edge["success"]
    v_edge = verifier.verify(
        t_edge,
        r_edge,
        finished_at=datetime(2026, 12, 12, 10, 10, 0, 250_000, tzinfo=UTC),
    )
    assert v_edge.authorized is False and v_edge.code == "RESERVATION_EXPIRED"

    # Exact expiresAt on gateway -> refused RESERVATION_EXPIRED with authentic refusal proof.
    h.clock.current = datetime(2026, 12, 12, 10, 10, 0, 250_000, tzinfo=UTC)
    t_exp = verifier.begin(selection, receipt=receipt, started_at=h.clock())
    r_exp = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        challenge=t_exp.challenge,
    )
    assert code(r_exp) == "RESERVATION_EXPIRED"
    v_exp = verifier.verify(t_exp, r_exp, finished_at=h.clock())
    assert v_exp.authorized is False and v_exp.code == "ADMISSION_REFUSED"
    assert v_exp.details.get("proofAuthenticated") is True

    # 2. Lossless request interval [started, finished] (zero rounding, zero grace).
    h.clock.current = datetime(2026, 12, 12, 10, 1, 0, 500_000, tzinfo=UTC)
    # The clock rewind made 4128 active again. Release it before the overlapping vector.
    assert h.call(h.foreman_a, "issue-reservation-release", number=4128)["success"]
    # Re-reserve on issue 4129 at 10:01:00.500000Z with explicit revision & membership.
    res2 = h.call(
        h.foreman_a,
        "issue-reserve",
        number=4129,
        scope="proposal",
        ttl_seconds=600,
        revision="rev-1",
        membership="4128,4129",
    )
    receipt2 = res2["data"]["receipt"]
    sel2 = _selection(receipt2, number=4129, revision="rev-1", membership="4128,4129")

    # checkedAt 1us BEFORE started_at (same second!) -> rejected.
    t_before = verifier.begin(
        sel2,
        receipt=receipt2,
        started_at=datetime(2026, 12, 12, 10, 1, 0, 500_001, tzinfo=UTC),
    )
    r_before = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4129,
        scope="proposal",
        receipt=receipt2,
        revision="rev-1",
        membership="4128,4129",
        challenge=t_before.challenge,
    )
    assert r_before["success"]
    v_before = verifier.verify(
        t_before,
        r_before,
        finished_at=datetime(2026, 12, 12, 10, 1, 0, 600_000, tzinfo=UTC),
    )
    assert v_before.authorized is False and v_before.code == "STALE_OWNERSHIP"

    # checkedAt 1us AFTER finished_at (same second!) -> rejected.
    t_after = verifier.begin(
        sel2,
        receipt=receipt2,
        started_at=datetime(2026, 12, 12, 10, 1, 0, 400_000, tzinfo=UTC),
    )
    r_after = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4129,
        scope="proposal",
        receipt=receipt2,
        revision="rev-1",
        membership="4128,4129",
        challenge=t_after.challenge,
    )
    assert r_after["success"]
    v_after = verifier.verify(
        t_after,
        r_after,
        finished_at=datetime(2026, 12, 12, 10, 1, 0, 499_999, tzinfo=UTC),
    )
    assert v_after.authorized is False and v_after.code == "STALE_OWNERSHIP"

    # 3. Zero future clock-skew grace & zero freshness rounding on challenge-bound verification.
    h.edit_world(
        lambda d: next(i for i in d["issues"] if i["number"] == 4129).__setitem__(
            "observedAt",
            "2026-12-12T10:01:01.500000Z",  # +1s future (inside legacy 5s skew)
        )
    )
    r_future = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4129,
        scope="proposal",
        receipt=receipt2,
        revision="rev-1",
        membership="4128,4129",
        challenge="A" * 43,
    )
    assert code(r_future) == "OWNERSHIP_EVIDENCE_STALE"

    # 30.000001s old (> 30s default ceiling by 1 microsecond) -> stale, no rounding down!
    h.edit_world(
        lambda d: next(i for i in d["issues"] if i["number"] == 4129).__setitem__(
            "observedAt", "2026-12-12T10:00:30.499999Z"
        )
    )
    r_over = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4129,
        scope="proposal",
        receipt=receipt2,
        revision="rev-1",
        membership="4128,4129",
        challenge="B" * 43,
    )
    assert code(r_over) == "OWNERSHIP_EVIDENCE_STALE"
    h.edit_world(lambda d: next(i for i in d["issues"] if i["number"] == 4129).pop("observedAt"))

    # 4. Independent selection vectors (purpose/scope mismatch, non-canonical membership, revision).
    for bad_sel, expected_code in [
        (
            _selection(
                receipt2,
                number=4129,
                scope="proposal",
                purpose="implementation",
                revision="rev-1",
                membership="4128,4129",
            ),
            "SCOPE_MISMATCH",
        ),
        (
            _selection(receipt2, number=4129, revision="rev-1", membership="4128"),
            "MEMBERSHIP_MISMATCH",
        ),
        (
            _selection(receipt2, number=4129, revision="rev-1", membership="4129,4128"),
            "MEMBERSHIP_MISMATCH",
        ),
        (
            _selection(receipt2, number=4129, revision="rev-1", membership="4129,4129"),
            "MEMBERSHIP_MISMATCH",
        ),
        (
            _selection(receipt2, number=4129, revision="rev-1", membership="04129"),
            "MEMBERSHIP_MISMATCH",
        ),
        (
            _selection(receipt2, number=4129, revision="rev-1", membership="4128, 4129"),
            "MEMBERSHIP_MISMATCH",
        ),
        (
            _selection(receipt2, number=4129, revision=" rev-1 ", membership="4128,4129"),
            "SELECTION_INVALID",
        ),
    ]:
        t_sel = verifier.begin(bad_sel, receipt=receipt2, started_at=h.clock())
        r_sel = h.call(
            h.foreman_a,
            "issue-reservation-verify",
            number=4129,
            scope="proposal",
            receipt=receipt2,
            revision="rev-1",
            membership="4128,4129",
            challenge=t_sel.challenge,
        )
        assert r_sel["success"]
        v_sel = verifier.verify(t_sel, r_sel, finished_at=h.clock())
        assert v_sel.authorized is False and v_sel.code == expected_code


def test_authentic_signed_proof_of_refusal_cannot_authorize_action(h: Harness):
    """Proves every domain refusal returns a gateway-signed refusal proof when challenged,
    and that a cryptographically authentic proof of refusal can NEVER authorize action."""
    from botcore_factory.gateway.admission import (
        AdmissionTrustAnchor,
        ReservationAdmissionVerifier,
    )

    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]
    selection = _selection(receipt)
    trust = AdmissionTrustAnchor.from_key_file(h.data_dir / "reservation.key")
    verifier = ReservationAdmissionVerifier(trust)

    def assert_refusal_never_authorizes(
        resp: dict[str, Any],
        expected_refusal_code: str,
        ticket: Any,
    ) -> None:
        assert resp["success"] is False
        assert code(resp) == expected_refusal_code
        refusal_proof = resp["error"]["details"]["admissionProof"]
        assert trust.verify_signature(refusal_proof) == (True, "OK")
        assert refusal_proof["result"]["admitted"] is False
        assert refusal_proof["result"]["refusalCode"] == expected_refusal_code

        # 1. Full error response rejected.
        v1 = verifier.verify(ticket, resp, finished_at=h.clock())
        assert v1.authorized is False and v1.code == "ADMISSION_REFUSED"
        assert v1.details["proofAuthenticated"] is True
        assert v1.details["refusalCode"] == expected_refusal_code

        # 2. Raw authentic refusal proof rejected.
        t2 = verifier.begin(selection, receipt=receipt, started_at=h.clock())
        # Re-issue challenge on gateway so challenge matches t2.
        # (Tested directly via spoofed success wrapper below using the refusal proof's challenge.)
        raw_verifier = ReservationAdmissionVerifier(trust)
        t_raw = raw_verifier.begin(selection, receipt=receipt, started_at=h.clock())
        assert (
            raw_verifier.verify(t2.challenge, refusal_proof, finished_at=h.clock()).authorized
            is False
        )
        assert raw_verifier.verify(t_raw, refusal_proof, finished_at=h.clock()).authorized is False

    # Case A: scope mismatch (proposal receipt for implementation).
    t_scope = verifier.begin(
        _selection(receipt, scope="implementation", purpose="implementation"),
        receipt=receipt,
        started_at=h.clock(),
    )
    r_scope = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="implementation",
        receipt=receipt,
        challenge=t_scope.challenge,
    )
    assert r_scope["success"] is False and code(r_scope) == "RECEIPT_MISMATCH"
    v_scope = verifier.verify(t_scope, r_scope, finished_at=h.clock())
    assert v_scope.authorized is False and v_scope.code == "ADMISSION_REFUSED"

    # Case B: live ownership conflict (external claim) with matching selection & receipt.
    h.edit_world(
        lambda d: next(i for i in d["issues"] if i["number"] == 4128)["comments"].append(
            {
                "id": 9991,
                "author": BOT,
                "at": "2026-12-12T10:00:05Z",
                "body": claim_body(
                    {"branch": "lush/conflict", "machine": "shadow-2"},
                    START + timedelta(hours=12),
                    status="status:planned",
                ),
            }
        )
    )
    t_conflict = verifier.begin(selection, receipt=receipt, started_at=h.clock())
    r_conflict = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        challenge=t_conflict.challenge,
    )
    assert_refusal_never_authorizes(r_conflict, "OWNERSHIP_CONFLICT", t_conflict)

    # Even wrapping the authentic refusal proof inside a spoofed success=True envelope fails.
    t_spoof = verifier.begin(selection, receipt=receipt, started_at=h.clock())
    r_conflict2 = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        challenge=t_spoof.challenge,
    )
    spoofed_success = {
        "success": True,
        "data": {
            "admitted": True,
            "reservation": r_conflict2["error"]["details"]["admissionProof"]["result"][
                "reservation"
            ],
            "ownership": r_conflict2["error"]["details"]["admissionProof"]["result"]["ownership"],
            "admissionProof": r_conflict2["error"]["details"]["admissionProof"],
        },
    }
    v_spoof = verifier.verify(t_spoof, spoofed_success, finished_at=h.clock())
    assert v_spoof.authorized is False and v_spoof.code == "ADMISSION_REFUSED"
    assert v_spoof.details["proofAuthenticated"] is True

    # Case C: revoked holder token on delegated lane verification.
    h.edit_world(lambda d: next(i for i in d["issues"] if i["number"] == 4128)["comments"].clear())
    h.store.revoke(h.foreman_a.id)
    t_revoked = verifier.begin(
        selection,
        receipt=receipt,
        started_at=h.clock(),
        expected_holder=receipt["holder"],
    )
    r_revoked = h.call(
        h.lane,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        expected_holder=receipt["holder"],
        challenge=t_revoked.challenge,
    )
    assert_refusal_never_authorizes(r_revoked, "HOLDER_REVOKED", t_revoked)

    # Case D: stale generation after release.
    res_b = h.call(h.foreman_b, "issue-reserve", number=4129, scope="proposal", ttl_seconds=600)
    receipt_b = res_b["data"]["receipt"]
    sel_b = _selection(receipt_b, number=4129)
    assert h.call(h.foreman_b, "issue-reservation-release", number=4129)["success"]
    t_stale = verifier.begin(sel_b, receipt=receipt_b, started_at=h.clock())
    r_stale = h.call(
        h.foreman_b,
        "issue-reservation-verify",
        number=4129,
        scope="proposal",
        receipt=receipt_b,
        challenge=t_stale.challenge,
    )
    assert_refusal_never_authorizes(r_stale, "RESERVATION_STALE", t_stale)


def test_trust_anchor_file_loading_refuses_symlinks_and_shared_permissions(h: Harness):
    import os

    from botcore_factory.gateway.admission import AdmissionTrustAnchor
    from botcore_factory.gateway.service import Refusal

    # Generate key file via issue-reserve.
    assert h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal")["success"]
    key_path = h.data_dir / "reservation.key"
    anchor = AdmissionTrustAnchor.from_key_file(key_path)
    assert anchor.has_keys() and len(anchor.key_ids()) == 1

    if os.name != "nt":
        os.chmod(key_path, 0o644)
        with pytest.raises(Refusal) as exc_info:
            AdmissionTrustAnchor.from_key_file(key_path)
        assert exc_info.value.result.error is not None
        assert exc_info.value.result.error.code == "RESERVATION_KEY_UNUSABLE"
        os.chmod(key_path, 0o600)

        link_path = h.data_dir / "reservation-link.key"
        link_path.symlink_to(key_path)
        with pytest.raises(Refusal) as link_exc:
            AdmissionTrustAnchor.from_key_file(link_path)
        assert link_exc.value.result.error is not None
        assert link_exc.value.result.error.code == "RESERVATION_KEY_UNUSABLE"


# ── Review-driven regression checks (#5019) ─────────────────────────────


def test_review_selection_binds_revision_and_membership_authoritatively(h: Harness):
    """Two different well-formed revisions or canonical member sets cannot authorize the same
    reservation."""
    from botcore_factory.gateway.admission import (
        AdmissionTrustAnchor,
        ReservationAdmissionVerifier,
    )

    res = h.call(
        h.foreman_a,
        "issue-reserve",
        number=4128,
        scope="proposal",
        ttl_seconds=600,
        revision="rev-1",
        membership="4128,4129",
    )
    assert res["success"], res
    receipt = res["data"]["receipt"]
    assert receipt["revision"] == "rev-1"
    assert receipt["membership"] == "4128,4129"

    verifier = ReservationAdmissionVerifier(
        AdmissionTrustAnchor.from_key_file(h.data_dir / "reservation.key")
    )

    # Exact match succeeds.
    exact_sel = _selection(receipt, revision="rev-1", membership="4128,4129")
    t_ok = verifier.begin(exact_sel, receipt=receipt, started_at=h.clock())
    r_ok = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        revision="rev-1",
        membership="4128,4129",
        challenge=t_ok.challenge,
    )
    assert r_ok["success"]
    assert verifier.verify(t_ok, r_ok, finished_at=h.clock()).authorized is True

    # Different well-formed revision rejected by both gateway and verifier.
    t_rev = verifier.begin(
        _selection(receipt, revision="rev-2", membership="4128,4129"),
        receipt=receipt,
        started_at=h.clock(),
    )
    r_rev_gw = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        revision="rev-2",
        membership="4128,4129",
        challenge=t_rev.challenge,
    )
    assert code(r_rev_gw) == "RECEIPT_MISMATCH"
    # Even against a valid rev-1 proof, a rev-2 selection is rejected by the verifier.
    r_rev1_valid = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        revision="rev-1",
        membership="4128,4129",
        challenge=t_rev.challenge,
    )
    v_rev = verifier.verify(t_rev, r_rev1_valid, finished_at=h.clock())
    assert v_rev.authorized is False and v_rev.code == "SELECTION_MISMATCH"

    # Different canonical member set rejected by both gateway and verifier.
    t_mem = verifier.begin(
        _selection(receipt, revision="rev-1", membership="4128,4130"),
        receipt=receipt,
        started_at=h.clock(),
    )
    r_mem_gw = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        revision="rev-1",
        membership="4128,4130",
        challenge=t_mem.challenge,
    )
    assert code(r_mem_gw) == "RECEIPT_MISMATCH"
    r_mem_valid = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        revision="rev-1",
        membership="4128,4129",
        challenge=t_mem.challenge,
    )
    v_mem = verifier.verify(t_mem, r_mem_valid, finished_at=h.clock())
    assert v_mem.authorized is False and v_mem.code == "MEMBERSHIP_MISMATCH"


def test_review_evidence_age_enforced_at_finished_at_boundary(h: Harness):
    """A delayed response arriving 1 microsecond past the freshness ceiling at finished_at is
    rejected even when observedAt was fresh at checkedAt."""
    from botcore_factory.gateway.admission import (
        AdmissionTrustAnchor,
        ReservationAdmissionVerifier,
    )

    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]
    selection = _selection(receipt)
    verifier = ReservationAdmissionVerifier(
        AdmissionTrustAnchor.from_key_file(h.data_dir / "reservation.key")
    )

    started = h.clock()
    ticket = verifier.begin(
        selection, receipt=receipt, started_at=started, max_evidence_age_seconds=10
    )
    resp = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        max_evidence_age_seconds=10,
        challenge=ticket.challenge,
    )
    assert resp["success"], resp

    # Exact 10s boundary passes; 10s + 1us at finished_at is rejected as STALE_OWNERSHIP.
    v_late = verifier.verify(
        ticket,
        resp,
        finished_at=started + timedelta(seconds=10, microseconds=1),
    )
    assert v_late.authorized is False and v_late.code == "STALE_OWNERSHIP"

    ticket2 = verifier.begin(
        selection, receipt=receipt, started_at=started, max_evidence_age_seconds=10
    )
    resp2 = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        max_evidence_age_seconds=10,
        challenge=ticket2.challenge,
    )
    v_exact = verifier.verify(ticket2, resp2, finished_at=started + timedelta(seconds=10))
    assert v_exact.authorized is True and v_exact.code == "ADMITTED"


def test_review_nanosecond_timestamp_not_truncated_and_non_rfc3339_rejected(h: Harness):
    """Sub-microsecond timestamps are compared losslessly at nanosecond precision (never silently
    truncated), and >9 fractional digits or non-RFC3339 timestamps are rejected."""
    from botcore_factory.gateway.admission import (
        AdmissionTrustAnchor,
        ReservationAdmissionVerifier,
    )

    h.clock.current = datetime(2026, 12, 12, 10, 0, 0, 250_000, tzinfo=UTC)
    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]
    selection = _selection(receipt)
    key_bytes = (h.data_dir / "reservation.key").read_bytes()
    verifier = ReservationAdmissionVerifier(AdmissionTrustAnchor.from_key_bytes(key_bytes))

    # 1. Gateway rejects observedAt 999ns in the future in challenge mode (zero truncation/grace).
    h.edit_world(
        lambda d: next(i for i in d["issues"] if i["number"] == 4128).__setitem__(
            "observedAt", "2026-12-12T10:00:00.250000999Z"
        )
    )
    gw_ns = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        challenge="C" * 43,
    )
    assert code(gw_ns) == "OWNERSHIP_EVIDENCE_STALE"

    # 2. Gateway rejects non-RFC3339 and >9 fractional digit timestamps.
    for bad_ts in ("20261212T100000Z", "2026-12-12T10:00:00.2500000001Z"):
        h.edit_world(
            lambda d, ts=bad_ts: next(i for i in d["issues"] if i["number"] == 4128).__setitem__(
                "observedAt", ts
            )
        )
        gw_bad = h.call(
            h.foreman_a,
            "issue-reservation-verify",
            number=4128,
            scope="proposal",
            receipt=receipt,
            challenge="D" * 43,
        )
        assert code(gw_bad) == "OWNERSHIP_EVIDENCE_STALE"
    h.edit_world(lambda d: next(i for i in d["issues"] if i["number"] == 4128).pop("observedAt"))

    # 3. Verifier rejects signed proof with observedAt 1ns after checkedAt.
    t_ns = verifier.begin(selection, receipt=receipt, started_at=h.clock())
    resp = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        challenge=t_ns.challenge,
    )
    proof = copy.deepcopy(resp["data"]["admissionProof"])
    proof["result"]["ownership"]["observedAt"] = "2026-12-12T10:00:00.250000001Z"
    signed = _resign_proof(key_bytes, proof)
    v_ns = verifier.verify(t_ns, signed, finished_at=h.clock())
    assert v_ns.authorized is False and v_ns.code == "STALE_OWNERSHIP"


def test_review_receipt_version_and_signature_digest_bound_to_ticket(h: Harness):
    """A ticket created with a missing or altered receipt version or signature cannot be satisfied
    by a proof issued for a valid receipt."""
    from botcore_factory.gateway.admission import (
        AdmissionTrustAnchor,
        ReservationAdmissionVerifier,
    )

    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]
    selection = _selection(receipt)
    verifier = ReservationAdmissionVerifier(
        AdmissionTrustAnchor.from_key_file(h.data_dir / "reservation.key")
    )

    altered_sig = copy.deepcopy(receipt)
    altered_sig["signature"] = ("f" if receipt["signature"][0] != "f" else "0") + receipt[
        "signature"
    ][1:]
    missing_ver = copy.deepcopy(receipt)
    missing_ver.pop("version")

    for bad_receipt in (altered_sig, missing_ver):
        ticket = verifier.begin(selection, receipt=bad_receipt, started_at=h.clock())
        valid_resp = h.call(
            h.foreman_a,
            "issue-reservation-verify",
            number=4128,
            scope="proposal",
            receipt=receipt,
            challenge=ticket.challenge,
        )
        assert valid_resp["success"]
        verdict = verifier.verify(ticket, valid_resp, finished_at=h.clock())
        assert verdict.authorized is False
        assert verdict.code in ("INPUT_MISMATCH", "MALFORMED_INPUT")


def test_review_begin_rejects_malformed_expected_holder_and_bool_age(h: Harness):
    """begin() preserves malformed expected_holder (never collapsing to None) and rejects boolean
    max_evidence_age_seconds both in begin() and in signed proof inputs."""
    from botcore_factory.gateway.admission import (
        AdmissionTrustAnchor,
        ReservationAdmissionVerifier,
    )

    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]
    selection = _selection(receipt)
    key_bytes = (h.data_dir / "reservation.key").read_bytes()
    verifier = ReservationAdmissionVerifier(AdmissionTrustAnchor.from_key_bytes(key_bytes))

    # Malformed expected_holder must NOT collapse to None and match a non-delegated proof.
    t_bad_holder = verifier.begin(
        selection,
        receipt=receipt,
        started_at=h.clock(),
        expected_holder={"actor": "bogus", "route": "invalid"},
    )
    resp_non_delegated = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        challenge=t_bad_holder.challenge,
    )
    v_holder = verifier.verify(t_bad_holder, resp_non_delegated, finished_at=h.clock())
    assert v_holder.authorized is False and v_holder.code == "HOLDER_INVALID"

    # Boolean max_evidence_age_seconds=True in begin() must not equate to 1.
    t_bool_begin = verifier.begin(
        selection,
        receipt=receipt,
        started_at=h.clock(),
        max_evidence_age_seconds=True,  # type: ignore[arg-type]
    )
    resp_age1 = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        max_evidence_age_seconds=1,
        challenge=t_bool_begin.challenge,
    )
    v_bool_begin = verifier.verify(t_bool_begin, resp_age1, finished_at=h.clock())
    assert v_bool_begin.authorized is False and v_bool_begin.code == "MALFORMED_INPUT"

    # Signed proof carrying boolean True for inputs.maxEvidenceAgeSeconds must not match integer 1.
    t_age1 = verifier.begin(
        selection, receipt=receipt, started_at=h.clock(), max_evidence_age_seconds=1
    )
    resp_age1_b = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        max_evidence_age_seconds=1,
        challenge=t_age1.challenge,
    )
    tampered = copy.deepcopy(resp_age1_b["data"]["admissionProof"])
    tampered["inputs"]["maxEvidenceAgeSeconds"] = True
    v_bool_proof = verifier.verify(
        t_age1, _resign_proof(key_bytes, tampered), finished_at=h.clock()
    )
    assert v_bool_proof.authorized is False and v_bool_proof.code == "INPUT_MISMATCH"


def test_review_outer_wrapper_type_strict_and_bare_data_rejected(h: Harness):
    """Outer CommandResult equality is type-strict (True != 1) and bare partial data dicts with
    admissionProof are rejected."""
    from botcore_factory.gateway.admission import (
        AdmissionTrustAnchor,
        ReservationAdmissionVerifier,
    )

    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]
    selection = _selection(receipt)
    verifier = ReservationAdmissionVerifier(
        AdmissionTrustAnchor.from_key_file(h.data_dir / "reservation.key")
    )

    # 1. Bare data dict carrying contradictory outer fields alongside valid admissionProof rejected.
    t_bare = verifier.begin(selection, receipt=receipt, started_at=h.clock())
    resp = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        challenge=t_bare.challenge,
    )
    bare_envelope = {
        "admitted": False,
        "ownership": {"clear": False},
        "admissionProof": resp["data"]["admissionProof"],
    }
    v_bare = verifier.verify(t_bare, bare_envelope, finished_at=h.clock())
    assert v_bare.authorized is False and v_bare.code == "MALFORMED_PROOF"

    # 2. Type confusion (generation=True vs generation=1) in outer CommandResult rejected.
    t_type = verifier.begin(selection, receipt=receipt, started_at=h.clock())
    resp2 = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        challenge=t_type.challenge,
    )
    confused = copy.deepcopy(resp2)
    confused["data"]["reservation"]["generation"] = True
    v_type = verifier.verify(t_type, confused, finished_at=h.clock())
    assert v_type.authorized is False and v_type.code == "RESPONSE_MISMATCH"


def test_review_refusal_proof_attribution_requires_matching_request_and_code(h: Harness):
    """A replayed gateway refusal proof from a different challenge, issue, time, or error code
    never earns proofAuthenticated=True on a new request."""
    from botcore_factory.gateway.admission import (
        AdmissionTrustAnchor,
        ReservationAdmissionVerifier,
    )

    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]
    selection = _selection(receipt)
    verifier = ReservationAdmissionVerifier(
        AdmissionTrustAnchor.from_key_file(h.data_dir / "reservation.key")
    )

    # Produce a real historical gateway refusal proof on a different challenge.
    old_resp = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="implementation",
        receipt=receipt,
        challenge="X" * 43,
    )
    old_refusal = old_resp["error"]["details"]["admissionProof"]
    assert old_refusal["result"]["refusalCode"] == "RECEIPT_MISMATCH"

    # Replay that historical refusal proof inside an error wrapper for a new ticket.
    h.clock.advance(seconds=10)
    t_new = verifier.begin(selection, receipt=receipt, started_at=h.clock())
    spoofed_err = {
        "success": False,
        "error": {
            "code": "OWNERSHIP_CONFLICT",
            "message": "spoofed",
            "details": {"admissionProof": old_refusal},
        },
    }
    v_spoof = verifier.verify(t_new, spoofed_err, finished_at=h.clock())
    assert v_spoof.authorized is False and v_spoof.code == "ADMISSION_REFUSED"
    assert v_spoof.details.get("proofAuthenticated") is False


def test_review_receipt_invalid_refusal_leaves_authenticated_holder_absent(h: Harness):
    """On RECEIPT_INVALID (before signature verification succeeds), the gateway signs holder=None
    rather than attesting caller-supplied unverified holder data."""
    from botcore_factory.gateway.admission import AdmissionTrustAnchor

    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = copy.deepcopy(res["data"]["receipt"])
    receipt["holder"] = {"actor": "spoofed-actor", "route": "owner"}
    receipt["signature"] = "0" * 64
    resp = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        challenge="E" * 43,
    )
    assert code(resp) == "RECEIPT_INVALID"
    proof = resp["error"]["details"]["admissionProof"]
    trust = AdmissionTrustAnchor.from_key_file(h.data_dir / "reservation.key")
    assert trust.verify_signature(proof) == (True, "OK")
    assert proof["holder"] is None
    assert proof["inputs"]["receiptHolder"] == {"actor": "spoofed-actor", "route": "owner"}


def test_review_non_standard_scope_enforces_exact_purpose_binding(h: Harness):
    """Any selection with purpose set requires exact scope == purpose, even for non-standard
    scopes like triage."""
    from botcore_factory.gateway.admission import (
        AdmissionTrustAnchor,
        ReservationAdmissionVerifier,
    )

    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="triage", ttl_seconds=600)
    receipt = res["data"]["receipt"]
    verifier = ReservationAdmissionVerifier(
        AdmissionTrustAnchor.from_key_file(h.data_dir / "reservation.key")
    )
    bad_sel = _selection(receipt, scope="triage", purpose="implementation")
    ticket = verifier.begin(bad_sel, receipt=receipt, started_at=h.clock())
    resp = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="triage",
        receipt=receipt,
        challenge=ticket.challenge,
    )
    assert resp["success"]
    verdict = verifier.verify(ticket, resp, finished_at=h.clock())
    assert verdict.authorized is False and verdict.code == "SCOPE_MISMATCH"


def test_review_admission_proof_signature_domain_separated_from_receipt():
    """MAC-level domain separation ensures sign_admission_payload never matches _sign_payload."""
    from botcore_factory.gateway.admission import sign_admission_payload
    from botcore_factory.gateway.reservations import _sign_payload

    key = b"k" * 32
    payload = {"version": 1, "id": "res_1"}
    assert sign_admission_payload(key, payload) != _sign_payload(key, payload)


def test_review_unicode_superscript_membership_returns_mismatch(h: Harness):
    """Unicode superscript digits in membership return MEMBERSHIP_MISMATCH instead of crashing."""
    from botcore_factory.gateway.admission import (
        AdmissionTrustAnchor,
        ReservationAdmissionVerifier,
    )

    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]
    verifier = ReservationAdmissionVerifier(
        AdmissionTrustAnchor.from_key_file(h.data_dir / "reservation.key")
    )
    bad_sel = _selection(receipt, membership="4128,\u00b2")
    ticket = verifier.begin(bad_sel, receipt=receipt, started_at=h.clock())
    resp = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        challenge=ticket.challenge,
    )
    assert resp["success"]
    verdict = verifier.verify(ticket, resp, finished_at=h.clock())
    assert verdict.authorized is False and verdict.code == "MEMBERSHIP_MISMATCH"


def test_review_ownership_checks_status_labels_and_outside_reason(h: Harness):
    """Inconsistent statusLabels or a present outsideReason on signed ownership is rejected."""
    from botcore_factory.gateway.admission import (
        AdmissionTrustAnchor,
        ReservationAdmissionVerifier,
    )

    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]
    selection = _selection(receipt)
    key_bytes = (h.data_dir / "reservation.key").read_bytes()
    verifier = ReservationAdmissionVerifier(AdmissionTrustAnchor.from_key_bytes(key_bytes))

    for mutate, expected in [
        (lambda o: o.__setitem__("outsideReason", "unaccepted"), "OWNERSHIP_CONFLICT"),
        (lambda o: o.__setitem__("statusLabels", ["status:in-progress"]), "OWNERSHIP_UNCERTAIN"),
    ]:
        ticket = verifier.begin(selection, receipt=receipt, started_at=h.clock())
        resp = h.call(
            h.foreman_a,
            "issue-reservation-verify",
            number=4128,
            scope="proposal",
            receipt=receipt,
            challenge=ticket.challenge,
        )
        proof = copy.deepcopy(resp["data"]["admissionProof"])
        mutate(proof["result"]["ownership"])
        verdict = verifier.verify(ticket, _resign_proof(key_bytes, proof), finished_at=h.clock())
        assert verdict.authorized is False and verdict.code == expected


def test_review_pass3_scope_mismatch_refusal_attributes_cleanly(h: Harness):
    """Genuine RECEIPT_MISMATCH refusal for an implementation request carrying a proposal receipt
    attributes as proofAuthenticated=True while still denying authorization."""
    from botcore_factory.gateway.admission import (
        AdmissionTrustAnchor,
        ReservationAdmissionVerifier,
    )

    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]
    verifier = ReservationAdmissionVerifier(
        AdmissionTrustAnchor.from_key_file(h.data_dir / "reservation.key")
    )
    impl_sel = _selection(receipt, scope="implementation", purpose="implementation")
    ticket = verifier.begin(impl_sel, receipt=receipt, started_at=h.clock())
    resp = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="implementation",
        receipt=receipt,
        challenge=ticket.challenge,
    )
    assert code(resp) == "RECEIPT_MISMATCH"
    verdict = verifier.verify(ticket, resp, finished_at=h.clock())
    assert verdict.authorized is False and verdict.code == "ADMISSION_REFUSED"
    assert verdict.details.get("proofAuthenticated") is True
    assert verdict.details.get("refusalCode") == "RECEIPT_MISMATCH"


def test_review_pass3_error_wrapper_missing_code_not_authenticated(h: Harness):
    """An error wrapper with a missing or non-string error.code must not attribute a refusal proof
    as proofAuthenticated=True."""
    from botcore_factory.gateway.admission import (
        AdmissionTrustAnchor,
        ReservationAdmissionVerifier,
    )

    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]
    selection = _selection(receipt)
    verifier = ReservationAdmissionVerifier(
        AdmissionTrustAnchor.from_key_file(h.data_dir / "reservation.key")
    )
    h.store.revoke(h.foreman_a.id)
    for bad_error in (
        lambda p: {"details": {"admissionProof": p}},
        lambda p: {"code": 123, "details": {"admissionProof": p}},
    ):
        ticket = verifier.begin(
            selection, receipt=receipt, started_at=h.clock(), expected_holder=receipt["holder"]
        )
        resp = h.call(
            h.lane,
            "issue-reservation-verify",
            number=4128,
            scope="proposal",
            receipt=receipt,
            expected_holder=receipt["holder"],
            challenge=ticket.challenge,
        )
        proof = resp["error"]["details"]["admissionProof"]
        verdict = verifier.verify(
            ticket, {"success": False, "error": bad_error(proof)}, finished_at=h.clock()
        )
        assert verdict.authorized is False and verdict.code == "ADMISSION_REFUSED"
        assert verdict.details.get("proofAuthenticated") is False


def test_review_pass3_malformed_ticket_inputs_block_refusal_attribution(h: Harness):
    """A refusal proof for a request omitting expected_holder or max_evidence_age_seconds cannot
    be attributed as proofAuthenticated=True to a ticket with malformed holder or boolean age."""
    from botcore_factory.gateway.admission import (
        AdmissionTrustAnchor,
        ReservationAdmissionVerifier,
    )

    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]
    selection = _selection(receipt)
    verifier = ReservationAdmissionVerifier(
        AdmissionTrustAnchor.from_key_file(h.data_dir / "reservation.key")
    )
    assert h.call(h.foreman_a, "issue-reservation-release", number=4128)["success"]

    # Ticket with malformed explicit expected_holder vs refusal proof omitting expected_holder.
    t_holder = verifier.begin(
        selection,
        receipt=receipt,
        started_at=h.clock(),
        expected_holder={"actor": "bogus", "route": "invalid"},
    )
    r_holder = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        challenge=t_holder.challenge,
    )
    v_holder = verifier.verify(t_holder, r_holder, finished_at=h.clock())
    assert v_holder.authorized is False and v_holder.details.get("proofAuthenticated") is False

    # Ticket with boolean max_evidence_age_seconds vs refusal proof omitting max_evidence_age.
    t_age = verifier.begin(
        selection,
        receipt=receipt,
        started_at=h.clock(),
        max_evidence_age_seconds=True,  # type: ignore[arg-type]
    )
    r_age = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        challenge=t_age.challenge,
    )
    v_age = verifier.verify(t_age, r_age, finished_at=h.clock())
    assert v_age.authorized is False and v_age.details.get("proofAuthenticated") is False


def test_review_pass3_command_rejects_bool_and_float_receipt_version(h: Harness):
    """Pydantic command validation rejects boolean True and float 1.0 for receipt.version."""
    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]

    for bad_ver in (True, 1.0):
        mutated = {**receipt, "version": bad_ver}
        resp = h.call(
            h.foreman_a,
            "issue-reservation-verify",
            number=4128,
            scope="proposal",
            receipt=mutated,
            challenge="F" * 43,
        )
        assert resp["success"] is False and code(resp) == "VALIDATION_ERROR"


def test_review_pass3_checked_at_ns_is_js_safe_decimal_string(h: Harness):
    """checkedAtNs is encoded as a canonical decimal string so JavaScript/TypeScript consumers
    can parse it losslessly with BigInt without IEEE-754 rounding."""
    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]
    resp = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        challenge="G" * 43,
    )
    assert resp["success"]
    proof = resp["data"]["admissionProof"]
    assert isinstance(proof["checkedAtNs"], str)
    assert proof["checkedAtNs"].isascii() and proof["checkedAtNs"].isdigit()
    assert int(proof["checkedAtNs"]) > (1 << 53)


def test_review_pass3_non_ascii_digits_rejected_in_timestamps(h: Harness):
    """Non-ASCII Unicode decimal digits in timestamps are rejected by parse_time_ns and gateway."""
    from botcore_factory.gateway.admission import parse_time_ns

    arabic_ts = "\u0662\u0660\u0662\u0666-12-12T10:00:00Z"
    assert parse_time_ns(arabic_ts) is None

    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]
    h.edit_world(
        lambda d: next(i for i in d["issues"] if i["number"] == 4128).__setitem__(
            "observedAt", arabic_ts
        )
    )
    resp = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        challenge="H" * 43,
    )
    assert code(resp) == "OWNERSHIP_EVIDENCE_STALE"


def test_review_pass3_calendar_boundary_timestamp_returns_verdict_not_overflow(h: Harness):
    """Year 1 / 9999 timestamps with offsets crossing UTC calendar bounds return None / verdict
    instead of raising OverflowError."""
    from botcore_factory.gateway.admission import (
        AdmissionTrustAnchor,
        ReservationAdmissionVerifier,
        parse_time_ns,
    )

    assert parse_time_ns("0001-01-01T00:00:00+02:00") is None
    assert parse_time_ns("9999-12-31T23:59:59-02:00") is None

    res = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", ttl_seconds=600)
    receipt = res["data"]["receipt"]
    selection = _selection(receipt)
    verifier = ReservationAdmissionVerifier(
        AdmissionTrustAnchor.from_key_file(h.data_dir / "reservation.key")
    )
    ticket = verifier.begin(selection, receipt=receipt, started_at=h.clock())
    resp = h.call(
        h.foreman_a,
        "issue-reservation-verify",
        number=4128,
        scope="proposal",
        receipt=receipt,
        challenge=ticket.challenge,
    )
    from datetime import timezone as tz_cls

    overflow_dt = datetime(9999, 12, 31, 23, 59, 59, tzinfo=tz_cls(timedelta(hours=-2)))
    verdict = verifier.verify(ticket, resp, finished_at=overflow_dt)
    assert verdict.authorized is False and verdict.code == "INVALID_REQUEST_INTERVAL"


def test_review_pass3_overlong_membership_returns_mismatch_without_int_limit_error(h: Harness):
    """An overlong ASCII digit membership (>512 chars) returns False / MEMBERSHIP_MISMATCH rather
    than hitting Python's int string conversion limit."""
    from botcore_factory.gateway.admission import valid_membership

    huge_digits = "9" * 5000
    assert valid_membership(huge_digits, 4128) is False


def test_review_pass4_malformed_selection_number_blocks_refusal_attribution(tmp_path: Path):
    """A signed refusal for integer issue 1 must not attribute proofAuthenticated=True to a ticket
    whose selection number is boolean True or float 1.0."""
    from botcore_factory.gateway.admission import (
        AdmissionTrustAnchor,
        ReservationAdmissionVerifier,
    )

    harness = Harness(tmp_path, issues=[Harness._open_issue(1)])
    res = harness.call(
        harness.foreman_a, "issue-reserve", number=1, scope="proposal", ttl_seconds=600
    )
    assert res["success"], res
    receipt = res["data"]["receipt"]
    assert harness.call(harness.foreman_a, "issue-reservation-release", number=1)["success"]

    verifier = ReservationAdmissionVerifier(
        AdmissionTrustAnchor.from_key_file(harness.data_dir / "reservation.key")
    )
    for bad_number in (True, 1.0):
        bad_sel = _selection(receipt, number=bad_number)  # type: ignore[arg-type]
        ticket = verifier.begin(bad_sel, receipt=receipt, started_at=harness.clock())
        resp = harness.call(
            harness.foreman_a,
            "issue-reservation-verify",
            number=1,
            scope="proposal",
            receipt=receipt,
            challenge=ticket.challenge,
        )
        assert code(resp) == "RESERVATION_STALE"
        verdict = verifier.verify(ticket, resp, finished_at=harness.clock())
        assert verdict.authorized is False and verdict.code == "ADMISSION_REFUSED"
        assert verdict.details.get("proofAuthenticated") is False
