"""The body a squash merge is given, so that GitHub credits no co-author, and the message of the
one commit the lane folds a branch into (``fold_message``), which says how a fix was found
(``found_by_refusal``).

Without a body, GitHub writes its default squash message, which adds a ``Co-authored-by:``
line for every commit author whose address isn't the merging account's. A cell's base merges
are committed as ``botcore-factory``, so every lane squash that held one credited the factory as
a co-author. A commit made under a stale address did the same. The branch's own messages,
given as the body, keep each commit's ``Assisted-by:`` trailer and credit nobody else.
"""

from __future__ import annotations

import hashlib
import re
from collections.abc import Iterable, Sequence
from typing import Any

from botcore.commands.gate_outcome.main import FIX, FOUND_BY, found_by
from botcore.commands.gate_outcome.record import CHANNELS, CLASSES

#: As ``commit-credit.mjs`` reads one: spacing before the colon still makes it a trailer.
_CO_AUTHOR = re.compile(r"^[ \t]*co-authored-by[ \t]*:", re.IGNORECASE)
#: Closing keywords GitHub recognizes (bare ``#N``, cross-repo ``owner/repo#N`` and issue URLs);
#: rewritten to plain ``Refs <target>`` on folded commits so a merge closes only the issues the
#: lane's pull request body declares (#4682), and a bare-trunk mirror never auto-closes early.
_CLOSING_TARGET = r"(?:[\w.-]+/[\w.-]+)?#\d+|https?://\S+/issues/\d+"
_CLOSING_WORD = r"(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)"
_CLOSING_KEYWORD = re.compile(
    rf"\b{_CLOSING_WORD}\s*:?\s*({_CLOSING_TARGET})(?!\d)",
    re.IGNORECASE,
)
#: Conventional-commit ``fix:`` / ``fix(scope):`` / ``fix!:`` subject prefix followed directly by
#: an issue target (e.g. ``fix: #123``): keep the prefix so ``FIX`` still matches for ``Found-by``.
_CONVENTIONAL_FIX_TARGET = re.compile(
    rf"^([ \t\r\n]*fix(?:\([^)\r\n]*\))?!?:[ \t]+)({_CLOSING_TARGET})(?!\d)",
    re.IGNORECASE,
)
#: Trailer-style closing line (``Closes: #12``) inside a closing trailer block: preserve the colon
#: so ``split_trailers`` keeps the block intact when ``with_sessions`` appends ``Factory-session:``.
_TRAILER_CLOSING = re.compile(
    rf"^({_CLOSING_WORD})[ \t]*:[ \t]*({_CLOSING_TARGET})(?!\d)",
    re.IGNORECASE,
)


def rewrite_closing_keywords(message: str) -> str:
    """Replace GitHub closing keywords (``Closes #123``, ``Fixes #4``) with plain ``Refs #N``.

    Preserves a conventional-commit ``fix:`` subject prefix (``fix: #123`` -> ``fix: Refs #123``)
    so ``Found-by:`` validation still classifies the commit as a fix, and preserves the colon on
    closing trailers (``Closes: #11`` -> ``Refs: #11``) so the git trailer block stays intact.
    """
    if not message:
        return message
    had_trailing_nl = message.endswith("\n")
    text, trailers = split_trailers(message)
    prefix_match = _CONVENTIONAL_FIX_TARGET.match(text)
    if prefix_match:
        prefix, target = prefix_match.group(1), prefix_match.group(2)
        rewritten_text = f"{prefix}Refs {target}" + _CLOSING_KEYWORD.sub(
            r"Refs \1", text[prefix_match.end() :]
        )
    else:
        rewritten_text = _CLOSING_KEYWORD.sub(r"Refs \1", text)
    if trailers:
        rewritten_trailers = []
        for trailer in trailers:
            t_match = _TRAILER_CLOSING.match(trailer)
            if t_match:
                rewritten_trailer = f"Refs: {t_match.group(2)}" + _CLOSING_KEYWORD.sub(
                    r"Refs \1", trailer[t_match.end() :]
                )
            else:
                rewritten_trailer = _CLOSING_KEYWORD.sub(r"Refs \1", trailer)
            rewritten_trailers.append(rewritten_trailer)
        result = f"{rewritten_text}\n\n" + "\n".join(rewritten_trailers)
    else:
        result = rewritten_text
    return result + ("\n" if had_trailing_nl and not result.endswith("\n") else "")


