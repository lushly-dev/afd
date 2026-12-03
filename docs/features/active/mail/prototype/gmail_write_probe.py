#!/usr/bin/env python3
"""Opt-in write-side Gmail API probe for the Mail engine's step B0 (engine.spec.md §5.5).

Complements the strictly read-only gmail_probe.py without weakening it. Answers the three
questions §5.5 left unobserved until the owner approved wider scopes and a test message:

  1. Which scopes label changes and sending require (gmail.modify vs gmail.send).
  2. Whether messages.batchModify can move a message to TRASH and untrash it, or whether
     messages.trash / messages.untrash are required.
  3. Whether messages.send places a copy in SENT automatically without an explicit append.

Safety invariants:
  - Uses its own token file (~/.config/loam-mail/gmail-probe-write-token.json) so the
    read-only probe's token is never touched.
  - Only allows scopes from {gmail.readonly, gmail.modify, gmail.send}; refuses broader
    grants (such as https://mail.google.com/) and keeps no token if Google grants more.
  - HTTP allowlist permits only profile, labels, messages list/minimal get, batchModify,
    trash, untrash, send, and Google's token endpoint. Never DELETE, batchDelete, or
    label creation/deletion.
  - Label/trash probes refuse system labels, empty labels, labels with more than
    --max-label-messages (default 10) messages, or messages already in TRASH/SPAM/DRAFT,
    and always restore the message's exact original labels in a finally block.
  - Self-send only sends to the authenticated account's own profile emailAddress, never
    retries messages.send, and moves the sent test message to TRASH afterward when
    gmail.modify is held (unless --keep-sent is passed).
  - Output JSON holds counts, status codes, error reasons, and system label names only:
    no email addresses, subjects, user label names/ids, message/thread ids, or tokens.

Standard library only. Python 3.10 or later.

    # Sign in with gmail.modify + gmail.send (or --scope modify, or --scope readonly+send):
    python3 gmail_write_probe.py signin --client-file ~/.config/loam-mail/gmail-client.json
    # Probe batchModify / TRASH on a dedicated user label and self-send:
    python3 gmail_write_probe.py probe --client-file ~/.config/loam-mail/gmail-client.json \\
        --test-label loam-mail-b0-test --send-self --out gmail-write-probe.results.json

Exit codes: 0 complete, 2 usage, 4 sign-in or refresh token refused (the record says which),
5 network or an answer that could not be read, 6 written but incomplete.
"""

from __future__ import annotations

import argparse
import base64
import email.utils
import json
import os
import re
import secrets
import sys
import time
import urllib.parse
import webbrowser
from collections import Counter

import gmail_probe as base

TOOL_VERSION = 1
SCOPE_READONLY = base.SCOPE
SCOPE_MODIFY = "https://www.googleapis.com/auth/gmail.modify"
SCOPE_SEND = "https://www.googleapis.com/auth/gmail.send"
ALLOWED_SCOPES = frozenset({SCOPE_READONLY, SCOPE_MODIFY, SCOPE_SEND})
SCOPE_PRESETS = {
    "modify+send": [SCOPE_MODIFY, SCOPE_SEND],
    "modify": [SCOPE_MODIFY],
    "readonly+send": [SCOPE_READONLY, SCOPE_SEND],
}
DEFAULT_WRITE_TOKEN = os.path.join(base.DEFAULT_DIR, "gmail-probe-write-token.json")
UNITS = {
    "profile": 1,
    "labels.list": 1,
    "messages.list": 5,
    "messages.get.minimal": 5,
    "messages.batchModify": 50,
    "messages.trash": 5,
    "messages.untrash": 5,
    "messages.send": 100,
}
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
RESERVED_MESSAGE_SEGMENTS = frozenset({"batchModify", "batchDelete", "import", "send", "trash", "untrash"})
BLOCKED_ORIGINAL_LABELS = frozenset({"TRASH", "SPAM", "DRAFT"})
MAX_LABEL_MESSAGES_CAP = 50


def is_message_id(segment: str) -> bool:
    return bool(ID_RE.match(segment)) and segment not in RESERVED_MESSAGE_SEGMENTS


