"""Offline tests for the opt-in Gmail write probe (mail step B0). No network beyond 127.0.0.1.
Run: python3 -m unittest test_gmail_write_probe -v"""

import base64
import contextlib
import hashlib
import io
import json
import os
import stat
import tempfile
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

import gmail_probe as base
import gmail_write_probe as wp

TOKEN_URI = base.TOKEN_URI
CLIENT = {
    "installed": {
        "client_id": "client-id.apps.example",
        "client_secret": "CLIENT-SECRET-XYZ",
        "auth_uri": "https://accounts.google.com/o/oauth2/auth",
        "token_uri": TOKEN_URI,
        "redirect_uris": ["http://localhost"],
    }
}
REFRESH = "REFRESH-TOKEN-SECRET"
ACCESS = "ACCESS-TOKEN-SECRET"
EMAIL = "owner@example.com"
LABEL_ID = "Label_42"
LABEL_NAME = "loam-mail-b0-test"
PRIVATE = (
    EMAIL,
    LABEL_NAME,
    LABEL_ID,
    "msg_target_1",
    "msg_sent_1",
    "thread_1",
    "self-send check",
    REFRESH,
    ACCESS,
    "CLIENT-SECRET-XYZ",
)
NOW = datetime(2026, 12, 3, 6, 0, tzinfo=timezone.utc)


