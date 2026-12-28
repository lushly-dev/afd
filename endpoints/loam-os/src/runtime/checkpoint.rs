//! Checkpoint volume operations on [`CliRuntime`] (M2 step 2, #4874): XFS reflink copy
//! (`cp -a --reflink=always`) between ordinary Docker local volumes, as chosen by M2 step 1
//! (#4873). On Podman, every checkpoint call answers that the runtime keeps no checkpoint.

use std::collections::BTreeMap;
use std::time::Duration;

use super::{
    CliRuntime, HOST_LABEL, LABEL, MADE_BY_LABEL, Runtime, RuntimeError, checkpoint_helper_name,
    owned_by,
};

/// The least time a checkpoint copy or clone helper container gets.
const CHECKPOINT_TIMEOUT: Duration = Duration::from_secs(300);

/// Capabilities granted back to the root checkpoint helper container (`--user 0:0` after
/// `--cap-drop ALL`) so `cp -a --reflink=always` and `chown`/`chmod --reference` can read
/// `agent`-owned `0700` directories and preserve ownership and modes on newly created Docker
/// volumes without running untrusted code.
const HELPER_CAPABILITIES: [&str; 3] = ["CHOWN", "DAC_OVERRIDE", "FOWNER"];

/// Helper script run under `/bin/bash -euo pipefail` inside a `--network none` root container to
/// copy each mount with `cp -a --reflink=always`, preserve each mount root's ownership and mode,
/// compute a deterministic tree metadata-manifest SHA-256 digest (relative path, type, size,
/// mode, mtime, symlink target — not a full byte-content hash), and report apparent byte sizes.
/// Each file is one NUL-ended entry, so sorting keeps its values together. A relative path never
/// holds `//`, so an entry reads in only one way.
/// Single-line so argument-recording stand-ins on Unix and Windows keep one call on one line.
const CREATE_SCRIPT: &str = "for m in \"$@\"; do /usr/bin/chown --reference=\"/loam-src/$m\" \"/loam-dst/$m\"; /usr/bin/chmod --reference=\"/loam-src/$m\" \"/loam-dst/$m\"; /usr/bin/cp -a --reflink=always \"/loam-src/$m/.\" \"/loam-dst/$m/\"; done; printf 'DIGEST='; LC_ALL=C /usr/bin/find /loam-dst -mindepth 2 -printf '%y/%s/%m/%T@/%P//%l\\0' | LC_ALL=C /usr/bin/sort -z | /usr/bin/sha256sum; for m in \"$@\"; do /usr/bin/du -sb \"/loam-dst/$m\"; done";

/// Helper script run under `/bin/bash -euo pipefail` inside a `--network none` root container to
/// clone each checkpoint mount into a new machine's private volume with `cp -a --reflink=always`,
/// preserving mount-root and entry ownership and modes.
const CLONE_SCRIPT: &str = "for m in \"$@\"; do /usr/bin/chown --reference=\"/loam-src/$m\" \"/loam-dst/$m\"; /usr/bin/chmod --reference=\"/loam-src/$m\" \"/loam-dst/$m\"; /usr/bin/cp -a --reflink=always \"/loam-src/$m/.\" \"/loam-dst/$m/\"; done";

/// One volume copied from `source` to `target` for mount `mount` (`work`, `build`, `downloads`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckpointMount {
    /// Mount name (`work`, `build`, `downloads`).
    pub mount: String,
    /// Existing source volume name on the runtime.
    pub source: String,
    /// New destination volume name to create on the runtime.
    pub target: String,
}

/// What [`Runtime::create_checkpoint`] needs to copy a stopped machine's volumes into a new
/// checkpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckpointSpec {
    /// The checkpoint's id (`c-…`), carried in [`LABEL`].
    pub checkpoint: String,
    /// The workspace's id (`h-…`), carried in [`HOST_LABEL`].
    pub host: String,
    /// The dispatch id of `checkpoint-create`, carried in [`MADE_BY_LABEL`] for crash cleanup.
    pub made_by: Option<String>,
    /// The pinned session image by digest (`<name>@sha256:<hex>`), used for the helper container.
    pub image: String,
    /// The mounts to reflink-copy from the machine's volumes into the checkpoint's volumes.
    pub mounts: Vec<CheckpointMount>,
}

