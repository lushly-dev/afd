"""UX captures through the gateway (#3963): evidence-publish reads an uploaded capture commit
from the gateway's mirror and publishes it to refs/evidence/issue-<n> for the claim's holder."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest
from gateway_test_helper import FakeGatewayHarness

from botcore_factory.gateway.state import read_journal

REPO = "o/r"
REF = "refs/evidence/issue-7"
HOLDER = {"branch": "fix/ux", "machine": "host-1a2b3c4d"}
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
WEBP = b"RIFF\x24\x00\x00\x00WEBPVP8 " + b"\x00" * 16
GIF = b"GIF89a" + b"\x00" * 16
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 16


def git(repo: Path, *args: str, stdin: bytes | None = None) -> str:
    done = subprocess.run(
        ["git", "-C", str(repo), *args], input=stdin, capture_output=True, check=True
    )
    return done.stdout.decode().strip()


class Captures:
    """A local clone that commits capture folders and bundles them as a caller does."""

    def __init__(self, root: Path) -> None:
        self.repo = root / "captures"
        self.repo.mkdir(parents=True)
        git(self.repo, "init", "-q")
        self.count = 0

    def commit(self, files: dict[str, bytes], parent: str | None = None, mode: str = "100644"):
        rows = []
        for name, content in sorted(files.items()):
            blob = git(self.repo, "hash-object", "-w", "--stdin", stdin=content)
            rows.append(f"{mode} blob {blob}\t{name}\n")
        tree = git(self.repo, "mktree", stdin="".join(rows).encode())
        args = ["-c", "user.name=Owner", "-c", "user.email=owner@example.org", "commit-tree"]
        args += [tree, "-m", "Captures"] + (["-p", parent] if parent else [])
        return git(self.repo, *args)

    def bundle(self, head: str) -> bytes:
        self.count += 1
        git(self.repo, "update-ref", "refs/heads/evidence", head)
        path = self.repo.parent / f"{self.count}.bundle"
        git(self.repo, "bundle", "create", "--quiet", str(path), "refs/heads/evidence")
        return path.read_bytes()


@pytest.fixture
def world(tmp_path):
    gw = FakeGatewayHarness(
        tmp_path / "gw",
        repo=REPO,
        fixture={"issues": [{"number": 7, "title": "UX", "state": "open", "labels": []}]},
    )
    assert gw.call("lane", "issue-claim", {"repo": REPO, "numbers": [7], "holder": HOLDER})[
        "success"
    ]
    return gw, Captures(tmp_path)


def publish(gw, captures, head, route="cell", **extra):
    upload = gw.upload(route, captures.bundle(head), {"repo": REPO})
    assert upload["success"], upload
    arguments = {
        "repo": REPO,
        "number": 7,
        "holder": HOLDER,
        "head": head,
        "bundle": upload["data"]["id"],
        **extra,
    }
    return gw.call(route, "evidence-publish", arguments)


def test_the_holder_publishes_captures_and_a_recapture_keeps_the_first(world):
    gw, captures = world
    first = captures.commit({"home.png": PNG, "README.md": b"# Home\n"})
    result = publish(gw, captures, first)
    assert result["success"], result
    assert result["data"]["files"] == ["README.md", "home.png"]
    assert gw.raw_github.ref(REPO, REF) == first
    again = publish(gw, captures, first)
    assert again["data"]["changed"] is False
    second = captures.commit({"home.webp": WEBP, "menu.gif": GIF, "card.jpg": JPEG}, parent=first)
    recaptured = publish(gw, captures, second, expected_head=first)
    assert recaptured["success"] and recaptured["data"]["previous"] == first
    assert gw.raw_github.ref(REPO, REF) == second
    entries = read_journal(gw.data_dir / "journal")
    published = [e for e in entries if e.command == "evidence-publish"]
    assert [e.input.get("number") for e in published] == [7, 7, 7]
    audit = gw.call("owner", "gateway-audit", {"repo": REPO, "issue": 7})
    assert "evidence-publish" in {row["command"] for row in audit["data"]["entries"]}


def test_a_recapture_not_parented_on_the_tip_is_refused(world):
    gw, captures = world
    first = captures.commit({"home.png": PNG})
    assert publish(gw, captures, first)["success"]
    orphan = captures.commit({"home.png": PNG + b"\x01"})
    result = publish(gw, captures, orphan)
    assert result["error"]["code"] == "HEAD_MOVED" and "tip" in result["error"]["suggestion"]
    assert gw.raw_github.ref(REPO, REF) == first
    stale = publish(
        gw, captures, captures.commit({"a.png": PNG}, parent=first), expected_head="0" * 40
    )
    assert stale["error"]["code"] == "HEAD_MOVED"


def test_only_the_claim_s_holder_publishes(world, tmp_path):
    gw, captures = world
    head = captures.commit({"home.png": PNG})
    upload = gw.upload("cell", captures.bundle(head), {"repo": REPO})
    other = {**HOLDER, "branch": "fix/other"}
    arguments = {"repo": REPO, "number": 7, "holder": other, "head": head}
    result = gw.call("cell", "evidence-publish", {**arguments, "bundle": upload["data"]["id"]})
    assert result["error"]["code"] == "NOT_HOLDER"
    unclaimed = FakeGatewayHarness(
        tmp_path / "gw2",
        repo=REPO,
        fixture={"issues": [{"number": 7, "title": "UX", "state": "open", "labels": []}]},
    )
    assert publish(unclaimed, captures, head)["error"]["code"] == "NOT_CLAIMED"
    assert gw.raw_github.ref(REPO, REF) is None


@pytest.mark.parametrize("route", ["foreman", "lane", "heartbeat"])
def test_no_other_route_publishes_evidence(world, route):
    gw, _ = world
    result = gw.call(route, "evidence-publish", {"repo": REPO})
    assert result["error"]["code"] == "COMMAND_NOT_FOUND"


@pytest.mark.parametrize(
    ("files", "mode", "named"),
    [
        ({"run.sh": b"#!/bin/sh\n"}, "100644", "run.sh"),
        ({"home.png": b"not a png at all"}, "100644", "home.png"),
        ({"home.png": PNG}, "100755", "home.png"),
        ({"home.webp": PNG}, "100644", "home.webp"),
        ({"big.png": PNG + b"\x00" * (5 * 1024 * 1024)}, "100644", "big.png"),
    ],
)
def test_a_capture_that_is_not_a_flat_folder_of_images_is_refused(world, files, mode, named):
    gw, captures = world
    result = publish(gw, captures, captures.commit(files, mode=mode))
    assert result["error"]["code"] == "EVIDENCE_NOT_ALLOWED"
    assert result["error"]["details"]["file"] == named
    assert gw.raw_github.ref(REPO, REF) is None


def test_a_folder_inside_the_capture_is_refused(world):
    gw, captures = world
    inner = captures.commit({"a.png": PNG})
    tree = git(captures.repo, "rev-parse", f"{inner}^{{tree}}")
    outer_tree = git(captures.repo, "mktree", stdin=f"040000 tree {tree}\tshots\n".encode())
    head = git(
        captures.repo,
        "-c",
        "user.name=Owner",
        "-c",
        "user.email=owner@example.org",
        "commit-tree",
        outer_tree,
        "-m",
        "Captures",
    )
    result = publish(gw, captures, head)
    assert result["error"]["code"] == "EVIDENCE_NOT_ALLOWED"
    assert result["error"]["details"]["file"] == "shots"


def test_a_readme_carrying_a_secret_is_refused(world):
    gw, captures = world
    secret = "ghp_" + "a" * 36
    result = publish(gw, captures, captures.commit({"README.md": f"token {secret}\n".encode()}))
    assert result["error"]["code"] == "SECRET_IN_BODY"
    assert gw.raw_github.ref(REPO, REF) is None


# ── Review findings ─────────────────────────────────────────────────────


def test_a_closed_issue_takes_no_captures(world):
    gw, captures = world
    gw.edit_world(lambda data: data["issues"][0].update(state="closed"))
    result = publish(gw, captures, captures.commit({"home.png": PNG}))
    assert result["error"]["code"] == "ISSUE_CLOSED"
    assert gw.raw_github.ref(REPO, REF) is None


def test_a_protected_evidence_ref_is_refused(tmp_path):
    gw = FakeGatewayHarness(
        tmp_path / "gw",
        repo=REPO,
        fixture={"issues": [{"number": 7, "title": "UX", "state": "open", "labels": []}]},
        config_extra={"protected_refs": ["refs/heads/main", REF]},
    )
    gw.call("lane", "issue-claim", {"repo": REPO, "numbers": [7], "holder": HOLDER})
    captures = Captures(tmp_path)
    result = publish(gw, captures, captures.commit({"home.png": PNG}))
    assert result["error"]["code"] == "PROTECTED_REF"
    assert gw.raw_github.ref(REPO, REF) is None


def test_a_tag_is_not_published_in_place_of_its_commit(world):
    gw, captures = world
    head = captures.commit({"home.png": PNG})
    who = ["-c", "user.name=Owner", "-c", "user.email=owner@example.org"]
    git(captures.repo, *who, "tag", "-a", "-m", "t", "cap", head)
    tag = git(captures.repo, "rev-parse", "refs/tags/cap")
    path = captures.repo.parent / "tag.bundle"
    git(captures.repo, "bundle", "create", "--quiet", str(path), "refs/tags/cap")
    upload = gw.upload("cell", path.read_bytes(), {"repo": REPO})
    assert upload["success"], upload
    arguments = {"repo": REPO, "number": 7, "holder": HOLDER, "head": tag}
    result = gw.call("cell", "evidence-publish", {**arguments, "bundle": upload["data"]["id"]})
    assert result["error"]["code"] == "UPLOAD_NOT_FOUND"
    assert "not a tag" in result["error"]["suggestion"]
    assert gw.raw_github.ref(REPO, REF) is None


def test_a_published_upload_no_longer_counts_as_live(world):
    gw, captures = world
    head = captures.commit({"home.png": PNG})
    assert publish(gw, captures, head)["success"]
    uploads = gw.state.get("uploads", {})
    assert [record.get("consumed") for record in uploads.values()] == [True]


def test_a_capture_not_authored_by_the_owner_is_refused(world):
    gw, captures = world
    rows = f"100644 blob {git(captures.repo, 'hash-object', '-w', '--stdin', stdin=PNG)}\ta.png\n"
    tree = git(captures.repo, "mktree", stdin=rows.encode())
    head = git(
        captures.repo,
        "-c",
        "user.name=Someone",
        "-c",
        "user.email=someone@example.net",
        "commit-tree",
        tree,
        "-m",
        "Captures",
    )
    result = publish(gw, captures, head)
    assert result["error"]["code"] == "COMMIT_AUTHOR_NOT_OWNER"
    assert gw.raw_github.ref(REPO, REF) is None


def test_an_oversized_capture_is_refused_from_its_sizes_without_reading_it(world):
    from botcore_factory.gateway.uploads import mirror_commit

    gw, captures = world
    head = captures.commit({"a.png": PNG, "b.png": PNG})
    gw.upload("cell", captures.bundle(head), {"repo": REPO})
    small = mirror_commit(gw.data_dir, REPO, head, 1024, len(PNG))  # Under the two's total.
    assert small is not None and all("content" not in e for e in small["entries"])
    whole = mirror_commit(gw.data_dir, REPO, head, 1024, 2 * len(PNG))
    assert whole is not None and all(e["content"] == PNG for e in whole["entries"])


@pytest.mark.parametrize(
    ("files", "named"),
    [
        ({"a.gif": PNG}, "a.gif"),
        ({"a.jpg": GIF}, "a.jpg"),
        ({f"{n}.png": PNG for n in range(101)}, "the commit"),
    ],
)
def test_mismatched_bytes_or_too_many_files_are_refused(world, files, named):
    gw, captures = world
    result = publish(gw, captures, captures.commit(files))
    assert result["error"]["code"] == "EVIDENCE_NOT_ALLOWED"
    assert result["error"]["details"]["file"] == named


def test_a_capture_over_the_total_is_refused_whole(world, monkeypatch):
    from botcore_factory.gateway import evidence

    monkeypatch.setattr(evidence, "MAX_TOTAL_BYTES", 2 * len(PNG) - 1)
    gw, captures = world
    result = publish(gw, captures, captures.commit({"a.png": PNG, "b.png": PNG}))
    assert result["error"]["code"] == "EVIDENCE_NOT_ALLOWED"
    assert "in all" in result["error"]["message"]


def test_another_caller_s_upload_is_not_published(world):
    gw, captures = world
    head = captures.commit({"home.png": PNG})
    upload = gw.upload("session", captures.bundle(head), {"repo": REPO})
    arguments = {"repo": REPO, "number": 7, "holder": HOLDER, "head": head}
    result = gw.call("cell", "evidence-publish", {**arguments, "bundle": upload["data"]["id"]})
    assert result["error"]["code"] == "UPLOAD_NOT_FOUND"


def test_a_retry_of_a_publish_already_made_consumes_its_upload(world):
    gw, captures = world
    head = captures.commit({"home.png": PNG})
    gw.edit_world(lambda data: data.setdefault("refs", {}).update({REF: head}))
    result = publish(gw, captures, head)
    assert result["success"] and result["data"]["changed"] is False
    uploads = gw.state.get("uploads", {})
    assert [record.get("consumed") for record in uploads.values()] == [True]


def _session_world(tmp_path, maker="session@desk-a"):
    """Issue 7 claimed for HOLDER on the session route by ``maker``'s token."""
    gw = FakeGatewayHarness(
        tmp_path / "gw-session",
        repo=REPO,
        fixture={"issues": [{"number": 7, "title": "UX", "state": "open", "labels": []}]},
    )
    claimed = gw.call(
        "session", "issue-claim", {"repo": REPO, "numbers": [7], "holder": HOLDER}, actor_id=maker
    )
    assert claimed["success"], claimed
    return gw, Captures(tmp_path)