class WriteHttp:
    """Sends only the exact Gmail API requests the write probe needs, plus token refresh.

    Any other host, method, or endpoint (including DELETE and batchDelete) raises
    WriteRefused before reaching the transport."""

    def __init__(self, transport, token_uri: str) -> None:
        self.transport = transport
        self.token_uri = token_uri
        self.sent: list[tuple[str, str]] = []

    def _allowed(self, method: str, path: str) -> bool:
        if path == self.token_uri == base.TOKEN_URI:
            return method == "POST"
        if not path.startswith(base.API + "/"):
            return False
        rel = path[len(base.API) + 1 :]
        if method == "GET":
            if rel in ("profile", "labels", "messages"):
                return True
            if rel.startswith("messages/"):
                return is_message_id(rel[len("messages/") :])
            return False
        if method == "POST":
            if rel in ("messages/batchModify", "messages/send"):
                return True
            parts = rel.split("/")
            if len(parts) == 3 and parts[0] == "messages" and is_message_id(parts[1]):
                return parts[2] in ("trash", "untrash")
            return False
        return False

    def request(self, method: str, url: str, headers: dict | None = None, body: bytes | None = None):
        path = url.split("?", 1)[0]
        parsed = urllib.parse.urlparse(url)
        host = parsed.hostname or ""
        if parsed.scheme != "https" or host not in (base.API_HOST, urllib.parse.urlparse(base.TOKEN_URI).hostname):
            raise base.WriteRefused(f"{method} to an address the write probe does not use")
        if not self._allowed(method, path):
            raise base.WriteRefused(f"{method} to {path} is not allowed by the write probe")
        self.sent.append((method, path))
        return self.transport(method, url, headers or {}, body)


def auth_url(client: dict, redirect_uri: str, state: str, challenge: str, scopes: list[str]) -> str:
    query = urllib.parse.urlencode({
        "client_id": client["client_id"],
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "scope": " ".join(scopes),
        "state": state,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "access_type": "offline",
        "prompt": "consent",
    })
    return f"{client['auth_uri']}?{query}"


def signin(http: WriteHttp, client: dict, token_path: str, scopes: list[str], open_browser, now) -> dict:
    expected = sorted(scopes)
    if not expected or not set(expected).issubset(ALLOWED_SCOPES):
        raise base.ProbeError(2, "requested scopes are outside the write probe's allowlist")
    verifier, challenge = base.pkce_pair()
    state = secrets.token_urlsafe(24)

    def go(redirect_uri: str) -> None:
        url = auth_url(client, redirect_uri, state, challenge, expected)
        print("Opening the browser to sign in. If it does not open, visit:\n" + url, file=sys.stderr)
        open_browser(url)

    code, redirect_uri = base.receive_code(state, go)
    answer = base.token_request(
        http,
        client,
        {"code": code, "code_verifier": verifier, "redirect_uri": redirect_uri, "grant_type": "authorization_code"},
    )
    if not answer.get("refresh_token"):
        raise base.ProbeError(4, "Google issued no refresh token")
    granted = sorted(answer.get("scope", "").split())
    if granted != expected:
        raise base.ProbeError(4, f"Google granted unexpected scopes: {granted} (expected {expected})")
    issued_at = now().isoformat()
    base.write_private(token_path, {"refresh_token": answer["refresh_token"], "issued_at": issued_at, "scope": granted})
    return {"issued_at": issued_at, "scope": granted}


