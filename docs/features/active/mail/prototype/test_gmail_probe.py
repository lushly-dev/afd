"""Tests for the Gmail probe: whole runs against a fake Gmail API and token endpoint, and the
sign-in against a fake browser on loopback. No network beyond 127.0.0.1.
Run: python3 -m unittest test_gmail_probe -v"""

import base64
import hashlib
import json
import os
import stat
import tempfile
import threading
import unittest
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

import gmail_probe as probe

TOKEN_URI = probe.TOKEN_URI  # the fake transport answers it; nothing leaves the machine
CLIENT = {"installed": {"client_id": "client-id.apps.example", "client_secret": "CLIENT-SECRET-XYZ",
                        "auth_uri": "https://accounts.google.com/o/oauth2/auth", "token_uri": TOKEN_URI,
                        "redirect_uris": ["http://localhost"]}}
REFRESH = "REFRESH-TOKEN-SECRET"
ACCESS = "ACCESS-TOKEN-SECRET"
PRIVATE = ("ann@example.com", "Lunch on Friday", "Taxes 2019", "msg-", "thread-", REFRESH, ACCESS,
           "CLIENT-SECRET-XYZ")
NOW = datetime(2026, 11, 23, 12, 0, tzinfo=timezone.utc)


def b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def message(i: int) -> bytes:
    subject = "=?utf-8?q?Caf=C3=A9_menu?=" if i == 0 else f"Lunch on Friday {i}"
    return (f"From: Ann <ann@example.com>\r\nTo: me@example.com\r\nSubject: {subject}\r\n"
            f"X-Long: a value that\r\n continues here\r\n\r\nHello {i}\r\n").encode()


class FakeGoogle:
    """A Gmail account of a few messages, its history and the token endpoint."""

    def __init__(self, count=7, history_floor=900, refuse_refresh=False, rate_limit=0, forbid_limit=0,
                 token_answer=None, large=(), fail_after=None, *,
                 batch_trash_status=204, untrash_restores_inbox=True,
                 modify_status=None, send_status=None, send_verify_status=None,
                 restore_fail=False, initial_labels=None, extra_labels=()):
        self.messages = {f"msg-{i}": (f"thread-{i // 2}", message(i), 1000 - i) for i in range(count)}
        self.message_labels = {
            f"msg-{i}": set(initial_labels[f"msg-{i}"]) if initial_labels and f"msg-{i}" in initial_labels
            else ({"INBOX", "STARRED"} if i == 0 else {"INBOX"})
            for i in range(count)
        }
        self.extra_labels = list(extra_labels)
        self.current = 1000
        self.history_floor = history_floor
        self.refuse_refresh = refuse_refresh
        self.rate_limit = rate_limit  # 429s to answer before the first messages.get succeeds
        self.forbid_limit = forbid_limit  # 403 userRateLimitExceeded, the same way
        self.requests = []
        self.lock = threading.Lock()
        self.token_answer = token_answer  # (status, body) the token endpoint gives instead
        self.large = set(large)  # message ids a search for larger:1M finds
        self.fail_after = fail_after  # Gmail API calls answered before the network drops
        self.api_calls = 0
        self.batch_trash_status = batch_trash_status
        self.untrash_restores_inbox = untrash_restores_inbox
        self.modify_status = modify_status
        self.send_status = send_status
        self.send_verify_status = send_verify_status
        self.restore_fail = restore_fail
        self.sent_messages = {}  # id -> (raw_bytes, set[str])
        self.trashed_had_inbox = set()
        self.modify_calls = 0

    def __call__(self, method, url, headers, body):
        with self.lock:
            self.requests.append((method, url, dict(headers), body))
        parsed = urllib.parse.urlparse(url)
        query = {k: v[0] for k, v in urllib.parse.parse_qs(parsed.query).items()}
        if url == TOKEN_URI:
            if self.token_answer:
                return self.token_answer
            return self.token(dict(urllib.parse.parse_qsl(body.decode())))
        with self.lock:
            self.api_calls += 1
            if self.fail_after is not None and self.api_calls > self.fail_after:
                raise probe.ProbeError(5, "network: TimeoutError")
        if headers.get("Authorization") != f"Bearer {ACCESS}":
            return 401, b'{"error":{"code":401,"status":"UNAUTHENTICATED"}}'
        path = parsed.path.split("/users/me/", 1)[1]
        if method == "POST":
            return self.handle_post(path, body)
        if path == "profile":
            return self.ok({"emailAddress": "ann@example.com", "messagesTotal": len(self.messages),
                            "threadsTotal": 4, "historyId": str(self.current)})
        if path == "labels":
            return self.ok({"labels": [{"id": "INBOX", "name": "INBOX", "type": "system"},
                                       {"id": "SENT", "name": "SENT", "type": "system"},
                                       {"id": "Label_1", "name": "Taxes 2019", "type": "user"},
                                       *self.extra_labels]})
        if path == "messages":
            label_filter = query.get("labelIds")
            if label_filter == "SENT":
                if self.send_verify_status is not None:
                    return self.send_verify_status, self.error_json(self.send_verify_status)
                sent_list = [{"id": mid, "threadId": f"thread-{mid}"} for mid in self.sent_messages
                             if "SENT" in self.sent_messages[mid][1]]
                return self.ok({"messages": sent_list})
            ids = sorted(self.messages, key=lambda m: int(m.split("-")[1]))
            if query.get("q") == "larger:1M":
                ids = [m for m in ids if m in self.large]
            start = int(query.get("pageToken", 0))
            size = int(query["maxResults"])
            page = ids[start:start + size]
            answer = {"messages": [{"id": m, "threadId": self.messages[m][0]} for m in page]}
            if start + size < len(ids):
                answer["nextPageToken"] = str(start + size)
            return self.ok(answer)
        if path.startswith("messages/"):
            return self.get(path.split("/", 1)[1], query["format"])
        if path == "history":
            start = int(query["startHistoryId"])
            if start < self.history_floor:
                return 404, json.dumps({"error": {"code": 404, "message": "Requested entity was not found.",
                                                  "errors": [{"reason": "notFound"}], "status": "NOT_FOUND"}}).encode()
            added = [{"id": str(h), "messagesAdded": [{"message": {"id": m}}]}
                     for m, (_, _, h) in self.messages.items() if h > start]
            return self.ok({"history": added, "historyId": str(self.current)})
        return 404, b"{}"

    def handle_post(self, path, body):
        payload = json.loads(body.decode("utf-8")) if body else {}
        if path == "messages/batchModify":
            if self.modify_status is not None:
                return self.modify_status, self.error_json(self.modify_status)
            add = set(payload.get("addLabelIds") or [])
            rem = set(payload.get("removeLabelIds") or [])
            if "TRASH" in add and self.batch_trash_status not in (200, 204):
                return self.batch_trash_status, self.error_json(self.batch_trash_status)
            for mid in payload.get("ids") or []:
                labels = self.message_labels[mid]
                if "TRASH" in add and "INBOX" in labels:
                    labels.discard("INBOX")
                labels.update(add)
                labels.difference_update(rem)
            if self.batch_trash_status == 204 or "TRASH" not in add:
                return 204, b""
            return self.ok({})
        if path.startswith("messages/") and path.endswith("/modify"):
            mid = path.split("/")[1]
            self.modify_calls += 1
            if self.modify_status is not None:
                return self.modify_status, self.error_json(self.modify_status)
            if self.restore_fail and self.modify_calls >= 2:
                return 500, self.error_json(500)
            labels = self.message_labels[mid]
            labels.update(payload.get("addLabelIds") or [])
            labels.difference_update(payload.get("removeLabelIds") or [])
            return self.ok({"id": mid, "labelIds": sorted(labels)})
        if path.startswith("messages/") and path.endswith("/trash"):
            mid = path.split("/")[1]
            if self.modify_status is not None:
                return self.modify_status, self.error_json(self.modify_status)
            labels = self.message_labels[mid]
            if "INBOX" in labels:
                self.trashed_had_inbox.add(mid)
                labels.discard("INBOX")
            labels.add("TRASH")
            return self.ok({"id": mid, "labelIds": sorted(labels)})
        if path.startswith("messages/") and path.endswith("/untrash"):
            mid = path.split("/")[1]
            labels = self.message_labels[mid]
            labels.discard("TRASH")
            if self.untrash_restores_inbox and mid in self.trashed_had_inbox:
                labels.add("INBOX")
            return self.ok({"id": mid, "labelIds": sorted(labels)})
        if path == "messages/send":
            if self.send_status is not None:
                return self.send_status, self.error_json(self.send_status)
            raw_b64 = payload.get("raw", "")
            raw = base64.urlsafe_b64decode(raw_b64 + "=" * (-len(raw_b64) % 4))
            sent_id = f"sent-{len(self.sent_messages) + 1}"
            labels = {"SENT", "INBOX", "UNREAD"}
            self.sent_messages[sent_id] = (raw, labels)
            return self.ok({"id": sent_id, "threadId": f"thread-{sent_id}", "labelIds": sorted(labels)})
        return 404, b"{}"

    @staticmethod
    def error_json(status):
        if status == 403:
            return json.dumps({"error": {"code": 403, "status": "PERMISSION_DENIED",
                                         "errors": [{"reason": "insufficientPermissions"}]}}).encode()
        if status == 400:
            return json.dumps({"error": {"code": 400, "status": "INVALID_ARGUMENT",
                                         "errors": [{"reason": "invalidArgument"}]}}).encode()
        if status == 429:
            return json.dumps({"error": {"code": 429, "status": "RESOURCE_EXHAUSTED",
                                         "errors": [{"reason": "rateLimitExceeded"}]}}).encode()
        return json.dumps({"error": {"code": status, "status": "INTERNAL"}}).encode()

    def get(self, message_id, form):
        with self.lock:
            if self.rate_limit:
                self.rate_limit -= 1
                return 429, (b'{"error":{"code":429,"errors":[{"reason":"rateLimitExceeded"}],'
                             b'"status":"RESOURCE_EXHAUSTED"}}')
            if self.forbid_limit:
                self.forbid_limit -= 1
                return 403, b'{"error":{"code":403,"errors":[{"reason":"userRateLimitExceeded"}]}}'
        if message_id in self.sent_messages:
            if self.send_verify_status is not None:
                return self.send_verify_status, self.error_json(self.send_verify_status)
            _, labels = self.sent_messages[message_id]
            return self.ok({"id": message_id, "threadId": f"thread-{message_id}", "labelIds": sorted(labels)})
        if message_id not in self.messages:
            return 404, json.dumps({"error": {"code": 404, "status": "NOT_FOUND",
                                              "errors": [{"reason": "notFound"}]}}).encode()
        thread, raw, history = self.messages[message_id]
        if form == "minimal":
            return self.ok({"id": message_id, "threadId": thread, "historyId": str(history),
                            "labelIds": sorted(self.message_labels[message_id])})
        if form == "raw":
            return self.ok({"id": message_id, "threadId": thread, "historyId": str(history), "raw": b64(raw)})
        headers = []
        for line in raw.split(b"\r\n\r\n")[0].replace(b"\r\n ", b" ").split(b"\r\n"):
            name, _, value = line.decode().partition(": ")
            if value.startswith("=?utf-8?q?"):
                value = "Café menu"
            headers.append({"name": name, "value": value})
        return self.ok({"id": message_id, "historyId": str(history), "payload": {"headers": headers}})

    def token(self, form):
        if form["client_secret"] != "CLIENT-SECRET-XYZ":
            return 401, b'{"error":"invalid_client"}'
        if form["grant_type"] == "refresh_token":
            if self.refuse_refresh or form["refresh_token"] != REFRESH:
                return 400, b'{"error":"invalid_grant","error_description":"Token has been expired or revoked."}'
            return self.ok({"access_token": ACCESS, "expires_in": 3599, "scope": self.granted})
        self.last_code_form = form
        return self.ok({"access_token": ACCESS, "refresh_token": REFRESH, "scope": self.granted})

    granted = probe.SCOPE

    @staticmethod
    def ok(data):
        return 200, json.dumps(data).encode()


