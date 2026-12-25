"""#5416: the Linux import and reconfigure scripts hold writes as the updater does (#5040).

The actual ``import-data-linux.sh`` and ``reconfigure-linux.sh`` run, changed only in their
fixed paths and timeouts, in the updater's temporary root (``test_gateway_linux_update``): every
host tool they call is a stub on PATH, checked before each run, and the service is the synthetic
process that admits writes through the real ``maintenance`` module. Writers keep what the gateway
refuses and retry it after the run; every piece of work must be delivered exactly once.

Each script must refuse a hold already in place, place a fresh hold of its own under the
install lock, stop or restart a running service only on a fresh drained acknowledgment of that
hold from the service's own process, and lift only its own hold, and only once the process that
answers after the start has acknowledged it. Nothing here reads a real configuration, key,
token, network or host path; a fixture's success certifies nothing live.
"""

from __future__ import annotations

import io
import json
import os
import shutil
import signal
import subprocess
import sys
import tarfile
import time
from pathlib import Path

import pytest
from test_gateway_linux import IMPORT, RECONFIGURE, _other_hosts_data
from test_gateway_linux_update import (
    ADMIN,
    OLD_ADMIN,
    PRIOR_REV,
    WORLD,
    UpdateWorld,
    _exactly_once,
    _stub,
)

pytestmark = pytest.mark.skipif(sys.platform != "linux", reason="the Linux scripts run on Linux")

SCRIPTS = {"import": IMPORT, "reconfigure": RECONFIGURE}
KINDS = sorted(SCRIPTS)
#: The scripts' waits, cut to seconds (Root.copy already cuts START_SECONDS to 3).
TIMEOUTS = {"DRAIN_SECONDS": ("330", 8), "VERIFY_SECONDS": ("60", 3)}
#: A configuration the synthetic world can tell from the installed one.
NEW_CONFIG_MARK = '"writeOverlap": 5'
#: Polls of alive(pid) after SIGTERM before stop() escalates to SIGKILL (at 0.02 s each).
STOP_POLL_ATTEMPTS = 250


def _patch(text: str, old: str, new: str) -> str:
    assert text.count(old) == 1, old
    return text.replace(old, new)


# The updater's synthetic host, with what these scripts need on top: a restart (stop, then
# start), a start systemd refuses, another listener on the port, a MainPID other than the
# acknowledging process, a release whose behaviour depends on the configuration it starts with,
# and the hold and acknowledgment each start finds in the data.
SIBLING_WORLD = _patch(
    WORLD,
    '    release = world["releases"].get(revision, {})\n',
    '    release = world["releases"].get(revision, {})\n'
    "    from botcore_factory.gateway.maintenance import read_ack, read_hold\n"
    "    # What the data holds as systemd starts it, before the process can write anything.\n"
    '    found, ack = read_hold(BASE / "var-lib"), read_ack(BASE / "var-lib")\n'
    '    config = (BASE / "etc" / "gateway.json").read_text()\n'
    '    for mark, override in world.get("configs", {}).items():\n'
    "        if mark in config:\n"
    "            release = {**release, **override}\n",
)
SIBLING_WORLD = _patch(
    SIBLING_WORLD,
    '    event(world, "start", revision=revision, pid=process.pid)\n',
    '    event(world, "start", revision=revision, pid=process.pid,\n'
    '          hold=found and found["id"], ackPid=ack and ack.get("pid"))\n',
)
# A hold in the service account's data whose id no run would place, written there after the run
# checked and before it holds: shell syntax, and a line that reads as an instruction.
MALFORMED_ID = 'x"; touch owned; echo "\nTo lift the hold, run: sudo touch forged'
SIBLING_WORLD = _patch(
    SIBLING_WORLD,
    '    if name == "before-hold" and world["hooks"].pop("foreign-hold", None):\n',
    '    if name == "before-hold" and world["hooks"].pop("malformed-hold", None):\n'
    '        (BASE / "var-lib" / "maintenance" / "hold.json").write_text(\n'
    f'            json.dumps({{"id": {MALFORMED_ID!r}, "revision": "{PRIOR_REV}"}}))\n'
    '    if name == "before-hold" and world["hooks"].pop("foreign-hold", None):\n',
)
# An operator's hold placed after the check, with the id the hook names.
SIBLING_WORLD = _patch(
    SIBLING_WORLD,
    '    if name == "before-hold" and world["hooks"].pop("foreign-hold", None):\n'
    "        # An operator's hold, placed after the run checked for one and before it holds.\n"
    "        from botcore_factory.gateway.maintenance import place_hold\n"
    '        place_hold(BASE / "var-lib", "operator-hold", world["service"]["revision"])\n',
    '    if name == "before-hold" and (foreign := world["hooks"].pop("foreign-hold", None)):\n'
    "        from botcore_factory.gateway.maintenance import place_hold\n"
    '        hold_id = foreign if isinstance(foreign, str) else "operator-hold"\n'
    '        place_hold(BASE / "var-lib", hold_id, world["service"]["revision"])\n',
)
# As systemd stops a unit: it is inactive only once its process has exited, killed if it must
# be, so a slow exit on a loaded host never writes into data moved in after the stop.
SIBLING_WORLD = _patch(
    SIBLING_WORLD,
    "        for _ in range(100):\n"
    "            if not alive(pid):\n"
    "                break\n"
    "            time.sleep(0.02)\n",
    f"        for _ in range({STOP_POLL_ATTEMPTS}):\n"
    "            if not alive(pid):\n"
    "                break\n"
    "            time.sleep(0.02)\n"
    "        if alive(pid):\n"
    "            send_signal(pid, signal.SIGKILL)\n"
    "        while alive(pid):\n"
    "            time.sleep(0.02)\n",
)
SIBLING_WORLD = _patch(
    SIBLING_WORLD,
    '    elif args[:1] == ["start"]:\n        start(world)\n',
    '    elif args[:1] == ["start"]:\n'
    '        if world.get("fail-start"):\n'
    '            return 1, ""\n'
    "        start(world)\n"
    '    elif args[:1] == ["restart"]:\n'
    "        stop(world)\n"
    "        start(world)\n",
)
SIBLING_WORLD = _patch(
    SIBLING_WORLD,
    '        return 0, str(svc["pid"] if alive(svc["pid"]) else 0)\n',
    '        return 0, str(world.get("main-pid", svc["pid"] if alive(svc["pid"]) else 0))\n',
)
SIBLING_WORLD = _patch(
    SIBLING_WORLD,
    '        if tool == "curl":\n',
    '        if tool in ("curl", "ss") and world.get("foreign-listener"):\n'
    "            # Another process holds the port and answers as a gateway does.\n"
    '            return 0, "401" if tool == "curl" else (\n'
    "                'LISTEN 0 2048 127.0.0.1:18787 0.0.0.0:* users:((\"python\",pid=999,fd=7))')\n"
    '        if tool == "curl":\n',
)


