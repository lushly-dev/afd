#!/bin/bash
# Moves a gateway's data into this Linux host's gateway: the receiving half of the runbook's
# "Move the gateway to the Linux host". Run with sudo, from the owner's account, once
# install-linux.sh has installed the gateway here:
#   sudo bash import-data-linux.sh <data.tar>
# <data.tar> is the other host's whole data directory (state.json, the journal, tokens.json,
# uploads and the bare mirrors), packed with the gateway there stopped.
#
# It checks the archive before anything changes: no member outside the directory, no link, no
# device; state.json parses; tokens.json is a token store with at least one token, each of
# which parses. Each mirror is rebuilt in a new bare repository from the archive's objects, refs
# and HEAD alone, so no configuration, hook or alternate from the other host comes with it.
# Then it stops the service, keeps this host's data as data.before-import-<time>, moves the
# rebuilt data into place owned by the service account, and enables and starts the service. The
# owner's token here is issued again when the imported tokens do not open it, and the one it
# replaces is kept as owner.token.before-import-<time>. Claims are GitHub's, so they come back as they
# were; the rest is the other host's data as it was when it stopped.
#
# To go back: sudo systemctl stop factory-gateway, move data.before-import-<time> back to
# /var/lib/factory-gateway, move owner.token.before-import-<time> back over owner.token, and
# start it.
set -euo pipefail
umask 077
unset CDPATH
ARCHIVE=$1
# Read after cd /, so named from where it was given.
case $ARCHIVE in /*) ;; *) ARCHIVE=$PWD/$ARCHIVE ;; esac
OPT=/opt/factory-gateway
DATA=/var/lib/factory-gateway
ETC=/etc/factory-gateway
SVC=factorygw
UNIT_NAME=factory-gateway.service
UNIT=/etc/systemd/system/$UNIT_NAME
LOCK=$OPT/.install.lock
START_SECONDS=900
OWNER_USER=${SUDO_USER:?run this with sudo}
[ "$OWNER_USER" != root ] || { echo "Run this with sudo from the owner's account, not as root" >&2; exit 2; }
OWNER_HOME=$(getent passwd "$OWNER_USER" | cut -d: -f6)
[ -n "$OWNER_HOME" ] && [ -d "$OWNER_HOME" ] ||
  { echo "No home directory found for $OWNER_USER" >&2; exit 2; }
as_owner() { sudo -u "$OWNER_USER" "$@"; }
PY=$OPT/app/venv/bin/python
[ -x "$PY" ] && [ -s "$UNIT" ] && getent passwd $SVC >/dev/null ||
  { echo "No gateway is installed here: run install-linux.sh first" >&2; exit 2; }
as_owner test -r "$ARCHIVE" || { echo "$OWNER_USER cannot read $ARCHIVE" >&2; exit 2; }
OWNER_TOKEN=$OWNER_HOME/.config/factory-gateway/owner.token
# What starts is what systemd has loaded, with its drop-ins: the unit file is what step 4 reads,
# so the two must be the same. install-linux.sh refuses the same drop-ins.
[ "$(systemctl show -p NeedDaemonReload --value $UNIT_NAME)" != yes ] || {
  echo "$UNIT changed since systemd loaded it: install it with install-linux.sh first" >&2; exit 2
}
DROP_INS=$({ systemctl show -p DropInPaths --value $UNIT_NAME 2>/dev/null | tr ' ' '\n'
  ls -d "$UNIT.d"/*.conf /run/systemd/system/$UNIT_NAME.d/*.conf \
    /etc/systemd/system/factory-.service.d/*.conf /run/systemd/system/factory-.service.d/*.conf \
    /usr/local/lib/systemd/system/$UNIT_NAME.d/*.conf /usr/lib/systemd/system/$UNIT_NAME.d/*.conf \
    2>/dev/null
} | grep -v -e '^$' -e '/service\.d/[^/]*$' || true)
[ -z "$DROP_INS" ] || { echo "systemd would change $UNIT_NAME with drop-ins: $DROP_INS" >&2; exit 2; }

LOCKED='' STAGED='' STOPPED='' MOVED='' KEPT='' TOKEN_KEPT=''
cleanup() {
  local rc=$?
  [ -z "$STAGED" ] || rm -rf "$STAGED"
  [ -z "$LOCKED" ] || rmdir "$LOCK" 2>/dev/null || true
  if [ "$rc" != 0 ]; then
    if [ -n "$MOVED" ]; then
      echo "Failed after the imported data was moved into place." >&2
      echo "This host's data before the import is $KEPT: to go back, stop the service," \
        "move $DATA aside, move $KEPT to $DATA and start it." >&2
      [ -z "$TOKEN_KEPT" ] ||
        echo "The owner's token for that data is $TOKEN_KEPT: move it back too." >&2
    elif [ -n "$STOPPED" ]; then
      echo "Failed with the service stopped and its data unchanged:" \
        "sudo systemctl start $UNIT_NAME" >&2
    else
      echo "Failed before anything changed." >&2
    fi
  fi
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# install-linux.sh's lock: an install that switches the code or issues the owner's token while
# the data moves would start a gateway on data being replaced.
mkdir "$LOCK" 2>/dev/null || {
  echo "An install is running, or one was killed: remove $LOCK once none runs" >&2; exit 2
}
LOCKED=1

# Beside the data, on the same disk, so the move into place is a rename; root's alone until the
# rebuilt data is handed to the service account.
STAGED=$(mktemp -d "$DATA.import.XXXXXX")
cd /
echo "1. Unpack, check and rebuild $ARCHIVE"
as_owner cat "$ARCHIVE" > "$STAGED/data.tar"
mkdir "$STAGED/archive" "$STAGED/data"
# tarfile's data filter refuses absolute names, members outside the directory and devices, and
# drops set-id bits and the archive's owners; links of any kind are refused on top of it. The
# AppleDouble files (._name) macOS's tar can add are left out. Git runs as root here, on
# directories root made, with no configuration but the repository's own, which it made.
$PY -I - "$STAGED/data.tar" "$STAGED/archive" "$STAGED/data" <<'PYEOF'
import json, os, re, shutil, subprocess, sys, tarfile
from pathlib import Path
from botcore.host_tokens import TokenStore
archive, unpacked, target = sys.argv[1], Path(sys.argv[2]), Path(sys.argv[3])
try:
    with tarfile.open(archive) as tar:
        members = []
        for member in tar.getmembers():
            if os.path.basename(member.name).startswith("._"):
                continue
            if member.issym() or member.islnk():
                sys.exit(f"The archive is refused: {member.name} is a link")
            members.append(member)
        tar.extractall(unpacked, members=members, filter="data")
except (tarfile.TarError, OSError) as exc:
    sys.exit(f"The archive is refused: {exc}")

def load(name):
    path = unpacked / name
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except ValueError:
        sys.exit(f"{name} does not parse")
    if not isinstance(data, dict):
        sys.exit(f"{name} is not an object")
    return data

if not (unpacked / "tokens.json").is_file():
    sys.exit("The archive holds no tokens.json: it is not a gateway's data directory")
store = load("tokens.json")
if not isinstance(store.get("tokens"), dict) or not store["tokens"]:
    sys.exit("tokens.json holds no tokens: a gateway's store holds at least the owner's")
try:
    records = TokenStore(unpacked / "tokens.json").list()
except (KeyError, TypeError, ValueError) as exc:
    sys.exit(f"tokens.json holds a token that does not parse: {type(exc).__name__} {exc}")
if len(records) != len(store["tokens"]):
    sys.exit("tokens.json holds tokens the gateway would not read")
if (unpacked / "state.json").exists():
    load("state.json")

# Everything but the mirrors moves as it is; each mirror is made again.
for entry in unpacked.iterdir():
    if entry.name != "mirrors":
        entry.rename(target / entry.name)
env = {"PATH": "/usr/bin:/bin", "HOME": "/", "GIT_CONFIG_NOSYSTEM": "1",
       "GIT_CONFIG_GLOBAL": os.devnull, "GIT_TERMINAL_PROMPT": "0"}
def git(mirror, *args):
    return subprocess.run(["git", "--git-dir", str(mirror), *args], env=env, check=True,
                          capture_output=True, text=True).stdout.strip()
mirrors = sorted((unpacked / "mirrors").iterdir()) if (unpacked / "mirrors").is_dir() else []
if mirrors:
    (target / "mirrors").mkdir(mode=0o700)
fetched = []
for old in mirrors:
    if not re.fullmatch(r"[A-Za-z0-9_.-]+__[A-Za-z0-9_.-]+\.git", old.name) or not old.is_dir():
        sys.exit(f"mirrors/{old.name} is not a mirror the gateway names")
    head = ""
    if (old / "HEAD").is_file():
        head = (old / "HEAD").read_text(encoding="ascii", errors="replace")
    bare = (old / "objects").is_dir()
    if not bare or not re.fullmatch(r"ref: refs/heads/[A-Za-z0-9_./-]+\n?", head):
        sys.exit(f"mirrors/{old.name} is not a bare repository")
    for alternate in ("info/alternates", "info/http-alternates"):
        if (old / "objects" / alternate).exists():
            sys.exit(f"mirrors/{old.name} borrows objects from elsewhere ({alternate})")
    new = target / "mirrors" / old.name
    subprocess.run(["git", "init", "--bare", "--quiet", "--template=", str(new)], env=env,
                   check=True)
    shutil.rmtree(new / "objects")
    shutil.rmtree(new / "refs")
    (old / "objects").rename(new / "objects")
    if (old / "refs").is_dir():
        (old / "refs").rename(new / "refs")
    for kind in ("heads", "tags"):
        (new / "refs" / kind).mkdir(parents=True, exist_ok=True)
    if (old / "packed-refs").is_file():
        (old / "packed-refs").rename(new / "packed-refs")
    (new / "HEAD").write_text(head if head.endswith("\n") else head + "\n", encoding="ascii")
    try:
        main = git(new, "rev-parse", "-q", "--verify", "refs/heads/main^{commit}")
        fetched.append(f"{old.name} main at {main[:9]}")
    except subprocess.CalledProcessError:
        fetched.append(f"{old.name} has no main yet: the service fetches it")
journal = sorted((target / "journal").glob("*.jsonl")) if (target / "journal").is_dir() else []
print(f"   {len(records)} tokens, {len(journal)} journal days, {len(mirrors)} mirrors")
for line in fetched:
    print(f"   {line}")
PYEOF
rm -rf "$STAGED/data.tar" "$STAGED/archive"
chown -R $SVC:$SVC "$STAGED/data"
chmod -R go-rwx "$STAGED/data"

echo "2. Stop the service and move the data into place"
STOPPED=1
systemctl stop $UNIT_NAME
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
KEPT=$DATA.before-import-$STAMP
[ ! -e "$KEPT" ] || { echo "$KEPT already exists: run again in a second" >&2; exit 2; }
mv "$DATA" "$KEPT"
MOVED=1
mv "$STAGED/data" "$DATA"
chmod 0700 "$DATA"
echo "   this host's data before the import is kept as $KEPT"

echo "3. The owner's token, against the imported tokens"
as_owner sh -c 'umask 077; mkdir -p "$1" && chmod 700 "$1"' _ "$(dirname "$OWNER_TOKEN")"
# The token is read by the owner's account and handed over on a pipe, never as an argument.
opens() {
  as_owner cat "$OWNER_TOKEN" 2>/dev/null |
    sudo -u $SVC $PY -I -c '
import sys
from pathlib import Path
from botcore.host_tokens import TokenStore
record = TokenStore(Path(sys.argv[1]) / "tokens.json").verify(sys.stdin.read().strip())
sys.exit(0 if record is not None and record.route == "owner" else 1)' "$DATA"
}
if opens; then
  echo "   $OWNER_TOKEN opens the imported gateway"
else
  # Written to a new file only the owner can read, which replaces the old one only once it
  # holds a token; the old one is kept beside it for going back.
  sudo -u $SVC "$OPT/app/venv/bin/factory-gateway-admin" token issue \
    --data $DATA --route owner --kind human --actor owner --label "owner on $(hostname -s)" |
    $PY -I -c 'import json,sys; print(json.load(sys.stdin)["token"], end="")' |
    as_owner sh -c 'umask 077; rm -f "$1.new" && cat > "$1.new" && [ -s "$1.new" ] &&
      { [ ! -e "$1" ] || mv -f "$1" "$2"; } && mv -f "$1.new" "$1"' _ "$OWNER_TOKEN" \
      "$OWNER_TOKEN.before-import-$STAMP"
  ! as_owner test -e "$OWNER_TOKEN.before-import-$STAMP" ||
    TOKEN_KEPT=$OWNER_TOKEN.before-import-$STAMP
  echo "   issued again (written to $OWNER_TOKEN, not printed)"
fi

echo "4. Start the service, and at boot"
URL=$($PY -I -m botcore_factory.gateway.listen url --unit "$UNIT")
PORT=${URL##*:} PORT=${PORT%%/*}
systemctl enable --quiet $UNIT_NAME
systemctl start $UNIT_NAME || echo "   systemctl could not start $UNIT_NAME" >&2
RESTARTS=$(systemctl show -p NRestarts --value $UNIT_NAME)
# As install-linux.sh waits: until the gateway refuses a call without a token from a socket
# the service's own process holds, or systemd shows it restarted or not active for 10 seconds.
ours() {
  local pid
  pid=$(systemctl show -p MainPID --value $UNIT_NAME)
  [ "$pid" != 0 ] && ss -Htlnp "sport = :$PORT" 2>/dev/null | grep -q "pid=$pid,"
}
ANSWER=000 DOWN_SINCE='' BEGAN=$SECONDS
while [ $((SECONDS - BEGAN)) -lt $START_SECONDS ]; do
  ANSWER=$(curl -s -o /dev/null -w '%{http_code}' -m 2 -X POST "$URL" || true)
  [ "$ANSWER" != 401 ] || ! ours || break
  ANSWER=000
  [ "$(systemctl show -p NRestarts --value $UNIT_NAME)" = "$RESTARTS" ] || break
  if systemctl is-active --quiet $UNIT_NAME; then
    DOWN_SINCE=''
  else
    [ -n "$DOWN_SINCE" ] || DOWN_SINCE=$SECONDS
    [ $((SECONDS - DOWN_SINCE)) -lt 10 ] || break
  fi
  sleep 1
done
if [ "$ANSWER" = 000 ]; then
  echo "   $URL did not answer from the service: it exited or is still starting" >&2
  journalctl -u $UNIT_NAME -n 8 --no-pager >&2 || true
  exit 1
fi
echo "   $URL answers ($ANSWER without a token)"
echo "Done: the imported data is in $DATA. Check it with the runbook's Check it."
