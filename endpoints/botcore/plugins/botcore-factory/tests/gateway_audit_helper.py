"""Shared helpers for the gateway-audit tests (lushly-dev/afd#3964)."""

from __future__ import annotations

import json


def audit_gateway(tmp_path, numbers):
    from gateway_test_helper import FakeGatewayHarness

    return FakeGatewayHarness(
        tmp_path / "audit-window",
        fixture={
            "now": "2030-01-01T10:00:00Z",
            "labels": ["status:planned", "status:in-progress"],
            "issues": [
                {"number": n, "title": f"Issue {n}", "state": "open", "labels": ["status:planned"]}
                for n in numbers
            ],
        },
    )


def set_now(gw, now: str) -> None:
    with gw.raw_github._write(gw.repo) as data:
        data["now"] = now


def by_owner(at: str, number: int) -> dict:
    return {"at": at, "kind": "unlabeled", "target": f"issue#{number}", "by": "owner"}


def marker(kind: str, at: str, branch: str, until: str | None = None, author: str = "bot"):
    payload = {"branch": branch, "machine": "laptop", **({"leaseUntil": until} if until else {})}
    return {"at": at, "author": author, "body": f"<!-- {kind} {json.dumps(payload)} -->"}


def spans(comments, void=(), **issue):
    from types import SimpleNamespace

    from botcore_factory.gateway.records import claim_spans

    found = claim_spans({"comments": comments, **issue}, SimpleNamespace(bot="bot"), void)
    return sorted(
        (start.isoformat()[11:16], end.isoformat()[11:16] if end else None) for start, end in found
    )


CLAIM_KIND, RELEASE_KIND = "botcore-factory:claim", "botcore-factory:release"