def _data_archive(path: Path, extra: dict[str, bytes] | None = None) -> Path:
    """Another host's data directory, as the runbook packs it, with no mirror."""
    from botcore.host_tokens import TokenStore

    source = path.parent / f"{path.stem}-source"
    TokenStore(source / "tokens.json").ensure()
    files = {
        "tokens.json": (source / "tokens.json").read_bytes(),
        "state.json": json.dumps({"uploads": {}, "lanes": {}}).encode(),
        "journal/2026-12-01.jsonl": b'{"seq": 1}\n',
        **(extra or {}),
    }
    with tarfile.open(path, "w") as tar:
        for name, data in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    return path


class SiblingWorld(UpdateWorld):
    """The updater's world, running the import or the reconfigure script instead."""

    def __init__(self, tmp_path: Path, kind: str, **kwargs: object) -> None:
        super().__init__(tmp_path, **kwargs)  # type: ignore[arg-type]
        self.kind = kind
        (tmp_path / "world.py").write_text(SIBLING_WORLD, encoding="utf-8")
        r = self.root
        _stub(
            r.bin / "sudo",
            f'echo "$*" >> "{r.sudo_calls}"\n[ "$1" = -u ] || exit 97\nshift 2\n'
            f'case "$*" in *" maintenance hold "*) {self.world_cmd} hook before-hold;;\n'
            f'  *" maintenance wait --id "*) {self.world_cmd} hook before-wait;;\n'
            # The import reading the archive: it has begun to unpack and rebuild.
            f'  "cat "*.tar) {self.world_cmd} hook during-staging;; esac\n'
            'exec "$@"',
        )
        # A run ended between the import's two moves, or the second one failing.
        self.move_fault = tmp_path / "move-fault"
        _stub(
            r.bin / "mv",
            f'fault=$(cat "{self.move_fault}" 2>/dev/null)\n'
            f'case "$*" in *"/data {r.data}") [ "${{fault#fail}}" = "$fault" ] || exit 1;;\n'
            f'  "{r.data}.before-import-"*" {r.data}") [ "$fault" != fail-restore ] || exit 1;;\n'
            "esac\n"
            '/bin/mv "$@" || exit\n'
            f'case "$*" in "{r.data} {r.data}.before-import-"*)\n'
            f'  [ "$(cat "{self.move_fault}" 2>/dev/null)" != signal ] || kill -TERM $PPID;; esac',
        )
        # A signal once install has put the new gateway.json, or the one before it, in place.
        self.install_fault = tmp_path / "install-fault"
        install = r.bin / "install"
        text = install.read_text(encoding="utf-8")
        tail = 'exec /usr/bin/install "${args[@]}"'
        assert text.count(tail) == 1
        install.write_text(
            text.replace(
                tail,
                '/usr/bin/install "${args[@]}" || exit\n'
                f'fault=$(cat "{self.install_fault}" 2>/dev/null)\n'
                f'case "${{args[*]}}" in\n'
                f'  *"/gateway.json.prev {r.etc}/gateway.json") [ "$fault" = back ];;\n'
                f'  *" {r.etc}/gateway.json") [ "$fault" = new ];; *) false;; esac &&'
                " kill -TERM $PPID\nexit 0",
            ),
            encoding="utf-8",
        )
        # A removal of the run's temporary file that fails.
        self.rm_fault = tmp_path / "rm-fault"
        self.rm_refused = tmp_path / "rm-refused"
        _stub(
            r.bin / "rm",
            f'case "$*" in "-f {tmp_path}/tmp/tmp."*) [ ! -e "{self.rm_fault}" ] ||'
            f' {{ echo "$*" >> "{self.rm_refused}"; exit 1; }};; esac\n'
            'exec /bin/rm "$@"',
        )
        # A comparison that cannot read the files, and a lock that cannot be removed.
        self.cmp_fault = tmp_path / "cmp-fault"
        _stub(r.bin / "cmp", f'[ ! -e "{self.cmp_fault}" ] || exit 2\nexec /usr/bin/cmp "$@"')
        self.rmdir_fault = tmp_path / "rmdir-fault"
        _stub(
            r.bin / "rmdir",
            f'case "$*" in "{r.opt}/.install.lock") [ ! -e "{self.rmdir_fault}" ] || exit 1;;\n'
            "esac\n"
            'exec /bin/rmdir "$@"',
        )
        self.archive = _data_archive(tmp_path / "data.tar")
        self.config_dir = tmp_path / "config"
        self.config_dir.mkdir()
        new = json.loads(self.config)
        new["writeOverlap"] = 5
        self.new_config = json.dumps(new)
        assert NEW_CONFIG_MARK in self.new_config
        (self.config_dir / "gateway.json").write_text(self.new_config, encoding="utf-8")
        self.tokens_before = (self.root.data / "tokens.json").read_bytes()

    def script(self) -> Path:
        copy = self.root.copy(SCRIPTS[self.kind])
        text = copy.read_text(encoding="utf-8")
        for name, (live, seconds) in TIMEOUTS.items():
            if f"{name}={live}\n" in text:
                assert text.count(f"{name}={live}\n") == 1, name
                text = text.replace(f"{name}={live}\n", f"{name}={seconds}\n")
        copy.write_text(text, encoding="utf-8")
        self._assert_isolated(copy)
        return copy

    def argument(self) -> str:
        return str(self.archive if self.kind == "import" else self.config_dir)

    def go(self, argument: str | None = None) -> subprocess.CompletedProcess[str]:
        return subprocess.run(  # noqa: S603
            ["bash", str(self.script()), argument or self.argument()],  # noqa: S607
            capture_output=True,
            text=True,
            env=self.env,
            cwd=self.tmp,
            check=False,
            start_new_session=True,
            timeout=120,
        )

    def go_in_background(self) -> subprocess.Popen[str]:
        return subprocess.Popen(  # noqa: S603
            ["bash", str(self.script()), self.argument()],  # noqa: S607
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=self.env,
            cwd=self.tmp,
            start_new_session=True,
        )

    def in_flight(self, work: str, seconds: float) -> None:
        """A write the running service has admitted and holds open for ``seconds``."""
        self.tool("writer", work, str(seconds), "--no-wait")
        answer = self.tmp / "requests" / f"{work}.1.res"
        deadline = time.time() + 10
        while time.time() < deadline:
            if answer.exists() and json.loads(answer.read_text("utf-8"))["status"] == "admitted":
                return
            time.sleep(0.02)
        raise AssertionError(f"the synthetic service never admitted {work}")

    def kept_data(self) -> list[Path]:
        return sorted(self.tmp.glob("var-lib.before-import-*"))

    def sudo_lines(self) -> list[str]:
        calls = self.root.sudo_calls
        return calls.read_text(encoding="utf-8").splitlines() if calls.exists() else []


