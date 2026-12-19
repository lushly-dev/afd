"""CLI approval uses only the private in-process registry exchange."""

import json

import pytest
from click.testing import CliRunner

from afd.cli.main import cli


def module(tmp_path, *, gate=None, stall_ms=0):
    """Write a command module; ``gate`` holds the event-loop clock, ``stall_ms`` blocks first.

    With ``gate``, the loop clock stands still until that file names the monotonic time the
    test saw the prompt, and runs from that time on, so DirectClient's deadline, which starts
    before the prompt, cannot run out before the test has seen it.
    ``stall_ms`` blocks the process before approval is asked, as a starved runner can.
    """
    path = tmp_path / "commands.py"
    marker = tmp_path / "ran.txt"
    source = """from pathlib import Path
from afd import create_direct_registry, success
from afd.server import define_command, create_approval_middleware

@define_command(name="item-delete", description="Delete", approval="required")
async def delete(input):
    Path(MARKER).write_text("ran")
    return success({"deleted": True})

before = []
"""
    if gate is not None:
        source += """
import asyncio, time

loop = asyncio.get_running_loop()
held_at = loop.time()
started_at = None

def clock():
    global started_at
    if started_at is None:
        try:
            # The time the prompt was seen, not this poll's: the loop may be asleep then.
            started_at = float(Path(GATE).read_text())
        except FileNotFoundError:
            return held_at
    return held_at + time.monotonic() - started_at

loop.time = clock
""".replace("GATE", repr(str(gate)))
    if stall_ms:
        # A blocking stall: an asyncio sleep would never wake while the clock is held.
        source += f"""
import time

async def stall(name, input, context, next_fn):
    time.sleep({stall_ms / 1000!r})
    return await next_fn()

before.append(stall)
"""
    source += """
registry = create_direct_registry([delete], middleware=[*before, create_approval_middleware(
    secret="test-cli-private-approval-secret-0123456789abcdef", commands=[delete])])
"""
    path.write_text(source.replace("MARKER", repr(str(marker))))
    return path, marker


def test_json_noninteractive_call_holds_without_disclosing_credentials(tmp_path):
    path, marker = module(tmp_path)
    result = CliRunner().invoke(cli, ["--json", "call", "item-delete", "--module", str(path)])
    assert result.exit_code == 0, result.output
    body = json.loads(result.stdout)
    assert body["error"]["code"] == "APPROVAL_REQUIRED"
    assert "approvalToken" not in body["error"]["details"]
    assert not marker.exists()


def test_explicit_approve_retries_once(tmp_path):
    path, marker = module(tmp_path)
    result = CliRunner().invoke(
        cli, ["--json", "call", "item-delete", "--module", str(path), "--approve"]
    )
    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["success"]
    assert marker.read_text() == "ran"


def test_tool_arguments_never_authorize(tmp_path):
    path, marker = module(tmp_path)
    result = CliRunner().invoke(
        cli, ["--json", "call", "item-delete", '{"approval":"forged"}', "--module", str(path)]
    )
    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["error"]["code"] == "APPROVAL_REQUIRED"
    assert not marker.exists()


def test_remote_approve_is_rejected():
    result = CliRunner().invoke(cli, ["call", "item-delete", "--server", "mock", "--approve"])
    assert result.exit_code == 2
    assert "require --module" in result.output


