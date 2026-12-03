#!/bin/bash
# Installs or updates the factory gateway as a systemd service on Linux (Ubuntu 24.04 or another
# distribution with systemd). The Linux sibling of install.sh, with the same guarantees and the
# same steps. Run with sudo, from the owner's account:
#   sudo bash install-linux.sh <staging dir> [<private key file>]
# The staging dir (the runbook's "Update the code") holds src.tar, src.rev and uv, and may hold
# gateway.json and the unit, factory-gateway.service; a first install needs both. Pass the key
# file on the first install and when replacing the key. Whatever is not staged or passed stays as
# installed, and so do the data (state, journal, tokens, mirrors) and the owner's token.
#
# Where it puts things:
#   /opt/factory-gateway        releases/<rev>-<time>, `app` (the release that runs) and
#                               `app.last-good`, all root's; .install.lock while a run holds it
#   /var/lib/factory-gateway    the data, the service account's alone (0700)
#   /etc/factory-gateway        gateway.json (root's, the service reads it), app.pem (the
#                               service's, 0600) and listen (root's, writable by root alone)
#   /etc/systemd/system/factory-gateway.service, rendered from the staged unit
# The log is the journal (journalctl -u factory-gateway).
#
# The new code is built in a release of its own beside the running one, while the old code keeps
# serving. It checks the configuration it will read, a key passed to it and a staged unit, and
# the owner's token is issued if there is none. Only then does the service stop, `app` switch to
# the new release and the service start again. A failed build or check removes the new release
# and leaves the running gateway as it was. The last release that answered is kept, so going
# back is a switch.
#
# The address and port the service binds are the host's, in /etc/factory-gateway/listen (one
# line, "<address> <port>", owned by root and writable by root alone). The tracked unit carries
# placeholders, which the new code replaces from that file; with no unit staged, the new code
# checks that the installed one binds what the file says.
#
# It trusts the account that stages it: root reads src.rev, unpacks the staged source and runs
# the staged uv. Root reads the configuration, the unit and the key through that account, and
# never writes in its home.
set -euo pipefail
umask 022
unset CDPATH
STAGE=$1 KEY_INPUT=${2:-}
[ -d "$STAGE" ] || { echo "$STAGE is not a directory" >&2; exit 2; }
# Absolute, so the run can leave for / before the service account runs anything: it may not
# enter the owner's home.
STAGE=$(cd "$STAGE" && pwd -P)
case $KEY_INPUT in '' | /*) ;; *) KEY_INPUT=$PWD/$KEY_INPUT ;; esac
OPT=/opt/factory-gateway
RELEASES=$OPT/releases
LOCK=$OPT/.install.lock
DATA=/var/lib/factory-gateway
ETC=/etc/factory-gateway
SVC=factorygw
UNIT_NAME=factory-gateway.service
UNIT=/etc/systemd/system/$UNIT_NAME
LISTEN=$ETC/listen
# How long a started service may take to answer. Its first start fetches each repository's
# history into its mirror before it listens, which takes minutes.
START_SECONDS=900
OWNER_USER=${SUDO_USER:?run this with sudo}
[ "$OWNER_USER" != root ] || { echo "Run this with sudo from the owner's account, not as root" >&2; exit 2; }
OWNER_HOME=$(getent passwd "$OWNER_USER" | cut -d: -f6)
[ -n "$OWNER_HOME" ] && [ -d "$OWNER_HOME" ] ||
  { echo "No home directory found for $OWNER_USER" >&2; exit 2; }
as_owner() { sudo -u "$OWNER_USER" "$@"; }

running_revision() { cat $OPT/app/REVISION 2>/dev/null || echo "no release"; }
START="sudo systemctl daemon-reload && sudo systemctl restart $UNIT_NAME"
# How to go back once `app` has switched: to the last release that answered.
rollback_hint() {
  if [ -n "$PREV" ]; then
    echo "To go back to $(cat "$PREV/REVISION" 2>/dev/null || basename "$PREV"):" >&2
    echo "  sudo ln -sfn $PREV $OPT/app && sudo ln -sfn $PREV $OPT/app.last-good &&" >&2
    echo "    $START" >&2
  else
    echo "No release answered before this one: fix what the journal says and run again." >&2
  fi
  [ -z "$CONFIG_INSTALLED" ] || [ ! -s $ETC/gateway.json.prev ] ||
    echo "The configuration the last good release read is $ETC/gateway.json.prev." >&2
  [ -z "$UNIT_INSTALLED" ] || [ ! -s "$UNIT.prev" ] ||
    echo "The unit it ran under is $UNIT.prev; to use it, copy it over $UNIT, then" \
      "$START." >&2
}

KEY_RAW='' KEY_TMP='' CONFIG_TMP='' UNIT_SRC='' UNIT_TMP='' VERIFY_DIR='' CACHE='' REL=''
PREV='' CURRENT='' LOCKED='' STOPPED='' SWITCHED='' ANSWERED='' CONFIG_INSTALLED=''
UNIT_INSTALLED='' DROP_INS_LATE=''
cleanup() {
  local rc=$?
  [ -z "$KEY_RAW" ] || rm -f "$KEY_RAW"
  [ -z "$KEY_TMP" ] || rm -f "$KEY_TMP"
  [ -z "$CONFIG_TMP" ] || rm -f "$CONFIG_TMP"
  [ -z "$UNIT_SRC" ] || rm -f "$UNIT_SRC"
  [ -z "$UNIT_TMP" ] || rm -f "$UNIT_TMP"
  [ -z "$VERIFY_DIR" ] || rm -rf "$VERIFY_DIR"
  [ -z "$CACHE" ] || rm -rf "$CACHE"
  if [ "$rc" != 0 ]; then
    if [ -n "$ANSWERED" ]; then
      echo "Failed after $(running_revision) answered: it is installed, and only the end failed." >&2
    elif [ -n "$DROP_INS_LATE" ]; then
      # Going back would start the old release under the same drop-ins.
      echo "Failed after the switch to $(running_revision), with the service stopped and" \
        "disabled at boot. Do not start it until the drop-ins are gone; then run this again." >&2
    elif [ -n "$SWITCHED" ]; then
      if [ "$rc" -ge 129 ]; then
        echo "Interrupted after the switch to $(running_revision); it may still be starting." >&2
      else
        echo "Failed after the switch to $(running_revision)." >&2
      fi
      rollback_hint
    else
      [ -z "$REL" ] || rm -rf "$REL"
      if [ -n "$STOPPED" ]; then
        echo "Failed with the service stopped; app still points at $(running_revision)." >&2
        echo "To start it again: $START" >&2
      elif [ ! -e $OPT/app ]; then
        echo "Failed before any code was installed: fix what it says and run again." >&2
      else
        echo "Failed before the service stopped: $(running_revision) still runs as it did." >&2
      fi
    fi
  fi
  [ -z "$LOCKED" ] || rmdir "$LOCK"
}
trap cleanup EXIT
# A signal ends the run through cleanup, with a status that says it failed.
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

need() { [ -s "$STAGE/$1" ] || { echo "$STAGE/$1 is missing" >&2; exit 2; }; }
need src.tar
need src.rev
need uv
[ -s "$UNIT" ] || need "$UNIT_NAME"
[ -s $ETC/gateway.json ] || need gateway.json
# Its owner, mode and contents are checked by the new code in step 4; a missing file is refused
# here, before anything is built.
if [ ! -f "$LISTEN" ] || [ -L "$LISTEN" ]; then
  echo "$LISTEN is missing or not a regular file: create it as root with one line," \
    "'<address> <port>'" >&2
  echo "The runbook's Install from nothing, step 5, says how" >&2
  exit 2
fi
if [ -n "$KEY_INPUT" ]; then
  as_owner test -r "$KEY_INPUT" || { echo "$OWNER_USER cannot read $KEY_INPUT" >&2; exit 2; }
elif [ ! -s $ETC/app.pem ]; then
  echo "No key is installed yet: pass the App's private key file" >&2; exit 2
elif [ -L $ETC/app.pem ] ||
  ! [[ "$(stat -c '%U %a %F' $ETC/app.pem)" =~ ^$SVC\ [46]00\ regular\ file$ ]]; then
  # The gateway refuses a key others can read; this run would find that only after the stop.
  echo "$ETC/app.pem must be a regular file of $SVC's, mode 600 or 400: it is" \
    "$(stat -c '%U %a %F' $ETC/app.pem). Fix it, or pass the key file again" >&2
  exit 2
fi
# The revision names the release's directory, so it must be a commit and nothing else.
REV=$(cat "$STAGE/src.rev")
[[ $REV =~ ^[0-9a-f]{7,40}$ ]] || { echo "$STAGE/src.rev is not a commit: $REV" >&2; exit 2; }
for tool in getent useradd groupadd passwd systemctl journalctl curl git ss stat; do
  command -v $tool >/dev/null || { echo "This host has no $tool" >&2; exit 2; }
done

# The service's account is its alone: another account with its ID, or in its group, would
# share its files, the key among them. Checked before anything is created or stopped.
if getent group $SVC >/dev/null; then
  GROUP_ID=$(getent group $SVC | cut -d: -f3)
  members=$(getent group $SVC | cut -d: -f4)
  [ -z "$members" ] || { echo "The group $SVC has members: $members" >&2; exit 2; }
  others=$(getent group | awk -F: -v id="$GROUP_ID" -v me=$SVC '$3 == id && $1 != me {print $1}')
  others+=$(getent passwd | awk -F: -v id="$GROUP_ID" -v me=$SVC '$4 == id && $1 != me {print " " $1}')
  [ -z "$others" ] || { echo "Group ID $GROUP_ID is also $others's" >&2; exit 2; }
fi
if getent passwd $SVC >/dev/null; then
  USER_ID=$(id -u $SVC)
  shell=$(getent passwd $SVC | cut -d: -f7)
  case $shell in
    /usr/sbin/nologin | /sbin/nologin | /usr/bin/false | /bin/false) ;;
    *) echo "The user $SVC exists with the login shell $shell" >&2; exit 2 ;;
  esac
  [ "$(id -gn $SVC)" = $SVC ] || { echo "The user $SVC's group is not $SVC" >&2; exit 2; }
  # systemd gives the service every group of the account's: docker's would reach the Docker
  # socket, adm's every log.
  [ "$(id -Gn $SVC)" = $SVC ] ||
    { echo "The user $SVC is also in other groups: $(id -Gn $SVC)" >&2; exit 2; }
  # A login shell is not the only way in: su -s takes any shell from whoever knows a password.
  # L from shadow-utils' passwd, LK from libuser's.
  case $(passwd -S $SVC | cut -d' ' -f2) in
    L | LK) ;;
    *) echo "The user $SVC has a password that is not locked: sudo passwd -l $SVC" >&2; exit 2 ;;
  esac
  home=$(getent passwd $SVC | cut -d: -f6)
  [ "$home" = /nonexistent ] || [ ! -e "$home" ] ||
    { echo "The user $SVC exists with the home directory $home" >&2; exit 2; }
  [ "$USER_ID" -gt 0 ] && [ "$USER_ID" -lt 1000 ] ||
    { echo "The user $SVC is not a system account (uid $USER_ID)" >&2; exit 2; }
  others=$(getent passwd | awk -F: -v id="$USER_ID" -v me=$SVC '$3 == id && $1 != me {print $1}')
  [ -z "$others" ] || { echo "User ID $USER_ID is also $others's" >&2; exit 2; }
fi

# systemd reads drop-ins beside the unit, and one could set another ExecStart, User or Group
# than the checks in step 4 read. Only drop-ins for every service, the distribution's, are
# accepted.
drop_ins() {
  { systemctl show -p DropInPaths --value $UNIT_NAME 2>/dev/null | tr ' ' '\n'
    ls -d "$UNIT.d"/*.conf /run/systemd/system/$UNIT_NAME.d/*.conf \
      /etc/systemd/system/factory-.service.d/*.conf /run/systemd/system/factory-.service.d/*.conf \
      /usr/local/lib/systemd/system/$UNIT_NAME.d/*.conf /usr/lib/systemd/system/$UNIT_NAME.d/*.conf \
      2>/dev/null
  } | grep -v -e '^$' -e '/service\.d/[^/]*$' || true
}
refuse_drop_ins() {
  echo "systemd would change $UNIT_NAME with drop-ins: $DROP_INS. Move what they set into" \
    "the tracked unit, or remove them" >&2
}
DROP_INS=$(drop_ins)
[ -z "$DROP_INS" ] || { refuse_drop_ins; exit 2; }

# One run at a time: two would build and prune in the same releases, and an import would move
# the data directory under this run.
install -d -o root -g root -m 0755 $OPT
mkdir "$LOCK" 2>/dev/null || {
  echo "Another install is running, or one was killed: remove $LOCK once none runs" >&2; exit 2
}
LOCKED=1

# The last release that answered, which a failed run never replaces, so a run after a failed
# one still goes back to code that worked. What `app` points at now is kept too, since the
# owner may have gone back to another release by hand.
# Each is read as the directory it names, so a link written by hand with a trailing slash or a
# relative path names the same release.
resolve() { [ -L "$1" ] && (cd "$OPT" && cd "$(readlink "$1")" 2>/dev/null && pwd -P) || true; }
PREV=$(resolve $OPT/app.last-good)
CURRENT=$(resolve $OPT/app)
# The files a run replaces are kept as .prev only while what runs is the last good release, so
# a run after a failed one keeps the copies that worked.
GOOD_NOW=''
if [ ! -L $OPT/app ] || { [ -n "$PREV" ] && [ "$CURRENT" = "$PREV" ]; }; then GOOD_NOW=1; fi

echo "1. Service account $SVC, a system account with no login and no home"
getent group $SVC >/dev/null || groupadd --system $SVC
getent passwd $SVC >/dev/null ||
  useradd --system --gid $SVC --no-create-home --home-dir /nonexistent \
    --shell /usr/sbin/nologin --comment "Factory gateway" $SVC

echo "2. Directories"
install -d -o root -g root -m 0755 $RELEASES
install -d -o $SVC -g $SVC -m 0700 $DATA
install -d -o root -g $SVC -m 0750 $ETC
# Mode bits alone: an ACL could let another account add or replace files here, listen among them.
! command -v setfacl >/dev/null || setfacl -b $ETC

# The release carries its own Python and environment, whose paths name the release, so it runs
# where it was built and `app` only points at it. REVISION is written once the build succeeds.
NEW=$RELEASES/$REV-$(date -u +%Y%m%dT%H%M%SZ)
[ ! -e "$NEW" ] || { echo "$NEW already exists: run again in a second" >&2; exit 2; }
echo "3. Build $REV in $NEW, beside the running $(running_revision)"
install -d -o root -g root -m 0755 "$NEW"
REL=$NEW
install -d -o root -g root -m 0755 "$REL/src"
tar -x --no-same-owner -C "$REL/src" -f "$STAGE/src.tar"
CACHE=$(mktemp -d)
# Compiled now, since the service cannot write in its release.
( cd "$REL/src/endpoints/botcore/plugins/botcore-factory" &&
  HOME=/root UV_CACHE_DIR=$CACHE UV_PYTHON_INSTALL_DIR=$REL/python \
  UV_PYTHON_PREFERENCE=only-managed UV_PROJECT_ENVIRONMENT=$REL/venv UV_COMPILE_BYTECODE=1 \
  "$STAGE/uv" sync --frozen --no-editable --extra gateway -q )
install -m 0644 "$STAGE/src.rev" "$REL/REVISION"
chown -R root:root "$REL"
chmod -R go-w "$REL"
PY=$REL/venv/bin/python

echo "4. Check, with the new code, what it will read"
# Each staged file is read by the owner's account into a copy only root can change, so root
# follows no link of its choosing and what is checked is what is installed.
check_config() {
  $PY -I - "$1" "$2" <<'PYEOF'
import sys
from botcore_factory.gateway.config import GatewayConfig
path, name = sys.argv[1], sys.argv[2]
try:
    config = GatewayConfig.model_validate_json(open(path, encoding="utf-8").read())
except ValueError as exc:
    sys.exit(f"{name} is refused by the new code: {exc}")
if config.github_app is None:
    sys.exit(f"{name} is refused by the new code: it has no githubApp")
print(f"   {name} loads")
PYEOF
}
if [ -s "$STAGE/gateway.json" ]; then
  CONFIG_TMP=$(mktemp)
  as_owner cat "$STAGE/gateway.json" > "$CONFIG_TMP"
  check_config "$CONFIG_TMP" "the staged gateway.json"
else
  check_config $ETC/gateway.json "the installed gateway.json"
fi
# Rebuilds the key as a PEM (a pasted key may arrive on one line) and proves it loads. A key
# already installed is not read again: the running gateway has been reading it.
if [ -n "$KEY_INPUT" ]; then
  KEY_RAW=$(mktemp) KEY_TMP=$(mktemp)
  as_owner cat "$KEY_INPUT" > "$KEY_RAW"
  $PY -I - "$KEY_RAW" "$KEY_TMP" <<'PYEOF'
import re, sys, textwrap
from cryptography.hazmat.primitives import serialization
text = open(sys.argv[1], encoding="utf-8", errors="replace").read()
match = re.search(r"-----BEGIN ([A-Z ]+)-----(.*?)-----END \1-----", text, re.S)
if not match:
    sys.exit("No PEM private key found in the key file")
kind, body = match.group(1), re.sub(r"\s+", "", match.group(2))
pem = f"-----BEGIN {kind}-----\n" + "\n".join(textwrap.wrap(body, 64)) + f"\n-----END {kind}-----\n"
try:
    serialization.load_pem_private_key(pem.encode(), password=None)
except (ValueError, TypeError) as exc:
    sys.exit(f"The key does not load: {type(exc).__name__}")
with open(sys.argv[2], "w", encoding="utf-8") as handle:
    handle.write(pem)
print(f"   the key loads ({kind})")
PYEOF
fi
# The unit systemd will load: it must name the address and port the service binds, which is how
# the start is confirmed. Those two come from the listen file: a staged unit is rendered from
# it, and an installed one kept must already bind what it says.
SERVICE_UNIT=$UNIT
if [ -s "$STAGE/$UNIT_NAME" ]; then
  UNIT_SRC=$(mktemp) UNIT_TMP=$(mktemp)
  as_owner cat "$STAGE/$UNIT_NAME" > "$UNIT_SRC"
  $PY -I -m botcore_factory.gateway.listen render --format systemd \
    --listen "$LISTEN" --template "$UNIT_SRC" --out "$UNIT_TMP"
  SERVICE_UNIT=$UNIT_TMP
  echo "   the staged unit is rendered with $LISTEN"
else
  $PY -I -m botcore_factory.gateway.listen check --listen "$LISTEN" --unit "$UNIT"
  echo "   the installed unit binds what $LISTEN says"
fi
URL=$($PY -I -m botcore_factory.gateway.listen url --unit "$SERVICE_UNIT")
PORT=${URL##*:} PORT=${PORT%%/*}
# The service runs as its own account only, and the unit is one systemd accepts: checked as it
# will run, with the new release in place of `app`, which may not exist yet.
$PY -I - "$SERVICE_UNIT" "$SVC" <<'PYEOF'
import sys
from pathlib import Path
from botcore_factory.gateway.listen import service_settings
settings = service_settings(Path(sys.argv[1]).read_bytes(), "the unit")
for key in ("User", "Group"):
    if settings.get(key) != [sys.argv[2]]:
        sys.exit(f"The unit's {key} is {settings.get(key)!r}, not [{sys.argv[2]!r}]")
PYEOF
if command -v systemd-analyze >/dev/null; then
  VERIFY_DIR=$(mktemp -d)
  sed "s#$OPT/app/#$REL/#g" "$SERVICE_UNIT" > "$VERIFY_DIR/$UNIT_NAME"
  systemd-analyze verify "$VERIFY_DIR/$UNIT_NAME" ||
    { echo "systemd refuses the unit" >&2; exit 1; }
fi
echo "   the unit runs as $SVC; the service will answer at $URL"

echo "5. The owner's token, written by $OWNER_USER, never by root"
cd /
OWNER_DIR=$OWNER_HOME/.config/factory-gateway
as_owner sh -c 'umask 077; mkdir -p "$1" && chmod 700 "$1"' _ "$OWNER_DIR"
# A token file copied from another host's gateway opens nothing here, so the one kept is one this
# gateway's tokens open. The token reaches the check on a pipe, never as an argument.
opens() {
  as_owner cat "$OWNER_DIR/owner.token" 2>/dev/null |
    sudo -u $SVC $PY -I -c '
import sys
from pathlib import Path
from botcore.host_tokens import TokenStore
record = TokenStore(Path(sys.argv[1]) / "tokens.json").verify(sys.stdin.read().strip())
sys.exit(0 if record is not None and record.route == "owner" else 1)' "$DATA"
}
if opens; then
  echo "   kept $OWNER_DIR/owner.token, which this gateway's tokens open"
else
  # Written to a new file only the owner can read, which replaces the old one only once it holds
  # a token; an old one that opened nothing here is kept beside it as owner.token.prev.
  sudo -u $SVC "$REL/venv/bin/factory-gateway-admin" token issue \
    --data $DATA --route owner --kind human --actor owner --label "owner on $(hostname -s)" |
    $PY -I -c 'import json,sys; print(json.load(sys.stdin)["token"], end="")' |
    as_owner sh -c 'umask 077; rm -f "$1.new" && cat > "$1.new" && [ -s "$1.new" ] &&
      { [ ! -e "$1" ] || mv -f "$1" "$1.prev"; } && mv -f "$1.new" "$1"' _ "$OWNER_DIR/owner.token"
  echo "   issued (written to $OWNER_DIR/owner.token, not printed)"
fi

echo "6. Stop the service and switch app to the new release"
STOPPED=1
systemctl stop $UNIT_NAME 2>/dev/null || true
for _ in $(seq 30); do
  systemctl is-active --quiet $UNIT_NAME || break
  sleep 1
done
if systemctl is-active --quiet $UNIT_NAME; then
  echo "   $UNIT_NAME is still active after 30 seconds" >&2; exit 1
fi
ln -sfn "$REL" $OPT/app
SWITCHED=1

echo "7. Configuration"
if [ -n "$CONFIG_TMP" ]; then
  [ -z "$GOOD_NOW" ] || [ ! -s $ETC/gateway.json ] ||
    cp -p $ETC/gateway.json $ETC/gateway.json.prev
  install -o root -g $SVC -m 0640 "$CONFIG_TMP" $ETC/gateway.json
  CONFIG_INSTALLED=1
else
  echo "   kept the installed gateway.json"
fi

echo "8. The App's private key, readable by $SVC only"
if [ -n "$KEY_TMP" ]; then
  install -o $SVC -g $SVC -m 0600 "$KEY_TMP" $ETC/app.pem
else
  echo "   kept the installed key"
fi

echo "9. The unit, started now and at boot"
if [ -n "$UNIT_TMP" ]; then
  [ -z "$GOOD_NOW" ] || [ ! -s "$UNIT" ] || cp -p "$UNIT" "$UNIT.prev"
  install -o root -g root -m 0644 "$UNIT_TMP" "$UNIT"
  UNIT_INSTALLED=1
else
  echo "   kept the installed unit"
fi
systemctl daemon-reload
# Again, now that systemd has loaded the unit: on a first install it knew none of its drop-ins.
DROP_INS=$(drop_ins)
# The unit may still be enabled from an earlier install: a boot would start it under them.
[ -z "$DROP_INS" ] || {
  refuse_drop_ins
  systemctl disable --quiet $UNIT_NAME || true
  DROP_INS_LATE=1
  exit 1
}
systemctl enable --quiet $UNIT_NAME
# A start systemd cannot carry out (the sandbox, the account, the program) is reported by the
# wait below, with the service's state and journal.
systemctl start $UNIT_NAME || echo "   systemctl could not start $UNIT_NAME" >&2
# The service has started once its address refuses a call without a token (401), as only a
# listening gateway does, from a socket the service's own process holds: another listener on
# the port does not count. Until then it may still be fetching its mirrors, so a live process
# is waited on. A start fails once systemd shows the service not active for 10 seconds, or
# restarted: it exited and systemd started it again.
ours() {
  local pid
  pid=$(systemctl show -p MainPID --value $UNIT_NAME)
  [ "$pid" != 0 ] && ss -Htlnp "sport = :$PORT" 2>/dev/null | grep -q "pid=$pid,"
}
ANSWER=000 EXITED='' FIRST_PID='' DOWN_SINCE='' NOTED=0
RESTARTS=$(systemctl show -p NRestarts --value $UNIT_NAME)
BEGAN=$SECONDS
while [ $((SECONDS - BEGAN)) -lt $START_SECONDS ]; do
  ANSWER=$(curl -s -o /dev/null -w '%{http_code}' -m 2 -X POST "$URL" || true)
  [ "$ANSWER" != 401 ] || ! ours || break
  ANSWER=000
  [ "$(systemctl show -p NRestarts --value $UNIT_NAME)" = "$RESTARTS" ] || { EXITED=1; break; }
  if systemctl is-active --quiet $UNIT_NAME; then
    DOWN_SINCE=''
    PID=$(systemctl show -p MainPID --value $UNIT_NAME)
    [ "$PID" != 0 ] || PID=''
    [ -n "$FIRST_PID" ] || FIRST_PID=$PID
    [ -z "$PID" ] || [ "$PID" = "$FIRST_PID" ] || { EXITED=1; break; }
  else
    [ -n "$DOWN_SINCE" ] || DOWN_SINCE=$SECONDS
    [ $((SECONDS - DOWN_SINCE)) -lt 10 ] || { EXITED=1; break; }
  fi
  if [ $((SECONDS - BEGAN)) -ge $((NOTED + 60)) ]; then
    NOTED=$((SECONDS - BEGAN))
    echo "   still starting after $NOTED seconds"
  fi
  sleep 1
done
if [ "$ANSWER" = 000 ]; then
  if [ -n "$EXITED" ]; then
    echo "   the service exited before $URL answered" >&2
  else
    echo "   $URL did not answer within $START_SECONDS seconds" >&2
  fi
  systemctl show -p ActiveState -p SubState -p MainPID -p NRestarts -p ExecMainStatus \
    $UNIT_NAME >&2 || true
  journalctl -u $UNIT_NAME -n 8 --no-pager >&2 || true
  exit 1
fi
ANSWERED=1
echo "   $URL answers ($ANSWER without a token)"

echo "10. Releases: keep this one, the last one that answered before it and the one app left"
ln -sfn "$REL" $OPT/app.last-good
for release in "$RELEASES"/*; do
  [ "$release" -ef "$REL" ] || { [ -n "$PREV" ] && [ "$release" -ef "$PREV" ]; } ||
    { [ -n "$CURRENT" ] && [ "$release" -ef "$CURRENT" ]; } || rm -rf "$release"
done

echo "Done: $REV is installed in $REL."
[ -z "$PREV" ] || echo "The release before it, $PREV, is kept: going back is a switch to it."