class WriteGmail:
    """Counted Gmail API calls for the write probe. Never retries messages.send."""

    def __init__(self, http: WriteHttp, access_token: str, sleep=time.sleep, clock=time.monotonic) -> None:
        self.http, self.access_token, self.sleep, self.clock = http, access_token, sleep, clock
        self.calls: Counter = Counter()
        self.retries: Counter = Counter()
        self.seconds = 0.0

    def _call(
        self,
        method: str,
        kind: str,
        path: str,
        query: dict | None = None,
        payload: dict | None = None,
        retry: bool = True,
    ) -> tuple[int, dict]:
        url = f"{base.API}/{path}"
        if query:
            url += "?" + urllib.parse.urlencode(query, doseq=True)
        headers = {"Authorization": f"Bearer {self.access_token}", "Accept": "application/json"}
        body = None
        if payload is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(payload).encode("utf-8")
        delay = 1.0
        attempts = 6 if retry else 1
        for attempt in range(attempts):
            start = self.clock()
            status, raw = self.http.request(method, url, headers, body)
            self.calls[kind] += 1
            self.seconds += self.clock() - start
            if status == 204:
                return status, {}
            if status == 200:
                if not raw:
                    return status, {}
                try:
                    data = json.loads(raw)
                except ValueError:
                    raise base.ProbeError(5, f"an answer from {kind} could not be read") from None
                if not isinstance(data, dict):
                    raise base.ProbeError(5, f"an answer from {kind} was not a JSON object")
                return status, data
            shape = base.error_shape(status, raw)
            limited = status in base.RETRY_STATUSES or (status == 403 and shape.get("reason") in base.RATE_REASONS)
            if not retry or not limited or attempt == attempts - 1:
                return status, shape
            self.retries[f"{status}:{shape.get('reason', '')}"] += 1
            self.sleep(delay)
            delay *= 2
        return status, shape  # not reached

    def get(self, kind: str, path: str, query: dict | None = None) -> tuple[int, dict]:
        return self._call("GET", kind, path, query=query, retry=True)

    def post(self, kind: str, path: str, payload: dict | None = None, retry: bool = True) -> tuple[int, dict]:
        return self._call("POST", kind, path, payload=payload, retry=retry)

    def units(self) -> int:
        return sum(UNITS[kind] * count for kind, count in self.calls.items())


def system_labels_only(label_ids: list[str] | set[str]) -> list[str]:
    return sorted(label for label in label_ids if label in base.SYSTEM_LABELS)


def is_scope_refusal(status: int, shape: dict) -> bool:
    if status != 403:
        return False
    reason = shape.get("reason")
    if reason in base.RATE_REASONS:
        return False
    if reason in ("insufficientPermissions", "forbidden", "accessNotConfigured"):
        return True
    return not reason and shape.get("status") == "PERMISSION_DENIED"


def is_safe_self_address(value: object) -> bool:
    if not isinstance(value, str) or "@" not in value:
        return False
    if any(ch in value for ch in "\r\n, \t"):
        return False
    local, _, domain = value.partition("@")
    return bool(local) and bool(domain) and "@" not in domain


def get_minimal_labels(gmail: WriteGmail, message_id: str) -> tuple[int, set[str] | None, dict]:
    status, body = gmail.get("messages.get.minimal", f"messages/{message_id}", {"format": "minimal"})
    if status != 200:
        return status, None, body
    return status, set(body.get("labelIds") or []), body


def restore_labels(gmail: WriteGmail, message_id: str, original: set[str]) -> dict:
    """Restores message_id to its exact original label set, untrashing first if needed."""
    record: dict = {"ended_as_started": False, "used_untrash": False, "used_batch_modify": False}
    status, current, body = get_minimal_labels(gmail, message_id)
    if status != 200 or current is None:
        record["error"] = body
        return record
    if "TRASH" in current and "TRASH" not in original:
        record["used_untrash"] = True
        untrash_status, untrash_body = gmail.post("messages.untrash", f"messages/{message_id}/untrash")
        record["untrash_http"] = untrash_status
        if untrash_status != 200:
            record["untrash_error"] = untrash_body
        status, current, body = get_minimal_labels(gmail, message_id)
        if status != 200 or current is None:
            record["error"] = body
            return record
    to_add = sorted(original - current)
    to_remove = sorted(current - original)
    if to_add or to_remove:
        record["used_batch_modify"] = True
        mod_status, mod_body = gmail.post(
            "messages.batchModify",
            "messages/batchModify",
            {"ids": [message_id], "addLabelIds": to_add, "removeLabelIds": to_remove},
        )
        record["batch_modify_http"] = mod_status
        if mod_status not in (200, 204):
            record["batch_modify_error"] = mod_body
    final_status, final_labels, final_body = get_minimal_labels(gmail, message_id)
    if final_status != 200 or final_labels is None:
        record["error"] = final_body
        return record
    record["ended_as_started"] = final_labels == original
    return record


