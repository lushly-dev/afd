"""YAML 1.2 core-schema frontmatter parser for Agent Skills (``spec/mcp-resources.md``, S2).

``SKILL.md`` begins with a line ``---``, then one YAML mapping, then a closing line ``---``. The
YAML is resolved with the YAML 1.2 core schema (so unquoted ``2026-11-01`` and ``yes`` remain
strings, ``0o10`` is 8 and ``0x10`` is 16), with no tags, anchors, aliases, repeated keys,
non-string mapping keys, non-finite numbers or nesting deeper than 64 levels.

Events come from PyYAML's ``yaml.parse`` stream and the JSON value is built here, so those rules
are ours and never PyYAML's YAML 1.1 defaults.
"""

from __future__ import annotations

import math
import re
from itertools import chain
from typing import Any

MAX_FRONTMATTER_DEPTH = 64
"""Nesting deeper than this is refused: frontmatter is metadata."""

_BOM = "\N{ZERO WIDTH NO-BREAK SPACE}"
"""The byte order mark, U+FEFF."""

# YAML 1.2 Core Schema plain-scalar patterns (YAML 1.2.2, §10.3.2).
_NULL_VALUES = frozenset({"", "null", "Null", "NULL", "~"})
_TRUE_VALUES = frozenset({"true", "True", "TRUE"})
_FALSE_VALUES = frozenset({"false", "False", "FALSE"})
_INT_DEC_RE = re.compile(r"\A[-+]?[0-9]+\Z", re.ASCII)
_INT_OCT_RE = re.compile(r"\A0o[0-7]+\Z", re.ASCII)
_INT_HEX_RE = re.compile(r"\A0x[0-9a-fA-F]+\Z", re.ASCII)
_FLOAT_RE = re.compile(
    r"\A[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?\Z",
    re.ASCII,
)
_INF_RE = re.compile(r"\A[-+]?\.(?:inf|Inf|INF)\Z", re.ASCII)
_NAN_RE = re.compile(r"\A\.(?:nan|NaN|NAN)\Z", re.ASCII)


class FrontmatterError(ValueError):
    """Raised when ``SKILL.md`` frontmatter breaks a rule of S2."""


def _is_fence(line: str) -> bool:
    if line.endswith("\r\n"):
        return line[:-2] == "---"
    if line.endswith("\n"):
        return line[:-1] == "---"
    return line == "---"


def _extract_yaml(text: str) -> str:
    """Return the YAML text between the opening and closing ``---`` lines."""
    # Split only on LF so Unicode/control separators (U+2028, bare CR, etc.) never close fences.
    lines = re.split(r"(?<=\n)", text)
    if not lines or not _is_fence(lines[0]):
        raise FrontmatterError("SKILL.md must begin with a line ---")
    body: list[str] = []
    for line in lines[1:]:
        if _is_fence(line):
            return "".join(body)
        body.append(line)
    raise FrontmatterError("the frontmatter has no closing line ---")


def _is_marker(line: str, marker: str) -> bool:
    # A document marker (``---`` or ``...``) at a line's start, before its end, a space or a tab.
    return line.startswith(marker) and line[3:4] in ("", " ", "\t")


def _is_blank_or_comment(line: str) -> bool:
    rest = line.lstrip(" \t")
    return not rest or rest.startswith("#")