@pytest.fixture
def sibling(tmp_path):
    made: list[SiblingWorld] = []

    def make(kind: str, **kwargs: object) -> SiblingWorld:
        made.append(SiblingWorld(tmp_path, kind, **kwargs))
        return made[-1]

    yield make
    for w in made:
        w.stop_service()


def _out(done: subprocess.CompletedProcess[str]) -> str:
    return f"rc={done.returncode}\n--- stdout\n{done.stdout}\n--- stderr\n{done.stderr}"


def _nothing_changed(w: SiblingWorld, old_pid: int | None) -> None:
    """The service runs as it did, on the data and configuration it had."""
    assert w.events("stop") == [], w.world()["trace"]
    assert w.world()["interrupted"] == []
    if old_pid:
        assert w.world()["starts"] == [PRIOR_REV]
        assert w.world()["service"]["pid"] == old_pid
    assert w.kept_data() == [] and not list(w.tmp.glob("var-lib.import.*"))
    assert (w.root.data / "tokens.json").read_bytes() == w.tokens_before
    assert (w.root.etc / "gateway.json").read_text(encoding="utf-8") == w.config
    assert not (w.root.etc / "gateway.json.prev").exists()
    assert not (w.root.opt / ".install.lock").exists()


def _lifted_after_proof(w: SiblingWorld, old_pid: int | None) -> str:
    """The run's own hold was in place when the service started, and is gone now that the
    process that answered acknowledged its lifting. Returns the hold's id."""
    start = w.events("start")[-1]
    assert start["hold"] and start["hold"].startswith(f"{w.kind}-"), start
    assert w.hold() is None
    new_pid = w.world()["service"]["pid"]
    assert new_pid and new_pid != old_pid
    ack = w.ack()
    assert ack["pid"] == new_pid and not ack["held"] and ack["revision"] == PRIOR_REV
    return start["hold"]


# ── A hold already in place ─────────────────────────────────────────────


@pytest.mark.parametrize("kind", KINDS)
@pytest.mark.parametrize("left", ["update", "same-kind", "unreadable", "directory"])
def test_a_hold_already_in_place_is_refused_and_left_as_it_was(sibling, kind, left):
    """Whatever its id, its own kind's included, and whether or not it can be read."""
    from botcore_factory.gateway.maintenance import place_hold

    w = sibling(kind)
    old_pid = w.start_old()
    hold = w.root.data / "maintenance" / "hold.json"
    hold.parent.mkdir(mode=0o700, exist_ok=True)  # the service made it for its acks
    if left == "update":
        place_hold(w.root.data, "update-earlier", PRIOR_REV)
    elif left == "same-kind":
        place_hold(w.root.data, f"{kind}-20261219T000000Z-1", PRIOR_REV)
    elif left == "unreadable":
        hold.write_bytes(b'{"id": ')
    else:
        hold.mkdir()
    before = "a directory" if hold.is_dir() else hold.read_bytes()
    done = w.go()
    assert done.returncode == 2, _out(done)
    assert "Writes are already held" in done.stderr
    assert "nothing was changed" in done.stderr
    assert ("a directory" if hold.is_dir() else hold.read_bytes()) == before
    assert not [line for line in w.sudo_lines() if " maintenance hold " in line]
    _nothing_changed(w, old_pid)


@pytest.mark.parametrize("kind", KINDS)
@pytest.mark.parametrize(
    "admin",
    [
        OLD_ADMIN,  # a release from before the hold
        'echo "{}"',  # a status with neither hold nor ack
        "exit 1",  # a command that fails
        # A status that reads as no hold, from a command that then fails.
        f'[ "$1" = maintenance ] && {{ echo \'{{"hold": null, "ack": null}}\'; exit 1; }}\n{ADMIN}',
    ],
)
def test_a_running_release_that_cannot_hold_writes_is_refused(sibling, kind, admin):
    w = sibling(kind, old_admin=admin)
    old_pid = w.start_old(acks=False, honors=False)
    done = w.go()
    assert done.returncode == 2, _out(done)
    if kind == "import" and admin == "exit 1":
        # The import's earlier probe of `token owner` refuses it first.
        assert "has no `token owner`" in done.stderr
    else:
        assert "cannot hold writes, or did not answer whether it can" in done.stderr
    assert w.hold() is None
    _nothing_changed(w, old_pid)


@pytest.mark.parametrize("kind", KINDS)
def test_a_hold_placed_by_someone_else_after_the_check_is_named_and_kept(sibling, kind):
    """An operator's hold, placed after the run checked and before it holds: the run neither
    takes it over nor lifts it, and stops nothing."""
    w = sibling(kind)
    old_pid = w.start_old()
    w.set("hooks", {"foreign-hold": True})
    done = w.go()
    assert done.returncode != 0, _out(done)
    assert w.hold()["id"] == "operator-hold"
    assert "Writes stay held (operator-hold)" in done.stderr
    assert "--id operator-hold" in done.stderr and f"--id {kind}-" not in done.stderr
    _nothing_changed(w, old_pid)


