"""#5040: the Linux updater keeps every write through an update or a rollback.

The actual ``install-linux.sh`` runs, changed only in its fixed paths and timeouts, in a temporary
root. Every host tool it calls is a stub on PATH (the list is checked before each run), and the
service is a synthetic process that admits writes through the real ``maintenance`` module, so the
hold, the drain and the acknowledgments are the gateway's own. Writers submit work to it, keep
what it refuses and retry it after the run; every piece of work must be delivered exactly once.

It builds on the first failing case of the fleet's 2026-12-13 run (``52efd1f`` on
``fleet/5040-offline-updater-proof-r26-g4``): there, a write admitted after the lane drained but
before the stop was interrupted by the stop while the updater reported success, with no safe
refusal and no verified recovery (the write stayed journaled as pending, not lost). Here the same
arrival is refused under the hold and delivered once afterwards. Nothing reads a real
configuration, key, token, network or host path; a fixture's success certifies nothing live.
"""

from __future__ import annotations

import contextlib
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
from test_gateway_linux import GATEWAY_DOCS, INSTALL, Root, _rendered

pytestmark = pytest.mark.skipif(sys.platform != "linux", reason="the Linux updater runs on Linux")

PRIOR_REV = "cb243290c"
TARGET_REV = "7f3a19e2b"
ME = os.getuid() if hasattr(os, "getuid") else 0
PY = sys.executable
#: The updater's timeouts, cut to seconds (Root.copy already cuts START_SECONDS to 3).
TIMEOUTS = {"DRAIN_SECONDS=330\n": 3, "VERIFY_SECONDS=60\n": 3}

# The synthetic service: the real maintenance module, acknowledging every 0.1 s, and a writer's
# requests admitted through it. A request holds its write open for its `seconds`. As the gateway
# does, it finishes the acknowledgment it is writing before a SIGTERM ends it.
SERVICE = r"""
import json, os, signal, sys, threading, time
from pathlib import Path
from botcore_factory.gateway.maintenance import Held, Maintenance

data, requests, deliveries = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
acks, honors, revision = sys.argv[4] == "1", sys.argv[5] == "1", sys.argv[6]
acks_lifted = sys.argv[7] == "1"  # Whether it still acknowledges once the hold is lifted.
held = Maintenance(data)
began = time.time()
stopping = []
signal.signal(signal.SIGTERM, lambda *_: stopping.append(True))

def pause(point, until=None):
    # While `park-<point>` exists (and `until` is not true), wait and signal `<point>-parked`.
    park = requests / f"park-{point}"
    if park.exists():
        (requests / f"{point}-parked").touch()
        while park.exists() and (until is None or not until()) and time.time() - began < 300:
            time.sleep(0.01)
        return True
    return False

replace = os.replace

def parking_replace(partial, path):
    if Path(path).name == "ack.json":
        pause("ack")  # Between its partial file and its replace.
    replace(partial, path)

os.replace = parking_replace

def result(request, **fields):
    partial = request.with_suffix(".res.partial")
    partial.write_text(json.dumps({"pid": os.getpid(), "revision": revision, **fields}))
    os.replace(partial, request.with_suffix(".res"))

# The work it has done, in its data, as the gateway keeps its journal: a retry of work whose
# reply was lost is answered from it and not done again.
done = data / "synthetic-done"

def deliver(request, ask):
    pause("lookup")  # Between a write's admission and the journal's answer.
    if ask["id"] in (done.read_text().split() if done.exists() else []):
        result(request, status="duplicate")
        return
    with deliveries.open("a") as log:
        log.write(json.dumps({"id": ask["id"], "revision": revision, "pid": os.getpid()}) + "\n")
    with done.open("a") as record:
        record.write(ask["id"] + "\n")
    result(request, status="delivered")

def work(request, ask):
    if not honors:  # A release older than the hold admits everything.
        result(request, status="admitted")
        time.sleep(ask["seconds"])
        deliver(request, ask)
        return
    # Between request pickup and admission: released by a waiting handshake or once a hold lands.
    pause(f"admit-{ask['id']}", until=lambda: held.hold() is not None)
    try:
        with held.admit():
            result(request, status="admitted")
            if not pause(f"in-flight-{ask['id']}"):
                time.sleep(ask["seconds"])
            deliver(request, ask)
    except Held as refusal:
        result(request, status="refused", holdId=refusal.hold["id"])

seen = set()
# A killed test run never tears its world down: the service ends itself after five minutes.
while not stopping and time.time() - began < 300:
    if acks and (acks_lifted or held.hold() is not None):
        held.acknowledge()
    for request in sorted(requests.glob("*.req")):
        if request.name not in seen:
            seen.add(request.name)
            ask = json.loads(request.read_text())
            request.unlink()  # Taken: no later process replays it.
            threading.Thread(target=work, args=(request, ask), daemon=True).start()
    time.sleep(0.1)
"""

