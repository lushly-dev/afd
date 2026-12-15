"""The hook runner's closing summary in a job's log, and nothing else of the log.

Lefthook 2.2 reports each command after a summary header.

    summary: (done in 423.93 seconds)
    ✔️ boundaries (11.60 seconds)
    🥊 test (271.79 seconds)

Lefthook 2.3 adds counts and indents its result rows.

    ✗ 1 failed · 1 passed · 8ms
      ✓ boundaries · 3ms
      ✗ test · 5ms

Each step needs one unambiguous summary. A broken block invalidates the alignment.
GitHub writes each line of a job's log after a timestamp. The summaries are matched to the
job's group steps that ran, in order, and only a name the group has at the default branch's tip
is kept: what a planted or changed log says cannot reach the record any other way.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field

from botcore.commands.gate_outcome.record import COMMAND

_STAMP = re.compile(r"^\ufeff?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ")
_COLOUR = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
_START = re.compile(r"summary: \(done in [0-9]+(?:\.[0-9]+)? seconds\)")
_LINE = re.compile(
    r"(✔️?|✓|🥊|✗)\s+(\S(?:.*\S)?)\s+\(([0-9]+(?:\.[0-9]+)?) seconds\)"
    r"|(🥊|✗)\s+(\S(?:.*\S)?)"
)
_DURATION = re.compile(r"<1ms|[0-9]+ms|[0-9]+(?:\.[0-9]+)?s")
_COMPACT = re.compile(
    r"(?:✗ [1-9]\d* failed(?: · [1-9]\d* passed)?(?: · [1-9]\d* skipped)?"
    r"|✓ [1-9]\d* passed(?: · [1-9]\d* skipped)?|○ [1-9]\d* skipped)"
    rf" · (?:{_DURATION.pattern})",
    re.ASCII,
)
_PREFIX = re.compile(r"  ([✓✗○])(?:\s(.*))?")
_SEPARATOR = re.compile(r"\s+·\s+")
_Entry = tuple[str, str, float | None]


@dataclass
class _Block:
    expected: dict[str, str] | None  # None for 2.2. Keep untrusted counts as text.
    entries: list[_Entry] = field(default_factory=list)
    skipped: set[str] = field(default_factory=set)
    invalid: bool = False
    continuation: bool = False

    def valid(self) -> bool:
        names = {name for name, _, _ in self.entries}
        if self.invalid or len(names) != len(self.entries) or names & self.skipped:
            return False
        if self.expected is None:
            return True
        # Lefthook may suppress all skip rows, but never just some of them.
        passed = sum(end == "passed" for _, end, _ in self.entries)
        return (
            str(passed) == self.expected.get("passed", "0")
            and str(len(self.entries) - passed) == self.expected.get("failed", "0")
            and (not self.skipped or str(len(self.skipped)) == self.expected.get("skipped"))
        )

    def add(self, name: str, end: str, seconds: float | None) -> None:
        # record._group_entry bounds the rounded seconds, including for legacy rows.
        if seconds is not None and seconds >= 999_999.995:
            self.invalid = True
        self.entries.append((name, end, seconds))

    def compact_row(self, sign: str, rest: str) -> None:
        self.continuation = False
        if not rest or rest[0].isspace() or re.match(r"·(?:\s|$)", rest):
            self.invalid = True
            return
        name, *meta = _SEPARATOR.split(rest, maxsplit=2)
        if not meta and re.search(r"\s·$", name):
            self.invalid = True
            return
        if sign == "○":
            if name in self.skipped:
                self.invalid = True
            self.skipped.add(name)
            self.continuation = bool(meta)
            return
        seconds = None
        if meta and _DURATION.fullmatch(meta[0]):
            token = meta.pop(0)
            if token == "<1ms":
                seconds = 0.0
            elif token.endswith("ms"):
                seconds = float(token[:-2]) / 1000
            else:
                seconds = float(token[:-1])
        if sign == "✓" and (seconds is None or meta):
            self.invalid = True
        self.continuation = bool(meta)
        self.add(name, "passed" if sign == "✓" else "failed", seconds)


def _blocks(log: str) -> list[_Block]:
    blocks: list[_Block] = []
    current = None
    for raw in log.split("\n"):
        line = _COLOUR.sub("", _STAMP.sub("", raw)).rstrip()
        if _START.fullmatch(line):
            current = _Block(None)
        elif _COMPACT.fullmatch(line):
            counts = re.findall(r"([0-9]+) (failed|passed|skipped)", line)
            current = _Block({kind: count for count, kind in counts})
        elif current is None:
            continue
        elif current.expected is None:
            if match := _LINE.fullmatch(line.strip()):
                mark, name, duration, _, failed = match.groups()
                end = "passed" if mark in {"✔", "✔️", "✓"} else "failed"
                current.add(name or failed, end, float(duration) if duration else None)
            else:
                current = None
            continue
        elif row := _PREFIX.fullmatch(line):
            current.compact_row(row[1], row[2] or "")
            continue
        elif current.continuation and re.match(r" {4,}\S", line):
            continue
        else:
            current = None
            continue
        blocks.append(current)
    return blocks


def summaries(log: str) -> list[list[_Entry]]:
    """Only commands that ran, from each complete summary in order."""
    return [block.entries for block in _blocks(log) if block.entries and block.valid()]


@dataclass
class Read:
    """What one group step's summary gave."""

    status: str  # one of record.SUMMARY
    commands: list[list]  # [command, end, seconds], for the group's commands only
    dropped: int = 0  # lines naming a command the group does not have at the tip


def _read(block: _Block, commands: tuple[str, ...]) -> Read:
    allowed = {name for name in commands if COMMAND.fullmatch(name)}
    seen: set[str] = set()
    kept = []
    for name, end, seconds in block.entries:
        if block.expected is None and end == "failed" and name not in commands:
            matches = [cmd for cmd in commands if name.startswith(f"{cmd}: ")]
            if len(matches) > 1:
                return Read("mismatch", [])
            if matches:
                name = matches[0]
        if name in seen:
            return Read("mismatch", [])
        seen.add(name)
        if name in allowed:
            kept.append(
                [name, end, None if seconds is None else math.floor(seconds * 100 + 0.5) / 100]
            )
    if commands and not (seen | block.skipped).intersection(commands):
        return Read("mismatch", [])
    return Read("read", kept, len(block.entries) - len(kept))


def read_steps(log: str, steps: list[tuple[str, ...]]) -> list[Read]:
    """Match every header to a step. Never shift a later result past a broken summary."""
    blocks = _blocks(log)
    if not any(b.entries or b.skipped or b.invalid for b in blocks):
        return [Read("no-summary", []) for _ in steps]
    if len(blocks) != len(steps) or any(
        not b.valid() or not (b.entries or b.skipped) for b in blocks
    ):
        return [Read("mismatch", []) for _ in steps]
    return [_read(block, commands) for block, commands in zip(blocks, steps, strict=True)]