@pytest.mark.parametrize("kind", KINDS)
def test_a_hold_whose_id_no_run_places_is_never_put_in_a_command_line(sibling, kind):
    """The data is the service account's: a hold it wrote with an id no run would place is
    kept, and the run points to `maintenance status` instead of printing a command with it."""
    w = sibling(kind)
    old_pid = w.start_old()
    w.set("hooks", {"malformed-hold": True})
    done = w.go()
    assert done.returncode != 0, _out(done)
    assert w.hold()["id"] == MALFORMED_ID
    assert "by a hold whose id no run places" in done.stderr
    assert "maintenance status --data" in done.stderr
    assert "maintenance release" not in done.stderr and "--id x" not in done.stderr
    assert MALFORMED_ID not in done.stderr
    assert not [line for line in done.stderr.splitlines() if line.startswith("To lift")]
    _nothing_changed(w, old_pid)


@pytest.mark.parametrize("kind", KINDS)
def test_a_hold_named_none_is_never_taken_for_no_hold(sibling, kind):
    """`none` is an id an operator may give: the run says it stays held, never that writes are
    taken."""
    w = sibling(kind)
    old_pid = w.start_old()
    w.set("hooks", {"foreign-hold": "none"})
    done = w.go()
    assert done.returncode != 0, _out(done)
    assert w.hold()["id"] == "none"
    assert "Writes stay held (none)" in done.stderr
    assert "No hold is in place" not in done.stderr
    _nothing_changed(w, old_pid)


def test_a_reconfigure_whose_temporary_file_cannot_be_removed_still_unwinds(sibling):
    """Cleanup goes on past a step that fails: the run's own hold is lifted and the lock is
    released, and the run still fails."""
    w = sibling("reconfigure")
    old_pid = w.start_old(acks=False)
    w.rm_fault.write_text("", encoding="utf-8")
    done = w.go()
    assert done.returncode == 1, _out(done)
    assert w.rm_refused.read_text(encoding="utf-8").startswith(f"-f {w.tmp}/tmp/tmp.")
    assert "The hold on writes is lifted" in done.stderr
    assert w.hold() is None
    _nothing_changed(w, old_pid)


# ── The drain ───────────────────────────────────────────────────────────


@pytest.mark.parametrize("kind", KINDS)
def test_a_write_in_flight_finishes_and_later_writes_are_refused_then_delivered_once(sibling, kind):
    w = sibling(kind)
    old_pid = w.start_old()
    # One write is in flight as the run begins, one arrives once writes are held (for the
    # import, after its rebuild), and one after the drain, before the stop.
    w.in_flight("W-in-flight", 3)
    w.hook("during-staging" if kind == "import" else "before-wait", "W-after-hold")
    w.hook("before-stop", "W-after-drain", seconds=2)
    done = w.go()
    assert done.returncode == 0, _out(done)
    # The stop cut nothing off: the write in flight had finished, done by the old process.
    assert w.events("stop")[0]["inFlight"] == [] and w.world()["interrupted"] == []
    assert w.deliveries()["W-in-flight"][0]["pid"] == old_pid
    # The late arrival was refused under the run's own hold, and the writer kept it.
    refused = w.events("refused")
    assert [e["work"] for e in refused] == ["W-after-hold", "W-after-drain"]
    assert "W-after-hold" not in w.deliveries() and "W-after-drain" not in w.deliveries()
    assert "acknowledged the hold with no write in flight" in done.stdout
    hold_id = _lifted_after_proof(w, old_pid)
    assert {e["holdId"] for e in refused} == {hold_id}
    if kind == "reconfigure":
        assert (w.root.etc / "gateway.json").read_text(encoding="utf-8") == w.new_config
        assert (w.root.etc / "gateway.json.prev").read_text(encoding="utf-8") == w.config
    else:
        # Nothing was written to the data moved aside once writes were held.
        [kept] = w.kept_data()
        assert (kept / "synthetic-done").read_text(encoding="utf-8").split() == ["W-in-flight"]
    assert not (w.root.opt / ".install.lock").exists()
    w.retry_kept()
    _exactly_once(w, "W-in-flight", "W-after-hold", "W-after-drain")


@pytest.mark.parametrize("kind", KINDS)
def test_a_write_that_never_drains_stops_nothing_and_lifts_only_the_runs_hold(sibling, kind):
    w = sibling(kind)
    old_pid = w.start_old()
    # In flight until this test lets it go, so it outlasts the drain's wait, and for the import its
    # rebuild too, however loaded the host is.
    release = w.tmp / "requests" / "park-in-flight-W-stuck"
    release.touch()
    try:
        w.in_flight("W-stuck", 1)
        done = w.go()
        assert done.returncode == 1, _out(done)
        assert "did not acknowledge the hold with no write in flight" in done.stderr
        assert "The hold on writes is lifted: the service was never stopped." in done.stderr
        assert w.hold() is None
        _nothing_changed(w, old_pid)
        w.await_ack(lambda a: a["inFlight"] == 1 and not a["held"])
        assert w.deliveries() == {}
    finally:
        release.unlink()
    w.await_ack(lambda a: a["inFlight"] == 0 and not a["held"])
    _exactly_once(w, "W-stuck")


@pytest.mark.parametrize("kind", KINDS)
@pytest.mark.parametrize("ack", ["missing", "stale", "other-revision", "app-switched", "other-pid"])
def test_no_fresh_matching_drained_acknowledgment_stops_nothing(sibling, kind, ack):
    """Missing: the service never acknowledges. Stale: an acknowledgment of the run's own hold,
    drained, from the running process, but 30 s old. The others are fresh but from the wrong
    release or process: the process reports another revision, `app` was switched by hand to
    another release, or systemd's MainPID is not the process that acknowledges."""
    w = sibling(kind)
    if ack in ("missing", "stale"):
        old_pid = w.start_old(acks=False)
        if ack == "stale":
            w.set("hooks", {"stale-ack": True})
    elif ack == "other-revision":
        old_pid = w.start_old(reports="0123456789")
    else:
        old_pid = w.start_old()
    if ack == "app-switched":
        other = w.root.opt / "releases" / "0123456789-20261210T000000Z"
        shutil.copytree(w.old_release, other, symlinks=True)
        (other / "REVISION").write_text("0123456789\n", encoding="ascii")
        (w.root.opt / "app").unlink()
        (w.root.opt / "app").symlink_to(other)
    elif ack == "other-pid":
        w.set("main-pid", 999999)
    done = w.go()
    assert done.returncode == 1, _out(done)
    if ack == "stale":
        stale = w.events("stale-ack")
        assert stale and stale[0]["holdId"].startswith(f"{kind}-")
    assert "did not acknowledge the hold with no write in flight" in done.stderr
    assert "The hold on writes is lifted: the service was never stopped." in done.stderr
    assert w.hold() is None
    _nothing_changed(w, old_pid)


