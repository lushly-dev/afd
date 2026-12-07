//! A run's checkout in its machine: a fresh `work` when the machine has run before, the mirror's
//! fetch and bundle, the bundle copied in, and the checkout commands, with whether a failure was
//! the host's own refusal ([`CheckoutFailed`], M1 step 8).

#[allow(clippy::wildcard_imports)]
use super::*;

/// Why a checkout failed, and whether the host itself refused it: a volume the machine holds is
/// another workspace's, so the host made nothing on it and removed the container it had made
/// for it ([`RuntimeError::is_foreign`](crate::runtime::RuntimeError::is_foreign)). That end the
/// host saw; any other (a container stopped or removed from outside, an engine that restarted
/// and answers again) is the rebuild's to settle.
pub(super) struct CheckoutFailed {
    pub(super) reason: String,
    pub(super) refused: bool,
}

impl From<String> for CheckoutFailed {
    fn from(reason: String) -> Self {
        Self {
            reason,
            refused: false,
        }
    }
}

/// Replace the machine's `work` volume and its container: a later run starts from neither what
/// the last run's code left in its checkout's git directory nor what it left in the container's
/// own layer (its home directory's git settings among them). `build` and the shared cache stay.
fn replace_work(
    job: &Job,
    supervision: &Supervision,
    container: &str,
) -> Result<(), CheckoutFailed> {
    let runtime = &job.runtime;
    let guard = supervision.step_guard(&job.machine.id);
    let _guarded = locked(&guard);
    let _held = locked(&job.lifecycle);
    // A machine destroyed while this run waited for the one before it is not made again.
    let active = job
        .records
        .machine(&job.machine.id)
        .map_err(|error| format!("its record cannot be read: {error}"))?
        .is_some_and(|machine| machine.state.is_active());
    if !active {
        return Err("the machine was destroyed before the run began"
            .to_owned()
            .into());
    }
    let work = job
        .machine
        .volumes
        .get("work")
        .ok_or_else(|| "the machine's record names no work volume".to_owned())?;
    runtime
        .remove_container(container, &job.spec.host)
        .map_err(|error| format!("its container was not removed: {error}"))?;
    runtime
        .remove_volume(work, &job.spec.host)
        .map_err(|error| format!("its work volume was not removed: {error}"))?;
    runtime
        .create_volume(
            work,
            &job.machine.id,
            &job.spec.host,
            job.machine.dispatch_id.as_deref(),
        )
        .map_err(|error| CheckoutFailed {
            reason: format!("its work volume was not made again: {error}"),
            refused: error.is_foreign(),
        })?;
    runtime
        .create_container(&job.spec)
        .map_err(|error| CheckoutFailed {
            reason: format!("its container was not made again: {error}"),
            refused: error.is_foreign(),
        })
}

/// The container this run's steps use, by the id an inspection answers now: the run's last
/// restart stops that one, and never one a later run makes at the name. `None` for a container
/// that is not this workspace's.
///
/// # Errors
/// Why the container could not be inspected.
pub(super) fn steps_container(job: &Job, container: &str) -> Result<Option<String>, String> {
    let found = job
        .runtime
        .container_owner(container)
        .map_err(|error| format!("the run's container could not be inspected: {error}"))?;
    Ok(
        matches!(&found.owner, crate::runtime::Owner::Workspace(owner) if *owner == job.spec.host)
            .then_some(found.id),
    )
}

/// Check the run out in its machine: a fresh `work` when the machine has run before, the mirror's
/// fetch and bundle, the bundle copied in, and the checkout commands. No step has started.
pub(super) fn check_out(
    job: &Job,
    supervision: &Supervision,
    container: &str,
    observed: &mut Observed,
) -> Result<(), CheckoutFailed> {
    if job.replace_work {
        replace_work(job, supervision, container).map_err(|failed| CheckoutFailed {
            reason: format!(
                "the machine's work volume was not replaced: {}",
                failed.reason
            ),
            refused: failed.refused,
        })?;
    }
    // One that cannot be inspected fails the checkout, as any runtime trouble does.
    observed.container_id = steps_container(job, container)?;
    let base = job
        .run
        .base
        .clone()
        .ok_or_else(|| "the run has no base".to_owned())?;
    let repository = job.config.repositories.get(&job.machine.repository);
    let branch = repository.map_or("main", |repository| repository.base.as_str());
    let bundle = job.dirs.bundle(&job.run.id);
    if let Some(dir) = bundle.parent() {
        std::fs::create_dir_all(dir)
            .map_err(|error| format!("cannot make {}: {error}", dir.display()))?;
    }
    let prepared = job
        .source
        .prepare(
            &job.machine.repository,
            &job.run.head,
            &base,
            branch,
            &bundle,
        )
        .map_err(|error| format!("the host's mirror did not fetch the run's commits: {error}"))?;
    observed.tree = Some(prepared.tree);
    let copied = job.runtime.copy_in(container, &bundle, BUNDLE_IN_MACHINE);
    let _ = std::fs::remove_file(&bundle);
    copied
        .map_err(|error| format!("the run's commits were not copied into the machine: {error}"))?;
    let work = job.config.machine.mounts.work.clone();
    let env = BTreeMap::from([
        ("GIT_CONFIG_GLOBAL".to_owned(), "/dev/null".to_owned()),
        ("GIT_TERMINAL_PROMPT".to_owned(), "0".to_owned()),
        // Only the image's system directories: `git` is the image's, whatever is on the user's.
        (
            "PATH".to_owned(),
            crate::runtime::HOST_PATH
                .trim_start_matches("PATH=")
                .to_owned(),
        ),
    ]);
    for args in checkout_commands(&work, BUNDLE_IN_MACHINE, &job.run.head, &base, branch) {
        if stopped(job, supervision) {
            return Ok(());
        }
        let spec = StepSpec {
            run: job.run.id.clone(),
            label: CHECKOUT_LABEL.to_owned(),
            args: args.clone(),
            env: env.clone(),
            workdir: None,
            timeout: CHECKOUT_TIMEOUT,
        };
        let exit = job
            .runtime
            .run_step(container, &spec, &observed.log)
            .map_err(|error| format!("the checkout did not run: {error}"))?;
        // The runtime ended only the checkout's `exec` at its timeout: what it left in the
        // container is stopped here.
        if let Some(error) = &exit.stop_error {
            observed.stop_failed_now(
                job,
                supervision,
                &RuntimeError::new(error.clone()),
                Held::Nothing,
            );
        } else if exit.timed_out {
            // The restart and the hold its failure sets share one hold of the step guard.
            super::under_restart_locks(job, supervision, |held| {
                if let Err(error) = supervision.restart_for_step(
                    job.runtime.as_ref(),
                    None,
                    container,
                    &job.spec.host,
                    &job.run.id,
                    supervision.step_number(&job.run.id).unwrap_or(0),
                ) {
                    observed.stop_failed_now(job, supervision, &error, held);
                }
            });
        }
        if exit.code != Some(0) {
            return Err(format!(
                "the checkout's `{}` exited with {}",
                args.get(3).map_or("git", String::as_str),
                exit.code
                    .map_or_else(|| "no code".to_owned(), |code| code.to_string())
            )
            .into());
        }
    }
    Ok(())
}
