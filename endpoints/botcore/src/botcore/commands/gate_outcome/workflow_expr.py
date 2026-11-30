"""Boolean AST parser and evaluator for GitHub Actions `if:` event conditions.

Mirrors `scripts/gate-decisions-workflows.mjs` so Python replay and undecided-change
detection agree with the repository's Node workflow guard on negations (`!(...)`),
`github.event.schedule`, bracket notation (`github['event_name']`), and opaque atoms.
"""

from __future__ import annotations

import re
from collections.abc import Iterable

EV_NAME_ACCESS = r"\bgithub\s*(?:\.\s*event_name\b|\[\s*['\"]event_name['\"]\s*\])"
SCHED_ACCESS = (
    r"\bgithub\s*(?:\.\s*event\b|\[\s*['\"]event['\"]\s*\])"
    r"\s*(?:\.\s*schedule\b|\[\s*['\"]schedule['\"]\s*\])"
)
EVENT_REF = re.compile(rf"(?:{EV_NAME_ACCESS}|{SCHED_ACCESS})", re.IGNORECASE)

_EV_EQ_RE = re.compile(
    rf"^(?:{EV_NAME_ACCESS}\s*(==|!=)\s*['\"]([^'\"]*)['\"]|"
    rf"['\"]([^'\"]*)['\"]\s*(==|!=)\s*{EV_NAME_ACCESS})$",
    re.IGNORECASE,
)
_SCHED_EQ_RE = re.compile(
    rf"^(?:{SCHED_ACCESS}\s*(==|!=)\s*['\"]([^'\"]*)['\"]|"
    rf"['\"]([^'\"]*)['\"]\s*(==|!=)\s*{SCHED_ACCESS})$",
    re.IGNORECASE,
)
_STATUS_FN_RE = re.compile(r"\b(?:always|failure|cancelled|success)\s*\(\s*\)", re.IGNORECASE)
_QUOTED_RE = re.compile(r"'(?:''|[^'])*'|\"(?:\\[\s\S]|[^\"\\])*\"")
_WRAP_RE = re.compile(r"^\$\{\{\s*([\s\S]*?)\s*\}\}$")

MAX_OPAQUE_ATOMS = 6

_STATUS_NODES: dict[str, dict] = {
    "always()": {"op": "const", "value": True},
    "success()": {"op": "opaque", "name": "__status_success__"},
    "failure()": {"op": "opaque", "name": "__status_failure__"},
    "cancelled()": {"op": "opaque", "name": "__status_cancelled__"},
}


def normalize_expr(expr: str | None) -> str | None:
    """Unwrap `${{ ... }}` and collapse whitespace, matching gate-decisions-workflows.mjs."""
    if not expr:
        return None
    stripped = str(expr).strip()
    if not stripped:
        return None
    match = _WRAP_RE.match(stripped)
    inner = match.group(1) if match else stripped
    collapsed = re.sub(r"\s+", " ", inner).strip()
    return collapsed or None


def _strip_quoted(text: str) -> str:
    return _QUOTED_RE.sub("", text)


def _scan_atom(norm: str, start: int) -> tuple[int, bool]:
    i = start
    quote: str | None = None
    paren = 0
    bracket = 0
    has_cmp = False
    n = len(norm)
    while i < n:
        ch = norm[i]
        if quote == "'":
            if ch == "'" and i + 1 < n and norm[i + 1] == "'":
                i += 1
            elif ch == "'":
                quote = None
        elif quote == '"':
            if ch == "\\":
                i += 1
            elif ch == '"':
                quote = None
        elif ch in ("'", '"'):
            quote = ch
        elif ch == "(":
            paren += 1
        elif ch == ")":
            if paren == 0:
                break
            paren -= 1
        elif ch == "[":
            bracket += 1
        elif ch == "]":
            bracket = max(0, bracket - 1)
        elif paren == 0 and (norm.startswith("&&", i) or norm.startswith("||", i)):
            break
        elif (
            paren == 0
            and bracket == 0
            and (norm.startswith("==", i) or norm.startswith("!=", i) or ch in ("<", ">"))
        ):
            has_cmp = True
        i += 1
    return i, has_cmp


