"""``evidence-publish``'s check-only mode: can the installed App publish a pull request's video
walkthrough? (#5456)

Nothing here writes or uploads, and no answer turns an upload on. Three things are reported
apart, because one never shows the next:

- **artifact read**: the App listed the pull request's artifacts;
- **document publication**: the App itself saved the ``UI walkthrough`` Markdown for the tested
  head. Another account's artifact, such as a signed-in user's, shows nothing about the App;
- **native attachment**: an authorized pilot, run by the App outside Actions, uploaded a clip.
  GitHub uploads a clip in a separate step, so this needs the pilot's receipt beside the saved
  document: exit status 0, the App as uploader, the expected clip in the document, and the clip
  played or fully decoded. Saved Markdown whose clip failed is refused as a partial failure.

The document, its author and commit, and the pull request's current head are read from GitHub.
The receipt is only the caller's word, so a whole one makes the attachment ``reported``, never
``supported``: the pilot's own record decides that. No answer quotes the document, the clip's
URL or another account.
"""

from __future__ import annotations

import re
from typing import TYPE_CHECKING, Any

from afd import CommandResult, success

from botcore_factory.gateway.github import GitHubRefused

if TYPE_CHECKING:
    from botcore_factory.gateway.service import Gateway

NAME = "UI walkthrough"
#: No upload exists in the gateway. Turning one on is a later change, after a pilot.
UPLOADS = "off"
ALTERNATIVE = (
    "Publish stills with evidence-publish (a bundle, no check_walkthrough) and put the "
    "coverage, the checks and the upload gap in the pull request's body"
)
#: What GitHub answers when the App may not read artifacts or the preview is off for it.
_NOT_AVAILABLE = (401, 403, 404)
#: Markdown a reader sees no clip in: an HTML comment and a fenced code block.
_NOT_SHOWN = re.compile(
    r"<!--.*?(?:-->|\Z)|^ {0,3}(`{3,}|~{3,}).*?(?:^ {0,3}\1[`~]*[ \t]*$|\Z)",
    re.DOTALL | re.MULTILINE,
)


def _part(status: str, reason: str, **more: Any) -> dict[str, Any]:
    return {"status": status, "reason": reason, **more}


def _read(
    gw: Gateway, repo: str, number: int
) -> tuple[dict[str, Any], list[dict[str, Any]] | None]:
    """The artifact read's result and the rows; an outage goes up as the retry it is."""
    try:
        rows = gw.github.pull_artifacts(repo, number)
    except GitHubRefused as exc:
        answered = {"httpStatus": exc.status} if exc.status else {}
        if exc.status in _NOT_AVAILABLE:
            return _part(
                "unsupported",
                "GitHub refused the App's artifact read: the preview is off for it, or it lacks "
                "the permission",
                **answered,
            ), None
        return _part(
            "unproven", "GitHub's answer was not a list the gateway reads", **answered
        ), None
    return _part("supported", "The App listed the pull request's artifacts"), rows


def _document(
    rows: list[dict[str, Any]] | None, bot: str, head: str
) -> tuple[dict[str, Any], dict[str, Any] | None]:
    """Whether the App itself saved the walkthrough for ``head``, and that artifact."""
    if rows is None:
        return _part("unproven", "The artifacts could not be read"), None
    named = [row for row in rows if row["name"] == NAME]
    own = [row for row in named if row["creator"] == bot and row["updatedBy"] in (None, bot)]
    if not own:
        reason = (
            f"Every {NAME} artifact here was saved or edited by another account"
            if named
            else f"The pull request has no {NAME} artifact"
        )
        return _part("unproven", reason), None
    tested = [row for row in own if row["head"] == head]
    if not tested:
        return _part("unproven", f"The App's {NAME} artifact is not for the tested head"), None
    if len(tested) > 1:
        return _part("unproven", f"The App has more than one {NAME} for the tested head"), None
    if not tested[0]["body"].strip():
        return _part("unproven", f"The App's {NAME} artifact is blank"), None
    return _part("supported", f"The App saved {NAME} for the tested head"), tested[0]


def _plays(body: str, clip: str) -> bool:
    """Whether ``clip`` is a paragraph of its own in ``body``, blank lines around it: GitHub plays
    it there, and shows a link, code or nothing elsewhere. Not a Markdown parser: it sees fences,
    comments and indented code at the top level, not inside a list or an HTML block, which is one
    more reason a whole receipt is only ``reported``."""
    shown = _NOT_SHOWN.sub("-", body.replace("\r\n", "\n"))
    alone = rf"\n[ \t]*\n {{0,3}}{re.escape(clip)}[ \t]*\n[ \t]*\n"
    return re.search(alone, f"\n\n{shown}\n\n") is not None