def resolve_test_message(gmail: WriteGmail, test_label: str, message_id: str | None, max_messages: int) -> tuple[str, str, set[str]]:
    status, labels_body = gmail.get("labels.list", "labels")
    if status != 200:
        raise base.ProbeError(5, f"labels.list failed: {json.dumps(labels_body)}")
    matches = [label for label in labels_body.get("labels", []) if label.get("name") == test_label]
    if not matches:
        raise base.ProbeError(2, "no label matches --test-label")
    if len(matches) > 1:
        raise base.ProbeError(2, "multiple labels match --test-label")
    target_label = matches[0]
    label_id = target_label.get("id", "")
    if target_label.get("type") != "user" or label_id in base.SYSTEM_LABELS or not label_id:
        raise base.ProbeError(2, "--test-label must name a user label, not a system label")

    status, list_body = gmail.get(
        "messages.list",
        "messages",
        {"labelIds": label_id, "includeSpamTrash": "true", "maxResults": max_messages + 1},
    )
    if status != 200:
        raise base.ProbeError(5, f"messages.list for --test-label failed: {json.dumps(list_body)}")
    listed = [m.get("id", "") for m in list_body.get("messages", []) if m.get("id")]
    if not listed:
        raise base.ProbeError(2, "--test-label holds no messages; place one disposable test message in it")
    if list_body.get("nextPageToken") or len(listed) > max_messages:
        raise base.ProbeError(2, f"--test-label holds more than {max_messages} messages; use a dedicated test label")

    if message_id is not None:
        if message_id not in listed:
            raise base.ProbeError(2, "--message-id is not present in --test-label")
        chosen = message_id
    else:
        chosen = listed[0]
    if not is_message_id(chosen):
        raise base.ProbeError(5, "Gmail returned an unexpected message id format")

    status, original, body = get_minimal_labels(gmail, chosen)
    if status != 200 or original is None:
        raise base.ProbeError(5, f"messages.get failed for the target message: {json.dumps(body)}")
    if label_id not in original:
        raise base.ProbeError(2, "the target message does not carry --test-label")
    if original & BLOCKED_ORIGINAL_LABELS:
        raise base.ProbeError(2, "the target message is already in TRASH, SPAM or DRAFT; pick an ordinary message")
    return label_id, chosen, original


