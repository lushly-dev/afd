"""Experience review: before-and-after screens, HTML run digests, holds and local previews.

When a branch's diff touches the adapter's ``ui_paths`` or one of its issues carries ``needs:ux``,
the lane runs ``screens`` after validation passes: before from the base commit, after from the
validated head. A failing ``screens`` command is reported in the PR body and digest and never
ejects the branch.

With ``experience.hold`` enabled, UI PRs wait green as ``look`` items in ``owner-queue`` until
``experience-accept`` releases them to merge or ``experience-reject`` files an issue (or opens a
revert PR when already merged). ``pr-preview`` serves both versions locally and stops on its own.
"""

from __future__ import annotations

import contextlib
import html
import json
import posixpath
import re
import shutil
from datetime import datetime, timedelta
from pathlib import Path, PurePosixPath
from typing import Any

from botcore_factory import cells, dials, records
from botcore_factory.adapter import matches
from botcore_factory.claims import (
    format_time,
    is_factory_comment,
    parse_park_question,
    parse_time,
)
from botcore_factory.events import open_events
from botcore_factory.intake import read_backlog
from botcore_factory.labels import NEEDS_OWNER, PARKED
from botcore_factory.lane_base import open_index
from botcore_factory.runtime import EXTERNAL, Factory, Refusal, call, fix_input
from botcore_factory.world import WorldError

#: The lane slot checked out at the base commit when capturing ``before`` screens.
SCREENS_SLOT = "screens-before"
#: Reused lane slots for ``pr-preview`` so repeated previews never leak unbounded worktrees.
PREVIEW_BEFORE_SLOT = "preview-before"
PREVIEW_AFTER_SLOT = "preview-after"
#: Seconds the adapter's ``screens`` command may run before being treated as a capture failure.
SCREENS_TIMEOUT = 300
#: Seconds the adapter's ``preview`` command may take to start a local server.
PREVIEW_TIMEOUT = 60
#: Default auto-stop duration for ``pr-preview`` servers (30 minutes).
DEFAULT_PREVIEW_STOP_SECONDS = 1800
DEFAULT_PREVIEW_STOP_LABEL = "30m"
#: Issue label that marks a branch as needing experience review even without ``ui_paths``.
NEEDS_UX_LABEL = "needs:ux"
#: Hold reason for UI PRs waiting on ``experience-accept`` / ``experience-reject``.
EXPERIENCE_HOLD = "experience"
_URI_SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")


def _slug(value: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "-", value).strip("-") or "branch"


def is_ui_change(factory: Factory, entry: dict[str, Any]) -> bool | None:
    """Whether ``entry`` changes UI source (``ui_paths``) or closes a ``needs:ux`` issue.

    Returns ``None`` on a transient GitHub read error so the caller retries rather than caching
    ``False`` and bypassing experience review.
    """
    if factory.config.ui_paths and any(
        matches(path, factory.config.ui_paths) for path in entry.get("changed", [])
    ):
        return True
    for number in entry.get("issues", []):
        try:
            issue = factory.world.github.get_issue(int(number))
        except (ValueError, TypeError):
            continue
        except WorldError as exc:
            if "not found" in str(exc).lower():
                continue
            return None
        if NEEDS_UX_LABEL in issue.labels:
            return True
    return False


def _substitute(argv: list[str], values: dict[str, str]) -> list[str]:
    result: list[str] = []
    for part in argv:
        rendered = part
        for key, val in values.items():
            rendered = rendered.replace("{" + key + "}", val)
        result.append(rendered)
    return result


def _safe_pair_path(path_str: str, store_root: Path) -> str | None:
    """Return a normalized POSIX path strictly inside ``store_root`` (or under ``runs/``),
    refusing URI schemes, NUL bytes, and parent-directory escapes."""
    if not path_str or "\x00" in path_str:
        return None
    normalized = path_str.replace("\\", "/")
    # Allow Windows drive letters only when resolving an absolute path inside store_root.
    is_win_abs = len(normalized) >= 2 and normalized[1] == ":" and normalized[0].isalpha()
    if not is_win_abs and _URI_SCHEME.match(normalized):
        return None
    candidate = Path(path_str)
    root_resolved = store_root.resolve()
    if candidate.is_absolute() or is_win_abs:
        try:
            rel = candidate.resolve().relative_to(root_resolved)
        except (OSError, ValueError):
            return None
        return rel.as_posix()
    posix = PurePosixPath(normalized)
    if ".." in posix.parts or posix.is_absolute():
        return None
    if not posix.parts or posix.parts[0] != "runs":
        return None
    return posix.as_posix()


