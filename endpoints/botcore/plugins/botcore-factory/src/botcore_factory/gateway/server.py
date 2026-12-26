"""The gateway as one process: its routes over HTTP, sharing one state and one GitHub.

``build_gateway_app(data_dir, config, github)`` builds a host per route on the
``remote-caller`` profile, the bundle upload handler, and botcore's HTTP surface behind the
token store in ``<data_dir>/tokens.json``. All of them read GitHub through one
``CachedGitHub``, so callers on every route share its scans. ``factory-gateway-admin serve``
runs it.

The data directory holds ``state.json``, the journal, ``tokens.json``, uploads and the bare
mirrors. It belongs to the gateway's service account and nothing else reads it.
"""

from __future__ import annotations

import asyncio
import contextlib
from collections.abc import AsyncIterator, Callable
from datetime import datetime
from pathlib import Path
from typing import Any, cast

from botcore.context import ExecutionContext
from botcore.host_http import create_host_http_app
from botcore.host_tokens import TokenStore

from botcore_factory.gateway.cache import CachedGitHub
from botcore_factory.gateway.commands import ROUTES
from botcore_factory.gateway.config import GatewayConfig
from botcore_factory.gateway.github import GitHub
from botcore_factory.gateway.hosts import build_gateway_host
from botcore_factory.gateway.maintenance import Maintenance
from botcore_factory.gateway.service import Gateway
from botcore_factory.gateway.service_security_reviews import reconcile_pending_security_reviews
from botcore_factory.gateway.state import GatewayState
from botcore_factory.gateway.uploads import (
    BundleUploads,
    mirror_commit,
    mirror_contains,
    mirror_merged_from,
    mirror_rebased_from,
)
from botcore_factory.gateway.wake import GatewayWake, Poster

#: The largest bundle the gateway accepts. A branch's own commits are far smaller; a bundle
#: carrying a repository's whole history is the reason to raise it.
MAX_UPLOAD_BYTES = 512 * 1024 * 1024
#: How often the service acknowledges an update's hold (``maintenance``).
ACK_SECONDS = 1.0


def token_store(data_dir: Path) -> TokenStore:
    return TokenStore(data_dir / "tokens.json")


def build_gateway_app(
    data_dir: Path,
    config: GatewayConfig,
    github: GitHub,
    *,
    clock: Callable[[], datetime] | None = None,
    max_upload_bytes: int = MAX_UPLOAD_BYTES,
    wake_poster: Poster | None = None,
) -> Any:
    """The Starlette app serving ``/cell``, ``/session``, ``/foreman``, ``/lane``,
    ``/owner`` and ``/heartbeat``. Every route's host shares one ``GatewayState``, whose lock
    serialises writes."""
    data_dir.mkdir(parents=True, exist_ok=True)
    state = GatewayState(data_dir)
    if not isinstance(github, CachedGitHub):  # One cache, so every route shares its scans.
        github = cast(
            GitHub,
            CachedGitHub(
                github,
                config.cache.graphql_seconds,
                full_seconds=config.cache.full_scan_seconds,
                wall_clock=clock,
            ),
        )
    context = ExecutionContext(data_dir, profile="remote-caller")

    def contains(repo: str, head: str, commit: str) -> bool:
        return mirror_contains(data_dir, repo, head, commit)

    def inspect(repo: str, head: str, max_read: int, max_total: int) -> dict[str, Any] | None:
        return mirror_commit(data_dir, repo, head, max_read, max_total)

    def merged_from(repo: str, head: str, found: Callable[[str], bool]) -> list[str]:
        return mirror_merged_from(data_dir, repo, head, found)

    def rebased_from(repo: str, head: str, candidates: list[str]) -> str | None:
        return mirror_rebased_from(data_dir, repo, head, candidates)

    hosts = {
        route: build_gateway_host(
            route,
            context,
            github=github,
            config=config,
            state=state,
            clock=clock,
            contains=contains,
            inspect=inspect,
            merged_from=merged_from,
            rebased_from=rebased_from,
        )
        for route in ROUTES
    }
    recovery_gateway = Gateway(
        github, config, state, "owner", clock, contains, inspect, merged_from, rebased_from
    )
    # The replay publishes check runs: under an update's hold it waits for the hold to lift
    # (#5040).
    state.maintenance.when_released(lambda: reconcile_pending_security_reviews(recovery_gateway))
    uploads = BundleUploads(
        recovery_gateway,
        data_dir,
        refresh_main=getattr(github, "fetch_main", None),
    )
    app = create_host_http_app(
        hosts,
        token_store(data_dir),
        uploads=uploads,
        max_upload_bytes=max_upload_bytes,
        # Only a route that pushes takes an upload; the rest are refused before the body.
        upload_routes=frozenset(r for r, served in ROUTES.items() if "branch-push" in served),
    )
    wake = GatewayWake(
        Gateway(github, config, state, "owner", clock),
        data_dir,
        poster=wake_poster,
    )
    app.state.gateway_wake = wake
    _acknowledge_holds(app, state.maintenance)
    if config.wake.enabled:
        inner_lifespan = app.router.lifespan_context

        @contextlib.asynccontextmanager
        async def wake_lifespan(starlette_app: Any) -> AsyncIterator[None]:
            stop_event = asyncio.Event()

            async def _loop() -> None:
                failures = 0
                while not stop_event.is_set():
                    try:
                        await asyncio.to_thread(wake.tick)
                        failures = 0
                        delay = config.wake.poll_seconds
                    except Exception as exc:  # noqa: BLE001 - keep worker alive with redacted error
                        failures += 1
                        wake.record_worker_error(type(exc).__name__)
                        delay = min(
                            config.wake.poll_seconds * (2 ** min(failures - 1, 6)),
                            1800.0,
                        )
                    with contextlib.suppress(TimeoutError):
                        await asyncio.wait_for(stop_event.wait(), timeout=delay)

            async with inner_lifespan(starlette_app):
                task = asyncio.create_task(_loop())
                try:
                    yield
                finally:
                    stop_event.set()
                    await task

        app.router.lifespan_context = wake_lifespan
    return app


def _acknowledge_holds(app: Any, maintenance: Maintenance) -> None:
    """Write ``maintenance/ack.json`` every second while the app serves, so an update can see
    this process take its hold, drain its writes and lift it (#5040). The first is written
    once the app has started, before it takes its first call."""
    inner_lifespan = app.router.lifespan_context

    @contextlib.asynccontextmanager
    async def acknowledging(starlette_app: Any) -> AsyncIterator[None]:
        stop_event = asyncio.Event()

        async def _loop() -> None:
            while not stop_event.is_set():
                # A failed write (a full disk) or a failed piece of deferred work is retried or
                # dropped; the acknowledgments go on, and the update waits for the next one.
                with contextlib.suppress(Exception):
                    await asyncio.to_thread(maintenance.acknowledge)
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(stop_event.wait(), timeout=ACK_SECONDS)

        async with inner_lifespan(starlette_app):
            task = asyncio.create_task(_loop())
            try:
                yield
            finally:
                stop_event.set()
                await task

    app.router.lifespan_context = acknowledging
