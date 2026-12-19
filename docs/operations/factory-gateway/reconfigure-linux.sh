#!/bin/bash
# Installs a changed gateway.json and restarts the service on Linux: the systemd sibling of
# reconfigure.sh. Run with sudo:
#   sudo bash reconfigure-linux.sh <dir holding the new gateway.json>
# Refuses a file the gateway would not load, or an installed unit that no longer binds what
# /etc/factory-gateway/listen says, before anything changes. Keeps the replaced file as
# gateway.json.prev, and prints the service's state, the end of its journal and each mirror's
# main.
#
# No write is cut off and none is lost (#5416), by install-linux.sh's hold on writes (#5040). A
# hold already in place, or a running release that cannot hold writes, is refused before
# anything changes. The run places a hold of its own, under which the gateway refuses every write
# before doing any of it (callers keep the work and retry), and stops the service only once its
# process acknowledges the hold with no write in flight, unless systemd reports it inactive or
# failed. The service starts on the new file under the same hold, which is lifted only once the
# process that answers acknowledges it. If it does not, the run puts back the file it replaced
# and proves the service on that the same way before lifting the hold. A run that cannot prove
# either keeps the hold: no timer lifts it, and recovering is the operator's (the runbook's
# "Recover a held update"). A run that fails before the stop lifts its own hold and leaves the
# service as it was.
set -euo pipefail
unset CDPATH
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
# From /, since the service account may not enter the owner's home.
as_service() { (cd / && sudo -u $SVC "$@"); }

# The hold on writes, through the release `app` named when the run began.
APP='' REV='' HOLD_ID='' HELD='' STOPPING='' STOPPED='' INSTALLING='' INSTALLED=''
ROLLING='' RESTORED='' ROLLED_BACK='' LOCKED='' ANSWER_PID=''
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

NEW=$(mktemp)
cleanup() {
  local rc=$1
  rm -f "$NEW"
  # Before the stop, this run's own hold is lifted, against a service it never touched.
  # Afterwards it stays until the service has been proved.
  if [ -n "$HELD" ] && [ -z "$STOPPING" ]; then
    if hold_admin release --id "$HOLD_ID" >/dev/null; then
      HELD=''
      echo "The hold on writes is lifted: the service was never stopped." >&2
    fi
  fi
  if [ "$rc" != 0 ] && [ -n "$HOLD_ID" ]; then
    # A signal can end an install after it changed the file and before its flag was set, so
    # what is on disk says which configuration is in place.
    local before=unknown
    if [ -n "$INSTALLING$ROLLING" ]; then
      cmp -s $ETC/gateway.json $ETC/gateway.json.prev 2>/dev/null
      case $? in 0) before=same ;; 1) before=other ;; esac
    fi
    if [ -n "$ROLLED_BACK" ] && [ -z "$HELD" ]; then
      echo "Went back to the configuration before this run: the service answers on it and" \
        "acknowledged the hold, which is lifted, and work resumes." >&2
    elif [ -n "$ROLLED_BACK" ]; then
      echo "Went back to the configuration before this run: the service answers on it and" \
        "acknowledged the hold, but has not acknowledged the hold's lifting." >&2
    elif [ -n "$RESTORED" ] || { [ -n "$ROLLING" ] && [ $before = same ]; }; then
      echo "Going back failed: $ETC/gateway.json is the configuration before this run again," \
        "but the service has not been proved to serve on it." >&2
    elif [ -n "$ROLLING" ] && [ $before = unknown ]; then
      echo "Going back failed, and whether $ETC/gateway.json is the configuration before this" \
        "run could not be checked. That one should be $ETC/gateway.json.prev: check that it" \
        "is, and is readable, before you put it back." >&2
    elif [ -n "$ROLLING" ]; then
      echo "Going back failed before the configuration was put back: $ETC/gateway.json is not" \
        "the one before this run, which is $ETC/gateway.json.prev." >&2
    elif [ -n "$INSTALLED" ]; then
      echo "Failed after the new gateway.json was installed. The one it replaced is" \
        "$ETC/gateway.json.prev." >&2
    elif [ -n "$INSTALLING" ] && [ $before = unknown ]; then
      echo "Failed with the service stopped, while the new gateway.json was installed: whether" \
        "$ETC/gateway.json is still the configuration before this run could not be checked." \
        "That one should be $ETC/gateway.json.prev: check that it is, and is readable, before" \
        "you put it back." >&2
    elif [ -n "$INSTALLING" ] && [ $before = other ]; then
      echo "Failed with the service stopped, while the new gateway.json was installed:" \
        "$ETC/gateway.json is not the configuration before this run, which is" \
        "$ETC/gateway.json.prev." >&2
    elif [ -n "$STOPPED" ]; then
      echo "Failed with the service stopped and $ETC/gateway.json unchanged: start it with" \
        "sudo systemctl start $UNIT_NAME, and it starts held." >&2
    elif [ -n "$STOPPING" ]; then
      echo "The stop did not finish: the service may still run, held, on the configuration it" \
        "had. Check it with: systemctl status $UNIT_NAME" >&2
    else
      echo "Failed before the service stopped: it still runs as it did, on the configuration" \
        "it had." >&2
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
# A signal ends the run through cleanup, with a status that says it failed.
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# install-linux.sh's lock, held from the first check to the restart: a restart while an install
# or an import has the service stopped would start it on code or data being replaced, and an
# install between the checks and the restart would change what was checked.
[ -x $OPT/app/venv/bin/python ] || { echo "No gateway is installed here" >&2; exit 2; }
mkdir "$LOCK" 2>/dev/null || {
  echo "An install or an import is running, or one was killed: remove $LOCK once none runs" >&2
  exit 2
}
LOCKED=1
# A copy only root can change, so what is checked is what is installed. The account that ran
# sudo does the reading, so root follows no link of its choosing.
sudo -u "$OWNER_USER" cat "$1/gateway.json" > "$NEW"
$OPT/app/venv/bin/python -I - "$NEW" <<'PYEOF'
import sys
from botcore_factory.gateway.config import GatewayConfig
try:
    config = GatewayConfig.model_validate_json(open(sys.argv[1], encoding="utf-8").read())
