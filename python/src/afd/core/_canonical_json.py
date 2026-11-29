"""Canonical JSON: the one encoder approvals, the journal and output budgets share.

Matches TypeScript's ``canonicalJson`` (``packages/core/src/canonical-json.ts``): object keys
sorted at every depth in UTF-16 code-unit order, otherwise as ``JSON.stringify`` writes it.
Approvals use :func:`canonical_json`, which refuses what it cannot encode without ambiguity;
the journal and output budgets use :func:`canonical_json_nearest`, which writes it as
JavaScript would (Rust's ``crate::canonical`` has the same pair, ``exact`` and ``nearest``).
Lives in ``afd.core`` with no optional dependencies so :mod:`afd.core.approval_display` works
without ``afd[server]``.
"""

from __future__ import annotations

import json
import math
import re
from typing import Any

# JavaScript numbers are doubles: past this, an integer could share a digest with its neighbour.
_MAX_SAFE_INTEGER = 2**53 - 1


def _utf16_key(key: str) -> bytes:
    return key.encode("utf-16-be", "surrogatepass")


def _js_number(value: int | float) -> str:
    """``value`` as JavaScript's ``JSON.stringify`` writes it (``1`` for ``1.0``, ``1e+21``)."""
    # Integers past 2**53 are doubles in JavaScript: write the double, as it would.
    if isinstance(value, int) and abs(value) <= _MAX_SAFE_INTEGER:
        return str(value)
    try:
        value = float(value)
    except OverflowError:
        # JavaScript reads an integer past the largest double as Infinity, which it writes as null.
        return "null"
    if not math.isfinite(value):
        return "null"
    if value == 0:
        return "0"
    sign = "-" if value < 0 else ""
    # repr() gives the shortest digits that round-trip, as JavaScript does; only the layout differs.
    mantissa, _, exponent = repr(abs(value)).partition("e")
    whole, _, fraction = mantissa.partition(".")
    digits = (whole + fraction).lstrip("0")
    point = len(whole) + int(exponent or 0) - (len(whole + fraction) - len(digits))
    digits = digits.rstrip("0") or "0"
    k = len(digits)
    if k <= point <= 21:
        return sign + digits + "0" * (point - k)
    if 0 < point <= 21:
        return sign + digits[:point] + "." + digits[point:]
    if -6 < point <= 0:
        return sign + "0." + "0" * -point + digits
    e = point - 1
    exp = f"e{'+' if e > 0 else '-'}{abs(e)}"
    return sign + (digits if k == 1 else digits[0] + "." + digits[1:]) + exp


_LONE_SURROGATE = re.compile("[\ud800-\udfff]")


def _js_string(text: str) -> str:
    """A JSON string as ``JSON.stringify`` writes it: non-ASCII kept, lone surrogates escaped."""
    # A str holds surrogates only unpaired (pairs are one code point), and UTF-8 cannot encode them.
    return _LONE_SURROGATE.sub(
        lambda match: f"\\u{ord(match.group()):04x}", json.dumps(text, ensure_ascii=False)
    )


def canonical_json(value: Any) -> str:
    """Stable JSON for binding a token or checking display rules: object keys sorted at every
    depth (in UTF-16 code-unit order, as JavaScript sorts them), otherwise as ``JSON.stringify``
    writes it.

    It fails closed rather than collide: only dicts with string keys, lists, tuples,
    strings, finite numbers (integers only when a JavaScript number holds them exactly),
    booleans and ``None`` are accepted. Anything else, or a cycle, raises.

    Raises:
        TypeError: For a value it cannot encode without ambiguity.
    """
    return _encode(value, exact=True)


def canonical_json_nearest(value: Any) -> str:
    """:func:`canonical_json` as the journal and output budgets need it: what JavaScript would
    write for a value instead of refusing it.

    An integer a JavaScript number cannot hold exactly is written as the nearest double (past
    the largest double, ``null``), a non-finite number as ``null``, and a non-string key as
    ``str(key)``. Keys are still sorted in UTF-16 code-unit order.

    Raises:
        TypeError: For a value that is not JSON, or a cycle.
    """
    return _encode(value, exact=False)


def _encode(value: Any, *, exact: bool) -> str:
    ancestors: set[int] = set()

    def refuse(approval: str, other: str) -> TypeError:
        return TypeError(f"Cannot bind an approval to {approval}" if exact else other)

    def encode(item: Any) -> str:
        if item is None:
            return "null"
        if item is True:
            return "true"
        if item is False:
            return "false"
        if isinstance(item, str):
            return _js_string(item)
        if isinstance(item, int):
            # Past 2**53 JavaScript holds a double: bind the integers a double represents
            # exactly, as TypeScript would, and refuse the rest (neighbours would collide).
            if (
                exact
                and abs(item) > _MAX_SAFE_INTEGER
                and (abs(item) >= 2**1024 or int(float(item)) != item)
            ):
                raise TypeError(
                    "Cannot bind an approval to an integer a JavaScript number cannot hold exactly"
                )
            return _js_number(item)
        if isinstance(item, float):
            if exact and not math.isfinite(item):
                raise TypeError("Cannot bind an approval to a non-finite number")
            return _js_number(item)
        if isinstance(item, (dict, list, tuple)):
            marker = id(item)
            if marker in ancestors:
                raise refuse("a cyclic input", "Not JSON: a cyclic value")
            ancestors.add(marker)
            try:
                if isinstance(item, dict):
                    if exact:
                        if not all(isinstance(key, str) for key in item):
                            raise TypeError(
                                "Cannot bind an approval to an object with non-string keys"
                            )
                        named = list(item.items())
                    else:
                        named = [(str(key), member) for key, member in item.items()]
                    members = sorted(named, key=lambda member: _utf16_key(member[0]))
                    return (
                        "{"
                        + ",".join(f"{_js_string(key)}:{encode(member)}" for key, member in members)
                        + "}"
                    )
                return "[" + ",".join(encode(member) for member in item) + "]"
            finally:
                ancestors.discard(marker)
        kind = type(item).__name__
        raise refuse(f"a {kind}: use plain JSON input", f"Not JSON: {kind}")

    return encode(value)