# The synthetic host: one JSON state file, changed only through this program under a lock.
WORLD = r"""
import fcntl, json, os, re, signal, subprocess, sys, time
from pathlib import Path

BASE = Path(os.environ["SYNTH_BASE"])
STATE = BASE / "world.json"
APP = BASE / "opt" / "app"
REQUESTS = BASE / "requests"
UNIT = BASE / "factory-gateway.service"

def alive(pid):
    if not pid:
        return False
    try:
        stat = Path(f"/proc/{pid}/stat").read_text()
    except OSError:
        return False
    return stat.rsplit(")", 1)[1].split()[0] not in ("Z", "X", "x")

def send_signal(pid, sig):
    try:
        os.kill(pid, sig)
    except ProcessLookupError:
        pass

def locked(change):
    with open(STATE, "r+") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        world = json.load(handle)
        answer = change(world)
        handle.seek(0)
        handle.truncate()
        json.dump(world, handle, indent=1)
    return answer

def event(world, kind, **fields):
    world["trace"].append({"event": kind, "app": os.path.realpath(APP), **fields})

def publish(path, payload):
    # The service polls for *.req without taking the world lock. Only expose complete JSON.
    partial = path.with_suffix(path.suffix + ".partial")
    partial.write_text(json.dumps(payload))
    os.replace(partial, path)

def in_flight():
    found = []
    for res in REQUESTS.glob("*.res"):
        if json.loads(res.read_text()).get("status") == "admitted":
            found.append(res.stem)
    return sorted(found)

def start(world):
    revision = (APP / "REVISION").read_text().strip()
    release = world["releases"].get(revision, {})
    reports = BASE / f"reports-{revision}"
    reports.write_text(release.get("reports", revision))
    env = {**os.environ, "FACTORY_GATEWAY_REVISION_FILE": str(reports)}
    process = subprocess.Popen(
        [sys.executable, str(BASE / "service.py"), str(BASE / "var-lib"), str(REQUESTS),
         str(BASE / "deliveries.jsonl"), "1" if release.get("acks", True) else "0",
         "1" if release.get("honors", True) else "0", revision,
         "1" if release.get("acks_lifted", True) else "0"],
        env=env, start_new_session=True, stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL, stderr=open(BASE / "service.log", "a"),
    )
    # It binds the port the installed unit names.
    port = re.search(r"--port (\d+)", UNIT.read_text()).group(1)
    world["service"] = {"pid": process.pid, "revision": revision, "port": port,
                        "answers": release.get("answers", True)}
    world["starts"].append(revision)
    event(world, "start", revision=revision, pid=process.pid)

def stop(world):
    run_hook(world, "before-stop")
    pid = world["service"]["pid"]
    cut = in_flight()
    event(world, "stop", pid=pid, inFlight=[stem.rsplit(".", 1)[0] for stem in cut])
    if alive(pid):
        send_signal(pid, signal.SIGTERM)
        for _ in range(100):
            if not alive(pid):
                break
            time.sleep(0.02)
    for stem in cut:
        res = REQUESTS / f"{stem}.res"
        answer = json.loads(res.read_text())
        answer["status"] = "interrupted"
        publish(res, answer)
    cut = [stem.rsplit(".", 1)[0] for stem in cut]
    world["interrupted"].extend(cut)
    world["service"] = {"pid": 0, "revision": None, "answers": False}

def run_hook(world, name):
    if name == "before-wait" and world["hooks"].pop("stale-ack", None):
        plant_stale_ack(world)
    if name == "before-hold" and world["hooks"].pop("foreign-hold", None):
        # An operator's hold, placed after the run checked for one and before it holds.
        from botcore_factory.gateway.maintenance import place_hold
        place_hold(BASE / "var-lib", "operator-hold", world["service"]["revision"])
    for entry in world["hooks"].pop(name, []):
        submit(world, *entry)

def plant_stale_ack(world):
    # An acknowledgment of the run's own hold, drained, from the running process, but 30 s old:
    # the service stopped acknowledging before the hold was placed.
    data = BASE / "var-lib" / "maintenance"
    hold = json.loads((data / "hold.json").read_text())
    ack = {"holdId": hold["id"], "held": True, "inFlight": 0, "deferred": 0,
           "pid": world["service"]["pid"], "revision": world["service"]["revision"],
           "seq": 1, "at": time.time() - 30}
    publish(data / "ack.json", ack)
    event(world, "stale-ack", holdId=hold["id"])

def submit(world, work, seconds=0.0, wait=True, lose=False):
    # A writer: a stopped service refuses by not answering, and the writer keeps the work.
    if not alive(world["service"]["pid"]):
        world["kept"].append(work)
        event(world, "refused-down", work=work)
        return
    # One file per attempt, gone once answered: a later service never replays an old one.
    attempt = len(list(REQUESTS.glob(f"{work}.*.res"))) + 1
    request = REQUESTS / f"{work}.{attempt}.req"
    publish(request, {"id": work, "seconds": seconds})
    if not wait:
        event(world, "submitted", work=work)
        return
    # A long write is in flight once admitted; the writer does not wait it out. One that takes no
    # time is answered only by what became of it: its admission comes before the journal's answer.
    final = ("refused", "delivered", "duplicate") + (("admitted",) if seconds else ())
    deadline = time.monotonic() + 10.0
    while time.monotonic() < deadline:
        if (REQUESTS / f"admit-{work}-parked").exists():
            # The bounded handshake saw delayed admission before the hold; let it enter admit().
            (REQUESTS / f"park-admit-{work}").unlink(missing_ok=True)
        res = request.with_suffix(".res")
        if res.exists():
            answer = json.loads(res.read_text())
            if answer["status"] == "admitted" and (REQUESTS / "lookup-parked").exists():
                # Read, and the lookup a test parked is waiting: it may go on.
                (REQUESTS / "park-lookup").unlink(missing_ok=True)
            if answer["status"] in final:
                break
        time.sleep(0.02)
    else:
        raise SystemExit(f"synthetic writer: no answer for {work}")
    if lose:  # The reply never reaches the writer, which keeps the work to retry.
        world["kept"].append(work)
        event(world, "reply-lost", work=work, status=answer["status"])
        return
    if answer["status"] == "refused":
        world["kept"].append(work)
    event(world, answer["status"], work=work, holdId=answer.get("holdId"))

def systemctl(world, args):
    joined = " ".join(a for a in args if a != "--quiet")
    world["systemctl"].append(" ".join(args))
    svc = world["service"]
    if args[:1] == ["stop"]:
        stop(world)
    elif args[:1] == ["start"]:
        start(world)
    elif args[:2] == ["is-active", "--quiet"] or joined.startswith("show -p ActiveState --value"):
        # A query systemd fails to answer, as many times as the test asks.
        if world.get("state-fails", 0) > 0:
            world["state-fails"] -= 1
            return 1, ""
        if args[0] == "is-active":
            return (0 if alive(svc["pid"]) else 3), ""
        return 0, "active" if alive(svc["pid"]) else "inactive"
    elif joined.startswith("show -p MainPID"):
        return 0, str(svc["pid"] if alive(svc["pid"]) else 0)
    elif joined.startswith("show -p NRestarts"):
        return 0, "0"
    elif joined.startswith("show -p DropInPaths") or joined.startswith("show -p Active"):
        return 0, ""
    elif joined.startswith("show -p NeedDaemonReload"):
        return 0, "no"
    return 0, ""

def main():
    tool, args = sys.argv[1], sys.argv[2:]
    def change(world):
        svc = world["service"]
        if tool == "systemctl":
            return systemctl(world, args) or (0, "")
        if tool == "curl":
            up = alive(svc["pid"]) and svc["answers"]
            return 0, "401" if up else "000"
        if tool == "ss":
            pid, port = svc["pid"], svc.get("port")
            line = 'LISTEN 0 2048 127.0.0.1:%s 0.0.0.0:* users:(("python",pid=%d,fd=7))'
            up = alive(pid) and svc["answers"] and f"sport = :{port}" in args
            if up and world.get("restart-after-ss") == svc["revision"]:
                # systemd restarts it just after the run saw it listen: another process answers.
                del world["restart-after-ss"]
                send_signal(pid, signal.SIGKILL)
                while alive(pid):
                    time.sleep(0.02)
                start(world)
            return 0, line % (port, pid) if up else ""
        if tool == "writer":
            submit(world, args[0], float(args[1]) if len(args) > 1 else 0.0,
                   wait="--no-wait" not in args)
            return 0, ""
        if tool == "hook":
            run_hook(world, args[0])
            return 0, ""
        if tool == "kill-service":
            if alive(svc["pid"]):
                send_signal(svc["pid"], signal.SIGKILL)
            return 0, ""
        raise SystemExit(f"unknown synthetic tool {tool}")
    code, out = locked(change)
    if out:
        print(out)
    sys.exit(code)

main()
"""

# A release's Python: this one, with the listen file's owner set to this test's uid, since
# nothing here runs as root.
RELEASE_PYTHON = r"""
import sys
owner = int(sys.argv.pop(1))
args = [a for a in sys.argv[1:] if a != "-I"]
if args[:2] == ["-m", "botcore_factory.gateway.listen"]:
    from botcore_factory.gateway import listen
    listen.REQUIRED_OWNER = owner
    sys.argv = [args[1], *args[2:]]
    sys.exit(listen.main())
elif args[:1] == ["-"]:
    sys.argv = ["-", *args[1:]]
    exec(compile(sys.stdin.read(), "<stdin>", "exec"), {"__name__": "__main__"})
elif args[:1] == ["-c"]:
    exec(compile(args[1], "<string>", "exec"), {"__name__": "__main__"})
else:
    raise SystemExit(f"synthetic release python: unexpected {args}")
"""

