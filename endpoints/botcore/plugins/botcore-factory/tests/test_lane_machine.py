"""Tests for Loam OS machine-mode lane orchestration (M1 step 11, lushly-dev/afd#2923).

Covers adapter config validation, step translation, HttpLoamOsHost loopback discovery and
pre-token challenge, lane-start capacity and toolchain checks, every row of the proposal's
answer table, repeated checkout-failed guard, restart adoption, coverage-in-machine, and
real git + scripts/verify-record-check.mjs two-part hook-free push integration tests.
"""

from __future__ import annotations

import dataclasses
import hashlib
import http.server
import json
import shutil
import stat
import subprocess
import sys
import threading
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from conftest import example_repository

from botcore_factory import lane_process, loam_os
from botcore_factory.adapter import MAX_MACHINE_TIMEOUT_SECONDS, FactoryConfig
from botcore_factory.cells import drop
from botcore_factory.events import lane_resume, open_events, view
from botcore_factory.lane import step
from botcore_factory.real_world import CliGit, OsProcesses, make_runner
from botcore_factory.runtime import Refusal
from botcore_factory.world import HostCallResult, WorldError

REPO_ROOT = Path(__file__).resolve().parents[5]


def _sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


class FakeLoamOsHost:
    """In-memory scripted Loam OS host implementing :class:`LoamOsHost`."""

    def __init__(self, tmp_path: Path) -> None:
        self.tmp_path = tmp_path
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.destroyed: list[tuple[str, str | None, bool]] = []
        self.stopped: list[tuple[str, str | None]] = []
        self.status_data: dict[str, Any] = {
            "runtime": {"reachable": True},
            "capacity": {"machines": {"active": 0, "max": 2}},
            "repositories": [{"name": "example", "image": "afd-dev"}],
            "images": [
                {
                    "name": "afd-dev",
                    "toolchain": {"node": "26.1.0", "pnpm": "10.32.1"},
                }
            ],
        }
        self.status_error: HostCallResult | Exception | None = None
        self.create_queue: list[HostCallResult | Exception] = []
        self.destroy_queue: list[HostCallResult | Exception] = []
        self.start_queue: list[HostCallResult | Exception] = []
        self.stop_queue: list[HostCallResult | Exception] = []
        self.run_outcomes: dict[str, list[HostCallResult | Exception]] = {}
        self.default_run_state = "passed"
        self.machines: dict[str, dict[str, Any]] = {}
        self.runs: dict[str, dict[str, Any]] = {}
        self.foreign_runs: dict[str, list[str]] = {}
        self.extra_runs_total: dict[str, int] = {}
        self.machine_usage: dict[str, dict[str, float | int | None]] = {}
        #: ``machine.limits.memoryGb`` machine-get reports; None leaves ``limits`` out.
        self.machine_memory_limit: float | None = None
        self.log_lines: dict[str, list[str]] = {}
        self.log_outcomes: dict[str, list[HostCallResult | Exception]] = {}
        self._mseq = 0
        self._rseq = 0

    def _record_file(self, run_id: str, head: str, base: str, tree: str) -> tuple[str, str]:
        rec = self.tmp_path / f"{run_id}-verify-record.json"
        rec.write_text(
            json.dumps(
                {
                    "schema": 1,
                    "check": "check (ci.yml)",
                    "head": head,
                    "base": base,
                    "tree": tree,
                    "results": [{"name": "check (ci.yml)", "ok": True}],
                    "finishedAt": "2030-01-01T00:00:00Z",
                }
            ),
            encoding="utf-8",
        )
        return str(rec), _sha256_file(rec)

    def host_status(self) -> HostCallResult:
        self.calls.append(("host-status", {}))
        if isinstance(self.status_error, Exception):
            raise self.status_error
        if isinstance(self.status_error, HostCallResult):
            return self.status_error
        return HostCallResult(success=True, data=dict(self.status_data))

    def machine_create(
        self,
        *,
        repository: str,
        branch: str,
        image: str | None = None,
        size: str | None = None,
        ttl_minutes: int | None = None,
        checkpoint: str | None = None,
    ) -> HostCallResult:
        self.calls.append(
            (
                "machine-create",
                {
                    "repository": repository,
                    "for": branch,
                    "image": image,
                    "size": size,
                    "ttlMinutes": ttl_minutes,
                    "checkpoint": checkpoint,
                },
            )
        )
        if self.create_queue:
            nxt = self.create_queue.pop(0)
            if isinstance(nxt, Exception):
                raise nxt
            return nxt
        self._mseq += 1
        mid = f"mach-{self._mseq}"
        self.machines[mid] = {
            "id": mid,
            "repository": repository,
            "for": branch,
            "state": "ready",
            "runs": [],
        }
        return HostCallResult(success=True, data={"created": True, "machine": {"id": mid}})

    def machine_get(self, machine_id: str) -> HostCallResult:
        """Matches ``endpoints/loam-os/src/machines.rs:753-777``: runs/runsTotal/usage nested."""
        self.calls.append(("machine-get", {"id": machine_id}))
        mach = self.machines.get(machine_id)
        if mach is None:
            return HostCallResult(success=False, error_code="NOT_FOUND", error_message="missing")
        runs = [{"id": r, "state": "passed"} for r in mach["runs"]]
        for fid in self.foreign_runs.get(machine_id, []):
            runs.append({"id": fid, "state": "passed"})
        total = len(runs) + self.extra_runs_total.get(machine_id, 0)
        machine_view = {
            **mach,
            **(
                {"limits": {"cpus": 4, "memoryGb": self.machine_memory_limit, "diskGb": 40}}
                if self.machine_memory_limit is not None
                else {}
            ),
            "runs": runs,
            "runsTotal": total,
            "usage": self.machine_usage.get(
                machine_id,
                {"diskGb": 1.2, "peakMemoryGb": 2.75, "peakAnonGb": 1.5, "oomKills": 0},
            ),
        }
        return HostCallResult(success=True, data={"machine": machine_view})

    def machine_list(
        self,
        *,
        repository: str | None = None,
        branch: str | None = None,
        state: str | None = None,
    ) -> HostCallResult:
        self.calls.append(
            ("machine-list", {"repository": repository, "for": branch, "state": state})
        )
        items = [
            dict(m)
            for m in self.machines.values()
            if (repository is None or m.get("repository") == repository)
            and (branch is None or m.get("for") == branch)
        ]
        return HostCallResult(success=True, data={"machines": items})

    def machine_destroy(
        self, machine_id: str, *, reason: str | None = None, force: bool = False
    ) -> HostCallResult:
        self.calls.append(("machine-destroy", {"id": machine_id, "reason": reason, "force": force}))
        if self.destroy_queue:
            nxt = self.destroy_queue.pop(0)
            if isinstance(nxt, Exception):
                raise nxt
            return nxt
        self.destroyed.append((machine_id, reason, force))
        self.machines.pop(machine_id, None)
        return HostCallResult(success=True, data={"destroyed": True})

    def run_start(
        self,
        *,
        machine: str,
        head: str,
        base: str,
        steps: Sequence[dict[str, Any]],
        outputs: Sequence[dict[str, str]] = (),
    ) -> HostCallResult:
        self.calls.append(
            (
                "run-start",
                {
                    "machine": machine,
                    "head": head,
                    "base": base,
                    "steps": list(steps),
                    "outputs": list(outputs),
                },
            )
        )
        if self.start_queue:
            nxt = self.start_queue.pop(0)
            if isinstance(nxt, Exception):
                raise nxt
            return nxt
        self._rseq += 1
        rid = f"run-{self._rseq}"
        if machine in self.machines:
            self.machines[machine]["runs"].append(rid)
        tree = f"tree-{head}"
        out_entries: list[dict[str, Any]] = []
        for out in outputs:
            if out.get("name") == loam_os.VERIFY_RECORD_OUTPUT:
                loc, digest = self._record_file(rid, head, base, tree)
                out_entries.append(
                    {
                        "name": loam_os.VERIFY_RECORD_OUTPUT,
                        "path": out.get("path", ".git/afd-verify-record.json"),
                        "trust": "content",
                        "location": {"kind": "file", "path": loc},
                        "sha256": digest,
                    }
                )
        self.runs[rid] = {
            "id": rid,
            "machine": machine,
            "head": head,
            "base": base,
            "tree": tree,
            "state": self.default_run_state,
            "ended": True,
            "outputs": out_entries,
            "log": {
                "trust": "content",
                "bytes": 24,
                "location": {"kind": "file", "path": f"/loam/logs/{rid}.log"},
                "tail": [f"{rid} log line"],
            },
        }
        return HostCallResult(success=True, data={"run": {"id": rid, "state": "running"}})

    def run_get(self, run_id: str) -> HostCallResult:
        self.calls.append(("run-get", {"id": run_id}))
        queued = self.run_outcomes.get(run_id) or self.run_outcomes.get("*")
        if queued:
            nxt = queued.pop(0)
            if isinstance(nxt, Exception):
                raise nxt
            return nxt
        run = self.runs.get(run_id)
        if run is None:
            return HostCallResult(success=False, error_code="NOT_FOUND", error_message="no run")
        return HostCallResult(success=True, data={"run": dict(run)})

    def run_stop(self, run_id: str, *, reason: str | None = None) -> HostCallResult:
        self.calls.append(("run-stop", {"id": run_id, "reason": reason}))
        run = self.runs.get(run_id)
        if self.stop_queue:
            nxt = self.stop_queue.pop(0)
            if isinstance(nxt, Exception):
                raise nxt
            if nxt.success and run is not None:
                run["state"] = "cancelled"
                run["ended"] = True
                run_data = nxt.data.get("run")
                if isinstance(run_data, dict) and run_data.get("stopUnconfirmed") is True:
                    run["stopUnconfirmed"] = True
            return nxt
        self.stopped.append((run_id, reason))
        if run is not None:
            run["state"] = "cancelled"
            run["ended"] = True
        return HostCallResult(
            success=True,
            data={"stopped": True, **({"run": dict(run)} if run is not None else {})},
        )

    def run_log(
        self,
        run_id: str,
        *,
        step: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> HostCallResult:
        self.calls.append(("run-log", {"id": run_id, "step": step, "cursor": cursor}))
        queued = self.log_outcomes.get(run_id)
        if queued:
            nxt = queued.pop(0)
            if isinstance(nxt, Exception):
                raise nxt
            return nxt
        # Pages by line, as runs.rs pages by byte position: at most ``limit`` lines (200 when
        # none is given), and a ``nextCursor`` while more of the log follows.
        lines = self.log_lines.get(run_id, [f"{run_id} failed"])
        start = int(cursor) if cursor is not None else 0
        end = start + (limit or 200)
        data: dict[str, Any] = {"lines": lines[start:end]}
        if end < len(lines):
            data["nextCursor"] = str(end)
        return HostCallResult(success=True, data=data)


def _advance_clock(run, seconds: int) -> None:
    raw = run.world_data().get("now", "2030-01-01T00:00:00Z")
    dt = datetime.fromisoformat(raw.replace("Z", "+00:00")) + timedelta(seconds=seconds)
    run.change_world(now=dt.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"))


def _machine_factory(run, host: FakeLoamOsHost, *, target: Path | None = None, **config_overrides):
    factory = run.factory(target=target)
    defaults: dict[str, Any] = {
        "validate_in": "machine",
        "machine_repository": "example",
    }
    if isinstance(host, CheckpointHost):
        defaults["machine_checkpoints"] = True
    defaults.update(config_overrides)
    factory.config = factory.config.model_copy(update=defaults)
    factory.world = dataclasses.replace(factory.world, loam_os=host)
    return factory


def _step_machine(run, host: FakeLoamOsHost, *, advance: int = 0, **config_overrides) -> list[str]:
    if advance:
        _advance_clock(run, advance)
    return step(_machine_factory(run, host, **config_overrides))


# ---------------------------------------------------------------------------
# 1. Config & step translation
# ---------------------------------------------------------------------------


def test_factory_config_machine_fields_validate():
    cfg = FactoryConfig(
        validate_in="machine",
        machine_url="http://127.0.0.1:7420/mcp",
        machine_step_timeouts={"install": 1800, "validate": MAX_MACHINE_TIMEOUT_SECONDS},
        machine_step_policies={"install": "registries", "validate": "none"},
    )
    assert cfg.validate_in == "machine"
    assert cfg.machine_step_timeouts["validate"] == 21600

    with pytest.raises(ValueError, match="loopback"):
        FactoryConfig(machine_url="http://192.168.1.10:7420/mcp")
    with pytest.raises(ValueError, match="21600"):
        FactoryConfig(machine_step_timeouts={"validate": 21601})
    with pytest.raises(ValueError, match="relative"):
        FactoryConfig(machine_verify_record="/etc/passwd")
    with pytest.raises(ValueError, match="relative"):
        FactoryConfig(machine_verify_record="../escape.json")
    with pytest.raises(ValueError, match="machine_verify_record must be set"):
        FactoryConfig(validate_in="machine", machine_verify_record=None)


def test_translate_steps_drops_host_path_and_cargo_dir_and_sets_policies():
    cfg = FactoryConfig(
        validate_in="machine",
        machine_step_policies={"custom": "registries"},
        machine_step_timeouts={"validate": 14400},
    )
    raw = [
        {
            "label": "install",
            "args": ["pnpm", "install"],
            "timeout": 900,
            "path": ["/Users/me/.fnm/node-26/bin"],
            "env": {"CARGO_TARGET_DIR": "/tmp/slot-1", "CI": "1"},
        },
        {
            "label": "validate",
            "args": ["pnpm", "verify"],
            "path": ["/Users/me/.fnm/node-26/bin"],
            "env": {"CARGO_TARGET_DIR": "/tmp/slot-1"},
        },
        {"label": "custom", "args": ["echo", "ok"]},
    ]
    translated = loam_os.translate_steps(raw, cfg)
    assert translated == [
        {
            "label": "install",
            "args": ["pnpm", "install"],
            "network": "registries",
            "timeoutSeconds": 900,
            "env": {"CI": "1"},
        },
        {
            "label": "validate",
            "args": ["pnpm", "verify"],
            "network": "none",
            "timeoutSeconds": 14400,
        },
        {
            "label": "custom",
            "args": ["echo", "ok"],
            "network": "registries",
            "timeoutSeconds": MAX_MACHINE_TIMEOUT_SECONDS,
        },
    ]
    with pytest.raises(WorldError, match="No Loam OS network policy"):
        loam_os.translate_steps([{"label": "unknown-step", "args": ["true"]}], cfg)


def test_translate_steps_passes_a_configured_pass_line_to_its_step_only():
    # lushly-dev/afd#3475: the host takes a validate step's exit 0 for a pass only when it
    # printed verify's summary, so the lane names that line for the step.
    cfg = FactoryConfig(
        validate_in="machine",
        machine_step_pass_lines={"validate": "[verify] summary"},
    )
    translated = loam_os.translate_steps(
        [
            {"label": "install", "args": ["pnpm", "install"]},
            {"label": "validate", "args": ["pnpm", "verify"]},
        ],
        cfg,
    )
    assert "passLine" not in translated[0]
    assert translated[1]["passLine"] == "[verify] summary"


@pytest.mark.parametrize("line", ["", "   ", "a\nb", "x" * 201])
def test_a_pass_line_that_is_empty_multi_line_or_too_long_is_refused(line):
    with pytest.raises(ValueError, match="machine_step_pass_lines"):
        FactoryConfig(machine_step_pass_lines={"validate": line})


# ---------------------------------------------------------------------------
# 2. HttpLoamOsHost loopback discovery & pre-token challenge
# ---------------------------------------------------------------------------


def _acquire_exclusive_lock(lock_path: Path):
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    handle = lock_path.open("wb")
    if sys.platform == "win32":
        import msvcrt

        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl

        fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    return handle


def test_http_loam_os_host_enforces_lock_and_pre_token_challenge(tmp_path: Path):
    token = "secret-loopback-token-123"
    ws = tmp_path / "loam-os"
    (ws / "state" / "keys").mkdir(parents=True)
    (ws / "state" / "keys" / "http.token").write_text(token, encoding="utf-8")
    (ws / "state" / "loamos").mkdir(parents=True)

    # Without lock held, discovery refuses.
    (ws / "state" / "loamos" / "server.json").write_text(
        json.dumps({"v": 1, "address": "127.0.0.1:9", "path": "/mcp"}), encoding="utf-8"
    )
    with pytest.raises(WorldError, match="host.lock"):
        loam_os.discover_endpoint(ws)

    # Local HTTP server testing 401 enforcement, Connection: close refusal, bad proof,
    # HTTPException wrapping, and valid proof + JSON / multi-event SSE.
    state: dict[str, Any] = {
        "status": 401,
        "bad_proof": True,
        "close_after_challenge": False,
        "bad_http_line": False,
        "saw_auth": False,
        "sse": False,
    }

    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            return

        def do_GET(self) -> None:
            if state["bad_http_line"]:
                self.wfile.write(b"NOT_HTTP\r\n\r\n")
                self.close_connection = True
                return
            nonce = self.headers.get(loam_os.CHALLENGE_HEADER, "")
            host_ip, host_port = self.server.server_address[:2]
            proof = (
                "0" * 64
                if state["bad_proof"]
                else loam_os.loopback_challenge_proof(token, nonce, str(host_ip), int(host_port))
            )
            body = b'{"error":"unauthorized"}'
            self.send_response(state["status"])
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            if state["close_after_challenge"]:
                self.send_header("Connection", "close")
                self.close_connection = True
            self.send_header(loam_os.CHALLENGE_PROOF_HEADER, proof)
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self) -> None:
            if self.headers.get("Authorization") == f"Bearer {token}":
                state["saw_auth"] = True
            length = int(self.headers.get("Content-Length", "0"))
            req = json.loads(self.rfile.read(length))
            assert req["params"]["arguments"]["command"] == "host-status"
            rpc = {
                "jsonrpc": "2.0",
                "id": 1,
                "result": {
                    "structuredContent": {
                        "success": True,
                        "data": {"capacity": {"machines": {"max": 3}}},
                    }
                },
            }
            if state["sse"]:
                # Include a leading notification and trailing ping to verify SSE scanning.
                notice = {"jsonrpc": "2.0", "method": "notifications/message", "params": {}}
                payload = (
                    f"event: message\ndata: {json.dumps(notice)}\n\n"
                    f"event: message\ndata: {json.dumps(rpc)}\n\n"
                    f"event: ping\ndata: keepalive\n\n"
                ).encode()
                ctype = "text/event-stream"
            else:
                payload = json.dumps(rpc).encode()
                ctype = "application/json"
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    lock_handle = _acquire_exclusive_lock(ws / "state" / "loamos" / "host.lock")
    try:
        (ws / "state" / "loamos" / "server.json").write_text(
            json.dumps({"v": 1, "address": f"127.0.0.1:{port}", "path": "/mcp"}),
            encoding="utf-8",
        )
        client = loam_os.HttpLoamOsHost(ws)
        with pytest.raises(WorldError, match="pre-token loopback challenge"):
            client.host_status()
        assert state["saw_auth"] is False  # Token was NEVER sent to an unverified peer!

        # Non-401 challenge status must be refused without sending Authorization.
        state["bad_proof"] = False
        state["status"] = 200
        with pytest.raises(WorldError, match="instead of 401"):
            client.host_status()
        assert state["saw_auth"] is False

        # Connection: close after challenge must be refused (no silent TCP reconnect!).
        state["status"] = 401
        state["close_after_challenge"] = True
        with pytest.raises(WorldError, match="closed connection after challenge"):
            client.host_status()
        assert state["saw_auth"] is False

        # Malformed HTTP status line (http.client.BadStatusLine) wraps cleanly into WorldError.
        state["close_after_challenge"] = False
        state["bad_http_line"] = True
        with pytest.raises(WorldError, match="could not be reached"):
            client.host_status()
        assert state["saw_auth"] is False

        # Valid 401 + HMAC proof over keep-alive socket succeeds.
        state["bad_http_line"] = False
        res = client.host_status()
        assert res.success and res.data["capacity"]["machines"]["max"] == 3
        assert state["saw_auth"] is True

        # Multi-event SSE stream with trailing non-JSON-RPC line still finds the result.
        state["sse"] = True
        res_sse = client.host_status()
        assert res_sse.success and res_sse.data["capacity"]["machines"]["max"] == 3
    finally:
        server.shutdown()
        server.server_close()
        lock_handle.close()


# ---------------------------------------------------------------------------
# 3. lane-start capacity & toolchain_mismatches
# ---------------------------------------------------------------------------


def test_lane_start_refuses_low_capacity_and_toolchain_mismatch(make_run, tmp_path: Path):
    run = make_run("running")
    # Never mutate the session-scoped example_repo fixture: copy into tmp_path.
    repo = example_repository(tmp_path / "repo")
    (repo / ".nvmrc").write_text("26\n", encoding="utf-8")
    (repo / "package.json").write_text(
        json.dumps({"packageManager": "pnpm@10.32.1", "engines": {"node": ">=26.0.0"}}),
        encoding="utf-8",
    )
    host = FakeLoamOsHost(tmp_path)

    # lane.slots defaults to 1, so max=1 (< 1+1) must refuse HOST_CAPACITY_TOO_LOW.
    host.status_data["capacity"]["machines"]["max"] = 1
    with pytest.raises(Refusal) as exc:
        lane_process.require_toolchains(
            _machine_factory(run, host, target=repo), "lane-start again"
        )
    assert exc.value.code == "HOST_CAPACITY_TOO_LOW"

    # max=2 passes capacity; now mismatch pnpm version -> TOOLCHAIN_MISMATCH.
    host.status_data["capacity"]["machines"]["max"] = 2
    host.status_data["images"][0]["toolchain"]["pnpm"] = "9.0.0"
    mismatches = lane_process.toolchain_mismatches(_machine_factory(run, host, target=repo))
    assert any("pnpm ==10.32.1" in m for m in mismatches)
    with pytest.raises(Refusal) as exc2:
        lane_process.require_toolchains(
            _machine_factory(run, host, target=repo), "lane-start again"
        )
    assert exc2.value.code == "TOOLCHAIN_MISMATCH"

    # Digit-containing alias like lts/v20 must be flagged as an alias via world.nvmrc_version.
    alias_problems = loam_os.machine_toolchain_mismatches(
        host.status_data, "example", nvmrc="lts/v20", package_pins={}
    )
    assert any("an alias" in m for m in alias_problems)

    # Fixing toolchain passes cleanly.
    host.status_data["images"][0]["toolchain"]["pnpm"] = "10.32.1"
    assert lane_process.toolchain_mismatches(_machine_factory(run, host, target=repo)) == []
    lane_process.require_toolchains(_machine_factory(run, host, target=repo), "lane-start again")


def test_branch_changing_nvmrc_or_package_pins_ejects_in_machine_mode(make_run, tmp_path: Path):
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    run.change_world(
        outcomes={
            "changed": {"feat/export-csv": [".nvmrc"]},
            "files": {"feat/export-csv": {".nvmrc": "22\n"}},
        }
    )
    _step_machine(run, host)
    ev = next(e for e in run.state()["events"] if e["type"] == "ejected")
    assert ev["reason"] == "node-missing" and ev["branch"] == "feat/export-csv"


# ---------------------------------------------------------------------------
# 4. Full happy path, slower polling beat, hook-free push, destroy on land
# ---------------------------------------------------------------------------


def test_machine_happy_path_polls_on_slower_beat_pushes_hook_free_and_destroys(
    make_run, tmp_path: Path
):
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    actions = _step_machine(run, host)
    assert any("validating feat/export-csv" in a and "mach-1" in a for a in actions)
    entry = run.state()["queue"][0]
    assert entry["state"] == "validating"
    assert entry["machineId"] == "mach-1" and entry["machineRun"] == "run-1"

    # Advancing only 5 s (< 15 s slower poll cadence) must not poll run-get yet.
    _step_machine(run, host, advance=5)
    assert not any(name == "run-get" for name, _ in host.calls)
    assert run.state()["queue"][0]["state"] == "validating"

    # Advancing another 10 s (total 15 s) polls run-get -> validated -> hook-free push -> PR.
    actions2 = _step_machine(run, host, advance=10)
    assert any("validated feat/export-csv in machine (run-1)" in a for a in actions2)
    assert any("opened PR 600 for feat/export-csv" in a for a in actions2)
    assert any(p["branch"] == "feat/export-csv" for p in run.world_data()["pushedNoVerify"])
    # Machine is destroyed as push frees the slot (never holding 2 machines on 1 slot).
    assert ("mach-1", "pushed", True) in host.destroyed
    # Validated record carries clean logPath (from {"kind":"file","path":...}) and the machine's
    # memory: the cgroup peak, the demand beside the page cache, and the kills at the limit.
    validated = next(r for r in run.store.read_records() if r["kind"] == "validated")
    assert validated["logPath"] == "/loam/logs/run-1.log"
    assert validated["peakMemoryGb"] == 2.75
    assert validated["peakAnonGb"] == 1.5
    assert validated["oomKills"] == 0

    # Next step merges PR 600 cleanly.
    actions3 = _step_machine(run, host, advance=15)
    assert any("merged feat/export-csv (PR 600)" in a for a in actions3)


def test_a_pass_whose_final_stop_was_not_confirmed_is_validated_again_in_a_new_machine(
    make_run, tmp_path: Path
):
    # lushly-dev/afd#4276: Loam OS copies no output once a run's final stop is not confirmed, so
    # the pass has no verify record to push with. The lane destroys the held machine (Loam OS
    # releases the hold only once the container is gone) and validates the branch again.
    run = make_run("running")
    _single_branch(run)
    host = FakeLoamOsHost(tmp_path)
    _step_machine(run, host)
    host.runs["run-1"].update(
        {
            "stopUnconfirmed": True,
            "outputs": [{"name": loam_os.VERIFY_RECORD_OUTPUT, "omitted": "not-collected"}],
        }
    )
    actions = _step_machine(run, host, advance=15)
    assert any("rerun feat/export-csv (stop-unconfirmed)" in a for a in actions)
    assert not [r for r in run.store.read_records() if r["kind"] == "validated"]
    [rerun] = [r for r in run.store.read_records() if r["kind"] == "rerun"]
    assert rerun["reason"] == "stop-unconfirmed"
    assert ("mach-1", "stop-unconfirmed", True) in host.destroyed
    # Released: nothing for the operator, no pause, no ejection, and no log read for a pass
    # that cannot be pushed.
    assert not [e for e in run.state()["events"] if e["type"] in ("machine-held", "ejected")]
    assert not run.state()["lane"].get("paused")
    assert not [name for name, _ in host.calls if name == "run-log"]
    # It is validated again at once, in a new machine.
    entry = run.state()["queue"][0]
    assert (entry["state"], entry["machineId"]) == ("validating", "mach-2")
    assert [args["machine"] for name, args in host.calls if name == "run-start"] == [
        "mach-1",
        "mach-2",
    ]

    # A second such pass for the same head and base is the host failing it again, which pauses
    # the lane.
    host.runs["run-2"]["stopUnconfirmed"] = True
    _step_machine(run, host, advance=15)
    lane = run.state()["lane"]
    assert lane.get("paused") and "host fault repeated 2 times" in lane["pauseReason"]
    assert ("mach-2", "stop-unconfirmed", True) in host.destroyed
    assert not [r for r in run.store.read_records() if r["kind"] == "validated"]


@pytest.mark.parametrize(
    ("destroy", "how"),
    [
        # Loam OS keeps the machine held when it cannot confirm the container gone.
        (
            HostCallResult(
                success=True,
                data={"destroyed": False, "changed": False},
                warnings=("CONTAINER_UNOWNED",),
            ),
            "could not confirm its container gone",
        ),
        (WorldError("loam-os host unreachable"), "machine-destroy call failed"),
        (
            HostCallResult(
                success=False,
                error_code="RUNTIME_UNAVAILABLE",
                error_message="the container runtime did not answer",
            ),
            "machine-destroy call failed (RUNTIME_UNAVAILABLE",
        ),
    ],
)
def test_a_held_machine_the_lanes_destroy_cannot_release_pauses_the_lane_and_is_named(
    make_run, tmp_path: Path, destroy: HostCallResult | Exception, how: str
):
    run = make_run("running")
    _single_branch(run)
    host = FakeLoamOsHost(tmp_path)
    _step_machine(run, host)
    host.runs["run-1"]["stopUnconfirmed"] = True
    host.destroy_queue.append(destroy)
    _step_machine(run, host, advance=15)
    # As the foreman reads it (lane-status, lane-wait).
    [event] = [view(e) for e in open_events(run.state()) if e["type"] == "machine-held"]
    assert (event["branch"], event["machineId"], event["machineRun"]) == (
        "feat/export-csv",
        "mach-1",
        "run-1",
    )
    assert how in event["detail"] and "machine-destroy" in event["detail"]
    # Loam OS gives a branch one machine, so the branch cannot validate again until the operator
    # releases this one: the lane pauses, naming it, instead of meeting it on the rerun.
    lane = run.state()["lane"]
    assert lane.get("paused") and "mach-1" in lane["pauseReason"]
    assert how in lane["pauseReason"]
    [rerun] = [r for r in run.store.read_records() if r["kind"] == "rerun"]
    assert rerun["reason"] == "stop-unconfirmed"
    [entry] = run.state()["queue"]
    assert entry["state"] == "queued" and "machineId" not in entry
    # Nothing else started: the paused step validates nothing in the held machine's place.
    assert len([c for c in host.calls if c[0] == "run-start"]) == 1
    # Not a host fault: the pause already brings the operator in.
    assert "hostFaultCount" not in entry

    # The operator releases the machine and resumes: the branch validates in a new machine.
    host.machines.pop("mach-1", None)
    lane_resume(_machine_factory(run, host), "released mach-1")
    _step_machine(run, host, advance=15)
    assert not run.state()["lane"].get("paused")
    [entry] = run.state()["queue"]
    assert entry["state"] == "validating" and entry["machineId"] == "mach-2"
    assert len([c for c in host.calls if c[0] == "run-start"]) == 2


# ---------------------------------------------------------------------------
# 5. Proposal answer table + repeated checkout-failed guard + scenario 17
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("run_patch", "expected_cause"),
    [
        ({"state": "failed", "fault": "branch", "failed": "validate"}, "final-failed"),
        ({"state": "timed-out", "fault": "branch", "failed": "validate"}, "final-failed"),
        (
            {"state": "over-limit", "limit": "disk", "fault": "branch", "failed": "validate"},
            "final-failed",
        ),
        ({"state": "failed", "fault": "branch", "failed": "install"}, "entry-invalid"),
    ],
)
def test_answer_table_branch_failures_eject_with_run_id_and_destroy_machine(
    make_run, tmp_path: Path, run_patch: dict[str, Any], expected_cause: str
):
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    _step_machine(run, host)
    host.runs["run-1"].update(run_patch)
    _step_machine(run, host, advance=15)
    ev = next(e for e in run.state()["events"] if e["type"] == "ejected")
    assert ev["reason"] == expected_cause
    assert ev["machineRun"] == "run-1"
    assert ("mach-1", f"ejected:{expected_cause}", True) in host.destroyed


