"""Claude Code's limits on skills served over MCP, checked against a server's
``skills/list`` manifest (``spec/mcp-resources.md``, S3).

Port of ``packages/testing/src/surface/skill-limits.ts``.

AFD's Skills extension accepts up to 512 files and 16 MiB a skill (S2). Claude Code
accepts much less, and drops what it cannot load without telling the server, so a
catalog that is valid for AFD can be partly invisible in Claude Code. These checks
only warn: a server may serve other clients. The limits come from Claude Code's
documentation (https://code.claude.com/docs/en/mcp#use-skills-from-mcp-servers,
read 2026-11-26), which does not say whether a KB is 1,000 or 1,024 bytes; the
checks use 1,000, the lower bound.
"""

from __future__ import annotations

import math
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal
from urllib.parse import unquote


@dataclass(frozen=True)
class ClaudeCodeSkillLimits:
    """Claude Code's documented limits on an MCP server's skills."""

    skills_per_server: int = 100
    """Skills Claude Code shows from one server."""
    text_file_bytes: int = 100_000
    """Bytes of one text file."""
    skill_bytes: int = 400_000
    """Bytes of one skill's counted files together."""


CLAUDE_CODE_SKILL_LIMITS = ClaudeCodeSkillLimits()
"""Claude Code's documented limits on an MCP server's skills."""

CLAUDE_CODE_SOURCE = "Claude Code"
"""The client whose limits these are, named in every finding."""

SkillLimitRule = Literal[
    "claude-code-skill-count",
    "claude-code-file-size",
    "claude-code-skill-size",
    "claude-code-unsupported-file",
]
"""The rules :func:`check_claude_code_skill_limits` applies."""


@dataclass
class SkillLimitFinding:
    """A skill, file or catalog that Claude Code may not load. Always a warning."""

    rule: SkillLimitRule
    severity: Literal["warning"]
    skill: str
    source: str
    message: str
    suggestion: str
    evidence: dict[str, Any]
    file: str | None = None
    suppressed: bool = False


_UNSCANNED_SUFFIXES = frozenset(
    {
        "png",
        "jpg",
        "jpeg",
        "gif",
        "bmp",
        "ico",
        "svg",
        "pdf",
        "woff",
        "woff2",
        "ttf",
        "eot",
        "mp3",
        "mp4",
        "wav",
        "avi",
        "mov",
    }
)

_LOCK_FILES = frozenset(
    {
        "package-lock.json",
        "npm-shrinkwrap.json",
        "pnpm-lock.yaml",
        "yarn.lock",
        "bun.lock",
        "bun.lockb",
        "cargo.lock",
        "poetry.lock",
        "uv.lock",
        "pipfile.lock",
        "pdm.lock",
        "gemfile.lock",
        "composer.lock",
        "go.sum",
        "flake.lock",
        "package.resolved",
        "packages.lock.json",
        "pubspec.lock",
        "mix.lock",
    }
)

_ARCHIVE_SUFFIXES = frozenset(
    {
        "zip",
        "tar",
        "gz",
        "tgz",
        "bz2",
        "xz",
        "zst",
        "7z",
        "rar",
        "jar",
        "whl",
    }
)

_BINARY_SUFFIXES = frozenset(
    {
        "webp",
        "avif",
        "heic",
        "tif",
        "tiff",
        "otf",
        "exe",
        "dll",
        "so",
        "dylib",
        "wasm",
        "bin",
        "class",
        "pyc",
        "o",
        "a",
        "sqlite",
        "db",
    }
)

_UNSUPPORTED_TEXT_FOLDERS = frozenset({"dist"})

_SKILL_URI_RE = re.compile(r"\Askill://(.+)/SKILL\.md\Z")
_BAD_PERCENT_RE = re.compile(r"%(?![0-9A-Fa-f]{2})")

_FileKind = Literal["counted", "unscanned", "archive", "binary", "built-text"]

_UNSUPPORTED_REASONS: dict[str, str] = {
    "archive": "is an archive",
    "binary": "is a binary file Claude Code does not accept",
    "built-text": "is text in a build folder (dist/)",
}


def _classify(path: str) -> _FileKind:
    segments = path.split("/")
    base = (segments[-1] if segments else "").lower()
    dot = base.rfind(".")
    suffix = base[dot + 1 :] if dot > 0 else ""
    if suffix in _UNSCANNED_SUFFIXES or base in _LOCK_FILES:
        return "unscanned"
    if suffix in _ARCHIVE_SUFFIXES:
        return "archive"
    if suffix in _BINARY_SUFFIXES:
        return "binary"
    if any(segment.lower() in _UNSUPPORTED_TEXT_FOLDERS for segment in segments[:-1]):
        return "built-text"
    return "counted"


def _skill_path_of(uri: str) -> str | None:
    match = _SKILL_URI_RE.match(uri)
    return match.group(1) if match else None


def _skill_name_of(entry: Mapping[str, Any], path: str | None) -> str:
    frontmatter = entry.get("frontmatter")
    if isinstance(frontmatter, Mapping):
        name = frontmatter.get("name")
        if isinstance(name, str) and len(name) > 0:
            return name
    if path is not None:
        return path.split("/")[-1]
    return str(entry.get("uri", ""))


def _decode_uri_component(value: str) -> str:
    """Match JS ``decodeURIComponent``: decode valid UTF-8 percent-escapes, else return raw."""
    if _BAD_PERCENT_RE.search(value):
        return value
    try:
        return unquote(value, encoding="utf-8", errors="strict")
    except UnicodeDecodeError:
        return value


