//! What the host measures of a machine through the runtime (M1 step 5, #2917): the disk its
//! objects use, the runtime's data disk, its memory control group and its processes, and the trim
//! that gives freed blocks back to the host's own disk.
//!
//! The runtime enforces no disk limit: Docker accepted `--storage-opt size=1G` and a container
//! wrote 1.5 GB past it (the M1 plan's "What M0 measured"). So the host measures each machine
//! itself, its volumes and its container's writable layer, where they are written:
//!
//! - **Colima** ([`Vm::Colima`]): inside its virtual machine, as root through `sudo`: `du` of each
//!   volume's directory under `/var/lib/docker/volumes` and `df` of `/var/lib/docker`. The disk
//!   file on the host's computer grows as the machine writes and shrinks only after `fstrim`,
//!   so it is never what is counted; [`trim`] runs `fstrim` there.
//! - **Plain Docker** (no virtual machine to reach): the engine's own measure of each volume
//!   (`system df --verbose`) and `df` of the machine's `work` mount, run in the machine by its
//!   path in the image. A runtime with no virtual machine has no disk file to trim.
//!
//! Both read the writable layer from the engine (`container inspect --size`), which measures it
//! where it is written. No measure counts what a branch can hide: `du` runs as root in the
//! virtual machine and the engine as root, never as the machine's user, whose files a branch can
//! make unreadable to it.
//!
//! `colima ssh` hands its arguments to a shell in the virtual machine. Every argument the host
//! passes there is its own: a fixed path and volume names it made (`loam-os-…`), never a caller's
//! value.

use super::{
    CliRuntime, DISK_TIMEOUT, DiskUsage, HOST_PATH, MachineDisk, Memory, Process, RuntimeError, Vm,
    parse_disk, parse_size,
};

/// Where the engine keeps its data inside Colima's virtual machine: one file system for every
/// container and volume (STATUS, "Disk limits and which disk").
pub(crate) const DOCKER_ROOT: &str = "/var/lib/docker";

/// `df` in the session image, by its path, as [`super::STAT`] is.
pub(crate) const DF: &str = "/usr/bin/df";

/// `cat` in the session image, by its path.
pub(crate) const CAT: &str = "/usr/bin/cat";

/// The control group files a machine's memory is read from, as the container sees its own group
/// (cgroup v2 with a private cgroup namespace, Docker's default).
const MEMORY_EVENTS: &str = "/sys/fs/cgroup/memory.events";
const MEMORY_STAT: &str = "/sys/fs/cgroup/memory.stat";
const MEMORY_PEAK: &str = "/sys/fs/cgroup/memory.peak";

/// The processes of an idle machine: the runtime's `--init` and the `sleep` it waits in.
const IDLE: [&str; 2] = [
    "/sbin/docker-init -- /usr/bin/sleep infinity",
    "/usr/bin/sleep infinity",
];

fn unreadable(what: &str, out: &str) -> RuntimeError {
    let shown: String = out.trim().chars().take(200).collect();
    RuntimeError::new(format!(
        "{what} gave an answer the host cannot read: {shown}"
    ))
}

impl CliRuntime {
    /// Exercise the same mandatory reflink as the volume helper, without touching a volume.
    #[cfg(target_os = "linux")]
    pub(crate) fn probe_reflink(&self, path: &str) -> Result<(), String> {
        let dir = tempfile::tempdir_in(path).map_err(|error| error.to_string())?;
        let source = dir.path().join("source");
        let copy = dir.path().join("copy");
        std::fs::write(&source, b"loamos").map_err(|error| error.to_string())?;
        self.run(&[
            "--reflink=always",
            "--",
            &source.to_string_lossy(),
            &copy.to_string_lossy(),
        ])
        .map_err(|error| error.message)?;
        dir.close().map_err(|error| error.to_string())
    }

    pub(crate) fn with_checkpoint_storage(mut self, config: &crate::config::Config) -> Self {
        // Removing the last build recipe does not release existing reflinks.
        if cfg!(target_os = "linux") && (config.checkpoints.path.is_some() || self.kind == "docker")
        {
            self.host_df = Some((config.checkpoints.path.clone(), DF.to_owned()));
        }
        self
    }

    /// `colima ssh --profile <profile> -- <args>`, bounded by `timeout`.
    fn in_vm(&self, args: &[&str], timeout: std::time::Duration) -> Result<String, RuntimeError> {
        let Some(Vm::Colima { program, profile }) = &self.vm else {
            return Err(RuntimeError::new("the runtime has no virtual machine"));
        };
        let mut full: Vec<&str> = vec!["ssh", "--profile", profile, "--"];
        full.extend(args);
        let vm = Self::new(&self.kind, program, timeout);
        vm.run_for(&full, timeout)
    }

    /// The writable layer of `container`, as the engine measures it.
    fn writable_layer(&self, container: &str) -> Result<u64, RuntimeError> {
        let out = self.run_for(
            &[
                "container",
                "inspect",
                "--size",
                "--format",
                "{{.SizeRw}}",
                container,
            ],
            self.timeout.max(DISK_TIMEOUT),
        )?;
        out.trim()
            .parse()
            .map_err(|_| unreadable("`container inspect --size`", &out))
    }
}

/// `df -B1 --output=used,avail <path>`: the used and available bytes of the file system holding
/// `path`.
pub(crate) fn parse_df(out: &str) -> Option<(u64, u64)> {
    // A header line, then one line of two numbers.
    let line = out
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .nth(1)?;
    let mut numbers = line.split_whitespace().map(str::parse::<u64>);
    let used = numbers.next()?.ok()?;
    let available = numbers.next()?.ok()?;
    Some((used, available))
}

/// `du -sxb <paths>`: one `<bytes>\t<path>` line for each path it could measure.
pub(crate) fn parse_du(out: &str) -> Vec<(String, u64)> {
    out.lines()
        .filter_map(|line| {
            let (bytes, path) = line.split_once(char::is_whitespace)?;
            Some((path.trim().to_owned(), bytes.trim().parse().ok()?))
        })
        .collect()
}

