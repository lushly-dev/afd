"""The author rule as the gateway applies it (#4343): the trusted-author list, read from a
repository's default branch, and why an issue is outside work the owner has not accepted."""

from __future__ import annotations

from typing import Any

from botcore_factory.gateway.config import GatewayConfig
from botcore_factory.gateway.github import GitHub, UnusableFile
from botcore_factory.labels import (
    ACCEPTED,
    Trust,
    acceptance_from,
    author_identity,
    outside_reason,
    trusted_authors_from,
)


def read_trust(github: GitHub, config: GatewayConfig, repo: str) -> Trust | None:
    """The repository's trusted-author list, read from its default branch so no branch's copy
    counts; None when the configuration names none (no author rule). A list that is missing or
    cannot be parsed trusts no one, so every issue waits for the owner's acceptance."""
    path = config.trusted_authors.get(repo)
    if path is None:
        return None
    source = f"the default branch of {repo}: {path}"
    try:
        text = github.file(repo, path)
    except UnusableFile as exc:  # An outage or a refusal still fails the call as itself.
        return Trust((), f"cannot use the trusted-author list: {exc}", source)
    if text is None:
        return Trust(
            (),
            f"cannot use the trusted-author list: {path} is not on the default branch, or the "
            "App cannot read it",
            source,
        )
    return trusted_authors_from(text, source)


def unaccepted(issue: dict[str, Any], trust: Trust | None) -> str | None:
    """Why ``issue``, as the one-issue read gives it, is from an account off the list that the
    owner has not accepted, or accepted before its last edit or undated; None when it may go
    ahead. The same rule cell-register and lane-enqueue apply."""
    labels = issue.get("labels", [])
    dated = {"at": issue.get("acceptedAt"), "editedAt": issue.get("editedAt")}
    return outside_reason(
        labels,
        author=author_identity(issue.get("author")),
        acceptance=acceptance_from(dated) if ACCEPTED in labels else None,
        trust=trust,
    )
