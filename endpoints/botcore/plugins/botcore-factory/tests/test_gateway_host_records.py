"""A machine's readiness record through the gateway (#3851): ref-publish and ref-delete on
refs/factory/hosts/<alias>, bound to the machine the token's actor names. Aliases are invented."""

from __future__ import annotations

import json

import pytest
from test_gateway_routes import REPO, Run, fixture

from botcore_factory.gateway.state import read_journal

REF = "refs/factory/hosts/host-1a2b3c4d"


@pytest.fixture
def run(tmp_path):
    def make(**overrides) -> Run:
        return Run(tmp_path / "run", fixture(**overrides))

    return make


def record(alias: str = "host-1a2b3c4d", **extra) -> dict:
    return {"files": {"host.json": json.dumps({"id": alias, "cores": 8, **extra})}}


def publish(gateway: Run, route: str, ref: str = REF, **arguments):
    body = {"message": "Readiness", **(arguments or record(ref.rsplit("/", 1)[-1]))}
    return gateway(route, "ref-publish", repo=REPO, ref=ref, **body)


def test_a_machine_publishes_and_deletes_its_own_record_and_the_journal_shows_both(run):
    gateway = run()
    published = publish(gateway, "session")
    assert published.success, published.error
    assert gateway.github()["refs"][REF] == published.data["head"]
    # The lane on the same machine (its token names the same one) republishes it.
    assert publish(gateway, "lane", **record(cores=16)).success
    deleted = gateway("session", "ref-delete", repo=REPO, ref=REF)
    assert deleted.data["deleted"] is True and REF not in gateway.github().get("refs", {})
    again = gateway("session", "ref-delete", repo=REPO, ref=REF)
    assert again.success and again.data["changed"] is False
    entries = read_journal(gateway.directory / "state" / "journal")
    writes = [(e.command, e.input.get("ref")) for e in entries]
    assert writes == [
        ("ref-publish", REF),
        ("ref-publish", REF),
        ("ref-delete", REF),
        ("ref-delete", REF),
    ]


def test_another_machine_s_record_is_refused_and_left_as_it_was(run):
    gateway = run()
    assert publish(gateway, "session").success
    head = gateway.github()["refs"][REF]
    # The foreman's test token names another machine.
    refused = publish(gateway, "foreman", **record(cores=1))
    assert refused.error.code == "FORBIDDEN" and "owner" in refused.error.suggestion
    deleted = gateway("foreman", "ref-delete", repo=REPO, ref=REF)
    assert deleted.error.code == "FORBIDDEN"
    assert gateway.github()["refs"][REF] == head
    # The owner may write any record; that leaves it bound to its machine.
    assert publish(gateway, "owner", **record(cores=2)).success
    assert publish(gateway, "foreman", **record(cores=1)).error.code == "FORBIDDEN"


def test_a_deleted_record_s_alias_is_free_again(run):
    gateway = run()
    assert publish(gateway, "session").success
    assert gateway("session", "ref-delete", repo=REPO, ref=REF).success
    assert publish(gateway, "foreman").success


def test_a_record_published_before_the_gateway_is_taken_by_the_first_machine(run):
    gateway = run(refs={REF: "c" * 40})
    assert publish(gateway, "lane").success
    assert publish(gateway, "foreman").error.code == "FORBIDDEN"


@pytest.mark.parametrize("route", ["cell", "heartbeat"])
def test_a_cell_or_a_heartbeat_token_writes_no_host_record(run, route):
    gateway = run()
    published = publish(gateway, route)
    assert published.error.code in ("REF_NOT_ALLOWED", "COMMAND_NOT_FOUND")
    assert REF not in gateway.github().get("refs", {})


@pytest.mark.parametrize(
    ("ref", "arguments", "code"),
    [
        (REF, {"files": {"host.json": json.dumps({"id": "host-other"})}}, "VALIDATION_ERROR"),
        (REF, {"files": {"host.json": "[]"}}, "VALIDATION_ERROR"),
        (REF, {"files": {"host.json": "{}", "extra.txt": "x"}}, "VALIDATION_ERROR"),
        (
            REF,
            {"files": {"host.json": json.dumps({"id": "host-1a2b3c4d", "pad": "x" * 20_000})}},
            "BODY_TOO_LARGE",
        ),
        ("refs/factory/hosts/a/b", record("a/b"), "REF_NOT_ALLOWED"),
        ("refs/factory/hosts/-flag", record("-flag"), "REF_NOT_ALLOWED"),
    ],
)
def test_a_record_that_is_not_one_machine_s_host_json_is_refused(run, ref, arguments, code):
    gateway = run()
    result = publish(gateway, "session", ref, **arguments)
    assert result.error.code == code
    assert ref not in gateway.github().get("refs", {})


# ── Review findings ─────────────────────────────────────────────────────


def test_a_publish_github_did_not_answer_stays_this_machine_s(run, monkeypatch):
    from botcore_factory.gateway.github import FakeGitHub, GitHubUnavailable

    gateway = run()
    real = FakeGitHub.write_ref_files

    def made_but_unanswered(self, *args, **kwargs):
        real(self, *args, **kwargs)
        raise GitHubUnavailable("POST /git/refs answered 502")

    monkeypatch.setattr(FakeGitHub, "write_ref_files", made_but_unanswered)
    assert publish(gateway, "session").error.code == "GITHUB_UNAVAILABLE"
    monkeypatch.setattr(FakeGitHub, "write_ref_files", real)
    assert REF in gateway.github()["refs"]
    assert publish(gateway, "foreman").error.code == "FORBIDDEN"
    assert gateway("foreman", "ref-delete", repo=REPO, ref=REF).error.code == "FORBIDDEN"


def test_a_stale_delete_leaves_a_newer_record(run):
    gateway = run()
    assert publish(gateway, "session").success
    result = gateway("session", "ref-delete", repo=REPO, ref=REF, expected_head="d" * 40)
    assert result.error.code == "HEAD_MOVED"
    assert REF in gateway.github()["refs"]


def test_a_record_no_machine_could_read_back_is_refused(run):
    gateway = run()
    result = publish(gateway, "session", **record(suggestedSlots="many"))
    assert result.error.code == "VALIDATION_ERROR" and "readiness record" in result.error.message
    assert REF not in gateway.github().get("refs", {})


def test_the_owner_s_write_binds_no_machine(run):
    gateway = run()
    assert publish(gateway, "owner").success
    assert publish(gateway, "foreman").success  # The first machine to write it takes it.
    assert publish(gateway, "session").error.code == "FORBIDDEN"
