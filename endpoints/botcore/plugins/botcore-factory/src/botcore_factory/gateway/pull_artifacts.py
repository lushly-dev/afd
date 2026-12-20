"""The App's read of a pull request's artifacts (#5456), GitHub's public preview.

``GET /repos/{owner}/{repo}/pulls/{number}/artifacts`` and nothing else: the gateway has no
artifact write and no attachment upload. It is apart from ``github_app`` for that file's size.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from botcore_factory.gateway.github import GitHubRefused

#: The API version GitHub documents the preview under; the App's other calls keep theirs.
_VERSION = {"X-GitHub-Api-Version": "2026-03-10"}
_PER_PAGE = 100
#: A pull request with more artifacts than this is not read as whole.
_MAX_PAGES = 5


class PullArtifactReads:
    """``GitHubApp``'s artifact read."""

    if TYPE_CHECKING:

        def _call(self, method: str, url: str, **kwargs: Any) -> Any: ...

    def pull_artifacts(self, repo: str, number: int) -> list[dict[str, Any]]:
        """Every artifact on the pull request, whatever commit it names. GitHubRefused with
        status 0 when the answer is not one this reads whole, so it never passes for none."""
        rows: list[dict[str, Any]] = []
        for page in range(1, _MAX_PAGES + 1):
            body = self._call(
                "GET",
                f"/repos/{repo}/pulls/{number}/artifacts",
                params={"commit_oid": "all", "per_page": _PER_PAGE, "page": page},
                headers=_VERSION,
            )
            if not isinstance(body, list):
                raise GitHubRefused(0, "the artifact list is not a list")
            rows += [_shape(row) for row in body]
            if len(body) < _PER_PAGE:
                return rows
        raise GitHubRefused(0, f"more than {_MAX_PAGES * _PER_PAGE} artifacts")


def _shape(row: Any) -> dict[str, Any]:
    try:
        editor, head = row["updated_by_actor"], row["commit_oid"]
        return {
            "number": int(row["number"]),
            "name": str(row["name"]),
            "creator": str(row["creator"]["login"]),
            "updatedBy": None if editor is None else str(editor["login"]),
            "head": None if head is None else str(head),
            "body": str(row["body"] or ""),
        }
    except (KeyError, TypeError, ValueError):
        raise GitHubRefused(0, "an artifact is not in the documented shape") from None