def _attachment(
    pilot: dict[str, Any] | None, document: dict[str, Any] | None, bot: str
) -> dict[str, Any]:
    if pilot is None:
        return _part(
            "unproven",
            "No pilot receipt: an artifact read or a saved document shows nothing about video",
        )
    if pilot["uploaded_by"] != bot:  # Whatever came of it, it shows nothing about the App.
        return _part("unproven", "The receipt names another account as uploader, not the App")
    if pilot["exit_status"] != 0:
        return _part("failed", f"The pilot's publisher exited {pilot['exit_status']}")
    if pilot["verified"] == "failed":
        return _part("failed", "The uploaded clip did not play or decode")
    if document is None:
        return _part("unproven", "No document of the App's to find the clip in")
    if not _plays(document["body"], pilot["video"]):
        return _part(
            "failed",
            "The saved document has no paragraph of only the expected clip, blank lines around it",
        )
    if pilot["verified"] == "none":
        return _part("unproven", "Nobody played or fully decoded the uploaded clip")
    return _part(
        "reported",
        f"The document plays the clip; that the App uploaded it and it passed "
        f"{pilot['verified']} is the caller's receipt, which the pilot's record must confirm",
    )


def _saved(rows: list[dict[str, Any]] | None, bot: str, head: str) -> bool | None:
    """Whether the App's Markdown is there for ``head``, or for no commit, however unfit; None
    when the artifacts could not be read."""
    if rows is None:
        return None
    return any(
        row["name"] == NAME and row["creator"] == bot and row["head"] in (head, None)
        for row in rows
    )


def _pull_or_refuse(gw: Gateway, repo: str, number: int, branch: str, head: str) -> None:
    """The holder's own open pull request, whose current head is the tested one."""
    from botcore_factory.gateway.service import refuse

    pull = gw.pull_or_refuse(repo, number)
    if pull["branch"] != branch:
        raise refuse(
            "WRONG_BRANCH",
            f"Pull request {number} is not for {branch}, the holder's branch",
            "Pass the pull request of the branch that holds the issue's claim",
        )
    if gw.pull_state(pull) in ("merged", "closed"):
        raise refuse(
            "PR_CLOSED",
            f"Pull request {number} is not open",
            "Check the walkthrough of an open pull request",
            number=number,
        )
    if pull["head"] != head:
        raise refuse(
            "HEAD_MOVED",
            f"Pull request {number}'s head is {pull['head']}, not the tested {head}",
            "Test the current head, capture it again and check with that head",
            head=pull["head"],
        )


def check(
    gw: Gateway,
    repo: str,
    number: int,
    head: str,
    branch: str,
    pilot: dict[str, Any] | None,
) -> CommandResult[Any]:
    """Report on pull request ``number``; the caller's claim is already checked."""
    from botcore_factory.gateway.service import refuse

    bot = gw.config.bot
    read, rows = _read(gw, repo, number)
    # Read last, so a push while the artifacts were read is caught.
    _pull_or_refuse(gw, repo, number, branch, head)
    publication, document = _document(rows, bot, head)
    attachment = _attachment(pilot, document, bot)
    report: dict[str, Any] = {
        "pr": number,
        "head": head,
        "changed": False,
        "uploads": UPLOADS,
        "outcome": "unproven",
        "artifactRead": read,
        "documentPublication": publication,
        "nativeAttachment": attachment,
        "alternative": ALTERNATIVE,
        **({"artifact": document["number"]} if document else {}),
    }
    if attachment["status"] == "failed":
        saved = _saved(rows, bot, head)
        report["outcome"] = "partial-failure" if saved else "failed"
        raise refuse(
            "WALKTHROUGH_PARTIAL" if saved else "WALKTHROUGH_FAILED",
            f"{attachment['reason']}; "
            + (
                f"whether {NAME} was saved could not be read"
                if saved is None
                else f"{NAME} was saved without a working clip"
                if saved
                else f"no {NAME} was saved for the tested head"
            ),
            f"Do not count this as a published walkthrough. {ALTERNATIVE}",
            **report,
        )
    if read["status"] == "unsupported":
        report["outcome"] = "unsupported"
    elif attachment["status"] == "reported":
        report["outcome"] = "reported"
    return success(
        report,
        reasoning=f"Video walkthroughs by the App are {report['outcome']}; uploads stay "
        f"{UPLOADS} and nothing was published",
    )
