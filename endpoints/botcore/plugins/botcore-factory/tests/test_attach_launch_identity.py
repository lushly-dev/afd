"""Offline proposal for #4012. No production reader, credentials or launches.

Exercise the shipped attach entry with a synthetic trusted inspector. Keep a control
using the same bindings and only the existing thread-to-instance projection.
"""

from dataclasses import dataclass, replace

import pytest
from test_cell_instances import RO_TOKEN_V2, _sample_bindings, _sample_t3_instances

from botcore_factory import cell_env
from botcore_factory.cell_instances import HostInstanceInspector
from botcore_factory.fixture_writers import FixtureWriters

BRANCH = "test/attach"
INSTANCE = "antigravity_cell_1"
REVISION = "rev-2026-12-12-a"


@dataclass(frozen=True)
class Launch:
    environment: str
    thread: str
    run: str
    instance: str


@dataclass(frozen=True)
class Observation:
    launch: Launch
    observed: int
    expires: int


class SyntheticInspector(HostInstanceInspector):
    """Model one independently pinned launch and a separate synthetic current read.

    Consumption models a single attempt under the attach lock. A durable authority
    spanning processes and a real reader are outside this test.
    """

    def __init__(self, binding, expected, observations):
        super().__init__(thread_resolver=self.resolve)
        self.binding = binding
        self.expected = expected
        self.observations = observations
        self.settings = _sample_t3_instances()
        self.settings[INSTANCE]["driver"] = binding.provider
        self.spent = False

    def bindings(self):
        return (self.binding,)

    def provider_instances(self):
        return self.settings

    def thread_instance(self, thread):
        # Preserve exact opaque identity before the legacy inspector strips whitespace.
        if self.expected is None or thread != self.expected.thread:
            return None
        return super().thread_instance(thread)

    def resolve(self, thread):
        if self.spent or len(self.observations) != 1 or self.expected is None:
            return None
        self.spent = True
        (current,) = self.observations
        if not (
            current.observed <= 100 < current.expires
            and current.launch == self.expected
            and thread == self.expected.thread
            and self.expected.run.strip()
            and self.expected.environment.strip()
        ):
            return None
        return current.launch.instance


class ProjectionOnly(SyntheticInspector):
    """The existing string-only lookup cannot distinguish two runs on one instance."""

    def resolve(self, thread):
        launch = self.observations[0].launch
        return launch.instance if launch.thread == thread else None


@pytest.fixture
async def registration(make_run, tmp_path, monkeypatch):
    run = make_run("fresh")
    reg = await run.call(
        "cell_register",
        issues=[101],
        branch=BRANCH,
        route="neon/medium",
        provider_instance=INSTANCE,
        config_revision=REVISION,
    )
    assert reg.success, reg.error
    cell = reg.data["cell"]
    binding = replace(_sample_bindings()[0], host=cell["machine"], provider=cell["planProvider"])
    expected = Launch("synthetic", "opaque:worker/1", "launch-2", INSTANCE)
    observed = Observation(Launch("synthetic", "opaque:worker/1", "launch-2", INSTANCE), 99, 101)
    path = tmp_path / "work"
    path.mkdir()
    # Detect a second write even if it reproduces exactly the same bytes.
    run.attach_calls = []
    marker = cell_env.write_cell_marker
    writer = FixtureWriters.issue_writer

    def mark(*args, **kwargs):
        run.attach_calls.append("marker")
        return marker(*args, **kwargs)

    def issue(*args, **kwargs):
        run.attach_calls.append("writer")
        return writer(*args, **kwargs)

    monkeypatch.setattr(cell_env, "write_cell_marker", mark)
    monkeypatch.setattr(FixtureWriters, "issue_writer", issue)
    return run, path, binding, expected, observed


async def attach(run, path, inspector):
    return await run.call(
        "cell_attach",
        host=run.host(instance_inspector=inspector),
        thread="opaque:worker/1",
        worktree=str(path),
        branch=BRANCH,
        provider_instance=INSTANCE,
        config_revision=REVISION,
    )


def effects(run, path):
    return (
        run.snapshot(),
        run.world_data().get("writers", []),
        {p.name: p.read_bytes() for p in (path / ".factory").glob("*")},
    )