/// What [`Runtime::clone_checkpoint`] needs to copy a checkpoint's volumes into a new machine's
/// private volumes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloneCheckpointSpec {
    /// The new machine's id (`m-…`), carried in [`LABEL`].
    pub machine: String,
    /// The workspace's id (`h-…`), carried in [`HOST_LABEL`].
    pub host: String,
    /// The dispatch id of `machine-create`, carried in [`MADE_BY_LABEL`] for crash cleanup.
    pub made_by: Option<String>,
    /// The pinned session image by digest (`<name>@sha256:<hex>`), used for the helper container.
    pub image: String,
    /// The mounts to reflink-copy from the checkpoint's volumes into the machine's private volumes.
    pub mounts: Vec<CheckpointMount>,
}

/// What [`Runtime::create_checkpoint`] returns once the checkpoint's volumes are copied.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckpointCreated {
    /// Tree metadata-manifest digest (`sha256:<64 lowercase hex>`, over relative path, type,
    /// size, mode, mtime, and symlink target; not a full byte-content hash).
    pub digest: String,
    /// Total apparent size of the checkpoint's volumes, in bytes.
    pub size_bytes: u64,
    /// Apparent size of each checkpoint mount (`work`, `build`, `downloads`), in bytes.
    pub mount_bytes: BTreeMap<String, u64>,
}

fn valid_mount_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Parse the helper container's standard output from [`CREATE_SCRIPT`].
pub(super) fn parse_checkpoint_output(
    out: &str,
    expected_mounts: usize,
) -> Result<CheckpointCreated, RuntimeError> {
    let mut digest: Option<String> = None;
    let mut total_bytes: u64 = 0;
    let mut mount_bytes = BTreeMap::new();
    let mut size_lines: usize = 0;
    for raw in out.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("DIGEST=") {
            let hex = rest.split_whitespace().next().unwrap_or("");
            if hex.len() == 64
                && hex
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            {
                digest = Some(format!("sha256:{hex}"));
            } else {
                return Err(RuntimeError::new(format!(
                    "checkpoint helper printed a malformed digest: `{line}`"
                )));
            }
            continue;
        }
        let Some((bytes_text, path)) = line
            .split_once('\t')
            .or_else(|| line.split_once(' '))
            .map(|(a, b)| (a.trim(), b.trim()))
        else {
            return Err(RuntimeError::new(format!(
                "checkpoint helper printed an unexpected line: `{line}`"
            )));
        };
        let Some(mount) = path
            .strip_prefix("/loam-dst/")
            .filter(|m| valid_mount_name(m))
        else {
            return Err(RuntimeError::new(format!(
                "checkpoint helper printed an unexpected size path: `{line}`"
            )));
        };
        let bytes = bytes_text.parse::<u64>().map_err(|_| {
            RuntimeError::new(format!(
                "checkpoint helper printed an unreadable size: `{line}`"
            ))
        })?;
        if mount_bytes.insert(mount.to_owned(), bytes).is_some() {
            return Err(RuntimeError::new(format!(
                "checkpoint helper printed duplicate size for mount `{mount}`"
            )));
        }
        total_bytes = total_bytes.saturating_add(bytes);
        size_lines += 1;
    }
    let digest = digest.ok_or_else(|| {
        RuntimeError::new("checkpoint helper finished without printing a checkpoint digest")
    })?;
    if size_lines < expected_mounts {
        return Err(RuntimeError::new(format!(
            "checkpoint helper reported sizes for {size_lines} of {expected_mounts} mount(s)"
        )));
    }
    Ok(CheckpointCreated {
        digest,
        size_bytes: total_bytes,
        mount_bytes,
    })
}