@pytest.mark.parametrize("kind", KINDS)
def test_a_state_systemd_fails_to_report_is_drained_like_a_running_service(sibling, kind):
    w = sibling(kind)
    old_pid = w.start_old()
    w.in_flight("W-in-flight", 3)
    w.set("state-fails", 1)
    done = w.go()
    assert done.returncode == 0, _out(done)
    assert w.events("stop")[0]["inFlight"] == [] and w.world()["interrupted"] == []
    _lifted_after_proof(w, old_pid)
    _exactly_once(w, "W-in-flight")


@pytest.mark.parametrize("race", ["sigterm", "sigkill"])
def test_reconfigure_persists_stop_event_when_service_exits_before_signal(sibling, race):
    """#5524: if the synthetic service exits and is reaped between alive(pid) and os.kill()
    during stop(), the harness must not abort before locked() persists the stop event.
    SIGKILL after a slow exit is the inferred CI failure path; SIGTERM exercises the same
    unguarded os.kill defect at the sibling signal call."""
    w = sibling("reconfigure")
    old_pid = w.start_old()
    w.in_flight("W-in-flight", 0.5)
    w.set("state-fails", 1)
    race_hit = w.tmp / "race-hit"

    # Wrap world.py's signal and liveness probes so stop() deterministically hits a real kernel
    # ProcessLookupError right when sending SIGTERM or SIGKILL, without waiting 5 s.
    world_path = w.tmp / "world.py"
    world_src = world_path.read_text(encoding="utf-8")
    if race == "sigterm":
        hook = (
            f"\n_real_kill = os.kill\n"
            f"def _racing_kill(pid, sig):\n"
            f"    if pid == {old_pid} and sig == signal.SIGTERM:\n"
            f"        try:\n"
            f"            _real_kill(pid, signal.SIGKILL)\n"
            f"        except ProcessLookupError:\n"
            f"            pass\n"
            f"        deadline = time.monotonic() + 15.0\n"
            f"        while Path(f'/proc/{{pid}}').exists() and time.monotonic() < deadline:\n"
            f"            time.sleep(0.01)\n"
            f"        try:\n"
            f"            return _real_kill(pid, sig)\n"
            f"        except ProcessLookupError:\n"
            f"            Path({str(race_hit)!r}).write_text('esrch')\n"
            f"            raise\n"
            f"    return _real_kill(pid, sig)\n"
            f"os.kill = _racing_kill\n"
        )
    else:
        hook = (
            f"\n_real_kill = os.kill\n"
            f"_real_alive = alive\n"
            f"_real_sleep = time.sleep\n"
            f"_state = {{'saw_term': False, 'checks': 0}}\n"
            f"def _racing_alive(pid):\n"
            f"    if (\n"
            f"        pid == {old_pid}\n"
            f"        and _state['saw_term']\n"
            f"        and _state['checks'] < {STOP_POLL_ATTEMPTS + 1}\n"
            f"    ):\n"
            f"        _state['checks'] += 1\n"
            f"        return True\n"
            f"    return _real_alive(pid)\n"
            f"def _fast_sleep(seconds):\n"
            f"    if _state['saw_term'] and _state['checks'] <= {STOP_POLL_ATTEMPTS}:\n"
            f"        return\n"
            f"    _real_sleep(seconds)\n"
            f"def _racing_kill(pid, sig):\n"
            f"    if pid == {old_pid} and sig == signal.SIGTERM:\n"
            f"        _state['saw_term'] = True\n"
            f"        return _real_kill(pid, sig)\n"
            f"    if pid == {old_pid} and sig == signal.SIGKILL:\n"
            f"        try:\n"
            f"            _real_kill(pid, signal.SIGKILL)\n"
            f"        except ProcessLookupError:\n"
            f"            pass\n"
            f"        deadline = time.monotonic() + 15.0\n"
            f"        while Path(f'/proc/{{pid}}').exists() and time.monotonic() < deadline:\n"
            f"            _real_sleep(0.01)\n"
            f"        try:\n"
            f"            return _real_kill(pid, sig)\n"
            f"        except ProcessLookupError:\n"
            f"            Path({str(race_hit)!r}).write_text('esrch')\n"
            f"            raise\n"
            f"    return _real_kill(pid, sig)\n"
            f"alive = _racing_alive\n"
            f"time.sleep = _fast_sleep\n"
            f"os.kill = _racing_kill\n"
        )
    marker = "\nmain()\n"
    assert world_src.count(marker) == 1
    world_path.write_text(world_src.replace(marker, hook + marker), encoding="utf-8")

    done = w.go()
    assert done.returncode == 0, _out(done)
    assert race_hit.exists(), f"did not exercise ProcessLookupError on {race}"
    stops = w.events("stop")
    assert len(stops) == 1, w.world()["trace"]
    assert stops[0]["pid"] == old_pid
    assert stops[0]["inFlight"] == [] and w.world()["interrupted"] == []
    assert "stop factory-gateway.service" in w.world()["systemctl"]
    _lifted_after_proof(w, old_pid)
    _exactly_once(w, "W-in-flight")


@pytest.mark.parametrize(
    ("stat_text", "expected"),
    [
        ("123 (python) S 1 1 1", True),
        ("123 (python) Z 1 1 1", False),
        ("123 (python) X 1 1 1", False),
        ("123 (python) x 1 1 1", False),
    ],
)
def test_synthetic_alive_handles_dead_proc_stat(stat_text, expected):
    """#5524: alive() treats dead/zombie /proc/<pid>/stat states (Z, X, x) as not alive."""
    snippet = SIBLING_WORLD[
        SIBLING_WORLD.index("def alive(pid):") : SIBLING_WORLD.index("\ndef locked(")
    ]
    ns: dict[str, object] = {}

    class _FakePath:
        def __init__(self, _value: str) -> None:
            pass

        def read_text(self) -> str:
            return stat_text

    ns["Path"] = _FakePath
    exec(snippet, ns)  # noqa: S102
    assert ns["alive"](123) is expected  # type: ignore[operator]