def _parse_pairs(stdout: str, store_root: Path) -> tuple[list[dict[str, str]], str | None]:
    raw = stdout.strip()
    if not raw:
        return [], "screens produced no JSON output"
    try:
        data = json.loads(raw)
    except ValueError as exc:
        return [], f"screens output is not valid JSON: {exc}"
    items = data.get("pairs") if isinstance(data, dict) else data
    if not isinstance(items, list):
        return [], "screens JSON must be a list or an object with a 'pairs' list"
    pairs: list[dict[str, str]] = []
    for item in items:
        if not isinstance(item, dict):
            return [], "each screens pair must be a JSON object"
        story = str(item.get("story") or "").strip()
        width = str(item.get("width") or "").strip()
        before_raw = str(item.get("before") or "").strip()
        after_raw = str(item.get("after") or "").strip()
        if not (story and width and before_raw and after_raw):
            return [], "each screens pair requires non-empty story, width, before and after"
        before = _safe_pair_path(before_raw, store_root)
        after = _safe_pair_path(after_raw, store_root)
        if before is None or after is None:
            return [], "screens pair paths must stay inside the factory data directory"
        pairs.append({"story": story, "width": width, "before": before, "after": after})
    return pairs, None


def capture_screens(
    factory: Factory,
    entry: dict[str, Any],
    run_id: str | None,
) -> tuple[list[dict[str, str]], str | None]:
    """Run the adapter's ``screens`` command for ``entry``; failures are reported, never raised."""
    if not factory.config.screens:
        return [], None
    base = entry.get("base") or ""
    head = entry.get("validatedHead") or entry.get("head") or ""
    after_path = entry.get("path") or str(factory.target)
    run_key = run_id or "adhoc"
    folder = str(entry["pr"]) if entry.get("pr") else f"{_slug(entry['branch'])}-{entry['attempt']}"
    out_dir = factory.store.root / "runs" / run_key / folder
    try:
        out_dir.mkdir(parents=True, exist_ok=True)
        # Empty branch tells CliGit.prepare_slot to check out the already-fetched base commit
        # without fetching refs/factory/queue/<branch> (which does not exist for main).
        before_path = factory.world.git.prepare_slot(SCREENS_SLOT, "", base)
    except (OSError, WorldError) as exc:
        return [], f"Could not prepare before checkout for screens: {exc}"

    args = _substitute(
        factory.config.screens,
        {
            "before": before_path,
            "after": after_path,
            "out": str(out_dir),
            "base": base,
            "head": head,
            "changed": ",".join(entry.get("changed", [])),
        },
    )
    try:
        done = factory.world.processes.run(
            args,
            cwd=str(factory.target),
            timeout=SCREENS_TIMEOUT,
            label="screens",
        )
    except WorldError as exc:
        return [], f"screens command failed to run: {exc}"
    if done.returncode != 0:
        raw_err = (done.stderr or "").strip() or (done.stdout or "").strip()
        detail = raw_err.splitlines()[0] if raw_err else f"exit {done.returncode}"
        return [], f"screens exited {done.returncode}: {detail}"
    return _parse_pairs(done.stdout, factory.store.root)


def format_screens_section(entry: dict[str, Any]) -> str:
    """Markdown section for the PR body listing before/after screen files or a capture warning."""
    pairs = entry.get("screenPairs") or []
    error = entry.get("screensError")
    if pairs:
        lines = ["## Experience screens", ""]
        for pair in pairs:
            lines.append(
                f"- **{pair['story']}** (`{pair['width']}`): "
                f"before `{pair['before']}`, after `{pair['after']}`"
            )
        return "\n".join(lines) + "\n"
    if error:
        return f"## Experience screens\n\nScreen capture failed (not an ejection): {error}\n"
    return ""


def _digest_rel(run_id: str) -> str:
    return f"runs/{run_id}/experiences.html"


def _img_src(path: str, run_id: str) -> str:
    """Relative POSIX path from ``runs/<run_id>/experiences.html`` to ``path``."""
    clean = path.replace("\\", "/")
    if clean.startswith("runs/"):
        return posixpath.relpath(clean, f"runs/{run_id}")
    return clean


