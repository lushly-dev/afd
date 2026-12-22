"""Loam OS loopback MCP client, step translation, host checks and external verify-record seam.

Implements the factory's contract with Loam OS (M1 step 11, lushly-dev/afd#2923):
- ``HttpLoamOsHost`` calls the Loam OS host's loopback MCP endpoint after verifying the
  workspace lock (``state/loamos/host.lock``), loopback announcement (``state/loamos/server.json``),
  and Umbel's pre-token loopback challenge (``x-umbel-challenge`` / ``x-umbel-challenge-proof``)
  over the same TCP connection before sending ``state/keys/http.token``.
- ``translate_steps`` turns lane job steps into Loam OS ``run-start`` steps (dropping host
  ``path`` and ``CARGO_TARGET_DIR``, sizing ``timeoutSeconds`` up to 6 hours, and setting each
  step's network policy).
- ``check_host_readiness`` checks ``capacity.machines.max >= lane.slots + 1`` and compares
  the repository's ``.nvmrc`` and ``package.json`` toolchain pins against the configured image's
  toolchain reported by ``host-status``.
- ``verify_machine_push`` runs the two-part hook-free push check: (1) host-observed passing run
  ``state``, ``head``, ``tree``, ``base`` and output SHA-256 match the slot checkout, and
  (2) ``main``'s external ``acceptRecord`` script (run from the clean ``review`` slot at ``base``)
  accepts the external verify record for the slot's identity and intended ref update.
"""

from __future__ import annotations

import hashlib
import hmac
import http.client
import json
import os
import re
import secrets
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from botcore_factory.adapter import MAX_MACHINE_TIMEOUT_SECONDS, FactoryConfig, is_loopback_host
from botcore_factory.world import (
    Git,
    HostCallResult,
    LoamOsHost,
    Processes,
    WorldError,
    nvmrc_version,
)

#: MCP protocol version spoken with Loam OS's stateless HTTP endpoint.
PROTOCOL_VERSION = "2026-07-28"
#: Umbel's pre-token loopback challenge headers (endpoints/umbel/src/surfaces/http.rs).
CHALLENGE_HEADER = "x-umbel-challenge"
CHALLENGE_PROOF_HEADER = "x-umbel-challenge-proof"
CHALLENGE_DOMAIN = b"umbel-loopback-challenge-v1\0"
#: Default per-step network policies (validate under ``none`` per 2026-11-30 measurement).
DEFAULT_STEP_POLICIES: dict[str, str] = {
    "install": "registries",
    "validate": "none",
    "coverage": "none",
}
#: Default per-step timeouts in seconds (6 hours for validate/coverage per M1 plan).
DEFAULT_STEP_TIMEOUTS: dict[str, int] = {
    "install": 1800,
    "validate": MAX_MACHINE_TIMEOUT_SECONDS,
    "coverage": MAX_MACHINE_TIMEOUT_SECONDS,
}
#: Default verify-record output name requested in ``run-start``.
VERIFY_RECORD_OUTPUT = "verify-record"
#: A run-start step's limits (endpoints/loam-os/schemas/run-start.input.json): its arguments,
#: the program included, and the characters of each.
MAX_STEP_ARGS = 256
MAX_STEP_ARG_CHARS = 4096
#: Default external verify-record checker run from the clean review slot at ``base``.
DEFAULT_VERIFY_RECORD_CHECK: tuple[str, ...] = (
    "node",
    "scripts/verify-record-check.mjs",
    "--record",
    "{record_file}",
    "--worktree",
    "{worktree}",
    "--updates",
    "{updates}",
)
#: Exit code returned by ``scripts/verify-record-check.mjs`` on refusal.
VERIFY_RECORD_REFUSED = 3
VERIFY_RECORD_TIMEOUT_SECONDS = 60
#: Maximum bytes read from an HTTP reply from the Loam OS host.
MAX_RESPONSE_BYTES = 16 * 1024 * 1024
#: Maximum bytes drained from the pre-token loopback challenge reply.
CHALLENGE_MAX_BYTES = 65536
ZERO_SHA = "0" * 40
_VERSION_RE = re.compile(r"(\d+)(?:\.(\d+))?(?:\.(\d+))?")
_HEX_LOWER = frozenset("0123456789abcdef")
_LANE_SIDE_VERIFY_REFUSALS = (
    "over a day old",
    "merge base with origin/main moved",
    "uncommitted changes",
    "not the checked-out commit",
)


def extract_file_location(raw: Any) -> str | None:
    """Extract a host file path from Loam OS's ``{"kind": "file", "path": "..."}`` object."""
    if isinstance(raw, dict) and raw.get("kind") == "file":
        path = raw.get("path")
        if isinstance(path, str) and path:
            return path
    return None