impl CliRuntime {
    pub(super) fn supports_checkpoints_impl(&self) -> bool {
        self.kind == "docker"
    }

    fn checkpoints_unsupported(&self) -> RuntimeError {
        RuntimeError::unsupported(format!(
            "the {} runtime keeps no checkpoint (Loam OS checkpoints require Docker)",
            self.kind
        ))
    }

    fn verify_volume_owner(&self, volume: &str, host: &str) -> Result<(), RuntimeError> {
        let format = format!("{{{{index .Labels `{HOST_LABEL}`}}}}");
        let out = self.run(&["volume", "inspect", "--format", &format, volume])?;
        if owned_by(&out, host) {
            Ok(())
        } else {
            Err(RuntimeError::foreign(format!(
                "volume `{volume}` is not this workspace's"
            )))
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn run_reflink_helper(
        &self,
        container: &str,
        label_value: &str,
        host: &str,
        made_by: Option<&str>,
        image: &str,
        mounts: &[CheckpointMount],
        script: &str,
    ) -> Result<String, RuntimeError> {
        if mounts.is_empty() {
            return Err(RuntimeError::new("a checkpoint copy names no mounts"));
        }
        for mount in mounts {
            if !valid_mount_name(&mount.mount) {
                return Err(RuntimeError::new(format!(
                    "invalid checkpoint mount name `{}`",
                    mount.mount
                )));
            }
        }
        let label = format!("{LABEL}={label_value}");
        let owner = format!("{HOST_LABEL}={host}");
        let made = made_by.map(|dispatch| format!("{MADE_BY_LABEL}={dispatch}"));
        let mount_args: Vec<String> = mounts
            .iter()
            .flat_map(|mount| {
                [
                    format!(
                        "type=volume,source={},target=/loam-src/{},readonly",
                        mount.source, mount.mount
                    ),
                    format!(
                        "type=volume,source={},target=/loam-dst/{}",
                        mount.target, mount.mount
                    ),
                ]
            })
            .collect();
        let mut args: Vec<&str> = vec![
            "create",
            "--name",
            container,
            "--label",
            &label,
            "--label",
            &owner,
            "--network",
            "none",
            "--ulimit",
            "core=0",
            "--user",
            "0:0",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            "--pull",
            "never",
        ];
        for cap in HELPER_CAPABILITIES {
            args.extend(["--cap-add", cap]);
        }
        if let Some(made) = &made {
            args.extend(["--label", made]);
        }
        for mount_arg in &mount_args {
            args.extend(["--mount", mount_arg]);
        }
        args.extend([
            "--entrypoint",
            "/bin/bash",
            image,
            "-euo",
            "pipefail",
            "-c",
            script,
            "--",
        ]);
        for mount in mounts {
            args.push(&mount.mount);
        }
        let created = self.run(&args)?;
        let id = created.trim().to_owned();
        if id.is_empty() || id.contains(char::is_whitespace) {
            return Err(RuntimeError::new(format!(
                "`{} create` did not answer the container's id for `{container}`",
                self.program
            )));
        }
        // Verify every mounted volume belongs to this workspace while the stopped container holds
        // them, matching `create_container`'s invariant: only return `is_foreign()` once the
        // unstarted helper container is confirmed removed.
        for mount in mounts {
            for volume in [&mount.source, &mount.target] {
                if let Err(error) = self.verify_volume_owner(volume, host) {
                    let foreign = error.is_foreign();
                    return Err(match self.run(&["rm", "--force", &id]) {
                        Ok(_) if foreign => RuntimeError::foreign(format!(
                            "{}, so the helper container that would mount it was removed unstarted",
                            error.message
                        )),
                        Ok(_) => RuntimeError::new(format!(
                            "{}, so the helper container that would mount it was removed unstarted",
                            error.message
                        )),
                        Err(left) => RuntimeError::new(format!(
                            "{}, and the helper container that would mount it, made unstarted, could not be removed: {}",
                            error.message, left.message
                        )),
                    });
                }
            }
        }
        let output = self.run_for(
            &["start", "--attach", &id],
            self.timeout.max(CHECKPOINT_TIMEOUT),
        );
        let _ = self.remove(&["rm", "--force", &id]);
        output
    }

    fn rollback_volumes(&self, volumes: &[&str], host: &str, error: RuntimeError) -> RuntimeError {
        let mut left = Vec::new();
        for volume in volumes {
            if let Err(rm_err) = self.remove_volume(volume, host)
                && !rm_err.is_foreign()
            {
                left.push(format!("{volume}: {}", rm_err.message));
            }
        }
        if error.is_foreign() && !left.is_empty() {
            RuntimeError::new(format!(
                "{}, and created volumes could not be removed: {}",
                error.message,
                left.join("; ")
            ))
        } else {
            error
        }
    }

    pub(super) fn create_checkpoint_impl(
        &self,
        spec: &CheckpointSpec,
    ) -> Result<CheckpointCreated, RuntimeError> {
        if !self.supports_checkpoints_impl() {
            return Err(self.checkpoints_unsupported());
        }
        if spec.mounts.is_empty() {
            return Err(RuntimeError::new("a checkpoint names no mounts"));
        }
        for mount in &spec.mounts {
            self.verify_volume_owner(&mount.source, &spec.host)?;
        }
        let mut created_targets: Vec<&str> = Vec::with_capacity(spec.mounts.len());
        for mount in &spec.mounts {
            if let Err(error) = self.create_volume(
                &mount.target,
                &spec.checkpoint,
                &spec.host,
                spec.made_by.as_deref(),
            ) {
                return Err(self.rollback_volumes(&created_targets, &spec.host, error));
            }
            created_targets.push(&mount.target);
        }
        let helper = checkpoint_helper_name("create", &spec.checkpoint);
        let result = self
            .run_reflink_helper(
                &helper,
                &spec.checkpoint,
                &spec.host,
                spec.made_by.as_deref(),
                &spec.image,
                &spec.mounts,
                CREATE_SCRIPT,
            )
            .and_then(|out| parse_checkpoint_output(&out, spec.mounts.len()));
        result.map_err(|error| self.rollback_volumes(&created_targets, &spec.host, error))
    }

    pub(super) fn clone_checkpoint_impl(
        &self,
        spec: &CloneCheckpointSpec,
    ) -> Result<(), RuntimeError> {
        if !self.supports_checkpoints_impl() {
            return Err(self.checkpoints_unsupported());
        }
        if spec.mounts.is_empty() {
            return Err(RuntimeError::new("a checkpoint clone names no mounts"));
        }
        for mount in &spec.mounts {
            self.verify_volume_owner(&mount.source, &spec.host)?;
        }
        let mut created_targets: Vec<&str> = Vec::with_capacity(spec.mounts.len());
        for mount in &spec.mounts {
            if let Err(error) = self.create_volume(
                &mount.target,
                &spec.machine,
                &spec.host,
                spec.made_by.as_deref(),
            ) {
                return Err(self.rollback_volumes(&created_targets, &spec.host, error));
            }
            created_targets.push(&mount.target);
        }
        let helper = checkpoint_helper_name("clone", &spec.machine);
        let result = self
            .run_reflink_helper(
                &helper,
                &spec.machine,
                &spec.host,
                spec.made_by.as_deref(),
                &spec.image,
                &spec.mounts,
                CLONE_SCRIPT,
            )
            .map(drop);
        result.map_err(|error| self.rollback_volumes(&created_targets, &spec.host, error))
    }

    pub(super) fn remove_checkpoint_impl(
        &self,
        volumes: &[String],
        host: &str,
    ) -> Result<bool, RuntimeError> {
        if !self.supports_checkpoints_impl() {
            return Err(self.checkpoints_unsupported());
        }
        let mut removed = false;
        let mut first_error: Option<RuntimeError> = None;
        for volume in volumes {
            match self.remove_volume(volume, host) {
                Ok(true) => removed = true,
                Ok(false) => {}
                Err(error) => {
                    if first_error.is_none() {
                        first_error = Some(error);
                    }
                }
            }
        }
        match first_error {
            Some(error) => Err(error),
            None => Ok(removed),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::tests::{script, spawning};

    #[test]
    fn parse_checkpoint_output_reads_digest_and_sums_mount_sizes() {
        let hex = "a".repeat(64);
        let out = format!(
            "DIGEST={hex}  -\n1024\t/loam-dst/work\n2048\t/loam-dst/build\n512\t/loam-dst/downloads\n"
        );
        let parsed = parse_checkpoint_output(&out, 3).unwrap();
        assert_eq!(parsed.digest, format!("sha256:{hex}"));
        assert_eq!(parsed.size_bytes, 3584);
        assert_eq!(
            parsed.mount_bytes,
            BTreeMap::from([
                ("work".to_owned(), 1024),
                ("build".to_owned(), 2048),
                ("downloads".to_owned(), 512),
            ])
        );
    }

    #[test]
    fn parse_checkpoint_output_rejects_missing_or_malformed_lines() {
        let hex = "b".repeat(64);
        assert!(parse_checkpoint_output("1024\t/loam-dst/work\n", 1).is_err());
        assert!(parse_checkpoint_output("DIGEST=short  -\n1024\t/loam-dst/work\n", 1).is_err());
        assert!(parse_checkpoint_output(&format!("DIGEST={hex}  -\n"), 1).is_err());
        assert!(
            parse_checkpoint_output(&format!("DIGEST={hex}  -\n1024\t/other/work\n"), 1).is_err()
        );
        // Duplicate mount names must be rejected rather than double-counting `size_bytes`.
        assert!(
            parse_checkpoint_output(
                &format!("DIGEST={hex}  -\n1024\t/loam-dst/work\n2048\t/loam-dst/work\n"),
                2
            )
            .is_err()
        );
    }

    /// Runs the digest command taken from [`CREATE_SCRIPT`] over a temporary tree holding `work/a`
    /// and `work/b`, each given as its size, mode and modification time in Unix seconds.
    #[cfg(target_os = "linux")]
    fn script_digest_of_tree(a: (u64, u32, u64), b: (u64, u32, u64)) -> String {
        use std::os::unix::fs::PermissionsExt;
        use std::time::SystemTime;

        let command = CREATE_SCRIPT
            .split_once("printf 'DIGEST='; ")
            .and_then(|(_, rest)| rest.split_once("; "))
            .map(|(command, _)| command)
            .unwrap();
        assert!(command.contains("/loam-dst "), "{command}");

        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir(root.path().join("work")).unwrap();
        for (name, (size, mode, modified)) in [("a", a), ("b", b)] {
            let file = std::fs::File::create(root.path().join("work").join(name)).unwrap();
            file.set_len(size).unwrap();
            file.set_permissions(std::fs::Permissions::from_mode(mode))
                .unwrap();
            file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(modified))
                .unwrap();
        }
        let output = std::process::Command::new("/bin/bash")
            .args(["-euo", "pipefail", "-c"])
            .arg(command.replace("/loam-dst ", "\"$1\" "))
            .arg("bash")
            .arg(root.path())
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        String::from_utf8(output.stdout).unwrap()
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn checkpoint_digest_distinguishes_swapped_file_metadata() {
        let small = (10, 0o600, 1_700_000_000);
        let large = (20, 0o644, 1_800_000_000);
        let digest = script_digest_of_tree(small, large);
        assert_eq!(digest, script_digest_of_tree(small, large));
        assert_ne!(digest, script_digest_of_tree(large, small));
    }

    fn sample_mounts() -> Vec<CheckpointMount> {
        vec![
            CheckpointMount {
                mount: "work".to_owned(),
                source: "loam-os-m-1-work".to_owned(),
                target: "loam-os-cp-c-1-work".to_owned(),
            },
            CheckpointMount {
                mount: "build".to_owned(),
                source: "loam-os-m-1-build".to_owned(),
                target: "loam-os-cp-c-1-build".to_owned(),
            },
        ]
    }

    #[test]
    fn podman_answers_that_it_keeps_no_checkpoint_without_running_the_program() {
        let _spawning = spawning();
        let stub = script("exit 99", "exit /b 99");
        let podman = CliRuntime::new(
            "podman",
            stub.path.to_string_lossy(),
            Duration::from_secs(5),
        );
        assert!(!podman.supports_checkpoints());
        let create_err = podman
            .create_checkpoint(&CheckpointSpec {
                checkpoint: "c-1".to_owned(),
                host: "h-0000000000000001".to_owned(),
                made_by: Some("d-1".to_owned()),
                image: format!("session@sha256:{}", "a".repeat(64)),
                mounts: sample_mounts(),
            })
            .unwrap_err();
        assert!(create_err.is_unsupported(), "{create_err:?}");
        assert!(create_err.message.contains("podman"), "{create_err}");

        let clone_err = podman
            .clone_checkpoint(&CloneCheckpointSpec {
                machine: "m-2".to_owned(),
                host: "h-0000000000000001".to_owned(),
                made_by: None,
                image: format!("session@sha256:{}", "a".repeat(64)),
                mounts: sample_mounts(),
            })
            .unwrap_err();
        assert!(clone_err.is_unsupported(), "{clone_err:?}");

        let rm_err = podman
            .remove_checkpoint(&["loam-os-cp-c-1-work".to_owned()], "h-0000000000000001")
            .unwrap_err();
        assert!(rm_err.is_unsupported(), "{rm_err:?}");
        assert!(stub.calls().is_empty(), "{:?}", stub.calls());
    }

    #[test]
    fn cli_runtime_creates_clones_and_removes_checkpoints_via_reflink_helper() {
        let _spawning = spawning();
        let host = "h-0000000000000001";
        let hex = "c".repeat(64);
        let unix = format!(
            r#"case "$1 $2" in
  "volume inspect") echo "{host}" ;;
  "volume create") echo "$6" ;;
  "volume rm") echo "$3" ;;
  "create --name") echo "helper-cid-1" ;;
  "start --attach")
    printf 'DIGEST={hex}  -\n'
    printf '4000\t/loam-dst/work\n'
    printf '1000\t/loam-dst/build\n'
    ;;
  "rm --force") echo "$3" ;;
  *) echo "unexpected: $*" >&2; exit 2 ;;