def squash_body(commits: Iterable[dict[str, Any]]) -> str:
    """The branch's commit messages, from GitHub's list of a pull request's commits (REST).

    Merge commits (more than one parent) are left out, as GitHub's default leaves them out, unless
    the branch holds nothing else: a blank body might be taken as none, and get the default
    message back. Every ``Co-authored-by:`` line is left out.
    """
    commits = list(commits)
    own = [commit for commit in commits if len(commit.get("parents") or ()) <= 1]
    messages = []
    for commit in own or commits:
        message = (commit.get("commit") or {}).get("message") or ""
        kept = [line for line in message.splitlines() if not _CO_AUTHOR.match(line)]
        text = "\n".join(kept).strip()
        if text:
            messages.append(text)
    return "\n\n".join(messages)


#: A trailer line as git reads one: a token, then a colon.
_TRAILER = re.compile(r"^[A-Za-z0-9][\w-]*[ \t]*:")
_CONTINUATION = re.compile(r"^[ \t]+\S")


def clean_message(text: str) -> str:
    """A message as git stores one: LF line endings, no trailing spaces, no leading or trailing
    blank lines and no runs of them, as ``git commit --cleanup=whitespace`` leaves it. ``#``
    lines are kept: a message that starts a line with ``#1809`` is not a comment."""
    lines = [line.rstrip(" \t") for line in re.sub(r"\r\n?", "\n", text).split("\n")]
    out: list[str] = []
    for line in lines:
        if line or (out and out[-1]):
            out.append(line)
    while out and not out[-1]:
        out.pop()
    return "\n".join(out) + "\n" if out else ""


def _trailer_key(trailer: str) -> str:
    """A trailer compared without the case of its key or the spacing around its colon."""
    key, _, value = trailer.partition(":")
    return key.strip().lower() + ": " + value.lstrip(" \t")


def split_trailers(message: str) -> tuple[str, list[str]]:
    """A message's text and its closing trailer block, one entry per trailer with any
    continuation lines kept on it. A last paragraph is a trailer block when its first line is a
    trailer and every other line a trailer or a continuation, as git reads it."""
    paragraphs = clean_message(message).rstrip("\n").split("\n\n")
    last = paragraphs[-1].split("\n")
    block = (
        len(paragraphs) > 1
        and bool(_TRAILER.match(last[0]))
        and all(_TRAILER.match(line) or _CONTINUATION.match(line) for line in last)
    )
    if not block:
        return "\n\n".join(paragraphs), []
    trailers: list[str] = []
    for line in last:
        if _TRAILER.match(line):
            trailers.append(line)
        else:
            trailers[-1] += f"\n{line}"
    return "\n\n".join(paragraphs[:-1]), trailers


def fold_message(messages: Sequence[str]) -> str:
    """The message of the one commit a branch is folded into, from its own commits' messages,
    oldest first: one commit's own, or the oldest's text, each later subject as a list item and
    each distinct trailer once. Every ``Co-authored-by:`` line is left out, as ``squash_body``
    leaves it out. The same fold as AFD's ``pnpm branch:squash`` (``scripts/branch-squash.mjs``).
    """
    kept = [
        "\n".join(line for line in message.split("\n") if not _CO_AUTHOR.match(line))
        for message in messages
    ]
    if len(kept) == 1:
        return rewrite_closing_keywords(clean_message(kept[0]))
    parts = [split_trailers(message) for message in kept]
    subjects = [text.split("\n", 1)[0] for text, _ in parts[1:]]
    sections = [parts[0][0], "\n".join(f"- {subject}" for subject in subjects)]
    seen: set[str] = set()
    trailers: list[str] = []
    for _, found in parts:
        for trailer in found:
            if _trailer_key(trailer) not in seen:
                seen.add(_trailer_key(trailer))
                trailers.append(trailer)
    if trailers:
        sections.append("\n".join(trailers))
    return rewrite_closing_keywords(clean_message("\n\n".join(sections)))