def repository_name(config: FactoryConfig, full_repo: str) -> str:
    """Loam OS repository key: explicit ``machine_repository`` or the repo's short name."""
    if config.machine_repository:
        return config.machine_repository
    return full_repo.rsplit("/", 1)[-1]


def default_workspace(config: FactoryConfig) -> Path:
    """Resolve the Loam OS workspace path from config, env, or ``~/loam-os``."""
    raw = config.machine_workspace or os.environ.get("LOAM_OS_WORKSPACE")
    return Path(raw).expanduser() if raw else Path.home() / "loam-os"


def _valid_http_path(path: str) -> bool:
    if not path.startswith("/") or "?" in path or "#" in path:
        return False
    return not any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in path)


def loopback_challenge_proof(token: str, nonce_hex: str, host: str, port: int) -> str:
    """Compute Umbel's ``HMAC-SHA256(SHA-256(token), domain || addr || NUL || nonce)``."""
    nonce = bytes.fromhex(nonce_hex)
    key = hashlib.sha256(token.encode("utf-8")).digest()
    addr = f"[{host}]:{port}" if ":" in host else f"{host}:{port}"
    message = CHALLENGE_DOMAIN + addr.encode("utf-8") + b"\0" + nonce
    return hmac.new(key, message, hashlib.sha256).hexdigest()


def _host_lock_held(lock_path: Path) -> bool:
    """Whether a live Loam OS host holds an exclusive lock on ``lock_path``."""
    if not lock_path.exists():
        return False
    try:
        with lock_path.open("rb") as handle:
            if sys.platform == "win32":
                import msvcrt

                try:
                    msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                    msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
                    return False
                except OSError:
                    return True
            else:
                import fcntl

                try:
                    fcntl.flock(handle.fileno(), fcntl.LOCK_SH | fcntl.LOCK_NB)
                    fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
                    return False
                except BlockingIOError:
                    return True
    except OSError as exc:
        raise WorldError(f"Could not check Loam OS host lock {lock_path}: {exc}") from exc


def _parse_socket_addr(address: str) -> tuple[str, int]:
    """Parse ``ip:port`` or ``[ipv6]:port`` into ``(host, port)``."""
    if address.startswith("["):
        host, sep, port_str = address[1:].partition("]:")
        if not sep:
            raise WorldError(f"Malformed IPv6 socket address in server.json: {address!r}")
    else:
        host, sep, port_str = address.rpartition(":")
        if not sep:
            raise WorldError(f"Malformed socket address in server.json: {address!r}")
    try:
        port = int(port_str)
    except ValueError as exc:
        raise WorldError(f"Invalid port in server.json: {address!r}") from exc
    if not (1 <= port <= 65535) or not is_loopback_host(host):
        raise WorldError(f"Loam OS address must be loopback with a valid port, got {address!r}")
    return host, port


@dataclass(frozen=True)
class Endpoint:
    """Resolved loopback MCP endpoint and bearer token for a Loam OS host."""

    host: str
    port: int
    path: str
    token: str