def test_answer_table_host_disk_full_and_install_timeout_pause_without_ejection(
    make_run, tmp_path: Path
):
    # over-limit disk with fault: host -> requeue + lane-error, 0 ejections
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    _step_machine(run, host)
    host.runs["run-1"].update(
        {"state": "over-limit", "limit": "disk", "fault": "host", "reason": "host-disk-full"}
    )
    _step_machine(run, host, advance=15)
    assert run.state()["lane"]["paused"] is True
    assert not any(e["type"] == "ejected" for e in run.state()["events"])
    assert run.state()["queue"][0]["state"] == "queued"
    assert ("mach-1", "host-disk-full", True) in host.destroyed

    # install timed-out -> requeue + lane-error, 0 ejections
    run2 = make_run("running")
    host2 = FakeLoamOsHost(tmp_path)
    _step_machine(run2, host2, install=["pnpm", "install"])
    host2.runs["run-1"].update(
        {
            "state": "timed-out",
            "fault": "branch",
            "failed": "install",
            "steps": [{"label": "install", "timedOut": True}],
        }
    )
    _step_machine(run2, host2, advance=15, install=["pnpm", "install"])
    assert run2.state()["lane"]["paused"] is True
    assert not any(e["type"] == "ejected" for e in run2.state()["events"])


def test_a_memory_stop_holds_the_branch_once_then_ejects_on_repeat(make_run, tmp_path: Path):
    """lushly-dev/afd#4524: a run the host stopped at the machine's memory limit may be the lane
    size's limit, not the branch's fault: the first stop holds it and pauses the lane, naming the
    limit and the demand; a second at the same head ejects it as over its limit, even when main
    moved while the lane was paused."""
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    _step_machine(run, host)
    host.machine_usage["mach-1"] = {
        "diskGb": 30.0,
        "peakMemoryGb": 17.18,
        "peakAnonGb": 15.9,
        "oomKills": 1,
    }
    stop = {
        "state": "over-limit",
        "limit": "memory",
        "fault": "branch",
        "failed": "validate",
        "reason": "the kernel killed a process at the machine's memory limit of 16 GB",
    }
    host.runs["run-1"].update(stop)
    _step_machine(run, host, advance=15)
    lane = run.state()["lane"]
    assert lane["paused"] is True
    assert "memory limit of 16 GB" in lane["pauseReason"]
    assert "15.9 GB besides the page cache" in lane["pauseReason"]
    assert "lane-resume" in lane["pauseReason"]
    assert not any(e["type"] == "ejected" for e in run.state()["events"])
    entry = run.state()["queue"][0]
    assert entry["state"] == "queued" and entry["memoryStopCount"] == 1
    assert ("mach-1", "memory", True) in host.destroyed
    rerun = next(r for r in run.store.read_records() if r["kind"] == "rerun")
    assert rerun["reason"] == "memory"
    # The held stop's demand reaches the records, not only the pause text.
    assert rerun["peakAnonGb"] == 15.9 and rerun["oomKills"] == 1

    # Main moves while the lane is paused; resumed at the same size, the same head stops for
    # memory again: it is the branch's, whatever the base.
    run.change_world(main={"head": "main-1"})
    lane_resume(_machine_factory(run, host), "validate once more")
    _step_machine(run, host, advance=15)
    host.machine_usage["mach-2"] = host.machine_usage["mach-1"]
    host.runs["run-2"].update(stop)
    _step_machine(run, host, advance=15)
    ev = next(e for e in run.state()["events"] if e["type"] == "ejected")
    assert ev["reason"] == "final-failed" and ev["machineRun"] == "run-2"
    failed = [r for r in run.store.read_records() if r["kind"] == "validated"]
    assert failed[-1]["outcome"] == "failed"
    assert failed[-1]["peakAnonGb"] == 15.9 and failed[-1]["oomKills"] == 1