def render_digest(run_id: str, experiences: list[dict[str, Any]], generated_at: str) -> str:
    """One self-contained HTML digest page for a run's changed experiences (afd-site-design)."""
    held_count = sum(1 for item in experiences if item.get("state") == "held")
    merged_count = sum(1 for item in experiences if item.get("state") == "merged")
    order = {"held": 0, "open": 1, "merging": 1, "accepted": 2, "merged": 3, "rejected": 4}
    ordered = sorted(
        experiences,
        key=lambda item: (order.get(str(item.get("state")), 9), int(item.get("pr", 0))),
    )

    cards: list[str] = []
    for item in ordered:
        pr = item.get("pr")
        state = str(item.get("state") or "merged")
        branch = str(item.get("branch") or "")
        pairs = item.get("pairs") or []
        err = item.get("error")
        badge_cls = "badge--held" if state == "held" else "badge--merged"
        if state == "rejected":
            badge_cls = "badge--rejected"

        pair_blocks: list[str] = []
        for pair in pairs:
            story = html.escape(str(pair.get("story", "")))
            width = html.escape(str(pair.get("width", "")))
            before = html.escape(_img_src(str(pair.get("before", "")), run_id))
            after = html.escape(_img_src(str(pair.get("after", "")), run_id))
            pair_blocks.append(
                f"""
                <div class="pair">
                  <div class="pair__head">
                    <span class="pair__story">{story}</span>
                    <span class="pair__width">{width}</span>
                  </div>
                  <div class="pair__grid">
                    <figure class="frame">
                      <figcaption>Before (main)</figcaption>
                      <a href="{before}" target="_blank" rel="noopener">
                        <img src="{before}" alt="{story} {width} before" loading="lazy">
                      </a>
                    </figure>
                    <figure class="frame">
                      <figcaption>After (PR #{html.escape(str(pr))})</figcaption>
                      <a href="{after}" target="_blank" rel="noopener">
                        <img src="{after}" alt="{story} {width} after" loading="lazy">
                      </a>
                    </figure>
                  </div>
                </div>"""
            )
        error_html = (
            f'<p class="capture-error">Screen capture failed (not an ejection): '
            f"{html.escape(str(err))}</p>"
            if err
            else ""
        )
        branch_html = f'<span class="card__branch">{html.escape(branch)}</span>' if branch else ""
        cards.append(
            f"""
            <article class="card" data-state="{html.escape(state)}">
              <header class="card__head">
                <div>
                  <h2>PR #{html.escape(str(pr))}</h2>
                  {branch_html}
                </div>
                <span class="badge {badge_cls}">{html.escape(state)}</span>
              </header>
              {error_html}
              <div class="pairs">
                {"".join(pair_blocks) or '<p class="empty">No screen pairs captured.</p>'}
              </div>
              <footer class="card__actions">
                <code>factory call pr-preview '{{"pr": {html.escape(str(pr))}}}'</code>
              </footer>
            </article>"""
        )

    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Experience digest — {html.escape(run_id)}</title>
<style>
:root {{
  --afd-ink: #181b1a;
  --afd-paper: #f4f0ea;
  --afd-paper-bright: #f8f9f3;
  --afd-stone-200: #d8dcd6;
  --afd-stone-600: #5e6460;
  --afd-red: #f74431;
  --afd-red-ink: #c42a1a;
  --afd-mint: #a3ebcd;
  --afd-mint-ink: #2c5e4b;
  --afd-green-800: #252e29;
  --afd-green-200: #bdcfc1;
  --afd-night: #121513;
  --afd-night-raised: #1c201e;

  --color-page: var(--afd-paper);
  --color-surface: var(--afd-paper-bright);
  --color-text: var(--afd-ink);
  --color-text-muted: var(--afd-stone-600);
  --color-line: var(--afd-stone-200);
  --field-deep: var(--afd-green-800);
  --field-ink: var(--afd-ink);
  --color-on-dark: var(--afd-paper);
  --color-on-dark-muted: var(--afd-green-200);
  --accent-human: var(--afd-red);
  --accent-human-text: var(--afd-red-ink);
  --accent-agent: var(--afd-mint);
  --accent-agent-text: var(--afd-mint-ink);
}}
@media (prefers-color-scheme: dark) {{
  :root {{
    --color-page: var(--afd-night);
    --color-surface: var(--afd-night-raised);
    --color-text: var(--afd-paper);
    --color-text-muted: var(--afd-green-200);
    --color-line: #2e3a33;
    --accent-human-text: #ff897a;
  }}
}}
* {{ box-sizing: border-box; }}
body {{
  margin: 0;
  background: var(--color-page);
  color: var(--color-text);
  font-family: "Space Grotesk", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  line-height: 1.5;
}}
.hero {{
  background: var(--field-deep);
  color: var(--color-on-dark);
  padding: 2.5rem 2rem;
}}
.hero__inner, .main, .foot__inner {{
  max-width: 1280px;
  margin: 0 auto;
}}
.hero h1 {{
  margin: 0 0 0.5rem;
  font-size: 2rem;
  letter-spacing: -0.02em;
}}
.hero__meta {{
  margin: 0;
  color: var(--color-on-dark-muted);
  font-family: "IBM Plex Mono", ui-monospace, monospace;
  font-size: 0.9rem;
}}
.main {{
  padding: 2rem;
  display: grid;
  gap: 2rem;
}}
.card {{
  background: var(--color-surface);
  border: 1px solid var(--color-line);
  border-radius: 12px;
  padding: 1.5rem;
}}
.card__head {{
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 1rem;
  border-bottom: 1px solid var(--color-line);
  padding-bottom: 0.75rem;
  margin-bottom: 1.25rem;
}}
.card__head h2 {{
  margin: 0;
  font-size: 1.35rem;
}}
.card__branch {{
  font-family: "IBM Plex Mono", ui-monospace, monospace;
  font-size: 0.85rem;
  color: var(--color-text-muted);
}}
.badge {{
  display: inline-block;
  padding: 0.2rem 0.65rem;
  border-radius: 999px;
  font-family: "IBM Plex Mono", ui-monospace, monospace;
  font-size: 0.8rem;
  font-weight: 600;
  text-transform: uppercase;
}}
.badge--held {{
  background: var(--accent-human);
  color: #181b1a;
}}
.badge--merged {{
  background: var(--accent-agent);
  color: #181b1a;
}}
.badge--rejected {{
  background: var(--color-line);
  color: var(--color-text);
}}
.pair {{
  margin-bottom: 1.5rem;
}}
.pair:last-child {{
  margin-bottom: 0;
}}
.pair__head {{
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 0.5rem;
}}
.pair__story {{
  font-weight: 600;
}}
.pair__width {{
  font-family: "IBM Plex Mono", ui-monospace, monospace;
  font-size: 0.8rem;
  color: var(--color-text-muted);
}}
.pair__grid {{
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
  gap: 1rem;
}}
.frame {{
  margin: 0;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  overflow: hidden;
  background: var(--color-page);
}}
.frame figcaption {{
  padding: 0.45rem 0.75rem;
  font-family: "IBM Plex Mono", ui-monospace, monospace;
  font-size: 0.8rem;
  color: var(--color-text-muted);
  border-bottom: 1px solid var(--color-line);
}}
.frame img {{
  display: block;
  width: 100%;
  height: auto;
}}
.capture-error {{
  color: var(--accent-human-text);
  font-family: "IBM Plex Mono", ui-monospace, monospace;
  font-size: 0.9rem;
}}
.empty {{
  color: var(--color-text-muted);
}}
.card__actions {{
  margin-top: 1rem;
  padding-top: 0.75rem;
  border-top: 1px solid var(--color-line);
  font-family: "IBM Plex Mono", ui-monospace, monospace;
  font-size: 0.8rem;
  color: var(--color-text-muted);
}}
.foot {{
  background: var(--field-ink);
  color: var(--color-on-dark);
  padding: 1.5rem 2rem;
  margin-top: 2rem;
  font-family: "IBM Plex Mono", ui-monospace, monospace;
  font-size: 0.85rem;
}}
.foot code {{
  color: var(--accent-agent);
}}
</style>
</head>
<body>
<header class="hero">
  <div class="hero__inner">
    <h1>Experience digest &middot; {html.escape(run_id)}</h1>
    <p class="hero__meta">
      {len(experiences)} UI PR{"s" if len(experiences) != 1 else ""} &middot;
      {held_count} held &middot; {merged_count} merged &middot;
      generated {html.escape(generated_at)}
    </p>
  </div>