class FakeWriteGoogle:
    """Fake Gmail API and OAuth token endpoint supporting write-probe operations."""

    def __init__(
        self,
        *,
        granted_scopes=None,
        refresh_scopes=None,
        messages=None,
        labels=None,
        email_address=EMAIL,
        batch_modify_refuses_trash=False,
        batch_modify_undo_trash_fails=False,
        batch_modify_status=None,
        batch_modify_error_body=None,
        fail_restore_forever=False,
        send_status=200,
        send_error_body=None,
        refuse_refresh=False,
        token_answer=None,
    ):
        self.granted_scopes = list(granted_scopes or wp.SCOPE_PRESETS["modify+send"])
        self.refresh_scopes = list(refresh_scopes) if refresh_scopes is not None else list(self.granted_scopes)
        self.email_address = email_address
        self.labels = labels if labels is not None else [
            {"id": "INBOX", "name": "INBOX", "type": "system"},
            {"id": "SENT", "name": "SENT", "type": "system"},
            {"id": "TRASH", "name": "TRASH", "type": "system"},
            {"id": "STARRED", "name": "STARRED", "type": "system"},
            {"id": LABEL_ID, "name": LABEL_NAME, "type": "user"},
        ]
        self.messages = (
            {k: set(v) for k, v in messages.items()}
            if messages is not None
            else {"msg_target_1": {"INBOX", LABEL_ID}}
        )
        self.batch_modify_refuses_trash = batch_modify_refuses_trash
        self.batch_modify_undo_trash_fails = batch_modify_undo_trash_fails
        self.batch_modify_status = batch_modify_status
        self.batch_modify_error_body = batch_modify_error_body
        self.fail_restore_forever = fail_restore_forever
        self.send_status = send_status
        self.send_error_body = send_error_body
        self.refuse_refresh = refuse_refresh
        self.token_answer = token_answer
        self.requests = []
        self.sent_raw = []
        self.batch_modify_payloads = []
        self.last_code_form = None

    def _has_scope(self, scope: str) -> bool:
        return scope in self.refresh_scopes

    def _has_read(self) -> bool:
        return self._has_scope(wp.SCOPE_READONLY) or self._has_scope(wp.SCOPE_MODIFY)

    def _has_modify(self) -> bool:
        return self._has_scope(wp.SCOPE_MODIFY)

    def _has_send(self) -> bool:
        return self._has_scope(wp.SCOPE_SEND) or self._has_scope(wp.SCOPE_MODIFY)

    def __call__(self, method, url, headers, body):
        self.requests.append((method, url, dict(headers), body))
        parsed = urllib.parse.urlparse(url)
        query = {k: v[0] for k, v in urllib.parse.parse_qs(parsed.query).items()}
        if url == TOKEN_URI:
            if self.token_answer is not None:
                return self.token_answer
            return self._token(dict(urllib.parse.parse_qsl(body.decode())))
        if headers.get("Authorization") != f"Bearer {ACCESS}":
            return 401, b'{"error":{"code":401,"status":"UNAUTHENTICATED"}}'
        path = parsed.path.split("/users/me/", 1)[1]
        if method == "GET" and path == "profile":
            if not self._has_read():
                return self._forbidden()
            return self.ok({"emailAddress": self.email_address, "messagesTotal": len(self.messages), "historyId": "100"})
        if method == "GET" and path == "labels":
            if not self._has_read():
                return self._forbidden()
            return self.ok({"labels": self.labels})
        if method == "GET" and path == "messages":
            if not self._has_read():
                return self._forbidden()
            wanted_label = query.get("labelIds")
            max_results = int(query.get("maxResults", 100))
            ids = [mid for mid, lbls in self.messages.items() if not wanted_label or wanted_label in lbls]
            page = ids[:max_results]
            answer = {"messages": [{"id": mid, "threadId": "thread_1"} for mid in page]}
            if len(ids) > max_results:
                answer["nextPageToken"] = "more"
            return self.ok(answer)
        if method == "GET" and path.startswith("messages/"):
            if not self._has_read():
                return self._forbidden()
            mid = path.split("/", 1)[1]
            if mid not in self.messages:
                return 404, b'{"error":{"code":404,"status":"NOT_FOUND","errors":[{"reason":"notFound"}]}}'
            return self.ok({"id": mid, "threadId": "thread_1", "labelIds": sorted(self.messages[mid])})
        if method == "POST" and path == "messages/batchModify":
            if not self._has_modify():
                return self._forbidden()
            data = json.loads(body)
            self.batch_modify_payloads.append(data)
            if self.batch_modify_status is not None:
                return self.batch_modify_status, (
                    self.batch_modify_error_body
                    or b'{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","errors":[{"reason":"rateLimitExceeded"}]}}'
                )
            add = set(data.get("addLabelIds") or [])
            rem = set(data.get("removeLabelIds") or [])
            if self.fail_restore_forever and "TRASH" in rem:
                return 500, b'{"error":{"code":500,"status":"INTERNAL","errors":[{"reason":"backendError"}]}}'
            if self.batch_modify_refuses_trash and "TRASH" in add:
                return 400, b'{"error":{"code":400,"status":"INVALID_ARGUMENT","errors":[{"reason":"invalidArgument"}]}}'
            if self.batch_modify_undo_trash_fails and "TRASH" in rem:
                return 400, b'{"error":{"code":400,"status":"INVALID_ARGUMENT","errors":[{"reason":"invalidArgument"}]}}'
            for mid in data.get("ids") or []:
                self.messages[mid] = (self.messages[mid] - rem) | add
            return 204, b""
        if method == "POST" and path.startswith("messages/") and path.endswith("/trash"):
            if not self._has_modify():
                return self._forbidden()
            mid = path.split("/")[1]
            self.messages[mid] = (self.messages[mid] - {"INBOX"}) | {"TRASH"}
            return self.ok({"id": mid, "threadId": "thread_1", "labelIds": sorted(self.messages[mid])})
        if method == "POST" and path.startswith("messages/") and path.endswith("/untrash"):
            if not self._has_modify():
                return self._forbidden()
            mid = path.split("/")[1]
            if self.fail_restore_forever:
                return 500, b'{"error":{"code":500,"status":"INTERNAL","errors":[{"reason":"backendError"}]}}'
            self.messages[mid] = self.messages[mid] - {"TRASH"}
            return self.ok({"id": mid, "threadId": "thread_1", "labelIds": sorted(self.messages[mid])})
        if method == "POST" and path == "messages/send":
            if not self._has_send():
                return self._forbidden()
            data = json.loads(body)
            raw_b64 = data["raw"]
            decoded = base64.urlsafe_b64decode(raw_b64 + "=" * (-len(raw_b64) % 4))
            self.sent_raw.append(decoded)
            if self.send_status != 200:
                return self.send_status, (
                    self.send_error_body
                    or b'{"error":{"code":500,"status":"INTERNAL","errors":[{"reason":"backendError"}]}}'
                )
            sent_id = f"msg_sent_{len(self.sent_raw)}"
            self.messages[sent_id] = {"SENT", "INBOX"}
            return self.ok({"id": sent_id, "threadId": "thread_1", "labelIds": ["SENT"]})
        return 404, b"{}"

    def _token(self, form):
        if form["client_secret"] != "CLIENT-SECRET-XYZ":
            return 401, b'{"error":"invalid_client"}'
        if form["grant_type"] == "refresh_token":
            if self.refuse_refresh or form["refresh_token"] != REFRESH:
                return 400, b'{"error":"invalid_grant","error_description":"Token has been expired or revoked."}'
            answer = {"access_token": ACCESS, "expires_in": 3599}
            if self.refresh_scopes:
                answer["scope"] = " ".join(self.refresh_scopes)
            return self.ok(answer)
        self.last_code_form = form
        return self.ok({"access_token": ACCESS, "refresh_token": REFRESH, "scope": " ".join(self.granted_scopes)})

    @staticmethod
    def _forbidden():
        return 403, b'{"error":{"code":403,"status":"PERMISSION_DENIED","errors":[{"reason":"insufficientPermissions"}]}}'

    @staticmethod
    def ok(data):
        return 200, json.dumps(data).encode()


