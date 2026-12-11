"""The label rules, with the cases of scripts/issue-labels.test.mjs, so both agree.

Each table below carries the JavaScript test's cases one for one; a rule or message changed in
one implementation fails here until the other matches.
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess

import pytest
from conftest import REPO_ROOT

from botcore_factory.labels import (
    RULE_LABELS,
    Candidate,
    DefinitionsError,
    Identity,
    author_identity,
    breaking_hold,
    dispatch_order,
    is_untriaged,
    issue_violations,
    label_differences,
    load_definitions,
    load_trusted_authors,
    load_windows,
    parse_definitions,
    parse_trusted_authors,
)

DEFINITIONS = load_definitions(REPO_ROOT / ".github/labels.json")

#: A list of its own, as the JavaScript tests use, so the rules do not depend on the checked-in one.
TRUST_TEXT = json.dumps(
    {
        "schemaVersion": 1,
        "issues": [
            {"kind": "user", "login": "owner-person", "id": 1},
            {"kind": "app", "login": "factory-bot", "id": 2},
        ],
    }
)
TRUST = parse_trusted_authors(TRUST_TEXT)
OWNER = Identity("user", "owner-person", 1)
MALLORY = Identity("user", "mallory", 66)
PLANNED_BOUNDED = ["status:planned", "execution:bounded"]


def violations(labels, assigned=False, author=OWNER, trust=TRUST):
    return issue_violations(labels, assigned, DEFINITIONS, author=author, trust=trust)


def test_the_file_defines_every_rule_label_none_legacy():
    by_name = {entry["name"]: entry for entry in DEFINITIONS}
    for name in RULE_LABELS:
        assert name in by_name, name
        assert "legacy" not in by_name[name], name
    executions = [
        e for e in DEFINITIONS if e["name"].startswith("execution:") and not e.get("legacy")
    ]
    assert len(executions) == 5


ONE = {"name": "a", "color": "ffffff", "description": "x"}


@pytest.mark.parametrize(
    "entries,message",
    [
        ([ONE, ONE], "defined twice"),
        ([{**ONE, "color": "red"}], "color"),
        ([{"name": "a", "color": "ffffff"}], "description"),
        (ONE, "list"),
    ],
)
def test_parse_rejects_duplicates_and_malformed_entries(entries, message):
    with pytest.raises(DefinitionsError, match=message):
        parse_definitions(json.dumps(entries))


def test_load_reports_a_missing_or_unparsable_file(tmp_path):
    with pytest.raises(DefinitionsError, match="Cannot read"):
        load_definitions(tmp_path / "labels.json")
    (tmp_path / "labels.json").write_text("{", encoding="utf-8")
    with pytest.raises(DefinitionsError, match="not JSON"):
        load_definitions(tmp_path / "labels.json")


@pytest.mark.parametrize(
    "labels,assigned",
    [
        (["status:planned", "execution:bounded", "needs:approach", "risk:high", "type:bug"], False),
        (["status:deferred", "needs:decision"], True),
        (["status:in-progress", "execution:deep"], False),
        (["status:parked", "type:feature"], False),
        (["status:parked", "execution:bounded"], False),
        (["status:parked", "needs:decision"], True),
    ],
)
def test_accepts_well_labelled_issues(labels, assigned):
    assert violations(labels, assigned) == []


FLAGGED = [
    (["status:planned", "status:deferred", "execution:bounded"], r"2 status labels"),
    (["status:parked", "status:deferred"], r"2 status labels \(status:deferred, status:parked\)"),
    (["status:planned", "status:parked", "execution:bounded"], r"2 status labels"),
    (["status:parked", "status:triage"], r"2 status labels"),
    (["status:in-progress", "status:parked"], r"2 status labels"),
    (["status:in-progress", "status:triage"], r"status:triage left beside"),
    (["status:triage", "priority:medium"], r"legacy label priority:medium"),
    (["status:triage", "status:needs-info"], r"legacy label status:needs-info"),
    (["status:triage", "made-up"], r"made-up is not defined"),
    (["status:triage", "priority:0", "priority:1"], r"both priority:0 and priority:1"),
    (["status:triage", "priority:0"], r"priority:0 unassigned"),
    (["status:triage", "risk:high", "risk:medium"], r"both risk:high and risk:medium"),
    (["status:planned"], r"status:planned without an execution profile"),
    (
        ["status:planned", "execution:bounded", "execution:deep"],
        r"several execution profiles \(execution:bounded, execution:deep\): keep one execution "
        r"profile",
    ),
    (["status:deferred", "blocked", "execution:deep"], r"status:deferred keeps execution:deep"),
    (["status:planned", "execution:expert-escalation"], r"expert-escalation unassigned"),
    (["status:deferred", "needs:decision"], r"needs:decision unassigned"),
    (["status:deferred", "needs:operator"], r"needs:operator unassigned"),
    (["status:planned", "execution:bounded", "blocked"], r"status:planned with blocked"),
]


@pytest.mark.parametrize("labels,message", FLAGGED, ids=[",".join(c[0]) for c in FLAGGED])
def test_flags(labels, message):
    assert re.search(message, "\n".join(violations(labels)))


def test_an_assignee_satisfies_the_rules_that_need_the_owner():
    assert violations(["status:triage", "priority:0"], True) == []
    assert violations(["status:planned", "execution:expert-escalation"], True) == []
    assert violations(["status:planned", "execution:bounded", "needs:operator"], True) == [
        "status:planned with needs:operator"
    ]


def test_messages_are_the_javascript_checker_s_word_for_word():
    assert violations(["status:planned", "status:deferred", "execution:bounded"]) == [
        "2 status labels (status:planned, status:deferred): keep exactly one",
        "status:deferred keeps execution:bounded",
    ]
    assert violations(["status:in-progress", "status:triage"]) == [
        "status:triage left beside the status:in-progress claim: remove status:triage"
    ]
    assert violations(["status:triage", "made-up", "priority:medium"]) == [
        "made-up is not defined in .github/labels.json",
        "legacy label priority:medium: re-evaluate and replace it",
    ]


@pytest.mark.parametrize(
    "labels,expected",
    [
        ([], True),
        (["status:triage", "type:bug"], True),
        (["status:accepted"], True),
        (["status:in-progress", "status:triage"], False),
        (["status:planned"], False),
        (["status:parked"], False),
    ],
)
def test_untriaged_is_no_status_or_only_triage_never_a_claim(labels, expected):
    assert is_untriaged(labels) is expected


def flat(number, labels, assigned=False, created_at="2030-01-01T09:00:00Z", author=OWNER):
    return Candidate(number, tuple(labels), assigned, created_at, author)


def test_dispatch_orders_priority_0_then_1_then_the_rest_oldest_first():
    planned = ["status:planned", "execution:bounded"]
    ready, _ = dispatch_order(
        [
            flat(1, planned, created_at="2030-01-03T00:00:00Z"),
            flat(2, planned, created_at="2030-01-01T00:00:00Z"),
            flat(3, [*planned, "priority:1"], created_at="2030-01-05T00:00:00Z"),
            flat(4, [*planned, "priority:1"], created_at="2030-01-04T00:00:00Z"),
            flat(5, planned, created_at="2030-01-01T00:00:00Z"),
        ],
        DEFINITIONS,
        trust=TRUST,
    )
    assert [issue.number for issue in ready] == [4, 3, 2, 5, 1]


def test_dispatch_holds_back_the_owner_s_lane_claims_open_prs_and_rule_breakers():
    ready, held = dispatch_order(
        [
            flat(10, ["status:planned", "execution:bounded"]),
            flat(11, ["status:planned", "execution:expert-escalation"], assigned=True),
            flat(12, ["status:planned", "execution:deep"], assigned=True),
            flat(13, ["status:planned", "execution:bounded"]),
            flat(14, ["status:planned"]),
            flat(15, ["status:deferred", "needs:decision"], assigned=True),
            flat(16, ["status:triage"]),
            flat(17, ["status:parked", "execution:bounded"]),
            flat(18, ["status:planned", "status:parked", "execution:bounded"]),
        ],
        DEFINITIONS,
        {13},
        trust=TRUST,
    )
    assert [issue.number for issue in ready] == [10]
    assert [(h["number"], "; ".join(h["reasons"])) for h in held] == [
        (11, "execution:expert-escalation: the owner's lane"),
        (12, "assigned: the owner's lane"),
        (13, "an open PR would close it"),
        (14, "breaks a rule: status:planned without an execution profile"),
        (18, "breaks a rule: 2 status labels (status:planned, status:parked): keep exactly one"),
    ]


def test_dispatch_also_holds_issues_a_claim_comment_holds():
    ready, held = dispatch_order(
        [flat(20, ["status:planned", "execution:bounded"])], DEFINITIONS, claimed={20}, trust=TRUST
    )
    assert ready == [] and held == [{"number": 20, "reasons": ["claimed"]}]


#: Authors as gh, GraphQL and the gateway report them, and as nobody can read them.
RAW_AUTHORS = [
    {"login": "owner-person", "type": "User", "id": 1},
    {"login": "owner-person", "__typename": "User", "databaseId": 1},
    {"login": "factory-bot[bot]", "type": "Bot", "id": 2},
    {"login": "factory-bot[bot]", "__typename": "Bot", "databaseId": 2},
    {"login": "Owner-Person", "type": "User", "id": 1},
    {"login": "mallory", "type": "User", "id": 66},
    # A listed login on another account (a login freed by a rename), and a listed account
    # under a new login, or under the other kind.
    {"login": "owner-person", "type": "User", "id": 99},
    {"login": "new-name", "__typename": "User", "databaseId": 1},
    {"login": "owner-person[bot]", "type": "Bot", "id": 1},
    # A mannequin, and ids or types that cannot be read.
    {"login": "owner-person", "__typename": "Mannequin", "databaseId": 1},
    {"login": "owner-person", "type": "User", "id": "MDQ6VXNlcjE="},
    {"login": "owner-person", "type": "User", "id": True},
    {"login": "owner-person", "type": "User", "id": 0},
    {"login": "owner-person", "type": "User"},
    {"login": "owner-person", "id": 1},
    {"login": "owner-person", "type": "User", "databaseId": None, "id": 1},
    {"login": "owner-person", "type": "User", "__typename": "Bot", "id": 1},
    {"login": "owner-person", "is_bot": False},
    {"login": "app/factory-bot", "is_bot": True},
    {"login": "factory-bot[bot]", "association": "NONE"},
    {"login": "factory-bot", "is_bot": False},
    {"login": "app/owner-person", "is_bot": True},
    {"login": "mallory", "is_bot": False},
    {"login": "Owner-Person"},
    {"login": "owner-person", "is_bot": True},
    {"login": "owner-person", "type": "Organization"},
    {"login": "owner person"},
    {"login": None},
    {},
    None,
    "factory-bot[bot]",
    "app/",
    {"login": "factory-bot[bot]", "type": "User"},
    {"login": "owner-person", "type": "Mannequin"},
    {"login": "owner-person", "is_bot": "false"},
    {"login": "app/factory-bot", "is_bot": 1},
]

#: The gateway's acceptance dates for an outside, accepted issue: none (a gh read), dated before
#: or without an edit, edited after, and undated.
ACCEPTANCES = [
    None,
    {"at": "2030-01-02T00:00:00Z", "editedAt": "2030-01-01T00:00:00Z"},
    {"at": "2030-01-02T00:00:00Z", "editedAt": None},
    {"at": "2030-01-02T00:00:00Z", "editedAt": "2030-01-03T00:00:00Z"},
    {"at": "2030-01-02T00:00:00Z", "editedAt": "2030-01-02T00:00:00Z"},
    {"at": None, "editedAt": None},
    {},
]

AGREEMENT = [
    *[(labels, False, RAW_AUTHORS[0]) for labels, _ in FLAGGED],
    *[(labels, True, RAW_AUTHORS[0]) for labels, _ in FLAGGED],
    (
        ["status:planned", "execution:bounded", "needs:approach", "risk:high", "type:bug"],
        False,
        RAW_AUTHORS[0],
    ),
    (["status:in-progress", "execution:deep", "status:triage", "made-up"], False, RAW_AUTHORS[0]),
    ([], False, RAW_AUTHORS[0]),
    *[(PLANNED_BOUNDED, False, raw) for raw in RAW_AUTHORS],
    *[([*PLANNED_BOUNDED, "intake:accepted"], False, raw) for raw in RAW_AUTHORS],
    *[(["status:in-progress", "execution:deep"], False, raw) for raw in RAW_AUTHORS],
    *[
        ([*PLANNED_BOUNDED, "intake:accepted"], False, RAW_AUTHORS[5], accepted)
        for accepted in ACCEPTANCES
    ],
]

#: Lists both readers must refuse, and one each must take.
LISTS = [
    TRUST_TEXT,
    "[]",
    json.dumps({"issues": []}),
    json.dumps({"schemaVersion": 2, "issues": []}),
    json.dumps({"schemaVersion": True, "issues": []}),
    json.dumps({"schemaVersion": 1, "issues": [], "other": []}),
    json.dumps({"schemaVersion": 1, "issues": [], "$comment": 1}),
    json.dumps({"schemaVersion": 1, "issues": [], "pullRequests": {}}),
    json.dumps({"schemaVersion": 1, "issues": [], "pullRequests": [["Falkicon"]]}),
    json.dumps({"schemaVersion": 1, "issues": [], "pullRequests": [{"login": {"a": "b"}}]}),
    '{"schemaVersion": 1, "issues": [], "pullRequests": [{"login": "a", "login": "b"}]}',
    json.dumps({"schemaVersion": 1, "issues": [{"kind": "user", "login": "a", "id": 1}]}),
    json.dumps({"schemaVersion": 1, "issues": [{"kind": "user", "login": "a"}]}),
    json.dumps({"schemaVersion": 1, "issues": [{"kind": "user", "login": "a", "id": "1"}]}),
    json.dumps({"schemaVersion": 1, "issues": [{"kind": "user", "login": "a", "id": -1}]}),
    # Ids both readers take alike: 501.0 is 501 to JavaScript, and 2**53 is past what it reads.
    '{"schemaVersion": 1, "issues": [{"kind": "user", "login": "a", "id": 501.0}]}',
    '{"schemaVersion": 1, "issues": [{"kind": "user", "login": "a", "id": 501.5}]}',
    '{"schemaVersion": 1, "issues": [{"kind": "user", "login": "a", "id": 9007199254740991}]}',
    '{"schemaVersion": 1, "issues": [{"kind": "user", "login": "a", "id": 9007199254740992}]}',
    json.dumps(
        {
            "schemaVersion": 1,
            "issues": [
                {"kind": "user", "login": "a", "id": 1},
                {"kind": "app", "login": "b", "id": 1},
            ],
        }
    ),
    json.dumps({"schemaVersion": 1, "issues": [{"kind": "user", "login": "a", "id": 1, "x": 1}]}),
    json.dumps({"schemaVersion": 1, "issues": ["owner-person"]}),
    json.dumps({"schemaVersion": 1, "issues": [{"login": "owner-person"}]}),
    json.dumps({"schemaVersion": 1, "issues": [{"kind": "bot", "login": "owner-person"}]}),
    json.dumps({"schemaVersion": 1, "issues": [{"kind": "app", "login": "factory-bot[bot]"}]}),
    json.dumps(
        {
            "schemaVersion": 1,
            "issues": [{"kind": "user", "login": "A"}, {"kind": "user", "login": "a"}],
        }
    ),
    '{"schemaVersion": 1.0, "issues": [{"kind": "user", "login": "owner-person"}]}',
    json.dumps({"schemaVersion": 1, "issues": [{"kind": "user", "login": 7}]}),
    '{"schemaVersion": 1, "issues": [], "issues": [{"kind": "user", "login": "owner-person"}]}',
    '{"schemaVersion": 1, "issues": [{"kind": "user", "login": "x", "login": "owner-person"}]}',
    '{"schemaVersion": 1, "\\u0069ssues": [{"kind": "user", "login": "owner-person"}]}',
]

JS_CHECK = """
import { pathToFileURL } from 'node:url';
const lib = await import(pathToFileURL(process.argv[2]).href);
const definitions = lib.loadDefinitions();
const { cases, lists, trust: trustText } = JSON.parse(process.argv[1]);
const trust = lib.parseTrustedAuthors(trustText);
const out = cases.map(([labels, assigned, raw, acceptance]) => ({
  author: lib.authorIdentity(raw),
  violations: lib.issueViolations(
    { labels, assigned, author: lib.authorIdentity(raw), acceptance }, definitions, trust),
  untriaged: lib.isUntriaged(labels),
}));
const issues = cases.map(([labels, assigned, raw], i) => ({
  number: i + 1, labels, assigned, author: lib.authorIdentity(raw),
  createdAt: `2030-01-${String(1 + (i % 9)).padStart(2, '0')}`,
}));
const order = lib.dispatchOrder(issues, definitions, new Set([2]), trust);
const parsed = lists.map((text) => {
  try { return [...lib.parseTrustedAuthors(text).keys].sort(); } catch { return null; }
});
console.log(JSON.stringify({ out, parsed, order: { ready: order.dispatchable.map((i) => i.number),
  held: order.held } }));
