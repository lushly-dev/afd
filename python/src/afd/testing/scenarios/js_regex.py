"""JavaScript regular expressions for the ``matches`` matcher.

The TypeScript runner checks ``matches`` with ``new RegExp(pattern).test(value)``: a JavaScript
regular expression with no flags, read with the web-compatibility grammar of ECMAScript's
Annex B, over UTF-16 code units. A scenario must give the same verdict under both runners
(#2608), so Python never hands a pattern to ``re`` as written. :func:`compile_js_regex`
translates it into an ``re`` pattern with the same meaning, or says why it cannot:

- ``"is not a valid regular expression"`` when JavaScript itself refuses the pattern, worded as
  the TypeScript runner words it;
- otherwise, for the few JavaScript constructs ``re`` cannot express with the same meaning
  (a look-behind of varying width, a back-reference to a group inside a repeat or a
  look-behind, a modifier group such as ``(?i:...)`` and duplicate group names), a reason the
  pattern is refused instead of being given a different verdict.

What the translation keeps from JavaScript: ``.`` matches anything but a line terminator
(``\\n``, ``\\r``, U+2028, U+2029), ``$`` only the end of the text, ``\\d``, ``\\w`` and
``\\b`` are ASCII, ``\\s`` is JavaScript's whitespace, a named group is ``(?<name>...)`` and its
reference ``\\k<name>``, a reference to a group that has not matched matches the empty string,
an unknown escape such as ``\\A`` or ``\\Z`` is the letter itself, ``\\cX`` is a control
character, ``\\10`` is octal when there are fewer than ten groups, ``{`` that starts no
quantifier is a brace, ``[]`` matches nothing and ``[^]`` anything, and a character outside
the Basic Multilingual Plane is two code units, as JavaScript sees it.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from functools import lru_cache

INVALID = "is not a valid regular expression"

# JavaScript's \s: WhiteSpace and LineTerminator (ECMAScript CharacterClassEscape).
_JS_SPACE = (
    "\\t\\n\\x0b\\x0c\\r \\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff"
)
_NOT_BOUNDARY = "(?:(?<=\\w)(?=\\w)|(?<!\\w)(?!\\w))"
_LINE_TERMINATORS = "\\n\\r\\u2028\\u2029"
_BRACED = re.compile(r"\{([0-9]+)(,([0-9]*))?\}")
_DIGITS = "0123456789"  # JavaScript's decimal digits are ASCII; str.isdigit is not
_SIMPLE_NAME = re.compile(r"[A-Za-z_$][A-Za-z0-9_$]*")
_OCTAL = re.compile(r"[0-3][0-7]{0,2}|[4-7][0-7]?")
# Errors ``re`` raises only for patterns JavaScript refuses too.
_SHARED_ERRORS = (
    "bad character range",
    "nothing to repeat",
    "multiple repeat",
    "min repeat greater than max repeat",
)


class _InvalidError(Exception):
    """JavaScript refuses the pattern."""


@dataclass
class JsRegex:
    """A pattern compiled with JavaScript's meaning; :meth:`test` is ``RegExp.prototype.test``."""

    source: str
    pattern: re.Pattern[str]

    def test(self, value: str) -> bool:
        return self.pattern.search(utf16_units(value)) is not None


@lru_cache(maxsize=256)
def compile_js_regex(source: str) -> tuple[JsRegex | None, str | None]:
    """``(regex, None)`` for a pattern both runners read alike, else ``(None, problem)``:
    :data:`INVALID` when JavaScript refuses it, or a reason ``re`` cannot match it as JavaScript
    does."""
    try:
        translated, unsupported = _Translator(utf16_units(source)).translate()
    except _InvalidError:
        return None, INVALID
    try:
        compiled = re.compile(translated, re.ASCII)
    except (re.error, OverflowError, RecursionError) as exc:
        message = str(exc)
        if any(shared in message for shared in _SHARED_ERRORS):
            return None, INVALID
        if "look-behind requires fixed-width pattern" in message:
            return None, _unsupported("a look-behind of varying width")
        return None, _unsupported(message)
    # Only once JavaScript would accept it is a construct re cannot match alike reported.
    if unsupported:
        return None, _unsupported(unsupported)
    return JsRegex(source, compiled), None