def test_a_memory_stop_in_install_is_held_not_ejected_as_invalid(make_run, tmp_path: Path):
    """lushly-dev/afd#4524: a run stopped at the machine's memory limit while installing is the
    machine's limit, not an invalid entry, so it is held like one in validate."""
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    _step_machine(run, host, install=["pnpm", "install"])
    host.runs["run-1"].update(
        {
            "state": "over-limit",
            "limit": "memory",
            "fault": "branch",
            "failed": "install",
            "reason": "the kernel killed a process at the machine's memory limit of 16 GB",
            "steps": [{"label": "install", "code": 137}],
        }
    )
    _step_machine(run, host, advance=15, install=["pnpm", "install"])
    assert run.state()["lane"]["paused"] is True
    assert not any(e["type"] == "ejected" for e in run.state()["events"])
    entry = run.state()["queue"][0]
    assert entry["state"] == "queued" and entry["memoryStopCount"] == 1


def test_answer_table_network_fault_pauses_once_then_ejects_on_repeat(make_run, tmp_path: Path):
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    _step_machine(run, host)
    host.runs["run-1"].update({"state": "failed", "fault": "network", "reason": "dns-timeout"})
    _step_machine(run, host, advance=15)
    assert run.state()["lane"]["paused"] is True
    assert not any(e["type"] == "ejected" for e in run.state()["events"])

    # Resume and hit fault: network a second time on the same attempt -> ejects.
    lane_resume(_machine_factory(run, host), "connectivity restored")
    _step_machine(run, host, advance=15)
    host.runs["run-2"].update({"state": "failed", "fault": "network", "reason": "dns-timeout"})
    _step_machine(run, host, advance=15)
    ev = next(e for e in run.state()["events"] if e["type"] == "ejected")
    assert ev["reason"] == "final-failed" and ev["machineRun"] == "run-2"


def test_answer_table_lost_and_repeated_checkout_failed_guard(make_run, tmp_path: Path):
    """lushly-dev/afd#2923 / #3347: real supervisor.rs checkout failure (state=failed, fault=host)
    retries once in a new machine, then pauses on repeat EVEN WHEN fold produces a new commit SHA.
    """
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    _step_machine(run, host)
    # Match endpoints/loam-os/src/supervisor.rs:489-492,1050-1051 real checkout failure shape.
    host.runs["run-1"].update(
        {
            "state": "failed",
            "fault": "host",
            "reason": "the checkout's `fetch` exited with 128",
        }
    )
    # Change fold outcome on retry so validatedHead gets a new SHA (like real CliGit.fold).
    run.change_world(outcomes={"fold": {"feat/export-csv": "folded"}})
    _step_machine(run, host, advance=15)
    # 1st host fault: no pause, no ejection, destroyed mach-1, immediately retried in mach-2.
    assert run.state()["lane"]["paused"] is False
    assert ("mach-1", "the checkout's `fetch` exited with 128", True) in host.destroyed
    assert run.state()["queue"][0]["machineId"] == "mach-2"
    assert run.state()["queue"][0]["machineRun"] == "run-2"
    assert run.state()["queue"][0]["validatedHead"] == "b2c3d4e+main-0=1"

    # 2nd host fault for the same queued head (despite different folded SHA): pauses!
    host.runs["run-2"].update(
        {
            "state": "failed",
            "fault": "host",
            "reason": "the checkout's `fetch` exited with 128",
        }
    )
    _step_machine(run, host, advance=15)
    assert run.state()["lane"]["paused"] is True
    assert "host fault repeated 2 times" in run.state()["lane"]["pauseReason"]
    assert not any(e["type"] == "ejected" for e in run.state()["events"])


def test_scenario_17_host_full_and_unavailable_hold_then_pause_after_timeout(
    make_run, tmp_path: Path
):
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    host.create_queue = [
        HostCallResult(success=False, error_code="HOST_FULL", error_message="2 of 2 machines"),
        HostCallResult(success=False, error_code="RUNTIME_UNAVAILABLE", error_message="colima"),
        HostCallResult(success=False, error_code="JOURNAL_UNAVAILABLE", error_message="disk full"),
    ]
    _step_machine(run, host)
    assert run.state()["lane"]["paused"] is False
    assert run.state()["queue"][0]["state"] == "queued"
    assert run.state()["queue"][0].get("machineHoldSince")

    # Still within hold limit -> stays held, retries on later pass.
    _step_machine(run, host, advance=600)
    assert run.state()["lane"]["paused"] is False

    # Past 30-minute limit -> pauses with lane-error.
    _step_machine(run, host, advance=2000)
    assert run.state()["lane"]["paused"] is True
    assert "unavailable/full" in run.state()["lane"]["pauseReason"]


def test_already_exists_and_created_false_replace_stale_cell_machine(make_run, tmp_path: Path):
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    host.machines["cell-old"] = {
        "id": "cell-old",
        "repository": "example",
        "for": "feat/export-csv",
        "state": "ready",
        "runs": ["cell-run-1"],
    }
    host.create_queue = [
        HostCallResult(
            success=False,
            error_code="ALREADY_EXISTS",
            error_message="exists",
            error_details={"machineId": "cell-old"},
        ),
    ]
    _step_machine(run, host)
    assert ("cell-old", "replaced-existing", True) in host.destroyed
    assert run.state()["queue"][0]["machineId"] == "mach-1"

    # created: false on newly seated branch destroys and remakes.
    run2 = make_run("running")
    host2 = FakeLoamOsHost(tmp_path)
    host2.create_queue = [
        HostCallResult(success=True, data={"created": False, "machine": {"id": "cell-reused"}})
    ]
    _step_machine(run2, host2)
    assert ("cell-reused", "replaced-cell-machine", True) in host2.destroyed
    assert run2.state()["queue"][0]["machineId"] == "mach-1"


def test_head_not_found_requeues_once_then_pauses_and_config_refusal_pauses(
    make_run, tmp_path: Path
):
    run = make_run("running")
    with run.store.update("single branch") as state:
        state["queue"] = state["queue"][:1]
    host = FakeLoamOsHost(tmp_path)
    host.start_queue = [
        HostCallResult(success=False, error_code="HEAD_NOT_FOUND", error_message="no obj"),
        HostCallResult(success=False, error_code="HEAD_NOT_FOUND", error_message="still no obj"),
    ]
    _step_machine(run, host)
    assert run.state()["lane"]["paused"] is False
    assert run.state()["queue"][0]["state"] == "queued"
    _step_machine(run, host, advance=15)
    assert run.state()["lane"]["paused"] is True
    assert "HEAD_NOT_FOUND twice" in run.state()["lane"]["pauseReason"]

    run2 = make_run("running")
    host2 = FakeLoamOsHost(tmp_path)
    host2.create_queue = [
        HostCallResult(success=False, error_code="IMAGE_UNKNOWN", error_message="bad image")
    ]
    _step_machine(run2, host2)
    assert run2.state()["lane"]["paused"] is True
    assert "IMAGE_UNKNOWN" in run2.state()["lane"]["pauseReason"]


def test_warm_machine_reused_for_lane_rerun_but_replaced_on_foreign_run(make_run, tmp_path: Path):
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    _step_machine(run, host)
    assert run.state()["queue"][0]["machineId"] == "mach-1"

    # Complete run-1 while main moves so follow_base requeues feat/export-csv.
    run.change_world(main={"head": "main-1"}, outcomes={"baseChanged": ["shared.ts"]})
    _step_machine(run, host, advance=15)
    # Without foreign runs, feat/export-csv reuses mach-1!
    entry = next(e for e in run.state()["queue"] if e["branch"] == "feat/export-csv")
    assert entry["machineId"] == "mach-1" and entry["machineRun"] == "run-2"

    # Now inject a foreign run into mach-1 and move main again -> must destroy and remake mach-2!
    host.foreign_runs["mach-1"] = ["cell-run-99"]
    run.change_world(main={"head": "main-2"}, outcomes={"baseChanged": ["shared.ts"]})
    _step_machine(run, host, advance=15)
    assert ("mach-1", "foreign-run", True) in host.destroyed
    entry2 = next(e for e in run.state()["queue"] if e["branch"] == "feat/export-csv")
    assert entry2["machineId"] == "mach-2"


def _now(run) -> datetime:
    raw = run.world_data().get("now", "2030-01-01T00:00:00Z")
    return datetime.fromisoformat(raw.replace("Z", "+00:00"))


def _iso(at: datetime) -> str:
    return at.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def test_main_moved_rerun_replaces_a_warm_machine_that_expires_before_the_run_could_end(
    make_run, tmp_path: Path
):
    # lushly-dev/afd#4321: the warm machine of a run that passed after its expiresAt was reused
    # for the main-moved rerun, and the reaper removed its container under the new run.
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    _step_machine(run, host)
    assert run.state()["queue"][0]["machineId"] == "mach-1"
    host.machines["mach-1"]["expiresAt"] = _iso(_now(run) - timedelta(hours=1))
    run.change_world(main={"head": "main-1"}, outcomes={"baseChanged": ["shared.ts"]})
    _step_machine(run, host, advance=15)
    assert run.state()["lane"]["paused"] is False
    assert ("mach-1", "machine-expiring", True) in host.destroyed
    entry = next(e for e in run.state()["queue"] if e["branch"] == "feat/export-csv")
    assert entry["machineId"] == "mach-2" and entry["machineRun"] == "run-2"


def test_main_moved_rerun_reuses_a_warm_machine_only_while_the_run_fits_its_time(
    make_run, tmp_path: Path
):
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    _step_machine(run, host)
    # Ahead by more than the run may take (the validate step's six hours): reused warm.
    host.machines["mach-1"]["expiresAt"] = _iso(_now(run) + timedelta(hours=7))
    run.change_world(main={"head": "main-1"}, outcomes={"baseChanged": ["shared.ts"]})
    _step_machine(run, host, advance=15)
    entry = next(e for e in run.state()["queue"] if e["branch"] == "feat/export-csv")
    assert entry["machineId"] == "mach-1" and entry["machineRun"] == "run-2"
    assert not host.destroyed

    # Ahead of now, but by less than the run may take: replaced.
    host.machines["mach-1"]["expiresAt"] = _iso(_now(run) + timedelta(hours=2))
    run.change_world(main={"head": "main-2"}, outcomes={"baseChanged": ["shared.ts"]})
    _step_machine(run, host, advance=15)
    assert ("mach-1", "machine-expiring", True) in host.destroyed
    entry = next(e for e in run.state()["queue"] if e["branch"] == "feat/export-csv")
    assert entry["machineId"] == "mach-2"


def test_an_unused_machine_is_kept_across_refused_starts_while_within_its_time(
    make_run, tmp_path: Path
):
    # From review of #4321: the run's margin is for a warm machine that already ran. A fresh
    # machine whose start was refused (a hold) is kept while it has not expired, not replaced on
    # every tick for a two-hour life shorter than a six-hour run.
    run = make_run("running")
    with run.store.update("single branch") as state:
        state["queue"] = state["queue"][:1]
    host = FakeLoamOsHost(tmp_path)
    conflict = HostCallResult(
        success=False, error_code="POLICY_CONFLICT", error_message="another policy runs"
    )
    host.start_queue = [conflict, conflict]
    _step_machine(run, host)
    host.machines["mach-1"]["expiresAt"] = _iso(_now(run) + timedelta(hours=2))
    _step_machine(run, host, advance=15)
    _step_machine(run, host, advance=15)
    assert not host.destroyed
    entry = run.state()["queue"][0]
    assert entry["state"] == "validating" and entry["machineId"] == "mach-1"
    assert sum(1 for call in host.calls if call[0] == "machine-create") == 1


def test_warm_machine_margin_is_read_on_the_clock_when_judged(make_run, tmp_path: Path):
    # From review of #4321: a tick's checkout and folds take time, so the margin is judged on the
    # clock when the machine is read, not at the tick's start.
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    _step_machine(run, host)
    run.change_world(main={"head": "main-1"}, outcomes={"baseChanged": ["shared.ts"]})
    _advance_clock(run, 15)
    # One second more than the six-hour validate step at the tick's start.
    host.machines["mach-1"]["expiresAt"] = _iso(
        _now(run) + timedelta(seconds=MAX_MACHINE_TIMEOUT_SECONDS + 1)
    )
    factory = _machine_factory(run, host)
    start = factory.world.clock.now()
    read: list[bool] = []
    machine_get = host.machine_get

    def get_later(machine_id: str) -> HostCallResult:
        read.append(True)  # The tick's work so far took a minute.
        return machine_get(machine_id)

    host.machine_get = get_later  # type: ignore[method-assign]

    class Later:
        """The tick's start until the machine is read; a minute on after."""

        def now(self) -> datetime:
            return start + timedelta(minutes=1) if read else start

    factory.world = dataclasses.replace(factory.world, clock=Later())
    step(factory)
    assert ("mach-1", "machine-expiring", True) in host.destroyed


def test_machine_expired_from_run_start_makes_a_new_machine_without_pausing(
    make_run, tmp_path: Path
):
    run = make_run("running")
    with run.store.update("single branch") as state:
        state["queue"] = state["queue"][:1]
    host = FakeLoamOsHost(tmp_path)
    host.start_queue = [
        HostCallResult(
            success=False,
            error_code="MACHINE_EXPIRED",
            error_message="machine `mach-1` passed its expiresAt",
            error_details={"machine": "mach-1", "expiresAt": "2029-12-31T22:00:00Z"},
        )
    ]
    _step_machine(run, host)
    assert run.state()["lane"]["paused"] is False
    assert ("mach-1", "machine-expired", True) in host.destroyed
    entry = run.state()["queue"][0]
    assert entry["state"] == "queued" and "machineId" not in entry
    _step_machine(run, host, advance=15)
    entry = run.state()["queue"][0]
    assert entry["state"] == "validating" and entry["machineId"] == "mach-2"


@pytest.mark.parametrize(
    "code,enabled",
    [("RUNTIME_UNAVAILABLE", False), ("OUTCOME_UNKNOWN", True), ("OUTCOME_UNKNOWN", False)],
)
def test_machine_held_on_an_expired_machine_is_released_by_destroy_not_a_pause(
    make_run, tmp_path: Path, code, enabled
):
    # lushly-dev/afd#4321: the reaper's removal of an expired machine's container left a stop
    # refused as "marked for removal" held, and machine-create refused MACHINE_HELD.
    run = make_run("running")
    with run.store.update("single branch") as state:
        state["queue"] = state["queue"][:1]
    host = CheckpointHost(tmp_path) if code == "OUTCOME_UNKNOWN" else FakeLoamOsHost(tmp_path)
    host.machines["held-1"] = {
        "id": "held-1",
        "repository": "example",
        "for": "feat/export-csv",
        "state": "broken",
        "held": True,
        "expiresAt": _iso(_now(run) - timedelta(minutes=5)),
        "runs": [],
    }
    held = HostCallResult(
        success=False,
        error_code="MACHINE_HELD",
        error_message="machine `held-1` is held for a stop that was not confirmed",
        error_details={"machineId": "held-1"},
    )
    host.create_queue = [held, held]
    # The removal is still running at the first destroy, and done at the second.
    host.destroy_queue = [
        HostCallResult(
            success=False,
            error_code=code,
            error_message="removal of container loam-os-held-1 is already in progress",
        )
    ]
    _step_machine(run, host, machine_checkpoints=enabled)
    if code == "OUTCOME_UNKNOWN" and not enabled:
        assert run.state()["lane"]["paused"]
        assert "MACHINE_HELD" in run.state()["lane"]["pauseReason"]
        assert "held-1" in host.machines
        return
    assert run.state()["lane"]["paused"] is False
    assert run.state()["queue"][0]["state"] == "queued"
    assert ("machine-destroy", {"id": "held-1", "reason": "held-expired", "force": False}) in (
        host.calls
    )
    _step_machine(run, host, advance=15)
    assert run.state()["lane"]["paused"] is False
    assert ("held-1", "held-expired", False) in host.destroyed
    entry = run.state()["queue"][0]
    assert entry["state"] == "validating" and entry["machineId"] == "mach-1"