@pytest.mark.parametrize("kind", KINDS)
def test_an_unreported_state_is_never_taken_for_down(sibling, kind):
    """The service is gone, but systemd cannot say so: the run does not take it for stopped,
    finds no acknowledgment to stop on, and changes nothing."""
    w = sibling(kind)
    w.start_old()
    w.tool("kill-service")
    w.set("state-fails", 1000)
    done = w.go()
    assert done.returncode == 1, _out(done)
    assert "did not acknowledge the hold with no write in flight" in done.stderr
    assert w.hold() is None
    assert w.world()["starts"] == [PRIOR_REV]
    _nothing_changed(w, None)


@pytest.mark.parametrize("kind", KINDS)
def test_a_unit_systemd_reports_down_is_held_without_a_drain_and_proved_before_lifting(
    sibling, kind
):
    w = sibling(kind)
    w.release(PRIOR_REV)
    done = w.go()
    assert done.returncode == 0, _out(done)
    sudo = w.sudo_lines()
    assert [line for line in sudo if f" maintenance hold --id {kind}-" in line]
    # The landed rule: a unit systemd reports inactive has no process to drain.
    assert not [line for line in sudo if "--drained" in line]
    _lifted_after_proof(w, None)
    w.tool("writer", "W-after")
    _exactly_once(w, "W-after")


# ── Interruption ────────────────────────────────────────────────────────


@pytest.mark.parametrize("kind", KINDS)
def test_an_interruption_before_the_stop_unwinds_only_its_own_hold(sibling, kind):
    w = sibling(kind)
    old_pid = w.start_old()
    w.in_flight("W-slow", 6)
    run = w.go_in_background()
    deadline = time.time() + 30
    while time.time() < deadline and w.hold() is None:
        time.sleep(0.05)
    assert w.hold() is not None, "the run never placed its hold"
    os.kill(run.pid, signal.SIGTERM)
    _out_text, err = run.communicate(timeout=30)
    assert run.returncode == 143, err
    assert "The hold on writes is lifted: the service was never stopped." in err
    assert w.hold() is None
    _nothing_changed(w, old_pid)
    w.await_ack(lambda a: a["inFlight"] == 0 and not a["held"], timeout=15)
    _exactly_once(w, "W-slow")


@pytest.mark.parametrize("kind", KINDS)
def test_an_interruption_after_the_stop_keeps_the_hold(sibling, kind):
    w = sibling(kind)
    w.start_old()
    # The next start never answers, so the run is still waiting on it when interrupted.
    w.release(PRIOR_REV, answers=False)
    run = w.go_in_background()
    deadline = time.time() + 60
    while time.time() < deadline and len(w.world()["starts"]) < 2:
        time.sleep(0.05)
    assert len(w.world()["starts"]) == 2, "the service never started again"
    os.kill(run.pid, signal.SIGTERM)
    _out_text, err = run.communicate(timeout=30)
    assert run.returncode == 143, err
    hold = w.hold()
    assert hold is not None and hold["id"].startswith(f"{kind}-")
    assert f"Writes stay held ({hold['id']})" in err
    assert f"maintenance release --id {hold['id']}" in err
    assert w.events("start")[-1]["hold"] == hold["id"]
    if kind == "import":
        [kept] = w.kept_data()
        assert json.loads((kept / "maintenance" / "hold.json").read_text("utf-8")) == hold
    w.tool("writer", "W-while-held")
    assert w.deliveries() == {} and w.world()["kept"] == ["W-while-held"]


# ── The import: the hold goes with the data ─────────────────────────────


@pytest.mark.parametrize("found", ["readable", "unreadable", "not-a-directory"])
def test_an_import_refuses_an_archive_that_carries_a_hold(sibling, found):
    w = sibling("import")
    old_pid = w.start_old()
    readable = {"id": "update-on-the-mac", "revision": PRIOR_REV, "createdAt": 1.0}
    carried = {
        "readable": {"maintenance/hold.json": json.dumps(readable).encode()},
        "unreadable": {"maintenance/hold.json": b"\x00"},
        # Not the directory a hold would be in: whether it holds one cannot be told.
        "not-a-directory": {"maintenance": b"{}"},
    }[found]
    w.archive = _data_archive(w.tmp / "held.tar", carried)
    done = w.go()
    assert done.returncode != 0, _out(done)
    assert "The archive carries a hold" in done.stderr
    assert "Failed before anything changed" in done.stderr
    assert w.hold() is None
    _nothing_changed(w, old_pid)


def test_an_import_keeps_its_hold_in_both_data_directories_and_carries_no_acknowledgment(
    sibling,
):
    """The other host's acknowledgment names a process of that host: it is left behind, and
    the started service finds only the run's own hold, which the kept data holds too."""
    w = sibling("import")
    old_pid = w.start_old()
    other_ack = {
        "holdId": None,
        "held": False,
        "inFlight": 0,
        "deferred": 0,
        "pid": 4242,
        "revision": PRIOR_REV,
        "seq": 9,
        "at": time.time() + 3600,
    }
    w.archive = _data_archive(
        w.tmp / "acked.tar", {"maintenance/ack.json": json.dumps(other_ack).encode()}
    )
    done = w.go()
    assert done.returncode == 0, _out(done)
    hold_id = _lifted_after_proof(w, old_pid)
    assert w.events("start")[-1]["ackPid"] is None, w.world()["trace"]
    # Going back to the kept data keeps writes held until a release is proved on it.
    [kept] = w.kept_data()
    kept_hold = json.loads((kept / "maintenance" / "hold.json").read_text(encoding="utf-8"))
    assert kept_hold["id"] == hold_id
    assert f"maintenance release --id {hold_id}" in done.stdout


def test_an_import_that_cannot_put_this_hosts_data_back_says_so(sibling):
    """Both the second move and the move back fail: the run names where this host's data is,
    held, and tells the operator to move it back before the service starts."""
    w = sibling("import")
    w.start_old()
    w.move_fault.write_text("fail-restore", encoding="utf-8")
    done = w.go()
    assert done.returncode == 1, _out(done)
    [kept] = w.kept_data()
    assert not w.root.data.exists()
    hold = json.loads((kept / "maintenance" / "hold.json").read_text(encoding="utf-8"))
    assert hold["id"].startswith("import-")
    assert f"move it back: sudo mv {kept} {w.root.data}" in done.stderr
    assert f"It holds {hold['id']}, so the service starts held" in done.stderr
    assert (
        "systemctl start" not in done.stderr and "to go back, stop the service" not in done.stderr
    )
    assert not (w.root.opt / ".install.lock").exists()