ADMIN = f'exec "{PY}" -c "from botcore_factory.gateway.cli import admin_cli; admin_cli()" "$@"'
# A release from before the hold: it knows no maintenance command.
OLD_ADMIN = f'[ "$1" = maintenance ] && exit 2\n{ADMIN}'
HOST_TOOLS = [
    "systemctl",
    "sudo",
    "curl",
    "ss",
    "getent",
    "id",
    "passwd",
    "useradd",
    "groupadd",
    "chown",
    "setfacl",
    "systemd-analyze",
    "journalctl",
    "git",
    "ls",
    "install",
    "cp",
    "ln",
]


def _stub(path: Path, body: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"#!/bin/bash\n{body}\n", encoding="utf-8")
    path.chmod(0o755)


def _synthetic_key(path: Path) -> None:
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    path.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.TraditionalOpenSSL,
            serialization.NoEncryption(),
        )
    )


class UpdateWorld:
    """A temporary root with an old release running as a synthetic service."""

    def __init__(self, tmp_path: Path, *, old_admin: str = ADMIN) -> None:
        self.root = r = Root(tmp_path)
        self.tmp = tmp_path
        self.state = tmp_path / "world.json"
        (tmp_path / "world.py").write_text(WORLD, encoding="utf-8")
        (tmp_path / "service.py").write_text(SERVICE, encoding="utf-8")
        (tmp_path / "requests").mkdir()
        shim = tmp_path / "release_python.py"
        shim.write_text(RELEASE_PYTHON, encoding="utf-8")
        self.world_cmd = f'/usr/bin/env SYNTH_BASE="{tmp_path}" "{PY}" -I "{tmp_path}/world.py"'
        log = f'echo "$(basename "$0") $*" >> "{r.calls}"'

        # The old release that `app` and `app.last-good` name, with its Python and admin.
        self.old_release = r.opt / "releases" / f"{PRIOR_REV}-20261201T000000Z"
        shutil.rmtree(r.opt / "app")
        (self.old_release / "REVISION").parent.mkdir(parents=True)
        (self.old_release / "REVISION").write_text(PRIOR_REV + "\n", encoding="ascii")
        _stub(self.old_release / "venv/bin/python", f'exec "{PY}" "{shim}" {ME} "$@"')
        _stub(self.old_release / "venv/bin/factory-gateway-admin", old_admin)
        (r.opt / "app").symlink_to(self.old_release)
        (r.opt / "app.last-good").symlink_to(self.old_release)

        b = r.bin
        for tool in ("systemctl", "curl", "ss"):
            _stub(b / tool, f'{log}\nexec {self.world_cmd} {tool} "$@"')
        _stub(
            b / "sudo",
            f'echo "$*" >> "{r.sudo_calls}"\n[ "$1" = -u ] || exit 97\nshift 2\n'
            # Work a test starts just before the run places its hold, so it is in flight then.
            f'case "$*" in *" maintenance hold "*) {self.world_cmd} hook before-hold || exit;;\n'
            f'  *" maintenance wait --id "*) {self.world_cmd} hook before-wait || exit;; esac\n'
            'exec "$@"',
        )
        _stub(
            b / "getent",
            'case "$*" in\n'
            '  "group factorygw" | group) echo "factorygw:x:986:";;\n'
            '  "passwd factorygw" | passwd) echo "factorygw:x:986:986::/nonexistent:'
            '/usr/sbin/nologin";;\n'
            f'  passwd\\ *) echo "$2:x:{ME}:{ME}::{r.owner_home}:/bin/bash";;\n'
            "  *) exit 2;;\nesac",
        )
        _stub(b / "id", 'case "$1" in -u) echo 986;; -gn|-Gn) echo factorygw;; *) exit 2;; esac')
        _stub(b / "passwd", f'{log}\necho "factorygw L 2026-01-01 0 99999 7 -1"')
        for tool in ("useradd", "groupadd", "chown", "setfacl", "journalctl", "git", "ls"):
            _stub(b / tool, log)
        _stub(b / "systemd-analyze", f"{log}\nexit 0")
        _stub(
            b / "install",
            f'{log}\nargs=()\nwhile [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2;; '
            '*) args+=("$1"); shift;; esac; done\nexec /usr/bin/install "${args[@]}"',
        )
        _stub(b / "cp", f'{log}\nexec /bin/cp "$@"')
        self.signal_on_switch = tmp_path / "signal-on-switch"
        _stub(
            b / "ln",
            f'{log}\n/bin/ln "$@" || exit\n'
            f'case "$*" in *"/releases/{TARGET_REV}-"*" {r.opt}/app")\n'
            f'  [ ! -e "{self.signal_on_switch}" ] || kill -TERM $PPID;; esac',
        )

        # Staged: a source tarball, its revision, a uv that builds the synthetic release, a key.
        self.stage = tmp_path / "stage"
        (self.stage / "src" / "endpoints/botcore/plugins/botcore-factory").mkdir(parents=True)
        with tarfile.open(self.stage / "src.tar", "w") as tar:
            tar.add(self.stage / "src" / "endpoints", arcname="endpoints")
        (self.stage / "src.rev").write_text(TARGET_REV + "\n", encoding="ascii")
        _stub(
            self.stage / "uv",
            f'{log}\nbin="$UV_PROJECT_ENVIRONMENT/bin"\n/usr/bin/mkdir -p "$bin"\n'
            f'printf \'#!/bin/bash\\nexec "{PY}" "{shim}" {ME} "$@"\\n\' > "$bin/python"\n'
            f"printf '#!/bin/bash\\n%s\\n' '{ADMIN}' > \"$bin/factory-gateway-admin\"\n"
            '/bin/chmod 755 "$bin/python" "$bin/factory-gateway-admin"',
        )
        self.key = tmp_path / "synthetic-app.pem"
        _synthetic_key(self.key)

        self.config = (GATEWAY_DOCS / "gateway.example.json").read_text(encoding="utf-8")
        (r.etc / "gateway.json").write_text(self.config, encoding="utf-8")
        (r.etc / "listen").write_text("127.0.0.1 18787\n", encoding="ascii")
        (r.etc / "listen").chmod(0o644)
        self.unit_before = _rendered("127.0.0.1", 18787)
        r.unit.write_bytes(self.unit_before)
        (r.data / "tokens.json").write_text('{"version": 1, "tokens": {}}', encoding="utf-8")
        self.state.write_text(
            json.dumps(
                {
                    "service": {"pid": 0, "revision": None, "answers": False},
                    "releases": {},
                    "hooks": {},
                    "starts": [],
                    "systemctl": [],
                    "kept": [],
                    "interrupted": [],
                    "trace": [],
                }
            ),
            encoding="utf-8",
        )
        self.env = {
            "PATH": f"{b}:/usr/bin:/bin",
            "HOME": str(r.owner_home),
            "SUDO_USER": "someone",
            "LANG": "C.UTF-8",
            "TMPDIR": str(tmp_path / "tmp"),
        }
        (tmp_path / "tmp").mkdir()

    # -- the synthetic world

    def tool(self, *args: str) -> str:
        done = subprocess.run(  # noqa: S603
            ["bash", "-c", f'{self.world_cmd} "$@"', "_", *args],  # noqa: S607
            capture_output=True,
            text=True,
            check=False,
            env=self.env,
        )
        if done.returncode:
            pytest.fail(
                f"{args!r} exited with {done.returncode}\n"
                f"stdout:\n{done.stdout}\nstderr:\n{done.stderr}"
            )
        return done.stdout.strip()

    def start_old(self, **release: object) -> int:
        self.release(PRIOR_REV, **release)
        self.tool("systemctl", "start", "factory-gateway.service")
        pid = self.world()["service"]["pid"]
        self.await_ack(lambda a: a.get("pid") == pid, required=release.get("acks", True))
        return pid

    def release(self, revision: str, **behaviour: object) -> None:
        world = self.world()
        world["releases"][revision] = behaviour
        self.save(world)

    def hook(
        self,
        name: str,
        *work: str,
        seconds: float = 0.0,
        lose: bool = False,
        wait: bool = True,
    ) -> None:
        """Submit ``work`` when the run reaches ``name``. With ``wait=True`` (the default), a
        timed write waits for admission and a zero-second write waits for its final answer before
        the run continues; ``wait=False`` submits without waiting to exercise admission races.
        ``lose`` drops the reply so the writer keeps the work to retry."""
        world = self.world()
        world["hooks"][name] = [[item, seconds, wait, lose] for item in work]
        self.save(world)

    def set(self, key: str, value: object) -> None:
        world = self.world()
        world[key] = value
        self.save(world)

    def world(self) -> dict:
        import fcntl  # Linux only, like this module; imported here so Windows still collects it.

        # Under the lock the stubs take: they rewrite the file in place.
        with self.state.open(encoding="utf-8") as handle:
            fcntl.flock(handle, fcntl.LOCK_SH)
            return json.load(handle)

    def save(self, world: dict) -> None:
        import fcntl

        with self.state.open("r+", encoding="utf-8") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX)
            handle.seek(0)
            handle.truncate()
            json.dump(world, handle)

    def ack(self) -> dict | None:
        try:
            return json.loads((self.root.data / "maintenance/ack.json").read_text("utf-8"))
        except (OSError, ValueError):
            return None

    def hold(self) -> dict | None:
        try:
            return json.loads((self.root.data / "maintenance/hold.json").read_text("utf-8"))
        except FileNotFoundError:
            return None

    def await_ack(self, ready, *, required: bool = True, timeout: float = 10.0) -> None:
        if not required:
            return
        deadline = time.time() + timeout
        while time.time() < deadline:
            ack = self.ack()
            if ack and ready(ack):
                return
            time.sleep(0.05)
        raise AssertionError(f"the synthetic service never acknowledged: {self.ack()}")

    def deliveries(self) -> dict[str, list[dict]]:
        path = self.tmp / "deliveries.jsonl"
        found: dict[str, list[dict]] = {}
        if path.exists():
            for line in path.read_text(encoding="utf-8").splitlines():
                row = json.loads(line)
                found.setdefault(row["id"], []).append(row)
        return found

    def retry_kept(self) -> None:
        """Writers retry what the gateway refused, once the update is over."""
        world = self.world()
        kept, world["kept"] = world["kept"], []
        self.save(world)
        for work in kept:
            self.tool("writer", work)

    def stop_service(self) -> None:
        pid = self.world()["service"]["pid"]
        if pid:
            with contextlib.suppress(ProcessLookupError):
                os.kill(pid, signal.SIGKILL)

    def stop_during_ack(self, timeout: float = 30.0) -> list[str]:
        """Stop the service by SIGTERM while an acknowledgment is written but not yet in place,
        and wait until it has exited by itself: what is in ``maintenance`` then is what its
        writer left. Returns the names that were there during the write."""
        pid = self.world()["service"]["pid"]
        requests = self.tmp / "requests"
        deadline = time.time() + timeout
        (requests / "park-ack").touch()
        while not (requests / "ack-parked").exists():
            assert time.time() < deadline, "the synthetic service wrote no acknowledgment"
            time.sleep(0.01)
        during = sorted(p.name for p in (self.root.data / "maintenance").iterdir())
        os.kill(pid, signal.SIGTERM)
        (requests / "park-ack").unlink()
        while self.tool("systemctl", "show", "-p", "MainPID", "--value") != "0":
            assert time.time() < deadline, "the synthetic service did not stop"
        self.set("service", {"pid": 0, "revision": None, "answers": False})
        return during

    def events(self, kind: str) -> list[dict]:
        return [e for e in self.world()["trace"] if e["event"] == kind]

    def app(self) -> str:
        return os.path.realpath(self.root.opt / "app")

    # -- the updater

    def script(self) -> Path:
        copy = self.root.copy(INSTALL)
        text = copy.read_text(encoding="utf-8")
        for line, seconds in TIMEOUTS.items():
            name = line.split("=")[0]
            assert text.count(line) == 1, f"{line.strip()} is not in the script"
            text = text.replace(line, f"{name}={seconds}\n")
        copy.write_text(text, encoding="utf-8")
        self._assert_isolated(copy)
        return copy

    def _assert_isolated(self, script: Path) -> None:
        text = script.read_text(encoding="utf-8")
        code = [line for line in text.splitlines() if not line.lstrip().startswith("#")]
        for live in ("/opt/factory-gateway", "/var/lib/factory-gateway", "/etc/factory-gateway"):
            assert not [line for line in code if live in line], f"{live} survives in the copy"
        found = subprocess.run(  # noqa: S603
            ["bash", "-c", 'for t in "$@"; do command -v "$t"; done', "_", *HOST_TOOLS],  # noqa: S607
            capture_output=True,
            text=True,
            env=self.env,
            check=True,
        ).stdout.split()
        assert found == [str(self.root.bin / t) for t in HOST_TOOLS], found
        assert not any(k.startswith(("GH_", "GITHUB_", "FACTORY_")) for k in self.env)

    def run(self, *flags: str, stage: bool = False) -> subprocess.CompletedProcess[str]:
        if stage:
            self.stage_config_and_unit()
        return subprocess.run(  # noqa: S603
            ["bash", str(self.script()), *flags, str(self.stage), str(self.key)],  # noqa: S607
            capture_output=True,
            text=True,
            env=self.env,
            cwd=self.tmp,
            check=False,
            start_new_session=True,
            timeout=120,
        )

    def popen(self, *flags: str) -> subprocess.Popen[str]:
        return subprocess.Popen(  # noqa: S603
            ["bash", str(self.script()), *flags, str(self.stage), str(self.key)],  # noqa: S607
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=self.env,
            cwd=self.tmp,
            start_new_session=True,
        )

    def stage_config_and_unit(self, *, port: int | None = None) -> None:
        """A new configuration and unit, which a rollback must put back; ``port`` moves the
        listen file, which the staged unit is rendered from."""
        if port is not None:
            (self.root.etc / "listen").write_text(f"127.0.0.1 {port}\n", encoding="ascii")
        config = json.loads(self.config)
        config["writeOverlap"] = 3
        (self.stage / "gateway.json").write_text(json.dumps(config), encoding="utf-8")
        template = (GATEWAY_DOCS / "factory-gateway.service").read_text(encoding="utf-8")
        (self.stage / "factory-gateway.service").write_text(
            template.replace("RestartSec=30", "RestartSec=31"), encoding="utf-8"
        )