"""


def _identity(raw):
    found = author_identity(raw)
    return None if found is None else {"kind": found.kind, "login": found.login, "id": found.id}


def _parsed(text):
    try:
        return sorted(parse_trusted_authors(text).keys)
    except ValueError:
        return None


def test_python_and_javascript_agree_on_every_case():
    """Run scripts/issue-labels.mjs itself on every case and compare its answers."""
    node = shutil.which("node")
    assert node, "Node is required to compare the rules with scripts/issue-labels.mjs"
    script = REPO_ROOT / "scripts/issue-labels.mjs"
    payload = json.dumps({"cases": AGREEMENT, "lists": LISTS, "trust": TRUST_TEXT})
    done = subprocess.run(  # noqa: S603 - an argument list, no shell
        # The cases come first: the checker runs its CLI when argv[1] names it.
        [node, "--input-type=module", "-e", JS_CHECK, payload, str(script)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
        timeout=60,
    )
    js = json.loads(done.stdout)
    from botcore_factory.labels import acceptance_from

    python = [
        {
            "author": _identity(raw),
            "violations": issue_violations(
                labels,
                assigned,
                DEFINITIONS,
                author=author_identity(raw),
                trust=TRUST,
                acceptance=None if accepted is None else acceptance_from(accepted),
            ),
            "untriaged": is_untriaged(labels),
        }
        for labels, assigned, raw, *rest in AGREEMENT
        for accepted in [rest[0] if rest else None]
    ]
    assert python == js["out"]
    assert [_parsed(text) for text in LISTS] == js["parsed"]
    candidates = [
        Candidate(
            i + 1, tuple(labels), assigned, f"2030-01-{1 + (i % 9):02d}", author_identity(raw)
        )
        for i, (labels, assigned, raw, *_) in enumerate(AGREEMENT)
    ]
    ready, held = dispatch_order(candidates, DEFINITIONS, {2}, trust=TRUST)
    assert {"ready": [c.number for c in ready], "held": held} == js["order"]


def _windows(**entry):
    last = {"version": "3.0.0", "date": "2026-11-29"}
    return {
        "schemaVersion": 1,
        "minimumGapDays": 56,
        "units": {"afd-npm": {"lastMajor": last, **entry}},
    }


#: (parent, windows) cases the two implementations must answer alike.
BREAKING_CASES = [
    (4321, _windows(epic=4321)),
    (4321, _windows(epic=4321, open={"major": 4, "epic": 4321})),
    (4321, _windows(epic=4321, open={"major": 4, "epic": 12})),
    (99, _windows(epic=4321, open={"major": 4, "epic": 4321})),
    (None, _windows(epic=4321)),
    (4321, None),
    (5, {"schemaVersion": 1, "minimumGapDays": 90, "units": {"specimen": {"epic": 5}}}),
    (5, {"schemaVersion": 1, "units": {"specimen": {"epic": 5, "lastMajor": {"date": "x"}}}}),
    (5, {"units": []}),
    # Shapes the release check refuses: read without throwing, the same in both, never as open.
    (1, {"units": [{"epic": 1, "open": {"epic": 1, "major": 2}}]}),
    (1, {"units": {"a": {"epic": 1, "open": {"epic": True, "major": 2}}}}),
    (1, {"units": {"a": {"epic": True, "open": {"epic": 1, "major": 2}}}}),
    (1, {"units": {"a": {"epic": 1, "open": {"epic": 1, "major": 0}}}}),
    (1234, {"units": {"a": {"epic": 1234.0, "open": {"epic": 1234, "major": 4}}}}),
    (
        1,
        {"minimumGapDays": 10**9, "units": {"a": {"epic": 1, "lastMajor": {"date": "2026-11-29"}}}},
    ),
    (1, {"minimumGapDays": 90.0, "units": {"a": {"epic": 1, "lastMajor": {"date": "2026-11-29"}}}}),
    (1, {"minimumGapDays": 90.5, "units": {"a": {"epic": 1, "lastMajor": {"date": "2026-11-29"}}}}),
    (1, {"minimumGapDays": 0, "units": {"a": {"epic": 1, "lastMajor": {"date": "2026-11-29"}}}}),
    (1, {"units": {"a": {"epic": 1, "lastMajor": {"date": "2026-02-30"}}}}),
    (1, {"units": {"a": {"epic": 1, "lastMajor": {"date": "20261201"}}}}),
    (1, {"units": {"a": {"epic": 1, "lastMajor": {"date": "2026-W48-7"}}}}),
    (1, {"units": {"a": {"epic": 1}, "b": {"epic": 1}}}),
]

JS_BREAKING = """
import { pathToFileURL } from 'node:url';
const lib = await import(pathToFileURL(process.argv[2]).href);
const cases = JSON.parse(process.argv[1]);
const holds = cases.map(([parent, windows]) => lib.breakingHold({ parent }, windows));
console.log(JSON.stringify(holds));
"""


def test_breaking_holds_agree_with_javascript():
    node = shutil.which("node")
    assert node, "Node is required to compare the rules with scripts/issue-labels.mjs"
    script = REPO_ROOT / "scripts/issue-labels.mjs"
    done = subprocess.run(  # noqa: S603 - an argument list, no shell
        [node, "--input-type=module", "-e", JS_BREAKING, json.dumps(BREAKING_CASES), str(script)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
        timeout=60,
    )
    assert [breaking_hold(p, w) for p, w in BREAKING_CASES] == json.loads(done.stdout)


def test_dispatch_holds_a_breaking_issue_until_its_unit_s_window_opens():
    labels = ("status:planned", "execution:bounded", "breaking")
    issue = Candidate(30, labels, False, "2030-01-01", parent=4321)
    ready, held = dispatch_order([issue], DEFINITIONS, windows=_windows(epic=4321), trust=None)
    assert ready == []
    assert held == [
        {
            "number": 30,
            "reasons": ["breaking: afd-npm's major window is closed; it may open from 2027-01-24"],
        }
    ]
    opened = _windows(epic=4321, open={"major": 4, "epic": 4321})
    assert dispatch_order([issue], DEFINITIONS, windows=opened, trust=None) == ([issue], [])
    # No windows file read at all holds it; an issue without the label is untouched.
    assert dispatch_order([issue], DEFINITIONS, trust=None)[1][0]["reasons"] == [
        "breaking: scripts/release/major-windows.json cannot be read, so every breaking issue waits"
    ]
    plain = Candidate(31, labels[:2], False, "2030-01-01")
    assert dispatch_order([plain], DEFINITIONS, trust=None) == ([plain], [])


def test_an_outside_account_s_breaking_issue_is_held_for_its_author_and_its_window():
    labels = ("status:planned", "execution:bounded", "breaking")
    issue = Candidate(32, labels, False, "2030-01-01", MALLORY, parent=4321)
    ready, held = dispatch_order([issue], DEFINITIONS, windows=_windows(epic=4321), trust=TRUST)
    assert ready == []
    assert held == [
        {
            "number": 32,
            "reasons": [
                "breaks a rule: status:planned from outside account user mallory without "
                "intake:accepted, which only the owner adds",
                "breaking: afd-npm's major window is closed; it may open from 2027-01-24",
            ],
        }
    ]


def test_a_cell_s_own_breaking_claim_keeps_its_parent_and_passes_an_open_window():
    """``not_dispatchable_reasons(allow_own_claim=True)`` builds its own Candidate; dropping the
    parent there would hold the cell's issue with "file it under" though its window is open."""
    from dataclasses import replace

    from botcore_factory.intake import not_dispatchable_reasons
    from botcore_factory.world import Issue

    labels = ("status:in-progress", "execution:bounded", "breaking")
    issue = Issue(33, "Issue 33", labels, (), "2030-01-01T09:00:00Z", "OPEN", OWNER, parent=4321)
    open_window = _windows(epic=4321, open={"major": 4, "epic": 4321})
    # The cell holds the claim, as on a resumed branch: the own-claim path exempts it.
    opened = replace(_backlog([issue]), windows=open_window, claims={33: None})
    assert not_dispatchable_reasons(opened, issue, allow_own_claim=True) == []
    closed = replace(opened, windows=_windows(epic=4321))
    assert not_dispatchable_reasons(closed, issue, allow_own_claim=True) == [
        "breaking: afd-npm's major window is closed; it may open from 2027-01-24"
    ]