def test_machine_held_on_a_machine_within_its_time_still_pauses(make_run, tmp_path: Path):
    run = make_run("running")
    with run.store.update("single branch") as state:
        state["queue"] = state["queue"][:1]
    host = FakeLoamOsHost(tmp_path)
    host.machines["held-1"] = {
        "id": "held-1",
        "repository": "example",
        "for": "feat/export-csv",
        "state": "broken",
        "held": True,
        "expiresAt": _iso(_now(run) + timedelta(hours=1)),
        "runs": [],
    }
    host.create_queue = [
        HostCallResult(
            success=False,
            error_code="MACHINE_HELD",
            error_message="machine `held-1` is held for a stop that was not confirmed",
            error_details={"machineId": "held-1"},
        )
    ]
    _step_machine(run, host)
    assert run.state()["lane"]["paused"] is True
    assert "MACHINE_HELD" in run.state()["lane"]["pauseReason"]
    assert not any(call[0] == "machine-destroy" for call in host.calls)


# ---------------------------------------------------------------------------
# 6. Slot-free destruction, restart adoption, and coverage-in-machine
# ---------------------------------------------------------------------------


def test_drop_and_forced_stop_destroy_machines_and_resume_adopts_in_flight(
    make_run, tmp_path: Path
):
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    _step_machine(run, host)
    assert run.state()["queue"][0]["machineId"] == "mach-1"

    # Lane restart (resume) adopts active Loam OS run via machine-get without stopping it!
    actions = lane_process.resume(_machine_factory(run, host))
    assert any("adopted Loam OS run run-1" in a for a in actions)
    assert not host.stopped and not host.destroyed
    assert run.state()["queue"][0]["state"] == "validating"

    # Dropping the branch stops the run and destroys mach-1.
    drop(_machine_factory(run, host), "feat/export-csv", "no longer needed")
    assert ("run-1", "dropped") in host.stopped
    assert ("mach-1", "dropped", True) in host.destroyed


class CheckpointHost(FakeLoamOsHost):
    def __init__(self, path):
        super().__init__(path)
        self.status_data["runtime"]["kind"] = "docker"
        self.status_data["images"][0]["digest"] = "sha256:" + "a" * 64
        self.status_data["sizes"] = [
            {"name": "lane", "memoryGb": 16},
            {"name": "cell", "memoryGb": 8},
        ]
        self.status_data["repositories"][0]["size"] = "lane"
        self.status_data["repositories"][0]["base"] = "main"
        self.status_data["repositories"][0]["checkpointSteps"] = [
            {
                "label": "install",
                "args": ["pnpm", "install", "--frozen-lockfile"],
                "network": "registries",
                "timeoutSeconds": 1800,
            },
            {
                "label": "build",
                "args": ["pnpm", "verify", "--all"],
                "network": "registries",
                "timeoutSeconds": 18000,
                "passLine": "[verify] summary",
            },
        ]
        self.current = None

    def checkpoint_list(self, repository):
        rows = [{"current": True, "head": self.current, "stale": False}] if self.current else []
        return HostCallResult(success=True, data={"checkpoints": rows})

    def checkpoint_create(self, machine):
        self.calls.append(("checkpoint-create", {"machine": machine}))
        self.current = self.runs[self.machines[machine]["runs"][-1]]["head"]
        return HostCallResult(
            success=True,
            data={
                "created": True,
                "checkpoint": {"head": self.current, "current": True, "stale": False},
            },
        )

    def requests(self, command):
        return [args for name, args in self.calls if name == command]


@pytest.mark.parametrize("coverage_first", [True, False])
def test_main_build_serializes_with_coverage_and_coalesces(make_run, tmp_path, coverage_first):
    run = make_run("running")
    host = CheckpointHost(tmp_path)

    def tick():
        _step_machine(run, host, advance=20, coverage=["pnpm", "check:all"])

    def owe():
        with run.store.update("coverage due") as state:
            state["lane"]["mergedSinceCoverage"] = [101]
            state["lane"]["gateOwed"] = [101]

    with run.store.update("idle") as state:
        state["queue"].clear()
    if coverage_first:
        owe()
    tick()
    if not coverage_first:
        owe()
    host.runs["run-1"]["state"] = "running"
    tick()
    assert len(host.requests("run-start")) == 1
    host.runs["run-1"]["state"] = "passed"
    tick()
    starts = host.requests("run-start")
    assert [r["steps"][-1]["label"] for r in starts] == (
        ["coverage", "build"] if coverage_first else ["build", "coverage"]
    )
    build = int(coverage_first)
    assert host.requests("machine-create")[build]["ttlMinutes"] == 360
    assert starts[build]["steps"] == host.status_data["repositories"][0]["checkpointSteps"]
    assert "mach-1" not in host.machines
    host.runs["run-2"]["state"] = "running"
    run.change_world(main={"head": "main-1"})
    tick()
    run.change_world(main={"head": "main-2"})
    host.runs["run-2"]["state"] = "passed"
    tick()
    tick()
    assert [r["head"] for r in host.requests("run-start")] == ["main-0", "main-0", "main-2"]
    assert host.current == "main-2"
    assert len(host.requests("checkpoint-create")) == 2
    assert not host.machines


@pytest.mark.parametrize("code", ["NOT_FOUND", "CHECKPOINT_STALE", None])
def test_branch_tries_current_and_falls_back_cold(make_run, tmp_path, code):
    run = make_run("running")
    host = CheckpointHost(tmp_path)
    if code:
        host.create_queue.append(HostCallResult(success=False, error_code=code))
    _step_machine(run, host)
    assert [c["checkpoint"] for c in host.requests("machine-create")] == (
        ["current", None] if code else ["current"]
    )
    assert run.state()["queue"][0]["state"] == "validating"


def test_failed_build_is_cleaned_up_and_not_repeated(make_run, tmp_path):
    run = make_run("running")
    with run.store.update("idle") as state:
        queue = state["queue"][:]
        state["queue"].clear()
    host = CheckpointHost(tmp_path)
    host.default_run_state = "failed"
    for _ in range(3):
        _step_machine(run, host, advance=20)
    assert len(host.requests("run-start")) == 1
    assert not host.machines and not host.requests("checkpoint-create")

    with run.store.update("cold branch") as state:
        state["queue"].extend(queue)
    host.create_queue.append(HostCallResult(success=False, error_code="NOT_FOUND"))
    _step_machine(run, host, advance=65)
    with run.store.update("idle") as state:
        state["queue"].clear()
    _step_machine(run, host, advance=65)
    assert len(host.requests("run-start")) == 2


def test_serial_build_reserves_cell_when_branch_retains_machine(make_run, tmp_path):
    run = make_run("running")
    host = CheckpointHost(tmp_path)
    host.start_queue.append(HostCallResult(success=False, error_code="RUNTIME_UNAVAILABLE"))
    _step_machine(run, host)
    assert run.state()["queue"][0].get("machineId")
    assert len(host.requests("machine-create")) == 1


def test_successful_checkpoint_poll_clears_hold(make_run, tmp_path):
    run = make_run("running")
    with run.store.update("idle") as state:
        state["queue"].clear()
    host = CheckpointHost(tmp_path)
    host.default_run_state = "running"
    _step_machine(run, host)
    refused = HostCallResult(success=False, error_code="RUNTIME_UNAVAILABLE")
    for seconds in (20, 2000):
        host.run_outcomes["run-1"] = [refused]
        _step_machine(run, host, advance=seconds)
        _step_machine(run, host, advance=20)
    assert not run.state()["lane"].get("paused")


def test_podman_skips_builds_and_starts_cold(make_run, tmp_path):
    run = make_run("running")
    host = CheckpointHost(tmp_path)
    host.status_data["runtime"]["kind"] = "podman"
    _step_machine(run, host)
    assert host.requests("machine-create")[0]["checkpoint"] is None
    with run.store.update("idle") as state:
        state["queue"].clear()
    _step_machine(run, host, advance=80)
    assert len(host.requests("run-start")) == 1


@pytest.mark.parametrize("minimum", [23, 24, 31, 32])
def test_parallel_build_requires_measured_room_and_capacity(make_run, tmp_path, minimum):
    run = make_run("running")
    host = CheckpointHost(tmp_path)
    with run.store.update("idle") as state:
        queue = state["queue"][:]
        state["queue"].clear()
    _step_machine(run, host)
    run.change_world(host={"freeMemoryGb": minimum})
    _step_machine(run, host, advance=5)
    run.change_world(host={"freeMemoryGb": 32})
    _step_machine(run, host, advance=15)
    assert run.state()["lane"]["checkpointMinFreeGb"] == minimum
    factory = _machine_factory(run, host, target=example_repository(tmp_path / "repo"))
    if minimum >= 32:
        with pytest.raises(Refusal) as exc:
            lane_process.require_machine_host(factory, "retry")
        assert exc.value.code == "HOST_CAPACITY_TOO_LOW"
    host.status_data["capacity"]["machines"]["max"] = 3
    with run.store.update("queue branch") as state:
        state["queue"].extend(queue)
    run.change_world(main={"head": "main-1"}, host={"freeMemoryGb": 48})
    _step_machine(run, host, advance=65)
    assert bool(run.state()["lane"].get("checkpointBuild")) == (minimum >= 32)
    assert bool(run.state()["queue"][0]["validationConcurrent"]) == (minimum >= 32)


@pytest.mark.parametrize("retry", [True, False, "held"])
def test_checkpoint_resume_then_force_stop(make_run, tmp_path, retry):
    run = make_run("running")
    with run.store.update("idle") as state:
        state["queue"].clear()
    host = CheckpointHost(tmp_path)
    host.default_run_state = "running"
    _step_machine(run, host)
    factory = _machine_factory(run, host)
    lane_process.resume(factory)
    assert not any(e.get("type") == "queue-empty" for e in run.state()["events"])
    _step_machine(run, host)
    assert len(host.requests("run-start")) == 1
    if retry == "held":
        host.destroy_queue.append(HostCallResult(success=True, data={"destroyed": False}))
    elif retry:
        host.destroy_queue.append(HostCallResult(success=False, error_code="RUNTIME_UNAVAILABLE"))
    lane_process.lane_stop(factory, force=True)
    if retry:
        assert run.state()["lane"]["checkpointBuild"]["machineId"] == "mach-1"
        lane_process.resume(factory)
        _step_machine(run, host)
    assert ("run-1", "lane-stop") in host.stopped
    assert not host.machines and not run.state()["lane"].get("checkpointBuild")
    lane_process.resume(factory)
    _step_machine(run, host, advance=65)
    assert run.state()["lane"]["checkpointBuild"]["main"] == "main-0"


@pytest.mark.parametrize("failure", ["start", "copy"])
def test_checkpoint_refusal_retries_cleanup_before_releasing_main(make_run, tmp_path, failure):
    run = make_run("running")
    with run.store.update("idle") as state:
        state["queue"].clear()
    host = CheckpointHost(tmp_path)
    refused = HostCallResult(success=False, error_code="RUNTIME_UNAVAILABLE")
    if failure == "start":
        host.start_queue.append(refused)
    else:
        host.checkpoint_create = lambda machine: refused
    host.destroy_queue.append(refused)
    _step_machine(run, host)
    if failure == "copy":
        _step_machine(run, host, advance=20)
    assert run.state()["lane"]["checkpointBuild"]["machineId"] == "mach-1"
    _step_machine(run, host, advance=20)
    assert not host.machines and not host.current


@pytest.mark.parametrize("parallel", [False, True])
def test_branch_arriving_during_build_respects_headroom(make_run, tmp_path, parallel):
    run = make_run("running")
    host = CheckpointHost(tmp_path)
    host.status_data["capacity"]["machines"]["max"] = 3
    with run.store.update("idle") as state:
        queue = state["queue"][:]
        state["queue"].clear()
        if parallel:
            state["lane"].update(checkpointMinFreeGb=36, checkpointLimitGb=16)
    _step_machine(run, host)
    with run.store.update("queue branch") as state:
        state["queue"].extend(queue)
    run.change_world(host={"freeMemoryGb": 33})
    _step_machine(run, host, advance=5)
    entry = run.state()["queue"][0]
    assert entry["state"] == ("validating" if parallel else "queued")
    if parallel:
        assert entry["validationConcurrent"]
        _step_machine(run, host, advance=10)
        assert run.state()["lane"]["checkpointMinFreeGb"] == 36
    else:
        assert lane_process.lane_stop(_machine_factory(run, host), force=False)["finishing"] == [
            "checkpoint"
        ]


@pytest.mark.parametrize(
    "command", ["fetch_base", "host_status", "checkpoint_list", "run_start", "checkpoint_create"]
)
def test_checkpoint_transport_error_defers_without_pausing(
    make_run, tmp_path, command, monkeypatch
):
    run = make_run("running")
    with run.store.update("idle") as state:
        state["queue"].clear()
    host = CheckpointHost(tmp_path)

    def unavailable(*args, **kwargs):
        raise WorldError("connection lost")

    copying = command == "checkpoint_create"
    if copying:
        _step_machine(run, host)
    with monkeypatch.context() as patch:
        from botcore_factory.fixture_parts import FixtureGit

        patch.setattr(FixtureGit if command == "fetch_base" else host, command, unavailable)
        _step_machine(run, host, advance=20)
    assert not run.state()["lane"].get("paused")
    assert bool(host.machines) == copying
    if copying:
        with monkeypatch.context() as patch:
            patch.setattr(
                host,
                command,
                lambda machine: HostCallResult(success=False, error_code="CHECKPOINT_IN_PROGRESS"),
            )
            _step_machine(run, host, advance=20)
        assert "mach-1" in host.machines
    _step_machine(run, host, advance=65)
    _step_machine(run, host, advance=20)
    assert host.current == "main-0" and not host.machines
    if copying:
        assert len(host.requests("run-start")) == 1


def test_slot_resume_ignores_checkpoint_from_machine_mode(make_run, tmp_path):
    run = make_run("running")
    host = CheckpointHost(tmp_path)
    with run.store.update("idle") as state:
        state["queue"].clear()
    _step_machine(run, host)
    lane_process.resume(run.factory())
    step(run.factory())
    assert not run.state()["lane"].get("paused")
    assert not run.state()["lane"].get("checkpointBuild")

    factory = _machine_factory(run, host)
    lane_process.resume(factory)
    _step_machine(run, host, advance=20)
    assert "mach-1" not in host.machines


@pytest.mark.parametrize("build_first", [True, False])
def test_parallel_build_reserves_a_cell_across_priority_changes(make_run, tmp_path, build_first):
    run = make_run("running")
    run.change_world(host={"freeMemoryGb": 40})
    host = CheckpointHost(tmp_path)
    host.status_data["capacity"]["machines"]["max"] = 3
    with run.store.update("idle") as state:
        queue = state["queue"][:1]
        state["queue"].clear()
        state["lane"].update(checkpointMinFreeGb=36, checkpointLimitGb=16)
    if build_first:
        host.default_run_state = "running"
        _step_machine(run, host)
        assert run.state()["lane"]["checkpointBuild"]["parallel"]
    with run.store.update("waiting branch retains a machine") as state:
        state["queue"].extend(queue)
        state["queue"].append(
            {
                "branch": "fix/retry-backoff",
                "head": "c3d4e5f",
                "state": "queued",
                "machineId": "mach-held",
                "laneRuns": [],
            }
        )
    host.machines["mach-held"] = {
        "id": "mach-held",
        "for": "fix/retry-backoff",
        "state": "ready",
        "runs": [],
    }
    _step_machine(run, host)
    assert len(host.machines) <= 2
    if not build_first:
        assert not run.state()["lane"].get("checkpointBuild")


def test_coverage_runs_in_machine_and_destroys_machine_on_completion(make_run, tmp_path: Path):
    run = make_run("running")
    with run.store.update("owe coverage") as state:
        state["queue"].clear()
        state["lane"]["mergedSinceCoverage"] = [101, 102, 103]
        state["lane"]["gateOwed"] = [101]
    host = FakeLoamOsHost(tmp_path)
    actions = _step_machine(run, host, coverage=["pnpm", "check:all"])
    assert any("coverage on main-0 in machine (run-1)" in a for a in actions)
    assert run.state()["lane"]["coverage"]["machineId"] == "mach-1"

    # Resume adopts in-flight coverage run without stopping it.
    resumed = lane_process.resume(_machine_factory(run, host, coverage=["pnpm", "check:all"]))
    assert any("adopted Loam OS coverage run run-1" in a for a in resumed)

    # Next step polls immediately (resume cleared lastMachinePollAt) -> passes & destroys machine.
    actions2 = _step_machine(run, host, coverage=["pnpm", "check:all"])
    assert "coverage passed" in actions2
    assert ("mach-1", "coverage-passed", True) in host.destroyed
    assert run.state()["lane"]["mergedSinceCoverage"] == []


