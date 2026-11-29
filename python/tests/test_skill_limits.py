"""Claude Code's limits on MCP skills, against the shared vectors in
``packages/testing/src/surface/skill-limits-vectors.json``.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from afd.testing.surface import (
    CLAUDE_CODE_SKILL_LIMITS,
    CLAUDE_CODE_SOURCE,
    check_claude_code_skill_limits,
)

VECTORS_PATH = (
    Path(__file__).resolve().parents[2]
    / "packages"
    / "testing"
    / "src"
    / "surface"
    / "skill-limits-vectors.json"
)

_VECTORS: list[dict[str, Any]] = json.loads(VECTORS_PATH.read_text(encoding="utf-8"))["cases"]


def _skill(name: str, size: int = 1000) -> dict[str, Any]:
    return {
        "uri": f"skill://{name}/SKILL.md",
        "frontmatter": {"name": name, "description": name},
        "resources": [{"uri": f"skill://{name}/SKILL.md", "size": size}],
    }


@pytest.mark.parametrize("vector", _VECTORS, ids=[case["name"] for case in _VECTORS])
def test_shared_skill_limits_vectors(vector: dict[str, Any]) -> None:
    generated_count = (vector.get("generate") or {}).get("skills", 0)
    generated = [_skill(f"generated-{index}") for index in range(generated_count)]
    findings = check_claude_code_skill_limits([*vector["entries"], *generated])

    actual = [
        {
            "rule": finding.rule,
            "skill": finding.skill,
            **({"file": finding.file} if finding.file is not None else {}),
        }
        for finding in findings
    ]
    assert actual == vector["expect"]
    for finding in findings:
        assert finding.severity == "warning"
        assert finding.source == CLAUDE_CODE_SOURCE
        assert f"'{finding.skill}'" in finding.message


def test_size_warning_names_skill_limit_and_claude_code() -> None:
    findings = check_claude_code_skill_limits(_VECTORS[1]["entries"])
    assert len(findings) == 1
    finding = findings[0]
    assert finding.rule == "claude-code-file-size"
    assert finding.skill == "pdf-tools"
    assert finding.file == "references/api.md"
    assert finding.evidence == {
        "file": "references/api.md",
        "size": 100_001,
        "limit": CLAUDE_CODE_SKILL_LIMITS.text_file_bytes,
    }
    assert finding.message == (
        "Skill 'pdf-tools': 'references/api.md' is 100,001 bytes, over Claude Code's "
        "limit of 100 KB a text file for a skill it scans"
    )


def test_warns_once_about_skills_past_the_100th() -> None:
    assert check_claude_code_skill_limits([_skill(f"s-{index}") for index in range(100)]) == []

    entries = [_skill(f"s-{index}") for index in range(108)]
    findings = check_claude_code_skill_limits(entries)
    assert len(findings) == 1
    finding = findings[0]
    assert finding.rule == "claude-code-skill-count"
    assert finding.skill == "s-100"
    assert finding.evidence == {
        "count": 108,
        "limit": 100,
        "skills": [entry["frontmatter"]["name"] for entry in entries[100:]],
    }
    assert finding.message == (
        "The catalog has 108 skills; Claude Code shows up to 100 a server, so it may "
        "not show 's-100', 's-101', 's-102', 's-103', 's-104', and 3 more"
    )


def test_counts_dynamic_skill_toward_100_limit() -> None:
    entries = [
        *[_skill(f"s-{index}") for index in range(100)],
        {"uri": "skill://live/SKILL.md", "frontmatter": {"name": "live"}, "resources": "dynamic"},
    ]
    findings = check_claude_code_skill_limits(entries)
    assert len(findings) == 1
    assert findings[0].rule == "claude-code-skill-count"
    assert findings[0].skill == "live"


def test_ignores_boolean_non_finite_and_overflow_sizes_and_handles_invalid_percent_escape() -> None:
    entries = [
        {
            "uri": "skill://edge/SKILL.md",
            "frontmatter": {"name": "edge"},
            "resources": [
                {"uri": "skill://edge/flag.md", "size": True},
                {"uri": "skill://edge/nan.md", "size": float("nan")},
                {"uri": "skill://edge/huge.md", "size": 10**400},
                {"uri": "skill://edge/next.md", "size": 100_001},
                {"uri": "skill://edge/bad%ZZ.zip", "size": 10},
            ],
        }
    ]
    findings = check_claude_code_skill_limits(entries)
    assert [(finding.rule, finding.file) for finding in findings] == [
        ("claude-code-file-size", "next.md"),
        ("claude-code-unsupported-file", "bad%ZZ.zip"),
    ]


def test_trailing_newline_uri_does_not_match_skill_prefix() -> None:
    entries = [
        {
            "uri": "skill://acme/demo/SKILL.md\n",
            "resources": [{"uri": "skill://acme/demo/big.md", "size": 100_001}],
        }
    ]
    findings = check_claude_code_skill_limits(entries)
    assert len(findings) == 1
    assert findings[0].skill == "skill://acme/demo/SKILL.md\n"
    assert findings[0].file == "skill://acme/demo/big.md"
