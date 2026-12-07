//! Copying one output file out of a machine: `stat` from inside, then `cp` as a tar stream that
//! must hold exactly that regular file (moved out of `runtime.rs` for its size, #3262).

use std::path::Path;
use std::process::Stdio;

use super::{
    COPY_TIMEOUT, CliRuntime, Copied, HOST_PATH, Omission, RuntimeError, STAT, judge_path,
    path_prefixes, untar_one, wait,
};

impl CliRuntime {
    /// `stat` of every directory on the path and of the file itself, none followed, then `cp` of
    /// the file alone as a tar stream, whose one entry must be a regular file of the size `stat`
    /// saw. `LC_ALL=C` keeps `stat`'s file types in English.
    pub(super) fn copy_file_out(
        &self,
        container: &str,
        root: &str,
        path: &str,
        target: &Path,
        max_bytes: u64,
    ) -> Result<Copied, RuntimeError> {
        let parts = path_prefixes(root, path);
        let mut args: Vec<&str> = vec![
            "exec",
            "--env",
            "LC_ALL=C",
            "--env",
            HOST_PATH,
            container,
            // By its path in the image, never through `PATH`: the image puts directories the
            // machine's user owns (`~/.cargo/bin`, `~/.local/bin`) first, and a branch's code
            // could have put a `stat` there.
            STAT,
            "--format=%F|%s",
            "--",
        ];
        args.extend(parts.iter().map(String::as_str));
        let (status, out, err) = self.capture(&args, self.timeout)?;
        // `stat` exits 1 when a part is missing and still prints the parts before it; anything
        // else that fails is the runtime's.
        // uutils' `stat` (the session image's) names itself `stat:`, GNU's by the path it ran as.
        let named = err.trim_start();
        if !status.success()
            && !named.starts_with("stat:")
            && !named.starts_with(&format!("{STAT}:"))
        {
            return Err(self.failed(&args, status, &err));
        }
        let size = match judge_path(&out, parts.len()) {
            Ok(size) => size,
            Err((reason, bytes)) => return Ok(Copied::Omitted { reason, bytes }),
        };
        if size > max_bytes {
            return Ok(Copied::Omitted {
                reason: Omission::TooLarge,
                bytes: Some(size),
            });
        }
        let from = format!("{container}:{}", parts.last().map_or("", String::as_str));
        let mut child = self
            .command(&["cp", &from, "-"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| {
                RuntimeError::new(format!("cannot start `{}`: {error}", self.program))
            })?;
        // The stream is read on a thread, so one deadline covers the reading and the exit: at the
        // deadline `wait` kills the program, which ends the stream.
        let stream = child.stdout.take();
        let into = target.to_path_buf();
        let reading = std::thread::spawn(move || {
            stream
                .ok_or_else(|| RuntimeError::new("the copy gave no output"))
                .and_then(|stream| untar_one(stream, &into, size))
        });
        let status = wait(&mut child, self.timeout.max(COPY_TIMEOUT));
        let copied = reading
            .join()
            .unwrap_or_else(|_| Err(RuntimeError::new("the copy's reader failed")));
        let finished = match status {
            Ok(Some(status)) if status.success() => Ok(()),
            Ok(Some(status)) => Err(RuntimeError::new(format!(
                "`{} cp` exited with {status}",
                self.program
            ))),
            _ => Err(RuntimeError::new(format!(
                "`{} cp` did not finish",
                self.program
            ))),
        };
        match (copied, finished) {
            (Ok(copied), Ok(())) => Ok(copied),
            (Err(error), _) | (Ok(_), Err(error)) => {
                let _ = std::fs::remove_file(target);
                Err(error)
            }
        }
    }
}