def _tokenize(norm: str) -> list[tuple[str, str]]:
    tokens: list[tuple[str, str]] = []
    i = 0
    n = len(norm)
    while i < n:
        if norm[i].isspace():
            i += 1
            continue
        if norm.startswith("&&", i) or norm.startswith("||", i):
            tokens.append((norm[i : i + 2], norm[i : i + 2]))
            i += 2
            continue
        if norm[i] in ("(", ")"):
            tokens.append((norm[i], norm[i]))
            i += 1
            continue
        if norm[i] == "!" and not norm.startswith("!=", i):
            j = i
            while j < n and (norm[j] == "!" or norm[j].isspace()):
                if norm[j] == "!" and norm.startswith("!=", j):
                    break
                j += 1
            if j < n and norm[j] != "(":
                end, has_cmp = _scan_atom(norm, j)
                if has_cmp:
                    tokens.append(("ATOM", norm[i:end].strip()))
                    i = end
                    continue
            tokens.append(("!", "!"))
            i += 1
            continue
        end, _ = _scan_atom(norm, i)
        tokens.append(("ATOM", norm[i:end].strip()))
        i = end
    return tokens


def parse_event_expr(expr: str | None) -> dict | None:  # noqa: C901 - recursive-descent parser
    """Parse a GitHub Actions `if:` expression into a boolean AST, or None if unreadable."""
    norm = normalize_expr(expr)
    if not norm:
        return _STATUS_NODES["success()"]
    tokens = _tokenize(norm)
    pos = 0
    failed = False
    has_status_fn = False

    def make_atom(text: str) -> dict:
        nonlocal failed, has_status_fn
        lower = text.lower()
        if _STATUS_FN_RE.search(_strip_quoted(text)):
            has_status_fn = True
        status_key = re.sub(r"\s+", "", lower)
        if status_key in _STATUS_NODES:
            return _STATUS_NODES[status_key]
        if lower == "true":
            return {"op": "const", "value": True}
        if lower == "false":
            return {"op": "const", "value": False}
        if not EVENT_REF.search(text):
            return {"op": "opaque", "name": text}
        ev_eq = _EV_EQ_RE.match(text)
        if ev_eq:
            cmp_op = ev_eq.group(1) or ev_eq.group(4)
            val = (ev_eq.group(2) if ev_eq.group(2) is not None else ev_eq.group(3) or "").lower()
            return {"op": "ev", "cmp": cmp_op, "value": val}
        sched_eq = _SCHED_EQ_RE.match(text)
        if sched_eq:
            cmp_op = sched_eq.group(1) or sched_eq.group(4)
            val = sched_eq.group(2) if sched_eq.group(2) is not None else (sched_eq.group(3) or "")
            return {"op": "sched", "cmp": cmp_op, "value": val}
        failed = True
        return {"op": "const", "value": False}

    def parse_or() -> dict:
        nonlocal pos
        left = parse_and()
        while pos < len(tokens) and tokens[pos][0] == "||":
            pos += 1
            left = {"op": "or", "left": left, "right": parse_and()}
        return left

    def parse_and() -> dict:
        nonlocal pos
        left = parse_unary()
        while pos < len(tokens) and tokens[pos][0] == "&&":
            pos += 1
            left = {"op": "and", "left": left, "right": parse_unary()}
        return left

    def parse_unary() -> dict:
        nonlocal pos, failed
        if pos < len(tokens) and tokens[pos][0] == "!":
            pos += 1
            return {"op": "not", "arg": parse_unary()}
        if pos < len(tokens) and tokens[pos][0] == "(":
            pos += 1
            inner = parse_or()
            if pos < len(tokens) and tokens[pos][0] == ")":
                pos += 1
            else:
                failed = True
            return inner
        if pos < len(tokens) and tokens[pos][0] == "ATOM":
            atom_text = tokens[pos][1]
            pos += 1
            return make_atom(atom_text)
        failed = True
        return {"op": "const", "value": False}

    ast = parse_or()
    if failed or pos != len(tokens):
        return None
    if has_status_fn:
        return ast
    return {"op": "and", "left": _STATUS_NODES["success()"], "right": ast}


