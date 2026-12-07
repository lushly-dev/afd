//! The step wrapper (#3262, #4464): what the host runs a step through so its exit code and output
//! are kept in the machine, where the step cannot write them, how it reads those codes back after
//! a restart, and how it follows a step a restart left running.

use std::collections::BTreeMap;
use std::fs::OpenOptions;
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};

use serde::Deserialize;

use super::{
    CliRuntime, NODE, RunningStep, RuntimeError, STEP_EXITS_LABEL, STEP_WAIT_LABEL, StepExit, wait,
};

/// The step wrapper in the session image (`image/step.mjs`, #3262), by its path, where only root
/// writes. The host starts it as root; it runs the step as the machine's user and keeps the
/// step's exit code in [`STEP_EXITS`], which only root can use, so a step cannot write one.
pub const STEP: &str = "/usr/local/lib/loam-os/step.mjs";

/// Where the step wrapper keeps the codes: one file per run, a line `<label>\t<code>` for each step
/// that exited with a code. In the container's own layer, so a restart keeps it and only
/// replacing the container removes it.
pub const STEP_EXITS: &str = "/var/lib/loam-os/exits";

/// Where the step wrapper keeps each step's output (#4464): a directory per run, a file per step
/// (`<label, URL-encoded>.log`), which only root can use, in the container's own layer as
/// [`STEP_EXITS`] is. The host reads it only through the wrapper's `--wait`.
pub const STEP_OUTPUTS: &str = "/var/lib/loam-os/steps";

/// The capabilities a machine keeps, so the step wrapper, as root, can run a step as the
/// machine's user. A process that is not root cannot use them under `no-new-privileges`.
pub(super) const STEP_CAPABILITIES: [&str; 2] = ["SETUID", "SETGID"];

impl CliRuntime {
    /// How to run a step through the step wrapper ([`STEP`]) in the container `container`, when
    /// it can keep the step's code: the runtime is Docker, the container carries
    /// [`STEP_EXITS_LABEL`] from its image and kept the capabilities the wrapper needs
    /// ([`STEP_CAPABILITIES`]), and its user is not root. `None` for one made from an older image
    /// or by an older host, and on Podman, whose steps run as before.
    ///
    /// # Errors
    /// A [`RuntimeError`] when the runtime does not answer, or has no such container.
    pub(super) fn step_wrapping(&self, container: &str) -> Result<Option<Wrapping>, RuntimeError> {
        let format = format!(
            "{{{{index .Config.Labels `{STEP_EXITS_LABEL}`}}}}|{{{{.Config.User}}}}|{{{{json .HostConfig.CapAdd}}}}|{{{{.Config.WorkingDir}}}}"
        );
        let out = self.run(&["container", "inspect", "--format", &format, container])?;
        Ok(if self.wraps_steps() {
            wrapping(&out)
        } else {
            None
        })
    }

    /// Whether a step a restart left running can be followed in the container `container`: it
    /// keeps codes ([`Self::step_wrapping`]) and carries [`STEP_WAIT_LABEL`].
    ///
    /// # Errors
    /// A [`RuntimeError`] when the runtime does not answer, or has no such container.
    pub(super) fn follows_steps(&self, container: &str) -> Result<bool, RuntimeError> {
        if self.step_wrapping(container)?.is_none() {
            return Ok(false);
        }
        let format = format!("{{{{index .Config.Labels `{STEP_WAIT_LABEL}`}}}}");
        let out = self.run(&["container", "inspect", "--format", &format, container])?;
        Ok(out.trim() == "1")
    }

    /// [`super::Runtime::step_running`]: the wrapper's `--alive`, as root, in a running container
    /// that can follow steps. It answers `null` when no such step runs, so any exit but 0, the
    /// runtime's own (a daemon's error, say) included, is an error, never taken for none.
    pub(super) fn alive_step(
        &self,
        container: &str,
        run: &str,
        label: &str,
    ) -> Result<Option<RunningStep>, RuntimeError> {
        if !valid_run_id(run) || !self.follows_steps(container)? || !self.execs_in(container)? {
            return Ok(None);
        }
        let args = wrapper_args(container, "--alive", run, label);
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let (status, out, err) = self.capture(&args, self.timeout)?;
        match status.code() {
            Some(0) => Ok(parse_alive(&out)),
            _ => Err(self.failed(&args, status, &err)),
        }
    }

