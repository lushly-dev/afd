//! The step wrapper (#3262): what the host runs a step through so its exit code is kept in the
//! machine, where the step cannot write it, and how it reads those codes back after a restart.

use std::collections::BTreeMap;

use super::{CliRuntime, RuntimeError, STEP_EXITS_LABEL};

/// The step wrapper in the session image (`image/step.mjs`, #3262), by its path, where only root
/// writes. The host starts it as root; it runs the step as the machine's user and keeps the
/// step's exit code in [`STEP_EXITS`], which only root can use, so a step cannot write one.
pub const STEP: &str = "/usr/local/lib/loam-os/step.mjs";

/// Where the step wrapper keeps the codes: one file per run, a line `<label>\t<code>` for each step
/// that exited with a code. In the container's own layer, so a restart keeps it and only
/// replacing the container removes it.
pub const STEP_EXITS: &str = "/var/lib/loam-os/exits";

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