def probe_modify(gmail: WriteGmail, test_label: str, message_id: str | None, max_messages: int, out: dict) -> None:
    label_id, chosen, original = resolve_test_message(gmail, test_label, message_id, max_messages)
    had_inbox = "INBOX" in original
    result: dict = {
        "target_system_labels_before": system_labels_only(original),
        "had_inbox": had_inbox,
    }
    out["modify_probe"] = result
    try:
        # 1. Mark toggle via batchModify (add STARRED if absent, else remove STARRED).
        adding_star = "STARRED" not in original
        add_ids = ["STARRED"] if adding_star else []
        remove_ids = [] if adding_star else ["STARRED"]
        mark: dict = {"action": "add_starred" if adding_star else "remove_starred"}
        status, body = gmail.post(
            "messages.batchModify",
            "messages/batchModify",
            {"ids": [chosen], "addLabelIds": add_ids, "removeLabelIds": remove_ids},
        )
        mark["http"] = status
        if status in (200, 204):
            g_status, after, g_body = get_minimal_labels(gmail, chosen)
            if g_status == 200 and after is not None:
                mark["changed_observed"] = ("STARRED" in after) == adding_star
            else:
                mark["readback_error"] = g_body
                out["complete"] = False
            u_status, u_body = gmail.post(
                "messages.batchModify",
                "messages/batchModify",
                {"ids": [chosen], "addLabelIds": remove_ids, "removeLabelIds": add_ids},
            )
            mark["undo_http"] = u_status
            if u_status in (200, 204):
                g2_status, after_undo, g2_body = get_minimal_labels(gmail, chosen)
                if g2_status == 200 and after_undo is not None:
                    mark["restored"] = after_undo == original
                else:
                    mark["undo_readback_error"] = g2_body
                    out["complete"] = False
            else:
                mark["undo_error"] = u_body
                out["complete"] = False
        else:
            mark["error"] = body
            if not is_scope_refusal(status, body):
                out["complete"] = False
        result["batch_modify_mark"] = mark

        # 2. batchModify to TRASH (and undo via batchModify). Keep label_id attached so the
        # test message stays findable under the user's test label even if interrupted.
        trash_remove = ["INBOX"] if had_inbox else []
        bm_trash: dict = {}
        t_status, t_body = gmail.post(
            "messages.batchModify",
            "messages/batchModify",
            {"ids": [chosen], "addLabelIds": ["TRASH"], "removeLabelIds": trash_remove},
        )
        bm_trash["http"] = t_status
        moved_by_batch_modify = False
        trash_readback_ok = False
        if t_status in (200, 204):
            g_status, after_trash, g_body = get_minimal_labels(gmail, chosen)
            if g_status == 200 and after_trash is not None:
                trash_readback_ok = True
                moved_by_batch_modify = "TRASH" in after_trash
                bm_trash["in_trash_after"] = moved_by_batch_modify
                bm_trash["test_label_kept"] = label_id in after_trash
                if had_inbox:
                    bm_trash["inbox_removed"] = "INBOX" not in after_trash
                bm_trash["system_labels_after"] = system_labels_only(after_trash)
            else:
                bm_trash["readback_error"] = g_body
                out["complete"] = False
            u_status, u_body = gmail.post(
                "messages.batchModify",
                "messages/batchModify",
                {"ids": [chosen], "addLabelIds": trash_remove, "removeLabelIds": ["TRASH"]},
            )
            bm_trash["undo_http"] = u_status
            if u_status in (200, 204):
                g2_status, after_undo, g2_body = get_minimal_labels(gmail, chosen)
                if g2_status == 200 and after_undo is not None:
                    bm_trash["undo_removed_trash"] = "TRASH" not in after_undo
                    bm_trash["undo_restored_original"] = after_undo == original
                else:
                    bm_trash["undo_readback_error"] = g2_body
                    out["complete"] = False
            else:
                bm_trash["undo_error"] = u_body
                if u_status != 400:
                    out["complete"] = False
        else:
            bm_trash["error"] = t_body
            if t_status != 400 and not is_scope_refusal(t_status, t_body):
                out["complete"] = False
        result["batch_modify_to_trash"] = bm_trash

        # 3. If batchModify explicitly refused TRASH (400) or succeeded without applying TRASH,
        # probe messages.trash / messages.untrash. Never run fallback after 429/401/403/5xx.
        trash_refused_or_noop = t_status == 400 or (
            t_status in (200, 204) and trash_readback_ok and not moved_by_batch_modify
        )
        if trash_refused_or_noop:
            fb: dict = {}
            tr_status, tr_body = gmail.post("messages.trash", f"messages/{chosen}/trash")
            fb["trash_http"] = tr_status
            if tr_status == 200:
                tr_labels = set(tr_body.get("labelIds") or [])
                fb["in_trash_in_response"] = "TRASH" in tr_labels
                fb["system_labels_after_trash"] = system_labels_only(tr_labels)
                ut_status, ut_body = gmail.post("messages.untrash", f"messages/{chosen}/untrash")
                fb["untrash_http"] = ut_status
                if ut_status == 200:
                    ut_labels = set(ut_body.get("labelIds") or [])
                    fb["in_trash_after_untrash"] = "TRASH" in ut_labels
                    fb["labels_matched_original_after_untrash"] = ut_labels == original
                    fb["system_labels_after_untrash"] = system_labels_only(ut_labels)
                else:
                    fb["untrash_error"] = ut_body
                    out["complete"] = False
            else:
                fb["trash_error"] = tr_body
                if not is_scope_refusal(tr_status, tr_body):
                    out["complete"] = False
            result["trash_endpoint_fallback"] = fb
    finally:
        try:
            restore = restore_labels(gmail, chosen, original)
        except base.ProbeError as error:
            result["restore"] = {"ended_as_started": False, "error": f"exit {error.code}: {str(error)[:120]}"}
            out["complete"] = False
            out["errors"].append({"step": "modify_probe.restore", "detail": "restore failed before confirming original labels"})
            raise
        result["restore"] = restore
        if not restore["ended_as_started"]:
            out["complete"] = False
            out["errors"].append({"step": "modify_probe.restore", "detail": "message did not end with original labels"})


