#!/bin/bash
# Moves a gateway's data into this Linux host's gateway: the receiving half of the runbook's
# "Move the gateway to the Linux host". Run with sudo, from the owner's account, once
# install-linux.sh has installed the gateway here:
#   sudo bash import-data-linux.sh <data.tar>
# <data.tar> is the other host's whole data directory (state.json, the journal, tokens.json,
# uploads and the bare mirrors), packed with the gateway there stopped.
#
# It checks the archive before the service stops or the data changes: no member outside the
# directory, no link, no
# device, no hold on writes; state.json parses; tokens.json is a token store, possibly empty,
# each of whose tokens parses. Each mirror is rebuilt in a new bare repository from the
# archive's objects, refs and HEAD alone, so no configuration, hook or alternate from the other
# host comes with it, and no acknowledgment of a hold either: those name the other host's
# processes. Then it stops the service, keeps this host's data as data.before-import-<time>,
# moves the rebuilt data into place owned by the service account, and enables and starts the
# service. The owner's token from the other host still opens the imported data, and none is
# issued or written here (#4175). Claims are GitHub's, so they come back as they were; the rest
# is the other host's data as it was when it stopped.
#
# No write is cut off and none is lost (#5416), by install-linux.sh's hold on writes (#5040). A
# hold already in place, or a running release that cannot hold writes, is refused before
# anything changes. The run places a hold of its own before it unpacks, so a write that arrives
# while it rebuilds is refused (callers keep the work and retry) rather than written to data it
# moves aside. It stops the service only once its process acknowledges the hold with no write in
# flight, unless systemd reports it inactive or failed. The hold goes with the data: the imported
# data holds it, and so does the data kept. The service starts under it, and the hold is lifted
# only once the process that answers acknowledges it. A run that fails before the stop lifts its
# own hold and leaves the service and its data as they were; one that fails after keeps the hold:
# no timer lifts it, and recovering is the operator's (the runbook's "Recover a held update").
#
# To go back: sudo systemctl stop factory-gateway, move data.before-import-<time> back to
# /var/lib/factory-gateway and start it. It starts held by the import's hold: once it answers
# and acknowledges it, lift it with the `maintenance release` line the run printed. The owner
# token that opened this host's data before opens it again.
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
# How long the started service may take to answer, how long the running one may take to finish
# the writes in flight once writes are held (an upload's git steps may take 300 s), and how long
# a started one may take to acknowledge the hold once it answers: install-linux.sh's.
START_SECONDS=900
DRAIN_SECONDS=330
VERIFY_SECONDS=60
OWNER_USER=${SUDO_USER:?run this with sudo}
[ "$OWNER_USER" != root ] || { echo "Run this with sudo from the owner's account, not as root" >&2; exit 2; }
OWNER_HOME=$(getent passwd "$OWNER_USER" | cut -d: -f6)
[ -n "$OWNER_HOME" ] && [ -d "$OWNER_HOME" ] ||
  { echo "No home directory found for $OWNER_USER" >&2; exit 2; }
as_owner() { sudo -u "$OWNER_USER" "$@"; }
# From /, since the service account may not enter the owner's home.
as_service() { (cd / && sudo -u $SVC "$@"); }
# Names the files an earlier install or import left holding the owner's token, without reading
# or removing them: the owner deletes them once the token is in a password manager (#4169).
stray_owner_tokens() {
  local found
  found=$(as_owner find "$OWNER_HOME/.config/factory-gateway" -maxdepth 1 \
    \( -name owner.token -o -name 'owner.token.*' \) 2>/dev/null | sort || true)
  [ -z "$found" ] || {
    echo "   These files hold an owner token on this host. Keep the token in your password" \
      "manager, then delete them:" >&2
    printf '%s\n' "$found" | sed 's/^/     /' >&2
  }
}
PY=$OPT/app/venv/bin/python
[ -x "$PY" ] && [ -s "$UNIT" ] && getent passwd $SVC >/dev/null ||
  { echo "No gateway is installed here: run install-linux.sh first" >&2; exit 2; }
