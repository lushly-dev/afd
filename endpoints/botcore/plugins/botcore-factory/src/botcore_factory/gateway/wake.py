"""Coalesced T3 Code webhook wakes for Factory Gateway events (G3, #3471).

When ``wake.enabled`` is true in ``gateway.json``, the gateway reconciles gateway-queued merges
(using conditional ``ETag`` REST probes), polls its served repositories' events, and posts unseen
events to the configured T3 Code webhook, coalescing bursts within ``wake.coalesceSeconds`` into
one signed webhook post so fifteen comments from the owner start one foreman session instead of
fifteen.

Configuration stays outside ``gateway.json`` and out of git: ``<data_dir>/webhook.json``
(``{"url": "https://...", "secret": "..."}``) must be a regular owner-only file (``0600`` on
POSIX, private ACL on Windows, never a symlink or FIFO). Neither the URL nor the signing secret
is ever written to ``state.json``, logs, or status output.

Bodies are compact and signed with HMAC-SHA256 in ``X-Factory-Signature: sha256=<hex>`` over
their exact UTF-8 bytes. Before the first POST, the due batch and its deterministic ``eventId``
are persisted as an immutable ``inflight`` batch so retries after a lost HTTP response carry the
exact same T3 Code replay key even when newer events arrive into the next ``queued`` window.
"""

from __future__ import annotations

import contextlib
import errno
import hashlib
import hmac
import json
import os
import stat
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from botcore_factory.gateway import maintenance, records, service_merge
from botcore_factory.gateway.claims import iso, parse_time
from botcore_factory.gateway.config import GatewayConfig
from botcore_factory.gateway.github import GitHubRefused, GitHubUnavailable
from botcore_factory.gateway.service import Gateway
from botcore_factory.gateway.state import GatewayState
from botcore_factory.real_system import HttpWebhook

CONFIG_FILE = "webhook.json"
STATE_KEY = "wake"
SIGNATURE_HEADER = "X-Factory-Signature"
EVENT_HEADER = "X-Factory-Event"
KIND = "factory-gateway-events"
TIMEOUT_SECONDS = 10.0
MIN_SECRET_LEN = 16
FIRST_RETRY_SECONDS = 30
MAX_RETRY_SECONDS = 30 * 60
MAX_BATCH_EVENTS = 50
MAX_DELIVERED_IDS = 2000

Poster = Callable[[str, bytes, dict[str, str], float], int]
_DEFAULT_WEBHOOK = HttpWebhook()


@dataclass(frozen=True)
class WakeWebhookConfig:
    url: str
    secret: str

    def __repr__(self) -> str:
        return "WakeWebhookConfig(<redacted>)"


def sign_body(secret: str, body: bytes) -> str:
    """Compute ``X-Factory-Signature`` over exact UTF-8 payload bytes."""
    return "sha256=" + hmac.new(secret.encode("utf-8"), body, hashlib.sha256).hexdigest()


def _read_private_text(path: Path) -> str | tuple[str, str]:
    """Read a private regular file refusing symlinks, FIFOs and group/other access; return text or
    ``("error", reason)`` without naming secrets."""
    if os.name == "nt":
        from botcore._windows_security import open_private

        try:
            fd = open_private(path)
        except FileNotFoundError:
            return ("error", f"{CONFIG_FILE} is not in the gateway data directory")
        except PermissionError:
            return (
                "error",
                f"{CONFIG_FILE} is readable by others: restrict its ACL to the gateway user",
            )
        except OSError as exc:
            return ("error", f"{CONFIG_FILE} cannot be read ({type(exc).__name__})")
        with os.fdopen(fd, "r", encoding="utf-8") as handle:
            try:
                return handle.read()
            except (OSError, UnicodeDecodeError) as exc:
                return ("error", f"{CONFIG_FILE} cannot be read ({type(exc).__name__})")

    flags = (
        os.O_RDONLY
        | getattr(os, "O_CLOEXEC", 0)
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
    )
    try:
        fd = os.open(path, flags)
    except FileNotFoundError:
        return ("error", f"{CONFIG_FILE} is not in the gateway data directory")
    except OSError as exc:
        if exc.errno == getattr(errno, "ELOOP", None):
            return ("error", f"{CONFIG_FILE} must be a regular file, not a symlink")
        return ("error", f"{CONFIG_FILE} cannot be read ({type(exc).__name__})")
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            return ("error", f"{CONFIG_FILE} must be a regular file")
        if info.st_mode & (stat.S_IRWXG | stat.S_IRWXO):
            return (
                "error",
                f"{CONFIG_FILE} is readable by others: make it owner-only (chmod 600)",
            )
        if hasattr(os, "getuid") and info.st_uid != os.getuid():
            return ("error", f"{CONFIG_FILE} must be owned by the gateway user")
        with os.fdopen(fd, "r", encoding="utf-8") as handle:
            fd = -1
            return handle.read()
    except (OSError, UnicodeDecodeError) as exc:
        return ("error", f"{CONFIG_FILE} cannot be read ({type(exc).__name__})")
    finally:
        if fd >= 0:
            os.close(fd)