class Files(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.client = os.path.join(self.folder.name, "client.json")
        self.token = os.path.join(self.folder.name, "config", "token.json")
        self.out = os.path.join(self.folder.name, "out.json")
        with open(self.client, "w") as handle:
            json.dump(CLIENT, handle)

    def save_token(self, issued=NOW - timedelta(days=8)):
        probe.write_private(self.token, {"refresh_token": REFRESH, "issued_at": issued.isoformat(),
                                         "scope": [probe.SCOPE]})

    def run_probe(self, google, *extra):
        argv = ["probe", "--client-file", self.client, "--token-file", self.token, "--out", self.out,
                "--page-size", "3", *extra]
        args = probe.parse_args(argv)
        http = probe.Http(google, TOKEN_URI)
        token = probe.read_token(self.token)
        return probe.run(http, CLIENT["installed"], token, args, lambda: NOW, sleep=lambda s: None), http


class ReadOnly(unittest.TestCase):
    def test_refuses_anything_but_a_get_to_the_api(self):
        http = probe.Http(lambda *a: (200, b"{}"), TOKEN_URI)
        for method in ("POST", "PUT", "PATCH", "DELETE"):
            with self.assertRaises(probe.WriteRefused):
                http.request(method, f"{probe.API}/messages/batchModify")
        with self.assertRaises(probe.WriteRefused):
            http.request("GET", "https://example.test/other")
        with self.assertRaises(probe.WriteRefused):
            http.request("POST", f"{TOKEN_URI}/revoke")
        with self.assertRaises(probe.WriteRefused):
            http.request("POST", "https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send")
        with self.assertRaises(probe.WriteRefused):
            http.request("GET", "https://gmail.googleapis.com/upload/gmail/v1/users/me/messages")
        self.assertEqual(http.sent, [])

    def test_a_token_address_that_is_not_googles_is_never_used(self):
        http = probe.Http(lambda *a: (200, b"{}"), probe.API + "/messages/send")
        with self.assertRaises(probe.WriteRefused):
            http.request("POST", probe.API + "/messages/send")

    def test_asks_for_read_access_alone(self):
        self.assertEqual(probe.SCOPE, "https://www.googleapis.com/auth/gmail.readonly")
        url = probe.auth_url(CLIENT["installed"], "http://127.0.0.1:9", "s", "c")
        self.assertEqual(urllib.parse.parse_qs(urllib.parse.urlparse(url).query)["scope"], [probe.SCOPE])


class ClientFile(Files):
    def test_a_web_client_is_refused(self):
        with open(self.client, "w") as handle:
            json.dump({"web": CLIENT["installed"]}, handle)
        with self.assertRaises(probe.ProbeError) as caught:
            probe.read_client(self.client)
        self.assertEqual(caught.exception.code, 2)

    def test_a_client_naming_another_token_address_is_refused(self):
        for key, value in (("token_uri", "https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send"),
                           ("auth_uri", "https://accounts.example.test/auth")):
            with open(self.client, "w") as handle:
                json.dump({"installed": {**CLIENT["installed"], key: value}}, handle)
            with self.assertRaises(probe.ProbeError) as caught:
                probe.read_client(self.client)
            self.assertEqual(caught.exception.code, 2)

    def test_the_probes_own_open_folder_is_made_private(self):
        self.addCleanup(setattr, probe, "DEFAULT_DIR", probe.DEFAULT_DIR)
        probe.DEFAULT_DIR = os.path.dirname(self.token)
        os.makedirs(os.path.dirname(self.token), mode=0o755)
        os.chmod(os.path.dirname(self.token), 0o755)
        self.save_token()
        self.assertEqual(stat.S_IMODE(os.stat(os.path.dirname(self.token)).st_mode), 0o700)
        self.assertEqual(os.listdir(os.path.dirname(self.token)), ["token.json"])

    def test_a_named_folder_others_can_open_is_refused_not_changed(self):
        folder = os.path.join(self.folder.name, "shared")
        os.makedirs(folder)
        os.chmod(folder, 0o755)
        with self.assertRaises(probe.ProbeError) as caught:
            probe.write_private(os.path.join(folder, "token.json"), {})
        self.assertEqual(caught.exception.code, 2)
        self.assertEqual(stat.S_IMODE(os.stat(folder).st_mode), 0o755)
        code = probe.main(["signin", "--client-file", self.client, "--token-file", os.path.join(folder, "t.json")],
                          transport=FakeGoogle(), open_browser=lambda url: self.fail("opened the browser"))
        self.assertEqual(code, 2)

    def test_a_page_larger_than_gmails_is_refused(self):
        with self.assertRaises(SystemExit):
            probe.parse_args(["probe", "--out", "x", "--page-size", "1000"])

    def test_a_missing_client_file_is_a_usage_error(self):
        code = probe.main(["probe", "--client-file", self.client + ".no", "--token-file", self.token,
                           "--out", self.out], transport=FakeGoogle())
        self.assertEqual(code, 2)

    def test_the_token_file_is_private(self):
        self.save_token()
        self.assertEqual(stat.S_IMODE(os.stat(self.token).st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(os.path.dirname(self.token)).st_mode), 0o700)


class FullRun(Files):
    def test_counts_an_account(self):
        self.save_token()
        out, _ = self.run_probe(FakeGoogle())
        self.assertTrue(out["complete"], out["errors"])
        self.assertEqual(out["refresh_token"]["outcome"], "ok")
        self.assertEqual(out["refresh_token"]["age_hours"], 192.0)
        self.assertEqual(out["profile"], {"messages_total": 7, "threads_total": 4})
        self.assertEqual(out["labels"], {"by_type": {"system": 2, "user": 1}, "system": ["INBOX", "SENT"]})
        self.assertEqual(out["list"]["ids"], 7)
        self.assertEqual(out["list"]["pages"], 3)
        self.assertEqual(out["list"]["threads"], 4)
        self.assertTrue(out["list"]["reached_end"])
        self.assertEqual(out["fetch"]["fetched_raw"], 7)
        self.assertEqual(out["fetch"]["metadata_headers_against_raw"],
                         {"<=64KiB:same": 6, "<=64KiB:values_differ": 1})
        self.assertEqual(out["list_large"]["ids"], 0)
        self.assertEqual(out["fetch"]["sizes"], {"<=64KiB": 7})

    def test_sends_only_reads_and_token_requests(self):
        self.save_token()
        google = FakeGoogle()
        _, http = self.run_probe(google)
        methods = {(m, p.startswith(probe.API) or p == TOKEN_URI) for m, p in http.sent}
        self.assertEqual(methods, {("GET", True), ("POST", True)})
        self.assertEqual([p for m, p in http.sent if m == "POST"], [TOKEN_URI])
        self.assertEqual(len(google.requests), len(http.sent))

    def test_output_holds_nothing_private(self):
        self.save_token()
        out, _ = self.run_probe(FakeGoogle())
        text = json.dumps(out)
        for value in PRIVATE:
            self.assertNotIn(value, text)

    def test_counts_calls_and_published_units(self):
        self.save_token()
        out, _ = self.run_probe(FakeGoogle())
        calls = out["quota"]["calls"]
        self.assertEqual(calls["profile"], 1)
        self.assertEqual(calls["labels.list"], 1)
        self.assertEqual(calls["messages.list"], 4)  # three pages, and the search for large mail
        self.assertEqual(calls["messages.get.raw"], 7)
        self.assertEqual(calls["messages.get.metadata"], 7)
        self.assertEqual(calls["history.list"], 4)
        self.assertEqual(out["tool_version"], 3)
        self.assertEqual(out["quota"]["units_table_effective"], "2026-05-01")
        self.assertIn("2026-05-01", out["quota"]["units_are"])
        # 1*1 + 1*1 + 4*5 + 7*60 + 7*20 + 4*2 = 590 under the May 1, 2026 table.
        self.assertEqual(out["quota"]["units"], 590)
        self.assertEqual(
            out["quota"]["first_sync_estimate"],
            {
                "messages": 7,
                "list_units": 15,
                "raw_get_units": 420,
                "per_user_quota_units_per_minute": 6000,
                "raw_sync_minutes_at_user_quota": 0.07,
            },
        )

    def test_rate_limits_are_retried_and_counted(self):
        self.save_token()
        out, _ = self.run_probe(FakeGoogle(rate_limit=2, forbid_limit=1))
        self.assertTrue(out["complete"])
        self.assertEqual(out["fetch"]["fetched_raw"], 7)
        self.assertEqual(out["quota"]["retries"], {"429:rateLimitExceeded": 2, "403:userRateLimitExceeded": 1})

    def test_a_history_id_too_old_is_recorded(self):
        self.save_token()
        out, _ = self.run_probe(FakeGoogle(history_floor=996))
        by_start = {h["start"]: h for h in out["history"]}
        self.assertEqual(by_start["current"]["records"], 0)
        self.assertEqual(by_start["newest_sampled"]["records"], 0)
        self.assertEqual(by_start["oldest_sampled"]["error"],
                         {"http": 404, "status": "NOT_FOUND", "reason": "notFound"})
        self.assertEqual(by_start["one"]["behind_current"], 999)
        self.assertIn("error", by_start["one"])

    def test_a_history_sync_counts_what_was_added(self):
        self.save_token()
        out, _ = self.run_probe(FakeGoogle(history_floor=0))
        by_start = {h["start"]: h for h in out["history"]}
        self.assertEqual(by_start["oldest_sampled"]["messages_added"], 6)

    def test_the_sample_is_bounded(self):
        self.save_token()
        out, _ = self.run_probe(FakeGoogle(count=20), "--limit", "10", "--sample", "4", "--workers", "3")
        self.assertEqual(out["list"]["ids"], 10)
        self.assertFalse(out["list"]["reached_end"])
        self.assertEqual(out["fetch"]["fetched_raw"], 4)

    def test_an_expired_refresh_token_writes_the_record_and_exits_four(self):
        self.save_token()
        code = probe.main(["probe", "--client-file", self.client, "--token-file", self.token, "--out", self.out],
                          transport=FakeGoogle(refuse_refresh=True))
        self.assertEqual(code, 4)
        with open(self.out) as handle:
            out = json.load(handle)
        self.assertEqual(out["refresh_token"]["outcome"], "refused")
        self.assertIn("invalid_grant", out["refresh_token"]["detail"])
        self.assertFalse(out["complete"])
        self.assertNotIn(REFRESH, json.dumps(out))

    def main_probe(self, google):
        code = probe.main(["probe", "--client-file", self.client, "--token-file", self.token, "--out", self.out],
                          transport=google)
        record = None
        if os.path.exists(self.out):
            with open(self.out) as handle:
                record = json.load(handle)
        return code, record

    def test_a_token_endpoint_outage_is_not_an_expired_token(self):
        self.save_token()
        for answer in ((503, b'{"error":"backend_error"}'), (429, b"Too many"), (502, b"<html>proxy</html>"),
                       (200, b"<html>captive portal</html>"), (200, b'{"token_type":"Bearer"}')):
            if os.path.exists(self.out):
                os.remove(self.out)
            code, record = self.main_probe(FakeGoogle(token_answer=answer))
            self.assertEqual(code, 5, answer)
            self.assertIsNone(record, answer)

    def test_a_refused_client_is_told_apart_from_an_expired_token(self):
        self.save_token()
        code, record = self.main_probe(FakeGoogle(token_answer=(401, b'{"error":"invalid_client"}')))
        self.assertEqual(code, 4)
        self.assertEqual(record["refresh_token"]["outcome"], "client_refused")

    def test_a_network_failure_after_the_refresh_keeps_its_outcome(self):
        self.save_token()
        code, record = self.main_probe(FakeGoogle(fail_after=3))
        self.assertEqual(code, 5)
        self.assertEqual(record["refresh_token"]["outcome"], "ok")
        self.assertEqual(record["refresh_token"]["age_hours"] > 0, True)
        self.assertFalse(record["complete"])
        self.assertEqual(record["stopped"], 5)

    def test_an_unreadable_api_answer_stops_with_five(self):
        self.save_token()
        google = FakeGoogle()
        real = google.__call__

        def portal(method, url, headers, body):
            if "/labels" in url:
                return 200, b"<html>portal</html>"
            return real(method, url, headers, body)

        code, record = self.main_probe(portal)
        self.assertEqual(code, 5)
        self.assertIn("profile", record)

    def test_large_messages_are_sampled_by_search(self):
        self.save_token()
        out, _ = self.run_probe(FakeGoogle(large={"msg-2", "msg-5"}))
        self.assertEqual(out["list_large"]["ids"], 2)
        self.assertEqual(out["fetch_large"]["fetched_raw"], 2)

    def test_main_writes_a_complete_record(self):
        self.save_token()
        code = probe.main(["probe", "--client-file", self.client, "--token-file", self.token, "--out", self.out],
                          transport=FakeGoogle())
        self.assertEqual(code, 0)
        with open(self.out) as handle:
            self.assertTrue(json.load(handle)["complete"])

    def test_a_network_failure_exits_five(self):
        self.save_token()

        def down(*_):
            raise probe.ProbeError(5, "network: URLError")

        code = probe.main(["probe", "--client-file", self.client, "--token-file", self.token, "--out", self.out],
                          transport=down)
        self.assertEqual(code, 5)


class Shapes(unittest.TestCase):
    def test_an_error_body_that_is_not_an_object(self):
        self.assertEqual(probe.error_shape(500, b"[]"), {"http": 500})
        self.assertEqual(probe.error_shape(500, b"null"), {"http": 500})

    def test_the_header_block_ends_at_the_first_blank_line(self):
        self.assertEqual(probe.header_block(b"A: 1\nB: 2\n\nbody\r\n\r\nmore"), b"A: 1\nB: 2")


class Gaps(Files):
    def test_a_failed_listing_does_not_claim_the_end(self):
        self.save_token()
        google = FakeGoogle()
        real = google.__call__

        def broken(method, url, headers, body):
            if url.split("?")[0].endswith("/messages"):
                return 500, b'{"error":{"code":500}}'
            return real(method, url, headers, body)

        out, _ = self.run_probe(broken)
        self.assertFalse(out["list"]["reached_end"])
        self.assertFalse(out["complete"])

    def test_a_history_failure_other_than_too_old_is_a_gap(self):
        self.save_token()
        google = FakeGoogle(history_floor=0)
        real = google.__call__

        def broken(method, url, headers, body):
            if "/history" in url:
                return 403, b'{"error":{"code":403,"errors":[{"reason":"forbidden"}]}}'
            return real(method, url, headers, body)

        out, _ = self.run_probe(broken)
        self.assertFalse(out["complete"])

    def test_history_too_old_alone_keeps_the_run_complete(self):
        self.save_token()
        out, _ = self.run_probe(FakeGoogle(history_floor=996))
        self.assertTrue(out["complete"], out["errors"])


class Headers(unittest.TestCase):
    def test_folded_headers_compare_the_same(self):
        raw = b"A: one\r\nB: two\r\n  more\r\n\r\nbody"
        meta = {"payload": {"headers": [{"name": "A", "value": "one"}, {"name": "B", "value": "two more"}]}}
        self.assertEqual(probe.compare_headers(raw, meta), "same")

    def test_decoded_and_different_headers(self):
        raw = b"Subject: =?utf-8?q?x?=\r\n\r\n"
        self.assertEqual(probe.compare_headers(raw, {"payload": {"headers": [{"name": "Subject", "value": "x"}]}}),
                         "values_differ")
        self.assertEqual(probe.compare_headers(raw, {"payload": {"headers": []}}), "names_differ")


class SignIn(Files):
    def browser(self, wrong_state_first=False):
        def open_browser(url):
            query = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
            self.asked = query
            target = query["redirect_uri"][0]
            if wrong_state_first:
                try:
                    urllib.request.urlopen(f"{target}/?state=forged&code=evil", timeout=5)
                except urllib.error.HTTPError as error:
                    self.assertEqual(error.code, 400)
            params = urllib.parse.urlencode({"state": query["state"][0], "code": "the-code"})
            threading.Thread(target=lambda: urllib.request.urlopen(f"{target}/?{params}", timeout=5).read(),
                             daemon=True).start()
        return open_browser

    def test_signs_in_with_pkce_and_keeps_the_refresh_token(self):
        google = FakeGoogle()
        code = probe.main(["signin", "--client-file", self.client, "--token-file", self.token],
                          transport=google, open_browser=self.browser(wrong_state_first=True))
        self.assertEqual(code, 0)
        token = probe.read_token(self.token)
        self.assertEqual(token["refresh_token"], REFRESH)
        self.assertEqual(token["scope"], [probe.SCOPE])
        self.assertEqual(stat.S_IMODE(os.stat(self.token).st_mode), 0o600)
        form = google.last_code_form
        self.assertEqual(form["code"], "the-code")
        self.assertTrue(form["redirect_uri"].startswith("http://127.0.0.1:"))
        challenge = base64.urlsafe_b64encode(hashlib.sha256(form["code_verifier"].encode()).digest()).rstrip(b"=")
        self.assertEqual(self.asked["code_challenge"], [challenge.decode()])
        self.assertEqual(self.asked["access_type"], ["offline"])

    def test_a_broader_grant_is_refused_and_not_kept(self):
        google = FakeGoogle()
        google.granted = f"{probe.SCOPE} https://mail.google.com/"
        code = probe.main(["signin", "--client-file", self.client, "--token-file", self.token],
                          transport=google, open_browser=self.browser())
        self.assertEqual(code, 4)
        self.assertFalse(os.path.exists(self.token))

    def test_an_existing_token_is_not_replaced_unasked(self):
        self.save_token()
        code = probe.main(["signin", "--client-file", self.client, "--token-file", self.token],
                          transport=FakeGoogle(), open_browser=lambda url: self.fail("opened the browser"))
        self.assertEqual(code, 2)


class WriteAllowlist(unittest.TestCase):
    def test_label_only_allowlist_refuses_other_writes_and_ids(self):
        args = probe.parse_args(["write-probe", "--out", "x", "--message-id", "msg-1", "--label", "STARRED"])
        allowed, batch_id = probe.allowed_writes_for(args)
        self.assertIsNone(batch_id)
        http = probe.Http(lambda *a: (200, b"{}"), TOKEN_URI, allowed_writes=allowed, allowed_batch_id=batch_id)
        status, _ = http.request("POST", f"{probe.API}/messages/msg-1/modify", body=b"{}")
        self.assertEqual(status, 200)
        for method, url in (
            ("POST", f"{probe.API}/messages/msg-2/modify"),
            ("POST", f"{probe.API}/messages/batchModify"),
            ("POST", f"{probe.API}/messages/msg-1/trash"),
            ("POST", f"{probe.API}/messages/msg-1/untrash"),
            ("POST", f"{probe.API}/messages/send"),
            ("DELETE", f"{probe.API}/messages/msg-1"),
            ("POST", f"{probe.API}/messages/batchDelete"),
        ):
            with self.assertRaises(probe.WriteRefused, msg=f"{method} {url}"):
                http.request(method, url, body=b"{}")

    def test_batch_modify_guard_enforces_single_target_id(self):
        args = probe.parse_args(["write-probe", "--out", "x", "--message-id", "msg-1", "--probe-trash"])
        allowed, batch_id = probe.allowed_writes_for(args)
        http = probe.Http(lambda *a: (204, b""), TOKEN_URI, allowed_writes=allowed, allowed_batch_id=batch_id)
        status, _ = http.request("POST", f"{probe.API}/messages/batchModify",
                                 body=json.dumps({"ids": ["msg-1"], "addLabelIds": ["TRASH"]}).encode())
        self.assertEqual(status, 204)
        for bad_body in (
            b"not-json",
            json.dumps({"ids": ["msg-2"]}).encode(),
            json.dumps({"ids": ["msg-1", "msg-2"]}).encode(),
            json.dumps({"ids": []}).encode(),
            json.dumps({}).encode(),
        ):
            with self.assertRaises(probe.WriteRefused, msg=bad_body):
                http.request("POST", f"{probe.API}/messages/batchModify", body=bad_body)
        with self.assertRaises(probe.WriteRefused):
            http.request("POST", f"{probe.API}/messages/send", body=b"{}")
        with self.assertRaises(probe.WriteRefused):
            http.request("DELETE", f"{probe.API}/messages/msg-1")

    def test_send_only_allowlist_refuses_mailbox_modifications(self):
        args = probe.parse_args(["write-probe", "--out", "x", "--send-to-self"])
        allowed, batch_id = probe.allowed_writes_for(args)
        http = probe.Http(lambda *a: (200, b"{}"), TOKEN_URI, allowed_writes=allowed, allowed_batch_id=batch_id)
        status, _ = http.request("POST", f"{probe.API}/messages/send", body=b"{}")
        self.assertEqual(status, 200)
        for url in (f"{probe.API}/messages/msg-1/modify", f"{probe.API}/messages/batchModify",
                    f"{probe.API}/messages/msg-1/trash"):
            with self.assertRaises(probe.WriteRefused):
                http.request("POST", url, body=b"{}")


class WriteSignIn(Files):
    def browser(self):
        return SignIn.browser(self)

    def test_default_token_path_separates_write_scopes_from_readonly(self):
        ro = probe.parse_args(["signin"])
        wr = probe.parse_args(["signin", "--scopes", "modify,send"])
        self.assertEqual(ro.scope_urls, [probe.SCOPE])
        self.assertEqual(ro.token_file, probe.DEFAULT_TOKEN)
        self.assertEqual(wr.scope_urls, sorted([probe.SCOPE_MODIFY, probe.SCOPE_SEND]))
        self.assertEqual(wr.token_file, probe.DEFAULT_WRITE_TOKEN)
        wp = probe.parse_args(["write-probe", "--out", "x", "--send-to-self"])
        self.assertEqual(wp.token_file, probe.DEFAULT_WRITE_TOKEN)

    def test_unknown_scope_is_refused(self):
        for bad in ("mail.google.com", "full", "", "modify,all"):
            with self.assertRaises(SystemExit, msg=bad):
                probe.parse_args(["signin", "--scopes", bad])

    def test_signin_with_write_scopes_records_exact_grant(self):
        google = FakeGoogle()
        google.granted = f"{probe.SCOPE_MODIFY} {probe.SCOPE_SEND}"
        self.addCleanup(setattr, probe, "DEFAULT_DIR", probe.DEFAULT_DIR)
        probe.DEFAULT_DIR = os.path.dirname(self.token)
        code = probe.main(["signin", "--scopes", "send,modify", "--client-file", self.client,
                           "--token-file", self.token],
                          transport=google, open_browser=self.browser())
        self.assertEqual(code, 0)
        self.assertEqual(self.asked["scope"], [f"{probe.SCOPE_MODIFY} {probe.SCOPE_SEND}"])
        token = probe.read_token(self.token)
        self.assertEqual(token["scope"], [probe.SCOPE_MODIFY, probe.SCOPE_SEND])

    def test_write_signin_refuses_broader_or_partial_grant(self):
        self.addCleanup(setattr, probe, "DEFAULT_DIR", probe.DEFAULT_DIR)
        probe.DEFAULT_DIR = os.path.dirname(self.token)
        for granted in (f"{probe.SCOPE_MODIFY} {probe.SCOPE_SEND} https://mail.google.com/",
                        probe.SCOPE_MODIFY):
            google = FakeGoogle()
            google.granted = granted
            code = probe.main(["signin", "--scopes", "modify,send", "--client-file", self.client,
                               "--token-file", self.token],
                              transport=google, open_browser=self.browser())
            self.assertEqual(code, 4, granted)
            self.assertFalse(os.path.exists(self.token), granted)


class WriteProbeCli(unittest.TestCase):
    def test_invalid_write_probe_combinations_are_refused(self):
        for bad in (
            ["write-probe", "--out", "x"],
            ["write-probe", "--out", "x", "--label", "STARRED"],
            ["write-probe", "--out", "x", "--probe-trash"],
            ["write-probe", "--out", "x", "--message-id", "msg-1"],
            ["write-probe", "--out", "x", "--message-id", "../evil", "--probe-trash"],
            ["write-probe", "--out", "x", "--message-id", "a/b", "--label", "STARRED"],
            ["write-probe", "--out", "x", "--message-id", "msg-1", "--label", "   "],
        ):
            with self.assertRaises(SystemExit, msg=bad):
                probe.parse_args(bad)


class WriteProbeRun(Files):
    def save_write_token(self, scopes=None):
        scopes = [probe.SCOPE_MODIFY, probe.SCOPE_SEND] if scopes is None else scopes
        probe.write_private(self.token, {"refresh_token": REFRESH, "issued_at": NOW.isoformat(),
                                         "scope": sorted(scopes)})

    def run_write(self, google, *extra):
        argv = ["write-probe", "--client-file", self.client, "--token-file", self.token, "--out", self.out, *extra]
        args = probe.parse_args(argv)
        allowed, batch_id = probe.allowed_writes_for(args)
        http = probe.Http(google, TOKEN_URI, allowed_writes=allowed, allowed_batch_id=batch_id)
        token = probe.read_token(self.token)
        return probe.run_write_probe(http, CLIENT["installed"], token, args, lambda: NOW, sleep=lambda s: None), http

    def test_label_change_adds_and_restores_user_label(self):
        self.save_write_token()
        google = FakeGoogle()
        google.granted = f"{probe.SCOPE_MODIFY} {probe.SCOPE_SEND}"
        out, _ = self.run_write(google, "--message-id", "msg-1", "--label", "Taxes 2019")
        self.assertTrue(out["complete"], out["errors"])
        lc = out["label_change"]
        self.assertEqual(lc["label_kind"], "user")
        self.assertFalse(lc["initial_had_label"])
        self.assertTrue(lc["modify"]["ok"])
        self.assertTrue(lc["toggled_observed"])
        self.assertTrue(lc["restore"]["ok"])
        self.assertTrue(lc["ended_as_started"])
        self.assertEqual(google.message_labels["msg-1"], {"INBOX"})

    def test_label_change_removes_and_restores_present_system_label(self):
        self.save_write_token()
        google = FakeGoogle(extra_labels=({"id": "STARRED", "name": "STARRED", "type": "system"},))
        google.granted = probe.SCOPE_MODIFY
        out, _ = self.run_write(google, "--message-id", "msg-0", "--label", "STARRED")
        self.assertTrue(out["complete"], out["errors"])
        lc = out["label_change"]
        self.assertEqual(lc["label_kind"], "system")
        self.assertTrue(lc["initial_had_label"])
        self.assertTrue(lc["toggled_observed"])
        self.assertTrue(lc["ended_as_started"])
        self.assertEqual(google.message_labels["msg-0"], {"INBOX", "STARRED"})

    def test_protected_or_missing_label_refused_before_any_write(self):
        self.save_write_token()
        for label in ("INBOX", "TRASH", "SENT", "NoSuchLabel"):
            google = FakeGoogle(extra_labels=({"id": "TRASH", "name": "TRASH", "type": "system"},))
            google.granted = probe.SCOPE_MODIFY
            with self.assertRaises(probe.ProbeError) as caught:
                self.run_write(google, "--message-id", "msg-1", "--label", label)
            self.assertEqual(caught.exception.code, 2, label)
            self.assertEqual([m for m, u, _, _ in google.requests if m == "POST" and u != TOKEN_URI], [])

    def test_label_change_scope_refusal_records_403_without_restore(self):
        self.save_write_token([probe.SCOPE])
        google = FakeGoogle(modify_status=403, extra_labels=({"id": "STARRED", "name": "STARRED", "type": "system"},))
        out, http = self.run_write(google, "--message-id", "msg-1", "--label", "STARRED")
        self.assertTrue(out["complete"], out["errors"])
        self.assertTrue(out["label_change"]["scope_refused"])
        self.assertEqual(out["label_change"]["modify"]["http"], 403)
        self.assertEqual(out["label_change"]["modify"]["reason"], "insufficientPermissions")
        self.assertEqual([p for m, p in http.sent if m == "POST" and p != TOKEN_URI],
                         [f"{probe.API}/messages/msg-1/modify"])

    def test_failed_label_restore_marks_incomplete_and_skips_trash(self):
        self.save_write_token()
        google = FakeGoogle(restore_fail=True, extra_labels=({"id": "STARRED", "name": "STARRED", "type": "system"},))
        google.granted = probe.SCOPE_MODIFY
        out, _ = self.run_write(google, "--message-id", "msg-1", "--label", "STARRED", "--probe-trash")
        self.assertFalse(out["complete"])
        self.assertFalse(out["label_change"]["ended_as_started"])
        self.assertFalse(out["batch_modify_trash"]["attempted"])
        self.assertIn("skipped", out["batch_modify_trash"])

    def test_label_change_restores_after_mid_probe_network_drop(self):
        self.save_write_token()
        google = FakeGoogle(extra_labels=({"id": "STARRED", "name": "STARRED", "type": "system"},))
        google.granted = probe.SCOPE_MODIFY
        real = google.__call__
        gets = 0

        def drop_middle_get(method, url, headers, body):
            nonlocal gets
            if method == "GET" and "/messages/msg-1" in url:
                gets += 1
                if gets == 2:
                    raise probe.ProbeError(5, "network: TimeoutError")
            return real(method, url, headers, body)

        out, _ = self.run_write(drop_middle_get, "--message-id", "msg-1", "--label", "STARRED")
        self.assertFalse(out["complete"])
        self.assertEqual(out["stopped"], 5)
        self.assertTrue(out["label_change"]["restore"]["ok"])
        self.assertTrue(out["label_change"]["ended_as_started"])
        self.assertEqual(google.message_labels["msg-1"], {"INBOX"})

    def test_batch_modify_trash_scope_refusal_does_not_call_fallback_trash(self):
        self.save_write_token([probe.SCOPE])
        google = FakeGoogle(modify_status=403)
        out, http = self.run_write(google, "--message-id", "msg-1", "--probe-trash")
        self.assertTrue(out["complete"], out["errors"])
        self.assertTrue(out["batch_modify_trash"]["scope_refused"])
        self.assertEqual(out["batch_modify_trash"]["batch_modify_add_trash"]["http"], 403)
        self.assertEqual([p for m, p in http.sent if m == "POST" and p != TOKEN_URI],
                         [f"{probe.API}/messages/batchModify"])

    def test_batch_modify_trash_204_observes_inbox_strip_and_restores(self):
        self.save_write_token()
        google = FakeGoogle(initial_labels={"msg-1": {"INBOX", "Label_1"}})
        google.granted = probe.SCOPE_MODIFY
        out, _ = self.run_write(google, "--message-id", "msg-1", "--probe-trash")
        self.assertTrue(out["complete"], out["errors"])
        tr = out["batch_modify_trash"]
        self.assertEqual(tr["batch_modify_add_trash"], {"http": 204, "ok": True})
        self.assertTrue(tr["trash_observed"])
        self.assertEqual(tr["system_labels_added"], ["TRASH"])
        self.assertEqual(tr["system_labels_removed"], ["INBOX"])
        self.assertTrue(tr["user_labels_preserved"])
        self.assertEqual(tr["restore_method"], "batchModify")
        self.assertTrue(tr["ended_as_started"])
        self.assertEqual(google.message_labels["msg-1"], {"INBOX", "Label_1"})

    def test_batch_modify_trash_400_falls_back_to_trash_untrash_and_restores_labels(self):
        self.save_write_token()
        google = FakeGoogle(batch_trash_status=400, untrash_restores_inbox=False,
                            initial_labels={"msg-1": {"INBOX", "Label_1"}})
        google.granted = probe.SCOPE_MODIFY
        out, _ = self.run_write(google, "--message-id", "msg-1", "--probe-trash")
        self.assertTrue(out["complete"], out["errors"])
        tr = out["batch_modify_trash"]
        self.assertFalse(tr["batch_modify_add_trash"]["ok"])
        self.assertEqual(tr["batch_modify_add_trash"]["http"], 400)
        self.assertTrue(tr["fallback_trash_endpoint"]["ok"])
        self.assertTrue(tr["trash_observed"])
        self.assertFalse(tr["untrash_restored_labels_automatically"])
        self.assertEqual(tr["restore_method"], "untrash+modify")
        self.assertTrue(tr["ended_as_started"])
        self.assertEqual(google.message_labels["msg-1"], {"INBOX", "Label_1"})

    def test_trash_refuses_message_already_in_protected_folder_before_any_mutation(self):
        self.save_write_token()
        for folder in ("TRASH", "SPAM", "SENT", "DRAFT"):
            google = FakeGoogle(initial_labels={"msg-1": {folder}},
                                extra_labels=({"id": "STARRED", "name": "STARRED", "type": "system"},))
            google.granted = probe.SCOPE_MODIFY
            with self.assertRaises(probe.ProbeError) as caught:
                self.run_write(google, "--message-id", "msg-1", "--label", "STARRED", "--probe-trash")
            self.assertEqual(caught.exception.code, 2, folder)
            self.assertEqual([m for m, u, _, _ in google.requests if m == "POST" and u != TOKEN_URI], [])

    def test_send_to_self_verifies_sent_copy_without_append(self):
        self.save_write_token()
        google = FakeGoogle()
        google.granted = f"{probe.SCOPE_MODIFY} {probe.SCOPE_SEND}"
        out, _ = self.run_write(google, "--send-to-self")
        self.assertTrue(out["complete"], out["errors"])
        sd = out["send"]
        self.assertTrue(sd["send"]["ok"])
        self.assertTrue(sd["returned_id"])
        self.assertTrue(sd["sent_in_response"])
        self.assertTrue(sd["in_sent_after_get"])
        self.assertTrue(sd["listed_in_sent"])
        self.assertTrue(sd["sent_copy_without_append"])
        self.assertEqual(len(google.sent_messages), 1)
        raw, _ = next(iter(google.sent_messages.values()))
        self.assertIn(b"From: ann@example.com\r\nTo: ann@example.com\r\n", raw)

    def test_send_is_never_retried_on_transient_error(self):
        self.save_write_token()
        for status in (429, 500, 503):
            google = FakeGoogle(send_status=status)
            google.granted = f"{probe.SCOPE} {probe.SCOPE_SEND}"
            out, _ = self.run_write(google, "--send-to-self")
            self.assertFalse(out["complete"], status)
            self.assertEqual(out["quota"]["calls"]["messages.send"], 1, status)
            self.assertEqual(out["quota"]["retries"], {}, status)

    def test_send_scope_refusal_records_403_cleanly(self):
        self.save_write_token([probe.SCOPE])
        google = FakeGoogle(send_status=403)
        out, _ = self.run_write(google, "--send-to-self")
        self.assertTrue(out["complete"], out["errors"])
        self.assertTrue(out["send"]["scope_refused"])
        self.assertEqual(out["send"]["send"]["http"], 403)

    def test_send_with_unreadable_verify_still_records_send_response(self):
        self.save_write_token([probe.SCOPE, probe.SCOPE_SEND])
        google = FakeGoogle(send_verify_status=403)
        google.granted = f"{probe.SCOPE} {probe.SCOPE_SEND}"
        out, _ = self.run_write(google, "--send-to-self")
        self.assertTrue(out["complete"], out["errors"])
        self.assertTrue(out["send"]["sent_in_response"])
        self.assertIsNone(out["send"]["in_sent_after_get"])
        self.assertIsNone(out["send"]["listed_in_sent"])
        self.assertIsNone(out["send"]["sent_copy_without_append"])

    def test_combined_write_probe_main_writes_private_free_record(self):
        self.save_write_token()
        google = FakeGoogle(initial_labels={"msg-1": {"INBOX"}})
        google.granted = f"{probe.SCOPE_MODIFY} {probe.SCOPE_SEND}"
        code = probe.main(["write-probe", "--client-file", self.client, "--token-file", self.token,
                           "--out", self.out, "--message-id", "msg-1", "--label", "Taxes 2019",
                           "--probe-trash", "--send-to-self"], transport=google)
        self.assertEqual(code, 0)
        with open(self.out, encoding="utf-8") as handle:
            out = json.load(handle)
        self.assertTrue(out["complete"], out["errors"])
        self.assertEqual(out["mode"], "write_probe")
        self.assertEqual(out["tool_version"], 3)
        self.assertEqual(out["quota"]["units_table_effective"], "2026-05-01")
        calls = out["quota"]["calls"]
        # 1 labels.list (1) + 6 minimal gets (120) + 2 modify (10) + 2 batchModify (100)
        # + 1 profile (1) + 1 send (100) + 1 list (5) = 337 under the May 1, 2026 table.
        self.assertEqual(calls["messages.get.minimal"], 6)
        self.assertEqual(out["quota"]["units"], 337)
        self.assertEqual(out["quota"]["units"], probe.units_for_calls(calls))
        text = json.dumps(out)
        for secret in (*PRIVATE, "Label_1", "sent-1", "b0-probe-"):
            self.assertNotIn(secret, text)

    def test_forward_drop_and_500_still_restore_label_and_trash(self):
        # Blocker regression (finding #1): forward mutation applied on Gmail then dropped or 500.
        self.save_write_token()
        for kind, flag in (("modify", ("--label", "STARRED")), ("batchModify", ("--probe-trash",))):
            for mode in ("drop", "500"):
                google = FakeGoogle(initial_labels={"msg-1": {"INBOX"}},
                                    extra_labels=({"id": "STARRED", "name": "STARRED", "type": "system"},))
                google.granted = probe.SCOPE_MODIFY
                real = google.__call__
                seen_forward = False

                def fault(method, url, headers, body, _kind=kind, _mode=mode, _real=real):
                    nonlocal seen_forward
                    is_target = (method == "POST"
                                 and ((_kind == "modify" and url.endswith("/messages/msg-1/modify"))
                                      or (_kind == "batchModify" and url.endswith("/messages/batchModify"))))
                    if is_target:
                        payload = json.loads(body.decode("utf-8")) if body else {}
                        is_forward = (("STARRED" in (payload.get("addLabelIds") or []))
                                      if _kind == "modify"
                                      else ("TRASH" in (payload.get("addLabelIds") or [])))
                        if is_forward:
                            if not seen_forward:
                                seen_forward = True
                                _real(method, url, headers, body)  # Gmail applied before failing
                            if _mode == "drop":
                                raise probe.ProbeError(5, "network: TimeoutError")
                            return 500, FakeGoogle.error_json(500)
                    return _real(method, url, headers, body)

                out, _ = self.run_write(fault, "--message-id", "msg-1", *flag)
                self.assertFalse(out["complete"], (kind, mode))
                self.assertEqual(google.message_labels["msg-1"], {"INBOX"}, (kind, mode))
                key = "label_change" if kind == "modify" else "batch_modify_trash"
                self.assertTrue(out[key]["ended_as_started"], (kind, mode))
                if mode == "drop":
                    self.assertEqual(out["stopped"], 5)

        # If restore itself raises a network error, ended_as_started is explicitly False.
        google = FakeGoogle(initial_labels={"msg-1": {"INBOX"}})
        google.granted = probe.SCOPE_MODIFY
        real = google.__call__
        posts = 0

        def drop_both(method, url, headers, body):
            nonlocal posts
            if method == "POST" and url.endswith("/messages/batchModify"):
                posts += 1
                if posts == 1:
                    real(method, url, headers, body)
                raise probe.ProbeError(5, "network: TimeoutError")
            return real(method, url, headers, body)

        out, _ = self.run_write(drop_both, "--message-id", "msg-1", "--probe-trash")
        self.assertFalse(out["complete"])
        self.assertFalse(out["batch_modify_trash"]["ended_as_started"])
        self.assertIn("restore_error", out["batch_modify_trash"])

    def test_403_rate_limit_is_not_misclassified_as_scope_refusal(self):
        # Regression (findings #2 / #7): 403 rateLimitExceeded is an error, never scope_refused.
        self.save_write_token()
        google = FakeGoogle()
        google.granted = f"{probe.SCOPE_MODIFY} {probe.SCOPE_SEND}"
        real = google.__call__
        rate_403 = b'{"error":{"code":403,"status":"PERMISSION_DENIED","errors":[{"reason":"rateLimitExceeded"}]}}'

        def rate_limit_send(method, url, headers, body):
            if method == "POST" and url.endswith("/messages/send"):
                return 403, rate_403
            return real(method, url, headers, body)

        out, _ = self.run_write(rate_limit_send, "--send-to-self")
        self.assertFalse(out["complete"])
        self.assertNotIn("scope_refused", out["send"])
        self.assertEqual(out["send"]["send"]["reason"], "rateLimitExceeded")
        self.assertTrue(any(e["step"] == "send.messages_send" for e in out["errors"]))

        def rate_limit_modify(method, url, headers, body):
            if method == "POST" and url.endswith("/messages/msg-1/modify"):
                return 403, rate_403
            return real(method, url, headers, body)

        google2 = FakeGoogle(extra_labels=({"id": "STARRED", "name": "STARRED", "type": "system"},))
        google2.granted = probe.SCOPE_MODIFY
        real = google2.__call__
        out2, _ = self.run_write(rate_limit_modify, "--message-id", "msg-1", "--label", "STARRED")
        self.assertFalse(out2["complete"])
        self.assertNotIn("scope_refused", out2["label_change"])
        self.assertTrue(any(e["step"] == "label_change.modify" for e in out2["errors"]))

    def test_after_get_failure_marks_run_incomplete(self):
        # Blocker regression (finding #8): non-200 on post-mutation after_get must fail complete.
        self.save_write_token()
        for flag, key in ((("--label", "STARRED"), "label_change"), (("--probe-trash",), "batch_modify_trash")):
            google = FakeGoogle(initial_labels={"msg-1": {"INBOX"}},
                                extra_labels=({"id": "STARRED", "name": "STARRED", "type": "system"},))
            google.granted = probe.SCOPE_MODIFY
            real = google.__call__
            gets = 0

            def fail_second_get(method, url, headers, body, _real=real):
                nonlocal gets
                if method == "GET" and "/messages/msg-1" in url:
                    gets += 1
                    if 2 <= gets <= 7:  # persistent 500 across all 6 retry attempts of after_get
                        return 500, FakeGoogle.error_json(500)
                return _real(method, url, headers, body)

            out, _ = self.run_write(fail_second_get, "--message-id", "msg-1", *flag)
            self.assertFalse(out["complete"], key)
            self.assertTrue(any(e["step"] == f"{key}.after_get" for e in out["errors"]), key)
            self.assertTrue(out[key]["ended_as_started"], key)
            self.assertEqual(google.message_labels["msg-1"], {"INBOX"}, key)

    def test_label_restore_recovers_side_effect_dropped_label(self):
        # Regression (finding #3): adding a CATEGORY_* label drops another category; restore_exact puts it back.
        self.save_write_token()
        google = FakeGoogle(
            initial_labels={"msg-1": {"INBOX", "CATEGORY_PERSONAL"}},
            extra_labels=({"id": "CATEGORY_UPDATES", "name": "CATEGORY_UPDATES", "type": "system"},),
        )
        google.granted = probe.SCOPE_MODIFY
        real = google.__call__

        def category_swap(method, url, headers, body):
            if method == "POST" and url.endswith("/messages/msg-1/modify"):
                payload = json.loads(body.decode("utf-8"))
                if "CATEGORY_UPDATES" in (payload.get("addLabelIds") or []):
                    google.message_labels["msg-1"].discard("CATEGORY_PERSONAL")
            return real(method, url, headers, body)

        out, _ = self.run_write(category_swap, "--message-id", "msg-1", "--label", "CATEGORY_UPDATES")
        self.assertTrue(out["complete"], out["errors"])
        self.assertTrue(out["label_change"]["restore_exact"]["ok"])
        self.assertTrue(out["label_change"]["ended_as_started"])
        self.assertEqual(google.message_labels["msg-1"], {"INBOX", "CATEGORY_PERSONAL"})

    def test_batch_modify_remove_trash_error_and_silent_noop_fall_back_to_untrash(self):
        # Regression (findings #4 / #9 / #11): restore batchModify failing or silently leaving TRASH.
        self.save_write_token()
        for mode in ("500", "silent_noop"):
            google = FakeGoogle(untrash_restores_inbox=False, initial_labels={"msg-1": {"INBOX", "Label_1"}})
            google.granted = probe.SCOPE_MODIFY
            real = google.__call__

            def break_remove(method, url, headers, body, _mode=mode, _real=real):
                if method == "POST" and url.endswith("/messages/batchModify"):
                    payload = json.loads(body.decode("utf-8"))
                    if "TRASH" in (payload.get("removeLabelIds") or []):
                        return (500, FakeGoogle.error_json(500)) if _mode == "500" else (204, b"")
                return _real(method, url, headers, body)

            out, _ = self.run_write(break_remove, "--message-id", "msg-1", "--probe-trash")
            self.assertTrue(out["complete"], (mode, out["errors"]))
            tr = out["batch_modify_trash"]
            self.assertTrue(tr["fallback_untrash"]["ok"], mode)
            self.assertTrue(tr["restore_labels_modify"]["ok"], mode)
            expected_method = "untrash+modify" if mode == "500" else "batchModify->untrash+modify"
            self.assertEqual(tr["restore_method"], expected_method, mode)
            self.assertTrue(tr["ended_as_started"], mode)
            self.assertEqual(google.message_labels["msg-1"], {"INBOX", "Label_1"}, mode)

    def test_batch_modify_trash_restores_after_mid_probe_network_drop(self):
        # Regression (finding #11): after_get drop triggers batchModify restore with sorted(initial).
        self.save_write_token()
        google = FakeGoogle(initial_labels={"msg-1": {"INBOX", "Label_1"}})
        google.granted = probe.SCOPE_MODIFY
        real = google.__call__
        gets = 0

        def drop_after_get(method, url, headers, body):
            nonlocal gets
            if method == "GET" and "/messages/msg-1" in url:
                gets += 1
                if gets == 2:
                    raise probe.ProbeError(5, "network: TimeoutError")
            return real(method, url, headers, body)

        out, _ = self.run_write(drop_after_get, "--message-id", "msg-1", "--probe-trash")
        self.assertFalse(out["complete"])
        self.assertEqual(out["stopped"], 5)
        self.assertTrue(out["batch_modify_trash"]["ended_as_started"])
        self.assertEqual(google.message_labels["msg-1"], {"INBOX", "Label_1"})

    def test_batch_modify_400_fallback_trash_403_and_500(self):
        # Regression (finding #4): 400 on batchModify followed by 403 or 500 on messages.trash.
        self.save_write_token()
        for t_status in (403, 500):
            google = FakeGoogle(batch_trash_status=400, initial_labels={"msg-1": {"INBOX"}})
            google.granted = probe.SCOPE_MODIFY
            real = google.__call__

            def fail_trash(method, url, headers, body, _status=t_status, _real=real):
                if method == "POST" and url.endswith("/messages/msg-1/trash"):
                    return _status, FakeGoogle.error_json(_status)
                return _real(method, url, headers, body)

            out, _ = self.run_write(fail_trash, "--message-id", "msg-1", "--probe-trash")
            tr = out["batch_modify_trash"]
            self.assertEqual(tr["fallback_trash_endpoint"]["http"], t_status)
            if t_status == 403:
                self.assertTrue(out["complete"])
                self.assertTrue(tr["scope_refused"])
                self.assertTrue(tr["ended_as_started"])
            else:
                self.assertFalse(out["complete"])
                self.assertTrue(tr["ended_as_started"])

    def test_preflight_initial_get_failure_populates_all_requested_steps(self):
        # Regression (findings #4 / #10): missing message records initial_get failure and skips trash.
        self.save_write_token()
        google = FakeGoogle(extra_labels=({"id": "STARRED", "name": "STARRED", "type": "system"},))
        google.granted = probe.SCOPE_MODIFY
        out, _ = self.run_write(google, "--message-id", "msg-999", "--label", "STARRED", "--probe-trash")
        self.assertFalse(out["complete"])
        self.assertEqual(out["label_change"]["initial_get"]["http"], 404)
        self.assertEqual(out["batch_modify_trash"], {"attempted": False, "skipped": "preflight failed"})


class QuotaTable(unittest.TestCase):
    """Offline checks against Google's May 1, 2026 quota table and committed probe fixtures."""

    FIXTURE_DIR = os.path.dirname(os.path.abspath(__file__))

    def load_fixture(self, name: str) -> dict:
        with open(os.path.join(self.FIXTURE_DIR, name), encoding="utf-8") as handle:
            return json.load(handle)

    def test_published_table_matches_may_2026_costs(self):
        self.assertEqual(probe.QUOTA_TABLE_EFFECTIVE, "2026-05-01")
        self.assertEqual(probe.PER_USER_UNITS_PER_MINUTE, 6000)
        self.assertEqual(
            probe.UNITS,
            {
                "profile": 1,
                "labels.list": 1,
                "messages.list": 5,
                "messages.get.raw": 60,
                "messages.get.metadata": 20,
                "messages.get.minimal": 20,
                "history.list": 2,
                "messages.modify": 5,
                "messages.batchModify": 50,
                "messages.trash": 20,
                "messages.untrash": 5,
                "messages.send": 100,
            },
        )

    def test_offline_fixtures_compare_legacy_and_current_costs(self):
        legacy_units_table = {
            **probe.UNITS,
            "messages.get.raw": 5,
            "messages.get.metadata": 5,
            "messages.get.minimal": 5,
        }
        expected = [
            ("gmail-probe.results.json", 2327, 18387, (18247, 185, 91235, 1_094_820, 182.5)),
            ("gmail-write-probe.results.json", 247, 337, None),
            ("gmail-probe-production.results.json", 2377, 18417, (15116, 155, 75580, 906_960, 151.19)),
        ]
        for filename, legacy_units, current_units, sync in expected:
            fixture = self.load_fixture(filename)
            calls = fixture["quota"]["calls"]
            self.assertEqual(fixture["quota"]["units"], legacy_units, filename)
            self.assertEqual(probe.units_for_calls(calls, legacy_units_table), legacy_units, filename)
            self.assertEqual(probe.units_for_calls(calls), current_units, filename)
            if sync is not None:
                messages, list_units, legacy_raw, current_raw, floor_min = sync
                recorded = fixture["quota"]["first_sync_estimate"]
                self.assertEqual(recorded, {"messages": messages, "list_units": list_units, "raw_get_units": legacy_raw})
                self.assertEqual(
                    probe.first_sync_estimate(messages),
                    {
                        "messages": messages,
                        "list_units": list_units,
                        "raw_get_units": current_raw,
                        "per_user_quota_units_per_minute": 6000,
                        "raw_sync_minutes_at_user_quota": floor_min,
                    },
                    filename,
                )

    def test_first_sync_estimate_and_rate_limit_backoff_billing(self):
        # Probe rate-limit backoff doubles from 1s across 5 retries (31s total) and bills retried calls.
        sleeps: list[float] = []
        gmail = probe.Gmail(probe.Http(FakeGoogle(count=1, rate_limit=5), TOKEN_URI), ACCESS, sleep=sleeps.append)
        status, _ = gmail.get("messages.get.raw", "messages/msg-0", {"format": "raw"})
        self.assertEqual(status, 200)
        self.assertEqual(sleeps, [1.0, 2.0, 4.0, 8.0, 16.0])
        self.assertEqual(gmail.calls["messages.get.raw"], 6)
        self.assertEqual(gmail.retries, {"429:rateLimitExceeded": 5})
        self.assertEqual(gmail.units(), 6 * 60)

        # Edge cases on first_sync_estimate.
        self.assertEqual(
            probe.first_sync_estimate(0),
            {
                "messages": 0,
                "list_units": 0,
                "raw_get_units": 0,
                "per_user_quota_units_per_minute": 6000,
                "raw_sync_minutes_at_user_quota": 0.0,
            },
        )
        with self.assertRaises(ValueError):
            probe.first_sync_estimate(-1)
        with self.assertRaises(ValueError):
            probe.first_sync_estimate(1, page_size=0)


if __name__ == "__main__":
    unittest.main()