@pytest.fixture
def world(tmp_path):
    made: list[UpdateWorld] = []

    def make(**kwargs: object) -> UpdateWorld:
        made.append(UpdateWorld(tmp_path, **kwargs))  # type: ignore[arg-type]
        return made[-1]

    yield make
    for w in made:
        w.stop_service()


def _exactly_once(w: UpdateWorld, *work: str) -> None:
    deliveries = w.deliveries()
    for item in work:
        assert len(deliveries.get(item, [])) == 1, (item, deliveries, w.world()["trace"])
    assert all(len(rows) == 1 for rows in deliveries.values()), deliveries


# ── An update that goes through ─────────────────────────────────────────


def test_service_cannot_pick_up_an_unfinished_request(tmp_path, monkeypatch):
    """Poll at the instant the writer opens its output, before it writes any JSON (#6457)."""
    requests = tmp_path / "requests"
    requests.mkdir()
    monkeypatch.setenv("SYNTH_BASE", str(tmp_path))
    host = {}
    exec(WORLD.removesuffix("main()\n"), host)  # noqa: S102
    original = Path.open
    visible = []

    def observe_open(path, *args, **kwargs):
        handle = original(path, *args, **kwargs)
        visible.extend(requests.glob("*.req"))
        return handle

    with monkeypatch.context() as patch:
        patch.setattr(Path, "open", observe_open)
        host["submit"]({"service": {"pid": os.getpid()}, "trace": []}, "W", wait=False)
    assert not visible
    (request,) = requests.glob("*.req")
    assert json.loads(request.read_text())["id"] == "W"


