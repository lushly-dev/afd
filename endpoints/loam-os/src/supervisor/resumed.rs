//! A run a restarted host takes up again (#4464): its log made again from what the machine kept,
//! before the step that still runs is followed ([`super::run_metered`]).

use std::path::Path;
use std::time::Duration;

use serde_json::json;

use super::{Job, Resume, Supervision, length};
use crate::runtime::CHECKOUT_LABEL;

/// How long the copy of one ended step's output may take: it is read from the machine's own disk.
const COPY_WAIT: Duration = Duration::from_secs(300);

/// Make the run's log again from what its machine kept: its checkout's output, then each step's
/// before the one that still runs, in order, noting where each step starts and ends, as
/// [`super::run_metered`] does for a step it runs. Written to a new file put in place of the old
/// one, so an `exec` the host before left behind writes only to the old file, which a reader that
/// had it open keeps.
///
/// # Errors
/// Why the log could not be made: the machine did not give a step's output, or the host's disk
/// refused it. Nothing of the run is then followed.
pub(super) fn rebuild_log(
    job: &Job,
    supervision: &Supervision,
    container: &str,
    resume: &Resume,
    observed: &mut super::Observed,
) -> Result<(), String> {
    let log = observed.log.clone();
    let fresh = log.with_extension("log.resumed");
    let made = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&fresh);
    if let Err(error) = made {
        return Err(format!(
            "the run's log could not be made again after the host restarted ({}): {error}",
            fresh.display()
        ));
    }
    let result = copy_steps(job, container, resume, &fresh).and_then(|places| {
        std::fs::rename(&fresh, &log)
            .map(|()| places)
            .map_err(|error| {
                format!(
                    "the run's log could not be made again after the host restarted ({}): {error}",
                    log.display()
                )
            })
    });
    match result {
        // Each step's place, only once the log it is a place in is the run's.
        Ok(places) => {
            for (index, start, end) in places {
                let step = &job.run.steps[index];
                supervision.set_step_log(&job.run.id, &step.label, start, Some(end));
                let seen = &mut observed.steps[index];
                seen["logStart"] = json!(start);
                seen["logEnd"] = json!(end);
                if let Some(code) = resume.kept.get(&step.label) {
                    seen["code"] = json!(code);
                }
            }
            Ok(())
        }
        Err(error) => {
            let _ = std::fs::remove_file(&fresh);
            Err(error)
        }
    }
}

/// Copy the checkout's output and each ended step's into `into`, and say where each step's
/// starts and ends, as `(index, start, end)`.
fn copy_steps(
    job: &Job,
    container: &str,
    resume: &Resume,
    into: &Path,
) -> Result<Vec<(usize, u64, u64)>, String> {
    let copy = |label: &str| {
        job.runtime
            .follow_step(container, &job.run.id, label, into, COPY_WAIT)
            .map_err(|error| {
                format!(
                    "the output of `{label}` was not read back from the machine after the host restarted: {error}"
                )
            })
            .and_then(|exit| {
                if exit.timed_out {
                    Err(format!(
                        "the output of `{label}` was not read back from the machine within {} s after the host restarted",
                        COPY_WAIT.as_secs()
                    ))
                } else {
                    Ok(())
                }
            })
    };
    copy(CHECKOUT_LABEL)?;
    let mut places = Vec::new();
    for (index, step) in job.run.steps.iter().enumerate().take(resume.index) {
        let start = length(into);
        copy(&step.label)?;
        places.push((index, start, length(into)));
    }
    Ok(places)
}
