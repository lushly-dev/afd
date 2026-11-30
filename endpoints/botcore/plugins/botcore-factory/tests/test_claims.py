"""Claim comments: written, read back, superseded, released and expired."""

from __future__ import annotations

import os
import re
from datetime import UTC, datetime
from pathlib import Path

import pytest

from botcore_factory.claims import (
    ALIAS_VARIABLE,
    Claim,
    claim_body,
    current_claim,
    forget_previous_aliases,
    format_time,
    live_claim_beside,
    machine_alias,
    parse_time,
    previous_aliases,
    release_body,
)
from botcore_factory.real_system import LocalMachine
from botcore_factory.world import Comment, WorldError

CLAIM = Claim("fix/x", "workstation", "2030-01-04T00:00:00Z")


def read_claim(*bodies: str, at: str = "2030-01-03T00:00:00Z") -> Claim | None:
    return current_claim([Comment(str(i), body) for i, body in enumerate(bodies)], parse_time(at))


def test_a_claim_comment_reads_back_and_reads_well():
    body = claim_body(CLAIM)
    assert read_claim("hello", body) == CLAIM
    assert "branch `fix/x` on `workstation`" in body and "2030-01-04T00:00:00Z" in body


def test_a_machine_goes_by_the_operator_s_alias_else_a_random_one_kept_in_its_file(tmp_path):
    path = tmp_path / "factory" / "machine-alias"
    made = machine_alias(None, path)
    assert re.fullmatch(r"host-[0-9a-f]{8}", made) and path.read_text() == made + "\n"
    # Kept: the next writer, this plugin or scripts/issue-claim.mjs, reads the same one.
    assert machine_alias(None, path) == made
    path.write_text("chosen-by-hand\n")
    assert machine_alias(None, path) == "chosen-by-hand"
    # A value that is not a plain ASCII name never reaches a comment.
    bad_names = ("", "  ", "has space", "a" * 65, "<!--", "café", "\uff11", "team/mini")
    for bad in (*bad_names, "a:b", "a..b", "x.lock", "-lead", ".hidden"):
        assert machine_alias(bad, path) == "chosen-by-hand", bad
    path.write_text("not plain!\n")
    replaced = machine_alias(None, path)
    assert re.fullmatch(r"host-[0-9a-f]{8}", replaced) and path.read_text() == replaced + "\n"
    path.write_bytes(b"\xff\xfe\n")  # Not UTF-8: replaced, not a crash.
    assert re.fullmatch(r"host-[0-9a-f]{8}", machine_alias(None, path))
    assert sorted(p.name for p in path.parent.iterdir()) == ["machine-alias"]  # no drafts left


def test_a_writer_that_lost_the_race_takes_the_alias_already_kept(tmp_path, monkeypatch):
    path = tmp_path / "machine-alias"
    real_link = os.link

    def beaten(source, target):
        Path(target).write_text("host-first00\n")  # another writer lands in between
        real_link(source, target)

    monkeypatch.setattr(os, "link", beaten)
    assert machine_alias(None, path) == "host-first00"
    assert path.read_text() == "host-first00\n"


def test_an_unwritable_home_names_the_variable_to_set(tmp_path):
    blocker = tmp_path / "file"
    blocker.write_text("")
    with pytest.raises(WorldError, match="FACTORY_MACHINE_ALIAS"):
        machine_alias(None, blocker / "factory" / "machine-alias")


def test_a_chosen_alias_is_kept_in_the_file_so_every_process_agrees(tmp_path):
    path = tmp_path / "factory" / "machine-alias"
    made = machine_alias(None, path)
    assert machine_alias(" always-on ", path) == "always-on"
    assert path.read_text() == "always-on\n"
    # A process started without the variable (a launchd lane) now goes by the same alias.
    assert machine_alias(None, path) == "always-on" != made
    # The alias it replaced is remembered, once, so the machine still answers to it.
    machine_alias("always-on", path)
    assert previous_aliases(path) == [made]
    assert machine_alias("renamed", path) == "renamed"
    assert previous_aliases(path) == [made, "always-on"]
    assert machine_alias("always-on", path) == "always-on"  # back again: each kept once
    assert previous_aliases(path) == [made, "always-on", "renamed"]
    forget_previous_aliases(path)
    assert previous_aliases(path) == []
    assert sorted(p.name for p in path.parent.iterdir()) == ["machine-alias"]  # no drafts