def test_writes_in_flight_finish_and_writes_after_the_drain_are_refused_then_delivered(world):
    w = world()
    old_pid = w.start_old()
    # One write is in flight as the update begins; one arrives after the drain, before the stop.
    w.hook("before-hold", "W-in-flight", seconds=1.5)
    # #5040's first failing case: on main this write is admitted and the stop cuts it off.
    w.hook("before-stop", "W-after-drain", seconds=2)
    done = w.run()
    assert done.returncode == 0, done.stdout + done.stderr

    trace = w.world()["trace"]
    stop = w.events("stop")[0]
    # The stop cut nothing off: the write in flight had finished, delivered by the old release.
    assert stop["inFlight"] == [] and w.world()["interrupted"] == []
    assert w.deliveries()["W-in-flight"][0]["revision"] == PRIOR_REV
    assert w.deliveries()["W-in-flight"][0]["pid"] == old_pid
    # The late arrival was refused under the hold, nothing written, and the writer kept it.
    refused = [e for e in trace if e["event"] == "refused"]
    assert [e["work"] for e in refused] == ["W-after-drain"]
    assert refused[0]["holdId"].startswith(f"update-{TARGET_REV}-")
    assert "W-after-drain" not in w.deliveries()
    assert "acknowledged the hold with no write in flight" in done.stdout

    # Work resumed on the new release only after it proved itself, and the hold is gone.
    assert Path(w.app()).name.startswith(f"{TARGET_REV}-")
    assert os.path.realpath(w.root.opt / "app.last-good") == w.app()
    assert w.hold() is None
    ack = w.ack()
    assert ack["revision"] == TARGET_REV and not ack["held"]
    assert ack["pid"] == w.world()["service"]["pid"] != old_pid
    assert "Done:" in done.stdout and "10. Lift the hold" in done.stdout

    w.retry_kept()
    after = w.deliveries()["W-after-drain"][0]
    assert after["revision"] == TARGET_REV
    _exactly_once(w, "W-in-flight", "W-after-drain")


def test_a_write_whose_admission_loses_the_race_to_the_hold_is_refused_then_delivered(world):
    """A write submitted concurrently with hold placement whose admission lands after the hold
    (plus late writes during drain and before stop) is refused under the hold, never cut off, and
    delivered once on the new release when retried."""
    w = world()
    w.start_old()
    requests = w.tmp / "requests"
    # Hold admission of the racing write until hold.json lands, then let it enter admit().
    (requests / "park-admit-W-racing-hold").touch()
    w.hook("before-hold", "W-racing-hold", seconds=2, wait=False)
    w.hook("before-wait", "W-during-drain", seconds=2)
    w.hook("before-stop", "W-after-drain", seconds=2)
    try:
        done = w.run()
    finally:
        (requests / "park-admit-W-racing-hold").unlink(missing_ok=True)
    assert done.returncode == 0, done.stdout + done.stderr
    assert (requests / "admit-W-racing-hold-parked").exists()
    assert w.events("stop")[0]["inFlight"] == [] and w.world()["interrupted"] == []
    racing = json.loads((requests / "W-racing-hold.1.res").read_text(encoding="utf-8"))
    assert racing["status"] == "refused"
    hold_id = racing["holdId"]
    assert hold_id and hold_id.startswith(f"update-{TARGET_REV}-")
    refused = w.events("refused")
    assert [e["work"] for e in refused] == ["W-during-drain", "W-after-drain"]
    assert {e["holdId"] for e in refused} == {hold_id}
    assert w.deliveries() == {}

    # Writers retry every refused write once the hold lifts; each delivers once on TARGET_REV.
    w.tool("writer", "W-racing-hold")
    w.retry_kept()
    _exactly_once(w, "W-racing-hold", "W-during-drain", "W-after-drain")
    for item in ("W-racing-hold", "W-during-drain", "W-after-drain"):
        assert w.deliveries()[item][0]["revision"] == TARGET_REV


def test_a_write_that_never_drains_stops_nothing_and_lifts_the_hold(world):
    w = world()
    old_pid = w.start_old()
    requests = w.tmp / "requests"
    # Delay admission until the before-hold handshake observes it, and hold W-stuck open until
    # after the updater refuses so neither setup nor host load can race the drain wait (#5506).
    (requests / "park-admit-W-stuck").touch()
    (requests / "park-in-flight-W-stuck").touch()
    w.hook("before-hold", "W-stuck", seconds=8)
    try:
        done = w.run()
        assert done.returncode == 1, done.stdout + done.stderr
        assert (requests / "admit-W-stuck-parked").exists()
        assert (requests / "in-flight-W-stuck-parked").exists()
        assert [e["work"] for e in w.events("admitted")] == ["W-stuck"]
        assert w.events("refused") == []
        assert "did not acknowledge the hold with no write in flight" in done.stderr
        assert "The hold on writes is lifted: the service was never stopped." in done.stderr
        assert "Failed before the service stopped" in done.stderr
        assert w.events("stop") == [] and w.world()["interrupted"] == []
        assert w.app() == str(w.old_release)
        assert w.world()["service"]["pid"] == old_pid
        assert w.hold() is None
        # The new release was removed, and the old service takes writes again while W-stuck runs.
        assert sorted(p.name for p in (w.root.opt / "releases").iterdir()) == [w.old_release.name]
        w.await_ack(lambda a: not a["held"] and a["inFlight"] == 1)
        w.tool("writer", "W-next")
    finally:
        (requests / "park-admit-W-stuck").unlink(missing_ok=True)
        (requests / "park-in-flight-W-stuck").unlink(missing_ok=True)
    w.await_ack(lambda a: a["inFlight"] == 0, timeout=15)
    _exactly_once(w, "W-stuck", "W-next")