as_owner test -r "$ARCHIVE" || { echo "$OWNER_USER cannot read $ARCHIVE" >&2; exit 2; }
# Step 4 runs the installed release's `token owner`; one from before it would fail with the
# service stopped and the data swapped, so it is asked for here, before anything changes.
(cd / && sudo -u $SVC "$OPT/app/venv/bin/factory-gateway-admin" token owner --help) \
  >/dev/null 2>&1 || {
  echo "The installed gateway has no \`token owner\` (#4175): update it with install-linux.sh first" >&2
  exit 2
}
# What starts is what systemd has loaded, with its drop-ins: the unit file is what step 5 reads,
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

# The hold on writes, through the release `app` named when the run began.
APP='' REV='' HOLD_ID='' HELD='' ANSWER_PID=''
# What the command says on failure can quote what the service account wrote (a hold's id, an
# acknowledgment), so it is printed on one line with anything unprintable shown as `?`.
hold_admin() {
  local said rc=0
  { said=$(as_service "$APP/venv/bin/factory-gateway-admin" maintenance "$@" --data $DATA \
    2>&1 >&3 3>&-); } 3>&1 || rc=$?
  [ -z "$said" ] || printf '   %s\n' "$(printf '%s' "$said" | tr -c '[:print:]' '?' | cut -c1-400)" >&2
  return $rc
}
# The hold in place, as the data says: its id when a run could have placed it, <none>, <other>
# for an id no run places, or nothing when that cannot be read. Neither <none> nor <other> is an
# id a run places.
hold_in_place() {
  local status
  status=$(hold_admin status 2>/dev/null) || return 0
  printf '%s' "$status" | "$APP/venv/bin/python" -I -c '
import json, re, sys
hold = json.load(sys.stdin)["hold"]
if hold is None:
    print("<none>")
elif isinstance(hold.get("id"), str) and re.fullmatch(r"[A-Za-z0-9._-]{1,128}", hold["id"]):
    print(hold["id"])
else:
    print("<other>")
' 2>/dev/null || true
}
hold_left() {
  local held
  if [ ! -d "$DATA" ]; then
    echo "No data is in $DATA, so no service can start on it: put the data back as above. The" \
      "data it held keeps the hold ($HOLD_ID), so a service started on it starts held." >&2
    return 0
  fi
  held=$(hold_in_place)
  case $held in
    '<none>')
      echo "No hold is in place: writes are taken." >&2
      return 0 ;;
    # The data is the service account's: an id no run would place is not put in a command line.
    '<other>')
      echo "Writes stay held, by a hold whose id no run places, and no timer lifts it: the" \
        "gateway refuses every write, and callers keep their work. Read it with \`sudo -u $SVC" \
        "$OPT/app/venv/bin/factory-gateway-admin maintenance status --data $DATA\` and follow" \
        "the runbook's \"Recover a held update\"" >&2
      return 0 ;;
    '')
      echo "Writes may stay held: the hold in place could not be read, and no timer lifts one." \
        "Read it with \`sudo -u $SVC $OPT/app/venv/bin/factory-gateway-admin maintenance status" \
        "--data $DATA\` and follow the runbook's \"Recover a held update\". Only if it is this" \
        "run's, $HOLD_ID, and once the service answers and acknowledges it, lift it with:" >&2
      echo "  sudo -u $SVC $OPT/app/venv/bin/factory-gateway-admin maintenance release" \
        "--id $HOLD_ID --data $DATA" >&2
      return 0 ;;
  esac
  echo "Writes stay held ($held), and no timer lifts the hold: the gateway refuses every" \
    "write, and callers keep their work. Follow the runbook's \"Recover a held update\"; once the" \
    "service answers and acknowledges the hold, lift it with:" >&2
  echo "  sudo -u $SVC $OPT/app/venv/bin/factory-gateway-admin maintenance release" \
    "--id $held --data $DATA" >&2
}