def run_terminal(path, *, answer=None, timeout=None, gate=None, prompt=True):
    """Drain both output channels; start the response deadline when the prompt appears.

    ``gate`` is written once the prompt is seen, releasing a clock that ``module`` held.
    With ``prompt=False`` the call must end without ever asking.
    Returns stdout, the terminal and the seconds from the prompt to the first TIMEOUT.
    """
    import os
    import selectors
    import subprocess
    import sys
    import time

    if os.name != "posix":
        pytest.skip("A POSIX pseudo-terminal is required")
    import pty

    master, slave = pty.openpty()
    args = [
        sys.executable,
        "-c",
        "from afd.cli.main import cli; cli()",
        "call",
        "item-delete",
        "--module",
        str(path),
    ]
    if timeout is not None:
        args.extend(["--timeout", str(timeout)])
    process = subprocess.Popen(args, stdin=slave, stderr=slave, stdout=subprocess.PIPE)
    os.close(slave)
    terminal = bytearray()
    output = bytearray()
    prompt_at = None
    timeout_at = None
    # Interpreter/import time is unrelated to DirectClient's execution deadline.
    startup_deadline = time.monotonic() + 10
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(master, selectors.EVENT_READ, terminal)
            selector.register(process.stdout, selectors.EVENT_READ, output)
            while process.poll() is None or selector.get_map():
                deadline = startup_deadline if prompt_at is None else prompt_at + 3
                if time.monotonic() >= deadline:
                    stage = "before the prompt" if prompt_at is None else "waiting after the prompt"
                    pytest.fail(
                        f"CLI stalled {stage}: {bytes(terminal)!r}; stdout={bytes(output)!r}"
                    )
                for key, _events in selector.select(0.05):
                    try:
                        chunk = os.read(key.fd, 8192)
                    except OSError:
                        chunk = b""
                    if chunk:
                        key.data.extend(chunk)
                    else:
                        selector.unregister(key.fileobj)
                if prompt_at is None and b"Approve? [y/N]" in terminal:
                    prompt_at = time.monotonic()
                    if gate is not None:
                        # Replaced whole, so the child never reads a partial time.
                        written = gate.with_suffix(".tmp")
                        written.write_text(repr(prompt_at))
                        os.replace(written, gate)
                    if answer is not None:
                        os.write(master, answer)
                if timeout_at is None and b"TIMEOUT" in output + terminal:
                    timeout_at = time.monotonic()
        process.wait(timeout=1)
        exited_at = time.monotonic()
        seen = f"terminal={bytes(terminal)!r}; stdout={bytes(output)!r}"
        assert process.returncode == 0, seen
        if not prompt:
            assert prompt_at is None, seen
            return bytes(output), bytes(terminal), None
        assert prompt_at is not None, "The test must reach a real approval prompt: " + seen
        assert exited_at - prompt_at < 3
        reported = None if timeout_at is None else timeout_at - prompt_at
        return bytes(output), bytes(terminal), reported
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()
        process.stdout.close()
        os.close(master)


# The 150 ms stall fails if DirectClient's deadline stops following the loop's clock.
@pytest.mark.parametrize("stall_ms", [0, 150])
def test_unanswered_interactive_prompt_exits_on_deadline(tmp_path, stall_ms):
    """The 100 ms deadline is left unanswered after a real prompt, even after a long stall."""
    gate = tmp_path / "prompt-seen"
    path, marker = module(tmp_path, gate=gate, stall_ms=stall_ms)
    output, terminal, waited = run_terminal(path, timeout=100, gate=gate)
    assert b"TIMEOUT" in output + terminal
    assert b"Approval expires:" in terminal
    assert waited is not None and waited >= 0.1, "The prompt must stay open for the deadline"
    assert not marker.exists()


def test_deadline_spent_before_the_prompt_never_asks_or_runs(tmp_path):
    """A stall longer than the deadline ends the call before anyone is asked."""
    path, marker = module(tmp_path, stall_ms=150)
    output, terminal, _ = run_terminal(path, timeout=100, prompt=False)
    assert b"TIMEOUT" in output + terminal
    assert b"Approval expires:" not in terminal
    assert not marker.exists()


def test_module_with_postponed_dataclass_annotations_loads_and_is_cleaned_up(tmp_path):
    import sys

    path, marker = module(tmp_path)
    path.write_text(
        "from __future__ import annotations\nfrom dataclasses import dataclass\n"
        "@dataclass\nclass Input:\n    id: int\n\n" + path.read_text()
    )
    before = {key for key in sys.modules if key.startswith("_afd_call_")}
    for _ in range(2):
        result = CliRunner().invoke(
            cli, ["--json", "call", "item-delete", "--module", str(path), "--approve"]
        )
        assert result.exit_code == 0, result.output
        assert json.loads(result.stdout)["success"]
    assert marker.exists()
    assert {key for key in sys.modules if key.startswith("_afd_call_")} == before


def test_interactive_yes_and_no_are_real_human_decisions(tmp_path):
    for answer in (b"n\n", b"yes\n"):
        case = tmp_path / answer.strip().decode()
        case.mkdir()
        path, marker = module(case)
        output, terminal, _ = run_terminal(path, answer=answer)
        assert marker.exists() == (answer == b"yes\n")
        assert b"afdap1." not in output + terminal