def _strip_outer_byte_order_marks(yaml_text: str) -> tuple[str, list[int]]:
    """``yaml_text`` without a byte order mark that starts a line outside the document.

    YAML 1.2 (section 5.2) allows one at the start of the stream and before a document or a comment
    outside it: before the first content (or a ``---`` or ``%`` directive line), or after a ``...``
    line. One mark per line at most is dropped, here alone: the scanner drops none. A mark that
    starts a line inside the document before its first content (after a ``---`` line or a
    directive) is refused, as YAML 1.2 forbids it there (#4082). The offsets of the other marks
    come back too: YAML 1.2 lets only a quoted scalar hold one (#4118), which the parser's events
    show.

    Raises:
        FrontmatterError: When a mark starts a line between a ``---`` line or directive and the
            document's first content.
    """
    if "\ufeff" not in yaml_text:
        return yaml_text, []
    started = ended = directive_seen = content_seen = False
    out: list[str] = []
    inner: list[int] = []
    offset = 0
    # Lines end where the scanner's do: at LF, CRLF or a bare CR.
    for raw in re.split(r"(?<=\n)|(?<=\r)(?!\n)", yaml_text):
        if raw.startswith("\ufeff") and ((not started and not directive_seen) or ended):
            raw = raw[1:]
        elif raw.startswith(_BOM) and not content_seen:
            raise FrontmatterError("a byte order mark is not allowed inside a YAML document")
        line = raw.rstrip("\r\n")
        if not started and not ended and line.startswith("%"):
            directive_seen = True
        elif _is_marker(line, "---"):
            started = True
            # A flow mapping may follow the marker on its line (`--- {a: b}`).
            content_seen = content_seen or not _is_blank_or_comment(line[3:])
        elif _is_marker(line, "..."):
            ended = True
        elif not _is_blank_or_comment(line):
            started = content_seen = True
        at = raw.find(_BOM)
        while at != -1:
            inner.append(offset + at)
            at = raw.find(_BOM, at + 1)
        out.append(raw)
        offset += len(raw)
    return "".join(out), inner


def _refuse_unquoted_byte_order_marks(marks: list[int], quoted: list[tuple[int, int]]) -> None:
    """Refuse a mark outside every quoted scalar, as YAML 1.2 does (#4118).

    ``marks`` are offsets and ``quoted`` the spans of the quoted scalars, each in document order.
    """
    spans = iter(quoted)
    span = next(spans, None)
    for mark in marks:
        while span is not None and span[1] <= mark:
            span = next(spans, None)
        if span is None or mark < span[0]:
            raise FrontmatterError(
                "a byte order mark is not allowed in YAML except inside a quoted scalar or at the"
                " start of a line outside the document"
            )


def _parse_finite_int(raw: str, base: int) -> int:
    try:
        parsed = int(raw, base)
        if not math.isfinite(float(parsed)):
            raise FrontmatterError(f"the frontmatter holds {raw}, which is not a finite number")
    except (ValueError, OverflowError) as exc:
        raise FrontmatterError(
            f"the frontmatter holds {raw}, which is not a finite number"
        ) from exc
    return parsed


def _resolve_core_scalar(value: str, style: str | None) -> Any:
    """Resolve one YAML scalar under the YAML 1.2 Core Schema, refusing non-finite numbers."""
    # Any quoted or block scalar is always a string.
    if style is not None:
        return value
    if value in _NULL_VALUES:
        return None
    if value in _TRUE_VALUES:
        return True
    if value in _FALSE_VALUES:
        return False
    if _INT_DEC_RE.fullmatch(value):
        return _parse_finite_int(value, 10)
    if _INT_OCT_RE.fullmatch(value):
        return _parse_finite_int(value[2:], 8)
    if _INT_HEX_RE.fullmatch(value):
        return _parse_finite_int(value[2:], 16)
    if _INF_RE.fullmatch(value) or _NAN_RE.fullmatch(value):
        raise FrontmatterError(f"the frontmatter holds {value}, which is not a finite number")
    if _FLOAT_RE.fullmatch(value):
        parsed = float(value)
        if not math.isfinite(parsed):
            raise FrontmatterError(f"the frontmatter holds {value}, which is not a finite number")
        return parsed
    return value


_LOADER: Any = None

_BREAKS = "\r\n\x85\u2028\u2029"