</header>
<main class="main">
  {"".join(cards) or '<p class="empty">No changed experiences recorded for this run.</p>'}
</main>
<footer class="foot">
  <div class="foot__inner">
    Review locally: <code>factory call pr-preview '{{"pr": N}}'</code> &middot;
    Accept: <code>factory call experience-accept '{{"pr": N}}'</code> &middot;
    Reject: <code>factory call experience-reject '{{"pr": N, "note": "..."}}'</code>
  </div>
</footer>
</body>
</html>
"""


def write_digest(
    store_root: Path, run_id: str, experiences: list[dict[str, Any]], generated_at: str
) -> str:
    """Write ``runs/<run_id>/experiences.html`` under ``store_root`` and return its rel path."""
    rel = _digest_rel(run_id)
    target = store_root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(render_digest(run_id, experiences, generated_at), encoding="utf-8")
    return rel


def record_experience(  # noqa: PLR0913
    state: dict[str, Any],
    run_id: str | None,
    pr: int,
    branch: str,
    exp_state: str,
    pairs: list[dict[str, str]],
    *,
    base: str | None = None,
    head: str | None = None,
    error: str | None = None,
    store_root: Path | None = None,
    at: str = "",
) -> dict[str, Any] | None:
    """Upsert an experience entry on ``run_id`` and refresh its HTML digest."""
    if not run_id:
        return None
    run = next((r for r in state["runs"] if r.get("id") == run_id), None)
    if run is None:
        return None
    experiences: list[dict[str, Any]] = run.setdefault("experiences", [])
    existing = next((item for item in experiences if item.get("pr") == pr), None)
    if existing is None:
        existing = {"pr": pr, "branch": branch, "state": exp_state, "pairs": list(pairs)}
        experiences.append(existing)
    else:
        existing["state"] = exp_state
        if branch:
            existing["branch"] = branch
        if pairs:
            existing["pairs"] = list(pairs)
    if base:
        existing["base"] = base
    if head:
        existing["head"] = head
    if error:
        existing["error"] = error
    elif "error" in existing and pairs:
        existing.pop("error", None)
    if store_root is not None:
        run["digest"] = write_digest(store_root, run_id, experiences, at)
    return existing


def prune_old_runs(
    store_root: Path, state: dict[str, Any], keep_days: int, now: datetime
) -> list[str]:
    """Remove run artifact directories and attempt logs older than ``keep_days``.

    Never removes the active run, any run holding an unreviewed ``held`` experience, or attempt
    logs for active/held branches. Clears ``digest`` on runs whose directory is pruned.
    """
    cutoff = now - timedelta(days=max(1, int(keep_days)))
    active_run = (state.get("lane") or {}).get("runId")
    protected: set[str] = set()
    if active_run:
        protected.add(str(active_run))
    run_by_id: dict[str, dict[str, Any]] = {}
    run_stopped: dict[str, datetime] = {}
    for run in state.get("runs", []):
        rid = str(run.get("id") or "")
        if not rid:
            continue
        run_by_id[rid] = run
        if any(exp.get("state") == "held" for exp in run.get("experiences") or []):
            protected.add(rid)
        if run.get("stoppedAt"):
            with contextlib.suppress(ValueError):
                run_stopped[rid] = parse_time(str(run["stoppedAt"]))

    removed: list[str] = []
    runs_dir = store_root / "runs"
    if runs_dir.is_dir():
        for child in sorted(runs_dir.iterdir()):
            if not child.is_dir() or child.name in protected:
                continue
            stamp = run_stopped.get(child.name)
            if stamp is None:
                try:
                    mtime = child.stat().st_mtime
                except OSError:
                    continue
                stamp = datetime.fromtimestamp(mtime, tz=now.tzinfo)
            if stamp < cutoff:
                shutil.rmtree(child, ignore_errors=True)
                removed.append(f"runs/{child.name}")
                if child.name in run_by_id:
                    run_by_id[child.name]["digest"] = None

    protected_prefixes = {
        f"{_slug(str(item['branch']))}-"
        for item in (*state.get("queue", []), *state.get("held", []), *state.get("cells", []))
        if item.get("branch")
    }
    attempts_dir = store_root / "attempts"
    if attempts_dir.is_dir():
        for log_file in sorted(attempts_dir.iterdir()):
            if not log_file.is_file():
                continue
            if any(log_file.name.startswith(prefix) for prefix in protected_prefixes):
                continue
            try:
                mtime = log_file.stat().st_mtime
            except OSError:
                continue
            if datetime.fromtimestamp(mtime, tz=now.tzinfo) < cutoff:
                with contextlib.suppress(OSError):
                    log_file.unlink()
                    removed.append(f"attempts/{log_file.name}")
    return removed


def _find_pr_context(
    state: dict[str, Any], pr: int
) -> tuple[dict[str, Any] | None, dict[str, Any] | None, dict[str, Any] | None]:
    """Locate ``pr`` in held/queue entries, run experiences, or run merged PRs.

    Returns ``(entry, run, experience)`` where any element may be None.
    """
    entry = next(
        (e for e in (*state["held"], *state["queue"]) if e.get("pr") == pr),
        None,
    )
    for run in reversed(state.get("runs", [])):
        exp = next((x for x in run.get("experiences") or [] if x.get("pr") == pr), None)
        if exp is not None:
            return entry, run, exp
    for run in reversed(state.get("runs", [])):
        pr_row = next((p for p in run.get("prs") or [] if p.get("number") == pr), None)
        if pr_row is not None:
            return entry, run, None
    return entry, None, None


def _not_found(pr: int) -> Refusal:
    return Refusal(
        "NOT_FOUND",
        f"PR #{pr} was not handled by the factory",
        "lane-report lists each run's PRs and experiences",
        recovery=call("lane-report"),
    )


def experience_accept(factory: Factory, pr: int) -> dict[str, Any]:
    """Accept a UI PR held by ``experience.hold``, letting the lane merge it."""
    at = format_time(factory.world.clock.now())
    queued_record: dict[str, Any] | None = None
    with factory.store.update(f"experience-accept {pr}") as state:
        held = next(
            (
                e
                for e in state["held"]
                if e.get("pr") == pr and e.get("holdReason") == EXPERIENCE_HOLD
            ),
            None,
        )
        run_match = next(
            (
                (r, x)
                for r in reversed(state.get("runs", []))
                for x in r.get("experiences") or []
                if x.get("pr") == pr
            ),
            None,
        )
        if held is None and (run_match is None or run_match[1].get("state") != "held"):
            raise _not_found(pr)

        if held is not None:
            reviewed_head = held.get("pushedHead") or held.get("validatedHead") or held.get("head")
            held["experienceAcceptedHead"] = reviewed_head
            queue_max = dials.value(state["dials"], "lane.queueMax")
            if len(state["queue"]) < queue_max:
                state["held"].remove(held)
                held.pop("holdReason", None)
                held.pop("heldAt", None)
                held["state"] = "merging" if held.get("pr") else "validated"
                held["checkSince"] = at
                state["queue"].insert(open_index(state["queue"]), held)
                cell = next((c for c in state["cells"] if c.get("branch") == held["branch"]), None)
                if cell is not None:
                    cell["state"] = "queued"
                queued_record = records.make(
                    "queued",
                    at,
                    state["lane"].get("runId"),
                    branch=held["branch"],
                    attempt=held.get("attempt", 1),
                )
            else:
                held["holdReason"] = "queue-full"

        if run_match is not None:
            run, exp = run_match
            exp["state"] = "accepted"
            exp["acceptedAt"] = at
            if run.get("digest"):
                write_digest(factory.store.root, run["id"], run["experiences"], at)

    if queued_record is not None:
        factory.store.append_record(queued_record)
    return {"accepted": True, "pr": pr}


def experience_reject(factory: Factory, pr: int, note: str) -> dict[str, Any]:
    """Reject a UI experience: revert if already merged, or file an issue if open/held."""
    note = note.strip()
    if not note:
        raise Refusal(
            "VALIDATION_ERROR",
            "experience-reject requires a note explaining what is wrong with the experience",
            "Pass a short description of what needs to change in `note`",
            recovery=fix_input("note"),
        )
    at = format_time(factory.world.clock.now())
    snapshot = factory.store.read()
    entry, run, exp = _find_pr_context(snapshot, pr)
    if entry is None and run is None and exp is None:
        raise _not_found(pr)

    # Idempotent retry: never file a duplicate issue or revert PR for an already-rejected PR.
    if exp is not None and exp.get("state") == "rejected":
        existing: dict[str, Any] = {"rejected": True, "pr": pr}
        if "revertPr" in exp:
            existing["revertPr"] = exp["revertPr"]
        if "issue" in exp:
            existing["issue"] = exp["issue"]
        return existing

    merged = bool(exp and exp.get("state") == "merged")
    if not merged and run is not None and exp is None:
        merged = any(p.get("number") == pr for p in run.get("prs") or [])
    if not merged:
        with contextlib.suppress(WorldError):
            merged = factory.world.github.pr_state(pr) == "MERGED"

    branch = (
        (entry or {}).get("branch")
        or (exp or {}).get("branch")
        or next(
            (p.get("branch") for p in (run or {}).get("prs") or [] if p.get("number") == pr),
            "",
        )
        or f"pr-{pr}"
    )

    if merged:
        revert_pr = factory.world.github.revert_pr(
            pr, f"Experience review note:\n\n{note}", base=factory.config.base_branch
        )
        result: dict[str, Any] = {"rejected": True, "pr": pr, "revertPr": revert_pr}
    else:
        # Remove from queue/held first (via cells.drop when a cell exists so claims/issues/queue
        # refs are released cleanly) so the lane can never advance a rejected open PR.
        has_cell = any(c.get("branch") == branch for c in snapshot.get("cells", []))
        if has_cell:
            cells.drop(factory, branch, f"Experience review rejected PR #{pr}: {note}", guard=None)
        elif entry is not None:
            with factory.store.update(f"experience-reject-dequeue {pr}") as state:
                for bucket in ("held", "queue"):
                    match_entry = next((e for e in state[bucket] if e.get("pr") == pr), None)
                    if match_entry is not None:
                        state[bucket].remove(match_entry)
        issue = factory.world.github.create_issue(
            title=f"Experience review feedback on PR #{pr} ({branch})",
            body=f"Rejected during experience review of PR #{pr} (`{branch}`):\n\n{note}\n",
            labels=(NEEDS_UX_LABEL,),
        )
        result = {"rejected": True, "pr": pr, "issue": issue}

    with factory.store.update(f"experience-reject {pr}") as state:
        for r in reversed(state.get("runs", [])):
            match = next((x for x in r.get("experiences") or [] if x.get("pr") == pr), None)
            if match is not None:
                match["state"] = "rejected"
                match["rejectedAt"] = at
                match["note"] = note
                if "revertPr" in result:
                    match["revertPr"] = result["revertPr"]
                if "issue" in result:
                    match["issue"] = result["issue"]
                if r.get("digest"):
                    write_digest(factory.store.root, r["id"], r["experiences"], at)
                break

    return result


def _parse_preview_output(stdout: str, side: str) -> tuple[str, int | None]:
    raw = stdout.strip()
    if not raw:
        raise Refusal(
            "PREVIEW_FAILED",
            f"preview ({side}) produced no JSON output",
            "Check the adapter's `preview` command in botcore.toml",
            recovery=EXTERNAL,
        )
    try:
        data = json.loads(raw)
    except ValueError as exc:
        raise Refusal(
            "PREVIEW_FAILED",
            f"preview ({side}) output is not valid JSON: {exc}",
            "Check the adapter's `preview` command in botcore.toml",
            recovery=EXTERNAL,
        ) from exc
    url = data.get("url") if isinstance(data, dict) else None
    if not isinstance(url, str) or not url.strip():
        raise Refusal(
            "PREVIEW_FAILED",
            f"preview ({side}) JSON must contain a non-empty 'url'",
            "Check the adapter's `preview` command in botcore.toml",
            recovery=EXTERNAL,
        )
    pid_raw = data.get("pid") if isinstance(data, dict) else None
    pid = int(pid_raw) if isinstance(pid_raw, int) and not isinstance(pid_raw, bool) else None
    return url.strip(), pid


def _resolve_preview_refs(
    factory: Factory,
    pr: int,
    entry: dict[str, Any] | None,
    exp: dict[str, Any] | None,
) -> tuple[str, str]:
    base_ref = (entry or {}).get("base") or (exp or {}).get("base") or ""
    after_ref = (
        (entry or {}).get("pushedHead")
        or (entry or {}).get("validatedHead")
        or (entry or {}).get("head")
        or (exp or {}).get("head")
        or ""
    )
    if not (base_ref and after_ref):
        merge_commit: str | None = None
        with contextlib.suppress(WorldError, KeyError):
            merge_commit = factory.world.github.merge_commit(pr)
        if merge_commit:
            base_ref = base_ref or f"{merge_commit}^1"
            after_ref = after_ref or merge_commit
    return base_ref or factory.config.base_branch, after_ref or f"pr-{pr}"


def pr_preview(factory: Factory, pr: int) -> dict[str, Any]:
    """Serve the app from ``main`` and from ``pr``'s head locally, stopping after ``stopAfter``."""
    state = factory.store.read()
    entry, run, exp = _find_pr_context(state, pr)
    if entry is None and run is None and exp is None:
        raise _not_found(pr)
    if not factory.config.preview:
        raise Refusal(
            "NO_PREVIEW",
            "The repository adapter names no preview command",
            "Set `preview` under [plugins.factory] in botcore.toml to serve before and after",
            recovery=EXTERNAL,
        )

    base_ref, after_ref = _resolve_preview_refs(factory, pr, entry, exp)
    try:
        before_worktree = factory.world.git.prepare_slot(PREVIEW_BEFORE_SLOT, "", base_ref)
        after_worktree = factory.world.git.prepare_slot(PREVIEW_AFTER_SLOT, "", after_ref)
    except WorldError as exc:
        raise Refusal(
            "PREVIEW_FAILED",
            f"Could not check out before ({base_ref}) and after ({after_ref}) for PR #{pr}: {exc}",
            "Ensure origin is fetched and both commits are reachable locally",
            recovery=EXTERNAL,
        ) from exc

    before_args = _substitute(
        factory.config.preview,
        {
            "worktree": before_worktree,
            "ref": base_ref,
            "stop_after": str(DEFAULT_PREVIEW_STOP_SECONDS),
            "side": "before",
            "pr": str(pr),
        },
    )
    after_args = _substitute(
        factory.config.preview,
        {
            "worktree": after_worktree,
            "ref": after_ref,
            "stop_after": str(DEFAULT_PREVIEW_STOP_SECONDS),
            "side": "after",
            "pr": str(pr),
        },
    )

    try:
        before_done = factory.world.processes.run(
            before_args,
            cwd=str(factory.target),
            timeout=PREVIEW_TIMEOUT,
            label="preview:before",
        )
    except WorldError as exc:
        raise Refusal(
            "PREVIEW_FAILED",
            f"preview (before) failed to start: {exc}",
            "Check the adapter's `preview` command in botcore.toml",
            recovery=EXTERNAL,
        ) from exc
    if before_done.returncode != 0:
        raise Refusal(
            "PREVIEW_FAILED",
            f"preview (before) exited {before_done.returncode}: "
            f"{(before_done.stderr or before_done.stdout).strip()}",
            "Check the adapter's `preview` command in botcore.toml",
            recovery=EXTERNAL,
        )
    before_url, before_pid = _parse_preview_output(before_done.stdout, "before")

    try:
        after_done = factory.world.processes.run(
            after_args,
            cwd=str(factory.target),
            timeout=PREVIEW_TIMEOUT,
            label="preview:after",
        )
    except WorldError as exc:
        if before_pid:
            with contextlib.suppress(WorldError):
                factory.world.processes.terminate(before_pid, None)
        raise Refusal(
            "PREVIEW_FAILED",
            f"preview (after) failed to start: {exc}",
            "Check the adapter's `preview` command in botcore.toml",
            recovery=EXTERNAL,
        ) from exc
    if after_done.returncode != 0:
        if before_pid:
            with contextlib.suppress(WorldError):
                factory.world.processes.terminate(before_pid, None)
        raise Refusal(
            "PREVIEW_FAILED",
            f"preview (after) exited {after_done.returncode}: "
            f"{(after_done.stderr or after_done.stdout).strip()}",
            "Check the adapter's `preview` command in botcore.toml",
            recovery=EXTERNAL,
        )
    try:
        after_url, after_pid = _parse_preview_output(after_done.stdout, "after")
    except Refusal:
        if before_pid:
            with contextlib.suppress(WorldError):
                factory.world.processes.terminate(before_pid, None)
        raise

    before_info: dict[str, Any] = {"url": before_url}
    after_info: dict[str, Any] = {"url": after_url}
    if before_pid:
        before_info["pid"] = before_pid
    if after_pid:
        after_info["pid"] = after_pid
    return {
        "pr": pr,
        "before": before_info,
        "after": after_info,
        "stopAfter": DEFAULT_PREVIEW_STOP_LABEL,
    }