def test_this_machine_reads_the_variable_else_its_file_under_home(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    file = tmp_path / ".config" / "factory" / "machine-alias"
    monkeypatch.delenv(ALIAS_VARIABLE, raising=False)
    made = LocalMachine().alias()
    assert file.read_text() == made + "\n"
    monkeypatch.setenv(ALIAS_VARIABLE, "always-on")
    with_variable = LocalMachine()
    assert with_variable.alias() == "always-on"
    assert with_variable.names() == {"always-on", made, with_variable.id()}
    # The lane, started without the variable, answers to the same names after that.
    monkeypatch.delenv(ALIAS_VARIABLE)
    assert LocalMachine().names() == {"always-on", made, with_variable.id()}


def test_earliest_live_claim_wins_and_the_latest_expired_claim_remains_reportable():
    later = Claim("fix/y", "laptop", "2030-01-05T00:00:00Z")
    history = (claim_body(CLAIM), claim_body(later))
    assert read_claim(*history) == CLAIM
    assert read_claim(*reversed(history)) == later
    assert read_claim(*history, at=CLAIM.lease_until) == later
    assert read_claim(*reversed(history), at=CLAIM.lease_until) == later
    assert read_claim(*history, at=later.lease_until) == later
    assert read_claim(claim_body(CLAIM), release_body("fix/x", "dropped")) is None
    # A release for another branch leaves the claim standing.
    assert read_claim(claim_body(CLAIM), release_body("fix/z", "x")) == CLAIM


def test_a_renewal_reports_the_new_lease_and_holds_its_place_while_the_first_lease_runs():
    rival = Claim("fix/y", "workstation", "2030-01-05T00:00:00Z")
    renewed = Claim(CLAIM.branch, "laptop", "2030-01-06T00:00:00Z")
    history = (claim_body(CLAIM), claim_body(rival), claim_body(renewed))
    assert read_claim(*history) == renewed
    assert read_claim(claim_body(CLAIM), claim_body(renewed)) == renewed
    # A renewal is a new claim: once the first lease lapses, the rival that claimed between
    # holds. scripts/issue-claim.mjs reads the same; keeping the place is not decided.
    assert read_claim(*history, at=CLAIM.lease_until) == rival
    assert read_claim(*history, at=rival.lease_until) == renewed


def test_the_live_claim_beside_a_branch_is_the_one_left_holding_when_it_lets_go():
    rival = Claim("fix/y", "workstation", "2030-01-05T00:00:00Z")
    both = [Comment(str(i), body) for i, body in enumerate((claim_body(CLAIM), claim_body(rival)))]
    now = parse_time("2030-01-03T00:00:00Z")
    assert live_claim_beside(both, CLAIM.branch, now) == rival
    assert live_claim_beside(both, rival.branch, now) == CLAIM
    assert live_claim_beside(both[:1], CLAIM.branch, now) is None
    # A lapsed claim holds nothing, so the label may go, unless its branch has an open pull
    # request: scripts/issue-claim.mjs reads that claim as live.
    lapsed = parse_time(rival.lease_until)
    assert live_claim_beside(both, CLAIM.branch, lapsed) is None
    assert live_claim_beside(both, CLAIM.branch, lapsed, frozenset({rival.branch})) == rival


def test_a_branch_that_released_and_claims_again_goes_behind_the_rival_that_stayed():
    rival = Claim("fix/y", "workstation", "2030-01-05T00:00:00Z")
    again = Claim(CLAIM.branch, "laptop", "2030-01-06T00:00:00Z")
    history = (claim_body(CLAIM), claim_body(rival), release_body(CLAIM.branch, "x"))
    assert read_claim(*history, claim_body(again)) == rival


def test_a_release_leaves_an_earlier_claim_standing():
    # A session lost the race to CLAIM and released its own claim: CLAIM still holds.
    rival = Claim("t3/a", "hero", "2030-01-05T00:00:00Z")
    assert read_claim(claim_body(CLAIM), claim_body(rival), release_body("t3/a", "lost")) == CLAIM
    # A release naming no branch ends every claim.
    assert (
        read_claim(claim_body(CLAIM), claim_body(rival), "<!-- botcore-factory:release {} -->")
        is None
    )


def test_markers_this_plugin_did_not_write_are_not_claims():
    assert read_claim("no marker") is None
    assert read_claim("<!-- botcore-factory:claim {not json} -->") is None
    assert read_claim('<!-- botcore-factory:claim {"branch": "b"} -->') is None
    bad_lease = '<!-- botcore-factory:claim {"branch":"b","machine":"m","leaseUntil":"soon"} -->'
    assert read_claim(bad_lease) is None


def test_a_lease_expires_at_its_time():
    assert not CLAIM.expired(parse_time("2030-01-03T23:59:59Z"))
    assert CLAIM.expired(parse_time("2030-01-04T00:00:00Z"))


def test_times_are_utc_with_z():
    assert format_time(datetime(2030, 1, 4, tzinfo=UTC)) == "2030-01-04T00:00:00Z"
    assert parse_time("2030-01-04T00:00:00").tzinfo is not None