def test_the_windows_file_reads_as_none_when_missing_or_not_an_object(tmp_path):
    assert load_windows(None) is None
    assert load_windows(tmp_path / "absent.json") is None
    (tmp_path / "list.json").write_text("[]", encoding="utf-8")
    assert load_windows(tmp_path / "list.json") is None
    (tmp_path / "bad.json").write_text("{", encoding="utf-8")
    assert load_windows(tmp_path / "bad.json") is None
    (tmp_path / "ok.json").write_text('{"units": {}}', encoding="utf-8")
    assert load_windows(tmp_path / "ok.json") == {"units": {}}


LIVE = [
    {"name": e["name"], "color": e["color"].lower(), "description": e["description"]}
    for e in DEFINITIONS
    if e["name"] != "needs:repro"
]


def test_labels_match_an_identical_repository():
    everything = [{k: e[k] for k in ("name", "color", "description")} for e in DEFINITIONS]
    assert label_differences(DEFINITIONS, everything) == {"missing": [], "extra": [], "changed": []}


def test_labels_report_missing_extra_and_changed():
    changed = [
        {**label, "description": "Stuck"} if label["name"] == "blocked" else label for label in LIVE
    ]
    found = label_differences(DEFINITIONS, [*changed, {"name": "stray", "color": "000000"}])
    assert [entry["name"] for entry in found["missing"]] == ["needs:repro"]
    assert found["extra"] == ["stray"]
    assert 'blocked: description differs from GitHub ("Stuck")' in found["changed"]


