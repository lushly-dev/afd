"""``evidence-publish``: a change's UX captures on ``refs/evidence/issue-<n>`` (#3963).

The caller commits its capture folder on top of the ref's current tip (an orphan root when the
ref is absent), bundles it and uploads it to ``POST /<route>/uploads``, as ``branch-push`` does.
The gateway reads the commit from its own mirror, never from what the caller says: a flat tree
of images (PNG, JPEG, WebP, GIF, each matching its type's leading bytes) and an optional
``README.md``, within size limits, whose only parent is the tip it replaces. A recapture so
keeps the earlier commits, and the links that name them, reachable. The ref is built from the
issue's number, so no other ref is in reach, and only the holder of that issue's claim (or the
owner) publishes it. The journal keeps the write under ``issue#<n>``.

With ``walkthrough`` it publishes nothing: it checks the same claim, then reports whether the
installed App can publish a pull request's video (``gateway/walkthrough.py``, #5456).
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from afd import CommandResult, success

from botcore_factory.gateway import claim_makers, writers
from botcore_factory.gateway import claims as claim_rules
from botcore_factory.gateway import walkthrough as walkthrough_check
from botcore_factory.gateway.github import HeadMoved
from botcore_factory.gateway.retained_scope import require_writable
from botcore_factory.gateway.uploads import MAX_INSPECTED_ENTRIES

if TYPE_CHECKING:
    from botcore_factory.gateway.service import Gateway

EVIDENCE_PREFIX = "refs/evidence/issue-"
README = "README.md"
#: Each image's ceiling, and the whole capture's.
MAX_IMAGE_BYTES = 5 * 1024 * 1024
MAX_TOTAL_BYTES = 20 * 1024 * 1024
_SIGNATURES: dict[str, tuple[bytes, ...]] = {
    ".png": (b"\x89PNG\r\n\x1a\n",),
    ".jpg": (b"\xff\xd8\xff",),
    ".jpeg": (b"\xff\xd8\xff",),
    ".gif": (b"GIF87a", b"GIF89a"),
}
ALLOWED = (*_SIGNATURES, ".webp")


def _image_kind(content: bytes, suffix: str) -> bool:
    if suffix == ".webp":
        return content[:4] == b"RIFF" and content[8:12] == b"WEBP"
    return content.startswith(_SIGNATURES[suffix])


def _not_allowed(name: str, why: str) -> Exception:
    from botcore_factory.gateway.service import refuse

    return refuse(
        "EVIDENCE_NOT_ALLOWED",
        f"{name}: {why}; nothing was published",
        "Commit only a flat folder of .png, .jpg, .jpeg, .webp and .gif captures (each at most "
        f"{MAX_IMAGE_BYTES // (1024 * 1024)} MiB, {MAX_TOTAL_BYTES // (1024 * 1024)} MiB and "
        f"{MAX_INSPECTED_ENTRIES} files in all) "
        f"and an optional {README}, then bundle and upload it again",
        file=name,
    )


def _holds_or_refuse(gw: Gateway, repo: str, number: int, holder: dict[str, Any]) -> None:
    """Only the holder of the issue's live claim publishes its evidence; the owner any."""
    from botcore_factory.gateway.service import refuse

    issue = gw.issue_or_refuse(repo, number)
    if issue.get("state") != "open":
        raise refuse(
            "ISSUE_CLOSED",
            f"Issue {number} is closed; nothing was published",
            "Reopen the issue (or file a follow-up) before publishing captures for it",
        )
    if gw.route == "owner":
        return
    now = gw.now()
    standing, _, _ = claim_rules.read_claims(
        number,
        gw.github.comments(repo, number),
        gw.config,
        now,
        closed_at=claim_rules.reopened_close_at(issue),
        void=claim_rules.void(gw.state),
    )
    live = [claim for claim in standing if not claim.stale(now)]
    if not live:
        raise refuse(
            "NOT_CLAIMED",
            f"Issue {number} has no live claim; nothing was published",
            "Claim the issue first (a cell's claim is made at cell-register); only its holder "
            "publishes its evidence",
        )
    held = next((c for c in live if c.held_by(holder["branch"], holder["machine"])), None)
    if held is None:
        raise refuse(
            "NOT_HOLDER",
            f"Issue {number} is held by {live[-1].describe()}, not by {holder['branch']} on "
            f"{holder['machine']}; nothing was published",
            "Pass the holder your claim names (claim-list shows it); only the holder publishes "
            "the issue's evidence",
            holder=live[-1].holder(),
        )
    claim_makers.check(gw, repo, held, "nothing was published")