    /// Whether `exec` can run in `container`: it is running and not paused (a paused container
    /// says it is running, but refuses an `exec`, and takes up no step).
    fn execs_in(&self, container: &str) -> Result<bool, RuntimeError> {
        let out = self.run(&[
            "container",
            "inspect",
            "--format",
            "{{.State.Status}}",
            container,
        ])?;
        Ok(out.trim() == "running")
    }

    /// [`super::Runtime::follow_step`]: the wrapper's `--wait`, as root, its output appended to
    /// `log`, and the step's code read from its run's file of codes once it has ended.
    pub(super) fn wait_step(
        &self,
        container: &str,
        run: &str,
        label: &str,
        log: &Path,
        timeout: Duration,
    ) -> Result<StepExit, RuntimeError> {
        if !valid_run_id(run) || !self.follows_steps(container)? {
            return Err(RuntimeError::new(format!(
                "the container `{container}` keeps no step's output, so step `{label}` cannot be followed"
            )));
        }
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(log)
            .map_err(|error| {
                RuntimeError::new(format!(
                    "cannot open the step's log {}: {error}",
                    log.display()
                ))
            })?;
        let args = wrapper_args(container, "--wait", run, label);
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let started = Instant::now();
        // The log is a file the runtime's program writes straight into, as for a step it starts;
        // the wrapper's own refusals are not the step's output.
        let mut child = self
            .command(&args)
            .stdout(Stdio::from(file))
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| {
                RuntimeError::new(format!("cannot start `{}`: {error}", self.program))
            })?;
        let status = match wait(&mut child, timeout) {
            Ok(Some(status)) => status,
            // Ending the wait leaves the step running: the caller stops it.
            Ok(None) => {
                return Ok(StepExit {
                    code: None,
                    timed_out: true,
                    duration: started.elapsed(),
                    stop_error: None,
                });
            }
            Err(error) => {
                return Err(RuntimeError::new(format!(
                    "cannot wait for `{}`: {error}",
                    self.program
                )));
            }
        };
        match status.code() {
            Some(0) => {}
            Some(3) => {
                return Err(RuntimeError::new(format!(
                    "step `{label}` and its output are gone from the container `{container}`"
                )));
            }
            _ => {
                return Err(RuntimeError::new(format!(
                    "{} exited with {status}",
                    self.describe(&args)
                )));
            }
        }
        // Only the wrapper writes the code, and only for a step that ended in time: none is a step
        // killed by a signal, or one that ended past its timeout.
        let code = self.read_kept(container, run)?.get(label).copied();
        Ok(StepExit {
            code,
            timed_out: false,
            duration: started.elapsed(),
            stop_error: None,
        })
    }

    /// Whether the image `image` carries [`STEP_EXITS_LABEL`].
    ///
    /// # Errors
    /// A [`RuntimeError`] when the runtime does not answer, or has no such image.
    pub(super) fn image_has_step_wrapper(&self, image: &str) -> Result<bool, RuntimeError> {
        let format = format!("{{{{index .Config.Labels `{STEP_EXITS_LABEL}`}}}}");
        let out = self.run(&["image", "inspect", "--format", &format, image])?;
        Ok(out.trim() == "1")
    }

    /// Whether this runtime runs steps through the step wrapper at all: Docker only. Podman gives
    /// a capability added with `--cap-add` to a container's user that is not root, where Docker
    /// keeps it in the bounding set alone, so on Podman a machine gets none and keeps no codes.
    pub(super) fn wraps_steps(&self) -> bool {
        self.kind == "docker"
    }
    /// Docker and Podman keep no exit code of an `exec` once the host's process that waited for
    /// it is gone, and a restart of the container forgets its `exec`s, so the step wrapper keeps
    /// each step's code in the container's own layer ([`STEP_EXITS`], #3262), and this reads its
    /// file for the run with `cp`, which a stopped container answers too. A container that cannot
    /// keep codes ([`Self::step_wrapping`]), or a run with no file yet, kept none.
    pub(super) fn read_kept(
        &self,
        container: &str,
        run: &str,
    ) -> Result<BTreeMap<String, i32>, RuntimeError> {
        // The container must still be there to say so, whatever it kept.
        if self.step_wrapping(container)?.is_none() || !valid_run_id(run) {
            return Ok(BTreeMap::new());
        }
        let from = format!("{container}:{STEP_EXITS}/{run}");
        let args = ["cp", from.as_str(), "-"];
        let (status, stdout, stderr) = self.capture_bytes(&args, self.timeout)?;
        if !status.success() {
            let stderr = String::from_utf8_lossy(&stderr);
            let error = self.failed(&args, status, &stderr);
            // Docker's "Could not find the file": no step of the run has ended with a code.
            if !error.is_missing()
                && stderr
                    .to_ascii_lowercase()
                    .contains("could not find the file")
            {
                return Ok(BTreeMap::new());
            }
            return Err(error);
        }
        // A file the host cannot read keeps nothing it can trust: the run is lost, not retried.
        Ok(crate::outputs::untar_small(&stdout)
            .map(|text| parse_kept(&String::from_utf8_lossy(&text)))
            .unwrap_or_default())
    }
}

