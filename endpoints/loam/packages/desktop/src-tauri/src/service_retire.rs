//! Stopping the engine of a plugin left out because its manifest can't be read (#5670), and checking that it stopped.
use super::*;
use std::time::{Duration, Instant};

/// How long a stopped engine has to let go of its port, or the system's service manager to report it stopped, before it
/// counts as running.
const ENGINE_EXIT_WAIT: Duration = Duration::from_secs(2);

/// Stops the engine and removes its login entry and launch descriptors, from the plugin's saved record alone.
/// [`unregister_service`] ignores most failures, so what it left is then checked: false when an entry, a supervisor, a
/// loaded service or a listener on the engine's port is still there, or can't be ruled out.
pub fn retire(data: &Path, custom_data_dir: Option<&Path>, id: &str, port: u16) -> bool {
    let Ok(svc) = service_id(id, custom_data_dir) else {
        return false;
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let had_unit = systemd_entries(&svc).is_none_or(|entries| !entries.into_iter().all(gone));
    let unregistered = unregister(data, custom_data_dir, id, false).is_ok();
    // Without its descriptor a supervisor starts nothing, even where the login entry could not be removed.
    for pending in [false, true] {
        remove_launch_descriptor(data, id, pending);
    }
    unregistered
        && [false, true].into_iter().all(|pending| {
            gone(launch_descriptor_path(data, id, pending))
                && crate::engine_run::stopped(data, id, custom_data_dir, pending)
        })
        && match test_service_dir(custom_data_dir) {
            Some(test_dir) => test_service_descriptors(&svc)
                .into_iter()
                .all(|name| gone(test_dir.join(name))),
            #[cfg(all(unix, not(target_os = "macos")))]
            None => {
                login_entry_gone(&svc)
                    && within(|| systemd_stopped(had_unit, systemd_state(&svc).as_deref()))
            }
            #[cfg(target_os = "macos")]
            None => launchd_plist_path(&svc).is_ok_and(gone) && within(|| launchd_unloaded(&svc)),
            // `delete_run_value` answered that the value is not there, or `unregister` failed.
            #[cfg(windows)]
            None => true,
        }
        && within(|| port_free(port))
}

fn gone(path: PathBuf) -> bool {
    matches!(std::fs::symlink_metadata(path), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
}

fn within(done: impl Fn() -> bool) -> bool {
    let deadline = Instant::now() + ENGINE_EXIT_WAIT;
    loop {
        if done() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Nothing listens on the loopback `port`. Both are asked: macOS binds `127.0.0.1` beside a listener on every address,
/// and a listener too busy to answer still holds the port.
fn port_free(port: u16) -> bool {
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    std::net::TcpListener::bind(address).is_ok()
        && std::net::TcpStream::connect_timeout(&address, Duration::from_millis(200)).is_err()
}

/// The unit's file and the link that starts it at login. `None` with no configuration folder.
#[cfg(all(unix, not(target_os = "macos")))]
fn systemd_entries(svc: &str) -> Option<[PathBuf; 2]> {
    let units = xdg_config_home()?.join("systemd").join("user");
    let unit = format!("loam-plugin-{svc}.service");
    Some([
        units.join("default.target.wants").join(&unit),
        units.join(unit),
    ])
}

#[cfg(all(unix, not(target_os = "macos")))]
fn login_entry_gone(svc: &str) -> bool {
    let autostart = xdg_config_home().map(|config| {
        config
            .join("autostart")
            .join(format!("loam-plugin-{svc}.desktop"))
    });
    autostart.is_some_and(gone)
        && systemd_entries(svc).is_some_and(|entries| entries.into_iter().all(gone))
}

/// What `systemctl --user is-active` prints for the unit: nothing when there is no user manager to ask.
#[cfg(all(unix, not(target_os = "macos")))]
fn systemd_state(svc: &str) -> Option<String> {
    let out = Command::new("systemctl")
        .args(["--user", "is-active", &format!("loam-plugin-{svc}.service")])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    String::from_utf8(out.stdout).ok()
}

/// Whether the unit runs nothing. With no answer that is known only of a plugin that had no unit, as where login starts
/// `engine-run` instead. Any other state, such as `deactivating`, is not known to have stopped.
#[cfg(any(test, all(unix, not(target_os = "macos"))))]
pub(super) fn systemd_stopped(had_unit: bool, state: Option<&str>) -> bool {
    match state.map(str::trim) {
        None | Some("") => !had_unit,
        Some(state) => matches!(state, "inactive" | "failed" | "unknown"),
    }
}

/// `launchctl print` exits 113 for a service `launchd` does not hold; any other answer leaves it unknown.
#[cfg(target_os = "macos")]
fn launchd_unloaded(svc: &str) -> bool {
    let target = format!("gui/{}/dev.lushly.loam.plugin.{svc}", launchd_uid());
    Command::new("/bin/launchctl")
        .args(["print", &target])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.code() == Some(113))
}