def _issue_question_and_answered(
    issue: Any, comments: list[Any], parked_cell: dict[str, Any] | None
) -> tuple[str, bool]:
    """Extract the owner-facing question and whether an answer has been posted after it."""
    if parked_cell is not None:
        parked_q = str(parked_cell.get("question") or parked_cell.get("parkReason") or "").strip()
        branch = str(parked_cell.get("branch") or "")
        ask_idx = -1
        fallback_idx = -1
        for idx, comment in enumerate(comments):
            parsed = parse_park_question(comment.body)
            if parsed is None:
                continue
            fallback_idx = idx
            if (not branch or parsed[0] == branch) and (not parked_q or parsed[1] == parked_q):
                ask_idx = idx
        chosen = ask_idx if ask_idx >= 0 else fallback_idx
        after = comments[chosen + 1 :] if chosen >= 0 else []
        # On real GitHub the factory comments through the owner's own gh login, so author
        # comparison cannot distinguish a reply from the park comment: any later comment
        # without a botcore-factory claim/release marker is a reply.
        answered = any(not is_factory_comment(c.body) for c in after)
        return parked_q or issue.title, answered

    park_idx = -1
    park_q = ""
    for idx, comment in enumerate(comments):
        parsed = parse_park_question(comment.body)
        if parsed is not None:
            park_idx = idx
            park_q = parsed[1]
    if park_idx >= 0:
        after = comments[park_idx + 1 :]
        answered = any(not is_factory_comment(c.body) for c in after)
        return park_q or issue.title, answered

    non_claim = [c for c in comments if not is_factory_comment(c.body)]
    relevant = non_claim or comments
    question = relevant[0].body if relevant else issue.title
    answered = any(c.author == "owner" for c in relevant) or (
        len(relevant) >= 2 and relevant[-1].author != relevant[0].author
    )
    return question, answered