def _check_tree(gw: Gateway, entries: list[dict[str, Any]]) -> list[str]:
    """The capture's file names, once every file is one the evidence ref may carry."""
    if not entries:
        raise _not_allowed("the commit", "its tree is empty")
    total = sum(int(entry["size"]) for entry in entries if entry["type"] == "blob")
    for entry in entries:
        name = str(entry["name"])
        if entry["type"] != "blob" or entry["mode"] != "100644":
            raise _not_allowed(name, "not a plain file (a folder, link, submodule or executable)")
    if total > MAX_TOTAL_BYTES:
        raise _not_allowed("the commit", f"{total} bytes in all, over {MAX_TOTAL_BYTES}")
    if len(entries) > MAX_INSPECTED_ENTRIES:
        raise _not_allowed("the commit", f"{len(entries)} files, over {MAX_INSPECTED_ENTRIES}")
    for entry in entries:
        name = str(entry["name"])
        if name == README:
            content = entry.get("content")
            if content is None or int(entry["size"]) > gw.config.body_max_bytes:
                raise _not_allowed(name, f"larger than {gw.config.body_max_bytes} bytes")
            try:
                text = bytes(content).decode("utf-8")
            except UnicodeDecodeError:
                raise _not_allowed(name, "not UTF-8 text") from None
            gw.text(readme=text)  # The secret scan every body gets.
            continue
        suffix = name[name.rfind(".") :].lower() if "." in name else ""
        if suffix not in ALLOWED:
            raise _not_allowed(name, "not an image type the evidence ref carries")
        if int(entry["size"]) > MAX_IMAGE_BYTES or entry.get("content") is None:
            raise _not_allowed(name, f"larger than {MAX_IMAGE_BYTES} bytes")
        if not _image_kind(bytes(entry["content"]), suffix):
            raise _not_allowed(name, f"its bytes are not a {suffix[1:].upper()} image")
    return sorted(str(entry["name"]) for entry in entries)


def evidence_publish(  # noqa: PLR0913 - the command's inputs
    gw: Gateway,
    repo: str,
    number: int,
    holder: dict[str, Any],
    head: str,
    bundle: str | None,
    expected_head: str | None,
    walkthrough: dict[str, Any] | None = None,
) -> CommandResult[Any]:
    from botcore_factory.gateway.service import refuse

    gw.repo(repo)
    gw.text(**{f"holder.{key}": value for key, value in holder.items()})
    require_writable(gw.state, repo, holder["branch"], head=head, issues=[number])
    writers.check_holder(gw, repo, holder)
    if walkthrough is not None:
        if bundle is not None or expected_head is not None:
            raise refuse(
                "VALIDATION_ERROR",
                "check_walkthrough publishes nothing, so it takes no bundle or expected_head",
                "Leave both out to check, or leave check_walkthrough out to publish images",
            )
        _holds_or_refuse(gw, repo, number, holder)
        return walkthrough_check.check(
            gw, repo, walkthrough["pr"], head, holder["branch"], walkthrough["pilot"]
        )
    if bundle is None:
        raise refuse(
            "VALIDATION_ERROR",
            "bundle is required to publish captures; nothing was published",
            "Bundle the capture commit, upload it through POST /uploads and pass the id",
            missingFields=["bundle"],
        )
    ref = f"{EVIDENCE_PREFIX}{number}"
    if ref in gw.config.protected_refs:
        raise refuse(
            "PROTECTED_REF",
            f"{ref} is protected; no caller publishes it",
            "Ask the owner to lift the protection, or publish the captures for another issue",
            ref=ref,
        )
    _holds_or_refuse(gw, repo, number, holder)
    upload = gw.upload_or_refuse(repo, bundle, head)
    current = gw.github.ref(repo, ref)
    if expected_head is not None and current not in (expected_head, head):
        raise refuse(
            "HEAD_MOVED",
            f"{ref} is at {current or 'nothing'}, not expected {expected_head}; nothing was "
            "published",
            "Fetch the ref, commit the capture on its tip, bundle, upload and call again",
            head=current,
        )
    if current == head:
        gw.consume_upload(bundle)  # A retry of a write GitHub made but did not answer.
        return success(
            {"ref": ref, "head": head, "changed": False, "previous": current},
            reasoning=f"{ref} is already at {head[:12]}",
        )
    commit = (
        gw.inspect(repo, head, MAX_IMAGE_BYTES, MAX_TOTAL_BYTES) if gw.inspect is not None else None
    )
    if commit is None:
        raise refuse(
            "UPLOAD_NOT_FOUND",
            f"The gateway cannot read {head} as a commit from upload {bundle}; nothing was "
            "published",
            "Pass the capture commit itself (not a tag), upload the bundle again through "
            "POST /uploads and pass the id it returns",
        )
    wanted = [current] if current else []
    if commit["parents"] != wanted:
        raise refuse(
            "HEAD_MOVED",
            f"{head[:12]}'s parent must be {ref}'s tip, {current or 'none (an orphan root)'}; "
            "nothing was published",
            "Fetch the ref, commit the capture on its tip (an orphan commit when it is absent), "
            "bundle, upload and call again, so earlier links keep working",
            head=current,
        )
    files = _check_tree(gw, commit["entries"])
    gw.credit(repo, bundle, upload, head)  # The owner authors every commit the gateway adds.
    gw.spend("evidence-publish")
    try:
        gw.github.update_ref(repo, ref, head, current)
    except HeadMoved as moved:
        raise refuse(
            "HEAD_MOVED",
            f"{ref} moved to {moved.head or 'nothing'} while publishing; nothing was published",
            "Fetch the ref, commit the capture on its new tip and call again",
            head=moved.head,
        ) from None
    gw.consume_upload(bundle)
    return success(
        {"ref": ref, "head": head, "changed": True, "previous": current, "files": files},
        reasoning=f"Published {len(files)} file(s) to {ref} at {head[:12]}",
    )