def _publish_as(gw, captures, head, actor_id):
    upload = gw.upload("session", captures.bundle(head), {"repo": REPO}, actor_id=actor_id)
    assert upload["success"], upload
    arguments = {
        "repo": REPO,
        "number": 7,
        "holder": HOLDER,
        "head": head,
        "bundle": upload["data"]["id"],
    }
    return gw.call("session", "evidence-publish", arguments, actor_id=actor_id)


def test_another_token_passing_the_holder_does_not_publish(tmp_path):
    gw, captures = _session_world(tmp_path)
    head = captures.commit({"home.png": PNG})
    result = _publish_as(gw, captures, head, "session@desk-b")
    assert result["error"]["code"] == "CLAIM_NOT_YOURS", result
    assert "token that made the claim" in result["error"]["suggestion"]
    assert gw.raw_github.ref(REPO, REF) is None
    assert _publish_as(gw, captures, head, "session@desk-a")["success"]
    assert gw.raw_github.ref(REPO, REF) == head


def test_a_cell_publishes_only_on_its_own_foreman_s_claim(tmp_path):
    gw = FakeGatewayHarness(
        tmp_path / "gw-cell",
        repo=REPO,
        fixture={"issues": [{"number": 7, "title": "UX", "state": "open", "labels": []}]},
    )
    arguments = {"repo": REPO, "numbers": [7], "holder": HOLDER}
    assert gw.call("foreman", "issue-claim", arguments, actor_id="foreman@desk-a")["success"]
    captures = Captures(tmp_path)
    head = captures.commit({"home.png": PNG})

    def as_cell(actor_id):
        upload = gw.upload("cell", captures.bundle(head), {"repo": REPO}, actor_id=actor_id)
        call = {"repo": REPO, "number": 7, "holder": HOLDER, "head": head}
        call["bundle"] = upload["data"]["id"]
        return gw.call("cell", "evidence-publish", call, actor_id=actor_id)

    assert as_cell("cell@desk-b")["error"]["code"] == "CLAIM_NOT_YOURS"
    # A cell token that names no machine cannot be bound to the foreman's, so it is refused
    assert as_cell("cell-3")["error"]["code"] == "CLAIM_NOT_YOURS"
    assert as_cell("cell@desk-a")["success"]
    assert json.dumps(gw.state.get("claimMakers")).count("foreman@desk-a") == 1