def _file_path_of(resource_uri: str, skill_path: str | None) -> str:
    prefix = f"skill://{skill_path}/" if skill_path is not None else None
    relative = (
        resource_uri[len(prefix) :]
        if prefix is not None and resource_uri.startswith(prefix)
        else resource_uri
    )
    path = re.split(r"[?#]", relative, maxsplit=1)[0]
    return _decode_uri_component(path)


def _format_bytes(count: int | float) -> str:
    if isinstance(count, float) and count.is_integer():
        count = int(count)
    return f"{count:,} bytes"


def _valid_size(raw: Any) -> int | float:
    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
        try:
            finite = math.isfinite(raw)
        except OverflowError:
            return 0
        if finite and raw > 0:
            return int(raw) if isinstance(raw, float) and raw.is_integer() else raw
    return 0


def check_claude_code_skill_limits(
    entries: Sequence[Mapping[str, Any]],
) -> list[SkillLimitFinding]:
    """Check a ``skills/list`` manifest against Claude Code's limits.

    Checks at most 100 skills a server, 100 KB a text file and 400 KB a skill
    (images, fonts, media and dependency lock files are not counted), and no
    archive, other binary file or text under ``dist/`` in a skill.

    Returns one warning per skill, file or catalog over a limit, in catalog
    order; empty when Claude Code can load the whole catalog.
    """
    findings: list[SkillLimitFinding] = []
    limits = CLAUDE_CODE_SKILL_LIMITS

    names: list[str] = []
    for entry in entries:
        uri = entry.get("uri")
        uri_str = uri if isinstance(uri, str) else ""
        skill_path = _skill_path_of(uri_str)
        skill = _skill_name_of(entry, skill_path)
        names.append(skill)
        counted: int | float = 0
        raw_resources = entry.get("resources")
        resources = raw_resources if isinstance(raw_resources, list) else []
        for resource in resources:
            if not isinstance(resource, Mapping) or not isinstance(resource.get("uri"), str):
                continue
            file_path = _file_path_of(resource["uri"], skill_path)
            size = _valid_size(resource.get("size"))
            kind = _classify(file_path)
            if kind == "unscanned":
                continue
            if kind != "counted":
                findings.append(
                    SkillLimitFinding(
                        rule="claude-code-unsupported-file",
                        severity="warning",
                        skill=skill,
                        file=file_path,
                        source=CLAUDE_CODE_SOURCE,
                        message=(
                            f"Skill '{skill}': '{file_path}' {_UNSUPPORTED_REASONS[kind]}, "
                            "so Claude Code does not load this skill where it scans it "
                            "(a claude.ai Directory connector, or a connector with "
                            "organization scanning)"
                        ),
                        suggestion=(
                            f"If the server is offered as a scanned connector, remove "
                            f"'{file_path}' from the skill or serve it outside the skill"
                        ),
                        evidence={"file": file_path, "kind": kind},
                    )
                )
                continue
            counted += size
            if size > limits.text_file_bytes:
                findings.append(
                    SkillLimitFinding(
                        rule="claude-code-file-size",
                        severity="warning",
                        skill=skill,
                        file=file_path,
                        source=CLAUDE_CODE_SOURCE,
                        message=(
                            f"Skill '{skill}': '{file_path}' is {_format_bytes(size)}, "
                            "over Claude Code's limit of 100 KB a text file for a skill "
                            "it scans"
                        ),
                        suggestion=(
                            f"If the server is offered as a scanned connector, split "
                            f"'{file_path}' into files of at most "
                            f"{_format_bytes(limits.text_file_bytes)}"
                        ),
                        evidence={
                            "file": file_path,
                            "size": size,
                            "limit": limits.text_file_bytes,
                        },
                    )
                )
        if counted > limits.skill_bytes:
            findings.append(
                SkillLimitFinding(
                    rule="claude-code-skill-size",
                    severity="warning",
                    skill=skill,
                    source=CLAUDE_CODE_SOURCE,
                    message=(
                        f"Skill '{skill}' is {_format_bytes(counted)}, over Claude Code's "
                        "limit of 400 KB for a skill it scans"
                    ),
                    suggestion=(
                        f"If the server is offered as a scanned connector, shrink '{skill}' "
                        f"to at most {_format_bytes(limits.skill_bytes)} of text or split "
                        "it into several skills (images, fonts, media and lock files do "
                        "not count)"
                    ),
                    evidence={"size": counted, "limit": limits.skill_bytes},
                )
            )

    if len(names) > limits.skills_per_server:
        hidden = names[limits.skills_per_server :]
        listed = [f"'{name}'" for name in hidden[:5]]
        more = f", and {len(hidden) - len(listed)} more" if len(hidden) > len(listed) else ""
        findings.append(
            SkillLimitFinding(
                rule="claude-code-skill-count",
                severity="warning",
                skill=hidden[0],
                source=CLAUDE_CODE_SOURCE,
                message=(
                    f"The catalog has {len(names)} skills; Claude Code shows up to "
                    f"{limits.skills_per_server} a server, so it may not show "
                    f"{', '.join(listed)}{more}"
                ),
                suggestion=(
                    f"Serve at most {limits.skills_per_server} skills from one server, "
                    "or split the catalog across servers"
                ),
                evidence={
                    "count": len(names),
                    "limit": limits.skills_per_server,
                    "skills": hidden,
                },
            )
        )

    return findings