/// `system df --format json` (not verbose): one JSON object for each kind of object, whose
/// `Size`s add up to what the engine holds. One document a line, or one array. A negative size
/// is the engine saying it did not size that kind (Docker 29.10 answers `-1B` for `Containers`
/// while one runs, #4447): the kind is returned by its `Type`, left out of the total, rather
/// than failing the whole reading.
pub(crate) fn parse_system_df(out: &str) -> Result<(u64, Vec<String>), String> {
    let trimmed = out.trim();
    let rows: Vec<serde_json::Value> = if trimmed.starts_with('[') {
        serde_json::from_str(trimmed).map_err(|error| format!("not JSON ({error})"))?
    } else {
        trimmed
            .lines()
            .filter(|line| !line.trim().is_empty())
            .map(|line| serde_json::from_str(line).map_err(|error| format!("not JSON ({error})")))
            .collect::<Result<_, _>>()?
    };
    if rows.is_empty() {
        return Err("no kind of object".to_owned());
    }
    let mut used: u64 = 0;
    let mut unknown_kinds = Vec::new();
    for row in &rows {
        let size = row["Size"].as_str();
        // `-1B`: a negative size, read as such, so a malformed one still fails the reading.
        if size.is_some_and(|size| {
            size.trim()
                .strip_prefix('-')
                .and_then(parse_size)
                .is_some_and(|bytes| bytes > 0)
        }) {
            let kind = row["Type"].as_str().unwrap_or("a kind with no Type");
            unknown_kinds.push(kind.to_owned());
            continue;
        }
        let bytes = size
            .and_then(parse_size)
            .ok_or_else(|| format!("a row with no size the host can read: {row}"))?;
        used = used.saturating_add(bytes);
    }
    Ok((used, unknown_kinds))
}

/// `ps --all --size --format {{.Size}}`: each container's writable layer as
/// `<size> (virtual <size>)`, summed. `None` when a row has no size the host can read, so a
/// listing in another form is never counted as empty.
pub(crate) fn parse_ps_sizes(out: &str) -> Option<u64> {
    out.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .try_fold(0u64, |total, line| {
            // Docker prints the size with its unit and no space (`1.96GB`, `0B`): a number with
            // no unit is another form, not a count of bytes.
            let size = line.split_whitespace().next()?;
            if size.starts_with('-') || !size.ends_with('B') {
                return None;
            }
            Some(total.saturating_add(parse_size(size)?))
        })
}

/// `memory.events`, `memory.stat` then `memory.peak`, as `cat` prints them: `oom_kill <n>` among
/// the events, the group's use by kind among the stats, and the peak as a line holding one number.
///
/// `memory.peak` counts the page cache, which a run's reads and writes fill to the limit and the
/// kernel gives back on demand, so a busy machine's peak reads as its whole limit (#4524). What
/// the cache does not cover is read from the stats: anonymous memory, shared memory (`/dev/shm`,
/// which no swap can take) and the kernel's own for the group that it cannot give back: `kernel`
/// less its reclaimable slab (the dentry and inode caches a run's disk traffic fills, which the
/// kernel frees on demand as it does the page cache), or on an older kernel with no `kernel` line
/// its stacks, page tables and unreclaimable slab.
pub(crate) fn parse_memory(out: &str) -> Option<Memory> {
    let mut oom_kills = None;
    let mut peak_bytes = None;
    let mut stats = std::collections::BTreeMap::<&str, u64>::new();
    for line in out.lines().map(str::trim) {
        match line.split_whitespace().collect::<Vec<_>>().as_slice() {
            ["oom_kill", count] => oom_kills = count.parse().ok(),
            [key, value] => {
                if let Ok(value) = value.parse() {
                    stats.insert(key, value);
                }
            }
            [number] => peak_bytes = number.parse().ok(),
            _ => {}
        }
    }
    let anon_bytes = stats.get("anon").map(|anon| {
        let kernel = stats.get("kernel").map_or_else(
            || {
                ["kernel_stack", "pagetables", "slab_unreclaimable"]
                    .iter()
                    .filter_map(|key| stats.get(key))
                    .fold(0u64, |total, bytes| total.saturating_add(*bytes))
            },
            |kernel| kernel.saturating_sub(stats.get("slab_reclaimable").copied().unwrap_or(0)),
        );
        anon.saturating_add(stats.get("shmem").copied().unwrap_or(0))
            .saturating_add(kernel)
    });
    Some(Memory {
        oom_kills: oom_kills?,
        peak_bytes,
        anon_bytes,
    })
}

/// `top`'s `<pid> <command line>` rows below their header, less the machine's own idle processes
/// (each counted once).
pub(crate) fn count_processes(out: &str) -> u64 {
    let mut idle = IDLE.to_vec();
    let mut count = 0;
    for line in out
        .lines()
        .skip(1)
        .map(str::trim)
        .filter(|line| !line.is_empty())
    {
        let command = line
            .split_once(char::is_whitespace)
            .map_or("", |(_, command)| command.trim());
        if let Some(at) = idle.iter().position(|known| *known == command) {
            idle.remove(at);
        } else {
            count += 1;
        }
    }
    count
}

/// `top`'s rows of `<pid> <%cpu> <rss in KiB> <elapsed> <command line>` below their header, less
/// the machine's own idle processes (each left out once). A row the host cannot read is an
/// error, so a listing in another form is never shown as an empty machine. The error names the
/// row by its number only: a command line is the machine's word, and an error is not labelled so.
pub(crate) fn parse_processes(out: &str) -> Result<Vec<Process>, String> {
    let mut idle = IDLE.to_vec();
    let mut processes = Vec::new();
    for (number, line) in out
        .lines()
        .enumerate()
        .skip(1)
        .map(|(number, line)| (number + 1, line.trim()))
        .filter(|(_, line)| !line.is_empty())
    {
        let mut rest = line;
        let mut field = || {
            let text = rest.trim_start();
            let end = text.find(char::is_whitespace).unwrap_or(text.len());
            let (word, tail) = text.split_at(end);
            rest = tail;
            word
        };
        let (pid, cpu, rss, elapsed) = (field(), field(), field(), field());
        let command = rest.trim().to_owned();
        let row = || {
            format!("row {number} of the listing is not `<pid> <%cpu> <rss> <elapsed> <command>`")
        };
        // Every column is there: a row cut short is another form, not a process with no command.
        if elapsed.is_empty() || command.is_empty() {
            return Err(row());
        }
        let pid = pid.parse::<u64>().map_err(|_| row())?;
        let cpu_percent = cpu
            .parse::<f64>()
            .ok()
            .filter(|cpu| cpu.is_finite() && *cpu >= 0.0)
            .ok_or_else(row)?;
        // Kibibytes from `ps`; a size with its unit (as Podman's own listing may give) as it is.
        let memory_bytes = match rss.parse::<u64>() {
            Ok(kib) => kib.saturating_mul(1024),
            Err(_) => parse_size(rss).ok_or_else(row)?,
        };
        if let Some(at) = idle.iter().position(|known| *known == command) {
            idle.remove(at);
            continue;
        }
        processes.push(Process {
            pid,
            command,
            cpu_percent,
            memory_bytes,
            elapsed_seconds: parse_elapsed(elapsed),
        });
    }
    Ok(processes)
}