def test_labels_compare_colors_without_regard_to_case():
    entry = DEFINITIONS[0]
    assert label_differences([entry], [{**entry, "color": entry["color"].upper()}])["changed"] == []


# ── the author rule (#4149) ─────────────────────────────────────────────────


def _backlog(issues, trust=TRUST):
    from datetime import UTC, datetime

    from botcore_factory.intake import Backlog

    return Backlog(
        tuple(issues), DEFINITIONS, frozenset(), {}, datetime(2030, 1, 2, tzinfo=UTC), trust
    )


def _issue(number, labels, author):
    from botcore_factory.world import Issue

    return Issue(
        number, f"Issue {number}", tuple(labels), (), "2030-01-01T09:00:00Z", "OPEN", author
    )


def test_issue_check_fails_an_outside_account_s_planned_issue_and_names_the_account():
    from botcore_factory.intake import check

    report = check(_backlog([_issue(30, PLANNED_BOUNDED, MALLORY)]))
    assert report["violations"] == [
        {
            "number": 30,
            "rule": "status:planned from outside account user mallory without intake:accepted, "
            "which only the owner adds",
        }
    ]
    assert report["dispatchable"] == []
    assert "trustedAuthors" not in report


def test_issue_check_dispatches_an_outside_account_s_issue_once_accepted():
    from botcore_factory.intake import check

    accepted = check(_backlog([_issue(31, [*PLANNED_BOUNDED, "intake:accepted"], MALLORY)]))
    assert accepted["violations"] == [] and accepted["dispatchable"] == [31]
    owner = check(_backlog([_issue(32, PLANNED_BOUNDED, OWNER)]))
    assert owner["violations"] == [] and owner["dispatchable"] == [32]