@pytest.mark.parametrize("fault", ["signal", "fail"])
def test_an_import_ended_between_its_two_moves_puts_this_hosts_data_back(sibling, fault):
    """Signalled right after this host's data was moved aside, or the imported data failing to
    move in: the data goes back, its hold with it, and what the run says matches the disk."""
    w = sibling("import")
    w.start_old()
    w.move_fault.write_text(fault, encoding="ascii")
    done = w.go()
    assert done.returncode == (143 if fault == "signal" else 1), _out(done)
    assert "This host's data is moved back" in done.stderr
    assert "Failed with the service stopped and its data unchanged" in done.stderr
    assert "imported data was moved into place" not in done.stderr
    assert w.kept_data() == [] and not list(w.tmp.glob("var-lib.import.*"))
    assert (w.root.data / "tokens.json").read_bytes() == w.tokens_before
    hold = w.hold()
    assert hold is not None and hold["id"].startswith("import-")
    assert f"Writes stay held ({hold['id']})" in done.stderr


@pytest.mark.parametrize(
    "failure",
    [
        "answers",  # it never answers
        "acks",  # it answers, but never acknowledges the hold
        "reports",  # it answers and acknowledges the hold, as another revision
        "foreign-listener",  # another process holds the port and answers 401
        "fail-start",  # systemd could not start it at all
        "fail-start+foreign-listener",  # and another process answers in its place
    ],
)
def test_an_import_whose_service_is_not_proved_keeps_the_hold(sibling, failure):
    """The data is in place, but the started service does not answer from its own process or
    does not acknowledge the hold: the hold stays in the imported data and the data kept."""
    w = sibling("import")
    w.start_old()
    if failure in ("answers", "acks"):
        w.release(PRIOR_REV, **{failure: False})
    elif failure == "reports":
        w.release(PRIOR_REV, reports="0123456789")
    else:
        for knob in failure.split("+"):
            w.set(knob, True)
    done = w.go()
    assert done.returncode == 1, _out(done)
    if failure in ("acks", "reports"):
        assert f"did not acknowledge the hold as {PRIOR_REV}" in done.stderr
    else:
        assert "did not answer from the service" in done.stderr
    hold = w.hold()
    assert hold is not None and hold["id"].startswith("import-")
    assert f"Writes stay held ({hold['id']})" in done.stderr
    assert "Failed after the imported data was moved into place" in done.stderr
    # The data kept holds the tokens that opened it, and the hold: going back is a move.
    assert "to go back, stop the service" in done.stderr
    [kept] = w.kept_data()
    assert json.loads((kept / "maintenance" / "hold.json").read_text("utf-8")) == hold
    assert "answers (401 without a token)" not in done.stdout
    token_dir = w.root.owner_home / ".config" / "factory-gateway"
    assert not token_dir.exists() or list(token_dir.iterdir()) == []
    assert not (w.root.opt / ".install.lock").exists()


@pytest.mark.skipif(shutil.which("git") is None, reason="needs git")
def test_import_moves_the_other_hosts_data_into_place(sibling):
    """The runbook's archive, mirrors rebuilt while writes are held."""
    w = sibling("import")
    old_pid = w.start_old()
    w.archive, mac_owner, main = _other_hosts_data(w.tmp)
    token_dir = w.root.owner_home / ".config" / "factory-gateway"
    token_dir.mkdir(parents=True)
    (token_dir / "owner.token").write_text("issued-by-this-host-before-the-import", "utf-8")

    done = w.go()

    assert done.returncode == 0, _out(done)
    assert "1 tokens, 1 journal days, 1 mirrors" in done.stdout
    calls = [c for c in w.root.called() if c.startswith(("chown ", "systemctl st", "systemctl en"))]
    assert calls[0].startswith(f"chown -R factorygw:factorygw {w.tmp}/var-lib.import.")
    assert calls[1:] == [
        "systemctl stop factory-gateway.service",
        "systemctl enable --quiet factory-gateway.service",
        "systemctl start factory-gateway.service",
    ]
    _lifted_after_proof(w, old_pid)
    # The service account runs nothing inside root's staging directory, git least of all.
    assert [line for line in w.root.ran_as("factorygw") if "git" in line] == []
    [kept] = w.kept_data()
    assert (kept / "tokens.json").exists()
    assert not list(w.tmp.glob("var-lib.import.*"))
    assert sorted(p.name for p in w.root.data.iterdir()) == [
        "journal",
        "maintenance",
        "mirrors",
        "state.json",
        "tokens.json",
        "tokens.json.lock",
    ]
    # The hold is lifted; what is left is the started process's own acknowledgment. It writes one
    # every 0.1 s, so a partial file is there during a write and none once the writer is done.
    pid = w.world()["service"]["pid"]
    partial, *rest = w.stop_during_ack()
    assert partial.startswith(f".ack.json.{pid}.") and rest == ["ack.json"]
    assert sorted(p.name for p in (w.root.data / "maintenance").iterdir()) == ["ack.json"]
    mirror = w.root.data / "mirrors" / "example-org__example-repo.git"
    git = ["git", "--git-dir", str(mirror)]
    for key in ("core.ignorecase", "core.precomposeunicode", "core.fsmonitor"):
        unset = subprocess.run([*git, "config", "--get", key], check=False)  # noqa: S603
        assert unset.returncode == 1, key
    assert not (mirror / "hooks").exists() or not any((mirror / "hooks").iterdir())
    for ref in ("refs/heads/main", "refs/uploads/u-1"):
        got = subprocess.run(  # noqa: S603
            [*git, "rev-parse", ref], capture_output=True, text=True, check=True
        ).stdout.strip()
        assert got == main, ref
    # The Mac's owner token opens the imported data, so none is issued and no file is written
    # (#4175). The file an earlier install left is named for the owner to delete, never read,
    # moved or copied.
    from botcore.host_tokens import TokenStore

    store = TokenStore(w.root.data / "tokens.json")
    assert store.verify(mac_owner) is not None
    assert [r.route for r in store.list()] == ["owner"]
    assert "kept: 1 active owner token(s)" in done.stdout
    assert sorted(path.name for path in token_dir.iterdir()) == ["owner.token"]
    assert (token_dir / "owner.token").read_text("utf-8") == "issued-by-this-host-before-the-import"
    assert f"     {token_dir}/owner.token\n" in done.stderr
    assert not (w.root.opt / ".install.lock").exists()