/// `ps`'s elapsed time as seconds: `etimes`' whole seconds, or `etime`'s `[[dd-]hh:]mm:ss`.
pub(crate) fn parse_elapsed(text: &str) -> Option<u64> {
    if let Ok(seconds) = text.parse::<u64>() {
        return Some(seconds);
    }
    let (days, clock) = match text.split_once('-') {
        Some((days, clock)) => (days.parse::<u64>().ok()?, clock),
        None => (0, text),
    };
    let parts: Vec<u64> = clock
        .split(':')
        .map(|part| part.parse::<u64>().ok())
        .collect::<Option<_>>()?;
    let (hours, minutes, seconds) = match parts.as_slice() {
        [minutes, seconds] => (0, *minutes, *seconds),
        [hours, minutes, seconds] => (*hours, *minutes, *seconds),
        _ => return None,
    };
    days.checked_mul(24)?
        .checked_add(hours)?
        .checked_mul(60)?
        .checked_add(minutes)?
        .checked_mul(60)?
        .checked_add(seconds)
}

/// Whether `name` can go into the shell `colima ssh` runs in the virtual machine as it is: the
/// host makes every volume name of letters, digits and `-` (`loam-os-<machine>-<mount>`,
/// `loam-os-cache-<repository>`), and a record read back is held to that again here.
fn shell_safe(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('-')
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// What the machine's volumes and its writable layer use, in the virtual machine as root.
fn machine_in_vm(
    runtime: &CliRuntime,
    machine: &MachineDisk,
    timeout: std::time::Duration,
) -> Result<u64, RuntimeError> {
    let layer = runtime.writable_layer(&machine.container)?;
    if machine.volumes.is_empty() {
        return Ok(layer);
    }
    if let Some(bad) = machine.volumes.iter().find(|volume| !shell_safe(volume)) {
        return Err(RuntimeError::new(format!(
            "the volume name `{bad}` is not one the host makes, so it is not passed to the virtual machine's shell"
        )));
    }
    let paths: Vec<String> = machine
        .volumes
        .iter()
        .map(|volume| format!("{DOCKER_ROOT}/volumes/{volume}/_data"))
        .collect();
    // `-n`: never wait for a password the host cannot give. `-sxb` (apparent bytes, one file
    // system) matches `CREATE_SCRIPT`'s `du -sb` and Docker `system df`, so an untouched clone
    // with many small files starts at zero net volume charge above its checkpoint baseline.
    let mut args = vec!["sudo", "-n", "du", "-sxb", "--"];
    args.extend(paths.iter().map(String::as_str));
    let out = runtime.in_vm(&args, timeout)?;
    let sizes = parse_du(&out);
    // Every volume measured, or the measure says which it could not: a volume left out would let
    // what it holds pass under the limit. Each volume subtracts its checkpoint baseline (0 for
    // cold machines or a replaced `work` volume) so `size.diskGb` counts only the machine's layer.
    let mut total = layer;
    for (volume, path) in machine.volumes.iter().zip(&paths) {
        let bytes = sizes
            .iter()
            .find(|(measured, _)| measured == path)
            .map(|(_, bytes)| *bytes)
            .ok_or_else(|| unreadable(&format!("`du` of {path}"), &out))?;
        let baseline = machine.baselines.get(volume).copied().unwrap_or(0);
        total = total.saturating_add(bytes.saturating_sub(baseline));
    }
    Ok(total)
}

/// What the machine's volumes and its writable layer use, as the engine measures them.
fn machine_by_engine(
    runtime: &CliRuntime,
    machine: &MachineDisk,
    timeout: std::time::Duration,
) -> Result<u64, RuntimeError> {
    let layer = runtime.writable_layer(&machine.container)?;
    let out = runtime.run_for(&["system", "df", "--verbose", "--format", "json"], timeout)?;
    let labelled = parse_disk(&out).map_err(|message| {
        RuntimeError::new(format!(
            "`{} system df` gave disk use the host cannot read: {message}",
            runtime.program
        ))
    })?;
    let mut total = layer;
    for volume in &machine.volumes {
        let bytes = labelled.volumes.get(volume).ok_or_else(|| {
            RuntimeError::new(format!(
                "`{} system df` did not measure the machine's volume `{volume}`",
                runtime.program
            ))
        })?;
        let baseline = machine.baselines.get(volume).copied().unwrap_or(0);
        total = total.saturating_add(bytes.saturating_sub(baseline));
    }
    Ok(total)
}

/// [`super::Runtime::disk_usage`] for a [`CliRuntime`]. The data disk is read first; a machine's
/// own measure that fails is said in `machine_error` beside it, so a full disk is still seen.
pub(super) fn disk_usage(
    runtime: &CliRuntime,
    machine: Option<&MachineDisk>,
) -> Result<DiskUsage, RuntimeError> {
    let timeout = runtime.timeout.max(DISK_TIMEOUT);
    let (used, available, unmeasured) = if runtime.vm.is_some() {
        let out = runtime.in_vm(&["df", "-B1", "--output=used,avail", DOCKER_ROOT], timeout)?;
        let (used, available) =
            parse_df(&out).ok_or_else(|| unreadable("`df` in the virtual machine", &out))?;
        (used, Some(available), Vec::new())
    } else if machine.is_none()
        && let Some((_, program)) = &runtime.host_df
        && let Some(path) = super::Runtime::checkpoint_filesystem(runtime)?
    {
        // Reflink clones share blocks. Docker totals their apparent sizes, counting
        // the same extents repeatedly. Use the filesystem for host admission instead.
        let df = CliRuntime::new("df", program, runtime.timeout);
        let out = df.run(&["-B1", "--output=used,avail", path])?;
        let (used, available) = parse_df(&out).ok_or_else(|| unreadable("host df", &out))?;
        (used, Some(available), Vec::new())
    } else if let Some(machine) = machine {
        let out = runtime.run_for(
            &[
                "exec",
                "--env",
                "LC_ALL=C",
                "--env",
                HOST_PATH,
                &machine.container,
                DF,
                "-B1",
                "--output=used,avail",
                &machine.probe,
            ],
            runtime.timeout,
        )?;
        let (used, available) =
            parse_df(&out).ok_or_else(|| unreadable("`df` in the machine", &out))?;
        (used, Some(available), Vec::new())
    } else {
        let out = runtime.run_for(&["system", "df", "--format", "json"], timeout)?;
        let (mut used, mut unmeasured) = parse_system_df(&out).map_err(|message| {
            RuntimeError::new(format!(
                "`{} system df` gave disk use the host cannot read: {message}",
                runtime.program
            ))
        })?;
        // The containers' writable layers, read one by one, when the engine did not total them.
        if let Some(at) = unmeasured.iter().position(|kind| kind == "Containers")
            && let Ok(out) =
                runtime.run_for(&["ps", "--all", "--size", "--format", "{{.Size}}"], timeout)
            && let Some(bytes) = parse_ps_sizes(&out)
        {
            used = used.saturating_add(bytes);
            unmeasured.remove(at);
        }
        (used, None, unmeasured)
    };
    let measured = machine.map(|machine| {
        if runtime.vm.is_some() {
            machine_in_vm(runtime, machine, timeout)
        } else {
            machine_by_engine(runtime, machine, timeout)
        }
    });
    Ok(DiskUsage {
        used_bytes: used,
        available_bytes: available,
        machine_bytes: measured
            .as_ref()
            .and_then(|result| result.as_ref().ok().copied()),
        machine_error: measured.and_then(|result| result.err().map(|error| error.message)),
        unmeasured,
    })
}

/// [`super::Runtime::trim`] for a [`CliRuntime`]: `fstrim` of the engine's data disk inside the
/// virtual machine, as root. `fstrim -v` says `<path>: <size> (<n> bytes) trimmed`.
pub(super) fn trim(runtime: &CliRuntime) -> Result<Option<u64>, RuntimeError> {
    if runtime.vm.is_none() {
        return Ok(None);
    }
    let out = runtime.in_vm(
        &["sudo", "-n", "fstrim", "-v", DOCKER_ROOT],
        runtime.timeout.max(DISK_TIMEOUT),
    )?;
    let bytes = out
        .split('(')
        .nth(1)
        .and_then(|rest| rest.split_whitespace().next())
        .and_then(|number| number.parse().ok());
    bytes
        .map(Some)
        .ok_or_else(|| unreadable("`fstrim -v` in the virtual machine", &out))
}

/// [`super::Runtime::memory`] for a [`CliRuntime`]: the image's `cat` of the container's own
/// control group files, which the kernel writes and the machine's user cannot.
pub(super) fn memory(runtime: &CliRuntime, container: &str) -> Result<Memory, RuntimeError> {
    let args = [
        "exec",
        "--env",
        "LC_ALL=C",
        "--env",
        HOST_PATH,
        container,
        CAT,
        MEMORY_EVENTS,
        MEMORY_STAT,
        MEMORY_PEAK,
    ];
    // `cat` exits 1 on a kernel with no `memory.peak` and still prints the events and stats.
    let (status, out, err) = runtime.capture(&args, runtime.timeout)?;
    match parse_memory(&out) {
        Some(memory) => Ok(memory),
        None if !status.success() => Err(runtime.failed(&args, status, &err)),
        None => Err(unreadable("the machine's memory.events", &out)),
    }
}

/// [`super::Runtime::process_count`] for a [`CliRuntime`]: `top` from outside, each process's
/// whole command line, less the machine's own idle processes.
pub(super) fn process_count(runtime: &CliRuntime, container: &str) -> Result<u64, RuntimeError> {
    // Docker passes `-o` to `ps` in the engine's host, and refuses a list without `pid` (Docker
    // 29.9.3, 2026-11-29); Podman takes descriptors as arguments.
    let args: Vec<&str> = if runtime.kind == "podman" {
        vec!["top", container, "pid", "args"]
    } else {
        vec!["top", container, "-o", "pid,args"]
    };
    let out = runtime.run(&args)?;
    Ok(count_processes(&out))
}

/// [`super::Runtime::processes`] for a [`CliRuntime`]: `top` from outside, which the engine
/// answers from its own host's `ps`, so nothing runs in the machine.
pub(super) fn processes(
    runtime: &CliRuntime,
    container: &str,
) -> Result<Vec<Process>, RuntimeError> {
    // Docker passes `-o` to `ps` in the engine's host (Docker 29.9.3 took this list on
    // 2026-11-29). Podman reads the container's processes itself for its own descriptors, and
    // these five are its own; it would run `ps` in the container only for one it does not know.
    // Untried on a Podman host: its `etime` may be a duration this does not read (`null`).
    let args: Vec<&str> = if runtime.kind == "podman" {
        vec!["top", container, "pid", "pcpu", "rss", "etime", "args"]
    } else {
        vec!["top", container, "-o", "pid,pcpu,rss,etimes,args"]
    };
    let out = runtime.run(&args)?;
    parse_processes(&out).map_err(|message| {
        RuntimeError::new(format!(
            "`{} top` gave a listing the host cannot read: {message}",
            runtime.program
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::super::tests::{runtime, script, spawning};
    use super::*;
    use crate::runtime::Runtime;

    #[test]
    fn df_du_and_system_df_read_as_bytes() {
        assert_eq!(
            parse_df("     Used     Avail\n4700000000 191000000000\n"),
            Some((4_700_000_000, 191_000_000_000))
        );
        assert_eq!(parse_df("Used Avail\n"), None);
        assert_eq!(
            parse_du("1024\t/var/lib/docker/volumes/a/_data\n0\t/var/lib/docker/volumes/b/_data\n"),
            vec![
                ("/var/lib/docker/volumes/a/_data".to_owned(), 1024),
                ("/var/lib/docker/volumes/b/_data".to_owned(), 0),
            ]
        );
        assert_eq!(
            parse_system_df(
                "{\"Type\":\"Images\",\"Size\":\"8.44GB\"}\n{\"Type\":\"Containers\",\"Size\":\"1.5GB\"}\n{\"Type\":\"Local Volumes\",\"Size\":\"0B\"}\n"
            ),
            Ok((9_940_000_000, Vec::new()))
        );
        assert_eq!(
            parse_system_df("[{\"Type\":\"Images\",\"Size\":\"1kB\"}]"),
            Ok((1000, Vec::new()))
        );
        // Docker 29.10.1 with a container running (#4447): that kind is unknown, not the whole
        // reading.
        assert_eq!(
            parse_system_df(
                "{\"Active\":\"1\",\"Size\":\"8.44GB\",\"Type\":\"Images\"}\n{\"Active\":\"1\",\"Size\":\"-1B\",\"Type\":\"Containers\"}\n{\"Size\":\"1GB\",\"Type\":\"Local Volumes\"}\n"
            ),
            Ok((9_440_000_000, vec!["Containers".to_owned()]))
        );
        assert_eq!(
            parse_ps_sizes("1.957GB (virtual 3.2GB)\n0B (virtual 1GB)\n"),
            Some(1_957_000_000)
        );
        // 999.6 MB, as Docker's three digits print it (#5702).
        assert_eq!(
            parse_ps_sizes("1e+03MB (virtual 3.2GB)\n1GB (virtual 1GB)\n"),
            Some(2_000_000_000)
        );
        assert_eq!(parse_ps_sizes(""), Some(0));
        assert_eq!(parse_ps_sizes("-1B\n"), None);
        assert_eq!(parse_ps_sizes("1 GB (virtual 3 GB)\n"), None);
        assert!(parse_system_df("{\"Type\":\"Containers\",\"Size\":\"-\"}").is_err());
        assert!(parse_system_df("{\"Type\":\"Containers\",\"Size\":\"-x\"}").is_err());
        assert_eq!(parse_ps_sizes("unknown\n"), None);
        assert!(parse_system_df("").is_err());
        assert!(parse_system_df("{\"Type\":\"Images\",\"Size\":\"?\"}").is_err());
    }

    #[test]
    fn memory_events_and_peak_read_with_or_without_the_peak() {
        let events = "low 0\nhigh 0\nmax 12\noom 2\noom_kill 1\noom_group_kill 0\n";
        assert_eq!(
            parse_memory(&format!("{events}4294967296\n")),
            Some(Memory {
                oom_kills: 1,
                peak_bytes: Some(4_294_967_296),
                anon_bytes: None,
            })
        );
        assert_eq!(
            parse_memory(events),
            Some(Memory {
                oom_kills: 1,
                peak_bytes: None,
                anon_bytes: None,
            })
        );
        assert_eq!(parse_memory("cat: no such file\n"), None);
    }

    #[test]
    fn the_page_cache_is_left_out_of_what_a_machine_needs() {
        // A full validation's group: the peak is the whole 16 GiB limit, nearly all of it cache.
        let events = "low 0\nhigh 0\nmax 40\noom 0\noom_kill 0\noom_group_kill 0\n";
        let stat = "anon 5000000000\nfile 11500000000\nkernel 1200000000\nkernel_stack 20000000\n\
                    pagetables 80000000\nshmem 100000000\nslab_unreclaimable 50000000\n\
                    slab_reclaimable 900000000\nfile_dirty 0\npgfault 123456\n";
        let memory = parse_memory(&format!("{events}{stat}17179869184\n")).unwrap();
        assert_eq!(memory.peak_bytes, Some(17_179_869_184));
        // anon, shmem and `kernel` (which already holds the stacks, tables and slab) less the
        // reclaimable slab, which a run's disk traffic fills and the kernel frees on demand.
        assert_eq!(memory.anon_bytes, Some(5_400_000_000));
        // An older kernel has no `kernel` line: its parts are summed instead.
        let old = "anon 5000000000\nfile 11500000000\nkernel_stack 20000000\npagetables 80000000\n\
                   shmem 0\nslab_unreclaimable 50000000\nslab_reclaimable 900000000\n";
        let memory = parse_memory(&format!("{events}{old}")).unwrap();
        assert_eq!(memory.anon_bytes, Some(5_150_000_000));
        assert_eq!(memory.peak_bytes, None);
    }

    #[test]
    fn an_idle_machine_has_no_process_and_a_branchs_own_sleep_counts() {
        let idle = "PID COMMAND\n1 /sbin/docker-init -- /usr/bin/sleep infinity\n7 /usr/bin/sleep infinity\n";
        assert_eq!(count_processes(idle), 0);
        assert_eq!(
            count_processes(&format!(
                "{idle}20 pnpm verify --keep-going\n31 node vitest\n40 /usr/bin/sleep infinity\n"
            )),
            3
        );
    }

    #[test]
    fn colima_measures_and_trims_inside_its_virtual_machine_as_root() {
        let _spawning = spawning();
        let script = script(
            r#"case "$1" in
  container) echo 2000 ;;
  ssh) case "$5" in
      df) printf '      Used      Avail\n4700000000 191000000000\n' ;;
      sudo) case "$7" in
          du) printf '1000\t/var/lib/docker/volumes/loam-os-m-1-work/_data\n300\t/var/lib/docker/volumes/loam-os-cache-afd/_data\n' ;;
          fstrim) echo '/var/lib/docker: 57.1 GiB (61312000000 bytes) trimmed' ;;
        esac ;;
    esac ;;
esac"#,
            // Each kind exits before the next is tested: `df`'s seventh argument is quoted.
            "if \"%1\"==\"container\" (echo 2000& exit /b 0)\nif \"%5\"==\"df\" (echo       Used      Avail& echo 4700000000 191000000000& exit /b 0)\nif \"%7\"==\"du\" (echo 1000\t/var/lib/docker/volumes/loam-os-m-1-work/_data& echo 300\t/var/lib/docker/volumes/loam-os-cache-afd/_data& exit /b 0)\nif \"%7\"==\"fstrim\" echo /var/lib/docker: 57.1 GiB (61312000000 bytes) trimmed",
        );
        let colima = runtime(&script, 5000).with_vm(Vm::Colima {
            program: script.path.to_string_lossy().into_owned(),
            profile: "default".to_owned(),
        });
        let machine = MachineDisk {
            container: "loam-os-m-1".to_owned(),
            volumes: vec![
                "loam-os-m-1-work".to_owned(),
                "loam-os-cache-afd".to_owned(),
            ],
            probe: "/loam/work".to_owned(),
            baselines: std::collections::BTreeMap::new(),
        };
        assert_eq!(
            colima.disk_usage(Some(&machine)).unwrap(),
            DiskUsage {
                used_bytes: 4_700_000_000,
                available_bytes: Some(191_000_000_000),
                machine_bytes: Some(3300),
                machine_error: None,
                unmeasured: Vec::new(),
            }
        );
        assert_eq!(colima.trim().unwrap(), Some(61_312_000_000));
        let calls = script.calls();
        assert_eq!(
            calls,
            vec![
                "ssh --profile default -- df -B1 --output=used,avail /var/lib/docker",
                "container inspect --size --format {{.SizeRw}} loam-os-m-1",
                "ssh --profile default -- sudo -n du -sxb -- /var/lib/docker/volumes/loam-os-m-1-work/_data /var/lib/docker/volumes/loam-os-cache-afd/_data",
                "ssh --profile default -- sudo -n fstrim -v /var/lib/docker",
            ]
        );
    }

    #[test]
    fn a_volume_du_cannot_measure_is_an_error_not_nothing_and_the_disk_is_still_read() {
        let _spawning = spawning();
        let script = script(
            r#"case "$1" in
  container) echo 0 ;;
  ssh) case "$5" in
      df) printf 'Used Avail\n1 2\n' ;;
      sudo) printf '1000\t/var/lib/docker/volumes/loam-os-m-1-work/_data\n'; echo 'du: cannot access' >&2; exit 1 ;;
    esac ;;