# ── Prerequisites ───────────────────────────────────────────────────────


LEGACY = "09b27a02a54cbb7418b3027af880636a5765d1a1"
FIRST_TARGET = "127f2adc0e0c2a70fb32ee414e7343ebbc478229"


def _first_upgrade(world):
    w = world(old_admin=OLD_ADMIN)
    (w.old_release / "REVISION").write_text(LEGACY + "\n", encoding="ascii")
    (w.stage / "src.rev").write_text(FIRST_TARGET + "\n", encoding="ascii")
    return w


@pytest.mark.parametrize(
    "interrupted",
    ["mixed-admin", "staged-link", "rollback", "guard", "unknown-last-good", "both", "other"],
)
def test_first_upgrade_staged_code_cannot_speak_for_the_legacy_writer(world, interrupted):
    w = _first_upgrade(world)
    app = w.root.opt / "app"
    last = w.root.opt / "app.last-good"
    # Prebuilding a target gives it a working admin. It says nothing about the old writer.
    target = w.old_release.parent / FIRST_TARGET
    shutil.copytree(w.old_release, target)
    (target / "REVISION").write_text(FIRST_TARGET + "\n", encoding="ascii")
    _stub(target / "venv/bin/factory-gateway-admin", ADMIN)
    if interrupted == "mixed-admin":
        _stub(w.old_release / "venv/bin/factory-gateway-admin", ADMIN)
    elif interrupted == "staged-link":
        (w.old_release / "REVISION").write_text(LEGACY[:10] + "\n", encoding="ascii")
        app.unlink()
        app.symlink_to(target)
    elif interrupted == "rollback":
        last.unlink()
        last.symlink_to(target)
    elif interrupted == "guard":
        (w.root.opt / ".install.lock").mkdir()
    else:
        app.unlink()
        app.symlink_to(target)
        if interrupted == "both":
            last.unlink()
            last.symlink_to(target)
        elif interrupted == "other":
            (w.old_release / "REVISION").write_text(PRIOR_REV + "\n", encoding="ascii")
        else:
            (w.old_release / "REVISION").unlink()
    links = app.readlink(), last.readlink()
    done = w.run()
    assert done.returncode == 2, done.stdout + done.stderr
    assert "3. Build" not in done.stdout
    assert w.events("stop") == w.events("start") == []
    assert (app.readlink(), last.readlink()) == links
    assert w.old_release.is_dir()
    assert (w.root.opt / ".install.lock").exists() == (interrupted == "guard")
    assert w.hold() is None


@pytest.mark.parametrize("stored", [False, True], ids=["never-arrived", "reply-lost"])
def test_first_upgrade_interrupted_before_guard_is_not_a_fresh_install(world, monkeypatch, stored):
    """An interrupted removal of app can leave an inactive unit and a live claim attempt."""
    from test_gateway_claim_recovery import HOLDER, REPO, Recovery, code, parse_time

    w = _first_upgrade(world)
    (w.tmp / "data").symlink_to(w.root.data)
    h = Recovery(w.tmp)
    h.lose(monkeypatch, [4128], stored=stored)
    (pending,) = h.pending()["pending"]
    (w.root.opt / "app").unlink()
    # Retry after a simulated reboot and expiry. Neither attempt may change the inventory.
    for _ in range(2):
        before = {p: p.read_bytes() for p in w.root.data.rglob("*") if p.is_file()}
        done = w.run()
        assert done.returncode == 2, done.stdout + done.stderr
        assert "3. Build" not in done.stdout
        assert "Failed before any code was installed" not in done.stderr
        assert not (w.root.opt / "app").is_symlink()
        assert w.events("stop") == w.events("start") == []
        assert {p: p.read_bytes() for p in w.root.data.rglob("*") if p.is_file()} == before
        h.advance(hours=48)
        h.restart()
        assert h.clock() > parse_time(pending["leaseUntil"])
        assert h.pending()["pending"] == [pending]
        retry = h.call(h.session_a, "issue-claim", numbers=[4128], holder=HOLDER)
        assert code(retry) == "CLAIM_UNCERTAIN"
        assert len(h.github.comments(REPO, 4128)) == int(stored)


def _empty_install(w):
    (w.root.opt / "app").unlink()
    (w.root.opt / "app.last-good").unlink()
    shutil.rmtree(w.old_release)
    (w.root.data / "tokens.json").unlink()
    (w.root.etc / "gateway.json").replace(w.stage / "gateway.json")
    w.root.unit.unlink()
    shutil.copyfile(GATEWAY_DOCS / "factory-gateway.service", w.stage / "factory-gateway.service")


def test_first_install_with_only_empty_build_directories_can_retry(world):
    w = world()
    _empty_install(w)
    done = w.run()
    assert done.returncode == 0, done.stdout + done.stderr
    assert w.world()["starts"] == [TARGET_REV]
    assert w.ack()["revision"] == TARGET_REV


def test_unlinked_build_without_revision_blocks_an_ordinary_update(world):
    """A power cut during uv sync leaves a release even after the stale lock is gone."""
    w = world()
    old_pid = w.start_old()
    releases = w.old_release.parent
    unfinished = releases / f"{TARGET_REV}-20261220T000000Z"
    (unfinished / "src").mkdir(parents=True)
    partial = unfinished / "venv" / "pyvenv.cfg"
    partial.parent.mkdir()
    partial.write_bytes(b"partial build")

    done = w.run()

    assert done.returncode == 2, done.stdout + done.stderr
    assert str(unfinished) in done.stderr and "REVISION" in done.stderr
    assert "1. Service account" not in done.stdout
    assert w.root.ran_as("factorygw") == []
    assert not any(line.startswith("uv ") for line in w.root.called())
    assert w.hold() is None and w.events("stop") == []
    assert w.world()["service"]["pid"] == old_pid and w.world()["starts"] == [PRIOR_REV]
    for link in ("app", "app.last-good"):
        assert (w.root.opt / link).readlink() == w.old_release
    assert set(releases.iterdir()) == {w.old_release, unfinished}
    assert partial.read_bytes() == b"partial build" and not (unfinished / "REVISION").exists()
    assert not (w.root.opt / ".install.lock").exists()


@pytest.mark.parametrize("left", ["data", "release", "last-good", "directory", "unreadable"])
def test_first_upgrade_even_one_trace_of_an_install_prevents_start(world, left):
    w = _first_upgrade(world)
    _empty_install(w)
    if left == "data":
        (w.root.data / ".partial").touch()
    elif left == "release":
        w.old_release.mkdir()
    elif left == "last-good":
        (w.root.opt / "app.last-good").symlink_to(w.old_release)
    elif left == "directory":
        (w.root.opt / "app").mkdir()
    else:
        _stub(w.root.bin / "find", "exit 1")
    done = w.run()
    assert done.returncode == 2, done.stdout + done.stderr
    assert "3. Build" not in done.stdout
    assert w.events("stop") == w.events("start") == []
    assert w.hold() is None


