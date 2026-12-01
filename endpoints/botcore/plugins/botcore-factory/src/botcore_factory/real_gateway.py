"""Gateway client bridge for ``real_world`` (``GhGitHub`` and ``CliGit``).

Routes the factory plugin's GitHub issue/PR/variable writes (claims, releases, labels, assignees,
comments, issues, pull requests, verification records, merges, reverts, variables) and
branch/queue-ref pushes through the factory gateway's HTTP client
(``botcore.host_client.HostClient``) on the caller's route. An unreachable or unconfigured gateway
raises ``GatewayUnavailable`` (surfaced as ``GATEWAY_UNAVAILABLE``); nothing falls back to ``gh``
or ``git push`` for those writes. (Host-record refs move to ``lane-heartbeat`` in #3467; queue-ref
deletion and handoff inbox refs are tracked in #3608; Actions reruns in #3609.)
"""

from __future__ import annotations

import contextlib
import os
import re
import secrets
import tempfile
from collections.abc import Sequence
from pathlib import Path
from typing import Any, Protocol, runtime_checkable

from botcore.host_client import HostClient, load_token, resolve_remote_client

from botcore_factory.real_run import Run
from botcore_factory.world import GatewayError, GatewayUnavailable, WorldError

SETUP_DOC = "docs/operations/factory-gateway.md"
DEFAULT_HEARTBEAT_TOKEN_FILE = "~/.config/factory-gateway/heartbeat.token"
HEARTBEAT_TIMEOUT_SECONDS = 10.0
_STANDALONE_CLOSES = re.compile(r"^[ \t]*Closes\s+#(\d+)[ \t]*$")


@runtime_checkable
class GatewayClient(Protocol):
    """Minimal client contract shared by ``botcore.host_client.HostClient`` and test doubles."""

    def call(
        self,
        command: str,
        arguments: dict[str, Any] | None = None,
        *,
        on_behalf_of: str | None = None,
    ) -> dict[str, Any]: ...

    def upload(self, data: bytes, params: dict[str, Any] | None = None) -> dict[str, Any]: ...


def strip_closing_lines(body: str, closes: Sequence[int] | None = None) -> tuple[str, list[int]]:
    """Strip standalone ``Closes #<n>`` lines written by ``pr_body`` so ``pr-open`` can write
    them from ``closes[]``.

    When ``closes`` is given (including an explicit empty sequence ``[]``), it is authoritative:
    only standalone lines naming those exact issue numbers are removed, and any other closing
    keyword stays in the body so the gateway's ``CLOSING_KEYWORD_IN_BODY`` guard catches
    unauthorized closing references. Only when ``closes is None`` are standalone ``Closes #<n>``
    lines extracted into ``closes`` in order.
    """
    extract_mode = closes is None
    explicit = [] if closes is None else [int(n) for n in dict.fromkeys(closes)]
    allowed = set(explicit)
    extracted: list[int] = list(explicit)
    kept: list[str] = []
    for line in body.splitlines():
        match = _STANDALONE_CLOSES.match(line)
        if match is not None:
            num = int(match.group(1))
            if extract_mode or num in allowed:
                if num not in extracted:
                    extracted.append(num)
                continue
        kept.append(line)
    cleaned = re.sub(r"\n{3,}", "\n\n", "\n".join(kept)).strip()
    return cleaned, extracted