# ---------------------------------------------------------------------------
# 7. Real two-part verify-record + hook-free push integration tests
# ---------------------------------------------------------------------------


def _git(cwd: Path, *args: str) -> str:
    done = subprocess.run(
        ["git", *args],
        cwd=cwd,
        text=True,
        capture_output=True,
        check=True,
    )
    return done.stdout.strip()


def _node_binary() -> str:
    node = shutil.which("node")
    assert node, "node must be on PATH for verify-record-check integration tests"
    return node


def _setup_real_git_repo(tmp_path: Path) -> dict[str, Any]:
    """Create a real bare origin, a review checkout at base containing main's verify-record
    scripts, and a slot checkout with one folded commit and a planted failing pre-push hook."""
    origin = tmp_path / "origin.git"
    origin.mkdir()
    _git(origin, "init", "--bare", "-b", "main")

    seed = tmp_path / "seed"
    _git(tmp_path, "clone", str(origin), str(seed))
    _git(seed, "config", "user.name", "Test")
    _git(seed, "config", "user.email", "test@example.com")
    (seed / "scripts").mkdir(parents=True)
    shutil.copyfile(REPO_ROOT / "scripts/verify-record.mjs", seed / "scripts/verify-record.mjs")
    shutil.copyfile(
        REPO_ROOT / "scripts/verify-record-check.mjs", seed / "scripts/verify-record-check.mjs"
    )
    shutil.copytree(REPO_ROOT / "scripts/affected", seed / "scripts/affected")
    (seed / "scripts/release").mkdir(parents=True)
    shutil.copyfile(REPO_ROOT / "scripts/release/tracks.mjs", seed / "scripts/release/tracks.mjs")
    # The check binds a carried rerun with these (lushly-dev/afd#4789).
    shutil.copyfile(REPO_ROOT / "scripts/verify-carry.mjs", seed / "scripts/verify-carry.mjs")
    (seed / "scripts/ci").mkdir(exist_ok=True)
    shutil.copyfile(
        REPO_ROOT / "scripts/ci/parse-workflow.mjs", seed / "scripts/ci/parse-workflow.mjs"
    )
    (seed / "README.md").write_text("base\n", encoding="utf-8")
    _git(seed, "add", ".")
    _git(seed, "commit", "-m", "chore: base")
    _git(seed, "push", "-u", "origin", "main")
    base = _git(seed, "rev-parse", "HEAD")

    # Clean review checkout at base (main's own verifier lives here).
    review = tmp_path / "review"
    _git(tmp_path, "clone", str(origin), str(review))

    # Slot checkout with one folded branch commit on base + a failing pre-push hook!
    slot = tmp_path / "slot-1"
    _git(tmp_path, "clone", str(origin), str(slot))
    _git(slot, "config", "user.name", "Test")
    _git(slot, "config", "user.email", "test@example.com")
    _git(slot, "checkout", "-b", "feat/demo")
    (slot / "feature.txt").write_text("hello\n", encoding="utf-8")
    _git(slot, "add", "feature.txt")
    _git(slot, "commit", "-m", "feat: demo")
    head = _git(slot, "rev-parse", "HEAD")
    tree = _git(slot, "rev-parse", "HEAD^{tree}")

    hook_marker = tmp_path / "hook-ran.flag"
    hook = slot / ".git" / "hooks" / "pre-push"
    hook.write_text(
        f"#!/bin/sh\ntouch '{hook_marker}'\necho 'hook must not run on lane host' >&2\nexit 99\n",
        encoding="utf-8",
    )
    hook.chmod(hook.stat().st_mode | stat.S_IXUSR)

    return {
        "origin": origin,
        "review": review,
        "slot": slot,
        "base": base,
        "head": head,
        "tree": tree,
        "hook_marker": hook_marker,
    }


def _write_verify_record(path: Path, *, head: str, base: str, tree: str, at: str) -> str:
    path.write_text(
        json.dumps(
            {
                "schema": 1,
                "check": "check (ci.yml)",
                "head": head,
                "base": base,
                "tree": tree,
                "results": [{"name": "check (ci.yml)", "ok": True}],
                "finishedAt": at,
            }
        ),
        encoding="utf-8",
    )
    return _sha256_file(path)


def test_real_verify_record_and_hook_free_push_integration(tmp_path: Path):
    """M1 step 11 required integration tests: mismatch on each of state, head, tree and base,
    refusal from main's acceptRecord with otherwise matching host result, and clean hook-free push.
    """
    from gateway_test_helper import FakeGatewayHarness

    env = _setup_real_git_repo(tmp_path)
    gw = FakeGatewayHarness(
        tmp_path / "gw",
        origin=env["origin"],
        owner_emails=["test@example.com"],
    )
    git = CliGit(
        make_runner(str(env["slot"])),
        str(env["slot"]),
        gateway=gw.client("lane"),
        repository=gw.repo,
    )
    procs = OsProcesses()
    config = FactoryConfig(
        validate_in="machine",
        machine_verify_record=".git/afd-verify-record.json",
        verify_record_check=[
            _node_binary(),
            "scripts/verify-record-check.mjs",
            "--record",
            "{record_file}",
            "--worktree",
            "{worktree}",
            "--updates",
            "{updates}",
        ],
    )
    now_iso = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    rec_path = tmp_path / "external-output" / "verify-record.json"
    rec_path.parent.mkdir(parents=True)
    digest = _write_verify_record(
        rec_path, head=env["head"], base=env["base"], tree=env["tree"], at=now_iso
    )

    host = FakeLoamOsHost(tmp_path)

    def make_target() -> loam_os.PushTarget:
        return loam_os.PushTarget(
            run_id="run-int",
            slot_path=str(env["slot"]),
            review_checkout=str(env["review"]),
            branch="feat/demo",
            expected_head=env["head"],
            expected_tree=env["tree"],
            expected_base=env["base"],
            lease=None,
        )

    def set_run(**overrides: Any) -> None:
        base_run: dict[str, Any] = {
            "id": "run-int",
            "state": "passed",
            "head": env["head"],
            "tree": env["tree"],
            "base": env["base"],
            "outputs": [
                {
                    "name": loam_os.VERIFY_RECORD_OUTPUT,
                    "path": ".git/afd-verify-record.json",
                    "trust": "content",
                    "location": {"kind": "file", "path": str(rec_path)},
                    "sha256": digest,
                }
            ],
        }
        base_run.update(overrides)
        host.runs["run-int"] = base_run

    # 1. Mismatch on state -> refused, nothing pushed.
    set_run(state="failed")
    v_state = loam_os.verify_machine_push(host, config, git, procs, make_target())
    assert not v_state.ok and "not 'passed'" in v_state.reason

    # 2. Mismatch on head -> refused, nothing pushed.
    set_run(head="0" * 40)
    v_head = loam_os.verify_machine_push(host, config, git, procs, make_target())
    assert not v_head.ok and "head" in v_head.reason

    # 3. Mismatch on tree -> refused, nothing pushed.
    set_run(tree="1" * 40)
    v_tree = loam_os.verify_machine_push(host, config, git, procs, make_target())
    assert not v_tree.ok and "tree" in v_tree.reason

    # 4. Mismatch on base -> refused, nothing pushed.
    set_run(base="2" * 40)
    v_base = loam_os.verify_machine_push(host, config, git, procs, make_target())
    assert not v_base.ok and "base" in v_base.reason

    # 5. Output sha256 mismatch -> refused, nothing pushed.
    set_run(
        outputs=[
            {
                "name": loam_os.VERIFY_RECORD_OUTPUT,
                "location": {"kind": "file", "path": str(rec_path)},
                "sha256": "f" * 64,
            }
        ]
    )
    v_sha = loam_os.verify_machine_push(host, config, git, procs, make_target())
    assert not v_sha.ok and "sha256" in v_sha.reason

    # 6. Refusal from main's acceptRecord with an otherwise matching host result!
    bad_rec = tmp_path / "external-output" / "bad-record.json"
    bad_digest = _write_verify_record(
        bad_rec,
        head="deadbeef" * 5,  # Record claims a different head than the slot/update!
        base=env["base"],
        tree=env["tree"],
        at=now_iso,
    )
    set_run(
        outputs=[
            {
                "name": loam_os.VERIFY_RECORD_OUTPUT,
                "location": {"kind": "file", "path": str(bad_rec)},
                "sha256": bad_digest,
            }
        ]
    )
    v_refused = loam_os.verify_machine_push(host, config, git, procs, make_target())
    assert not v_refused.ok and v_refused.action == "eject"
    assert "acceptRecord refused" in v_refused.reason

    # 6b. Lane-side refusal (verify record over a day old) requeues without counting an ejection!
    stale_rec = tmp_path / "external-output" / "stale-record.json"
    stale_iso = (datetime.now(UTC) - timedelta(days=2)).strftime("%Y-%m-%dT%H:%M:%SZ")
    stale_digest = _write_verify_record(
        stale_rec, head=env["head"], base=env["base"], tree=env["tree"], at=stale_iso
    )
    set_run(
        outputs=[
            {
                "name": loam_os.VERIFY_RECORD_OUTPUT,
                "location": {"kind": "file", "path": str(stale_rec)},
                "sha256": stale_digest,
            }
        ]
    )
    v_stale = loam_os.verify_machine_push(host, config, git, procs, make_target())
    assert not v_stale.ok and v_stale.action == "requeue"
    assert "over a day old" in v_stale.reason

    # Confirm nothing has been pushed to origin yet.
    assert _git(env["origin"], "branch", "--list", "feat/demo") == ""

    # 7. Clean pass: host result + main's acceptRecord accept, and hook-free push succeeds
    # WITHOUT triggering the planted failing pre-push hook on the lane host!
    set_run()
    v_ok = loam_os.verify_machine_push(host, config, git, procs, make_target())
    assert v_ok.ok, v_ok.reason
    git.push_head(str(env["slot"]), "feat/demo", env["head"], None, no_verify=True)
    assert _git(env["origin"], "rev-parse", "refs/heads/feat/demo") == env["head"]
    assert not env["hook_marker"].exists()
    # Confirm normal direct git push WITH hooks WOULD have triggered the hook (proves test isn't
    # vacuous; CliGit.push_head always routes through the gateway so local hooks never run).
    with pytest.raises(WorldError):
        git.run(
            [
                "git",
                "-C",
                str(env["slot"]),
                "push",
                "origin",
                f"{env['head']}:refs/heads/feat/demo-hook-check",
            ]
        )
    assert env["hook_marker"].exists()


def test_release_slot_destroys_machine_but_keeps_machine_run_for_push_and_forced_stop_cleans_up(
    make_run, tmp_path: Path
):
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    # 1. Forced stop cleans up active validation + coverage machines.
    _step_machine(run, host)
    with run.store.update("add active coverage") as state:
        state["lane"]["coverage"] = {
            "run": "loam-os:run-cov",
            "machineId": "mach-cov",
            "machineRun": "run-cov",
            "main": "main-0",
            "startedAt": "2026-11-30T10:00:00Z",
            "logPath": "coverage/main-0.log",
            "after": [],
        }
        state["lane"]["coveragePending"] = {"machineId": "mach-cov-pending"}
    lane_process.lane_stop(_machine_factory(run, host), force=True)
    assert ("run-1", "lane-stop") in host.stopped
    assert ("mach-1", "lane-stop", True) in host.destroyed
    assert ("run-cov", "lane-stop") in host.stopped
    assert ("mach-cov", "lane-stop", True) in host.destroyed
    assert ("mach-cov-pending", "lane-stop", True) in host.destroyed

    # 2. release_slot destroys a behind-the-front validated branch's machine while keeping
    # its machineRun so it still verifies and pushes hook-free when it reaches the front.
    run2 = make_run("running")
    host2 = FakeLoamOsHost(tmp_path)
    run2.change_world(outcomes={"checks": {"feat/export-csv": "pending"}})
    _step_machine(run2, host2)  # start feat/export-csv (mach-1, run-1)
    # Validate & push feat/export-csv; start fix/retry-backoff.
    _step_machine(run2, host2, advance=15)
    _step_machine(run2, host2, advance=15)  # fix/retry-backoff validated in mach-2, run-2
    entry2 = next(e for e in run2.state()["queue"] if e["branch"] == "fix/retry-backoff")
    assert entry2["state"] == "validated" and entry2["machineId"] == "mach-2"
    # Calling release_slot on fix/retry-backoff destroys mach-2 and keeps machineRun=run-2.
    from botcore_factory.lane import Step

    with run2.store.update("release") as state:
        target_entry = next(e for e in state["queue"] if e["branch"] == "fix/retry-backoff")
        Step(_machine_factory(run2, host2), state).release_slot(target_entry)
    assert ("mach-2", "slot-released", True) in host2.destroyed
    kept_entry = next(e for e in run2.state()["queue"] if e["branch"] == "fix/retry-backoff")
    assert kept_entry.get("machineId") is None
    assert kept_entry.get("machineRun") == "run-2"


def test_ensure_machine_never_adopts_cell_machine_when_destroy_fails(make_run, tmp_path: Path):
    """Finding #6: failed machine-destroy on created: false holds or pauses, never validates."""
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    host.create_queue = [
        HostCallResult(success=True, data={"created": False, "machine": {"id": "cell-m"}}),
        HostCallResult(success=True, data={"created": False, "machine": {"id": "cell-m"}}),
    ]
    host.destroy_queue = [
        HostCallResult(success=False, error_code="RUNTIME_UNAVAILABLE", error_message="busy"),
    ]
    _step_machine(run, host)
    # Held, never started run in cell-m!
    assert run.state()["queue"][0]["state"] == "queued"
    assert run.state()["queue"][0].get("machineHoldSince")
    assert not any(name == "run-start" for name, _ in host.calls)

    # Even if destroy succeeds once but host still returns created: false on attempt 1 -> pause!
    run2 = make_run("running")
    host2 = FakeLoamOsHost(tmp_path)
    host2.create_queue = [
        HostCallResult(success=True, data={"created": False, "machine": {"id": "cell-m2"}}),
        HostCallResult(success=True, data={"created": False, "machine": {"id": "cell-m2"}}),
    ]
    _step_machine(run2, host2)
    assert run2.state()["lane"]["paused"] is True
    assert "unreplaced machine" in run2.state()["lane"]["pauseReason"]
    assert not any(name == "run-start" for name, _ in host2.calls)


def test_host_config_missing_repo_raises_lane_trouble_not_branch_ejection(make_run, tmp_path: Path):
    """Finding #8: missing repo/image on host pauses lane even when branch edited package.json."""
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    host.status_data["repositories"] = []
    run.change_world(outcomes={"changed": {"feat/export-csv": ["package.json"]}})
    _step_machine(run, host)
    assert run.state()["lane"]["paused"] is True
    assert "not configured on the Loam OS host" in run.state()["lane"]["pauseReason"]
    assert not any(e["type"] == "ejected" for e in run.state()["events"])


def test_push_and_open_refusals_never_push_and_requeue_or_eject(make_run, tmp_path: Path):
    """Findings #11 & #22: lane-level push_and_open refuses push on verify_machine_push failure."""
    # 1. Lane-side refusal ("over a day old") -> requeues without pushing or counting ejection!
    run = make_run("running")
    with run.store.update("single") as state:
        state["queue"] = state["queue"][:1]
    host = FakeLoamOsHost(tmp_path)
    _step_machine(run, host)
    run.change_world(outcomes={"verifyRecord": "refuse: the verify record is over a day old"})
    _step_machine(run, host, advance=15)
    assert not run.world_data().get("pushedNoVerify")
    assert not run.world_data().get("pushed")
    assert not any(e["type"] == "ejected" for e in run.state()["events"])
    assert any(
        r["kind"] == "rerun" and r["reason"] == "verify-mismatch" for r in run.store.read_records()
    )

    # 2. Branch-side refusal (record for another commit) -> ejects without pushing!
    run2 = make_run("running")
    with run2.store.update("single") as state:
        state["queue"] = state["queue"][:1]
    host2 = FakeLoamOsHost(tmp_path)
    _step_machine(run2, host2)
    run2.change_world(outcomes={"verifyRecord": "refuse: the verify record is for another commit"})
    _step_machine(run2, host2, advance=15)
    assert not run2.world_data().get("pushedNoVerify")
    assert not run2.world_data().get("pushed")
    ev = next(e for e in run2.state()["events"] if e["type"] == "ejected")
    assert ev["reason"] == "final-failed" and ev["machineRun"] == "run-1"


