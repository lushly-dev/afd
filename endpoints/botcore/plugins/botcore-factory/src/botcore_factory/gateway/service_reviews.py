"""The ``factory/review`` check a push publishes, and which review answers for a pushed head
(factory gateway G2): its own record, or one carried across a clean merge of main or a clean
rebase onto it (#4449, #4595). Split from ``service.py`` by responsibility.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from botcore_factory.gateway.reviews import REVIEW, review_key, review_refusal

if TYPE_CHECKING:
    from botcore_factory.gateway.service import Gateway


def publish_review(
    gateway: Gateway, repo: str, head: str, *, reconcile: bool = False, branch: str | None = None
) -> list[dict[str, Any]]:
    reviewed, record, across = review_for(gateway, repo, head, branch)
    if record is None:
        return []
    refused = review_refusal(record, reviewed)
    if refused is None and gateway.config.writers.required and not record.get("writer"):
        refused = "no writer token bound to the branch recorded this review (#4365)"
    conclusion = "success" if refused is None else "failure"
    summary = refused or "pass"
    if reviewed != head:
        summary += f" (the review of {reviewed}, carried across {across})"
    if reconcile:
        existing = gateway.github.check_runs(repo, head)
        mine = [
            run
            for run in existing
            if run.get("name") == REVIEW and run.get("app") == gateway.config.bot
        ]
        if (
            mine
            and mine[-1].get("status") == "completed"
            and mine[-1].get("conclusion") == conclusion
        ):
            return []
        gateway.spend("branch-push")
    gateway.github.create_check_run(
        repo,
        head,
        {"name": REVIEW, "conclusion": conclusion, "summary": summary},
    )
    return [{"name": REVIEW, "conclusion": conclusion}]


def review_for(
    gateway: Gateway, repo: str, head: str, branch: str | None = None
) -> tuple[str, dict[str, Any] | None, str]:
    """The review that answers for ``head``: its own record, or else the record of the
    nearest commit it was made from by clean merges of main (a merge that adds only what
    main already holds needs no new review), or else, for a pushed ``branch``, the record
    of the newest of its reviewed heads that ``head`` is a clean rebase of onto main
    (#4595: AFD's lane rebases where Lushly's merges). The head reviewed, its record or
    None, and what the review was carried across."""
    reviews = gateway.state.get("reviews", {})
    bound = gateway.config.writers.required and bool(branch)

    def answers(record: dict[str, Any] | None) -> bool:
        # With writers required, a record of another branch, or one another branch's writer
        # made, answers nothing for this one: it neither passes nor blocks it (#4365). The
        # branch's own record that no writer made answers, and publishes failure.
        writer = (record or {}).get("writer")
        return record is not None and (
            not bound
            or (
                record.get("branch") == branch
                and (not isinstance(writer, dict) or writer.get("branch") == branch)
            )
        )

    record = reviews.get(review_key(repo, head))
    if answers(record):
        return head, record, ""
    if gateway._merged_from is not None:
        try:
            chain = gateway._merged_from(
                repo, head, lambda c: answers(reviews.get(review_key(repo, c)))
            )
        except Exception:  # noqa: BLE001 - the ref is already pushed; a failed walk carries nothing
            chain = []
        for commit in chain:
            carried = reviews.get(review_key(repo, commit))
            if answers(carried):
                return commit, carried, "a clean merge of main"
    if gateway._rebased_from is not None and branch:
        prefix = review_key(repo, "")
        # Newest first; records of one second keep the order they were recorded in.
        mine = sorted(
            (
                (str(r.get("recordedAt", "")), order, str(r.get("head")))
                for order, (key, r) in enumerate(reviews.items())
                if key.startswith(prefix) and r.get("branch") == branch and r.get("head")
            ),
            reverse=True,
        )
        try:
            rebased = gateway._rebased_from(repo, head, [h for _at, _order, h in mine])
        except Exception:  # noqa: BLE001 - the ref is already pushed; a failed check carries nothing
            rebased = None
        carried = reviews.get(review_key(repo, rebased)) if rebased is not None else None
        if rebased is not None and answers(carried):
            return rebased, carried, "a clean rebase onto main"
    return head, None, ""