def test_cell_register_s_check_holds_an_outside_account_s_issue_even_on_its_own_claim():
    from botcore_factory.intake import not_dispatchable_reasons

    issue = _issue(33, ["status:in-progress", "execution:bounded"], MALLORY)
    backlog = _backlog([issue])
    reasons = not_dispatchable_reasons(backlog, issue, allow_own_claim=True)
    assert any("from outside account user mallory" in reason for reason in reasons), reasons
    planned = _issue(34, PLANNED_BOUNDED, MALLORY)
    assert not_dispatchable_reasons(_backlog([planned]), planned)


def test_an_issue_whose_author_cannot_be_read_is_outside():
    from botcore_factory.intake import check

    for raw in ({"login": None}, {}, None, {"login": "owner-person", "is_bot": True}, "app/"):
        assert author_identity(raw) is None, raw
    report = check(_backlog([_issue(35, PLANNED_BOUNDED, None)]))
    assert report["dispatchable"] == []
    assert report["violations"][0]["rule"].startswith(
        "status:planned from an author that cannot be read"
    )


def test_an_app_and_a_user_of_the_same_name_are_different_authors():
    assert author_identity({"login": "app/factory-bot", "is_bot": True}) == Identity(
        "app", "factory-bot"
    )
    assert author_identity({"login": "factory-bot[bot]"}) == Identity("app", "factory-bot")
    bot = {"login": "factory-bot[bot]", "type": "Bot", "id": 2}
    assert TRUST.trusts(author_identity(bot))
    assert not TRUST.trusts(author_identity({"login": "factory-bot", "type": "User", "id": 2}))
    assert not TRUST.trusts(author_identity({"login": "owner-person[bot]", "type": "Bot", "id": 1}))
    assert not TRUST.trusts(author_identity("owner-person[bot]"))
    # GitHub logins ignore case.
    assert TRUST.trusts(author_identity({"login": "Owner-Person", "type": "User", "id": 1}))