esac"#,
            "if \"%1\"==\"container\" echo 0\nif \"%5\"==\"df\" (echo Used Avail& echo 1 2)\nif \"%5\"==\"sudo\" (echo 1000\t/var/lib/docker/volumes/loam-os-m-1-work/_data& echo du: cannot access 1>&2& exit /b 1)",
        );
        let colima = runtime(&script, 5000).with_vm(Vm::Colima {
            program: script.path.to_string_lossy().into_owned(),
            profile: "default".to_owned(),
        });
        let machine = MachineDisk {
            container: "loam-os-m-1".to_owned(),
            volumes: vec![
                "loam-os-m-1-work".to_owned(),
                "loam-os-m-1-build".to_owned(),
            ],
            probe: "/loam/work".to_owned(),
            baselines: std::collections::BTreeMap::new(),
        };
        let measured = colima.disk_usage(Some(&machine)).unwrap();
        assert_eq!(measured.machine_bytes, None);
        assert!(
            measured
                .machine_error
                .as_deref()
                .is_some_and(|error| error.contains("loam-os-m-1-build")),
            "{measured:?}"
        );
        assert_eq!(measured.available_bytes, Some(2));
        // A name the host would not make never reaches the virtual machine's shell.
        let odd = MachineDisk {
            volumes: vec!["loam-os-m-1-work;reboot".to_owned()],
            ..machine
        };
        let measured = colima.disk_usage(Some(&odd)).unwrap();
        assert!(
            measured
                .machine_error
                .as_deref()
                .is_some_and(|error| error.contains("not one the host makes")),
            "{measured:?}"
        );
    }

    #[test]
    fn a_process_listing_reads_each_row_less_the_idle_ones() {
        let out = "PID   %CPU  RSS   ELAPSED  COMMAND
            57638 0.4   692   12       /sbin/docker-init -- /usr/bin/sleep infinity
            57652 0.0   1044  12       /usr/bin/sleep infinity
            57653 99.5  2048  7        node  /loam/work/x.js --flag
            57654 0.0   10    01:02:03 /usr/bin/sleep infinity
";
        let processes = parse_processes(out).unwrap();
        assert_eq!(
            processes,
            [
                Process {
                    pid: 57653,
                    command: "node  /loam/work/x.js --flag".to_owned(),
                    cpu_percent: 99.5,
                    memory_bytes: 2048 * 1024,
                    elapsed_seconds: Some(7),
                },
                // A second `sleep infinity` is a branch's, not the machine's own.
                Process {
                    pid: 57654,
                    command: "/usr/bin/sleep infinity".to_owned(),
                    cpu_percent: 0.0,
                    memory_bytes: 10 * 1024,
                    elapsed_seconds: Some(3723),
                },
            ]
        );
        assert_eq!(
            parse_processes(
                "PID COMMAND
"
            )
            .unwrap(),
            []
        );
        // Another listing's form is an error, and the error does not repeat the row.
        let error = parse_processes(
            "PID COMMAND
9 secret-looking command
",
        )
        .unwrap_err();
        assert!(error.contains("row 2"), "{error}");
        assert!(!error.contains("secret-looking"), "{error}");
        assert_eq!(parse_elapsed("2-01:00:05"), Some(176_405));
        assert_eq!(parse_elapsed("00:05"), Some(5));
        assert_eq!(parse_elapsed("1m2s"), None);
        assert_eq!(parse_elapsed(&format!("{}-00:00:00", u64::MAX)), None);
        // A row cut short, or a processor figure that is no number, is another form.
        for row in [
            "9 1.0 100",
            "9 1.0 100 5",
            "9 NaN 100 5 x",
            "9 -1 100 5 x",
            "9 inf 100 5 x",
        ] {
            assert!(
                parse_processes(&format!(
                    "PID COMMAND
{row}
"
                ))
                .is_err(),
                "{row}"
            );
        }
    }

    #[test]
    fn processes_are_listed_by_the_engine_from_outside() {
        let _spawning = spawning();
        let script = script(
            r#"printf 'PID %%CPU RSS ELAPSED COMMAND
1 0.0 600 9 /sbin/docker-init -- /usr/bin/sleep infinity
7 0.0 900 9 /usr/bin/sleep infinity
9 50.0 4096 3 pnpm verify
'"#,
            "echo PID %%CPU RSS ELAPSED COMMAND
echo 1 0.0 600 9 /sbin/docker-init -- /usr/bin/sleep infinity
echo 7 0.0 900 9 /usr/bin/sleep infinity
echo 9 50.0 4096 3 pnpm verify",
        );
        let docker = runtime(&script, 5000);
        let processes = docker.processes("loam-os-m-1").unwrap();
        assert_eq!(processes.len(), 1, "{processes:?}");
        assert_eq!(processes[0].command, "pnpm verify");
        assert_eq!(processes[0].elapsed_seconds, Some(3));
        // One call, `top`, and no `exec`: nothing ran in the machine.
        assert_eq!(
            script.calls(),
            ["top loam-os-m-1 -o pid,pcpu,rss,etimes,args"]
        );
    }

    #[test]
    fn podman_is_asked_for_its_own_descriptors_and_its_sizes_are_read() {
        let _spawning = spawning();
        let script = script(
            r#"printf 'PID %%CPU RSS ELAPSED COMMAND\n9 50.0 1.5MB 20.38s pnpm verify\n'"#,
            "echo PID %%CPU RSS ELAPSED COMMAND\necho 9 50.0 1.5MB 20.38s pnpm verify",
        );
        let podman = CliRuntime::new(
            "podman",
            script.path.to_string_lossy(),
            std::time::Duration::from_secs(5),
        );
        let processes = podman.processes("loam-os-m-1").unwrap();
        assert_eq!(processes.len(), 1, "{processes:?}");
        assert_eq!(processes[0].memory_bytes, 1_500_000);
        assert_eq!(processes[0].elapsed_seconds, None);
        assert_eq!(script.calls(), ["top loam-os-m-1 pid pcpu rss etime args"]);
    }

    /// Docker 29.10 answers `-1B` for `Containers` while one runs (#4447): the containers are
    /// read one by one, and a kind still unknown is named and left out, not the whole reading.
    #[test]
    fn a_kind_system_df_did_not_size_is_read_another_way_or_named() {
        let _spawning = spawning();
        let script = script(
            r#"case "$1" in
  system) echo '{"Type":"Images","Size":"8GB"}'; echo '{"Type":"Containers","Size":"-1B"}'; echo '{"Type":"Build Cache","Size":"-1B"}' ;;
  ps) echo '1957MB (virtual 3GB)'; echo '0B (virtual 1GB)' ;;