def _raise_for_result(command: str, result: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(result, dict):
        raise GatewayUnavailable(f"Gateway returned a non-object answer for {command}")
    if result.get("success"):
        data = result.get("data")
        return data if isinstance(data, dict) else {}
    raw_err = result.get("error")
    err: dict[str, Any] = raw_err if isinstance(raw_err, dict) else {}
    code = str(err.get("code") or "GATEWAY_ERROR")
    message = str(err.get("message") or f"Gateway refused {command}")
    suggestion = str(err.get("suggestion") or "")
    raw_details = err.get("details")
    details: dict[str, Any] = raw_details if isinstance(raw_details, dict) else {}
    retryable = bool(err.get("retryable", False))
    if code == "GATEWAY_UNAVAILABLE":
        raise GatewayUnavailable(
            message,
            suggestion=suggestion
            or (
                "Start or check the factory gateway (docs/operations/factory-gateway.md) and "
                "retry; do not write through gh"
            ),
            details=details,
        )
    raise GatewayError(
        code,
        message,
        suggestion=suggestion,
        details=details,
        retryable=retryable,
    )


class GatewayBridge:
    """Lazy, fail-closed bridge from ``GhGitHub``/``CliGit`` to a gateway ``HostClient``."""

    def __init__(
        self,
        client: GatewayClient | None = None,
        *,
        default_route: str | None = None,
    ) -> None:
        self._client = client
        self._default_route = default_route

    def _resolve(self) -> GatewayClient:
        if self._client is not None:
            return self._client
        env_route = (os.environ.get("FACTORY_GATEWAY_ROUTE") or "").strip()
        resolved = resolve_remote_client(
            "factory-gateway",
            "FACTORY_GATEWAY",
            "GATEWAY_UNAVAILABLE",
            SETUP_DOC,
            url=None,
            route=env_route or self._default_route,
            token=None,
        )
        if isinstance(resolved, dict):
            raw_err = resolved.get("error")
            err: dict[str, Any] = raw_err if isinstance(raw_err, dict) else {}
            message = str(err.get("message") or "Factory gateway is not configured")
            suggestion = str(
                err.get("suggestion")
                or (
                    "Configure FACTORY_GATEWAY_URL, FACTORY_GATEWAY_ROUTE and "
                    f"FACTORY_GATEWAY_TOKEN_FILE ({SETUP_DOC}); do not write through gh"
                )
            )
            raw_details = err.get("details")
            details: dict[str, Any] = raw_details if isinstance(raw_details, dict) else {}
            raise GatewayUnavailable(message, suggestion=suggestion, details=details)
        self._client = resolved
        return resolved

    def call(self, command: str, arguments: dict[str, Any] | None = None) -> dict[str, Any]:
        client = self._resolve()
        return _raise_for_result(command, client.call(command, arguments or {}))

    def upload(self, data: bytes, repo: str) -> str:
        client = self._resolve()
        uploaded = _raise_for_result("upload", client.upload(data, {"repo": repo}))
        upload_id = uploaded.get("id")
        if not isinstance(upload_id, str) or not upload_id:
            raise GatewayUnavailable("Gateway upload response did not include an upload id")
        return upload_id

    def push_bundle(
        self,
        run: Run,
        worktree: str,
        repo: str,
        ref: str,
        head: str,
        *,
        base: str = "main",
        expected_head: str | None = None,
    ) -> dict[str, Any]:
        """Bundle ``head`` from ``worktree``, upload it to the gateway, and push ``ref`` via
        ``branch-push``. Never falls back to ``git push``."""
        # Resolve the gateway client first so an unconfigured gateway fails before touching git.
        self._resolve()
        temp_ref = f"refs/factory/bundle/{secrets.token_hex(8)}"
        base_ref = f"origin/{base}"
        use_incremental = _is_strict_ancestor(run, worktree, base_ref, head)
        run(["git", "-C", worktree, "update-ref", temp_ref, head])
        try:
            upload_id = self._upload_ref_bundle(
                run, worktree, repo, temp_ref, base_ref if use_incremental else None
            )
        finally:
            with contextlib.suppress(WorldError):
                run(["git", "-C", worktree, "update-ref", "-d", temp_ref])
        args: dict[str, Any] = {"repo": repo, "ref": ref, "head": head, "bundle": upload_id}
        if expected_head is not None:
            args["expected_head"] = expected_head
        return self.call("branch-push", args)

    def _upload_ref_bundle(
        self,
        run: Run,
        worktree: str,
        repo: str,
        temp_ref: str,
        exclude_ref: str | None,
    ) -> str:
        bundle_bytes = _create_bundle(run, worktree, temp_ref, exclude_ref)
        try:
            return self.upload(bundle_bytes, repo)
        except GatewayError as exc:
            if exclude_ref is None or exc.code != "BUNDLE_INVALID":
                raise
            # A mirror without the local base commit rejects an incremental bundle; retry once
            # with a self-contained bundle of the ref.
            full_bytes = _create_bundle(run, worktree, temp_ref, None)
            return self.upload(full_bytes, repo)


class HeartbeatBridge:
    """Dedicated ``/heartbeat`` client for reporting lane liveness to the factory gateway.

    Never falls back to the lane or session route token: heartbeat reporting is opt-in until a
    ``/heartbeat`` token is provisioned (``FACTORY_GATEWAY_HEARTBEAT_TOKEN_FILE``,
    ``FACTORY_GATEWAY_HEARTBEAT_TOKEN``, or ``~/.config/factory-gateway/heartbeat.token``)
    alongside ``FACTORY_GATEWAY_URL``.
    """

    def __init__(self, client: GatewayClient | None = None) -> None:
        self._injected = client
        self._cached: GatewayClient | None = None

    def _resolve(self) -> GatewayClient | None:
        if self._injected is not None:
            return self._injected
        if self._cached is not None:
            return self._cached
        url = (os.environ.get("FACTORY_GATEWAY_URL") or "").strip()
        if not url:
            return None
        token_file_env = (os.environ.get("FACTORY_GATEWAY_HEARTBEAT_TOKEN_FILE") or "").strip()
        token_env = (os.environ.get("FACTORY_GATEWAY_HEARTBEAT_TOKEN") or "").strip()
        if token_file_env:
            token_val, _, err, _ = load_token(token_file=token_file_env)
            if token_val is None:
                raise GatewayUnavailable(f"Heartbeat token file is not usable ({err})")
        elif token_env:
            token_val, _, err, _ = load_token(token=token_env)
            if token_val is None:
                raise GatewayUnavailable(f"FACTORY_GATEWAY_HEARTBEAT_TOKEN is not usable ({err})")
        else:
            try:
                default_path = Path(DEFAULT_HEARTBEAT_TOKEN_FILE).expanduser()
            except (RuntimeError, OSError):
                return None
            if not default_path.exists() and not default_path.is_symlink():
                return None
            token_val, _, err, _ = load_token(token_file=str(default_path))
            if token_val is None:
                raise GatewayUnavailable(f"Heartbeat token file is not usable ({err})")
        try:
            client = HostClient(
                url,
                "heartbeat",
                token_val,
                unavailable_code="GATEWAY_UNAVAILABLE",
                timeout=HEARTBEAT_TIMEOUT_SECONDS,
            )
        except ValueError as exc:
            raise GatewayUnavailable(f"Invalid heartbeat gateway configuration: {exc}") from None
        self._cached = client
        return client

    def report(
        self,
        repo: str,
        host: str,
        running: bool,
        queued: int,
        last_merge_at: str | None = None,
    ) -> bool:
        client = self._resolve()
        if client is None:
            return False
        args: dict[str, Any] = {
            "repo": repo,
            "host": host,
            "running": bool(running),
            "queued": int(queued),
        }
        if last_merge_at is not None:
            args["last_merge_at"] = last_merge_at
        try:
            _raise_for_result("lane-heartbeat", client.call("lane-heartbeat", args))
        except GatewayUnavailable:
            self._cached = None
            raise
        except GatewayError as exc:
            if exc.code == "UNAUTHORIZED":
                self._cached = None
            raise
        return True


def _is_strict_ancestor(run: Run, worktree: str, base_ref: str, head: str) -> bool:
    try:
        base_sha = run(["git", "-C", worktree, "rev-parse", "--verify", f"{base_ref}^{{commit}}"])
        base_sha = base_sha.strip()
        if not base_sha or base_sha == head:
            return False
        run(["git", "-C", worktree, "merge-base", "--is-ancestor", base_sha, head])
    except WorldError:
        return False
    return True


def _create_bundle(run: Run, worktree: str, temp_ref: str, exclude_ref: str | None) -> bytes:
    with tempfile.TemporaryDirectory(prefix="factory-bundle-") as tmp:
        bundle_path = Path(tmp) / "head.bundle"
        args = ["git", "-C", worktree, "bundle", "create", "--quiet", str(bundle_path)]
        if exclude_ref is not None:
            args.append(f"^{exclude_ref}")
        args.append(temp_ref)
        run(args)
        try:
            return bundle_path.read_bytes()
        except OSError as exc:
            raise WorldError(f"Could not read git bundle {bundle_path}: {exc}") from exc