LOCKED='' STAGED='' STOPPING='' STOPPED='' MOVED='' KEPT=''
cleanup() {
  local rc=$1
  # Ended between the two moves, or the second failed: this host's data, hold and all, goes
  # back where the service reads it.
  local stranded=''
  if [ -n "$KEPT" ] && [ -d "$KEPT" ] && [ ! -e "$DATA" ] && [ ! -L "$DATA" ]; then
    if mv "$KEPT" "$DATA"; then
      MOVED=''
      echo "This host's data is moved back to $DATA: nothing was imported." >&2
    else
      stranded=1
    fi
  fi
  # Before the stop, this run's own hold is lifted, against a service and data it never
  # touched. Afterwards it stays, in both data directories, until the service has been proved.
  if [ -n "$HELD" ] && [ -z "$STOPPING" ]; then
    if hold_admin release --id "$HOLD_ID" >/dev/null; then
      HELD=''
      echo "The hold on writes is lifted: the service was never stopped." >&2
    fi
  fi
  [ -z "$STAGED" ] || rm -rf "$STAGED"
  if [ "$rc" != 0 ]; then
    if [ -n "$stranded" ]; then
      echo "Failed with no data in $DATA: moving this host's data back from $KEPT failed too." \
        "Before the service starts, move it back: sudo mv $KEPT $DATA" >&2
      [ -z "$HELD" ] || echo "It holds $HOLD_ID, so the service starts held." >&2
    elif [ -n "$MOVED" ]; then
      echo "Failed after the imported data was moved into place." >&2
      echo "This host's data before the import is $KEPT: to go back, stop the service," \
        "move $DATA aside, move $KEPT to $DATA and start it." >&2
      [ -z "$HELD" ] || echo "Both hold $HOLD_ID, so whichever starts, starts held." >&2
    elif [ -n "$STOPPED" ]; then
      echo "Failed with the service stopped and its data unchanged:" \
        "sudo systemctl start $UNIT_NAME" >&2
    elif [ -n "$STOPPING" ]; then
      echo "The stop did not finish: the service may still run, held, on its data" \
        "unchanged. Check it with: systemctl status $UNIT_NAME" >&2
    else
      echo "Failed before anything changed." >&2
    fi
    [ -z "$HELD" ] || hold_left
  fi
  # A lock left in place refuses the next run, so a run that leaves it fails.
  if [ -n "$LOCKED" ] && ! rmdir "$LOCK"; then
    echo "$LOCK could not be removed, and refuses the next run: once no run is going, remove" \
      "it with: sudo rmdir $LOCK" >&2
    [ "$rc" != 0 ] || rc=1
  fi
  exit "$rc"
}
# Called in an || list, cleanup runs every step whatever the one before it did (errexit does
# not apply inside it), and ends with the status the run had.
trap 'cleanup "$?" || true' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# install-linux.sh's lock: an install that switches the code or issues an owner token while
# the data moves would start a gateway on data being replaced.
mkdir "$LOCK" 2>/dev/null || {
  echo "An install is running, or one was killed: remove $LOCK once none runs" >&2; exit 2
}
LOCKED=1

# What install-linux.sh needs before it holds writes, and this run too: no hold in place, and a
# release `app` names that says which revision it is and can hold writes. Read as the directory
# `app` names now, which the lock keeps.
APP=$(cd $OPT/app 2>/dev/null && pwd -P) || APP=''
[ -z "$APP" ] || REV=$(cat "$APP/REVISION" 2>/dev/null || true)
[[ $REV =~ ^[0-9a-f]{7,40}$ ]] || {
  echo "$OPT/app names no release with a REVISION: which code runs could not be checked, so" \
    "nothing was changed" >&2
  exit 2
}
HELD_NOW=$( { [ ! -e $DATA/maintenance/hold.json ] && [ ! -L $DATA/maintenance/hold.json ]; } ||
  echo held)
if [ -z "$HELD_NOW" ]; then
  # Only an answer that parses as the hold's status, from a command that succeeds, counts: a
  # release older than the hold, or one whose command fails, could not drain, and stopping it
  # could cut off a write in flight.
  STATUS=$(hold_admin status 2>/dev/null) || STATUS=''
  HELD_NOW=$(printf '%s' "$STATUS" | "$APP/venv/bin/python" -I -c '
import json, sys
answer = json.load(sys.stdin)
ok = isinstance(answer, dict) and {"hold", "ack"} <= answer.keys()
ok = ok and (answer["ack"] is None or isinstance(answer["ack"], dict))
print(("none" if answer["hold"] is None else "held") if ok else "")
' 2>/dev/null || true)
fi
case $HELD_NOW in
  held)
    echo "Writes are already held ($DATA/maintenance/hold.json), and a run never takes over or" \
      "moves aside a hold: recover it first, by the runbook's \"Recover a held update\";" \
      "nothing was changed" >&2
    exit 2 ;;
  none) ;;
  *)
    echo "The running release, $REV, cannot hold writes, or did not answer whether it can:" \
      "stopping it could cut off a write in flight, so nothing was changed. Moving it onto the" \
      "hold is operator work (the runbook's \"Writes held through a Linux update\")" >&2
    exit 2 ;;