/// How [`CliRuntime::step_wrapping`] runs a step through the wrapper.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Wrapping {
    /// The container's user, as the runtime wrote it.
    pub(super) user: String,
    /// The container's working directory, where a step that names none runs.
    pub(super) workdir: String,
}

/// What [`CliRuntime::step_wrapping`] reads from `container inspect`'s answer
/// (`<label>|<user>|<capabilities as JSON>|<working directory>`), or `None`.
pub(super) fn wrapping(out: &str) -> Option<Wrapping> {
    let mut parts = out.trim().splitn(4, '|');
    let label = parts.next()?.trim();
    let user = parts.next()?.trim();
    let caps: Vec<String> = serde_json::from_str::<Option<Vec<String>>>(parts.next()?.trim())
        .ok()
        .flatten()
        .unwrap_or_default();
    let workdir = parts.next().map_or("", str::trim);
    let kept = |cap: &str| {
        caps.iter().any(|have| {
            let have = have.to_ascii_uppercase();
            have == cap || have.strip_prefix("CAP_") == Some(cap)
        })
    };
    // Root by name or by number in any spelling (`0`, `00`). A name the image maps to 0 is
    // refused by the wrapper itself before the step runs.
    let who = user.split(':').next().unwrap_or("");
    let root = who.is_empty()
        || who == "root"
        || (who.bytes().all(|b| b.is_ascii_digit())
            && who.parse::<u64>().map_or(true, |id| id == 0));
    (label == "1"
        && !root
        && STEP_CAPABILITIES.iter().all(|cap| kept(cap))
        && !user.contains(char::is_whitespace))
    .then(|| Wrapping {
        user: user.to_owned(),
        workdir: if workdir.starts_with('/') {
            workdir.to_owned()
        } else {
            "/".to_owned()
        },
    })
}

/// Whether `run` can name a file of [`STEP_EXITS`]: the step wrapper refuses any other.
pub(super) fn valid_run_id(run: &str) -> bool {
    let mut chars = run.chars();
    run.len() <= 128
        && chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// The codes in a run's file of [`STEP_EXITS`], by label: the last line for a label wins, and a
/// line the host cannot read is skipped.
pub(super) fn parse_kept(text: &str) -> BTreeMap<String, i32> {
    text.lines()
        .filter_map(|line| {
            let (label, code) = line.split_once('\t')?;
            Some((label.to_owned(), code.trim().parse().ok()?))
        })
        .filter(|(label, _): &(String, i32)| !label.is_empty())
        .collect()
}

/// The runtime's arguments that run the wrapper's `mode` (`--alive` or `--wait`) for the step
/// `label` of `run` in `container`: as root, in `/`, with none of the steps' variables.
fn wrapper_args(container: &str, mode: &str, run: &str, label: &str) -> Vec<String> {
    [
        "exec",
        "--workdir",
        "/",
        "--user",
        "0:0",
        "--env",
        "NODE_OPTIONS=",
        container,
        NODE,
        STEP,
        mode,
        run,
        label,
    ]
    .into_iter()
    .map(str::to_owned)
    .collect()
}

/// What `--alive` prints of a step that still runs.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Alive {
    elapsed_ms: u64,
    proxy: Option<String>,
}

/// The step `--alive` describes, or `None` for an answer the host cannot read. The proxy's port
/// is the one in `http://127.0.0.1:<port>`, as the host gave it ([`crate::network::host_env`]).
pub(super) fn parse_alive(out: &str) -> Option<RunningStep> {
    let alive: Alive = serde_json::from_str::<Option<Alive>>(out.trim()).ok()??;
    let proxy_port = match alive.proxy.as_deref() {
        None => None,
        Some(url) => Some(url.strip_prefix("http://127.0.0.1:")?.parse().ok()?),
    };
    Some(RunningStep {
        elapsed: Duration::from_millis(alive.elapsed_ms),
        proxy_port,
    })
}