esac"#,
            "if \"%1\"==\"ps\" (echo 1957MB& echo 0B& exit /b 0)\necho {\"Type\":\"Images\",\"Size\":\"8GB\"}\necho {\"Type\":\"Containers\",\"Size\":\"-1B\"}\necho {\"Type\":\"Build Cache\",\"Size\":\"-1B\"}",
        );
        assert_eq!(
            runtime(&script, 5000).disk_usage(None).unwrap(),
            DiskUsage {
                used_bytes: 9_957_000_000,
                available_bytes: None,
                machine_bytes: None,
                machine_error: None,
                unmeasured: vec!["Build Cache".to_owned()],
            }
        );
        assert!(
            script
                .calls()
                .contains(&"ps --all --size --format {{.Size}}".to_owned()),
            "{:?}",
            script.calls()
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn checkpoint_probe_requires_reflinks_and_cleans_up_on_failure() {
        let _spawning = spawning();
        let dir = tempfile::tempdir().unwrap();
        for exit in ["exit 0", "exit 1"] {
            let cp = script(exit, "");
            let result = runtime(&cp, 5000).probe_reflink(dir.path().to_str().unwrap());
            assert_eq!(result.is_ok(), exit == "exit 0");
            assert!(cp.calls()[0].starts_with("--reflink=always -- "));
            assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_checkpoint_disk_uses_physical_bytes_even_with_shared_extents() {
        let _spawning = spawning();
        let engine = script(
            r#"case "$1" in
            version) echo 29.9.3 ;;
            info) echo /dev-work/docker ;;
            system) echo '{"Type":"Local Volumes","Size":"501GB"}' ;;
        esac"#,
            "",
        );
        let df = script(r#"printf 'Used Avail\n260000000000 15000000000\n'"#, "");
        let config = crate::config::Config::from_value(serde_json::json!({
            "repositories":{"afd":{"base":"main","source":"/repo","image":"session","size":"lane","checkpoint_steps":[{"label":"build","args":["true"],"network":"none"}]}}
        })).unwrap();
        let mut docker = runtime(&engine, 5000).with_checkpoint_storage(&config);
        docker.host_df.as_mut().unwrap().1 = df.path.to_string_lossy().into_owned();
        let usage = docker.disk_usage(None).unwrap();
        assert_eq!(usage.used_bytes, 260_000_000_000);
        assert_eq!(usage.available_bytes, Some(15_000_000_000));
        assert!(usage.unmeasured.is_empty());
        assert_eq!(df.calls(), ["-B1 --output=used,avail /dev-work"]);
        // Even though the configured 400 GB budget has 140 GB left, df reports
        // only 15 GB available. Both commands must see the physical measurement.
        let root = tempfile::tempdir().unwrap();
        std::fs::write(
            root.path().join("umbel.toml"),
            include_str!("../../examples/umbel.toml"),
        )
        .unwrap();
        let host = crate::install(
            umbel::HostBuilder::open(root.path()).unwrap(),
            crate::LoamOs::default().with_runtime(std::sync::Arc::new(docker.clone())),
            crate::journal_policies(),
        )
        .seal()
        .unwrap();
        let context =
            || Some(host.context(afd::Actor::new(afd::ActorKind::Test).with_id("physical-disk")));
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            let status = host
                .registry()
                .execute("host-status", serde_json::json!({}), context())
                .await;
            assert_eq!(status.data.unwrap()["capacity"]["usedGb"], 260.0);
            let created = host
                .registry()
                .execute(
                    "machine-create",
                    serde_json::json!({"repository":"afd", "for":"fix/disk"}),
                    context(),
                )
                .await;
            let error = created.error.unwrap();
            assert_eq!(error.code, "HOST_FULL");
            let details = serde_json::to_value(error.details.unwrap()).unwrap();
            assert_eq!(details["usedGb"], 260.0);
            assert_eq!(details["freeGb"], 15.0);
        });
        let broken = script("echo unreadable", "");
        docker.host_df = Some((
            Some("/dev-work".to_owned()),
            broken.path.to_string_lossy().into_owned(),
        ));
        assert!(docker.disk_usage(None).is_err());
    }

    #[test]
    fn plain_docker_measures_through_the_engine_and_has_nothing_to_trim() {
        let _spawning = spawning();
        let script = script(
            r#"case "$1" in
  container) echo 1500 ;;
  exec) printf 'Used Avail\n9000000000 51000000000\n' ;;
  system) case "$3" in
      --verbose) echo '{"Volumes":[{"Name":"loam-os-m-1-work","Labels":"dev.lushly.loam-os=m-1","Size":"2.5kB"}],"Containers":[]}' ;;
      *) echo '{"Type":"Images","Size":"8GB"}'; echo '{"Type":"Local Volumes","Size":"1GB"}' ;;
    esac ;;
  top) printf 'PID COMMAND\n1 /sbin/docker-init -- /usr/bin/sleep infinity\n7 /usr/bin/sleep infinity\n9 pnpm verify\n' ;;