def _yaml12_loader(yaml: Any) -> Any:
    """PyYAML's ``SafeLoader`` with YAML 1.2's rules where PyYAML follows YAML 1.1 or is lenient.

    Tabs (YAML 1.2.2, sections 6.1 to 6.3): PyYAML refuses a tab anywhere between tokens. YAML 1.2
    lets a tab separate tokens (``a:<TAB>b``, ``{?<TAB>key: value}``) and sit inside a plain scalar, but a line's
    indentation is spaces only. So this loader skips a tab between tokens and, as PyYAML's own
    ``scan_to_next_token`` comment proposes, lets no simple key or sequence entry start after one in
    block context; and it refuses a tab before content on a line whose leading spaces do not
    already reach the indentation, as YAML 1.2 does.

    Indentation (sections 7 and 8): PyYAML ignores it inside flow collections and quoted scalars. In
    YAML 1.2 each of their lines with content is indented past the block they are in, and so is a
    block scalar's header.

    Flow context (section 7.3.3 and 7.4): PyYAML takes every ``?`` and ``:`` for an indicator. In
    YAML 1.2 each is one only before whitespace (``:`` also before a flow indicator, or after a
    quoted or flow-collection key), and otherwise belongs to a plain scalar: ``{?name: v}`` has the
    key ``?name``. Comments (section 6.6) need whitespace before their ``#``.
    """
    global _LOADER
    if _LOADER is not None:
        return _LOADER

    class Yaml12Loader(yaml.SafeLoader):  # type: ignore[misc]  # PyYAML is imported lazily
        # The number of tokens once the last quoted scalar or flow collection ended: a `:` fetched
        # at that count follows a JSON-like key.
        _json_key_end = -1

        def __init__(self, stream: Any) -> None:
            # The flow levels that are mappings, not sequences.
            self._mapping_levels: set[int] = set()
            super().__init__(stream)

        def _tokens_fetched(self) -> int:
            return int(self.tokens_taken) + len(self.tokens)

        def _next_content(self) -> str:
            # The first character after the spaces and tabs ahead.
            length = 0
            while self.peek(length) in " \t":
                length += 1
            return str(self.peek(length))

        def _refuse_tab_indentation(self, spaces: int, required: int) -> None:
            # A tab before content, with fewer leading spaces than the indentation needs.
            if spaces < required and self._next_content() not in "#\0" + _BREAKS:
                raise yaml.scanner.ScannerError(
                    None, None, "found a tab character used as indentation", self.get_mark()
                )

        def _check_flow_line(self, spaces: int) -> None:
            # A line of a flow collection, at its content: indented past the block it is in, all
            # but the one that closes the outermost, which may sit at the block's own indentation.
            content = self._next_content()
            closing = self.flow_level == 1 and content in "]}"
            if spaces < self.indent + (not closing) and content not in "#\0" + _BREAKS:
                raise yaml.scanner.ScannerError(
                    None, None, "found a flow collection line indented too little", self.get_mark()
                )

        def scan_to_next_token(self) -> None:
            # A byte order mark outside the document is gone already (_strip_outer_byte_order_marks).
            found = False
            while not found:
                leading = self.column == 0
                spaces = 0
                while leading and self.peek() == " ":
                    self.forward()
                    spaces += 1
                if leading and self.flow_level:
                    self._check_flow_line(spaces)
                elif leading and self.peek() == "\t":
                    self._refuse_tab_indentation(spaces, self.indent + 1)
                while self.peek() in " \t":
                    if self.peek() == "\t" and not self.flow_level:
                        self.allow_simple_key = False
                    self.forward()
                # A comment's `#` starts a line or follows whitespace; any other starts no token.
                if self.peek() == "#" and (
                    self.column == 0 or self.buffer[self.pointer - 1] in " \t"
                ):
                    while self.peek() not in "\0" + _BREAKS:
                        self.forward()
                if self.scan_line_break():
                    if not self.flow_level:
                        self.allow_simple_key = True
                else:
                    found = True

        def scan_plain_spaces(self, indent: int, start_mark: Any) -> Any:
            # PyYAML's own, with a tab allowed between the words of a line (``x<TAB>y``) and after
            # a continuation line's indentation.
            length = 0
            while self.peek(length) in " \t":
                length += 1
            whitespaces = self.prefix(length)
            self.forward(length)
            if self.peek() not in _BREAKS:
                return [whitespaces] if whitespaces else []
            line_break = self.scan_line_break()
            self.allow_simple_key = True
            if self._document_marker():
                return None
            breaks = []
            while True:
                spaces = 0
                while self.peek() == " ":
                    self.forward()
                    spaces += 1
                rest = 0
                while self.peek(rest) in " \t":
                    rest += 1
                if self.peek(rest) in _BREAKS:
                    self.forward(rest)
                    breaks.append(self.scan_line_break())
                    if self._document_marker():
                        return None
                    continue
                if self.flow_level:
                    self._check_flow_line(spaces)
                elif rest:
                    # A tab after the continuation's spaces separates once they reach the
                    # scalar's indentation; before that it stands in for indentation.
                    self._refuse_tab_indentation(spaces, indent)
                self.forward(rest)
                break
            chunks = []
            if line_break != "\n":
                chunks.append(line_break)
            elif not breaks:
                chunks.append(" ")
            chunks.extend(breaks)
            return chunks

        def scan_plain(self) -> Any:
            # PyYAML's own, but a `?` in flow context is a character like any other.
            chunks: list[str] = []
            start_mark = end_mark = self.get_mark()
            indent = self.indent + 1
            spaces: list[str] = []
            ends = "\0 \t" + _BREAKS
            closers = ",[]{}" if self.flow_level else ""
            while self.peek() != "#":
                length = 0
                while (ch := self.peek(length)) not in ends + closers and not (
                    ch == ":" and self.peek(length + 1) in ends + closers
                ):
                    length += 1
                if not length:
                    break
                self.allow_simple_key = False
                chunks.extend(spaces)
                chunks.append(self.prefix(length))
                self.forward(length)
                end_mark = self.get_mark()
                spaces = self.scan_plain_spaces(indent, start_mark)
                if not spaces or (not self.flow_level and self.column < indent):
                    break
            return yaml.ScalarToken("".join(chunks), True, start_mark, end_mark)

        def check_plain(self) -> bool:
            # `-`, `?` and `:` start a plain scalar only before a character that can continue one,
            # which in flow context excludes the flow indicators: `{? -}` and `[-]` are refused.
            if self.peek() in "-?:":
                return self.peek(1) not in "\0 \t" + _BREAKS + (",[]{}" if self.flow_level else "")
            return bool(super().check_plain())

        def check_key(self) -> bool:
            return self.peek(1) in "\0 \t" + _BREAKS

        def check_value(self) -> bool:
            if self.peek(1) in "\0 \t" + _BREAKS:
                return True
            return bool(self.flow_level) and (
                self.peek(1) in ",[]{}" or self._json_key_end == self._tokens_fetched()
            )

        def fetch_flow_scalar(self, style: str) -> None:
            super().fetch_flow_scalar(style)
            self._json_key_end = self._tokens_fetched()

        def fetch_flow_collection_start(self, token_class: Any) -> None:
            super().fetch_flow_collection_start(token_class)
            if token_class is yaml.FlowMappingStartToken:
                self._mapping_levels.add(self.flow_level)

        def stale_possible_simple_keys(self) -> None:
            # An implicit key is on one line, except directly in a flow mapping, where PyYAML drops
            # it at the line break: `{'x<newline> y': v}`. Kept only as the last token, a scalar, so
            # that a collection there never holds back the tokens inside it.
            last = self._tokens_fetched() - 1
            kept = {
                level: key
                for level, key in self.possible_simple_keys.items()
                if level in self._mapping_levels and key.token_number == last
            }
            super().stale_possible_simple_keys()
            self.possible_simple_keys.update(kept)

        def fetch_flow_collection_end(self, token_class: Any) -> None:
            self._mapping_levels.discard(self.flow_level)
            super().fetch_flow_collection_end(token_class)
            self._json_key_end = self._tokens_fetched()

        def scan_flow_scalar_breaks(self, double: bool, start_mark: Any) -> Any:
            # PyYAML's own, but a quoted scalar's lines are indented past the block it is in: each
            # with content, and an empty one may not use a tab for it.
            chunks: list[str] = []
            while True:
                if self._document_marker():
                    raise yaml.scanner.ScannerError(
                        "while scanning a quoted scalar",
                        start_mark,
                        "found unexpected document separator",
                        self.get_mark(),
                    )
                spaces = 0
                while self.peek() == " ":
                    self.forward()
                    spaces += 1
                if spaces <= self.indent and self.peek() not in "\0" + _BREAKS:
                    raise yaml.scanner.ScannerError(
                        "while scanning a quoted scalar",
                        start_mark,
                        "found a line indented too little",
                        self.get_mark(),
                    )
                while self.peek() in " \t":
                    self.forward()
                if self.peek() not in _BREAKS:
                    return chunks
                chunks.append(self.scan_line_break())

        def fetch_block_scalar(self, style: str) -> None:
            if self.column <= self.indent:
                raise yaml.scanner.ScannerError(
                    None, None, "found a block scalar indented too little", self.get_mark()
                )
            super().fetch_block_scalar(style)

        def scan_block_scalar_indicators(self, start_mark: Any) -> Any:
            # PyYAML's own, but a tab may follow the indicators, as a space may (`>-<TAB># note`).
            chomping: bool | None = None
            increment: int | None = None
            for _ in range(2):
                ch = self.peek()
                if ch in "+-" and chomping is None:
                    chomping = ch == "+"
                elif ch in "0123456789" and increment is None:
                    if ch == "0":
                        raise yaml.scanner.ScannerError(
                            "while scanning a block scalar",
                            start_mark,
                            "expected indentation indicator in the range 1-9, but found 0",
                            self.get_mark(),
                        )
                    increment = int(ch)
                else:
                    break
                self.forward()
            if self.peek() not in "\0 \t" + _BREAKS:
                raise yaml.scanner.ScannerError(
                    "while scanning a block scalar",
                    start_mark,
                    f"expected chomping or indentation indicators, but found {self.peek()!r}",
                    self.get_mark(),
                )
            return chomping, increment

        def scan_block_scalar_ignored_line(self, start_mark: Any) -> None:
            # A tab may separate a block scalar's header from its comment (`>-<TAB># note`).
            while self.peek() in " \t":
                self.forward()
            super().scan_block_scalar_ignored_line(start_mark)

        def scan_block_scalar_breaks(self, indent: int) -> Any:
            # A block scalar's lines are indented with spaces: a tab before its indentation is
            # reached stands in for indentation, even on an empty line.
            chunks, end_mark = super().scan_block_scalar_breaks(indent)
            if self.column < indent and self.peek() == "\t":
                raise yaml.scanner.ScannerError(
                    None, None, "found a tab character used as indentation", self.get_mark()
                )
            return chunks, end_mark

        def scan_block_scalar_indentation(self) -> Any:
            # The same for a scalar whose indentation is detected from its first content line.
            chunks, max_indent, end_mark = super().scan_block_scalar_indentation()
            if self.column < self.indent + 1 and self.peek() == "\t":
                raise yaml.scanner.ScannerError(
                    None, None, "found a tab character used as indentation", self.get_mark()
                )
            # Nor may a leading empty line hold more spaces than that first content line.
            if self.indent < self.column < max_indent:
                raise yaml.scanner.ScannerError(
                    None,
                    None,
                    "found a block scalar's empty line indented too far",
                    self.get_mark(),
                )
            return chunks, max_indent, end_mark

        def _document_marker(self) -> bool:
            prefix = self.prefix(3)
            return prefix in ("---", "...") and self.peek(3) in "\0 \t" + _BREAKS

    _LOADER = Yaml12Loader
    return _LOADER