except ValueError as exc:
    sys.exit(f"gateway.json is refused: {exc}")
if config.github_app is None:
    sys.exit("gateway.json is refused: it has no githubApp")
PYEOF
# The restart runs the unit systemd has loaded, with its drop-ins, so the file checked must be
# that unit, alone, and it must still bind what the host's listen file says.
[ "$(systemctl show -p NeedDaemonReload --value $UNIT_NAME)" != yes ] || {
  echo "$UNIT changed since systemd loaded it: install it with install-linux.sh" >&2; exit 2
}
DROP_INS=$({ systemctl show -p DropInPaths --value $UNIT_NAME 2>/dev/null | tr ' ' '\n'
  ls -d "$UNIT.d"/*.conf /run/systemd/system/$UNIT_NAME.d/*.conf \
    /etc/systemd/system/factory-.service.d/*.conf /run/systemd/system/factory-.service.d/*.conf \
    /usr/local/lib/systemd/system/$UNIT_NAME.d/*.conf /usr/lib/systemd/system/$UNIT_NAME.d/*.conf \
    2>/dev/null
} | grep -v -e '^$' -e '/service\.d/[^/]*$' || true)
[ -z "$DROP_INS" ] || { echo "systemd would change $UNIT_NAME with drop-ins: $DROP_INS" >&2; exit 2; }
$OPT/app/venv/bin/python -I -m botcore_factory.gateway.listen check \
  --listen $ETC/listen --unit $UNIT
URL=$($OPT/app/venv/bin/python -I -m botcore_factory.gateway.listen url --unit $UNIT)
PORT=${URL##*:} PORT=${PORT%%/*}

# What install-linux.sh needs before it holds writes, and this run too: no hold in place, and a
# release `app` names that says which revision it is and can hold writes. Read as the directory
# `app` names now, which the lock keeps.
APP=$(cd $OPT/app 2>/dev/null && pwd -P) || APP=''
REV=''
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
    echo "Writes are already held ($DATA/maintenance/hold.json), and a run never takes over a" \
      "hold: recover it first, by the runbook's \"Recover a held update\"; nothing was changed" >&2
    exit 2 ;;
  none) ;;
  *)
    echo "The running release, $REV, cannot hold writes, or did not answer whether it can:" \
      "stopping it could cut off a write in flight, so nothing was changed. Moving it onto the" \
      "hold is operator work (the runbook's \"Writes held through a Linux update\")" >&2
    exit 2 ;;
esac

echo "1. Hold writes"
HOLD_ID=reconfigure-$(date -u +%Y%m%dT%H%M%SZ)-$$
# Set first: a hold placed whose answer was lost is still this run's to lift.
HELD=1
hold_admin hold --id "$HOLD_ID" --revision "$REV" >/dev/null
echo "   writes are held ($HOLD_ID)"

echo "2. Stop the service once writes are drained"
# Down only when systemd says so: a state it cannot report is drained like a running service.
down() {
  case $(systemctl show -p ActiveState --value $UNIT_NAME 2>/dev/null) in
    inactive | failed) return 0 ;;
    *) return 1 ;;
  esac
}
if ! down; then
  # From the service's own process, as the release `app` names, written after the hold, with
  # nothing in flight: a write admitted before the hold has finished, and every later one is
  # refused.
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

echo "3. Install the new gateway.json and start the service under the hold"
cp -p $ETC/gateway.json $ETC/gateway.json.prev
INSTALLING=1
install -o root -g $SVC -m 0640 "$NEW" $ETC/gateway.json
INSTALLED=1
# As install-linux.sh waits: until the gateway refuses a call without a token (401) from a socket
# the service's own process holds, or systemd shows it not active for 10 seconds, restarted, or
# running under another process.
ours() {
  local pid
  pid=$(systemctl show -p MainPID --value $UNIT_NAME)
  [ "$pid" != 0 ] && ss -Htlnp "sport = :$PORT" 2>/dev/null | grep -q "pid=$pid," &&
    ANSWER_PID=$pid
}
answers() {
  local first_pid='' down_since='' restarts began pid answer=000
  ANSWER_PID=''
  systemctl start $UNIT_NAME || echo "   systemctl could not start $UNIT_NAME" >&2
  restarts=$(systemctl show -p NRestarts --value $UNIT_NAME)
  began=$SECONDS
  while [ $((SECONDS - began)) -lt $START_SECONDS ]; do
    answer=$(curl -s -o /dev/null -w '%{http_code}' -m 2 -X POST "$URL" || true)
    [ "$answer" != 401 ] || ! ours || return 0
    [ "$(systemctl show -p NRestarts --value $UNIT_NAME)" = "$restarts" ] || break
    if systemctl is-active --quiet $UNIT_NAME; then
      down_since=''
      pid=$(systemctl show -p MainPID --value $UNIT_NAME)
      [ "$pid" != 0 ] || pid=''
      [ -n "$first_pid" ] || first_pid=$pid
      [ -z "$pid" ] || [ "$pid" = "$first_pid" ] || break
    else
      [ -n "$down_since" ] || down_since=$SECONDS
      [ $((SECONDS - down_since)) -lt 10 ] || break
    fi
    sleep 1
  done
  echo "   $URL did not answer from the service" >&2
  systemctl show -p ActiveState -p SubState -p MainPID -p NRestarts $UNIT_NAME >&2 || true
  journalctl -u $UNIT_NAME -n 8 --no-pager >&2 || true
  return 1
}
# The process that answered took the hold, as the revision `app` names.
holds() {
  hold_admin wait --id "$HOLD_ID" --pid "$ANSWER_PID" --revision "$REV" \
    --timeout $VERIFY_SECONDS >/dev/null
}
# Lifts the hold and waits until the process that answered says it takes writes again. A lifting
# whose answer was lost counts once that process acknowledges it; until then the hold is this
# run's.
lift_hold() {
  hold_admin release --id "$HOLD_ID" >/dev/null ||
    echo "   lifting the hold did not answer: waiting for $ANSWER_PID to say" >&2
  hold_admin wait --released --pid "$ANSWER_PID" --timeout $VERIFY_SECONDS >/dev/null || {
    echo "   process $ANSWER_PID has not acknowledged the hold's lifting" >&2
    return 1
  }
  HELD=''
}
# Back to the configuration this run replaced, proved the same way before the hold is lifted.
go_back() {
  echo "   $1: going back to the configuration before this run" >&2
  ROLLING=1
  stopped || { echo "   $UNIT_NAME is not inactive after 30 seconds" >&2; exit 1; }
  install -o root -g $SVC -m 0640 $ETC/gateway.json.prev $ETC/gateway.json
  RESTORED=1
  answers || exit 1
  holds || { echo "   the service did not acknowledge the hold" >&2; exit 1; }
  ROLLED_BACK=1
  lift_hold || exit 1
  exit 1
}
answers || go_back "the service did not answer on the new gateway.json"
holds || go_back "the service did not acknowledge the hold on the new gateway.json"
echo "   $URL answers, and process $ANSWER_PID holds writes"

echo "4. Lift the hold: work resumes"
lift_hold || exit 1
echo "   process $ANSWER_PID acknowledged it"

# Read whole, then filtered: a pipe that closes early would otherwise end the script before the
# journal and the mirrors.
STATE=$(systemctl show -p ActiveState -p SubState -p MainPID -p NRestarts $UNIT_NAME 2>&1 || true)
echo "$STATE"
echo "--- journal"
journalctl -u $UNIT_NAME -n 8 --no-pager || true
echo "--- mirrors"
cd /
for mirror in "$DATA"/mirrors/*.git; do
  [ -e "$mirror" ] || continue
  main=$(sudo -u $SVC git --git-dir="$mirror" rev-parse --short refs/heads/main 2>/dev/null) ||
    main="not fetched yet"
  echo "$(basename "$mirror") main at $main"
done