def test_an_author_is_trusted_only_by_kind_login_and_account_id_together():
    """#4168: a login freed by a rename, a listed account renamed since and a mannequin with a
    listed login are all outside, and so is an author whose id or type cannot be read."""
    from botcore_factory.intake import check

    squatter = author_identity({"login": "owner-person", "type": "User", "id": 99})
    renamed = author_identity({"login": "new-name", "__typename": "User", "databaseId": 1})
    unread = author_identity({"login": "owner-person", "is_bot": False})
    mannequin = {"login": "owner-person", "__typename": "Mannequin", "databaseId": 1}
    assert author_identity(mannequin) is None
    issues = [
        _issue(40, PLANNED_BOUNDED, squatter),
        _issue(41, PLANNED_BOUNDED, renamed),
        _issue(42, PLANNED_BOUNDED, unread),
        _issue(43, PLANNED_BOUNDED, None),
        _issue(44, PLANNED_BOUNDED, OWNER),
    ]
    report = check(_backlog(issues))
    assert report["dispatchable"] == [44]
    rules = {v["number"]: v["rule"] for v in report["violations"]}
    assert rules[40].startswith("status:planned from outside account user owner-person without")
    assert rules[41].startswith(
        "status:planned from account user new-name (id 1), which the trusted-author list names "
        "user owner-person: a renamed account is trusted again once the list names its new login"
    )
    assert rules[42].startswith(
        "status:planned from account user owner-person, whose id or type cannot be read"
    )
    assert rules[43].startswith("status:planned from an author that cannot be read")


@pytest.mark.parametrize(
    "text",
    [
        None,
        "{",
        "[]",
        json.dumps(
            {"schemaVersion": 1, "issues": [{"kind": "user", "login": "owner-person"}], "x": 1}
        ),
        json.dumps({"schemaVersion": 1, "issues": [{"login": "owner-person", "id": 1}]}),
        json.dumps({"schemaVersion": 1, "issues": [{"kind": "user", "login": "owner-person"}]}),
        json.dumps(
            {"schemaVersion": 2, "issues": [{"kind": "user", "login": "owner-person", "id": 1}]}
        ),
    ],
    ids=["missing", "not-json", "a-list", "unknown-key", "no-kind", "no-id", "another-version"],
)
def test_a_missing_unreadable_or_misshapen_list_trusts_no_one(tmp_path, text):
    from botcore_factory.intake import check

    path = tmp_path / "trusted-authors.json"
    if text is not None:
        path.write_text(text, encoding="utf-8")
    trust = load_trusted_authors(path)
    assert trust.keys == frozenset()
    assert trust.problem and trust.problem.startswith("cannot use the trusted-author list: ")
    report = check(_backlog([_issue(36, PLANNED_BOUNDED, OWNER)], trust))
    assert report["dispatchable"] == []
    assert report["trustedAuthors"] == {"problem": trust.problem}


def test_a_repository_that_names_no_list_has_no_author_rule():
    from botcore_factory.intake import check

    report = check(_backlog([_issue(37, PLANNED_BOUNDED, None)], trust=None))
    assert report["violations"] == [] and report["dispatchable"] == [37]


