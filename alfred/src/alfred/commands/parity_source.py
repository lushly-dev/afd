"""Source-text helpers for ``alfred parity``: blank comments and step over string literals, so the
checks read code and not prose. Shared by the export parsers and the vector-coverage check."""

from __future__ import annotations

import re

# ─── Source scanning helpers ─────────────────────────────────────────────────


def _strip_comments(content: str, *, rust: bool = False) -> str:
    """Blank out ``//`` and ``/* */`` comments, keeping string literals intact.

    Comment characters are replaced with spaces (newlines are kept), so
    offsets and line numbers do not change. With ``rust=True``, block comments
    nest and character literals such as ``'"'`` are skipped.
    """
    out = list(content)
    i = 0
    n = len(content)
    while i < n:
        ch = content[i]
        nxt = content[i + 1] if i + 1 < n else ""
        if ch == "/" and nxt == "/":
            end = content.find("\n", i)
            end = n if end == -1 else end
            for j in range(i, end):
                out[j] = " "
            i = end
        elif ch == "/" and nxt == "*":
            depth = 0
            j = i
            while j < n:
                if content.startswith("/*", j):
                    depth += 1 if rust or depth == 0 else 0
                    j += 2
                elif content.startswith("*/", j):
                    depth -= 1
                    j += 2
                    if depth == 0:
                        break
                else:
                    j += 1
            for k in range(i, min(j, n)):
                if out[k] != "\n":
                    out[k] = " "
            i = j
        elif ch in "\"'`" and not (rust and ch in "'`"):
            i = _skip_string(content, i, multiline=rust)
        elif rust and ch == "'":
            # A char literal ('a', '\n', '"'); a lifetime ('a) is left alone.
            m = re.match(r"'(?:\\.|[^\\'])'", content[i:])
            i += len(m.group(0)) if m else 1
        else:
            i += 1
    return "".join(out)


def _skip_string(content: str, start: int, *, multiline: bool = False) -> int:
    """Index just past the string literal that starts at ``start``.

    JavaScript ``'``/``"`` strings end at a newline; template literals and,
    with ``multiline=True``, Rust strings may span lines.
    """
    quote = content[start]
    i = start + 1
    n = len(content)
    while i < n:
        ch = content[i]
        if ch == "\\":
            i += 2
            continue
        if ch == quote:
            return i + 1
        if quote != "`" and not multiline and ch == "\n":
            return i  # unterminated single-line string
        i += 1
    return n