def build_self_message(self_address: str, now) -> str:
    msg_id = f"<loam-mail-b0-probe-{secrets.token_hex(12)}@loam-mail.local>"
    date_hdr = email.utils.format_datetime(now())
    raw = (
        f"From: {self_address}\r\n"
        f"To: {self_address}\r\n"
        f"Subject: [loam-mail B0 probe] self-send check\r\n"
        f"Date: {date_hdr}\r\n"
        f"Message-ID: {msg_id}\r\n"
        f"MIME-Version: 1.0\r\n"
        f"Content-Type: text/plain; charset=utf-8\r\n"
        f"\r\n"
        f"Automated Loam Mail step B0 write probe: verifies messages.send scope and SENT copy.\r\n"
    ).encode("utf-8")
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def probe_send(gmail: WriteGmail, self_address: str, can_modify: bool, keep_sent: bool, now, out: dict) -> None:
    encoded = build_self_message(self_address, now)
    status, body = gmail.post("messages.send", "messages/send", {"raw": encoded}, retry=False)
    result: dict = {"http": status}
    out["send_probe"] = result
    if status != 200:
        result["error"] = body
        if not is_scope_refusal(status, body):
            out["complete"] = False
        return
    send_labels = set(body.get("labelIds") or [])
    result["sent_label_in_send_response"] = "SENT" in send_labels
    result["system_labels_in_send_response"] = system_labels_only(send_labels)
    sent_id = body.get("id", "")
    if not is_message_id(sent_id):
        out["complete"] = False
        out["errors"].append({"step": "send_probe", "detail": "messages.send returned no valid id"})
        return
    g_status, got_labels, g_body = get_minimal_labels(gmail, sent_id)
    result["get_http"] = g_status
    if g_status == 200 and got_labels is not None:
        result["sent_label_in_get_response"] = "SENT" in got_labels
        result["inbox_label_in_get_response"] = "INBOX" in got_labels
        result["system_labels_in_get_response"] = system_labels_only(got_labels)
    else:
        result["get_error"] = g_body
        if g_status >= 500 or not is_scope_refusal(g_status, g_body):
            out["complete"] = False
    if keep_sent:
        result["cleanup"] = "skipped_keep_sent"
    elif not can_modify:
        result["cleanup"] = "skipped_no_modify_scope"
    else:
        tr_status, tr_body = gmail.post("messages.trash", f"messages/{sent_id}/trash")
        result["cleanup_trash_http"] = tr_status
        result["cleanup_trashed"] = tr_status == 200
        if tr_status != 200:
            result["cleanup_error"] = tr_body
            out["complete"] = False


