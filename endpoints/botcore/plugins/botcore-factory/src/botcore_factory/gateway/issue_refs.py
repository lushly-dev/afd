"""What the one-issue read says of other objects: the pull requests that close the issue, and
whose comments were deleted from it. A list GitHub gave in part, or not at all, says so."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

DELETIONS = """deletions: timelineItems(last: 100, itemTypes: [COMMENT_DELETED_EVENT]) {
      pageInfo { hasPreviousPage }
      nodes { ... on CommentDeletedEvent { deletedCommentAuthor { __typename login } } }
    }"""


def closing(node: dict[str, Any], repo: str) -> dict[str, Any]:
    """``closedBy``, with ``closedByTruncated`` when it may lack a pull request."""
    connection = node.get("closedByPullRequestsReferences") or {}
    pulls = connection.get("nodes")
    rows = pulls or []
    found = sorted(
        pull["number"]
        for pull in rows
        # A pull request the App may not read comes back as null.
        if isinstance(pull, dict)
        and (pull.get("repository") or {}).get("nameWithOwner", "").lower() == repo.lower()
    )
    whole = (
        pulls is not None
        and all(isinstance(pull, dict) for pull in rows)
        and not (connection.get("pageInfo") or {}).get("hasNextPage")
    )
    return {"closedBy": found, **({} if whole else {"closedByTruncated": True})}


def deletions(
    node: dict[str, Any], login: Callable[[dict[str, Any] | None], str | None]
) -> dict[str, Any]:
    """``deletedComments``, the author of each deleted comment (None when GitHub names nobody),
    or nothing when GitHub did not give them all."""
    connection = node.get("deletions") or {}
    rows = connection.get("nodes")
    page = connection.get("pageInfo") or {}
    if rows is None or page.get("hasPreviousPage") is not False or None in rows:
        return {}
    return {"deletedComments": [login(row.get("deletedCommentAuthor")) for row in rows]}