esac"#,
            // Each kind exits before the next is tested: `exec`'s third argument is quoted.
            "if \"%1\"==\"container\" (echo 1500& exit /b 0)\nif \"%1\"==\"exec\" (echo Used Avail& echo 9000000000 51000000000& exit /b 0)\nif \"%1\"==\"top\" (echo PID COMMAND& echo 1 /sbin/docker-init -- /usr/bin/sleep infinity& echo 7 /usr/bin/sleep infinity& echo 9 pnpm verify& exit /b 0)\nif \"%3\"==\"--verbose\" (echo {\"Volumes\":[{\"Name\":\"loam-os-m-1-work\",\"Labels\":\"dev.lushly.loam-os=m-1\",\"Size\":\"2.5kB\"}],\"Containers\":[]}& exit /b 0)\necho {\"Type\":\"Images\",\"Size\":\"8GB\"}\necho {\"Type\":\"Local Volumes\",\"Size\":\"1GB\"}",
        );
        let docker = runtime(&script, 5000);
        let machine = MachineDisk {
            container: "loam-os-m-1".to_owned(),
            volumes: vec!["loam-os-m-1-work".to_owned()],
            probe: "/loam/work".to_owned(),
            baselines: std::collections::BTreeMap::new(),
        };
        assert_eq!(
            docker.disk_usage(Some(&machine)).unwrap(),
            DiskUsage {
                used_bytes: 9_000_000_000,
                available_bytes: Some(51_000_000_000),
                machine_bytes: Some(4000),
                machine_error: None,
                unmeasured: Vec::new(),
            }
        );
        assert_eq!(
            docker.disk_usage(None).unwrap(),
            DiskUsage {
                used_bytes: 9_000_000_000,
                available_bytes: None,
                machine_bytes: None,
                machine_error: None,
                unmeasured: Vec::new(),
            }
        );
        assert_eq!(docker.trim().unwrap(), None);
        assert_eq!(docker.process_count("loam-os-m-1").unwrap(), 1);
        let calls = script.calls();
        assert!(
            calls.contains(&format!(
                "exec --env LC_ALL=C --env {HOST_PATH} loam-os-m-1 /usr/bin/df -B1 --output=used,avail /loam/work"
            )),
            "{calls:?}"
        );
        assert!(
            calls.contains(&"top loam-os-m-1 -o pid,args".to_owned()),
            "{calls:?}"
        );
    }

    #[test]
    fn machine_disk_subtracts_checkpoint_baselines_without_underflow() {
        let _spawning = spawning();
        let fake = script(
            r#"case "$1" in
  container) echo 1000 ;;
  exec) printf 'Used Avail\n9000000000 51000000000\n' ;;
  ssh) case "$5" in
      df) printf 'Used Avail\n9000000000 51000000000\n' ;;
      sudo) printf '25000000000\t/var/lib/docker/volumes/loam-os-m-1-work/_data\n8000000000\t/var/lib/docker/volumes/loam-os-m-1-build/_data\n7000000000\t/var/lib/docker/volumes/loam-os-m-1-downloads/_data\n' ;;
    esac ;;
  system) case "$3" in
      --verbose) echo '{"Volumes":[{"Name":"loam-os-m-1-work","Labels":"dev.lushly.loam-os=m-1","Size":"25GB"},{"Name":"loam-os-m-1-build","Labels":"dev.lushly.loam-os=m-1","Size":"8GB"},{"Name":"loam-os-m-1-downloads","Labels":"dev.lushly.loam-os=m-1","Size":"7GB"}],"Containers":[]}' ;;
      *) echo '{"Type":"Images","Size":"8GB"}' ;;
    esac ;;