def run(http: WriteHttp, client: dict, token: dict, args, now, sleep=time.sleep, clock=time.monotonic) -> dict:
    raw_stored_scopes = token.get("scope")
    stored_scopes = sorted(raw_stored_scopes) if isinstance(raw_stored_scopes, list) else []
    if stored_scopes and not set(stored_scopes).issubset(ALLOWED_SCOPES):
        raise base.ProbeError(4, f"stored token holds scopes outside the write probe's allowlist: {stored_scopes}")
    out: dict = {
        "tool_version": TOOL_VERSION,
        "observed_at": now().isoformat(),
        "token_scopes": stored_scopes,
        "complete": True,
        "errors": [],
    }
    access, record = base.refresh(http, client, token, now)
    out["refresh_token"] = record
    if access is None:
        out["complete"] = False
        return out
    granted_scopes = set(record.get("scope") or stored_scopes)
    if not granted_scopes or not granted_scopes.issubset(ALLOWED_SCOPES):
        raise base.ProbeError(
            4,
            f"Google returned missing or disallowed scopes: {sorted(granted_scopes)}",
        )
    gmail = WriteGmail(http, access, sleep=sleep, clock=clock)
    try:
        status, profile = gmail.get("profile", "profile")
        if status != 200:
            out["errors"].append({"step": "profile", **profile})
            out["complete"] = False
            return out
        self_address = profile.get("emailAddress")
        if args.test_label:
            probe_modify(gmail, args.test_label, args.message_id, args.max_label_messages, out)
        if args.send_self:
            if not is_safe_self_address(self_address):
                raise base.ProbeError(5, "profile returned an invalid emailAddress for self-send")
            probe_send(gmail, self_address, SCOPE_MODIFY in granted_scopes, args.keep_sent, now, out)
    except base.ProbeError as error:
        if error.code == 2:
            raise
        out["complete"] = False
        out["errors"].append({"step": "stopped", "exit": error.code, "detail": str(error)[:200]})
        out["stopped"] = error.code
    out["quota"] = {
        "units_are": "Google's published cost per method multiplied by the calls counted; not reported by Gmail",
        "calls": dict(gmail.calls),
        "units": gmail.units(),
        "seconds_in_calls": round(gmail.seconds, 2),
        "retries": dict(gmail.retries),
    }
    return out


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = parser.add_subparsers(dest="command", required=True)
    for name in ("signin", "probe"):
        one = sub.add_parser(name)
        one.add_argument("--client-file", default=base.DEFAULT_CLIENT)
        one.add_argument("--token-file", default=DEFAULT_WRITE_TOKEN)
    s_in = sub.choices["signin"]
    s_in.add_argument("--scope", choices=tuple(SCOPE_PRESETS), default="modify+send",
                      help="scope preset to request (default: modify+send)")
    s_in.add_argument("--replace", action="store_true",
                      help="sign in again over an existing write token; restarts its clock")
    pr = sub.choices["probe"]
    pr.add_argument("--out", required=True)
    pr.add_argument("--test-label", help="exact name of a dedicated user label with disposable test mail")
    pr.add_argument("--message-id", help="specific message id inside --test-label")
    pr.add_argument("--max-label-messages", type=int, default=10,
                    help=f"refuse --test-label with more than N messages (1 to {MAX_LABEL_MESSAGES_CAP})")
    pr.add_argument("--send-self", action="store_true",
                    help="send one test message strictly to the authenticated account's own address")
    pr.add_argument("--keep-sent", action="store_true",
                    help="leave the self-sent test message in place instead of moving it to TRASH")
    args = parser.parse_args(argv)
    if args.command == "probe":
        if not args.test_label and not args.send_self:
            parser.error("pass --test-label, --send-self, or both")
        if args.message_id and not args.test_label:
            parser.error("--message-id requires --test-label")
        if args.message_id and not is_message_id(args.message_id):
            parser.error("--message-id must be a Gmail message id")
        if not 1 <= args.max_label_messages <= MAX_LABEL_MESSAGES_CAP:
            parser.error(f"--max-label-messages must be 1 to {MAX_LABEL_MESSAGES_CAP}")
    return args


def main(argv: list[str] | None = None, transport=base.urllib_transport, open_browser=webbrowser.open) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    try:
        client = base.read_client(args.client_file)
        http = WriteHttp(transport, client["token_uri"])
        if args.command == "signin":
            if os.path.exists(args.token_file) and not args.replace:
                raise base.ProbeError(2, f"{args.token_file} exists; signing in again restarts the refresh "
                                         "token's clock, so pass --replace to mean it")
            base.private_folder(args.token_file)
            result = signin(http, client, args.token_file, SCOPE_PRESETS[args.scope], open_browser, base.now_utc)
            print(json.dumps(result, indent=2))
            return 0
        result = run(http, client, base.read_token(args.token_file), args, base.now_utc)
        with open(args.out, "w", encoding="utf-8") as handle:
            json.dump(result, handle, indent=2)
            handle.write("\n")
        outcome = result["refresh_token"].get("outcome")
        if outcome != "ok":
            print(f"The token endpoint refused ({outcome}); the record is written.", file=sys.stderr)
            return 4
        restore = result.get("modify_probe", {}).get("restore")
        if isinstance(restore, dict) and not restore.get("ended_as_started"):
            print(
                "WARNING: the test message could not be confirmed restored to its original labels.",
                file=sys.stderr,
            )
        if result.get("stopped"):
            print("The run stopped early; what it learned is written.", file=sys.stderr)
            return result["stopped"]
        return 0 if result["complete"] else 6
    except base.ProbeError as error:
        print(error, file=sys.stderr)
        return error.code
    except OSError as error:
        print(f"{type(error).__name__}: {error}", file=sys.stderr)
        return 5


if __name__ == "__main__":
    sys.exit(main())