_HEX_ESCAPE_RE = re.compile(r"\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8}))")


def _hide_yaml11_breaks(text: str) -> tuple[str, dict[int, int]]:
    """``text`` with U+0085, U+2028 and U+2029 replaced, and the table that restores them.

    YAML 1.1, and so PyYAML, breaks lines at them; in YAML 1.2 (section 5.4) they are characters like
    any other. Each becomes a private-use or supplementary character, which PyYAML reads as text,
    that ``text`` neither holds nor writes as an escape (``"\ue000"``), so restoring it changes
    nothing else.
    """
    present = [ch for ch in "\x85\u2028\u2029" if ch in text]
    if not present:
        return text, {}
    used = {ord(ch) for ch in set(text)}
    used.update(int("".join(digits), 16) for digits in _HEX_ESCAPE_RE.findall(text))
    unused = (cp for cp in chain(range(0xE000, 0xF900), range(0x10000, 0x110000)) if cp not in used)
    hidden = dict(zip(map(ord, present), unused, strict=False))
    if len(hidden) < len(present):
        raise FrontmatterError("the frontmatter holds too many different characters to read")
    return text.translate(hidden), {new: old for old, new in hidden.items()}


def parse_frontmatter(text: str) -> dict[str, Any]:
    """Parse the YAML 1.2 core-schema frontmatter at the start of ``text`` into a JSON dict.

    Raises:
        FrontmatterError: Naming the rule the frontmatter breaks.
    """
    try:
        import yaml
    except ImportError as exc:  # pragma: no cover - optional server extra
        raise ImportError(
            "PyYAML is required for SkillCatalog frontmatter parsing. "
            "Install with: pip install afd[server]"
        ) from exc

    unmarked, marks = _strip_outer_byte_order_marks(_extract_yaml(text))
    # Each hidden character stands in for one, so the marks' offsets hold.
    yaml_text, hidden = _hide_yaml11_breaks(unmarked)
    quoted: list[tuple[int, int]] = []

    # Explicit frame stack so deeply nested input can never hit Python's recursion limit.
    # Each frame is either ("seq", list) or ("map", dict, pending_key_or_sentinel).
    no_key = object()
    stack: list[list[Any]] = []
    root_value: Any = no_key
    docs_seen = 0

    def push_value(val: Any, line: int | None = None) -> None:
        nonlocal root_value
        if not stack:
            root_value = val
            return
        frame = stack[-1]
        if frame[0] == "seq":
            frame[1].append(val)
        else:
            if frame[2] is no_key:
                if not isinstance(val, str):
                    raise FrontmatterError("a mapping key must be a string")
                if val in frame[1]:
                    where = f" (line {line})" if line is not None else ""
                    raise FrontmatterError(f'the frontmatter repeats the key "{val}"{where}')
                frame[2] = val
            else:
                frame[1][frame[2]] = val
                frame[2] = no_key

    try:
        events = yaml.parse(yaml_text, Loader=_yaml12_loader(yaml))
        for event in events:
            if isinstance(event, yaml.StreamStartEvent):
                continue
            if isinstance(event, yaml.StreamEndEvent):
                break
            if isinstance(event, yaml.DocumentStartEvent):
                docs_seen += 1
                if docs_seen > 1:
                    raise FrontmatterError("the frontmatter must be one YAML document")
                continue
            if isinstance(event, yaml.DocumentEndEvent):
                continue
            if isinstance(event, yaml.AliasEvent):
                raise FrontmatterError("the frontmatter uses a YAML alias")

            anchor = getattr(event, "anchor", None)
            if anchor is not None:
                raise FrontmatterError("the frontmatter uses a YAML anchor")
            tag = getattr(event, "tag", None)
            if tag is not None:
                raise FrontmatterError("the frontmatter uses a YAML tag")

            if isinstance(event, yaml.MappingStartEvent):
                if len(stack) + 1 > MAX_FRONTMATTER_DEPTH:
                    raise FrontmatterError(
                        f"the frontmatter is nested more than {MAX_FRONTMATTER_DEPTH} levels"
                    )
                if stack and stack[-1][0] == "map" and stack[-1][2] is no_key:
                    raise FrontmatterError("a mapping key must be a string")
                stack.append(["map", {}, no_key])
            elif isinstance(event, yaml.MappingEndEvent):
                frame = stack.pop()
                push_value(frame[1])
            elif isinstance(event, yaml.SequenceStartEvent):
                if len(stack) + 1 > MAX_FRONTMATTER_DEPTH:
                    raise FrontmatterError(
                        f"the frontmatter is nested more than {MAX_FRONTMATTER_DEPTH} levels"
                    )
                if stack and stack[-1][0] == "map" and stack[-1][2] is no_key:
                    raise FrontmatterError("a mapping key must be a string")
                stack.append(["seq", []])
            elif isinstance(event, yaml.SequenceEndEvent):
                frame = stack.pop()
                push_value(frame[1])
            elif isinstance(event, yaml.ScalarEvent):
                value = event.value.translate(hidden) if hidden else event.value
                if marks and event.style in ("'", '"'):
                    quoted.append((event.start_mark.index, event.end_mark.index))
                resolved = _resolve_core_scalar(value, event.style)
                # The line in SKILL.md: the YAML starts on line 2, after the opening ---.
                push_value(resolved, event.start_mark.line + 2)
    except FrontmatterError:
        raise
    except (yaml.YAMLError, ValueError, OverflowError) as exc:
        # PyYAML lets `chr` fail on an escape past U+10FFFF, such as "\U00110000".
        first_line = str(exc).splitlines()[0] if str(exc) else "syntax error"
        raise FrontmatterError(f"the frontmatter is not valid YAML: {first_line}") from exc

    if root_value is no_key or not isinstance(root_value, dict):
        raise FrontmatterError("the frontmatter must be one YAML mapping")
    _refuse_unquoted_byte_order_marks(marks, quoted)
    return root_value