def test_the_list_may_carry_a_comment_and_ci_ok_s_pull_request_list():
    """#4150's ci-ok reads pullRequests from the same file; this reader leaves its entries to
    that rule but still counts their keys, so one given twice there is refused too."""
    text = json.dumps(
        {
            "$comment": "Who is trusted.",
            "schemaVersion": 1,
            "issues": [{"kind": "user", "login": "owner-person", "id": 1}],
            "pullRequests": [
                {"login": "owner-person", "type": "User", "role": "owner", "id": 7, "x": None}
            ],
        }
    )
    assert parse_trusted_authors(text).keys == frozenset({"user:owner-person"})


def test_afd_s_list_names_the_owner_the_gateway_app_and_github_actions():
    trust = load_trusted_authors(REPO_ROOT / "scripts/policy/trusted-authors.json")
    assert trust.problem is None
    assert sorted(trust.keys) == [
        "app:github-actions",
        "app:lushly-factory-gateway",
        "user:falkicon",
    ]
    assert sorted((a.login, a.id) for a in trust.accounts) == [
        ("Falkicon", 943328),
        ("github-actions", 41898282),
        ("lushly-factory-gateway", 357175431),
    ]


def test_the_hold_outside_work_job_s_fixture_gives_the_job_s_answers():
    """docs/features/complete/outside-trust/scenarios/hold-outside-work.scenario.yaml is checked,
    not run (the factory's example repository names no list): its rule runs here, on its fixture
    read as the fixture world reads it, with a list naming example-owner."""
    from botcore_factory.fixture_parts import _issue as fixture_issue
    from botcore_factory.intake import check, not_dispatchable_reasons

    data = json.loads(
        (
            REPO_ROOT / "docs/features/complete/outside-trust/scenarios/fixtures/outside-issue.json"
        ).read_text(encoding="utf-8")
    )
    issues = [fixture_issue(raw) for raw in data["issues"]]
    trust = parse_trusted_authors(
        json.dumps(
            {"schemaVersion": 1, "issues": [{"kind": "user", "login": "example-owner", "id": 501}]}
        )
    )
    backlog = _backlog(issues, trust)
    report = check(backlog)
    assert [v["number"] for v in report["violations"]] == [302]
    assert "outside account user example-stranger" in report["violations"][0]["rule"]
    assert report["dispatchable"] == [301, 303]
    stranger, accepted = issues[1], issues[2]
    assert any("intake:accepted" in r for r in not_dispatchable_reasons(backlog, stranger))
    assert not_dispatchable_reasons(backlog, accepted) == []


@pytest.mark.parametrize(
    "text",
    [
        '{"schemaVersion": 1, "issues": [], '
        '"issues": [{"kind": "user", "login": "owner-person", "id": 1}]}',
        '{"schemaVersion": 2, "schemaVersion": 1, "issues": []}',
        '{"schemaVersion": 1, '
        '"issues": [{"kind": "user", "login": "x", "login": "owner-person", "id": 1}]}',
        '{"schemaVersion": 1, "issues": [], "\\u0069ssues": [{"kind": "user", "login": "a"}]}',
    ],
    ids=["issues-twice", "version-twice", "login-twice", "escaped-key"],
)
def test_a_key_given_twice_or_a_backslash_makes_the_list_trust_no_one(tmp_path, text):
    path = tmp_path / "trusted-authors.json"
    path.write_text(text, encoding="utf-8")
    trust = load_trusted_authors(path)
    assert trust.keys == frozenset()
    assert trust.problem in (
        "cannot use the trusted-author list: a key is given twice",
        "cannot use the trusted-author list: the list holds a backslash",
    )


def test_a_list_nested_too_deeply_trusts_no_one_and_says_why(tmp_path):
    path = tmp_path / "trusted-authors.json"
    path.write_text("[" * 100_000 + "]" * 100_000, encoding="utf-8")
    trust = load_trusted_authors(path)
    assert trust.keys == frozenset()
    assert trust.problem == "cannot use the trusted-author list: it is nested too deeply"


def test_a_backlog_must_be_given_the_trusted_authors():
    """None means "this repository has no author rule", so a caller must say it."""
    from datetime import UTC, datetime

    from botcore_factory.intake import Backlog

    with pytest.raises(TypeError):
        Backlog((), DEFINITIONS, frozenset(), {}, datetime(2030, 1, 2, tzinfo=UTC))  # type: ignore[call-arg]


def test_a_parent_in_another_repository_is_no_parent():
    from botcore_factory.real_github import _issue

    def raw(parent_url):
        return {
            "number": 7,
            "url": "https://github.com/lushly-dev/afd/issues/7",
            "parent": {"number": 4321, "url": parent_url},
        }

    assert _issue(raw("https://github.com/lushly-dev/afd/issues/4321")).parent == 4321
    assert _issue(raw("https://github.com/lushly-dev/lushly/issues/4321")).parent is None
    assert _issue({"number": 7, "url": "https://github.com/lushly-dev/afd/issues/7"}).parent is None


# ── #4343 item 1: the list read's acceptance is dated before it is judged ──


class _OneIssueReads:
    """A GitHub whose one-issue read gives each number's issue, or fails for one in ``fail``."""

    def __init__(self, issues, fail=()):
        self.issues = {issue.number: issue for issue in issues}
        self.fail = set(fail)
        self.read: list[int] = []

    def get_issue(self, number):
        from botcore_factory.world import WorldError

        self.read.append(number)
        if number in self.fail:
            raise WorldError("the gateway did not answer")
        return self.issues[number]