esac"#
        );
        let windows = format!(
            r#"if "%1 %2"=="volume inspect" (echo {host}& exit /b 0)
if "%1 %2"=="volume create" (exit /b 0)
if "%1 %2"=="volume rm" (exit /b 0)
if "%1 %2"=="create --name" (echo helper-cid-1& exit /b 0)
if "%1 %2"=="start --attach" (
  echo DIGEST={hex}  -
  echo 4000 /loam-dst/work
  echo 1000 /loam-dst/build
  exit /b 0
)
if "%1 %2"=="rm --force" (exit /b 0)
exit /b 2"#
        );
        let stub = script(&unix, &windows);
        let docker = CliRuntime::new(
            "docker",
            stub.path.to_string_lossy(),
            Duration::from_secs(5),
        );
        assert!(docker.supports_checkpoints());
        let created = docker
            .create_checkpoint(&CheckpointSpec {
                checkpoint: "c-1".to_owned(),
                host: host.to_owned(),
                made_by: Some("d-1".to_owned()),
                image: format!("session@sha256:{}", "a".repeat(64)),
                mounts: sample_mounts(),
            })
            .unwrap();
        assert_eq!(created.digest, format!("sha256:{hex}"));
        assert_eq!(created.size_bytes, 5000);

        docker
            .clone_checkpoint(&CloneCheckpointSpec {
                machine: "m-2".to_owned(),
                host: host.to_owned(),
                made_by: Some("d-2".to_owned()),
                image: format!("session@sha256:{}", "a".repeat(64)),
                mounts: vec![CheckpointMount {
                    mount: "work".to_owned(),
                    source: "loam-os-cp-c-1-work".to_owned(),
                    target: "loam-os-m-2-work".to_owned(),
                }],
            })
            .unwrap();

        assert!(
            docker
                .remove_checkpoint(
                    &[
                        "loam-os-cp-c-1-work".to_owned(),
                        "loam-os-cp-c-1-build".to_owned()
                    ],
                    host
                )
                .unwrap()
        );

        let calls = stub.calls();
        assert!(
            calls
                .iter()
                .any(|call| call.contains("create --name loam-os-cp-create-c-1")
                    && call.contains("--network none")
                    && call.contains("--user 0:0")
                    && call.contains("--cap-drop ALL")
                    && call.contains("--cap-add CHOWN")
                    && call.contains("--cap-add DAC_OVERRIDE")
                    && call.contains("--cap-add FOWNER")
                    && call.contains("--entrypoint /bin/bash")
                    && call.contains("-euo pipefail -c")
                    && call.contains("chown --reference=")
                    && call.contains("chmod --reference=")
                    && call.contains(
                        "type=volume,source=loam-os-m-1-work,target=/loam-src/work,readonly"
                    )
                    && call
                        .contains("type=volume,source=loam-os-cp-c-1-work,target=/loam-dst/work")
                    && call.contains("--reflink=always")),
            "{calls:#?}"
        );
        assert!(
            calls.iter().any(|call| call == "rm --force helper-cid-1"),
            "{calls:#?}"
        );
        assert!(
            calls
                .iter()
                .any(|call| call == "volume rm loam-os-cp-c-1-work"),
            "{calls:#?}"
        );
    }

    #[test]
    fn cli_runtime_rolls_back_checkpoint_volumes_when_reflink_copy_fails() {
        let _spawning = spawning();
        let host = "h-0000000000000001";
        let unix = format!(
            r#"case "$1 $2" in
  "volume inspect") echo "{host}" ;;
  "volume create") echo ok ;;
  "volume rm") echo ok ;;
  "create --name") echo "helper-cid-fail" ;;
  "start --attach") echo "cp: failed to clone: Operation not supported" >&2; exit 1 ;;
  "rm --force") echo ok ;;
  *) exit 2 ;;
