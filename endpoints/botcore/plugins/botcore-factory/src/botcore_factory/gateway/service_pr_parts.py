"""Gateway ``pr-review-parts`` write: post, replace, or delete bot-authored ``afd-findings-part``
comments on an open gateway pull request (#4506).

Scoped strictly to ``/lane`` and ``/owner`` on open pull requests opened by the gateway's own App
identity. Never touches comments authored by anyone else, and never touches bot comments that are
not standalone ``afd-findings-part`` blocks.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from afd import CommandResult, success

from botcore_factory.gateway.retained_scope import require_pull
from botcore_factory.gateway.secrets import check_text
from botcore_factory.review_parts import (
    MAX_REVIEW_PARTS,
    collect_part_json_strings,
    plan_part_comment_sync,
    validate_review_parts,
)

if TYPE_CHECKING:
    from botcore_factory.gateway.service import Gateway


def pr_review_parts(gw: Gateway, repo: str, number: int, parts: list[str]) -> CommandResult[Any]:
    """Reconcile a pull request's bot-authored ``afd-findings-part`` comments to ``parts``.

    An empty ``parts`` list deletes any existing bot ``afd-findings-part`` comments on the PR.
    A non-empty list validates every part (secrets, reserved markers, size limit, strict v1 block
    format, contiguous ordering ``1..N`` of ``N``) before reading or writing any comments.
    """
    from botcore_factory.gateway.service import refuse

    gw.repo(repo)
    if not isinstance(parts, list) or any(not isinstance(item, str) for item in parts):
        raise refuse(
            "VALIDATION_ERROR",
            "parts must be a list of strings",
            "Pass the ordered afd-findings-part comment bodies (or [] to clear them)",
        )
    if len(parts) > MAX_REVIEW_PARTS:
        raise refuse(
            "VALIDATION_ERROR",
            f"parts holds {len(parts)} items; at most {MAX_REVIEW_PARTS} are allowed",
            "Render the findings record within the review-parts limit",
        )
    for index, body in enumerate(parts, 1):
        gw.text(**{f"parts[{index}]": body})
    problem = validate_review_parts(parts, max_bytes=gw.config.body_max_bytes)
    if problem is not None:
        raise refuse(
            "VALIDATION_ERROR",
            f"Invalid review parts for pull request {number}: {problem}",
            "Pass the complete ordered part-1.md..part-N.md set written by findings.mjs "
            "render --parts",
            number=number,
        )
    for decoded in collect_part_json_strings(parts):
        try:
            decoded.encode("utf-8")
        except UnicodeEncodeError:
            raise refuse(
                "VALIDATION_ERROR",
                f"Review parts for pull request {number} contain non-UTF-8 surrogate code points",
                "Encode every finding line with valid UTF-8 characters only",
                number=number,
            ) from None
        refusal = check_text(
            {"parts": decoded}, gw.config.secret_patterns, gw.config.body_max_bytes
        )
        if refusal is not None:
            from botcore_factory.gateway.service import Refusal

            raise Refusal(refusal)

    pull = gw.pull_or_refuse(repo, number)
    require_pull(gw.state, repo, pull)
    state = gw.pull_state(pull)
    if state != "open":
        code = "PR_MERGED" if state == "merged" else "PR_CLOSED"
        raise refuse(
            code,
            f"Pull request {number} is {state}; its review part comments cannot be updated",
            "Call pr-status; only open pull requests take review part updates",
            number=number,
            state=state,
        )
    if pull.get("author") != gw.config.bot:
        raise refuse(
            "NOT_GATEWAY_PR",
            f"Pull request {number} was not opened by the gateway",
            "Only pull requests opened by the gateway's own identity take gateway review parts",
            number=number,
        )

    existing_comments = gw.github.comments(repo, number)
    plan = plan_part_comment_sync(existing_comments, parts, gw.config.bot)
    if plan.write_count == 0:
        return success(
            {
                "number": number,
                "author": gw.config.bot,
                "parts": len(parts),
                "created": 0,
                "updated": 0,
                "deleted": 0,
                "changed": False,
                "commentIds": list(plan.kept_ids),
            },
            reasoning=f"Pull request {number} already holds its {len(parts)} review part(s)",
        )

    gw.spend("pr-review-parts", count=plan.write_count)
    comment_ids = list(plan.kept_ids)
    for comment_id, body in plan.updates:
        gw.github.update_comment(repo, comment_id, body)
    for body in plan.creates:
        created = gw.github.add_comment(repo, number, body)
        comment_ids.append(int(created["id"]))
    for comment_id in plan.deletes:
        gw.github.delete_comment(repo, comment_id)

    return success(
        {
            "number": number,
            "author": gw.config.bot,
            "parts": len(parts),
            "created": len(plan.creates),
            "updated": len(plan.updates),
            "deleted": len(plan.deletes),
            "changed": True,
            "commentIds": comment_ids,
        },
        reasoning=(
            f"Synced {len(parts)} review part(s) on pull request {number} "
            f"(created {len(plan.creates)}, updated {len(plan.updates)}, "
            f"deleted {len(plan.deletes)})"
        ),
    )
