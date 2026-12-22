"""In-process factory gateway harness backed by ``FakeGitHub`` and real ``BundleUploads``.

Used by port tests (``test_real_world.py``, ``test_real_gateway.py``, ``test_lane_merge_queue.py``,
``test_handoff.py``, ``test_lane_git.py``) so ``GhGitHub`` and ``CliGit`` run against the real
gateway hosts, routes, bundle validation and ``FakeGitHub`` without starting an HTTP server.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import subprocess
from collections.abc import Iterator
from pathlib import Path
from typing import Any

from afd import Actor
from afd.core.commands import CommandContext
from botcore.context import ExecutionContext
from botcore.host_http import _CURRENT_TOKEN
from botcore.host_tokens import TokenRecord

from botcore_factory.gateway.cache import CachedGitHub
from botcore_factory.gateway.commands import ROUTES
from botcore_factory.gateway.config import GatewayConfig
from botcore_factory.gateway.github import FakeGitHub, fake_world
from botcore_factory.gateway.harness import ROUTE_ACTORS
from botcore_factory.gateway.hosts import build_gateway_host
from botcore_factory.gateway.service import Gateway
from botcore_factory.gateway.state import GatewayState
from botcore_factory.gateway.uploads import (
    BundleUploads,
    mirror_commit,
    mirror_contains,
    mirror_merged_from,
    mirror_path,
    mirror_rebased_from,
)


class _MirroringFakeGitHub(FakeGitHub):
    """``FakeGitHub`` that also pushes uploaded commits from the gateway mirror into a test's
    bare ``origin`` repository when ``origin`` is provided."""

    def __init__(self, path: Path, *, bot: str, data_dir: Path, origin: Path | None) -> None:
        super().__init__(path, bot=bot)
        self._data_dir = data_dir
        self._origin = origin

    def update_ref(self, repo: str, ref: str, head: str, expected: str | None) -> None:
        super().update_ref(repo, ref, head, expected)
        if self._origin is not None:
            mirror = mirror_path(self._data_dir, repo)
            if (mirror / "HEAD").exists():
                subprocess.run(
                    [
                        "git",
                        "--git-dir",
                        str(mirror),
                        "push",
                        "--force",
                        str(self._origin),
                        f"{head}:{ref}",
                    ],
                    check=True,
                    capture_output=True,
                    text=True,
                )

    def delete_ref(self, repo: str, ref: str, expected: str) -> None:
        super().delete_ref(repo, ref, expected)
        if self._origin is not None:
            subprocess.run(
                ["git", "--git-dir", str(self._origin), "update-ref", "-d", ref],
                check=False,
                capture_output=True,
                text=True,
            )

    def write_ref_files(self, repo: str, ref: str, files: dict[str, str], message: str) -> str:
        if self._origin is not None:
            entries: list[str] = []
            for name, content in sorted(files.items()):
                blob = (
                    subprocess.run(
                        ["git", "--git-dir", str(self._origin), "hash-object", "-w", "--stdin"],
                        input=content.encode("utf-8"),
                        check=True,
                        capture_output=True,
                    )
                    .stdout.decode("utf-8")
                    .strip()
                )
                entries.append(f"100644 blob {blob}\t{name}\n")
            tree = (
                subprocess.run(
                    ["git", "--git-dir", str(self._origin), "mktree"],
                    input="".join(entries).encode("utf-8"),
                    check=True,
                    capture_output=True,
                )
                .stdout.decode("utf-8")
                .strip()
            )
            commit = (
                subprocess.run(
                    [
                        "git",
                        "--git-dir",
                        str(self._origin),
                        "-c",
                        "user.name=botcore-factory",
                        "-c",
                        "user.email=factory@localhost",
                        "commit-tree",
                        tree,
                        "-m",
                        message,
                    ],
                    check=True,
                    capture_output=True,
                )
                .stdout.decode("utf-8")
                .strip()
            )
            subprocess.run(
                ["git", "--git-dir", str(self._origin), "update-ref", ref, commit],
                check=True,
                capture_output=True,
                text=True,
            )
            with self._write(repo) as data:
                data.setdefault("refs", {})[ref] = commit
                data.setdefault("refFiles", {})[ref] = dict(files)
            return commit
        return super().write_ref_files(repo, ref, files, message)


class RouteClient:
    """``GatewayClient`` bound to one route of a ``FakeGatewayHarness``."""

    def __init__(
        self, harness: FakeGatewayHarness, route: str, token: TokenRecord | None = None
    ) -> None:
        self._harness = harness
        self.route = route
        #: The verified token the calls present, as botcore's HTTP host binds one (#4365).
        self.token = token

    def call(
        self,
        command: str,
        arguments: dict[str, Any] | None = None,
        *,
        on_behalf_of: str | None = None,
    ) -> dict[str, Any]:
        return self._harness.call(
            self.route, command, arguments or {}, on_behalf_of=on_behalf_of, token=self.token
        )

    def catalog(self) -> dict[str, Any]:
        return self._harness.catalog(self.route)

    def upload(self, data: bytes, params: dict[str, Any] | None = None) -> dict[str, Any]:
        if self.token is None:
            return self._harness.upload(self.route, data, params or {})
        with self._harness.as_token(self.token):
            return self._harness.upload(self.route, data, params or {}, actor_id=self.token.actor)


class FakeGatewayHarness:
    """Real gateway routes + ``BundleUploads`` + ``FakeGitHub`` in one temp directory."""

    def __init__(  # noqa: PLR0913 - test harness configuration options
        self,
        root: Path,
        *,
        repo: str = "lushly-dev/afd",
        fixture: dict[str, Any] | None = None,
        owner: str = "Falkicon",
        owner_emails: list[str] | None = None,
        origin: Path | None = None,
        required_check: str = "ci-ok",
        required_on_main: bool = True,
        config_extra: dict[str, Any] | None = None,
    ) -> None:
        self.root = root
        self.repo = repo
        self.data_dir = root / "gateway-data"
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.github_file = self.data_dir / "github.json"
        self.config = GatewayConfig(
            repositories=[repo],
            owner=owner,
            bot="factory-bot[bot]",
            owner_emails=owner_emails
            or ["owner@example.org", "owner@example.com", "fixture@localhost"],
            required_check={"name": required_check, "requiredOnMain": required_on_main},
            merge_methods={repo: "squash"},
            **(config_extra or {}),
        )
        base_fixture = {
            "now": "2030-01-01T12:00:00Z",
            "labels": [
                "status:planned",
                "status:in-progress",
                "status:triage",
                "needs:decision",
                "needs:ux",
                "type:bug",
                "priority:1",
                "execution:focused",
                "area:botcore",
            ],
            "allowedMergeMethods": ["squash", "rebase"],
            **(fixture or {}),
        }
        world = fake_world(base_fixture, repo)
        self.github_file.write_text(json.dumps(world, indent=2), encoding="utf-8")
        self.raw_github = _MirroringFakeGitHub(
            self.github_file, bot=self.config.bot, data_dir=self.data_dir, origin=origin
        )
        self.github = CachedGitHub(self.raw_github, self.config.cache.graphql_seconds)
        self.state = GatewayState(self.data_dir)
        self.calls: list[tuple[str, str, dict[str, Any]]] = []
        self.uploads_log: list[tuple[str, dict[str, Any]]] = []
        ctx = ExecutionContext(self.data_dir, profile="remote-caller")

        def contains(r: str, head: str, commit: str) -> bool:
            return mirror_contains(self.data_dir, r, head, commit)

        def inspect(r: str, head: str, max_read: int, max_total: int) -> dict[str, Any] | None:
            return mirror_commit(self.data_dir, r, head, max_read, max_total)

        def merged_from(r: str, head: str, found: Any) -> list[str]:
            return mirror_merged_from(self.data_dir, r, head, found)

        def rebased_from(r: str, head: str, candidates: list[str]) -> str | None:
            return mirror_rebased_from(self.data_dir, r, head, candidates)

        self._hosts = {
            route: build_gateway_host(
                route,
                ctx,
                github=self.github,
                config=self.config,
                state=self.state,
                contains=contains,
                inspect=inspect,
                merged_from=merged_from,
                rebased_from=rebased_from,
            )
            for route in ROUTES
        }
        self._uploads = BundleUploads(
            Gateway(self.github, self.config, self.state, "owner"),
            self.data_dir,
        )

    def client(self, route: str = "owner", token: TokenRecord | None = None) -> RouteClient:
        return RouteClient(self, route, token)

    def catalog(self, route: str) -> dict[str, Any]:
        host = self._hosts[route]
        return {
            "name": host.name,
            "route": route,
            "profile": host.context.profile,
            "commands": host.catalog(),
            "topics": sorted(host.docs),
        }

    def world_data(self) -> dict[str, Any]:
        return json.loads(self.github_file.read_text(encoding="utf-8"))

    def edit_world(self, mutator: Any) -> None:
        data = self.world_data()
        mutator(data)
        self.github_file.write_text(json.dumps(data, indent=2), encoding="utf-8")
        self.raw_github.refresh()
        self.github.forget(self.repo)

    def call(
        self,
        route: str,
        command: str,
        arguments: dict[str, Any],
        *,
        on_behalf_of: str | None = None,
        actor_id: str | None = None,
        token: TokenRecord | None = None,
    ) -> dict[str, Any]:
        """Call as the route's actor, or as ``actor_id`` on that route (another token), or as
        ``token``, the verified token botcore's HTTP host would hand the call (#4365)."""
        self.calls.append((route, command, dict(arguments)))
        base_actor = ROUTE_ACTORS[route]
        actor_id = token.actor if token is not None else actor_id
        actor = Actor(kind=base_actor.kind, id=actor_id or base_actor.id, on_behalf_of=on_behalf_of)
        bound = _CURRENT_TOKEN.set(token)
        try:
            result = asyncio.run(
                self._hosts[route].execute(command, arguments, CommandContext(actor=actor))
            )
        finally:
            _CURRENT_TOKEN.reset(bound)
        return result.model_dump(mode="json", exclude_none=True)

    def gateway(self, route: str) -> Gateway:
        """A route's Gateway over this harness's state, for a direct check."""
        return Gateway(self.github, self.config, self.state, route)

    @contextlib.contextmanager
    def as_token(self, token: TokenRecord) -> Iterator[None]:
        """Run a direct check as ``token``, as botcore's HTTP host binds a call (#4365)."""
        bound = _CURRENT_TOKEN.set(token)
        try:
            yield
        finally:
            _CURRENT_TOKEN.reset(bound)

    def upload(
        self, route: str, data: bytes, params: dict[str, Any], *, actor_id: str | None = None
    ) -> dict[str, Any]:
        self.uploads_log.append((route, dict(params)))
        actor = ROUTE_ACTORS[route]
        if actor_id is not None:
            actor = Actor(kind=actor.kind, id=actor_id)
        result = self._uploads.receive(route, actor, data, params)
        return result.model_dump(mode="json", exclude_none=True)