esac
URL=$($PY -I -m botcore_factory.gateway.listen url --unit "$UNIT")
PORT=${URL##*:} PORT=${PORT%%/*}

echo "1. Hold writes"
HOLD_ID=import-$(date -u +%Y%m%dT%H%M%SZ)-$$
# Set first: a hold placed whose answer was lost is still this run's to lift.
HELD=1
hold_admin hold --id "$HOLD_ID" --revision "$REV" >/dev/null
echo "   writes are held ($HOLD_ID)"

# Beside the data, on the same disk, so the move into place is a rename; root's alone until the
# rebuilt data is handed to the service account.
STAGED=$(mktemp -d "$DATA.import.XXXXXX")
cd /
echo "2. Unpack, check and rebuild $ARCHIVE"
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
# Empty is a store too: since #4175 no install issues a token, so a gateway nobody was given
# a token for has none.
if not isinstance(store.get("tokens"), dict):
    sys.exit("tokens.json holds no map of tokens: it is not a gateway's token store")
try:
    records = TokenStore(unpacked / "tokens.json").list()
except (KeyError, TypeError, ValueError) as exc:
    sys.exit(f"tokens.json holds a token that does not parse: {type(exc).__name__} {exc}")
if len(records) != len(store["tokens"]):
    sys.exit("tokens.json holds tokens the gateway would not read")
if (unpacked / "state.json").exists():
    load("state.json")
# A hold the other host left is that host's to recover, readable or not: carried here it would
# be taken over, and dropped it would reopen writes nobody proved. Its acknowledgments name that
# host's processes, so they stay behind.
maintenance = unpacked / "maintenance"
if maintenance.exists():
    if not maintenance.is_dir() or (maintenance / "hold.json").exists():
        sys.exit("The archive carries a hold (maintenance/hold.json): recover it on the host it"
                 " came from, by the runbook's \"Recover a held update\", and pack it again")
    shutil.rmtree(maintenance)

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
# The hold goes with the data, so the service starts held on it. Read by the service account,
# whose file it is, so root follows no link of its choosing.
mkdir -m 0700 "$STAGED/data/maintenance"
as_service cat "$DATA/maintenance/hold.json" > "$STAGED/data/maintenance/hold.json"
chown -R $SVC:$SVC "$STAGED/data"
chmod -R go-rwx "$STAGED/data"

echo "3. Stop the service once writes are drained, and move the data into place"
# Down only when systemd says so: a state it cannot report is drained like a running service.
down() {
  case $(systemctl show -p ActiveState --value $UNIT_NAME 2>/dev/null) in
    inactive | failed) return 0 ;;
    *) return 1 ;;
  esac
}
if ! down; then
  # From the service's own process, as the release `app` names, written after this wait began,
  # with nothing in flight: a write admitted before the hold has finished, and every later one
  # is refused. Asked once the data is rebuilt, so the acknowledgment is fresh at the stop.
  hold_admin wait --id "$HOLD_ID" --pid "$(systemctl show -p MainPID --value $UNIT_NAME)" \
    --revision "$REV" --drained --timeout $DRAIN_SECONDS >/dev/null || {
    echo "   $REV did not acknowledge the hold with no write in flight. If it is restarting" \
      "in a loop, stop it (sudo systemctl stop $UNIT_NAME) and run this again" >&2
    exit 1
  }
  echo "   $REV acknowledged the hold with no write in flight"
