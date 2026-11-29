"""The skill catalog part of ``afd validate --surface``: reads the server's
``skills/list`` manifest (``spec/mcp-resources.md``, S3) and checks it against
Claude Code's limits.

Port of ``packages/cli/src/commands/surface-skills.ts``.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

from afd.testing.surface.skill_limits import SkillLimitFinding, check_claude_code_skill_limits

SKILLS_EXTENSION_ID = "io.modelcontextprotocol/skills"
"""The Skills extension's identifier, which a server with a catalog declares (S1)."""

METHOD_NOT_FOUND = -32601
"""JSON-RPC 'method not found': a server with no catalog (S1)."""

MAX_PAGES = 50
"""The most ``skills/list`` pages read before the check gives up."""


@dataclass
class SkillCatalogCheck:
    """The result of checking a server's skill catalog."""

    skill_count: int | None = None
    """Skills the server listed; ``None`` when it serves no catalog or could not be read."""
    findings: list[SkillLimitFinding] = field(default_factory=list)
    """Every finding, ``suppressed`` set on those ``--suppress`` names."""
    warning: str | None = None
    """Why the catalog could not be read, or how many entries lacked a ``uri``."""


def _skills_declared(transport: Any) -> bool:
    """Whether the server's capabilities declare ``io.modelcontextprotocol/skills``."""
    capabilities = getattr(transport, "capabilities", None)
    if not isinstance(capabilities, Mapping):
        return False
    extensions = capabilities.get("extensions")
    return isinstance(extensions, Mapping) and SKILLS_EXTENSION_ID in extensions


def _is_suppressed(finding: SkillLimitFinding, suppressions: Sequence[str]) -> bool:
    return finding.rule in suppressions or f"{finding.rule}:{finding.skill}" in suppressions


async def check_skill_catalog(
    transport: Any,
    suppressions: Sequence[str] = (),
) -> SkillCatalogCheck:
    """Read ``skills/list`` and check it against Claude Code's limits.

    Read only when the server's capabilities declare ``io.modelcontextprotocol/skills``.
    """
    if not _skills_declared(transport):
        return SkillCatalogCheck()

    send_request = getattr(transport, "send_request", None)
    if not callable(send_request):
        return SkillCatalogCheck(
            warning=(
                f"The server declares {SKILLS_EXTENSION_ID} but this transport cannot send "
                "skills/list, so its skills were not checked"
            )
        )

    skills: list[Any] = []
    seen: set[str] = set()
    cursor: str | None = None

    for page in range(MAX_PAGES + 1):
        params: dict[str, Any] = {} if cursor is None else {"cursor": cursor}
        try:
            listed = await send_request("skills/list", params)
        except Exception as exc:  # noqa: BLE001 - report non-auth read failure as a warning
            from afd.cli.credentials import redact_urls_in_text
            from afd.transports.base import HttpStatusError

            if isinstance(exc, HttpStatusError) and exc.status in (401, 403):
                raise
            if page == 0 and getattr(exc, "code", None) == METHOD_NOT_FOUND:
                return SkillCatalogCheck(
                    warning=(
                        f"The server declares {SKILLS_EXTENSION_ID} but this connection does not "
                        "serve skills/list, so its skills were not checked; connect to its MCP "
                        "endpoint (/mcp on an AFD server)"
                    )
                )
            return SkillCatalogCheck(
                warning=(
                    f"Could not read the skill catalog (skills/list): {redact_urls_in_text(str(exc))}"
                )
            )

        raw_skills = listed.get("skills") if isinstance(listed, Mapping) else None
        if not isinstance(raw_skills, list):
            return SkillCatalogCheck(
                warning=(
                    "The skill catalog (skills/list) has no skills array; its skills were "
                    "not checked"
                )
            )
        skills.extend(raw_skills)

        next_cursor = listed.get("nextCursor") if isinstance(listed, Mapping) else None
        if not isinstance(next_cursor, str) or len(next_cursor) == 0:
            break
        if next_cursor in seen or page + 1 >= MAX_PAGES:
            return SkillCatalogCheck(
                warning=(
                    f"The skill catalog (skills/list) did not end within {MAX_PAGES} pages; "
                    "its skills were not checked"
                )
            )
        seen.add(next_cursor)
        cursor = next_cursor

    unchecked = 0
    entries: list[Mapping[str, Any]] = []
    for index, entry in enumerate(skills):
        if not isinstance(entry, Mapping) or not isinstance(entry.get("uri"), str):
            unchecked += 1
            entries.append({"uri": f"skills/list entry {index + 1}", "resources": []})
            continue
        resources = entry.get("resources")
        if isinstance(resources, list):
            unchecked += sum(
                1
                for resource in resources
                if not isinstance(resource, Mapping) or not isinstance(resource.get("uri"), str)
            )
        entries.append(entry)

    findings = check_claude_code_skill_limits(entries)
    for finding in findings:
        finding.suppressed = _is_suppressed(finding, suppressions)

    warning = (
        f"{unchecked} skills/list entries or manifest files have no uri and were not checked"
        if unchecked > 0
        else None
    )
    return SkillCatalogCheck(skill_count=len(skills), findings=findings, warning=warning)