def read_webhook_config(data_dir: Path) -> WakeWebhookConfig | str:
    """Load ``<data_dir>/webhook.json`` or return a redacted problem description."""
    raw = _read_private_text(data_dir / CONFIG_FILE)
    if isinstance(raw, tuple):
        return raw[1]
    try:
        parsed = json.loads(raw)
    except ValueError:
        return f"{CONFIG_FILE} is not valid JSON"
    if not isinstance(parsed, dict):
        return f"{CONFIG_FILE} must be a JSON object with url and secret"
    url = parsed.get("url")
    secret = parsed.get("secret")
    if not isinstance(url, str) or not url.startswith(("https://", "http://")):
        return f"{CONFIG_FILE} has no http(s) url"
    if not isinstance(secret, str) or len(secret.strip()) < MIN_SECRET_LEN:
        return f"{CONFIG_FILE} has no secret of at least {MIN_SECRET_LEN} characters"
    return WakeWebhookConfig(url=url, secret=secret.strip())


def _default_post(url: str, body: bytes, headers: dict[str, str], timeout: float) -> int:
    # Reuse HttpWebhook (stdlib urllib with _NoRedirect) so no HTTP client logger ever records
    # the token-bearing webhook URL at INFO and redirects cannot forward signed bodies (#3471).
    return _DEFAULT_WEBHOOK.post(url, body, headers, timeout)


def _retry_delay_seconds(attempts: int) -> int:
    shift = min(max(attempts - 1, 0), 10)
    return min(int(FIRST_RETRY_SECONDS * (1 << shift)), MAX_RETRY_SECONDS)


def _compact_event(event: dict[str, Any]) -> dict[str, Any]:
    row: dict[str, Any] = {
        "id": event["id"],
        "kind": event["kind"],
        "target": event["target"],
        "at": event.get("at"),
    }
    if event.get("sharedAccount"):
        row["sharedAccount"] = True
    detail = event.get("detail")
    if isinstance(detail, dict):
        compact_detail = {
            k: detail[k]
            for k in ("name", "state", "stalledMinutes", "cause", "head", "mergeGroup")
            if detail.get(k) is not None
        }
        if compact_detail:
            row["detail"] = compact_detail
    return row


def _batch_event_id(repo: str, events: list[dict[str, Any]]) -> str:
    digest_input = f"{repo}:" + ",".join(sorted(str(e["id"]) for e in events))
    digest = hashlib.sha256(digest_input.encode("utf-8")).hexdigest()[:16]
    return f"gw-wake-{digest}"


def build_wake_payload(
    repo: str, batch_events: list[dict[str, Any]], now: datetime, *, event_id: str | None = None
) -> tuple[str, bytes]:
    """Build deterministic compact JSON bytes for one coalesced repository wake batch."""
    resolved_id = event_id or _batch_event_id(repo, batch_events)
    compact = [_compact_event(e) for e in batch_events[:MAX_BATCH_EVENTS]]
    payload: dict[str, Any] = {
        "kind": KIND,
        "eventId": resolved_id,
        "repository": repo,
        "coalesced": len(batch_events) > 1,
        "count": len(batch_events),
        "kinds": sorted({str(e["kind"]) for e in batch_events}),
        "events": compact,
        "sentAt": iso(now),
    }
    if len(batch_events) > MAX_BATCH_EVENTS:
        payload["truncated"] = True
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return resolved_id, raw