esac"#
        );
        let windows = format!(
            r#"if "%1 %2"=="volume inspect" (echo {host}& exit /b 0)
if "%1 %2"=="volume create" (exit /b 0)
if "%1 %2"=="volume rm" (exit /b 0)
if "%1 %2"=="create --name" (echo helper-cid-fail& exit /b 0)
if "%1 %2"=="start --attach" (echo cp: failed to clone: Operation not supported 1>&2& exit /b 1)
if "%1 %2"=="rm --force" (exit /b 0)
exit /b 2"#
        );
        let stub = script(&unix, &windows);
        let docker = CliRuntime::new(
            "docker",
            stub.path.to_string_lossy(),
            Duration::from_secs(5),
        );
        let err = docker
            .create_checkpoint(&CheckpointSpec {
                checkpoint: "c-fail".to_owned(),
                host: host.to_owned(),
                made_by: None,
                image: format!("session@sha256:{}", "a".repeat(64)),
                mounts: sample_mounts(),
            })
            .unwrap_err();
        assert!(err.message.contains("Operation not supported"), "{err}");
        let calls = stub.calls();
        assert!(
            calls
                .iter()
                .any(|call| call == "rm --force helper-cid-fail"),
            "{calls:#?}"
        );
        assert!(
            calls
                .iter()
                .any(|call| call == "volume rm loam-os-cp-c-1-work"),
            "{calls:#?}"
        );
        assert!(
            calls
                .iter()
                .any(|call| call == "volume rm loam-os-cp-c-1-build"),
            "{calls:#?}"
        );
    }

    #[test]
    fn a_foreign_volume_with_a_failed_helper_removal_is_not_reported_as_foreign() {
        let _spawning = spawning();
        let host = "h-0000000000000001";
        let counter_dir = tempfile::tempdir().unwrap();
        let count_file = counter_dir.path().join("inspects");
        let count_path = count_file.to_string_lossy().into_owned();
        let unix = format!(
            r#"case "$1 $2" in
  "volume inspect")
    n=$(cat "{count_path}" 2>/dev/null || echo 0)
    n=$((n + 1))
    echo "$n" > "{count_path}"
    if [ "$n" -le 2 ]; then echo "{host}"; else echo "h-ffffffffffffffff"; fi
    ;;
  "volume create") echo ok ;;
  "volume rm") echo ok ;;
  "create --name") echo "helper-cid-stuck" ;;
  "rm --force") echo "Error: daemon busy" >&2; exit 1 ;;
  *) exit 2 ;;
