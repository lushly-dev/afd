#!/bin/bash
# Installs a changed gateway.json and restarts the service on Linux: the systemd sibling of
# reconfigure.sh. Run with sudo:
#   sudo bash reconfigure-linux.sh <dir holding the new gateway.json>
# Refuses a file the gateway would not load, or an installed unit that no longer binds what
# /etc/factory-gateway/listen says, before anything changes. Keeps the replaced file as
# gateway.json.prev, and prints the service's state, the end of its journal and each mirror's
# main.
set -euo pipefail
OPT=/opt/factory-gateway
DATA=/var/lib/factory-gateway
ETC=/etc/factory-gateway
SVC=factorygw
UNIT_NAME=factory-gateway.service
UNIT=/etc/systemd/system/$UNIT_NAME
LOCK=$OPT/.install.lock
NEW=$(mktemp)
LOCKED=''
trap 'rm -f "$NEW"; [ -z "$LOCKED" ] || rmdir "$LOCK"' EXIT
OWNER_USER=${SUDO_USER:?run this with sudo}
[ "$OWNER_USER" != root ] || { echo "Run this with sudo from the owner's account, not as root" >&2; exit 2; }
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
cp -p $ETC/gateway.json $ETC/gateway.json.prev
install -o root -g $SVC -m 0640 "$NEW" $ETC/gateway.json
systemctl restart $UNIT_NAME
sleep 15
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