@pytest.mark.parametrize(
    ("breakage", "says"),
    [
        ("revision", "has no REVISION"),
        ("python", "Python does not run"),
        ("dangling", "names no release"),
    ],
)
def test_a_release_to_go_back_to_must_be_whole_before_anything_changes(world, breakage, says):
    w = world()
    old_pid = w.start_old()
    if breakage == "revision":
        (w.old_release / "REVISION").unlink()
    elif breakage == "python":
        _stub(w.old_release / "venv/bin/python", "exit 1")
    else:
        (w.root.opt / "app").unlink()
        (w.root.opt / "app").symlink_to(w.root.opt / "releases" / "gone")
    done = w.run()
    assert done.returncode == 2, done.stdout + done.stderr
    assert says in done.stderr
    assert "1. Service account" not in done.stdout
    assert w.hold() is None and w.events("stop") == []
    assert w.world()["service"]["pid"] == old_pid
    assert not (w.root.opt / ".install.lock").exists()


def test_a_hold_another_run_left_is_never_taken_over(world):
    w = world()
    w.start_old()
    from botcore_factory.gateway.maintenance import place_hold

    place_hold(w.root.data, "update-earlier", PRIOR_REV)
    done = w.run()
    assert done.returncode == 2
    assert "Writes are held by an earlier run" in done.stderr
    assert w.hold()["id"] == "update-earlier"
    assert w.events("stop") == []


def test_a_dangling_hold_is_preserved_without_claiming_writes_are_held(world):
    w = world()
    link = w.root.data / "maintenance/hold.json"
    link.parent.mkdir()
    link.symlink_to("gone")
    done = w.run()
    assert done.returncode == 2, done.stdout + done.stderr
    assert link.is_symlink() and w.hold() is None
    assert "Writes are held" not in done.stderr
    assert w.events("start") == w.events("stop") == []


@pytest.mark.parametrize(
    "admin",
    [
        OLD_ADMIN,  # a release from before the hold
        'echo "not json"',  # an answer that is not the hold's status
        'echo "{}"',  # a status with neither hold nor ack
        """echo '{"hold": false, "ack": "unknown"}'""",  # the keys, with no meaning
        "exit 1",  # a command that fails
    ],
)
def test_a_running_release_that_cannot_prove_it_holds_writes_is_refused_with_no_switch(
    world, admin
):
    """A release older than the hold, or a capability probe that fails or answers something
    else, could not drain: the run refuses before it builds, holds or stops anything."""
    w = world(old_admin=admin)
    old_pid = w.start_old(acks=False, honors=False)
    w.hook("before-hold", "W-legacy", seconds=2)
    done = w.run()
    assert done.returncode == 2, done.stdout + done.stderr
    assert "cannot hold writes, or did not answer whether it can" in done.stderr
    assert "nothing was changed" in done.stderr
    assert "1. Service account" not in done.stdout
    assert w.hold() is None and w.events("stop") == [] and w.world()["interrupted"] == []
    assert w.world()["service"]["pid"] == old_pid and w.app() == str(w.old_release)
    assert sorted(p.name for p in (w.root.opt / "releases").iterdir()) == [w.old_release.name]
    assert not (w.root.opt / ".install.lock").exists()
    # The script takes no flag that would stop it anyway.
    assert "--unguarded-stop" not in INSTALL.read_text(encoding="utf-8")


def test_a_stale_drained_ack_of_the_runs_own_hold_is_not_enough(world):
    """An acknowledgment naming this run's hold, from the running process, drained, but older
    than the hold and no longer fresh: the service stopped acknowledging. Nothing is stopped."""
    w = world()
    old_pid = w.start_old(acks=False)
    w.set("hooks", {"stale-ack": True})
    done = w.run()
    assert done.returncode == 1, done.stdout + done.stderr
    assert [e["holdId"] for e in w.events("stale-ack")][0].startswith(f"update-{TARGET_REV}-")
    assert w.ack()["holdId"] == w.events("stale-ack")[0]["holdId"]
    assert "did not acknowledge the hold with no write in flight" in done.stderr
    assert w.events("stop") == [] and w.hold() is None
    assert w.world()["service"]["pid"] == old_pid


def test_a_drain_counts_only_from_the_release_app_names(world):
    """`app` was switched by hand to another release while the old process kept running: its
    acknowledgment is not the release this run would go back to, so nothing is stopped."""
    w = world()
    old_pid = w.start_old()
    other = w.root.opt / "releases" / "0123456789-20261210T000000Z"
    shutil.copytree(w.old_release, other, symlinks=True)
    (other / "REVISION").write_text("0123456789\n", encoding="ascii")
    (w.root.opt / "app").unlink()
    (w.root.opt / "app").symlink_to(other)
    done = w.run()
    assert done.returncode == 1, done.stdout + done.stderr
    assert "did not acknowledge the hold with no write in flight" in done.stderr
    assert w.events("stop") == [] and w.hold() is None
    assert w.world()["service"]["pid"] == old_pid


def test_a_state_systemd_fails_to_report_is_drained_like_a_running_service(world):
    w = world()
    w.start_old()
    w.hook("before-hold", "W-in-flight", seconds=1.5)
    w.set("state-fails", 1)
    done = w.run()
    assert done.returncode == 0, done.stdout + done.stderr
    assert w.events("stop")[0]["inFlight"] == [] and w.world()["interrupted"] == []
    _exactly_once(w, "W-in-flight")


def test_a_hold_placed_by_someone_else_after_the_check_is_named_and_kept(world):
    w = world()
    old_pid = w.start_old()
    w.set("hooks", {"foreign-hold": True})
    done = w.run()
    assert done.returncode != 0, done.stdout + done.stderr
    assert w.hold()["id"] == "operator-hold"
    assert "Writes stay held (operator-hold)" in done.stderr
    assert "--id operator-hold" in done.stderr and "--id update-" not in done.stderr
    assert w.events("stop") == [] and w.world()["service"]["pid"] == old_pid


# ── Failed verification and rollback ────────────────────────────────────


@pytest.mark.parametrize(
    ("behaviour", "says"),
    [
        ({"answers": False}, f"{TARGET_REV} did not answer"),
        ({"acks": False}, f"{TARGET_REV} did not acknowledge the hold as {TARGET_REV}"),
        ({"reports": "0123456789"}, f"{TARGET_REV} did not acknowledge the hold as {TARGET_REV}"),
    ],
)
def test_a_new_release_that_does_not_prove_itself_is_rolled_back_before_work_resumes(
    world, behaviour, says
):
    w = world()
    old_pid = w.start_old()
    w.release(TARGET_REV, **behaviour)
    w.hook("before-stop", "W-during-update")
    done = w.run(stage=True)
    assert done.returncode == 1, done.stdout + done.stderr
    assert says in done.stderr
    assert "Went back to cb243290c" in done.stderr and "work resumes" in done.stderr
    # The release that ran before, under the configuration and unit it ran under.
    assert w.app() == str(w.old_release)
    assert (w.root.etc / "gateway.json").read_text(encoding="utf-8") == w.config
    assert w.root.unit.read_bytes() == w.unit_before
    assert not (w.root.etc / "gateway.json.before").exists()
    assert w.world()["starts"] == [PRIOR_REV, TARGET_REV, PRIOR_REV]
    new_pid = w.world()["service"]["pid"]
    assert new_pid != old_pid
    # It acknowledged the hold as its own revision before the hold was lifted.
    assert w.hold() is None
    w.await_ack(lambda a: a["pid"] == new_pid and not a["held"])
    assert w.ack()["revision"] == PRIOR_REV
    # Nothing ran on the failed release, and the kept work is delivered once on the old one.
    assert w.deliveries() == {}
    w.retry_kept()
    _exactly_once(w, "W-during-update")
    assert w.deliveries()["W-during-update"][0]["revision"] == PRIOR_REV