def test_requeue_destroys_machine_on_non_main_moved_reasons_and_head_not_found_across_folds(
    make_run, tmp_path: Path
):
    """Findings #3 & #23: HEAD_NOT_FOUND destroys machine on requeue and pauses on repeat even
    when CliGit.fold produces a different commit SHA on retry."""
    run = make_run("running")
    with run.store.update("single") as state:
        state["queue"] = state["queue"][:1]
    host = FakeLoamOsHost(tmp_path)
    host.start_queue = [
        HostCallResult(success=False, error_code="HEAD_NOT_FOUND", error_message="no obj"),
        HostCallResult(success=False, error_code="HEAD_NOT_FOUND", error_message="still missing"),
    ]
    _step_machine(run, host)
    assert run.state()["lane"]["paused"] is False
    # Non-main-moved requeue destroyed mach-1 immediately so no machine is held without a slot.
    assert ("mach-1", "head-not-found", True) in host.destroyed
    assert run.state()["queue"][0].get("machineId") is None

    # Change fold outcome so 2nd attempt produces a different folded SHA; guard still triggers!
    run.change_world(outcomes={"fold": {"feat/export-csv": "folded"}})
    _step_machine(run, host, advance=15)
    assert run.state()["lane"]["paused"] is True
    assert "HEAD_NOT_FOUND twice" in run.state()["lane"]["pauseReason"]


def test_policy_conflict_holds_and_retries_without_pausing(make_run, tmp_path: Path):
    """Finding #26: POLICY_CONFLICT holds and retries once the overlapping run finishes."""
    run = make_run("running")
    with run.store.update("single") as state:
        state["queue"] = state["queue"][:1]
    host = FakeLoamOsHost(tmp_path)
    host.start_queue = [
        HostCallResult(
            success=False,
            error_code="POLICY_CONFLICT",
            error_message="another run on this repository uses a different network policy",
            retryable=True,
        )
    ]
    _step_machine(run, host)
    assert run.state()["lane"]["paused"] is False
    assert run.state()["queue"][0]["state"] == "queued"
    assert run.state()["queue"][0].get("machineHoldSince")

    _step_machine(run, host, advance=15)
    assert run.state()["queue"][0]["state"] == "validating"
    assert run.state()["queue"][0]["machineRun"] == "run-1"


def test_poll_coverage_releases_host_hold_on_non_hold_refusal(make_run, tmp_path: Path):
    """Finding #27: poll_coverage releases the shared validation_lock hold on NOT_FOUND."""
    import dataclasses

    from botcore_factory import lane_machine
    from botcore_factory.lane import Step

    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    released: list[tuple[str, str, int]] = []

    class _StubLock:
        def release(self, hold_id: str, repo: str, pid: int) -> None:
            released.append((hold_id, repo, pid))

    base_factory = _machine_factory(run, host)
    factory = dataclasses.replace(
        base_factory,
        world=dataclasses.replace(base_factory.world, validation_lock=_StubLock()),  # type: ignore[arg-type]
    )
    host.run_outcomes["run-cov"] = [
        HostCallResult(success=False, error_code="NOT_FOUND", error_message="missing")
    ]
    with run.store.update("cov") as state:
        state["lane"]["coverage"] = {
            "run": "loam-os:run-cov",
            "machineId": "mach-cov",
            "machineRun": "run-cov",
            "main": "main-0",
            "startedAt": "2030-01-01T00:00:00Z",
            "logPath": "coverage/main-0.log",
            "after": [],
        }
        lane_machine.poll_coverage(Step(factory, state))
    assert ("mach-cov", "coverage-lost", True) in host.destroyed
    assert run.state()["lane"].get("coverage") is None
    assert [hold_id for hold_id, _, _ in released] == ["coverage"]


def test_stop_active_runs_destroys_queued_machine_id(make_run, tmp_path: Path):
    """Finding #28: forced shutdown destroys machineId held by queued entries."""
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    with run.store.update("queued-machine") as state:
        state["queue"][0]["state"] = "queued"
        state["queue"][0]["machineId"] = "mach-queued"
    lane_process.lane_stop(_machine_factory(run, host), force=True)
    assert ("mach-queued", "lane-stop", True) in host.destroyed


def test_verify_machine_push_requeues_when_record_file_unreadable(
    make_run, monkeypatch, tmp_path: Path
):
    """Finding #29: OSError while hashing the verify-record output returns requeue."""
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    rec = tmp_path / "rec.json"
    rec.write_text("{}", encoding="utf-8")
    host.runs["run-oserr"] = {
        "id": "run-oserr",
        "state": "passed",
        "head": "a" * 40,
        "tree": "b" * 40,
        "base": "c" * 40,
        "outputs": [
            {
                "name": loam_os.VERIFY_RECORD_OUTPUT,
                "location": {"kind": "file", "path": str(rec)},
                "sha256": "0" * 64,
            }
        ],
    }

    def boom(_path: Path) -> str:
        raise OSError("gone")

    class _StubGit:
        def head(self, _path: str) -> str:
            return "a" * 40

        def tree(self, _path: str) -> str:
            return "b" * 40

    monkeypatch.setattr(loam_os, "_file_sha256", boom)
    factory = _machine_factory(run, host)
    target = loam_os.PushTarget(
        run_id="run-oserr",
        branch="feat/x",
        slot_path="slots/1",
        review_checkout="slots/review",
        expected_head="a" * 40,
        expected_tree="b" * 40,
        expected_base="c" * 40,
        lease=None,
    )
    res = loam_os.verify_machine_push(
        host,
        FactoryConfig(validate_in="machine"),
        _StubGit(),  # type: ignore[arg-type]
        factory.world.processes,
        target,
    )
    assert not res.ok and res.action == "requeue" and "could not be read" in res.reason


def test_passed_run_updates_entry_log_path_to_loam_os_location(make_run, tmp_path: Path):
    """Finding #30: passed machine run updates entry['logPath'] to run.log.location.path."""
    run = make_run("running")
    with run.store.update("single") as state:
        state["queue"] = state["queue"][:1]
    host = FakeLoamOsHost(tmp_path)
    _step_machine(run, host)
    run.change_world(outcomes={"verifyRecord": "refuse: the verify record is for another commit"})
    _step_machine(run, host, advance=15)
    ev = next(e for e in run.state()["events"] if e["type"] == "ejected")
    assert ev["logPath"] == "/loam/logs/run-1.log"


def test_host_config_problem_flags_missing_repo_with_image_override():
    """Finding #31: host_config_problem catches missing repo even when image_override is set."""
    status = {
        "repositories": [],
        "images": [{"name": "custom-img", "toolchain": {"node": "24.14.1"}}],
    }
    err = loam_os.host_config_problem(status, "afd", image_override="custom-img")
    assert err is not None and "not configured on the Loam OS host" in err


def test_machine_url_accepts_any_loopback_ip_consistently():
    """Finding #32: FactoryConfig.machine_url and loam_os accept any loopback IP."""
    cfg = FactoryConfig(validate_in="machine", machine_url="http://127.0.0.2:7420/mcp")
    assert cfg.machine_url == "http://127.0.0.2:7420/mcp"
    assert loam_os.is_loopback_host("127.0.0.2") is True
    assert loam_os.is_loopback_host("10.0.0.1") is False


def test_a_validate_that_exited_0_without_its_pass_line_ejects_with_the_hosts_reason(
    make_run, tmp_path: Path
):
    # lushly-dev/afd#3475: the run's log tail holds only verify's plan, so the host's reason is
    # what says why the step failed.
    reason = (
        "step `validate` exited 0 without printing its pass line `[verify] summary`, "
        "so it did not pass"
    )
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    _step_machine(run, host)
    host.runs["run-1"].update(
        {
            "state": "failed",
            "fault": "branch",
            "failed": "validate",
            "reason": reason,
            "steps": [{"label": "validate", "code": 0}],
        }
    )
    _step_machine(run, host, advance=15)
    ev = next(e for e in run.state()["events"] if e["type"] == "ejected")
    assert ev["reason"] == "final-failed"
    assert reason in json.dumps(ev) or any(
        reason in json.dumps(r) for r in run.store.read_records()
    ), ev


def test_a_non_zero_validate_is_not_prefixed_with_an_unrelated_host_reason(
    make_run, tmp_path: Path
):
    # A failed disk measure's reason rides on a run that failed by its exit code; it is not why
    # the step failed, so the ejection does not lead with it.
    note = "the host could not measure the machine's disk, so its diskGb was not enforced: boom"
    run = make_run("running")
    host = FakeLoamOsHost(tmp_path)
    _step_machine(run, host)
    host.runs["run-1"].update(
        {
            "state": "failed",
            "fault": "branch",
            "failed": "validate",
            "reason": note,
            "steps": [{"label": "validate", "code": 1}],
        }
    )
    _step_machine(run, host, advance=15)
    assert not any(
        f"failed in Loam OS (run-1): {note}" in json.dumps(r) for r in run.store.read_records()
    )


# ---------------------------------------------------------------------------
# Flaky suites in a machine run (lushly-dev/afd#2997, #3313; the M1 step 13 review)
# ---------------------------------------------------------------------------

FLAKY_STEP = "loam.yml: pnpm test"
# Verify prints its flaky lines at the end of a long log: past the run's tail and past the first
# pages of run-log, so the lane has to read the validate step's whole log.
FLAKY_LOG = [
    *(f"[verify] line {n}" for n in range(2_500)),
    "[verify] summary",
    f"  pass  12s  {FLAKY_STEP} (failed, then passed on its one retry)",
    f'botcore-factory-flaky: {{"step": "{FLAKY_STEP}"}}',
    "[verify] recorded the pass; pre-push will accept it",
]


def _single_branch(run) -> None:
    with run.store.update("single") as state:
        state["queue"] = state["queue"][:1]


def test_a_machine_run_whose_log_names_a_flaky_suite_records_it_wakes_the_foreman_and_notes_the_pr(
    make_run, tmp_path: Path
):
    run = make_run("running")
    _single_branch(run)
    host = FakeLoamOsHost(tmp_path)
    host.log_lines["run-1"] = FLAKY_LOG
    _step_machine(run, host)
    _step_machine(run, host, advance=15)

    validated = next(r for r in run.store.read_records() if r["kind"] == "validated")
    assert (validated["outcome"], validated["flaky"]) == ("passed", [FLAKY_STEP])
    [event] = [e for e in run.state()["events"] if e["type"] == "flaky"]
    assert (event["branch"], event["open"], event["steps"]) == (
        "feat/export-csv",
        True,
        [FLAKY_STEP],
    )
    assert event["logPath"] == "/loam/logs/run-1.log"
    body = run.world_data()["prs"]["600"]["body"]
    assert f"passed only after a single retry: `{FLAKY_STEP}`" in body
    # Read from the validate step's whole log, page by page, never only its tail.
    reads = [args for name, args in host.calls if name == "run-log"]
    assert {args["step"] for args in reads} == {"validate"}
    assert len(reads) == 3 and reads[0]["cursor"] is None


def test_a_machine_run_without_flaky_lines_records_no_flake(make_run, tmp_path: Path):
    run = make_run("running")
    _single_branch(run)
    host = FakeLoamOsHost(tmp_path)
    host.log_lines["run-1"] = ["[verify] summary", "  pass  40s  check (ci.yml)"]
    _step_machine(run, host)
    _step_machine(run, host, advance=15)

    validated = next(r for r in run.store.read_records() if r["kind"] == "validated")
    assert validated["outcome"] == "passed" and "flaky" not in validated
    assert not [e for e in run.state()["events"] if e["type"] == "flaky"]
    assert "retry" not in run.world_data()["prs"]["600"]["body"]
    # A clean pass, not an unread one: the lane read the validate step's log before recording it.
    assert [args["step"] for name, args in host.calls if name == "run-log"] == ["validate"]


def test_a_validate_log_the_host_cannot_give_holds_the_pass_until_it_can(make_run, tmp_path: Path):
    # A pass recorded without its log could be a silent flake: the branch waits for the read.
    run = make_run("running")
    _single_branch(run)
    host = FakeLoamOsHost(tmp_path)
    host.log_lines["run-1"] = FLAKY_LOG
    host.log_outcomes["run-1"] = [WorldError("loopback reset")]
    _step_machine(run, host)
    actions = _step_machine(run, host, advance=15)
    assert any("holding on Loam OS host: run-log run-1" in a for a in actions)
    assert run.state()["queue"][0]["state"] == "validating"
    assert not [r for r in run.store.read_records() if r["kind"] == "validated"]

    _step_machine(run, host, advance=15)
    validated = next(r for r in run.store.read_records() if r["kind"] == "validated")
    assert validated["flaky"] == [FLAKY_STEP]
    assert "machineLogHoldSince" not in run.state()["queue"][0]


def test_a_validate_log_the_host_refuses_for_too_long_pauses_the_lane(make_run, tmp_path: Path):
    run = make_run("running")
    _single_branch(run)
    host = FakeLoamOsHost(tmp_path)
    unavailable = HostCallResult(
        success=False, error_code="RUNTIME_UNAVAILABLE", error_message="runtime down"
    )
    host.log_outcomes["run-1"] = [unavailable] * 10
    _step_machine(run, host)
    _step_machine(run, host, advance=15)
    _step_machine(run, host, advance=31 * 60)
    lane = run.state()["lane"]
    assert lane.get("paused") and "unavailable" in lane.get("pauseReason", "")
    assert not [r for r in run.store.read_records() if r["kind"] == "validated"]


def test_a_retryable_run_log_refusal_holds_the_pass_instead_of_pausing(make_run, tmp_path: Path):
    run = make_run("running")
    _single_branch(run)
    host = FakeLoamOsHost(tmp_path)
    host.log_lines["run-1"] = FLAKY_LOG
    host.log_outcomes["run-1"] = [
        HostCallResult(
            success=False,
            error_code="RECORDS_UNREADABLE",
            error_message="the run's record could not be read",
            retryable=True,
        )
    ]
    _step_machine(run, host)
    _step_machine(run, host, advance=15)
    assert not run.state()["lane"].get("paused")
    assert run.state()["queue"][0]["state"] == "validating"

    _step_machine(run, host, advance=15)
    validated = next(r for r in run.store.read_records() if r["kind"] == "validated")
    assert validated["flaky"] == [FLAKY_STEP]


def test_a_passed_run_whose_log_expired_validates_again(make_run, tmp_path: Path):
    # Loam OS answers an expired log with success, no lines and a LOG_EXPIRED warning: the pass
    # cannot be read for flakes, so the branch is validated again rather than passed unread.
    run = make_run("running")
    _single_branch(run)
    host = FakeLoamOsHost(tmp_path)
    host.log_outcomes["run-1"] = [
        HostCallResult(success=True, data={"lines": []}, warnings=("LOG_EXPIRED",))
    ]
    _step_machine(run, host)
    _step_machine(run, host, advance=15)
    assert not [r for r in run.store.read_records() if r["kind"] == "validated"]
    [rerun] = [r for r in run.store.read_records() if r["kind"] == "rerun"]
    assert rerun["reason"] == "log-expired"
    assert ("mach-1", "log-expired", True) in host.destroyed


def test_a_failed_machine_run_records_the_suites_that_passed_on_their_retry(
    make_run, tmp_path: Path
):
    # One suite passed on its retry and another failed its: verify printed the flaky line and
    # exited non-zero. The slot path records the flake on the failed validation and wakes the
    # foreman; so does the machine path.
    run = make_run("running")
    _single_branch(run)
    host = FakeLoamOsHost(tmp_path)
    host.log_lines["run-1"] = FLAKY_LOG
    _step_machine(run, host)
    host.runs["run-1"].update({"state": "failed", "fault": "branch", "failed": "validate"})
    _step_machine(run, host, advance=15)

    validated = next(r for r in run.store.read_records() if r["kind"] == "validated")
    assert (validated["outcome"], validated["flaky"]) == ("failed", [FLAKY_STEP])
    [event] = [e for e in run.state()["events"] if e["type"] == "flaky"]
    assert event["steps"] == [FLAKY_STEP]
    assert any(e["type"] == "ejected" for e in run.state()["events"])


def test_the_host_client_keeps_a_success_s_warning_codes():
    # run-log answers an expired log as a success with a LOG_EXPIRED warning (runs.rs).
    result = loam_os._extract_command_result(
        {
            "success": True,
            "data": {"lines": []},
            "warnings": [{"code": "LOG_EXPIRED", "message": "removed"}, {"message": "no code"}],
        }
    )
    assert (result.success, result.warnings) == (True, ("LOG_EXPIRED",))


def test_a_failed_run_whose_log_is_refused_holds_then_ejects_once(make_run, tmp_path: Path):
    run = make_run("running")
    _single_branch(run)
    host = FakeLoamOsHost(tmp_path)
    host.log_lines["run-1"] = FLAKY_LOG
    host.log_outcomes["run-1"] = [WorldError("loopback reset")]
    _step_machine(run, host)
    host.runs["run-1"].update({"state": "failed", "fault": "branch", "failed": "validate"})
    _step_machine(run, host, advance=15)
    assert not [r for r in run.store.read_records() if r["kind"] == "validated"]
    assert not [e for e in run.state()["events"] if e["type"] == "ejected"]

    _step_machine(run, host, advance=15)
    _step_machine(run, host, advance=15)
    [validated] = [r for r in run.store.read_records() if r["kind"] == "validated"]
    assert (validated["outcome"], validated["flaky"]) == ("failed", [FLAKY_STEP])
    assert len([e for e in run.state()["events"] if e["type"] == "ejected"]) == 1