class BaseFiles(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.client = os.path.join(self.folder.name, "client.json")
        self.token = os.path.join(self.folder.name, "config", "write-token.json")
        self.out = os.path.join(self.folder.name, "out.json")
        with open(self.client, "w", encoding="utf-8") as handle:
            json.dump(CLIENT, handle)

    def save_token(self, scopes=None, issued=NOW - timedelta(days=9)):
        base.write_private(
            self.token,
            {"refresh_token": REFRESH, "issued_at": issued.isoformat(), "scope": sorted(scopes or wp.SCOPE_PRESETS["modify+send"])},
        )

    def run_write_probe(self, google, *extra):
        argv = ["probe", "--client-file", self.client, "--token-file", self.token, "--out", self.out, *extra]
        args = wp.parse_args(argv)
        http = wp.WriteHttp(google, TOKEN_URI)
        token = base.read_token(self.token)
        return wp.run(http, CLIENT["installed"], token, args, lambda: NOW, sleep=lambda s: None), http


class HttpAllowlist(unittest.TestCase):
    def test_refuses_delete_batch_delete_upload_and_foreign_hosts(self):
        http = wp.WriteHttp(lambda *a: (200, b"{}"), TOKEN_URI)
        blocked = [
            ("DELETE", f"{base.API}/messages/abc123"),
            ("POST", f"{base.API}/messages/batchDelete"),
            ("PUT", f"{base.API}/messages/abc123"),
            ("PATCH", f"{base.API}/labels/Label_1"),
            ("POST", f"{base.API}/labels"),
            ("POST", f"{base.API}/drafts/send"),
            ("POST", "https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send"),
            ("GET", "https://example.test/gmail/v1/users/me/profile"),
            ("GET", "http://gmail.googleapis.com/gmail/v1/users/me/profile"),
            ("GET", f"{base.API}/messages/batchModify"),
            ("POST", f"{base.API}/messages/abc123/modify"),
            ("POST", f"{TOKEN_URI}/revoke"),
        ]
        for method, url in blocked:
            with self.assertRaises(base.WriteRefused, msg=f"{method} {url}"):
                http.request(method, url)
        self.assertEqual(http.sent, [])

    def test_spoofed_token_uri_is_refused(self):
        http = wp.WriteHttp(lambda *a: (200, b"{}"), f"{base.API}/messages/batchDelete")
        with self.assertRaises(base.WriteRefused):
            http.request("POST", f"{base.API}/messages/batchDelete")
        self.assertEqual(http.sent, [])

    def test_allows_only_expected_endpoints(self):
        http = wp.WriteHttp(lambda *a: (200, b"{}"), TOKEN_URI)
        allowed = [
            ("POST", TOKEN_URI),
            ("GET", f"{base.API}/profile"),
            ("GET", f"{base.API}/labels"),
            ("GET", f"{base.API}/messages?labelIds=Label_1"),
            ("GET", f"{base.API}/messages/abc123?format=minimal"),
            ("POST", f"{base.API}/messages/batchModify"),
            ("POST", f"{base.API}/messages/abc123/trash"),
            ("POST", f"{base.API}/messages/abc123/untrash"),
            ("POST", f"{base.API}/messages/send"),
        ]
        for method, url in allowed:
            http.request(method, url)
        self.assertEqual(len(http.sent), len(allowed))


class WriteSignIn(BaseFiles):
    def browser(self):
        def open_browser(url):
            query = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
            self.asked = query
            target = query["redirect_uri"][0]
            params = urllib.parse.urlencode({"state": query["state"][0], "code": "the-code"})
            threading.Thread(
                target=lambda: urllib.request.urlopen(f"{target}/?{params}", timeout=5).read(),
                daemon=True,
            ).start()

        return open_browser

    def test_signs_in_with_each_scope_preset(self):
        for preset, scopes in wp.SCOPE_PRESETS.items():
            if os.path.exists(self.token):
                os.remove(self.token)
            google = FakeWriteGoogle(granted_scopes=scopes)
            code = wp.main(
                ["signin", "--client-file", self.client, "--token-file", self.token, "--scope", preset],
                transport=google,
                open_browser=self.browser(),
            )
            self.assertEqual(code, 0, preset)
            token = base.read_token(self.token)
            self.assertEqual(token["scope"], sorted(scopes))
            self.assertEqual(self.asked["scope"], [" ".join(sorted(scopes))])
            self.assertEqual(stat.S_IMODE(os.stat(self.token).st_mode), 0o600)
            challenge = base64.urlsafe_b64encode(
                hashlib.sha256(google.last_code_form["code_verifier"].encode()).digest()
            ).rstrip(b"=")
            self.assertEqual(self.asked["code_challenge"], [challenge.decode()])

    def test_refuses_broader_grant_like_mail_google_com(self):
        google = FakeWriteGoogle(granted_scopes=[wp.SCOPE_MODIFY, wp.SCOPE_SEND, "https://mail.google.com/"])
        code = wp.main(
            ["signin", "--client-file", self.client, "--token-file", self.token],
            transport=google,
            open_browser=self.browser(),
        )
        self.assertEqual(code, 4)
        self.assertFalse(os.path.exists(self.token))

    def test_refuses_to_overwrite_existing_token_without_replace(self):
        self.save_token()
        code = wp.main(
            ["signin", "--client-file", self.client, "--token-file", self.token],
            transport=FakeWriteGoogle(),
            open_browser=lambda url: self.fail("opened the browser"),
        )
        self.assertEqual(code, 2)


class TargetSafety(BaseFiles):
    def test_cli_requires_at_least_one_probe(self):
        with self.assertRaises(SystemExit):
            wp.parse_args(["probe", "--out", self.out])
        with self.assertRaises(SystemExit):
            wp.parse_args(["probe", "--out", self.out, "--message-id", "msg_1", "--send-self"])
        with self.assertRaises(SystemExit):
            wp.parse_args(["probe", "--out", self.out, "--test-label", LABEL_NAME, "--message-id", "batchDelete"])

    def test_refuses_system_label_empty_label_too_many_and_already_trashed(self):
        self.save_token()
        with self.assertRaises(base.ProbeError) as ctx:
            self.run_write_probe(FakeWriteGoogle(), "--test-label", "INBOX")
        self.assertEqual(ctx.exception.code, 2)

        with self.assertRaises(base.ProbeError) as ctx:
            self.run_write_probe(FakeWriteGoogle(), "--test-label", "DoesNotExist")
        self.assertEqual(ctx.exception.code, 2)

        with self.assertRaises(base.ProbeError) as ctx:
            self.run_write_probe(FakeWriteGoogle(messages={}), "--test-label", LABEL_NAME)
        self.assertEqual(ctx.exception.code, 2)

        many = {f"msg_{i}": {LABEL_ID} for i in range(12)}
        with self.assertRaises(base.ProbeError) as ctx:
            self.run_write_probe(FakeWriteGoogle(messages=many), "--test-label", LABEL_NAME)
        self.assertEqual(ctx.exception.code, 2)

        for blocked_label in ("TRASH", "SPAM", "DRAFT"):
            with self.assertRaises(base.ProbeError) as ctx:
                self.run_write_probe(
                    FakeWriteGoogle(messages={"msg_target_1": {LABEL_ID, blocked_label}}),
                    "--test-label",
                    LABEL_NAME,
                )
            self.assertEqual(ctx.exception.code, 2)

    def test_refuses_disallowed_scope_on_refresh(self):
        self.save_token()
        google = FakeWriteGoogle(refresh_scopes=[wp.SCOPE_MODIFY, "https://mail.google.com/"])
        code = wp.main(
            ["probe", "--client-file", self.client, "--token-file", self.token, "--out", self.out, "--test-label", LABEL_NAME],
            transport=google,
        )
        self.assertEqual(code, 4)
        self.assertEqual(len(google.requests), 1)
        self.assertEqual([r for r in google.requests if r[1] != TOKEN_URI], [])
        self.assertFalse(os.path.exists(self.out))

    def test_refuses_empty_scopes_on_refresh(self):
        base.write_private(self.token, {"refresh_token": REFRESH, "issued_at": NOW.isoformat()})
        google = FakeWriteGoogle(refresh_scopes=[])
        code = wp.main(
            ["probe", "--client-file", self.client, "--token-file", self.token, "--out", self.out, "--send-self"],
            transport=google,
        )
        self.assertEqual(code, 4)
        self.assertEqual([r for r in google.requests if r[1] != TOKEN_URI], [])
        self.assertEqual(google.sent_raw, [])
        self.assertFalse(os.path.exists(self.out))

    def test_refuses_disallowed_stored_scope_before_refresh(self):
        self.save_token(scopes=[wp.SCOPE_MODIFY, "https://mail.google.com/"])
        google = FakeWriteGoogle()
        code = wp.main(
            ["probe", "--client-file", self.client, "--token-file", self.token, "--out", self.out, "--send-self"],
            transport=google,
        )
        self.assertEqual(code, 4)
        self.assertEqual(google.requests, [])
        self.assertFalse(os.path.exists(self.out))

    def test_rejects_malformed_self_address_before_send(self):
        self.save_token()
        for bad in ("owner@example.com\r\nBcc: evil@example.com", "owner@example.com, other@example.com", "bad address@x"):
            google = FakeWriteGoogle(email_address=bad)
            out, _ = self.run_write_probe(google, "--send-self")
            self.assertFalse(out["complete"], bad)
            self.assertEqual(out.get("stopped"), 5, bad)
            self.assertEqual(google.sent_raw, [], bad)
            self.assertNotIn("send_probe", out)


class ModifyAndSendProbes(BaseFiles):
    def assertNoPrivate(self, out):
        text = json.dumps(out)
        for secret in PRIVATE:
            self.assertNotIn(secret, text)

    def test_full_modify_trash_and_self_send_probe(self):
        self.save_token()
        google = FakeWriteGoogle()
        out, _ = self.run_write_probe(google, "--test-label", LABEL_NAME, "--send-self")
        self.assertTrue(out["complete"], out["errors"])
        self.assertEqual(out["refresh_token"]["age_hours"], 216.0)
        mp = out["modify_probe"]
        self.assertTrue(mp["had_inbox"])
        self.assertEqual(mp["batch_modify_mark"]["http"], 204)
        self.assertTrue(mp["batch_modify_mark"]["changed_observed"])
        self.assertTrue(mp["batch_modify_mark"]["restored"])
        self.assertEqual(mp["batch_modify_to_trash"]["http"], 204)
        self.assertTrue(mp["batch_modify_to_trash"]["in_trash_after"])
        self.assertTrue(mp["batch_modify_to_trash"]["test_label_kept"])
        self.assertTrue(mp["batch_modify_to_trash"]["inbox_removed"])
        self.assertTrue(mp["batch_modify_to_trash"]["undo_removed_trash"])
        self.assertTrue(mp["batch_modify_to_trash"]["undo_restored_original"])
        self.assertNotIn("trash_endpoint_fallback", mp)
        self.assertTrue(mp["restore"]["ended_as_started"])
        self.assertEqual(google.messages["msg_target_1"], {"INBOX", LABEL_ID})
        for payload in google.batch_modify_payloads:
            self.assertNotIn(LABEL_ID, payload.get("removeLabelIds") or [])

        sp = out["send_probe"]
        self.assertEqual(sp["http"], 200)
        self.assertTrue(sp["sent_label_in_send_response"])
        self.assertTrue(sp["sent_label_in_get_response"])
        self.assertTrue(sp["cleanup_trashed"])
        self.assertEqual(len(google.sent_raw), 1)
        self.assertIn(f"From: {EMAIL}\r\nTo: {EMAIL}\r\n".encode(), google.sent_raw[0])
        self.assertIn("TRASH", google.messages["msg_sent_1"])
        self.assertNoPrivate(out)

    def test_batch_modify_refusing_trash_falls_back_to_trash_and_untrash(self):
        self.save_token()
        google = FakeWriteGoogle(batch_modify_refuses_trash=True)
        out, _ = self.run_write_probe(google, "--test-label", LABEL_NAME)
        self.assertTrue(out["complete"], out["errors"])
        mp = out["modify_probe"]
        self.assertEqual(mp["batch_modify_to_trash"]["http"], 400)
        self.assertEqual(mp["batch_modify_to_trash"]["error"]["reason"], "invalidArgument")
        fb = mp["trash_endpoint_fallback"]
        self.assertEqual(fb["trash_http"], 200)
        self.assertTrue(fb["in_trash_in_response"])
        self.assertEqual(fb["untrash_http"], 200)
        self.assertFalse(fb["in_trash_after_untrash"])
        self.assertTrue(mp["restore"]["ended_as_started"])
        self.assertEqual(google.messages["msg_target_1"], {"INBOX", LABEL_ID})
        self.assertNoPrivate(out)

    def test_restore_uses_untrash_when_batch_modify_undo_fails(self):
        self.save_token()
        google = FakeWriteGoogle(batch_modify_undo_trash_fails=True)
        out, _ = self.run_write_probe(google, "--test-label", LABEL_NAME)
        self.assertTrue(out["complete"], out["errors"])
        mp = out["modify_probe"]
        self.assertEqual(mp["batch_modify_to_trash"]["undo_http"], 400)
        self.assertTrue(mp["restore"]["used_untrash"])
        self.assertTrue(mp["restore"]["used_batch_modify"])
        self.assertTrue(mp["restore"]["ended_as_started"])
        self.assertEqual(google.messages["msg_target_1"], {"INBOX", LABEL_ID})
        self.assertNoPrivate(out)

    def test_failed_restore_marks_run_incomplete(self):
        self.save_token()
        google = FakeWriteGoogle(fail_restore_forever=True)
        out, _ = self.run_write_probe(google, "--test-label", LABEL_NAME)
        self.assertFalse(out["complete"])
        self.assertFalse(out["modify_probe"]["restore"]["ended_as_started"])
        self.assertNoPrivate(out)

    def test_network_error_during_restore_records_failure_and_warns_stderr(self):
        self.save_token()
        google = FakeWriteGoogle()
        fail_on_restore = {"armed": False}

        def flaky(method, url, headers, body):
            if fail_on_restore["armed"]:
                raise base.ProbeError(5, "network: URLError")
            status, raw = google(method, url, headers, body)
            if method == "POST" and url.endswith("/messages/batchModify") and "TRASH" in google.messages["msg_target_1"]:
                fail_on_restore["armed"] = True
            return status, raw

        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            code = wp.main(
                ["probe", "--client-file", self.client, "--token-file", self.token, "--out", self.out, "--test-label", LABEL_NAME],
                transport=flaky,
            )
        self.assertEqual(code, 5)
        with open(self.out, encoding="utf-8") as handle:
            out = json.load(handle)
        self.assertFalse(out["complete"])
        self.assertEqual(out["stopped"], 5)
        self.assertIn("restore", out["modify_probe"])
        self.assertFalse(out["modify_probe"]["restore"]["ended_as_started"])
        self.assertTrue(any(e.get("step") == "modify_probe.restore" for e in out["errors"]))
        self.assertIn("WARNING:", stderr.getvalue())
        self.assertIn(LABEL_ID, google.messages["msg_target_1"])
        self.assertNoPrivate(out)

    def test_rate_limit_on_send_and_batch_modify_marks_incomplete_and_skips_trash_fallback(self):
        self.save_token()
        google_send = FakeWriteGoogle(
            send_status=429,
            send_error_body=b'{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","errors":[{"reason":"rateLimitExceeded"}]}}',
        )
        out_send, _ = self.run_write_probe(google_send, "--send-self")
        self.assertFalse(out_send["complete"])
        self.assertEqual(out_send["send_probe"]["http"], 429)
        self.assertEqual(out_send["quota"]["calls"]["messages.send"], 1)
        self.assertNoPrivate(out_send)

        google_bm = FakeWriteGoogle(messages={"msg_target_1": {LABEL_ID}}, batch_modify_status=429)
        out_bm, _ = self.run_write_probe(google_bm, "--test-label", LABEL_NAME)
        self.assertFalse(out_bm["complete"])
        mp = out_bm["modify_probe"]
        self.assertEqual(mp["batch_modify_mark"]["http"], 429)
        self.assertEqual(mp["batch_modify_to_trash"]["http"], 429)
        self.assertNotIn("trash_endpoint_fallback", mp)
        self.assertTrue(mp["restore"]["ended_as_started"])
        self.assertNoPrivate(out_bm)

    def test_permission_denied_without_reason_is_scope_refusal_unlike_rate_limit(self):
        self.assertTrue(wp.is_scope_refusal(403, {"http": 403, "status": "PERMISSION_DENIED"}))
        self.assertFalse(wp.is_scope_refusal(403, {"http": 403, "status": "PERMISSION_DENIED", "reason": "rateLimitExceeded"}))
        self.assertFalse(wp.is_scope_refusal(403, {"http": 403, "status": "PERMISSION_DENIED", "reason": "userRateLimitExceeded"}))

        self.save_token()
        google_perm = FakeWriteGoogle(
            send_status=403,
            send_error_body=b'{"error":{"code":403,"status":"PERMISSION_DENIED"}}',
        )
        out_perm, _ = self.run_write_probe(google_perm, "--send-self")
        self.assertTrue(out_perm["complete"])
        self.assertNoPrivate(out_perm)

        google_rate = FakeWriteGoogle(
            send_status=403,
            send_error_body=b'{"error":{"code":403,"status":"PERMISSION_DENIED","errors":[{"reason":"rateLimitExceeded"}]}}',
        )
        out_rate, _ = self.run_write_probe(google_rate, "--send-self")
        self.assertFalse(out_rate["complete"])
        self.assertNoPrivate(out_rate)

    def test_readonly_plus_send_observes_modify_403_and_send_200(self):
        scopes = wp.SCOPE_PRESETS["readonly+send"]
        self.save_token(scopes=scopes)
        google = FakeWriteGoogle(granted_scopes=scopes)
        out, _ = self.run_write_probe(google, "--test-label", LABEL_NAME, "--send-self")
        self.assertTrue(out["complete"], out["errors"])
        mp = out["modify_probe"]
        self.assertEqual(mp["batch_modify_mark"]["http"], 403)
        self.assertEqual(mp["batch_modify_to_trash"]["http"], 403)
        self.assertNotIn("trash_endpoint_fallback", mp)
        self.assertTrue(mp["restore"]["ended_as_started"])
        sp = out["send_probe"]
        self.assertEqual(sp["http"], 200)
        self.assertEqual(sp["cleanup"], "skipped_no_modify_scope")
        self.assertNoPrivate(out)

    def test_messages_send_is_never_retried(self):
        self.save_token()
        google = FakeWriteGoogle(send_status=503)
        out, _ = self.run_write_probe(google, "--send-self")
        self.assertFalse(out["complete"])
        self.assertEqual(out["send_probe"]["http"], 503)
        self.assertEqual(out["quota"]["calls"]["messages.send"], 1)
        self.assertEqual(len(google.sent_raw), 1)
        self.assertNoPrivate(out)

    def test_keep_sent_leaves_sent_message_untrashed(self):
        self.save_token()
        google = FakeWriteGoogle()
        out, _ = self.run_write_probe(google, "--send-self", "--keep-sent")
        self.assertTrue(out["complete"])
        self.assertEqual(out["send_probe"]["cleanup"], "skipped_keep_sent")
        self.assertNotIn("TRASH", google.messages["msg_sent_1"])
        self.assertNoPrivate(out)

    def test_expired_refresh_token_writes_record_and_exits_four(self):
        self.save_token()
        code = wp.main(
            ["probe", "--client-file", self.client, "--token-file", self.token, "--out", self.out, "--send-self"],
            transport=FakeWriteGoogle(refuse_refresh=True),
        )
        self.assertEqual(code, 4)
        with open(self.out, encoding="utf-8") as handle:
            out = json.load(handle)
        self.assertEqual(out["refresh_token"]["outcome"], "refused")
        self.assertFalse(out["complete"])
        self.assertNoPrivate(out)

    def test_token_outage_exits_five_and_writes_no_record(self):
        self.save_token()
        code = wp.main(
            ["probe", "--client-file", self.client, "--token-file", self.token, "--out", self.out, "--send-self"],
            transport=FakeWriteGoogle(token_answer=(503, b'{"error":"backend_error"}')),
        )
        self.assertEqual(code, 5)
        self.assertFalse(os.path.exists(self.out))


if __name__ == "__main__":
    unittest.main()