def utf16_units(text: str) -> str:
    """``text`` as JavaScript sees it: a character outside the Basic Multilingual Plane becomes
    its two surrogate code units."""
    if all(ord(char) < 0x10000 for char in text):
        return text
    data = text.encode("utf-16-le", "surrogatepass")
    return "".join(
        chr(int.from_bytes(data[index : index + 2], "little")) for index in range(0, len(data), 2)
    )


def _unsupported(what: str) -> str:
    return (
        f"uses {what}, which the Python runner cannot match as JavaScript does; "
        "write it with syntax both runners read alike"
    )


@dataclass
class _Group:
    capture: int | None  # its number, for a capturing group
    first_capture: int  # the number the next capturing group inside it will take
    lookbehind: bool = False


@dataclass
class _Reference:
    target: int
    closed: bool  # the group had closed where the reference stands
    in_lookbehind: bool


@dataclass
class _Translator:
    source: str
    out: list[str | _Reference] = field(default_factory=list)
    pos: int = 0
    stack: list[_Group] = field(default_factory=list)
    captures: int = 0
    closed: set[int] = field(default_factory=set)
    repeated: set[int] = field(default_factory=set)
    total: int = 0
    names: dict[str, int] = field(default_factory=dict)
    # What a quantifier would apply to: "none", "assertion", "lookbehind" or "atom".
    last: str = "none"
    # The captures inside the group that just closed, which a quantifier would repeat.
    last_group: tuple[int, int] | None = None
    unsupported: str | None = None
    # Where the parser stands: per open disjunction, its id and the alternative it is in.
    alternatives: list[list[int]] = field(default_factory=lambda: [[0, 0]])
    disjunctions: int = 0
    name_paths: dict[str, list[tuple[tuple[int, ...], ...]]] = field(default_factory=dict)

    def translate(self) -> tuple[str, str | None]:
        """The ``re`` pattern, and what in it ``re`` cannot match as JavaScript does, if any."""
        self.total, self.names = _count_groups(self.source)
        while self.pos < len(self.source):
            self._term()
        if self.stack:
            raise _InvalidError
        text = "".join(self._resolve(piece) for piece in self.out)
        return text, self.unsupported

    def _resolve(self, piece: str | _Reference) -> str:
        if isinstance(piece, str):
            return piece
        if piece.in_lookbehind:
            # JavaScript matches a look-behind right to left, so even a group written after
            # the reference may have matched when it is reached.
            self.unsupported = "a back-reference inside a look-behind"
            return "(?:)"
        if not piece.closed:
            return "(?:)"  # JavaScript: a group that has not matched is the empty string
        if piece.target in self.repeated:
            self.unsupported = "a back-reference to a group inside a repeat"
            return "(?:)"
        return f"(?({piece.target})(?:\\{piece.target})|)"

    # -- terms ------------------------------------------------------------------------------

    def _term(self) -> None:
        char = self.source[self.pos]
        if char in "*+?" or (char == "{" and _BRACED.match(self.source, self.pos)):
            self._quantifier()
            return
        self.last_group = None
        if char == "(":
            self._open()
        elif char == ")":
            self._close()
        elif char == "|":
            self.alternatives[-1][1] += 1
            self.out.append("|")
            self.pos += 1
            self.last = "none"
        elif char == "^":
            self.out.append("^")
            self.pos += 1
            self.last = "assertion"
        elif char == "$":
            self.out.append("\\Z")
            self.pos += 1
            self.last = "assertion"
        elif char == ".":
            self.out.append(f"[^{_LINE_TERMINATORS}]")
            self.pos += 1
            self.last = "atom"
        elif char == "[":
            self._class()
        elif char == "\\":
            self._escape()
        else:
            self.out.append(re.escape(char))
            self.pos += 1
            self.last = "atom"

    def _quantifier(self) -> None:
        if self.last in ("none", "assertion", "lookbehind"):
            raise _InvalidError  # nothing to repeat
        start = self.pos
        char = self.source[self.pos]
        most: int | None
        if char == "{":
            braced = _BRACED.match(self.source, self.pos)
            assert braced is not None
            least = int(braced.group(1))
            if braced.group(2) is None:
                most = least
            else:
                most = int(braced.group(3)) if braced.group(3) else None
            if most is not None and most < least:
                raise _InvalidError
            self.pos = braced.end()
        else:
            most = 1 if char == "?" else None
            self.pos += 1
        if self.pos < len(self.source) and self.source[self.pos] == "?":
            self.pos += 1  # lazy
        following = self.source[self.pos] if self.pos < len(self.source) else ""
        if following in ("*", "+", "?") or (
            following == "{" and _BRACED.match(self.source, self.pos)
        ):
            raise _InvalidError  # a quantifier on a quantifier, such as Python's possessive a++
        self.out.append(self.source[start : self.pos])
        if (most is None or most > 1) and self.last_group is not None:
            # Every capture inside a repeated group is reset on each repetition in JavaScript,
            # not in Python, so a reference to one cannot be matched alike.
            first, last = self.last_group
            self.repeated.update(range(first, last + 1))
        self.last_group = None
        self.last = "atom"

    def _open(self) -> None:
        rest = self.source[self.pos :]
        group = _Group(capture=None, first_capture=self.captures + 1)
        if rest.startswith(("(?:", "(?=", "(?!")):
            self.out.append(rest[:3])
            self.pos += 3
        elif rest.startswith(("(?<=", "(?<!")):
            self.out.append(rest[:4])
            self.pos += 4
            group.lookbehind = True
        elif rest.startswith("(?<"):
            end = rest.find(">")
            name = rest[3:end] if end > 0 else ""
            self._check_name(name)
            self._note_name(name)
            self.captures += 1
            group.capture = self.captures
            self.out.append("(")
            self.pos += end + 1
        elif rest.startswith("(?"):
            modifiers = re.match(r"\(\?([ims]*)(?:-([ims]*))?:", rest)
            if not modifiers:
                raise _InvalidError
            added, removed = modifiers.group(1), modifiers.group(2)
            flags = added + (removed or "")
            if len(set(flags)) != len(flags) or (removed is not None and not flags):
                raise _InvalidError  # such as (?ii:a), (?i-i:a) or (?-:a)
            self.unsupported = self.unsupported or "a modifier group such as (?i:...)"
            self.out.append("(?:")
            self.pos += modifiers.end()
        else:
            self.captures += 1
            group.capture = self.captures
            self.out.append("(")
            self.pos += 1
        self.stack.append(group)
        self.disjunctions += 1
        self.alternatives.append([self.disjunctions, 0])
        self.last = "none"

    def _close(self) -> None:
        if not self.stack:
            raise _InvalidError
        group = self.stack.pop()
        self.alternatives.pop()
        self.out.append(")")
        self.pos += 1
        if group.capture is not None:
            self.closed.add(group.capture)
        self.last_group = (group.first_capture, self.captures)
        self.last = "lookbehind" if group.lookbehind else "atom"

    def _check_name(self, name: str) -> None:
        """A group name: ASCII letters, digits, ``_`` and ``$`` are read here. JavaScript also
        takes escapes and Unicode identifier characters, which are refused rather than
        compared another way."""
        if _SIMPLE_NAME.fullmatch(name):
            return
        if name.isascii() and "\\" not in name:
            raise _InvalidError  # such as 1a, a-b or the empty name
        self.unsupported = self.unsupported or "a group name with escapes or non-ASCII characters"

    def _note_name(self, name: str) -> None:
        """Record where a named group stands. JavaScript allows a name twice only when the two
        are in different alternatives of one disjunction, so neither can match with the other."""
        path = tuple(tuple(level) for level in self.alternatives)
        for other in self.name_paths.get(name, []):
            if not _apart(path, other):
                raise _InvalidError
            self.unsupported = self.unsupported or "a group name used twice"
        self.name_paths.setdefault(name, []).append(path)

    @property
    def _in_lookbehind(self) -> bool:
        return any(group.lookbehind for group in self.stack)

    # -- escapes ----------------------------------------------------------------------------

    def _escape(self) -> None:
        if self.pos + 1 >= len(self.source):
            raise _InvalidError  # \ at the end
        char = self.source[self.pos + 1]
        self.last = "atom"
        if char in "bB":
            # re's \B never matches the empty text; JavaScript's does.
            self.out.append("\\b" if char == "b" else _NOT_BOUNDARY)
            self.pos += 2
            self.last = "assertion"
        elif char == "k" and self.names:
            match = re.compile(r"k<([^>]*)>").match(self.source, self.pos + 1)
            if not match:
                raise _InvalidError
            self._check_name(match.group(1))
            if match.group(1) in self.names:
                self._reference(self.names[match.group(1)])
            elif _SIMPLE_NAME.fullmatch(match.group(1)) and all(
                _SIMPLE_NAME.fullmatch(name) for name in self.names
            ):
                raise _InvalidError  # no group of that name
            else:
                # A group may have this name written with escapes, which is not compared here.
                self.unsupported = (
                    self.unsupported or "a group name with escapes or non-ASCII characters"
                )
                self.out.append("(?:)")
            self.pos = match.end()
        elif char in "123456789":
            digits = re.compile(r"[0-9]+").match(self.source, self.pos + 1)
            assert digits is not None
            number = int(digits.group())
            if number <= self.total:
                self._reference(number)
                self.pos = digits.end()
            else:
                self.out.append(self._legacy_escape())
        else:
            self.out.append(self._character_escape(in_class=False))

    def _reference(self, target: int) -> None:
        self.out.append(_Reference(target, target in self.closed, self._in_lookbehind))

    def _legacy_escape(self) -> str:
        """``\\8`` is the digit; ``\\12`` with fewer groups is the octal character."""
        char = self.source[self.pos + 1]
        if char in "89":
            self.pos += 2
            return re.escape(char)
        octal = _OCTAL.match(self.source, self.pos + 1)
        assert octal is not None
        self.pos = octal.end()
        return _char(int(octal.group(), 8))

    def _character_escape(self, *, in_class: bool) -> str:
        """The escape at ``self.pos`` (not a back-reference or, outside a class, \\b or \\B)."""
        char = self.source[self.pos + 1]
        self.pos += 2
        if char in "dDwW":
            return "\\" + char  # ASCII under re.ASCII, as in JavaScript
        if char == "s":
            return _JS_SPACE if in_class else f"[{_JS_SPACE}]"
        if char == "S":
            return f"[^{_JS_SPACE}]"  # in a class, _class handles it
        if char in "fnrtv":
            return {"f": "\\x0c", "n": "\\n", "r": "\\r", "t": "\\t", "v": "\\x0b"}[char]
        if char == "b":
            return "\\x08"  # backspace, inside a class
        if char == "0" and not (self.pos < len(self.source) and self.source[self.pos] in _DIGITS):
            return "\\x00"
        if char in _DIGITS:
            self.pos -= 2
            return self._legacy_escape()
        if char == "c":
            control = self.source[self.pos] if self.pos < len(self.source) else ""
            if control.isascii() and (
                control.isalpha() or (in_class and (control in _DIGITS or control == "_"))
            ):
                self.pos += 1
                return _char(ord(control) % 32)
            return "\\\\c"  # a backslash, then the c
        if char == "x":
            hexa = re.compile(r"[0-9A-Fa-f]{2}").match(self.source, self.pos)
            if hexa:
                self.pos = hexa.end()
                return _char(int(hexa.group(), 16))
            return "x"
        if char == "u":
            hexa = re.compile(r"[0-9A-Fa-f]{4}").match(self.source, self.pos)
            if hexa:
                self.pos = hexa.end()
                return _char(int(hexa.group(), 16))
            return "u"
        # Any other escape is the character itself: \A is A, \- is -, \k without groups is k.
        return re.escape(char)

    # -- character classes ------------------------------------------------------------------

    def _class(self) -> None:
        self.last = "atom"
        start = self.pos
        end = _class_end(self.source, start)
        if end is None:
            raise _InvalidError
        negated = self.source.startswith("[^", start)
        self.pos = start + (2 if negated else 1)
        if self.pos == end:
            self.out.append("[\\s\\S]" if negated else "(?!)")
            self.pos = end + 1
            return
        atoms: list[_Atom] = []
        while self.pos < end:
            char = self.source[self.pos]
            if char == "\\" and self.source[self.pos + 1] == "S":
                atoms.append(_Atom("", is_set=True, not_space=True))
                self.pos += 2
            elif char == "\\":
                if self.source[self.pos + 1] == "k" and self.names:
                    raise _InvalidError  # with named groups, \k is a reference, never a member
                is_set = self.source[self.pos + 1] in "dDwWs"
                atoms.append(_Atom(self._character_escape(in_class=True), is_set=is_set))
            else:
                # JavaScript reads these as themselves; re could read a nested set or an operator.
                atoms.append(_Atom("\\" + char if char in "[&~|^-" else char, dash=char == "-"))
                self.pos += 1
        self.pos = end + 1
        body = _class_body(atoms)
        if not any(atom.not_space for atom in atoms):
            self.out.append(f"[{'^' if negated else ''}{body}]")
        elif negated:
            # Neither a member nor a non-space: a space that is no member.
            self.out.append(f"(?:(?![{body}])[{_JS_SPACE}])" if body else f"[{_JS_SPACE}]")
        else:
            self.out.append(f"(?:[{body}]|[^{_JS_SPACE}])" if body else f"[^{_JS_SPACE}]")