fi
stopped() {
  systemctl stop $UNIT_NAME 2>/dev/null || true
  for _ in $(seq 30); do
    down && return 0
    sleep 1
  done
  down
}
STOPPING=1
stopped || { echo "   $UNIT_NAME is not inactive after 30 seconds" >&2; exit 1; }
STOPPED=1
# The hold the imported data carries is the one in place, unchanged since it was copied.
[ "$(hold_in_place)" = "$HOLD_ID" ] &&
  [ "$(as_service cat "$DATA/maintenance/hold.json")" = \
    "$(cat "$STAGED/data/maintenance/hold.json")" ] || {
  echo "   the hold in $DATA is no longer $HOLD_ID as copied: nothing was moved" >&2
  exit 1
}
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
KEPT=$DATA.before-import-$STAMP
[ ! -e "$KEPT" ] || { echo "$KEPT already exists: run again in a second" >&2; exit 2; }
mv "$DATA" "$KEPT"
MOVED=1
mv "$STAGED/data" "$DATA"
chmod 0700 "$DATA"
[ "$(hold_in_place)" = "$HOLD_ID" ] ||
  { echo "   the imported data in $DATA does not hold $HOLD_ID" >&2; exit 1; }
echo "   this host's data before the import is kept as $KEPT; both hold $HOLD_ID"

echo "4. The owner's token: kept off this host"
# The other host's owner token opens the imported data. None is issued or written here
# (#4175): with none active, the owner runs `token owner --issue` from a terminal of their own.
sudo -u $SVC "$OPT/app/venv/bin/factory-gateway-admin" token owner --data $DATA | sed 's/^/   /'
stray_owner_tokens

echo "5. Start the service under the hold, and at boot"
systemctl enable --quiet $UNIT_NAME
systemctl start $UNIT_NAME || echo "   systemctl could not start $UNIT_NAME" >&2
RESTARTS=$(systemctl show -p NRestarts --value $UNIT_NAME)
# As install-linux.sh waits: until the gateway refuses a call without a token from a socket
# the service's own process holds, or systemd shows it restarted, not active for 10 seconds or
# running under another process.
ours() {
  local pid
  pid=$(systemctl show -p MainPID --value $UNIT_NAME)
  [ "$pid" != 0 ] && ss -Htlnp "sport = :$PORT" 2>/dev/null | grep -q "pid=$pid," &&
    ANSWER_PID=$pid
}
ANSWER=000 DOWN_SINCE='' FIRST_PID='' BEGAN=$SECONDS
while [ $((SECONDS - BEGAN)) -lt $START_SECONDS ]; do
  ANSWER=$(curl -s -o /dev/null -w '%{http_code}' -m 2 -X POST "$URL" || true)
  [ "$ANSWER" != 401 ] || ! ours || break
  ANSWER=000
  [ "$(systemctl show -p NRestarts --value $UNIT_NAME)" = "$RESTARTS" ] || break
  if systemctl is-active --quiet $UNIT_NAME; then
    DOWN_SINCE=''
    PID_NOW=$(systemctl show -p MainPID --value $UNIT_NAME)
    [ "$PID_NOW" != 0 ] || PID_NOW=''
    [ -n "$FIRST_PID" ] || FIRST_PID=$PID_NOW
    [ -z "$PID_NOW" ] || [ "$PID_NOW" = "$FIRST_PID" ] || break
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
# The process that answered took the hold, as the revision `app` names: proof the code that
# serves the imported data holds writes.
hold_admin wait --id "$HOLD_ID" --pid "$ANSWER_PID" --revision "$REV" \
  --timeout $VERIFY_SECONDS >/dev/null || {
  echo "   process $ANSWER_PID did not acknowledge the hold as $REV" >&2
  exit 1
}
echo "   $URL answers ($ANSWER without a token), and process $ANSWER_PID holds writes"

echo "6. Lift the hold: work resumes"
# Lifted in the imported data alone. A lifting whose answer was lost counts once the process
# that answered acknowledges it; until then the hold is this run's.
hold_admin release --id "$HOLD_ID" >/dev/null ||
  echo "   lifting the hold did not answer: waiting for $ANSWER_PID to say" >&2
hold_admin wait --released --pid "$ANSWER_PID" --timeout $VERIFY_SECONDS >/dev/null || {
  echo "   process $ANSWER_PID has not acknowledged the hold's lifting" >&2
  exit 1
}
HELD=''
echo "   process $ANSWER_PID acknowledged it"
echo "Done: the imported data is in $DATA. Check it with the runbook's Check it."
echo "This host's data before the import, $KEPT, still holds $HOLD_ID: going back to it starts" \
  "the service held. Once it answers and acknowledges the hold, lift it with:"
echo "  sudo -u $SVC $OPT/app/venv/bin/factory-gateway-admin maintenance release" \
  "--id $HOLD_ID --data $DATA"