esac"#
        );
        let windows = format!(
            r#"if "%1 %2"=="volume inspect" (
  if not exist "{count_path}.1" (echo 1 > "{count_path}.1"& echo {host}& exit /b 0)
  if not exist "{count_path}.2" (echo 2 > "{count_path}.2"& echo {host}& exit /b 0)
  echo h-ffffffffffffffff& exit /b 0
)
if "%1 %2"=="volume create" (exit /b 0)
if "%1 %2"=="volume rm" (exit /b 0)
if "%1 %2"=="create --name" (echo helper-cid-stuck& exit /b 0)
if "%1 %2"=="rm --force" (echo Error: daemon busy 1>&2& exit /b 1)
exit /b 2"#
        );
        let stub = script(&unix, &windows);
        let docker = CliRuntime::new(
            "docker",
            stub.path.to_string_lossy(),
            Duration::from_secs(5),
        );
        let err = docker
            .create_checkpoint(&CheckpointSpec {
                checkpoint: "c-foreign".to_owned(),
                host: host.to_owned(),
                made_by: None,
                image: format!("session@sha256:{}", "a".repeat(64)),
                mounts: vec![CheckpointMount {
                    mount: "work".to_owned(),
                    source: "loam-os-m-1-work".to_owned(),
                    target: "loam-os-cp-c-foreign-work".to_owned(),
                }],
            })
            .unwrap_err();
        assert!(
            !err.is_foreign(),
            "cleanup failed, must not claim foreign: {err:?}"
        );
        assert!(err.message.contains("could not be removed"), "{err}");
    }

    #[test]
    fn a_foreign_second_volume_with_a_failed_rollback_is_not_reported_as_foreign() {
        let _spawning = spawning();
        let host = "h-0000000000000001";
        let unix = format!(
            r#"case "$1 $2" in
  "volume inspect")
    if [ "$5" = "loam-os-cp-c-1-build" ]; then echo "h-ffffffffffffffff"; else echo "{host}"; fi
    ;;
  "volume create") echo ok ;;
  "volume rm") echo "Error: volume in use" >&2; exit 1 ;;
  *) exit 2 ;;
esac"#
        );
        let windows = format!(
            r#"if "%1 %2"=="volume inspect" (
  if "%5"=="loam-os-cp-c-1-build" (echo h-ffffffffffffffff& exit /b 0)
  echo {host}& exit /b 0
)
if "%1 %2"=="volume create" (exit /b 0)
if "%1 %2"=="volume rm" (echo Error: volume in use 1>&2& exit /b 1)
exit /b 2"#
        );
        let stub = script(&unix, &windows);
        let docker = CliRuntime::new(
            "docker",
            stub.path.to_string_lossy(),
            Duration::from_secs(5),
        );
        let err = docker
            .create_checkpoint(&CheckpointSpec {
                checkpoint: "c-1".to_owned(),
                host: host.to_owned(),
                made_by: None,
                image: format!("session@sha256:{}", "a".repeat(64)),
                mounts: sample_mounts(),
            })
            .unwrap_err();
        assert!(
            !err.is_foreign(),
            "rollback of mount 0 failed, must not claim foreign: {err:?}"
        );
        assert!(
            err.message.contains("created volumes could not be removed"),
            "{err}"
        );
    }
}