esac"#,
            "if \"%1\"==\"container\" (echo 1000& exit /b 0)\nif \"%1\"==\"exec\" (echo Used Avail& echo 9000000000 51000000000& exit /b 0)\nif \"%5\"==\"df\" (echo Used Avail& echo 9000000000 51000000000& exit /b 0)\nif \"%5\"==\"sudo\" (echo 25000000000\t/var/lib/docker/volumes/loam-os-m-1-work/_data& echo 8000000000\t/var/lib/docker/volumes/loam-os-m-1-build/_data& echo 7000000000\t/var/lib/docker/volumes/loam-os-m-1-downloads/_data& exit /b 0)\nif \"%3\"==\"--verbose\" (echo {\"Volumes\":[{\"Name\":\"loam-os-m-1-work\",\"Labels\":\"dev.lushly.loam-os=m-1\",\"Size\":\"25GB\"},{\"Name\":\"loam-os-m-1-build\",\"Labels\":\"dev.lushly.loam-os=m-1\",\"Size\":\"8GB\"},{\"Name\":\"loam-os-m-1-downloads\",\"Labels\":\"dev.lushly.loam-os=m-1\",\"Size\":\"7GB\"}],\"Containers\":[]}& exit /b 0)\necho {\"Type\":\"Images\",\"Size\":\"8GB\"}",
        );
        let docker = runtime(&fake, 5000);
        // `work`: 25 GB - 15 GB baseline = 10 GB
        // `build`: 8 GB - 10 GB baseline = 0 (saturating_sub)
        // `downloads`: 7 GB - 5 GB baseline = 2 GB
        // writable layer: 1000 bytes
        // Total own layer = 12_000_001_000 bytes.
        let machine = MachineDisk {
            container: "loam-os-m-1".to_owned(),
            volumes: vec![
                "loam-os-m-1-work".to_owned(),
                "loam-os-m-1-build".to_owned(),
                "loam-os-m-1-downloads".to_owned(),
            ],
            baselines: std::collections::BTreeMap::from([
                ("loam-os-m-1-work".to_owned(), 15_000_000_000),
                ("loam-os-m-1-build".to_owned(), 10_000_000_000),
                ("loam-os-m-1-downloads".to_owned(), 5_000_000_000),
            ]),
            probe: "/loam/work".to_owned(),
        };
        let usage = docker.disk_usage(Some(&machine)).unwrap();
        assert_eq!(usage.machine_bytes, Some(12_000_001_000), "{usage:?}");

        // Colima path (`machine_in_vm`) applies the same saturating subtraction.
        let colima = runtime(&fake, 5000).with_vm(Vm::Colima {
            program: fake.path.to_string_lossy().into_owned(),
            profile: "default".to_owned(),
        });
        let colima_usage = colima.disk_usage(Some(&machine)).unwrap();
        assert_eq!(
            colima_usage.machine_bytes,
            Some(12_000_001_000),
            "{colima_usage:?}"
        );
        assert!(
            fake.calls().contains(
                &"ssh --profile default -- sudo -n du -sxb -- /var/lib/docker/volumes/loam-os-m-1-work/_data /var/lib/docker/volumes/loam-os-m-1-build/_data /var/lib/docker/volumes/loam-os-m-1-downloads/_data".to_owned()
            ),
            "{:?}",
            fake.calls()
        );
        // On Linux (where GNU `du` matches both the container helper and Colima VM), verify that
        // `du -sxb` and `du -sb` report identical byte counts on a directory of small files so an
        // untouched clone starts at zero net volume charge.
        #[cfg(target_os = "linux")]
        {
            let schemas = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("schemas");
            let baseline = std::process::Command::new("du")
                .args(["-sb", "--"])
                .arg(&schemas)
                .output()
                .unwrap();
            let live = std::process::Command::new("du")
                .args(["-sxb", "--"])
                .arg(&schemas)
                .output()
                .unwrap();
            assert!(baseline.status.success() && live.status.success());
            let baseline_bytes = parse_du(&String::from_utf8_lossy(&baseline.stdout))[0].1;
            let live_bytes = parse_du(&String::from_utf8_lossy(&live.stdout))[0].1;
            assert_eq!(live_bytes.saturating_sub(baseline_bytes), 0);
        }
    }
}