async def test_swapped_launch_requires_more_than_instance_lookup(registration):
    run, path, binding, expected, observed = registration
    swapped = replace(observed, launch=replace(observed.launch, run="launch-1"))
    before = effects(run, path)
    result = await attach(run, path, SyntheticInspector(binding, expected, [swapped]))
    assert not result.success and result.error.code == "INSTANCE_UNVERIFIABLE"
    assert effects(run, path) == before
    assert run.attach_calls == []
    # Negative control reproduces the original false acceptance using only inert effects.
    control = await attach(run, path, ProjectionOnly(binding, expected, [swapped]))
    assert control.success, control.error


async def test_one_exact_launch_cannot_be_attached_twice(registration):
    run, path, binding, expected, observed = registration
    inspector = SyntheticInspector(binding, expected, [observed])
    first = await attach(run, path, inspector)
    assert first.success, first.error
    assert first.data["cell"]["state"] == "working"
    after = effects(run, path)
    assert len(after[1]) == 1 and {"cell.json", "cell.token"} <= after[2].keys()
    # Reconstruct the command host. The synthetic ledger lives outside the command.
    replay = await attach(run, path, inspector)
    assert not replay.success and replay.error.code == "INSTANCE_UNVERIFIABLE"
    assert effects(run, path) == after
    assert run.attach_calls == ["marker", "writer"]


@pytest.mark.parametrize(
    "case",
    [
        "blank-run",
        "blank-environment",
        "unbound",
        "absent",
        "conflict",
        "expired",
        "future",
        "environment",
        "thread",
        "instance",
        "ordinary",
        "disabled",
        "revision",
        "rotation",
        "host",
        "role",
        "driver",
    ],
)
async def test_wrong_evidence_has_no_attach_effects(registration, case):
    run, path, binding, expected, observed = registration
    inspector = SyntheticInspector(binding, expected, [observed])
    if case == "unbound":
        inspector.expected = None
    elif case in ("blank-run", "blank-environment"):
        field = case.removeprefix("blank-")
        inspector.expected = replace(expected, **{field: " "})
        inspector.observations = [
            replace(observed, launch=replace(observed.launch, **{field: " "}))
        ]
    elif case == "absent":
        inspector.observations = []
    elif case == "conflict":
        inspector.observations.append(replace(observed, launch=replace(expected, run="other")))
    elif case == "expired":
        inspector.observations = [replace(observed, expires=100)]
    elif case == "future":
        inspector.observations = [replace(observed, observed=101, expires=102)]
    elif case in ("environment", "thread", "instance"):
        inspector.observations = [
            replace(observed, launch=replace(observed.launch, **{case: "wrong"}))
        ]
    elif case == "ordinary":
        inspector.expected = replace(expected, instance="antigravity")
        inspector.observations = [
            replace(observed, launch=replace(observed.launch, instance="antigravity"))
        ]
    elif case == "disabled":
        inspector.binding = replace(binding, enabled=False)
    elif case == "revision":
        inspector.binding = replace(binding, config_revision="rev-2")
    elif case == "rotation":
        inspector.settings[INSTANCE]["env"].update(GH_TOKEN=RO_TOKEN_V2, GITHUB_TOKEN=RO_TOKEN_V2)
    elif case == "driver":
        inspector.settings[INSTANCE]["driver"] = "codex"
    else:
        inspector.binding = replace(binding, **{case: "other"})
    before = effects(run, path)
    result = await attach(run, path, inspector)
    reason = {
        "ordinary": "ORDINARY_INSTANCE_REFUSED",
        "disabled": "INSTANCE_DISABLED",
        "revision": "INSTANCE_REVISION_STALE",
        "rotation": "INSTANCE_REVISION_STALE",
        "host": "INSTANCE_HOST_MISMATCH",
        "role": "INSTANCE_ROLE_MISMATCH",
        "driver": "INSTANCE_PROVIDER_MISMATCH",
    }.get(case, "INSTANCE_UNVERIFIABLE")
    assert not result.success and result.error.code == reason, case
    assert effects(run, path) == before
    assert run.attach_calls == []