def test_a_failed_run_whose_log_expired_validates_again_rather_than_eject(make_run, tmp_path: Path):
    run = make_run("running")
    _single_branch(run)
    host = FakeLoamOsHost(tmp_path)
    host.log_outcomes["run-1"] = [
        HostCallResult(success=True, data={"lines": []}, warnings=("LOG_EXPIRED",))
    ]
    _step_machine(run, host)
    host.runs["run-1"].update({"state": "failed", "fault": "branch", "failed": "validate"})
    _step_machine(run, host, advance=15)
    assert not [e for e in run.state()["events"] if e["type"] == "ejected"]
    [rerun] = [r for r in run.store.read_records() if r["kind"] == "rerun"]
    assert rerun["reason"] == "log-expired"


def test_a_failed_run_that_never_reached_validate_reads_no_validate_log(make_run, tmp_path: Path):
    # run-get lists every step, run or not: a validate row with no exit and no time never ran.
    run = make_run("running")
    _single_branch(run)
    host = FakeLoamOsHost(tmp_path)
    _step_machine(run, host)
    host.runs["run-1"].update(
        {
            "state": "over-limit",
            "limit": "disk",
            "fault": "branch",
            "steps": [{"label": "install", "code": 0}, {"label": "validate"}],
        }
    )
    _step_machine(run, host, advance=15)
    assert ("run-log", {"id": "run-1", "step": "validate", "cursor": None}) not in host.calls
    assert any(e["type"] == "ejected" for e in run.state()["events"])


# ---------------------------------------------------------------------------
# Host measurement in machine mode (lushly-dev/afd#4716)
# ---------------------------------------------------------------------------

GHOSTWHEEL_UNMEASURED = {
    "id": "host-ghostwheel",
    "name": "ghostwheel",
    "cores": 24,
    "memoryGb": 60.5,
    "freeDiskGb": 900.0,
    "missing": [],
    "measured": False,
    "suggestedSlots": 1,
    "probedAt": "2030-01-01T00:00:00Z",
}


def _ghostwheel_run(make_run, **overrides):
    run = make_run(
        "running",
        thisMachine="host-ghostwheel",
        laneHost="host-ghostwheel",
        machines=[GHOSTWHEEL_UNMEASURED],
        host={"freeMemoryGb": 50.23},
        **overrides,
    )
    _single_branch(run)
    return run


def test_a_solo_machine_pass_budgets_a_slot_from_the_machine_limit_not_a_stale_slot_peak(
    make_run, tmp_path: Path
):
    run = _ghostwheel_run(make_run)
    # The reading slot mode left on ghostwheel: 19 runs at a 21.79 GB peak gave one slot.
    with run.store.update("stale slot-mode reading") as state:
        state["lane"]["hostMeasurement"] = {
            "validations": 19,
            "peakMemoryGb": 21.79,
            "availableMemoryGb": 50.23,
            "suggestedSlots": 1,
            "updatedAt": "2030-01-01T00:00:00Z",
        }
    host = FakeLoamOsHost(tmp_path)
    host.machine_memory_limit = 16.0
    _step_machine(run, host)
    # The host's free memory falls well past the machine's limit while it runs (Lushly's lane,
    # say): the slot budget must not follow it.
    run.change_world(host={"freeMemoryGb": 20.0})
    _step_machine(run, host, advance=5)
    run.change_world(host={"freeMemoryGb": 48.0})
    actions = _step_machine(run, host, advance=10)

    assert "measured host capacity: suggestedSlots=2" in actions
    measurement = run.state()["lane"]["hostMeasurement"]
    # (min(60.5, 50.23) - 8) // (16 + 2) = 2; the slot-mode peak and count are dropped. The
    # 30.23 GB drop is above the limit plus overhead, so it budgets nothing (#4761, #4804).
    assert measurement == {
        "mode": "machine",
        "validations": 1,
        "peakMemoryGb": 18.0,
        "machineMemoryGb": 16.0,
        "overheadGb": 2.0,
        "availableMemoryGb": 50.23,
        "suggestedSlots": 2,
        "updatedAt": measurement["updatedAt"],
    }
    [record] = [r for r in run.factory().world.git.host_records() if r.id == "host-ghostwheel"]
    assert (record.measured, record.suggested_slots) == (True, 2)
    validated = next(r for r in run.store.read_records() if r["kind"] == "validated")
    assert validated["memoryLimitGb"] == 16.0
    assert validated["hostMemoryDropGb"] == 30.23
    assert validated["availableMemoryGb"] == 50.23
    entry = run.state()["queue"][0]
    assert not {"baselineFreeMemoryGb", "minFreeMemoryGb", "validationConcurrent"} & set(entry)


def test_an_overlapping_machine_pass_keeps_the_last_solo_available_memory(make_run, tmp_path: Path):
    run = _ghostwheel_run(make_run)
    with run.store.update("an earlier solo machine reading") as state:
        state["lane"]["hostMeasurement"] = {
            "mode": "machine",
            "validations": 3,
            "peakMemoryGb": 18.0,
            "machineMemoryGb": 16.0,
            "overheadGb": 2.0,
            "availableMemoryGb": 50.23,
            "suggestedSlots": 2,
            "updatedAt": "2030-01-01T00:00:00Z",
        }
    host = FakeLoamOsHost(tmp_path)
    host.machine_memory_limit = 12.0
    run.change_world(host={"freeMemoryGb": 30.0})
    _step_machine(run, host)
    # Another validation or base coverage overlapped it, so its start did not read the host's
    # memory alone.
    with run.store.update("overlapped") as state:
        state["queue"][0]["validationConcurrent"] = True
    _step_machine(run, host, advance=15)

    measurement = run.state()["lane"]["hostMeasurement"]
    # The limit is configuration: the new, lower one applies at once.
    assert (measurement["validations"], measurement["peakMemoryGb"]) == (4, 14.0)
    assert measurement["availableMemoryGb"] == 50.23
    assert measurement["suggestedSlots"] == 3
    validated = next(r for r in run.store.read_records() if r["kind"] == "validated")
    assert "hostMemoryDropGb" not in validated and validated["memoryLimitGb"] == 12.0


def test_a_machine_without_a_reported_limit_leaves_the_measurement_alone(make_run, tmp_path: Path):
    run = _ghostwheel_run(make_run)
    host = FakeLoamOsHost(tmp_path)
    _step_machine(run, host)
    _step_machine(run, host, advance=15)
    assert "hostMeasurement" not in run.state()["lane"]


def test_an_overlapping_first_machine_pass_does_not_budget_from_the_hosts_whole_ram(
    make_run, tmp_path: Path
):
    run = _ghostwheel_run(make_run)
    host = FakeLoamOsHost(tmp_path)
    host.machine_memory_limit = 16.0
    _step_machine(run, host)
    with run.store.update("overlapped") as state:
        state["queue"][0]["validationConcurrent"] = True
    _step_machine(run, host, advance=15)
    # No solo reading of free memory yet: nothing to budget from but total RAM, so no reading.
    assert "hostMeasurement" not in run.state()["lane"]
    validated = next(r for r in run.store.read_records() if r["kind"] == "validated")
    assert validated["memoryLimitGb"] == 16.0 and "hostMemoryDropGb" not in validated


def test_a_held_log_keeps_the_host_reading_taken_when_the_run_ended(make_run, tmp_path: Path):
    run = _ghostwheel_run(make_run)
    host = FakeLoamOsHost(tmp_path)
    host.machine_memory_limit = 16.0
    host.log_outcomes["run-1"] = [WorldError("loopback reset")]
    _step_machine(run, host)
    run.change_world(host={"freeMemoryGb": 47.0})
    _step_machine(run, host, advance=15)
    assert run.state()["queue"][0]["machineHostSample"] == [3.23, 50.23]
    # While the log is held, the host does something else: the reading is not stretched.
    run.change_world(host={"freeMemoryGb": 25.0})
    _step_machine(run, host, advance=15)
    validated = next(r for r in run.store.read_records() if r["kind"] == "validated")
    assert (validated["hostMemoryDropGb"], validated["availableMemoryGb"]) == (3.23, 50.23)
    entry = run.state()["queue"][0]
    assert not {"machineHostSample", "minFreeMemoryGb", "baselineFreeMemoryGb"} & set(entry)
    # The 3.23 GB drop budgets a slot at the 12 GB floor: (50.23 - 8) // 12 = 3. A reading
    # stretched to 25 GB free would have budgeted 18 GB and given 2 (lushly-dev/afd#4761).
    measurement = run.state()["lane"]["hostMeasurement"]
    assert (measurement["hostMemoryDropGb"], measurement["suggestedSlots"]) == (3.23, 3)


def test_a_drop_below_the_machines_own_unreclaimable_memory_budgets_nothing(
    make_run, tmp_path: Path
):
    run = _ghostwheel_run(make_run)
    host = FakeLoamOsHost(tmp_path)
    host.machine_memory_limit = 16.0
    host.machine_usage["mach-1"] = {"peakMemoryGb": 16.0, "peakAnonGb": 5.82, "oomKills": 0}
    _step_machine(run, host)
    # Something else freed memory while it ran: the host fell only 3.23 GB.
    run.change_world(host={"freeMemoryGb": 47.0})
    _step_machine(run, host, advance=15)
    measurement = run.state()["lane"]["hostMeasurement"]
    assert "hostMemoryDropGb" not in measurement
    assert (measurement["peakMemoryGb"], measurement["suggestedSlots"]) == (18.0, 2)
    validated = next(r for r in run.store.read_records() if r["kind"] == "validated")
    assert validated["hostMemoryDropGb"] == 3.23


def test_a_solo_machine_pass_budgets_a_slot_from_its_measured_host_drop(make_run, tmp_path: Path):
    run = _ghostwheel_run(make_run)
    host = FakeLoamOsHost(tmp_path)
    host.machine_memory_limit = 16.0
    _step_machine(run, host)
    # The host's free memory falls 11.19 GB while the machine runs alone, as #4414's did.
    run.change_world(host={"freeMemoryGb": 39.04})
    _step_machine(run, host, advance=5)
    run.change_world(host={"freeMemoryGb": 49.0})
    actions = _step_machine(run, host, advance=10)

    measurement = run.state()["lane"]["hostMeasurement"]
    # 11.19 * 1.25 = 13.99 GB per slot, below 16 + 2: (50.23 - 8) // 13.99 = 3.
    assert (measurement["hostMemoryDropGb"], measurement["peakMemoryGb"]) == (11.19, 13.99)
    assert measurement["suggestedSlots"] == 3
    assert "measured host capacity: suggestedSlots=3" in actions


@pytest.mark.parametrize("when", ["start", "during"])
def test_a_runner_job_beside_the_machine_run_discards_its_drop(make_run, tmp_path: Path, when):
    run = _ghostwheel_run(make_run)
    # An earlier solo run read 6.48 GB, as #4414's 14:48Z run did on 2026-12-09 (#4804).
    with run.store.update("earlier solo reading") as state:
        state["lane"]["hostMeasurement"] = {
            "mode": "machine",
            "validations": 1,
            "peakMemoryGb": 8.1,
            "machineMemoryGb": 16.0,
            "overheadGb": 2.0,
            "hostMemoryDropGb": 6.48,
            "hostMemoryDrops": [6.48],
            "availableMemoryGb": 50.23,
            "suggestedSlots": 3,
            "updatedAt": "2030-01-01T00:00:00Z",
        }
    host = FakeLoamOsHost(tmp_path)
    host.machine_memory_limit = 16.0
    if when == "start":
        run.change_world(host={"runnerJobs": 1})
    _step_machine(run, host)
    # A Lushly merge-queue final runs on the host beside the machine (#4359 on 2026-12-09): the
    # host falls 14 GB, under the 18 GB the machine alone could take, so only the job shows it.
    # A job seen only at the start must count on its own.
    run.change_world(host={"freeMemoryGb": 36.23, "runnerJobs": 0 if when == "start" else 1})
    _step_machine(run, host, advance=5)
    run.change_world(host={"freeMemoryGb": 49.0, "runnerJobs": 0})
    _step_machine(run, host, advance=10)

    measurement = run.state()["lane"]["hostMeasurement"]
    assert (measurement["hostMemoryDrops"], measurement["suggestedSlots"]) == ([6.48], 3)
    validated = next(r for r in run.store.read_records() if r["kind"] == "validated")
    assert "hostMemoryDropGb" not in validated


def test_a_run_adopted_after_a_restart_takes_no_host_reading(make_run, tmp_path: Path):
    run = _ghostwheel_run(make_run)
    host = FakeLoamOsHost(tmp_path)
    host.machine_memory_limit = 16.0
    _step_machine(run, host)
    # The lane was stopped meanwhile: the host's low point during the run went unseen.
    lane_process.resume(_machine_factory(run, host))
    _step_machine(run, host, advance=15)
    validated = next(r for r in run.store.read_records() if r["kind"] == "validated")
    assert "hostMemoryDropGb" not in validated and validated["memoryLimitGb"] == 16.0
    # No solo reading and none before it: nothing is measured.
    assert "hostMeasurement" not in run.state()["lane"]


@pytest.mark.parametrize("failure", ["copy", "unknown", "destroy", "lost", "stop", "host", "stale"])
def test_checkpoint_recovery_does_not_blacklist_host_failures(
    make_run, tmp_path, monkeypatch, failure
):
    run = make_run("running")
    host = CheckpointHost(tmp_path)
    with run.store.update("idle") as state:
        state["queue"].clear()
    _step_machine(run, host)
    with monkeypatch.context() as patch:
        if failure in ("copy", "unknown"):
            patch.setattr(
                host,
                "checkpoint_create",
                lambda machine: HostCallResult(
                    success=False,
                    error_code="RECORDS_UNWRITABLE" if failure == "copy" else "OUTCOME_UNKNOWN",
                    retryable=failure == "copy",
                ),
            )
        if failure == "destroy":
            host.destroy_queue.append(HostCallResult(success=True, data={"destroyed": False}))
        if failure == "lost":
            host.runs["run-1"]["state"] = "lost"
        if failure == "host":
            host.runs["run-1"].update(state="failed", fault="host")
        if failure == "stop":
            host.runs["run-1"]["stopUnconfirmed"] = True
        if failure == "stale":
            patch.setattr(
                host,
                "checkpoint_create",
                lambda machine: HostCallResult(
                    success=True, data={"checkpoint": {"current": False, "stale": True}}
                ),
            )
        actions = _step_machine(run, host, advance=20)
        if failure == "stale":
            assert "checkpoint refused: not-current" in actions
    lane = run.state()["lane"]
    assert not lane.get("checkpointFailedHead")
    if failure in ("copy", "unknown", "destroy"):
        assert lane["checkpointBuild"]["machineId"] == "mach-1"
        lane_process.resume(_machine_factory(run, host))
        _step_machine(run, host, advance=20)
        assert host.current == "main-0" and not host.machines
        assert len(host.requests("run-start")) == 1
    else:
        assert not lane.get("checkpointHead") and not host.current
        _step_machine(run, host, advance=65)
        assert len(host.requests("run-start")) == 2


@pytest.mark.parametrize("free", [7, 12, 31])
def test_current_memory_gates_branch(make_run, tmp_path, free):
    run = make_run("running")
    host = CheckpointHost(tmp_path)
    host.status_data["capacity"]["machines"]["max"] = 3
    run.change_world(host={"freeMemoryGb": 40})
    with run.store.update("idle") as state:
        queue = state["queue"][:1]
        state["queue"].clear()
        state["lane"].update(checkpointMinFreeGb=36, checkpointLimitGb=16)
    _step_machine(run, host)
    with run.store.update("arrival") as state:
        state["queue"].extend(queue)
    run.change_world(host={"freeMemoryGb": free})
    _step_machine(run, host, advance=5)
    assert run.state()["queue"][0]["state"] == "queued"
    if free < 8:
        assert not run.state()["lane"].get("checkpointMinFreeGb")
        assert not run.state()["lane"]["checkpointBuild"]["parallel"]


def test_checkpoint_image_override_must_match_pinned_digest(make_run, tmp_path):
    run = make_run("running")
    host = CheckpointHost(tmp_path)
    with run.store.update("idle") as state:
        state["queue"].clear()
    host.status_data["images"].append({"name": "other", "digest": "sha256:" + "b" * 64})
    _step_machine(run, host, machine_image="other")
    assert not host.machines


def test_current_without_build_steps(make_run, tmp_path):
    run = make_run("running")
    host = CheckpointHost(tmp_path)
    host.status_data["repositories"][0].pop("checkpointSteps")
    _step_machine(run, host)
    assert host.requests("machine-create")[0]["checkpoint"] == "current"