def _accepted(number, author, at, edited=None, labels=PLANNED_BOUNDED):
    from dataclasses import replace

    from botcore_factory.labels import Acceptance

    issue = _issue(number, [*labels, "intake:accepted"], author)
    return replace(issue, acceptance=Acceptance(at, edited))


def test_issue_check_holds_an_outside_issue_edited_after_its_acceptance():
    """The list read gives no dates; issue-check reads such an issue again by number, so it
    agrees with cell-register instead of listing it as dispatchable."""
    from botcore_factory.intake import check, dated

    listed = _issue(41, [*PLANNED_BOUNDED, "intake:accepted"], MALLORY)
    github = _OneIssueReads(
        [_accepted(41, MALLORY, "2030-01-02T00:00:00Z", "2030-01-03T00:00:00Z")]
    )
    report = check(_backlog([dated(github, listed, TRUST)]))
    assert github.read == [41]
    assert report["dispatchable"] == []
    assert "edited after intake:accepted" in report["violations"][0]["rule"]


def test_issue_check_dispatches_an_outside_issue_whose_acceptance_stands():
    from botcore_factory.intake import check, dated

    listed = _issue(42, [*PLANNED_BOUNDED, "intake:accepted"], MALLORY)
    github = _OneIssueReads(
        [_accepted(42, MALLORY, "2030-01-02T00:00:00Z", "2030-01-01T00:00:00Z")]
    )
    report = check(_backlog([dated(github, listed, TRUST)]))
    assert report["violations"] == [] and report["dispatchable"] == [42]


def test_a_failed_dated_read_holds_the_issue_and_trusted_or_unlabelled_issues_are_not_read():
    from botcore_factory.intake import check, dated

    listed = _issue(43, [*PLANNED_BOUNDED, "intake:accepted"], MALLORY)
    github = _OneIssueReads([], fail={43})
    held = dated(github, listed, TRUST)
    assert check(_backlog([held]))["dispatchable"] == []
    # Only outside work carrying the label costs a read; no list means no author rule.
    reads = _OneIssueReads([])
    for issue, trust in (
        (_issue(44, [*PLANNED_BOUNDED, "intake:accepted"], OWNER), TRUST),
        (_issue(45, PLANNED_BOUNDED, MALLORY), TRUST),
        (_issue(46, [*PLANNED_BOUNDED, "intake:accepted"], MALLORY), None),
    ):
        assert dated(reads, issue, trust) is issue
    assert reads.read == []


def test_a_label_taken_off_since_the_list_read_is_judged_as_it_now_is():
    from botcore_factory.intake import check, dated

    listed = _issue(47, [*PLANNED_BOUNDED, "intake:accepted"], MALLORY)
    github = _OneIssueReads([_issue(47, PLANNED_BOUNDED, MALLORY)])
    assert check(_backlog([dated(github, listed, TRUST)]))["dispatchable"] == []


def test_the_second_read_gives_only_labels_and_dates_and_must_name_the_issue():
    """The trust check reads the list's author: a second read naming another author, or
    another issue, does not change who filed it or date its acceptance."""
    from dataclasses import replace

    from botcore_factory.intake import check, dated

    listed = _issue(48, [*PLANNED_BOUNDED, "intake:accepted"], MALLORY)
    by_owner = replace(_accepted(48, OWNER, "2030-01-02T00:00:00Z"), title="Renamed")
    kept = dated(_OneIssueReads([by_owner]), listed, TRUST)
    assert kept.author == listed.author and kept.title == listed.title
    assert kept.acceptance == by_owner.acceptance
    other = _OneIssueReads([])
    other.issues[48] = _accepted(49, MALLORY, "2030-01-02T00:00:00Z")
    assert check(_backlog([dated(other, listed, TRUST)]))["dispatchable"] == []


def test_the_accepted_list_names_outside_work_only_once_its_acceptance_stands():
    """Triage classifies an accepted deferral again; outside work waits until the dated read
    shows the owner's acceptance standing, as dispatch does (#4343)."""
    from dataclasses import replace

    from botcore_factory.intake import check

    deferral = ["status:deferred", "needs:decision", "intake:accepted"]
    standing = replace(_accepted(50, MALLORY, "2030-01-02T00:00:00Z"), labels=tuple(deferral))
    edited = replace(standing, number=51)
    edited = replace(
        edited, acceptance=replace(edited.acceptance, edited_at="2030-01-03T00:00:00Z")
    )
    trusted = _issue(52, deferral, OWNER)
    assert check(_backlog([standing, edited, trusted]))["accepted"] == [50, 52]


def test_issue_check_says_why_a_dated_read_failed_rather_than_hold_silently():
    """#4343: an outage reads as one, not as an acceptance the owner must give again; the
    plugin's counterpart of issue-labels.mjs's stderr line."""
    from dataclasses import replace

    from botcore_factory.intake import check, dated

    listed = _issue(53, [*PLANNED_BOUNDED, "intake:accepted"], MALLORY)
    other = _OneIssueReads([])
    other.issues[54] = _accepted(55, MALLORY, "2030-01-02T00:00:00Z")
    failures: dict[int, str] = {}
    held = [
        dated(_OneIssueReads([], fail={53}), listed, TRUST, failures),
        dated(other, replace(listed, number=54), TRUST, failures),
    ]
    assert failures == {
        53: "the gateway's dated read failed: the gateway did not answer",
        54: "the gateway's dated read returned issue 55",
    }
    report = check(replace(_backlog(held), undated=failures))
    assert report["dispatchable"] == []
    assert report["undatedReads"] == [
        {"number": 53, "reason": failures[53]},
        {"number": 54, "reason": failures[54]},
    ]
    assert "undatedReads" not in check(_backlog([]))