def _pending_count(entry: dict[str, Any]) -> int:
    inflight = entry.get("inflight")
    queued = entry.get("queued")
    count = 0
    if isinstance(inflight, dict):
        count += len(inflight.get("events") or [])
    if isinstance(queued, dict):
        count += len(queued.get("events") or [])
    return count


def summarize_wake(
    config: GatewayConfig,
    state: GatewayState,
    data_dir: Path,
    *,
    worker_error: str | None = None,
) -> dict[str, Any]:
    """Non-secret wake summary for ``gateway-status`` and diagnostics; never names URL/secret."""
    cfg = read_webhook_config(data_dir)
    with state.lock:
        wake_state = dict(state.get(STATE_KEY, {}))
    pending_map = wake_state.get("pending") or {}
    pending_count = sum(
        _pending_count(entry) for entry in pending_map.values() if isinstance(entry, dict)
    )
    failing = sorted(
        repo
        for repo, entry in pending_map.items()
        if isinstance(entry, dict)
        and isinstance(entry.get("inflight"), dict)
        and entry["inflight"].get("lastError")
    )
    view: dict[str, Any] = {
        "enabled": config.wake.enabled,
        "configured": not isinstance(cfg, str),
        "kinds": list(config.wake.kinds),
        "coalesceSeconds": config.wake.coalesce_seconds,
        "pending": pending_count,
        "failing": failing,
    }
    if isinstance(cfg, str):
        view["problem"] = cfg
    for key in ("lastPostedAt", "lastError", "lastErrorAt", "workerError", "workerErrorAt"):
        if wake_state.get(key):
            view[key] = wake_state[key]
    if worker_error and not view.get("workerError"):
        view["workerError"] = worker_error
    return view