def owner_queue(factory: Factory) -> dict[str, Any]:
    """Items waiting on the owner, oldest first: decisions, operator issues, sign-ins, parked
    cells, and UI PRs held as ``look`` items by ``experience.hold``."""
    state = factory.store.read()
    backlog = read_backlog(factory)
    items: list[dict[str, Any]] = []

    parked_by_issue: dict[int, dict[str, Any]] = {}
    for cell in state.get("cells", []):
        if cell.get("state") != "parked":
            continue
        for num in cell.get("issues", []):
            parked_by_issue[int(num)] = cell

    seen_owner_issues: set[int] = set()
    for issue in backlog.open_issues():
        owner_labels = [label for label in NEEDS_OWNER if label in issue.labels]
        # An owner-parked issue raises no question until the owner unparks it (#4773).
        if not owner_labels or PARKED in issue.labels:
            continue
        seen_owner_issues.add(issue.number)
        kind = "decision" if "needs:decision" in owner_labels else "operator"
        comments = factory.world.github.comments(issue.number)
        parked_cell = parked_by_issue.get(issue.number)
        question, answered = _issue_question_and_answered(issue, comments, parked_cell)
        since = (
            str(parked_cell.get("parkedAt") or "") if parked_cell is not None else ""
        ) or issue.created_at
        item: dict[str, Any] = {
            "kind": kind,
            "ref": str(issue.number),
            "question": question,
            "since": since,
            "answered": answered,
        }
        if parked_cell is not None and parked_cell.get("branch"):
            item["branch"] = str(parked_cell["branch"])
        items.append(item)

    for event in open_events(state):
        if not event.get("needsOwner"):
            continue
        kind = "sign-in" if event.get("type") == "lane-error" else str(event.get("needsOwner"))
        items.append(
            {
                "kind": kind,
                "ref": str(event.get("id", "")),
                "question": str(event.get("detail") or event.get("reason") or event.get("type")),
                "since": str(event.get("at") or ""),
                "answered": False,
            }
        )

    for cell in state.get("cells", []):
        if cell.get("state") != "parked":
            continue
        cell_issues = [int(n) for n in cell.get("issues", [])]
        if cell_issues and all(n in seen_owner_issues for n in cell_issues):
            continue
        items.append(
            {
                "kind": "parked",
                "ref": str(cell.get("branch", "")),
                "question": str(cell.get("question") or cell.get("parkReason") or "Parked cell"),
                "since": str(cell.get("parkedAt") or ""),
                "answered": False,
            }
        )

    seen_look_prs: set[int] = set()
    for held in state.get("held", []):
        if held.get("holdReason") != EXPERIENCE_HOLD or not held.get("pr"):
            continue
        pr = int(held["pr"])
        seen_look_prs.add(pr)
        items.append(
            {
                "kind": "look",
                "ref": str(pr),
                "question": (
                    f"Review UI PR #{pr} ({held.get('branch', '')}): "
                    "experience-accept or experience-reject"
                ),
                "since": str(held.get("heldAt") or ""),
                "answered": False,
            }
        )

    active_run_id = (state.get("lane") or {}).get("runId")
    for run in state.get("runs", []):
        if active_run_id and run.get("id") != active_run_id:
            continue
        for exp in run.get("experiences") or []:
            if exp.get("state") != "held" or not exp.get("pr"):
                continue
            pr = int(exp["pr"])
            if pr in seen_look_prs:
                continue
            seen_look_prs.add(pr)
            items.append(
                {
                    "kind": "look",
                    "ref": str(pr),
                    "question": (
                        f"Review UI PR #{pr} ({exp.get('branch', '')}): "
                        "experience-accept or experience-reject"
                    ),
                    "since": str(exp.get("heldAt") or ""),
                    "answered": False,
                }
            )

    items.sort(key=lambda item: (not item.get("since"), item.get("since") or ""))
    return {"items": items}


def keep_days(state: dict[str, Any]) -> int:
    return int(dials.value(state["dials"], "logs.keepDays"))


def held_experience_count(state: dict[str, Any]) -> int:
    """How many UI PRs are currently held for experience review."""
    return sum(1 for entry in state.get("held", []) if entry.get("holdReason") == EXPERIENCE_HOLD)