@pytest.mark.skipif(shutil.which("git") is None, reason="needs git")
@pytest.mark.parametrize("route", ["lane", None])
def test_an_import_with_no_owner_token_and_no_terminal_issues_none_and_writes_none(sibling, route):
    # None: a gateway nobody was ever given a token for, whose store is empty (#4175).
    w = sibling("import")
    w.start_old()
    w.archive, _, _ = _other_hosts_data(w.tmp, route=route)
    done = w.go()
    assert done.returncode == 0, _out(done)
    from botcore.host_tokens import TokenStore

    routes = [r.route for r in TokenStore(w.root.data / "tokens.json").list()]
    assert routes == ([route] if route else [])
    assert "none: this gateway has no active owner token, and none is issued" in done.stdout
    token_dir = w.root.owner_home / ".config" / "factory-gateway"
    assert not token_dir.exists() or list(token_dir.iterdir()) == []
    assert "These files hold an owner token" not in done.stderr


def test_import_reads_an_archive_named_from_where_it_ran(sibling):
    w = sibling("import")
    w.release(PRIOR_REV)
    done = w.go(w.archive.name)  # run from the archive's directory
    assert done.returncode == 0, _out(done)
    assert f"2. Unpack, check and rebuild {w.archive}" in done.stdout


# ── The reconfigure: going back ─────────────────────────────────────────


@pytest.mark.parametrize(
    "failure", [{"answers": False}, {"acks": False}, {"reports": "0123456789"}], ids=str
)
def test_a_configuration_whose_service_is_not_proved_is_put_back_before_work_resumes(
    sibling, failure
):
    w = sibling("reconfigure")
    old_pid = w.start_old()
    w.set("configs", {NEW_CONFIG_MARK: failure})
    w.hook("before-stop", "W-during-reconfigure")
    done = w.go()
    assert done.returncode == 1, _out(done)
    assert "Went back to the configuration before" in done.stderr
    assert "work resumes" in done.stderr
    assert (w.root.etc / "gateway.json").read_text(encoding="utf-8") == w.config
    assert w.world()["starts"] == [PRIOR_REV, PRIOR_REV, PRIOR_REV]
    _lifted_after_proof(w, old_pid)
    assert w.deliveries() == {}
    w.retry_kept()
    _exactly_once(w, "W-during-reconfigure")


def test_a_reconfigure_whose_going_back_cannot_be_proved_keeps_the_hold(sibling):
    w = sibling("reconfigure")
    w.start_old()
    w.set("configs", {NEW_CONFIG_MARK: {"acks": False}})
    # The running process acknowledges; any process started from now on does not.
    w.release(PRIOR_REV, acks=False)
    done = w.go()
    assert done.returncode == 1, _out(done)
    assert "Going back failed" in done.stderr
    hold = w.hold()
    assert hold is not None and hold["id"].startswith("reconfigure-")
    assert f"Writes stay held ({hold['id']})" in done.stderr
    w.tool("writer", "W-while-held")
    assert w.deliveries() == {}


def test_a_reconfigure_ended_once_the_new_configuration_is_in_place_says_so(sibling):
    """A signal after install wrote the new gateway.json and before the run recorded it: the
    run says the configuration is not the one before it, and keeps the hold."""
    w = sibling("reconfigure")
    w.start_old()
    w.install_fault.write_text("new", encoding="utf-8")
    done = w.go()
    assert done.returncode == 143, _out(done)
    assert NEW_CONFIG_MARK in (w.root.etc / "gateway.json").read_text(encoding="utf-8")
    assert "is not the configuration before this run" in done.stderr
    assert "unchanged" not in done.stderr
    hold = w.hold()
    assert hold is not None and hold["id"].startswith("reconfigure-")
    assert f"Writes stay held ({hold['id']})" in done.stderr
    assert not (w.root.opt / ".install.lock").exists()


def test_a_reconfigure_that_cannot_compare_the_configurations_says_so(sibling):
    """The comparison of gateway.json with the one before the run fails to read them: the run
    says which configuration is in place could not be checked, and keeps the hold."""
    w = sibling("reconfigure")
    w.start_old()
    w.install_fault.write_text("new", encoding="utf-8")
    w.cmp_fault.write_text("", encoding="utf-8")
    done = w.go()
    assert done.returncode == 143, _out(done)
    assert "is still the configuration before this run could not be checked" in done.stderr
    assert "is not the configuration before this run" not in done.stderr
    assert "unchanged" not in done.stderr
    hold = w.hold()
    assert hold is not None and hold["id"].startswith("reconfigure-")


@pytest.mark.parametrize("kind", KINDS)
def test_a_lock_that_cannot_be_removed_fails_the_run_and_says_so(sibling, kind):
    """A run that otherwise succeeded leaves the lock, which refuses the next run: it fails and
    says how to remove it, with writes resumed."""
    w = sibling(kind)
    old_pid = w.start_old()
    w.rmdir_fault.write_text("", encoding="utf-8")
    done = w.go()
    assert done.returncode == 1, _out(done)
    lock = w.root.opt / ".install.lock"
    assert lock.is_dir()
    assert f"once no run is going, remove it with: sudo rmdir {lock}" in done.stderr
    _lifted_after_proof(w, old_pid)


def test_a_reconfigure_ended_once_the_configuration_before_it_is_back_says_so(sibling):
    """A signal after install put the configuration before the run back and before the run
    recorded it: the run says that configuration is in place again, unproved, and keeps the
    hold."""
    w = sibling("reconfigure")
    w.start_old()
    w.set("configs", {NEW_CONFIG_MARK: {"answers": False}})
    w.install_fault.write_text("back", encoding="utf-8")
    done = w.go()
    assert done.returncode == 143, _out(done)
    assert (w.root.etc / "gateway.json").read_text(encoding="utf-8") == w.config
    assert "is the configuration before this run again" in done.stderr
    assert "Going back failed before the configuration was put back" not in done.stderr
    hold = w.hold()
    assert hold is not None and hold["id"].startswith("reconfigure-")
    assert not (w.root.opt / ".install.lock").exists()


def test_both_scripts_wait_as_long_as_the_updater():
    """The drain allows an upload's 300 s of git steps, as the updater's does."""
    for script in SCRIPTS.values():
        text = script.read_text(encoding="utf-8")
        for name, (live, _seconds) in TIMEOUTS.items():
            assert text.count(f"\n{name}={live}\n") == 1, (script.name, name)
        assert "--unguarded" not in text
