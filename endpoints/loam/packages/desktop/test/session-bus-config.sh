#!/usr/bin/env bash
# Writes a session bus configuration into <dir> and prints its path: a bus that can activate every installed session
# service except the Secret Service (#4724). With gnome-keyring installed and no keyring daemon running, a bus that can
# activate org.freedesktop.secrets starts it and waits for an activation that never completes, so each `secret-tool lookup`
# blocks for 25 s before it fails. With no service file for that name the lookup fails at once, and a provider whose
# key is in the keychain is refused with COPILOT_KEY_MISSING as before.
#
# Usage: dbus-run-session --config-file "$(session-bus-config.sh <dir>)" -- <command>
# <dir> must exist; the caller removes it after the session ends.
set -euo pipefail

bus_home=$(cd "${1:?usage: session-bus-config.sh <dir>}" && pwd)
mkdir "$bus_home/services"

# The installed session service directories dbus-daemon reads: XDG_DATA_HOME, each of XDG_DATA_DIRS, and its own data
# directory, which it reads even when XDG_DATA_DIRS leaves it out. The stock configuration's other sources are left out:
# the transient $XDG_RUNTIME_DIR/dbus-1/services, and the session.d drop-ins, one of which could add a directory that
# offers the Secret Service again.
IFS=: read -r -a data_dirs <<< "${XDG_DATA_HOME:-$HOME/.local/share}:${XDG_DATA_DIRS:-/usr/local/share:/usr/share}:/usr/share"
for data_dir in "${data_dirs[@]}"; do
	# The XDG Base Directory specification ignores a relative entry.
	[[ "$data_dir" == /* ]] || continue
	for service in "$data_dir"/dbus-1/services/*.service; do
		[ -f "$service" ] || continue
		# The first directory that names a service wins, as it does for dbus-daemon.
		[ -e "$bus_home/services/${service##*/}" ] && continue
		grep -Fqx 'Name=org.freedesktop.secrets' "$service" && continue
		ln -s "$service" "$bus_home/services/${service##*/}"
	done
done

# The socket stays in /tmp, as in the stock session configuration: a path under <dir> can exceed the 108-byte limit. The
# limits are the stock session bus's; without them dbus-daemon uses its much lower system bus defaults.
cat > "$bus_home/session.conf" <<CONF
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <keep_umask/>
  <listen>unix:tmpdir=/tmp</listen>
  <auth>EXTERNAL</auth>
  <servicedir>$bus_home/services</servicedir>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
  <limit name="max_incoming_bytes">1000000000</limit>
  <limit name="max_incoming_unix_fds">250000000</limit>
  <limit name="max_outgoing_bytes">1000000000</limit>
  <limit name="max_outgoing_unix_fds">250000000</limit>
  <limit name="max_message_size">1000000000</limit>
  <limit name="service_start_timeout">120000</limit>
  <limit name="auth_timeout">240000</limit>
  <limit name="pending_fd_timeout">150000</limit>
  <limit name="max_completed_connections">100000</limit>
  <limit name="max_incomplete_connections">10000</limit>
  <limit name="max_connections_per_user">100000</limit>
  <limit name="max_pending_service_starts">10000</limit>
  <limit name="max_names_per_connection">50000</limit>
  <limit name="max_match_rules_per_connection">50000</limit>
  <limit name="max_replies_per_connection">50000</limit>
</busconfig>
CONF

printf '%s\n' "$bus_home/session.conf"
