"""A prior resume cannot be replayed or bypassed on a repository alias."""

from contextlib import contextmanager

import pytest
from test_gateway_retained_scope import Authority, authorized_resume
from test_gateway_writers import REPO, fleet

from botcore_factory.gateway.retained_scope import HISTORY, Observation, prepare, resume
from botcore_factory.gateway.service import Refusal


def test_reused_generation_after_resume(tmp_path):
    f = fleet(tmp_path)
    a = Authority("writer-9")
    prepare(f.gw.state, a, "pause-1")
    authorized_resume(a)
    resume(f.gw.state, a, "resume-1")
    a.hold.update(repo=REPO.upper(), proof="pause-2")

    class Second:
        @contextmanager
        def exclusive(self, proof):
            assert proof == "pause-2"
            yield Observation(a.operation, True, a.now, a.until)

    state = fleet(tmp_path).gw.state
    with pytest.raises(Refusal):
        prepare(state, Second(), "pause-2")
    a.operation["generation"] += 1
    prepare(state, Second(), "pause-2")


@pytest.mark.parametrize("damage", [[], {"other": {}}, {"old": {"resume": {"proof": "other"}}}])
def test_uncertain_history(tmp_path, damage):
    state = fleet(tmp_path).gw.state
    state.put(HISTORY, damage)
    with pytest.raises(Refusal):
        prepare(state, Authority("writer-9"), "pause-1")