def test_pending_checkpoint_keeps_timeout(make_run, tmp_path, monkeypatch):
    run = make_run("running")
    host = CheckpointHost(tmp_path)
    with run.store.update("idle") as state:
        state["queue"].clear()
    host.create_queue = [HostCallResult(success=False, error_code="HOST_FULL")] * 2
    _step_machine(run, host)
    assert run.state()["lane"]["checkpointPending"]["machineHoldSince"]
    with monkeypatch.context() as patch:
        patch.setattr(
            host,
            "checkpoint_list",
            lambda repo: HostCallResult(success=False, error_code="RUNTIME_UNAVAILABLE"),
        )
        _step_machine(run, host, advance=200)
    _step_machine(run, host, advance=2000)
    assert (
        run.state()["lane"]["paused"] and "unavailable/full" in run.state()["lane"]["pauseReason"]
    )


@pytest.mark.parametrize("waiting", [True, False])
def test_checkpoint_slot_release_and_dial(make_run, tmp_path, waiting):
    run = make_run("running")
    host = CheckpointHost(tmp_path)
    host.default_run_state = "running"
    host.status_data["capacity"]["machines"]["max"] = 3
    run.change_world(host={"freeMemoryGb": 64}, checkouts={"1": {"branch": "fix/retry-backoff"}})
    with run.store.update("idle") as state:
        queue = state["queue"][:1]
        state["queue"].clear()
        state["lane"].update(checkpointMinFreeGb=36, checkpointLimitGb=16)
    _step_machine(run, host)
    assert run.state()["lane"]["checkpointBuild"]["parallel"]
    with run.store.update("retained validation") as state:
        state["queue"].extend(queue)
        state["queue"].append(
            dict(
                branch="fix/retry-backoff",
                head="c3d4e5f",
                state="validated",
                base="main-0",
                attempt=1,
                slot="1",
                machineId="mach-held",
                laneRuns=[],
            )
        )
        if not waiting:
            state["dials"]["lane.slots"] = 2
    host.machines["mach-held"] = dict(id="mach-held", state="ready", runs=[])
    host.destroy_queue.append(HostCallResult(success=True, data={"destroyed": False}))
    from botcore_factory.lane import Step

    def admit():
        factory = _machine_factory(run, host)
        with factory.store.update("check waiting slot") as state:
            Step(factory, state).start_validations()

    admit()
    assert run.state()["queue"][1]["machineId"] == "mach-held"
    assert len(host.requests("run-start")) == 1
    admit()
    assert len(host.requests("run-start")) == (2 if waiting else 1)
    assert ("mach-held" in host.machines) is not waiting


@pytest.mark.parametrize(
    "missing", ["slots", "measurement", "capacity", "size", "image", "higher-limit"]
)
def test_checkpoint_rechecks_evidence_on_branch_arrival(make_run, tmp_path, missing):
    run = make_run("running")
    host = CheckpointHost(tmp_path)
    host.status_data["capacity"]["machines"]["max"] = 3
    run.change_world(host={"freeMemoryGb": 64})
    with run.store.update("idle") as state:
        queue = state["queue"][:1]
        state["queue"].clear()
        state["lane"].update(checkpointMinFreeGb=36, checkpointLimitGb=16)
    _step_machine(run, host)
    with run.store.update("branch arrives") as state:
        assert state["lane"]["checkpointBuild"]["parallel"]
        state["queue"].extend(queue)
        if missing == "slots":
            state["lane"]["checkpointBuild"].pop("slots")
        if missing == "measurement":
            state["lane"].pop("checkpointMinFreeGb")
    if missing == "capacity":
        host.status_data.pop("capacity")
    if missing == "size":
        host.status_data["sizes"][0].pop("memoryGb")
    if missing == "image":
        host.status_data["images"][0].pop("digest")
    if missing == "higher-limit":
        host.status_data["sizes"][0]["memoryGb"] = 18
    _step_machine(run, host, advance=5)
    assert not run.state()["lane"]["paused"]
    assert len(host.requests("run-start")) == 1


def test_checkpoint_host_recovers_during_coverage(make_run, tmp_path):
    run = make_run("running")
    host = CheckpointHost(tmp_path)
    full = HostCallResult(success=False, error_code="HOST_FULL")
    with run.store.update("idle") as state:
        state["queue"].clear()
    host.create_queue.append(full)
    _step_machine(run, host)
    assert run.state()["lane"]["checkpointPending"]["machineHoldSince"]
    with run.store.update("coverage due") as state:
        state["lane"]["mergedSinceCoverage"] = [101]
        state["lane"]["gateOwed"] = [101]
    _step_machine(run, host, advance=20, coverage=["pnpm", "check:all"])
    assert run.state()["lane"]["coverage"]["machineId"]
    host.create_queue.append(full)
    _step_machine(run, host, advance=2000, coverage=["pnpm", "check:all"])
    assert not run.state()["lane"]["paused"]
    assert run.state()["lane"]["checkpointPending"]["machineHoldSince"]


def test_checkpoint_branch_over_limit_stays_failed(make_run, tmp_path):
    run = make_run("running")
    host = CheckpointHost(tmp_path)
    with run.store.update("idle") as state:
        state["queue"].clear()
    _step_machine(run, host)
    host.runs["run-1"].update(state="over-limit", fault="branch")
    _step_machine(run, host, advance=20)
    _step_machine(run, host, advance=65)
    assert not host.machines and len(host.requests("run-start")) == 1


def test_checkpoint_requires_matching_base(make_run, tmp_path):
    run = make_run("running")
    host = CheckpointHost(tmp_path)
    host.status_data["repositories"][0]["base"] = "different"
    with run.store.update("idle") as state:
        state["queue"].clear()
    _step_machine(run, host)
    assert not host.requests("machine-create")


def test_checkpoint_counts_new_branch_before_memory_sample(make_run, tmp_path):
    run = make_run("running")
    host = CheckpointHost(tmp_path)
    host.status_data["capacity"]["machines"]["max"] = 3
    run.change_world(host={"freeMemoryGb": 36})
    with run.store.update("measured") as state:
        state["lane"].update(checkpointMinFreeGb=36, checkpointLimitGb=16)
    _step_machine(run, host)
    assert run.state()["queue"][0]["state"] == "validating"
    assert not run.state()["lane"].get("checkpointBuild")


def test_checkpoint_waits_before_review(make_run, tmp_path, monkeypatch):
    from botcore_factory.lane import Step

    run = make_run("running")
    host = CheckpointHost(tmp_path)
    with run.store.update("awaiting cleanup") as state:
        state["lane"]["checkpointBuild"] = dict(parallel=True, cleanup="passed", machineId="held")
    monkeypatch.setattr(
        Step, "review_verified", lambda *args: pytest.fail("reviewed while blocked")
    )
    factory = _machine_factory(run, host)
    with factory.store.update("admit") as state:
        Step(factory, state).start_validations()


def test_checkpoint_capable_host_is_inert_on_default_restart(make_run, tmp_path, monkeypatch):
    run = make_run("running")
    host = CheckpointHost(tmp_path)

    def unwanted(*args, **kwargs):
        pytest.fail("checkpoint call without lane opt-in")

    monkeypatch.setattr(host, "checkpoint_list", unwanted)
    monkeypatch.setattr(host, "checkpoint_create", unwanted)
    factory = run.factory(target=example_repository(tmp_path / "repo"))
    factory.config = factory.config.model_copy(
        update={"validate_in": "machine", "machine_repository": "example"}
    )
    factory.world = dataclasses.replace(factory.world, loam_os=host)
    with run.store.update("idle on a two-machine host") as state:
        queue = state["queue"][:1]
        state["queue"].clear()
        state["lane"].update(checkpointMinFreeGb=64, checkpointLimitGb=16)
    lane_process.require_machine_host(factory, "retry")
    lane_process.resume(factory)
    step(factory)
    assert not host.requests("machine-create")
    with run.store.update("branch arrives") as state:
        state["queue"].extend(queue)
    step(factory)
    assert [c["checkpoint"] for c in host.requests("machine-create")] == [None]
    assert run.state()["queue"][0]["state"] == "validating"


def test_missing_measurement_before_review(make_run, tmp_path, monkeypatch):
    from botcore_factory.lane import Step

    run = make_run("running")
    host = CheckpointHost(tmp_path)
    host.status_data["capacity"]["machines"]["max"] = 3
    run.change_world(host={"freeMemoryGb": 64})
    with run.store.update("parallel build without saved minimum") as state:
        state["lane"]["checkpointBuild"] = dict(parallel=True, slots=1, machineId="mach-1")
    reviews = []

    def review(*args):
        reviews.append(1)
        return False

    monkeypatch.setattr(Step, "review_verified", review)
    factory = _machine_factory(run, host)
    with factory.store.update("admit") as state:
        Step(factory, state).start_validations()
        assert not reviews
        state["lane"].update(checkpointMinFreeGb=36, checkpointLimitGb=16)
        Step(factory, state).start_validations()
        assert reviews


def test_disabling_checkpoints_only_cleans_up_previous_machine(make_run, tmp_path):
    run = make_run("running")
    host = CheckpointHost(tmp_path)
    with run.store.update("idle") as state:
        state["queue"].clear()
    _step_machine(run, host)
    factory = _machine_factory(run, host, machine_checkpoints=False)
    lane_process.resume(factory)
    _step_machine(run, host, advance=65, machine_checkpoints=False)
    assert not host.machines and not host.requests("checkpoint-create")
    assert len(host.requests("run-start")) == 1


@pytest.mark.parametrize("operation", ["create", "destroy"])
def test_checkpoint_unknown_machine_outcome(make_run, tmp_path, operation):
    run = make_run("running")
    host = CheckpointHost(tmp_path)
    unknown = HostCallResult(success=False, error_code="OUTCOME_UNKNOWN")
    if operation == "create":
        host.create_queue.append(unknown)
    else:
        with run.store.update("idle") as state:
            state["queue"].clear()
        _step_machine(run, host)
        host.destroy_queue.append(unknown)
    _step_machine(run, host, advance=20)
    assert not run.state()["lane"]["paused"]
    if operation == "create":
        assert not host.machines and not run.state()["lane"].get("checkpointBuild")
    if operation == "destroy":
        assert run.state()["lane"]["checkpointBuild"]["machineId"] == "mach-1"
    _step_machine(run, host, advance=20)
    if operation == "create":
        assert run.state()["queue"][0]["state"] == "validating"
    else:
        assert not host.machines and not run.state()["lane"].get("checkpointBuild")


@pytest.mark.parametrize("command", ["lane_drop", "lane_enqueue"])
def test_replacing_a_validating_entry_stops_its_machine_run(make_run, tmp_path, command):
    """#5960: lane_drop is the control; lane_enqueue must also stop the Loam OS run, destroy its
    machine and release its slot hold."""
    from test_lane import entry_of

    from botcore_factory.queue import enqueue

    front = "feat/export-csv"
    run, host = make_run("running"), FakeLoamOsHost(tmp_path)
    _step_machine(run, host)
    assert entry_of(run, front)["machineRun"] == "run-1"
    assert [h["id"] for h in run.world_data()["hostLock"]["owner"]["holds"]] == ["slot:1"]
    if command == "lane_drop":
        drop(_machine_factory(run, host), front, "superseded")
    else:
        moved = {"head": "e5f6a7b", "review": {"head": "e5f6a7b"}}
        run.change_world(worktrees={"wt/export-csv": moved})
        enqueue(_machine_factory(run, host), "wt/export-csv", "t", None)
    assert [run_id for run_id, _ in host.stopped] == ["run-1"], (host.stopped, host.destroyed)
    assert [machine for machine, *_ in host.destroyed] == ["mach-1"]
    assert run.world_data()["hostLock"]["owner"] is None


@pytest.mark.parametrize("failure", ["run-stop-error", "destroy-unconfirmed"])
def test_replacing_a_validating_entry_keeps_slot_when_machine_stop_is_unconfirmed(
    make_run, tmp_path, failure
):
    """#5960: if Loam OS cannot confirm the old run stopped or its machine destroyed, enqueue
    refuses and keeps the slot held so no other branch takes it."""
    from test_lane import entry_of

    from botcore_factory.queue import enqueue

    front, nxt = "feat/export-csv", "fix/retry-backoff"
    run, host = make_run("running"), FakeLoamOsHost(tmp_path)
    host.default_run_state = "running"
    _step_machine(run, host)
    assert entry_of(run, front)["machineRun"] == "run-1"
    if failure == "run-stop-error":
        host.stop_queue.append(
            HostCallResult(success=False, error_code="RUNTIME_UNAVAILABLE", error_message="busy")
        )
    else:
        # Both enqueue's destroy and the next poll's destroy remain unconfirmed.
        host.destroy_queue.extend(
            [
                HostCallResult(success=True, data={"destroyed": False}),
                HostCallResult(success=True, data={"destroyed": False}),
            ]
        )

    moved = {"head": "e5f6a7b", "review": {"head": "e5f6a7b"}}
    run.change_world(worktrees={"wt/export-csv": moved})
    with pytest.raises(Refusal) as exc_info:
        enqueue(_machine_factory(run, host), "wt/export-csv", "t", None)
    assert exc_info.value.code == "VALIDATION_STOP_UNCONFIRMED"
    assert entry_of(run, front)["state"] == "validating"
    assert entry_of(run, front)["slot"] == "1"
    assert entry_of(run, front)["machineId"] == "mach-1"
    assert [h["id"] for h in run.world_data()["hostLock"]["owner"]["holds"]] == ["slot:1"]
    actions = _step_machine(run, host, advance=20)
    assert not any(nxt in a and "validating" in a for a in actions), actions
    assert entry_of(run, front)["state"] == "validating"
    assert entry_of(run, front)["slot"] == "1"
    assert entry_of(run, front)["machineId"] == "mach-1"
    assert [h["id"] for h in run.world_data()["hostLock"]["owner"]["holds"]] == ["slot:1"]


def test_replacing_a_validating_entry_accepts_stop_unconfirmed_when_destroy_confirms(
    make_run, tmp_path
):
    """Loam OS documents that machine-destroy confirming the container gone releases a run whose
    run-stop answered stopUnconfirmed."""
    from test_lane import entry_of

    from botcore_factory.queue import enqueue

    front = "feat/export-csv"
    run, host = make_run("running"), FakeLoamOsHost(tmp_path)
    _step_machine(run, host)
    host.stop_queue.append(
        HostCallResult(success=True, data={"run": {"id": "run-1", "stopUnconfirmed": True}})
    )
    moved = {"head": "e5f6a7b", "review": {"head": "e5f6a7b"}}
    run.change_world(worktrees={"wt/export-csv": moved})
    enqueue(_machine_factory(run, host), "wt/export-csv", "t", None)
    assert [machine for machine, *_ in host.destroyed] == ["mach-1"]
    assert entry_of(run, front)["head"] == "e5f6a7b"
    assert run.world_data()["hostLock"]["owner"] is None


def test_replacing_a_validating_loam_os_entry_without_machine_run_stops_fallback_run(
    make_run, tmp_path
):
    """#5960: a validating entry carrying run='loam-os:<id>' without machineRun still stops that
    Loam OS run when replaced."""
    from botcore_factory.queue import enqueue

    run, host = make_run("running"), FakeLoamOsHost(tmp_path)
    _step_machine(run, host)
    with run.store.update("drop machineRun") as state:
        state["queue"][0].pop("machineRun", None)
    moved = {"head": "e5f6a7b", "review": {"head": "e5f6a7b"}}
    run.change_world(worktrees={"wt/export-csv": moved})
    enqueue(_machine_factory(run, host), "wt/export-csv", "t", None)
    assert [run_id for run_id, _ in host.stopped] == ["run-1"]
    assert [machine for machine, *_ in host.destroyed] == ["mach-1"]


def test_persistently_unconfirmed_machine_destroy_pauses_after_hold_timeout(make_run, tmp_path):
    """#5960: a cancelled run whose machine-destroy stays unconfirmed uses its own hold key so
    answered run-get polls do not reset the hold timer; past MACHINE_HOLD_TIMEOUT_MINUTES it
    pauses the lane while still keeping the slot held."""
    from test_lane import entry_of, events

    from botcore_factory.queue import enqueue

    front = "feat/export-csv"
    run, host = make_run("running"), FakeLoamOsHost(tmp_path)
    host.default_run_state = "running"
    _step_machine(run, host)
    host.destroy_queue.extend(
        [HostCallResult(success=True, data={"destroyed": False}) for _ in range(3)]
    )
    moved = {"head": "e5f6a7b", "review": {"head": "e5f6a7b"}}
    run.change_world(worktrees={"wt/export-csv": moved})
    with pytest.raises(Refusal):
        enqueue(_machine_factory(run, host), "wt/export-csv", "t", None)

    # First poll starts the destroy hold; a poll past MACHINE_HOLD_TIMEOUT_MINUTES pauses the lane.
    _step_machine(run, host, advance=20)
    assert not run.state()["lane"]["paused"]
    assert entry_of(run, front).get("machineDestroyHoldSince")
    _step_machine(run, host, advance=31 * 60)
    assert run.state()["lane"]["paused"] is True
    assert events(run, "lane-error")
    assert entry_of(run, front)["state"] == "validating"
    assert entry_of(run, front)["slot"] == "1"
    assert [h["id"] for h in run.world_data()["hostLock"]["owner"]["holds"]] == ["slot:1"]