#: git's own ``isspace``, which it trims a subject's lines by and tells a blank line by: unlike
#: C's, no vertical tab or form feed.
_GIT_SPACE = " \t\n\r"


def git_subject(message: str) -> str:
    """A message's subject as git's ``%s`` gives it: blank lines at the start skipped, then the
    first paragraph's lines, each without its trailing white space, joined by single spaces."""
    lines = message.split("\n")
    at = 0
    while at < len(lines) and not lines[at].strip(_GIT_SPACE):
        at += 1
    subject: list[str] = []
    while at < len(lines) and lines[at].strip(_GIT_SPACE):
        subject.append(lines[at].rstrip(_GIT_SPACE))
        at += 1
    return " ".join(subject)


def found_by_refusal(message: str, subject: str | None = None) -> str:
    """Why the commit whose whole message is ``message`` cannot land, or ``""``: one whose subject
    is a ``fix`` must say how its bug was found, with ``Found-by: <channel> <class> [#issue]``
    lines that botcore's fix-commit inventory reads (``gate_outcome``'s ``found_by``), and none
    it cannot. ``subject`` is git's ``%s`` of that commit, as the inventory tells a fix by it;
    without it, ``git_subject(message)``. Only the commit that lands is asked, so a branch's own
    commits answering its review need none. AFD's ``pnpm branch:squash`` refuses the same
    commit (``scripts/found-by.mjs``)."""
    if not FIX.match(git_subject(message) if subject is None else subject):
        return ""
    lines, unread = found_by(message)
    if lines and not unread:
        return ""
    if unread:
        bad = [m.group(0) for m in FOUND_BY.finditer(message) if found_by(m.group(0))[1]]
        why = "it has Found-by: lines the fix-commit inventory cannot read, to replace or " + (
            "remove: " + "; ".join(f"`{line}`" for line in bad)
        )
    else:
        why = "it has no Found-by: line"
    return (
        f"FOLD_REFUSED: its folded message is a fix, and {why}. End the branch's commit with one "
        "`Found-by: <channel> <class> [#issue]` line for each issue it closes, two or three "
        f"words (channel: {', '.join(CHANNELS)}; class: {', '.join(CLASSES)}; then `#<number>` "
        "or nothing), as in `Found-by: use contract #123`"
    )


#: The trailer that names a session which made a folded change (lushly-dev/afd#1887). The lane
#: opens the pull request, so no harness records the cell's thread as its opener; botcore's
#: ``skill-usage-triggers`` reads this trailer from ``main`` instead.
SESSION_TRAILER = "Factory-session"


def session_tag(thread: str) -> str:
    """A thread's id as the trailer gives it: opaque in public history, and matched by
    ``skill-usage-triggers`` against the sessions its record holds (``sha256:`` and the first
    24 hex digits of the id's SHA-256)."""
    return "sha256:" + hashlib.sha256(thread.encode("utf-8")).hexdigest()[:24]


def with_sessions(message: str, threads: Sequence[str]) -> str:
    """``message`` with one ``Factory-session:`` trailer for each of ``threads`` it does not
    already carry, after its other trailers. Trailers an earlier fold wrote stay, so a cell
    repaired by another thread names both."""
    text, trailers = split_trailers(message)
    seen = {_trailer_key(trailer) for trailer in trailers}
    for thread in threads:
        line = f"{SESSION_TRAILER}: {session_tag(thread)}"
        if thread.strip() and _trailer_key(line) not in seen:
            seen.add(_trailer_key(line))
            trailers.append(line)
    if not trailers:
        return clean_message(message)
    return clean_message(text + "\n\n" + "\n".join(trailers))
