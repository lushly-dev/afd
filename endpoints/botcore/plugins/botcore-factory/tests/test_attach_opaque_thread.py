"""Exercise exact command input separately from the proposed resolver under review."""

import pytest
from test_attach_launch_identity import BRANCH, INSTANCE, REVISION, SyntheticInspector, effects
from test_attach_launch_identity import registration as registration


@pytest.mark.parametrize("thread", ["opaque:worker/2", " opaque:worker/1 "])
async def test_exact_requested_thread(registration, thread):
    run, path, binding, expected, observed = registration
    inspector = SyntheticInspector(binding, expected, [observed])
    before = effects(run, path)
    result = await run.call(
        "cell_attach",
        host=run.host(instance_inspector=inspector),
        thread=thread,
        worktree=str(path),
        branch=BRANCH,
        provider_instance=INSTANCE,
        config_revision=REVISION,
    )
    assert not result.success and result.error.code == "INSTANCE_UNVERIFIABLE"
    assert effects(run, path) == before
    assert run.attach_calls == []