def test_a_rollback_reads_the_restored_units_port_again(world):
    w = world()
    w.start_old()
    w.release(TARGET_REV, answers=False)
    # The listen file, and so the staged unit, moves the service to another port.
    w.stage_config_and_unit(port=18788)
    done = w.run()
    assert done.returncode == 1, done.stdout + done.stderr
    assert b"--port 18788" not in w.root.unit.read_bytes()
    assert "Went back to cb243290c" in done.stderr and "work resumes" in done.stderr
    assert w.world()["service"]["port"] == "18787" and w.hold() is None


def test_one_process_must_both_answer_and_acknowledge(world):
    """systemd restarts the new release right after it was seen listening: the process that
    acknowledges is not the one that answered, so the run goes back."""
    w = world()
    w.start_old()
    w.set("restart-after-ss", TARGET_REV)
    done = w.run()
    assert done.returncode == 1, done.stdout + done.stderr
    assert f"{TARGET_REV} did not acknowledge the hold as {TARGET_REV}" in done.stderr
    assert w.world()["starts"] == [PRIOR_REV, TARGET_REV, TARGET_REV, PRIOR_REV]
    assert w.app() == str(w.old_release) and w.hold() is None


def test_a_lifting_the_restored_release_never_acknowledges_is_not_called_resumed(world):
    w = world()
    w.start_old()
    w.release(TARGET_REV, acks=False)
    world_state = w.world()
    world_state["releases"][PRIOR_REV] = {"acks_lifted": False}
    w.save(world_state)
    done = w.run()
    assert done.returncode == 1, done.stdout + done.stderr
    assert "has not acknowledged the hold's lifting" in done.stderr
    assert "work resumes" not in done.stderr
    assert "No hold is in place: writes are taken" in done.stderr


@pytest.mark.parametrize("target", [{}, {"acks": False}], ids=["update", "rollback"])
def test_a_write_whose_reply_was_lost_is_delivered_once_when_retried(world, target):
    """The write is done, but its reply never reaches the writer, which retries after the run:
    the release that serves then answers from the data the run kept, and does not do it again."""
    w = world()
    w.start_old()
    w.release(TARGET_REV, **target)
    w.hook("before-hold", "W-lost", seconds=1, lose=True)
    done = w.run(stage=True)
    assert done.returncode == (1 if target else 0), done.stdout + done.stderr
    assert w.events("stop")[0]["inFlight"] == []
    assert w.world()["kept"] == ["W-lost"]
    # The retry's lookup waits until the writer has read its admission, which is not its answer.
    (w.tmp / "requests/park-lookup").touch()
    w.retry_kept()
    assert (w.tmp / "requests/lookup-parked").exists()
    assert [e["work"] for e in w.events("duplicate")] == ["W-lost"]
    _exactly_once(w, "W-lost")
    assert w.deliveries()["W-lost"][0]["revision"] == PRIOR_REV
    assert w.world()["service"]["revision"] == (PRIOR_REV if target else TARGET_REV)


def test_a_rollback_that_cannot_be_proved_keeps_the_hold_for_it(world):
    w = world()
    w.start_old()
    w.release(TARGET_REV, acks=False)
    # The old release no longer acknowledges either, once restarted.
    world_state = w.world()
    world_state["releases"][PRIOR_REV] = {"acks": False}
    w.save(world_state)
    w.hook("before-stop", "W-held")
    done = w.run()
    assert done.returncode == 1
    assert "cb243290c did not acknowledge the hold" in done.stderr
    assert "Going back failed" in done.stderr
    assert "Writes stay held" in done.stderr and "Recover a held update" in done.stderr
    assert "maintenance release --id update-" in done.stderr
    assert w.hold() is not None
    # The service that runs refuses every write while held; the work waits with its writer.
    w.tool("writer", "W-while-held")
    assert w.deliveries() == {}
    assert sorted(w.world()["kept"]) == ["W-held", "W-while-held"]


# ── Interruption ────────────────────────────────────────────────────────


def test_an_interruption_before_the_stop_unwinds_only_its_own_hold(world):
    w = world()
    old_pid = w.start_old()
    w.hook("before-hold", "W-slow", seconds=6)
    run = w.popen()
    deadline = time.time() + 30
    while time.time() < deadline and w.hold() is None:
        time.sleep(0.05)
    assert w.hold() is not None, "the run never placed its hold"
    os.kill(run.pid, signal.SIGTERM)
    _out, err = run.communicate(timeout=30)
    assert run.returncode == 143, err
    assert "The hold on writes is lifted: the service was never stopped." in err
    assert w.hold() is None and w.events("stop") == []
    assert w.world()["service"]["pid"] == old_pid and w.app() == str(w.old_release)
    w.await_ack(lambda a: a["inFlight"] == 0, timeout=15)
    _exactly_once(w, "W-slow")


def test_an_interruption_after_the_stop_keeps_the_hold(world):
    w = world()
    w.start_old()
    w.release(TARGET_REV, answers=False)
    w.stage_config_and_unit()
    run = w.popen()
    deadline = time.time() + 60
    while time.time() < deadline and TARGET_REV not in w.world()["starts"]:
        time.sleep(0.05)
    assert TARGET_REV in w.world()["starts"], "the new release never started"
    os.kill(run.pid, signal.SIGTERM)
    _out, err = run.communicate(timeout=30)
    assert run.returncode == 143, err
    assert "Interrupted after the switch" in err
    assert "Writes stay held" in err
    assert w.hold() is not None
    # What the release before ran under, for going back by hand.
    config, unit = w.root.etc / "gateway.json.before", Path(f"{w.root.unit}.before")
    assert config.exists() and unit.exists(), "the run kept no copy of what it replaced"
    assert config.read_text(encoding="utf-8") == w.config
    assert unit.read_bytes() == w.unit_before


def test_a_signal_right_after_the_switch_keeps_the_release_app_names(world):
    w = world()
    w.start_old()
    w.signal_on_switch.touch()
    done = w.run()
    assert done.returncode == 143, done.stdout + done.stderr
    assert Path(w.app()).name.startswith(f"{TARGET_REV}-")
    assert (Path(w.app()) / "venv/bin/factory-gateway-admin").exists()
    assert "Interrupted after the switch" in done.stderr
    assert "Writes stay held" in done.stderr and w.hold() is not None