def _collect_atoms(ast: dict | None, events: set[str], crons: set[str], opaques: set[str]) -> None:
    if not ast:
        return
    op = ast["op"]
    if op == "ev":
        events.add(ast["value"])
    elif op == "sched" and ast["value"]:
        crons.add(ast["value"])
    elif op == "opaque":
        opaques.add(ast["name"])
    elif op == "not":
        _collect_atoms(ast["arg"], events, crons, opaques)
    elif op in ("and", "or"):
        _collect_atoms(ast["left"], events, crons, opaques)
        _collect_atoms(ast["right"], events, crons, opaques)


def _eval_ast(ast: dict, ev: str, cron: str, opaque_vals: dict[str, bool]) -> bool:
    op = ast["op"]
    if op == "const":
        return bool(ast["value"])
    if op == "ev":
        return (ev == ast["value"]) if ast["cmp"] == "==" else (ev != ast["value"])
    if op == "sched":
        return (cron == ast["value"]) if ast["cmp"] == "==" else (cron != ast["value"])
    if op == "opaque":
        return opaque_vals[ast["name"]]
    if op == "not":
        return not _eval_ast(ast["arg"], ev, cron, opaque_vals)
    if op == "and":
        return _eval_ast(ast["left"], ev, cron, opaque_vals) and _eval_ast(
            ast["right"], ev, cron, opaque_vals
        )
    if op == "or":
        return _eval_ast(ast["left"], ev, cron, opaque_vals) or _eval_ast(
            ast["right"], ev, cron, opaque_vals
        )
    return False


def is_event_widening_or_same(
    before_if: str | None, after_if: str | None, workflow_events: Iterable[str] = ()
) -> bool:
    """Whether `before_if => after_if` for all `(event, cron)` and opaque assignments."""
    if normalize_expr(before_if) == normalize_expr(after_if):
        return True
    before_ast = parse_event_expr(before_if)
    after_ast = parse_event_expr(after_if)
    if before_ast is None or after_ast is None:
        return False

    events = {
        "pull_request",
        "merge_group",
        "push",
        "schedule",
        "workflow_dispatch",
        *(ev.lower() for ev in workflow_events),
    }
    crons: set[str] = set()
    opaques: set[str] = set()
    _collect_atoms(before_ast, events, crons, opaques)
    _collect_atoms(after_ast, events, crons, opaques)

    other_event = "__other_event__"
    while other_event in events:
        other_event += "_"
    events.add(other_event)
    other_cron = "__other_cron__"
    while other_cron in crons:
        other_cron += "_"
    crons.add(other_cron)

    opaque_list = sorted(opaques)
    if len(opaque_list) > MAX_OPAQUE_ATOMS:
        return False

    pairs: list[tuple[str, str]] = []
    for ev in sorted(events):
        if ev == "schedule":
            for cron in sorted(crons):
                pairs.append((ev, cron))
        else:
            pairs.append((ev, ""))

    for mask in range(1 << len(opaque_list)):
        opaque_vals = {name: bool((mask >> bit) & 1) for bit, name in enumerate(opaque_list)}
        for ev, cron in pairs:
            if _eval_ast(before_ast, ev, cron, opaque_vals) and not _eval_ast(
                after_ast, ev, cron, opaque_vals
            ):
                return False
    return True


def allowed_events_for_expr(
    expr: str | None,
    workflow_events: Iterable[str],
    schedules: Iterable[str] = (),
) -> list[str] | None:
    """Which events in `workflow_events` can satisfy `expr`, or None if statically unreadable."""
    wf_events = sorted({ev.lower() for ev in workflow_events})
    if not expr:
        return wf_events
    ast = parse_event_expr(expr)
    if ast is None:
        return None
    events: set[str] = set()
    crons: set[str] = set()
    opaques: set[str] = set()
    _collect_atoms(ast, events, crons, opaques)
    opaque_list = sorted(opaques)
    if len(opaque_list) > MAX_OPAQUE_ATOMS:
        return None

    sched_list = list(schedules)
    kept: list[str] = []
    for ev in wf_events:
        cand_crons = sched_list if (ev == "schedule" and sched_list) else [""]
        satisfiable = False
        for mask in range(1 << len(opaque_list)):
            opaque_vals = {name: bool((mask >> bit) & 1) for bit, name in enumerate(opaque_list)}
            if any(_eval_ast(ast, ev, cron, opaque_vals) for cron in cand_crons):
                satisfiable = True
                break
        if satisfiable:
            kept.append(ev)
    return kept