@dataclass
class _Atom:
    text: str
    is_set: bool = False  # a class escape such as \d, which cannot end a range
    dash: bool = False
    not_space: bool = False  # \S, matched beside the class


def _class_body(atoms: list[_Atom]) -> str:
    """Join a class's atoms as JavaScript reads them: ``a-b`` is a range, a ``-`` at either end
    is itself, and so is one beside a class escape such as ``\\d`` (Annex B), which ``re``
    would refuse."""
    out: list[str] = []
    index = 0
    while index < len(atoms):
        atom = atoms[index]
        if index + 2 < len(atoms) and atoms[index + 1].dash:
            other = atoms[index + 2]
            joiner = "\\-" if atom.is_set or other.is_set else "-"
            out.append(f"{atom.text}{joiner}{other.text}")
            index += 3
        else:
            out.append(atom.text)
            index += 1
    return "".join(out)


def _apart(first: tuple[tuple[int, ...], ...], second: tuple[tuple[int, ...], ...]) -> bool:
    """Whether two places are in different alternatives of one disjunction."""
    for one, two in zip(first, second, strict=False):
        if one != two:
            return one[0] == two[0]  # the same disjunction, another alternative
    return False


def _char(code: int) -> str:
    return f"\\x{code:02x}" if code < 0x100 else f"\\u{code:04x}"


def _class_end(source: str, start: int) -> int | None:
    """Index of the ``]`` that closes the JavaScript character class opened at ``start``: the
    first one not escaped, even straight after the ``[`` (so ``[]`` is a class of nothing)."""
    index = start + 1
    if source.startswith("^", index):
        index += 1
    while index < len(source):
        if source[index] == "\\":
            index += 2
            continue
        if source[index] == "]":
            return index
        index += 1
    return None


def _count_groups(source: str) -> tuple[int, dict[str, int]]:
    """The capturing groups of ``source`` and the number of each named one (its first, for a
    name used twice), counted as JavaScript counts them before it reads any reference."""
    total = 0
    names: dict[str, int] = {}
    index = 0
    while index < len(source):
        char = source[index]
        if char == "\\":
            index += 2
            continue
        if char == "[":
            end = _class_end(source, index)
            if end is None:
                break
            index = end + 1
            continue
        if char == "(":
            if not source.startswith("(?", index):
                total += 1
            elif source.startswith("(?<", index) and not source.startswith(("(?<=", "(?<!"), index):
                total += 1
                end = source.find(">", index)
                name = source[index + 3 : end] if end > 0 else ""
                names.setdefault(name, total)
        index += 1
    return total, names