class GatewayWake:
    """Reconciles pending merges, polls gateway events, and posts coalesced signed wakes."""

    def __init__(
        self,
        gateway: Gateway,
        data_dir: Path,
        *,
        poster: Poster | None = None,
    ) -> None:
        self.gateway = gateway
        self.data_dir = data_dir
        self._post: Poster = poster or _default_post
        self._memory_worker_error: str | None = None

    def record_worker_error(self, error_kind: str) -> None:
        """Record a redacted background-loop failure without letting disk errors kill the loop."""
        self._memory_worker_error = error_kind
        at = iso(self.gateway.now())
        with contextlib.suppress(OSError), self.gateway.state.lock:
            wake_state = dict(self.gateway.state.get(STATE_KEY, {}))
            wake_state["workerError"] = error_kind
            wake_state["workerErrorAt"] = at
            self.gateway.state.put(STATE_KEY, wake_state)

    def clear_worker_error(self) -> None:
        if self._memory_worker_error is None:
            with self.gateway.state.lock:
                if not dict(self.gateway.state.get(STATE_KEY, {})).get("workerError"):
                    return
        self._memory_worker_error = None
        with contextlib.suppress(OSError), self.gateway.state.lock:
            wake_state = dict(self.gateway.state.get(STATE_KEY, {}))
            if wake_state.pop("workerError", None) is not None:
                wake_state.pop("workerErrorAt", None)
                self.gateway.state.put(STATE_KEY, wake_state)

    def tick(self) -> list[str]:
        """Reconcile pending merges, collect new events, and flush due batches per repository."""
        wake_cfg = self.gateway.config.wake
        if not wake_cfg.enabled:
            return []
        wanted: set[str] = set(wake_cfg.kinds)
        if not wanted:
            return []
        lines: list[str] = []
        for repo in self.gateway.config.repositories:
            try:
                found = records.events(self.gateway, repo, wanted)
            except (GitHubUnavailable, GitHubRefused) as exc:
                lines.append(f"wake poll failed for {repo}: {type(exc).__name__}")
            else:
                filtered = [e for e in found if e["kind"] in wanted]
                self._buffer(repo, filtered)
            # Reconcile gateway-queued merges via conditional REST pull_rest independently of
            # gateway-wait, after event discovery observes pr-merged (#3471).
            # Its claim releases are writes: an update's hold defers them to a later tick (#5040).
            with contextlib.suppress(maintenance.Held), self.gateway.state.maintenance.admit():
                service_merge.reconcile_pending_merges_safe(self.gateway, repo)
            # Always flush already-due batches even if GitHub discovery failed this tick.
            lines.extend(self._flush_if_due(repo))
        self.clear_worker_error()
        return lines

    def _buffer(self, repo: str, found: list[dict[str, Any]]) -> None:
        if not found:
            return
        now = self.gateway.now()
        coalesce = timedelta(seconds=self.gateway.config.wake.coalesce_seconds)
        with self.gateway.state.lock:
            wake_state = dict(self.gateway.state.get(STATE_KEY, {}))
            delivered_map = dict(wake_state.get("deliveredByRepo") or {})
            seen = set(delivered_map.get(repo) or [])
            pending_map = dict(wake_state.get("pending") or {})
            entry = dict(pending_map.get(repo) or {})
            inflight = entry.get("inflight")
            inflight_ids = (
                {str(e["id"]) for e in (inflight.get("events") or [])}
                if isinstance(inflight, dict)
                else set()
            )
            queued = (
                dict(entry.get("queued") or {}) if isinstance(entry.get("queued"), dict) else {}
            )
            existing_queued = list(queued.get("events") or [])
            queued_ids = {str(e["id"]) for e in existing_queued}
            fresh = [
                e
                for e in found
                if str(e["id"]) not in seen
                and str(e["id"]) not in inflight_ids
                and str(e["id"]) not in queued_ids
            ]
            if not fresh:
                return
            if not existing_queued:
                # Start a fresh coalesce window anchored to firstSeenAt (no starvation).
                queued = {
                    "firstSeenAt": iso(now),
                    "flushAt": iso(now + coalesce),
                    "events": fresh,
                }
            else:
                # Never extend flushAt and never mutate any persisted inflight batch.
                queued["events"] = existing_queued + fresh
            entry["queued"] = queued
            pending_map[repo] = entry
            wake_state["pending"] = pending_map
            self.gateway.state.put(STATE_KEY, wake_state)

    def _prepare_inflight(
        self, repo: str, now: datetime
    ) -> tuple[str, list[dict[str, Any]]] | None:
        """Return an immutable ``(event_id, events)`` batch ready to POST, persisting any newly
        promoted ``queued`` batch into ``inflight`` before the first POST."""
        with self.gateway.state.lock:
            wake_state = dict(self.gateway.state.get(STATE_KEY, {}))
            pending_map = dict(wake_state.get("pending") or {})
            entry = dict(pending_map.get(repo) or {})
            inflight = entry.get("inflight")
            if isinstance(inflight, dict) and inflight.get("events"):
                next_retry = parse_time(inflight.get("nextRetryAt"))
                if next_retry is not None and now < next_retry:
                    return None
                return str(inflight["eventId"]), list(inflight["events"])
            queued = entry.get("queued")
            if not isinstance(queued, dict):
                return None
            events_list = list(queued.get("events") or [])
            if not events_list:
                return None
            flush_at = parse_time(queued.get("flushAt"))
            if flush_at is not None and now < flush_at:
                return None
            event_id = _batch_event_id(repo, events_list)
            entry["inflight"] = {
                "eventId": event_id,
                "events": events_list,
                "attempts": 0,
            }
            entry.pop("queued", None)
            pending_map[repo] = entry
            wake_state["pending"] = pending_map
            self.gateway.state.put(STATE_KEY, wake_state)
            return event_id, events_list

    def _flush_if_due(self, repo: str) -> list[str]:
        now = self.gateway.now()
        cfg = read_webhook_config(self.data_dir)
        # Only check config when there is a due batch so unconfigured quiet repos stay silent.
        if not self._has_due_batch(repo, now):
            return []
        if isinstance(cfg, str):
            return ["gateway wake not configured: check webhook.json"]
        prepared = self._prepare_inflight(repo, now)
        if prepared is None:
            return []
        event_id, batch = prepared
        _, body = build_wake_payload(repo, batch, now, event_id=event_id)
        headers = {
            "Content-Type": "application/json",
            "User-Agent": "factory-gateway",
            EVENT_HEADER: KIND,
            SIGNATURE_HEADER: sign_body(cfg.secret, body),
        }
        failure: str | None = None
        try:
            status = self._post(cfg.url, body, headers, TIMEOUT_SECONDS)
            if not (200 <= status < 300):
                failure = f"HTTP {status}"
        except Exception as exc:  # noqa: BLE001 - non-fatal transport error; never leak URL/secret
            failure = type(exc).__name__
        return [self._record_outcome(repo, event_id, batch, failure)]

    def _has_due_batch(self, repo: str, now: datetime) -> bool:
        with self.gateway.state.lock:
            wake_state = dict(self.gateway.state.get(STATE_KEY, {}))
            entry = (wake_state.get("pending") or {}).get(repo)
            if not isinstance(entry, dict):
                return False
            inflight = entry.get("inflight")
            if isinstance(inflight, dict) and inflight.get("events"):
                next_retry = parse_time(inflight.get("nextRetryAt"))
                return next_retry is None or now >= next_retry
            queued = entry.get("queued")
            if isinstance(queued, dict) and queued.get("events"):
                flush_at = parse_time(queued.get("flushAt"))
                return flush_at is None or now >= flush_at
            return False

    def _record_outcome(
        self,
        repo: str,
        event_id: str,
        flushed: list[dict[str, Any]],
        failure: str | None,
    ) -> str:
        now = self.gateway.now()
        at = iso(now)
        flushed_ids = {str(e["id"]) for e in flushed}
        with self.gateway.state.lock:
            wake_state = dict(self.gateway.state.get(STATE_KEY, {}))
            pending_map = dict(wake_state.get("pending") or {})
            entry = dict(pending_map.get(repo) or {})
            if failure is None:
                delivered_map = dict(wake_state.get("deliveredByRepo") or {})
                seen = list(dict.fromkeys([*(delivered_map.get(repo) or []), *sorted(flushed_ids)]))
                delivered_map[repo] = seen[-MAX_DELIVERED_IDS:]
                wake_state["deliveredByRepo"] = delivered_map

                entry.pop("inflight", None)
                queued = entry.get("queued")
                if isinstance(queued, dict) and queued.get("events"):
                    pending_map[repo] = entry
                else:
                    pending_map.pop(repo, None)
                wake_state["pending"] = pending_map
                wake_state["lastPostedAt"] = at
                wake_state.pop("lastError", None)
                wake_state.pop("lastErrorAt", None)
                self.gateway.state.put(STATE_KEY, wake_state)
                return f"wake posted {event_id} for {repo} ({len(flushed)} event(s))"

            inflight = (
                dict(entry.get("inflight") or {}) if isinstance(entry.get("inflight"), dict) else {}
            )
            if not inflight.get("events"):
                return f"wake failed {event_id} for {repo}: {failure}"
            attempts = int(inflight.get("attempts") or 0) + 1
            inflight["attempts"] = attempts
            inflight["lastError"] = failure
            inflight["nextRetryAt"] = iso(now + timedelta(seconds=_retry_delay_seconds(attempts)))
            entry["inflight"] = inflight
            pending_map[repo] = entry
            wake_state["pending"] = pending_map
            wake_state["lastError"] = failure
            wake_state["lastErrorAt"] = at
            self.gateway.state.put(STATE_KEY, wake_state)
            return f"wake failed {event_id} for {repo}: {failure}"

    def summary(self) -> dict[str, Any]:
        """Non-secret status summary for diagnostics; never names URL or secret."""
        return summarize_wake(
            self.gateway.config,
            self.gateway.state,
            self.data_dir,
            worker_error=self._memory_worker_error,
        )
