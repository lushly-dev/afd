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

    # Another caller claims and then releases the issue, restoring status:planned.
    holder = {"branch": "lush/intervening", "machine": "shadow-2"}
    claimed = h.call(h.foreman_b, "issue-claim", numbers=[4128], holder=holder)
    assert claimed["success"], claimed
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