def discover_endpoint(workspace: Path, explicit_url: str | None = None) -> Endpoint:
    """Discover the running Loam OS host's loopback endpoint and bearer token."""
    state = workspace / "state"
    token_path = state / "keys" / "http.token"
    if explicit_url is None:
        lock_path = state / "loamos" / "host.lock"
        if not _host_lock_held(lock_path):
            raise WorldError(f"No Loam OS host holds {lock_path}; start the loam-os service")
        server_path = state / "loamos" / "server.json"
        try:
            announced = json.loads(server_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise WorldError(f"Could not read Loam OS announcement {server_path}: {exc}") from exc
        if not isinstance(announced, dict) or announced.get("v") != 1:
            raise WorldError(f"Unsupported Loam OS announcement version in {server_path}")
        host, port = _parse_socket_addr(str(announced.get("address", "")))
        path = str(announced.get("path", ""))
        if not _valid_http_path(path):
            raise WorldError(f"Invalid MCP path {path!r} in {server_path}")
    else:
        parsed = urlparse(explicit_url)
        if (
            parsed.scheme != "http"
            or not parsed.hostname
            or not is_loopback_host(parsed.hostname)
            or not parsed.port
        ):
            raise WorldError(f"Loam OS machine_url must be loopback http://, got {explicit_url!r}")
        host, port = parsed.hostname, parsed.port
        path = parsed.path or "/mcp"
        if not _valid_http_path(path):
            raise WorldError(f"Invalid MCP path {path!r} in machine_url")
    try:
        token = token_path.read_text(encoding="utf-8").strip()
    except OSError as exc:
        raise WorldError(f"Could not read Loam OS bearer token {token_path}: {exc}") from exc
    if not token:
        raise WorldError(f"Loam OS bearer token {token_path} is empty")
    return Endpoint(host=host, port=port, path=path, token=token)


def _extract_command_result(payload: dict[str, Any]) -> HostCallResult:
    """Parse an AFD CommandResult object into :class:`HostCallResult`."""
    if not isinstance(payload, dict) or "success" not in payload:
        raise WorldError("Loam OS host answered without an AFD CommandResult envelope")
    ok = bool(payload["success"])
    if ok:
        data = payload.get("data")
        raw_warnings = payload.get("warnings")
        warnings = tuple(
            str(item["code"])
            for item in (raw_warnings if isinstance(raw_warnings, list) else [])
            if isinstance(item, dict) and item.get("code")
        )
        return HostCallResult(
            success=True, data=data if isinstance(data, dict) else {}, warnings=warnings
        )
    err = payload.get("error")
    if not isinstance(err, dict):
        return HostCallResult(success=False, error_code="UNKNOWN_ERROR", error_message="failed")
    details = err.get("details")
    return HostCallResult(
        success=False,
        error_code=str(err.get("code") or "UNKNOWN_ERROR"),
        error_message=str(err.get("message") or ""),
        error_suggestion=str(err.get("suggestion") or ""),
        error_details=details if isinstance(details, dict) else {},
        retryable=bool(err.get("retryable", False)),
    )


def _parse_mcp_response(raw_text: str) -> HostCallResult:
    """Extract the AFD CommandResult from a JSON-RPC or SSE MCP tools/call response."""
    text = raw_text.strip()
    rpc: dict[str, Any] | None = None
    if text.startswith("data:") or "\ndata:" in text:
        for line in text.splitlines():
            if not line.startswith("data:"):
                continue
            payload = line[5:].strip()
            if not payload:
                continue
            try:
                candidate = json.loads(payload)
            except ValueError:
                continue
            if isinstance(candidate, dict) and ("result" in candidate or "error" in candidate):
                rpc = candidate
                break
        if rpc is None:
            raise WorldError("Loam OS host SSE stream carried no JSON-RPC result or error")
    else:
        try:
            parsed_rpc = json.loads(text)
        except ValueError as exc:
            raise WorldError(f"Loam OS host returned invalid JSON: {exc}") from exc
        if not isinstance(parsed_rpc, dict):
            raise WorldError("Loam OS host returned a non-object JSON-RPC message")
        rpc = parsed_rpc
    if "error" in rpc and rpc["error"] is not None:
        err = rpc["error"]
        msg = err.get("message", str(err)) if isinstance(err, dict) else str(err)
        raise WorldError(f"Loam OS MCP JSON-RPC error: {msg}")
    result = rpc.get("result")
    if not isinstance(result, dict):
        raise WorldError("Loam OS host JSON-RPC reply lacked a result object")
    structured = result.get("structuredContent")
    if isinstance(structured, dict) and "success" in structured:
        return _extract_command_result(structured)
    content = result.get("content")
    if isinstance(content, list):
        for item in content:
            if isinstance(item, dict) and isinstance(item.get("text"), str):
                try:
                    parsed = json.loads(item["text"])
                except ValueError:
                    continue
                if isinstance(parsed, dict) and "success" in parsed:
                    return _extract_command_result(parsed)
    raise WorldError("Loam OS host tool result carried no AFD CommandResult")


class HttpLoamOsHost:
    """Loopback HTTP MCP client for a Loam OS host (implements :class:`LoamOsHost`)."""

    def __init__(
        self,
        workspace: Path,
        *,
        explicit_url: str | None = None,
        timeout: float = 60.0,
    ) -> None:
        self.workspace = workspace
        self.explicit_url = explicit_url
        self.timeout = timeout

    def _call(self, command: str, input_data: dict[str, Any]) -> HostCallResult:
        endpoint = discover_endpoint(self.workspace, self.explicit_url)
        host_header = (
            f"[{endpoint.host}]:{endpoint.port}"
            if ":" in endpoint.host
            else f"{endpoint.host}:{endpoint.port}"
        )
        conn = http.client.HTTPConnection(endpoint.host, endpoint.port, timeout=self.timeout)
        try:
            # Verify the peer holds http.token BEFORE sending Authorization on the same socket.
            nonce = secrets.token_hex(32)
            conn.request(
                "GET",
                "/health",
                headers={"Host": host_header, CHALLENGE_HEADER: nonce},
            )
            challenge_resp = conn.getresponse()
            challenge_body = challenge_resp.read(CHALLENGE_MAX_BYTES + 1)
            if len(challenge_body) > CHALLENGE_MAX_BYTES:
                raise WorldError(
                    f"Loam OS host at {host_header} sent an oversized challenge response"
                )
            if challenge_resp.status != 401:
                raise WorldError(
                    f"Loam OS host at {host_header} answered host challenge with HTTP "
                    f"{challenge_resp.status} instead of 401, so the token was not sent"
                )
            if challenge_resp.will_close or conn.sock is None:
                raise WorldError(
                    f"Loam OS host at {host_header} closed connection after challenge, so the "
                    "token was not sent"
                )
            proof = (challenge_resp.getheader(CHALLENGE_PROOF_HEADER) or "").strip()
            if len(proof) != 64 or not all(ch in _HEX_LOWER for ch in proof):
                raise WorldError(
                    f"Loam OS host at {host_header} failed pre-token loopback challenge "
                    "verification"
                )
            peer = conn.sock.getpeername()
            expected = loopback_challenge_proof(endpoint.token, nonce, str(peer[0]), int(peer[1]))
            if not hmac.compare_digest(proof, expected):
                raise WorldError(
                    f"Loam OS host at {host_header} failed pre-token loopback challenge "
                    "verification"
                )
            # Refuse any silent reconnect: Authorization MUST go over the verified TCP socket.
            conn.auto_open = 0
            body = json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": {
                        "name": "afd-call",
                        "arguments": {"command": command, "input": input_data},
                        "_meta": {
                            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
                            "io.modelcontextprotocol/clientCapabilities": {},
                        },
                    },
                }
            ).encode("utf-8")
            conn.request(
                "POST",
                endpoint.path,
                body=body,
                headers={
                    "Host": host_header,
                    "Content-Type": "application/json",
                    "Accept": "application/json, text/event-stream",
                    "Authorization": f"Bearer {endpoint.token}",
                    "MCP-Protocol-Version": PROTOCOL_VERSION,
                    "MCP-Method": "tools/call",
                    "MCP-Name": "afd-call",
                },
            )
            resp = conn.getresponse()
            raw = resp.read(MAX_RESPONSE_BYTES + 1)
            if len(raw) > MAX_RESPONSE_BYTES:
                raise WorldError(f"Loam OS host reply exceeded {MAX_RESPONSE_BYTES} bytes")
            text = raw.decode("utf-8", errors="replace")
            if resp.status == 401:
                raise WorldError(f"Loam OS host at {host_header} refused bearer token (HTTP 401)")
            if resp.status != 200:
                raise WorldError(
                    f"Loam OS host at {host_header} returned HTTP {resp.status}: {text[:200]}"
                )
            return _parse_mcp_response(text)
        except (OSError, http.client.HTTPException) as exc:
            raise WorldError(f"Loam OS host at {host_header} could not be reached: {exc}") from exc
        finally:
            conn.close()

    def host_status(self) -> HostCallResult:
        return self._call("host-status", {})

    def checkpoint_list(self, repository: str) -> HostCallResult:
        return self._call("checkpoint-list", {"repository": repository})

    def checkpoint_create(self, machine: str) -> HostCallResult:
        return self._call("checkpoint-create", {"machine": machine})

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
        payload: dict[str, Any] = {"repository": repository, "for": branch}
        if image is not None:
            payload["image"] = image
        if size is not None:
            payload["size"] = size
        if ttl_minutes is not None:
            payload["ttlMinutes"] = ttl_minutes
        if checkpoint is not None:
            payload["checkpoint"] = checkpoint
        return self._call("machine-create", payload)

    def machine_get(self, machine_id: str) -> HostCallResult:
        return self._call("machine-get", {"id": machine_id})

    def machine_list(
        self,
        *,
        repository: str | None = None,
        branch: str | None = None,
        state: str | None = None,
    ) -> HostCallResult:
        payload: dict[str, Any] = {}
        if repository is not None:
            payload["repository"] = repository
        if branch is not None:
            payload["for"] = branch
        if state is not None:
            payload["state"] = state
        return self._call("machine-list", payload)

    def machine_destroy(
        self, machine_id: str, *, reason: str | None = None, force: bool = False
    ) -> HostCallResult:
        payload: dict[str, Any] = {"id": machine_id}
        if reason is not None:
            payload["reason"] = reason
        if force:
            payload["force"] = True
        return self._call("machine-destroy", payload)

    def run_start(
        self,
        *,
        machine: str,
        head: str,
        base: str,
        steps: Sequence[dict[str, Any]],
        outputs: Sequence[dict[str, str]] = (),
    ) -> HostCallResult:
        payload: dict[str, Any] = {
            "machine": machine,
            "head": head,
            "base": base,
            "steps": list(steps),
        }
        if outputs:
            payload["outputs"] = list(outputs)
        return self._call("run-start", payload)

    def run_get(self, run_id: str) -> HostCallResult:
        return self._call("run-get", {"id": run_id})

    def run_stop(self, run_id: str, *, reason: str | None = None) -> HostCallResult:
        payload: dict[str, Any] = {"id": run_id}
        if reason is not None:
            payload["reason"] = reason
        return self._call("run-stop", payload)

    def run_log(
        self,
        run_id: str,
        *,
        step: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> HostCallResult:
        payload: dict[str, Any] = {"id": run_id}
        if step is not None:
            payload["step"] = step
        if limit is not None:
            payload["limit"] = limit
        if cursor is not None:
            payload["cursor"] = cursor
        return self._call("run-log", payload)


def translate_steps(steps: Sequence[dict[str, Any]], config: FactoryConfig) -> list[dict[str, Any]]:
    """Translate lane job steps into Loam OS ``run-start`` steps.

    Drops host ``path`` and ``CARGO_TARGET_DIR`` (the image supplies tools and Loam OS mounts
    ``/loam/build``), translates ``timeout`` to ``timeoutSeconds`` (sized up to 6 hours), and
    attaches each step's network policy and, when configured, its pass line.
    """
    translated: list[dict[str, Any]] = []
    for raw in steps:
        label = str(raw["label"])
        args = [str(part) for part in raw["args"]]
        policy = config.machine_step_policies.get(label) or DEFAULT_STEP_POLICIES.get(label)
        if not policy:
            raise WorldError(
                f"No Loam OS network policy configured for step {label!r}; set "
                f"machine_step_policies.{label} under [plugins.factory]"
            )
        timeout_raw = config.machine_step_timeouts.get(label)
        if timeout_raw is None:
            timeout_raw = raw.get("timeout")
        if timeout_raw is None:
            timeout_raw = DEFAULT_STEP_TIMEOUTS.get(label, MAX_MACHINE_TIMEOUT_SECONDS)
        timeout_seconds = int(timeout_raw)
        if not (1 <= timeout_seconds <= MAX_MACHINE_TIMEOUT_SECONDS):
            raise WorldError(
                f"Step {label!r} timeoutSeconds ({timeout_seconds}) must be between 1 and "
                f"{MAX_MACHINE_TIMEOUT_SECONDS}"
            )
        entry: dict[str, Any] = {
            "label": label,
            "args": args,
            "network": policy,
            "timeoutSeconds": timeout_seconds,
        }
        pass_line = config.machine_step_pass_lines.get(label)
        if pass_line:
            entry["passLine"] = pass_line
        raw_env = raw.get("env")
        if isinstance(raw_env, dict):
            kept_env = {str(k): str(v) for k, v in raw_env.items() if str(k) != "CARGO_TARGET_DIR"}
            if kept_env:
                entry["env"] = kept_env
        translated.append(entry)
    return translated


def _parse_version_tuple(text: str | None) -> tuple[int, ...] | None:
    if not text:
        return None
    match = _VERSION_RE.search(text.strip().removeprefix("v"))
    if not match:
        return None
    return tuple(int(part) for part in match.groups() if part is not None)


def _version_matches_nvmrc(spec: str, actual: str | None) -> bool:
    want = _parse_version_tuple(spec)
    got = _parse_version_tuple(actual)
    if want is None or got is None or len(got) < len(want):
        return False
    return got[: len(want)] == want


def _pin_matches(rule: str, actual: str | None) -> bool:
    want = _parse_version_tuple(rule)
    got = _parse_version_tuple(actual)
    if want is None or got is None:
        return False
    # Pad tuples to 3 components for comparison.
    w = (*want, 0, 0)[:3]
    g = (*got, 0, 0)[:3]
    if rule.startswith("=="):
        return g == w
    if rule.startswith(">="):
        return g >= w
    return g == w


def parse_package_pins(package_json_text: str | None) -> dict[str, str]:
    """Parse ``packageManager`` (exact) and ``engines.node`` (lower bound) from ``package.json``."""
    if not package_json_text:
        return {}
    try:
        package = json.loads(package_json_text)
    except ValueError:
        return {}
    if not isinstance(package, dict):
        return {}
    found: dict[str, str] = {}
    manager = str(package.get("packageManager", ""))
    if "@" in manager:
        tool, version = manager.split("@", 1)
        found[tool] = "==" + version.split("+", 1)[0]
    node = str((package.get("engines") or {}).get("node", ""))
    if node.startswith(">="):
        found["node"] = node.replace(" ", "")
    return found


def host_image_toolchain(
    status: dict[str, Any], repo_key: str, image_override: str | None = None
) -> tuple[str | None, dict[str, str]]:
    """Find the configured image name and its toolchain map in ``host-status`` data."""
    repos = status.get("repositories") or []
    repo_entry = next((r for r in repos if isinstance(r, dict) and r.get("name") == repo_key), None)
    image_name = image_override or (
        repo_entry.get("image") if isinstance(repo_entry, dict) else None
    )
    images = status.get("images") or []
    image_entry = next(
        (img for img in images if isinstance(img, dict) and img.get("name") == image_name), None
    )
    if not isinstance(image_entry, dict):
        return image_name, {}
    raw_tc = image_entry.get("toolchain")
    if not isinstance(raw_tc, dict):
        return image_name, {}
    return image_name, {str(k): str(v) for k, v in raw_tc.items() if v is not None}


def host_config_problem(
    status: dict[str, Any], repo_key: str, image_override: str | None = None
) -> str | None:
    """Return a host-side configuration error when ``repo_key`` or its image is absent."""
    repos = status.get("repositories") or []
    if not any(isinstance(r, dict) and r.get("name") == repo_key for r in repos):
        return f"repository {repo_key!r} is not configured on the Loam OS host"
    image_name, toolchain = host_image_toolchain(status, repo_key, image_override)
    if not image_name:
        return f"repository {repo_key!r} has no image configured on the Loam OS host"
    if not toolchain and not any(
        isinstance(img, dict) and img.get("name") == image_name
        for img in (status.get("images") or [])
    ):
        return f"image {image_name!r} is not configured on the Loam OS host"
    return None


def machine_toolchain_mismatches(
    status: dict[str, Any],
    repo_key: str,
    *,
    nvmrc: str | None,
    package_pins: dict[str, str],
    image_override: str | None = None,
) -> list[str]:
    """Compare a checkout's ``.nvmrc`` and ``package.json`` pins against ``host-status``."""
    config_err = host_config_problem(status, repo_key, image_override)
    if config_err is not None:
        return [config_err]
    image_name, toolchain = host_image_toolchain(status, repo_key, image_override)
    problems: list[str] = []
    spec = (nvmrc or "").strip()
    if spec:
        have_node = toolchain.get("node")
        if nvmrc_version(spec) is None:
            problems.append(f"node {spec} from .nvmrc (an alias)")
        elif not have_node:
            problems.append(f"node {spec} from .nvmrc (missing from image {image_name})")
        elif not _version_matches_nvmrc(spec, have_node):
            problems.append(f"node {spec} from .nvmrc (image {image_name} has {have_node})")
    for tool, rule in package_pins.items():
        have = toolchain.get(tool)
        if not have:
            problems.append(f"{tool} {rule} (missing from image {image_name})")
        elif not _pin_matches(rule, have):
            problems.append(f"{tool} {rule} (image {image_name} has {have})")
    return problems


def checkpoint_repository(
    status: dict[str, Any], repo: str, image: str | None = None
) -> dict[str, Any] | None:
    """The host resolves current against the repository image, even with an override."""
    runtime = status.get("runtime") or {}
    if runtime.get("kind") != "docker" or not runtime.get("reachable"):
        return None
    config = next((r for r in status.get("repositories", []) if r.get("name") == repo), None)
    if not isinstance(config, dict):
        return None
    digests = {i["name"]: i.get("digest") for i in status.get("images", [])}
    pinned = digests.get(config.get("image"))
    if not pinned or (image and digests.get(image) != pinned):
        return None
    return config


def host_capacity_problem(
    status: dict[str, Any], required_slots: int, *, checkpoint: bool = False
) -> str | None:
    """Reserve a cell alongside the lane slots and any parallel checkpoint build."""
    runtime = status.get("runtime") or {}
    if runtime.get("reachable") is False:
        return f"Loam OS container runtime is unreachable: {runtime.get('error') or 'down'}"
    cap = status.get("capacity") or {}
    machines = cap.get("machines") or {}
    max_machines = machines.get("max")
    needed = required_slots + 1 + int(checkpoint)
    extra = " + 1 checkpoint" if checkpoint else ""
    if not isinstance(max_machines, int) or max_machines < needed:
        return (
            f"Loam OS host capacity is {max_machines} machine(s), but lane.slots ({required_slots})"
            f" + 1 cell machine{extra} requires at least {needed}"
        )
    return None


@dataclass(frozen=True)
class PushTarget:
    """Identity and checkout paths for the two-part hook-free push check."""

    run_id: str
    slot_path: str
    review_checkout: str
    branch: str
    expected_head: str
    expected_tree: str
    expected_base: str
    lease: str | None
    #: A rerun that carried steps from an earlier full pass (lushly-dev/afd#4789): that pass's
    #: run, whose verify record goes to the check as ``--prior``, and its validated head.
    prior_run: str | None = None
    prior_head: str | None = None


@dataclass(frozen=True)
class PushVerification:
    """Result of the two-part hook-free push check."""

    ok: bool
    reason: str
    #: ``requeue`` when the slot moved or host needs re-validation; ``eject`` on invalid record.
    action: str = "eject"


def _file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _verify_host_run(
    host: LoamOsHost,
    target: PushTarget,
    slot_head: str,
    slot_tree: str,
) -> tuple[dict[str, Any] | None, PushVerification | None]:
    """Part 1: verify host-observed run state, head, tree and base match the slot."""
    res = host.run_get(target.run_id)
    if not res.success:
        return None, PushVerification(
            False,
            f"Loam OS host could not confirm run {target.run_id}: "
            f"{res.error_code} {res.error_message}",
            "requeue",
        )
    run = res.data.get("run") if isinstance(res.data.get("run"), dict) else res.data
    if not isinstance(run, dict):
        return None, PushVerification(
            False, f"Loam OS run-get {target.run_id} returned no run object", "requeue"
        )
    state = run.get("state")
    if state != "passed":
        return None, PushVerification(
            False, f"Loam OS run {target.run_id} state is {state!r}, not 'passed'", "eject"
        )
    checks = (
        ("head", run.get("head"), slot_head, "slot head"),
        ("tree", run.get("tree"), slot_tree, "slot tree"),
        ("base", run.get("base"), target.expected_base, "validated base"),
    )
    for field, actual, expected, label in checks:
        if actual != expected:
            return None, PushVerification(
                False,
                f"Loam OS run {target.run_id} {field} {actual!r} disagrees with {label} "
                f"{expected!r}",
                "requeue",
            )
    return run, None


def passed_record(host: LoamOsHost, run_id: str, head: str) -> tuple[str | None, str | None]:
    """The verify record file of a run that passed on ``head``, or why there is none to read:
    the run must have passed on that head, and the file must match the host's digest, as a
    record checked at the push must (lushly-dev/afd#4789)."""
    res = host.run_get(str(run_id))
    if not res.success:
        return None, f"Loam OS host could not confirm earlier run {run_id}: {res.error_code}"
    run = res.data.get("run") if isinstance(res.data.get("run"), dict) else res.data
    if not isinstance(run, dict) or run.get("state") != "passed":
        return None, f"earlier Loam OS run {run_id} is not a passed run"
    if run.get("head") != head:
        return None, f"earlier Loam OS run {run_id} ran {run.get('head')!r}, not {head!r}"
    location, refused = _record_file(run, str(run_id))
    if refused is not None:
        return None, f"earlier pass: {refused.reason}"
    return location, None


def full_record(host: LoamOsHost, run_id: str, head: str) -> bool:
    """Whether the run that passed on ``head`` wrote a full verify record of it (schema 1, so
    nothing carried), which a later rerun may carry from in its turn."""
    try:
        location, _why = passed_record(host, run_id, head)
        if location is None:
            return False
        record = json.loads(Path(location).read_text(encoding="utf-8"))
    except (OSError, ValueError, WorldError):
        return False
    return isinstance(record, dict) and record.get("schema") == 1 and record.get("head") == head


def _record_file(run: dict[str, Any], run_id: str) -> tuple[str | None, PushVerification | None]:
    """A run's verify-record output file, checked against the host's digest."""
    outputs = run.get("outputs") or []
    rec_out = next(
        (
            item
            for item in outputs
            if isinstance(item, dict) and item.get("name") == VERIFY_RECORD_OUTPUT
        ),
        None,
    )
    if rec_out is None:
        return None, PushVerification(
            False,
            f"Loam OS run {run_id} returned no {VERIFY_RECORD_OUTPUT!r} output",
            "eject",
        )
    if rec_out.get("omitted"):
        return None, PushVerification(
            False,
            f"Loam OS run {run_id} omitted {VERIFY_RECORD_OUTPUT!r}: {rec_out.get('omitted')}",
            "eject",
        )
    location = extract_file_location(rec_out.get("location"))
    if not location:
        return None, PushVerification(
            False,
            f"Loam OS run {run_id} verify-record output has no file location",
            "eject",
        )
    record_file = Path(location)
    if record_file.is_symlink() or not record_file.is_file():
        return None, PushVerification(
            False,
            f"Verify record output {location} does not exist or is not a regular file",
            "eject",
        )
    expected_sha = rec_out.get("sha256")
    if not isinstance(expected_sha, str) or not expected_sha:
        return None, PushVerification(
            False,
            f"Loam OS run {run_id} verify-record output lacked sha256 digest",
            "eject",
        )
    try:
        actual_sha = _file_sha256(record_file)
    except OSError as exc:
        return None, PushVerification(
            False,
            f"Verify record output {location} could not be read: {exc}",
            "requeue",
        )
    if actual_sha != expected_sha:
        return None, PushVerification(
            False,
            f"Verify record output {location} sha256 {actual_sha} disagrees with host "
            f"digest {expected_sha}",
            "eject",
        )
    return location, None


def _verify_external_record(
    config: FactoryConfig,
    processes: Processes,
    run: dict[str, Any],
    target: PushTarget,
    slot_head: str,
    slot_tree: str,
    prior: str | None = None,
) -> PushVerification:
    """Part 2: verify the external output digest and run ``main``'s ``acceptRecord`` seam."""
    location, refused = _record_file(run, target.run_id)
    if refused is not None or location is None:
        return refused or PushVerification(False, "no verify record", "eject")
    ref = f"refs/heads/{target.branch}"
    updates = f"{ref} {slot_head} {ref} {target.lease or ZERO_SHA}\n"
    template = list(config.verify_record_check or DEFAULT_VERIFY_RECORD_CHECK)
    argv = [
        part.replace("{record_file}", location)
        .replace("{worktree}", target.slot_path)
        .replace("{updates}", updates)
        .replace("{head}", slot_head)
        .replace("{tree}", slot_tree)
        .replace("{base}", target.expected_base)
        for part in template
    ]
    if prior is not None:
        argv += ["--prior", prior, "--prior-head", str(target.prior_head)]
    done = processes.run(
        argv,
        cwd=target.review_checkout,
        timeout=VERIFY_RECORD_TIMEOUT_SECONDS,
        label="verify-record-check",
    )
    if done.returncode == 0:
        try:
            verdict = json.loads(done.stdout)
        except ValueError:
            verdict = None
        if isinstance(verdict, dict) and verdict.get("accepted") is True:
            return PushVerification(True, str(verdict.get("reason") or "accepted"))
        return PushVerification(
            False,
            f"verify-record-check exited 0 without accepted=true: {done.stdout.strip()[:200]}",
            "eject",
        )
    detail = (done.stdout or done.stderr).strip()
    try:
        parsed = json.loads(done.stdout)
        if isinstance(parsed, dict) and parsed.get("reason"):
            detail = str(parsed["reason"])
    except ValueError:
        pass
    if done.returncode == VERIFY_RECORD_REFUSED:
        action = (
            "requeue"
            if any(phrase in detail.lower() for phrase in _LANE_SIDE_VERIFY_REFUSALS)
            else "eject"
        )
        return PushVerification(
            False, f"main's acceptRecord refused verify record: {detail}", action
        )
    raise WorldError(f"verify-record-check failed (exit {done.returncode}): {detail[:200]}")


def verify_machine_push(
    host: LoamOsHost,
    config: FactoryConfig,
    git: Git,
    processes: Processes,
    target: PushTarget,
) -> PushVerification:
    """Two-part check before hook-free push (loam-os.proposal.md, M1 step 11)."""
    if not config.machine_verify_record:
        return PushVerification(
            False,
            "machine_verify_record is unset; refusing hook-free push without main's acceptRecord",
            "requeue",
        )
    try:
        slot_head = git.head(target.slot_path)
        slot_tree = git.tree(target.slot_path)
    except WorldError as exc:
        return PushVerification(
            False, f"Slot checkout {target.slot_path} could not be read: {exc}", "requeue"
        )
    if slot_head != target.expected_head:
        return PushVerification(
            False,
            f"Slot checkout {target.slot_path} holds {slot_head}, not validated head "
            f"{target.expected_head}",
            "requeue",
        )
    if slot_tree != target.expected_tree:
        return PushVerification(
            False,
            f"Slot checkout {target.slot_path} tree {slot_tree} differs from validated tree "
            f"{target.expected_tree}",
            "requeue",
        )
    run, err = _verify_host_run(host, target, slot_head, slot_tree)
    if err is not None or run is None:
        return err or PushVerification(False, "Host run check failed", "requeue")
    prior = None
    if target.prior_run:
        prior, why = passed_record(host, target.prior_run, str(target.prior_head))
        if why is not None:
            # Not the branch's failure: the lane validates it again in full.
            return PushVerification(False, why, "requeue")
    return _verify_external_record(config, processes, run, target, slot_head, slot_tree, prior)
