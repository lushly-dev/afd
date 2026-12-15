//! `machine-destroy` and runtime object removal for [`Machines`].

use std::collections::BTreeMap;
use std::sync::Arc;

use serde_json::{Value, json};
use umbel_sdk::{Cx, Outcome, failure, success};

use super::{
    CONTAINER_UNRECORDED, DestroyInput, Machines, actor, gb, iso, naming, not_found, now_ms, parse,
    records_unreadable, records_unwritable, runtime_unavailable, unrecorded,
};
use crate::records::{ActorRecord, MachineRecord, MachineState, RunRecord, RunState};
use crate::runtime::{Disk, is_legacy_cache_volume};

/// What a destroy removed.
pub(super) struct Removed {
    pub(super) container: bool,
    pub(super) volumes: Vec<String>,
    /// `None` when the runtime could not say what its objects held.
    pub(super) freed_gb: Option<f64>,
    /// The warning's code and message when the machine was left `broken`, not destroyed: its
    /// container is still there and not this workspace's, and a run's stop held on it needs
    /// that container gone ([`Machines::remove`]).
    pub(super) held: Option<(&'static str, String)>,
    /// Whether anything was removed or written: false for a repeated destroy of a machine already
    /// held as it says.
    pub(super) changed: bool,
}

impl Machines<'_> {
    /// `machine-destroy`.
    pub(crate) fn destroy(&self, input: Value, cx: &Cx) -> Outcome {
        match self.try_destroy(input, cx) {
            Ok(outcome) | Err(outcome) => outcome,
        }
    }

    fn try_destroy(&self, input: Value, cx: &Cx) -> Result<Outcome, Outcome> {
        let input: DestroyInput = parse(input)?;
        if !is_record_id(&input.id) {
            return Err(not_found(&input.id));
        }
        // The machine's step guard before the shared lock, as every restart of its container
        // takes it: no restart's check that the machine is active meets a destroy midway (#3409).
        // Only for a machine there is: an id that names none makes no guard.
        let guard = match self.supervision {
            Some(supervision) => match self.records.machine(&input.id) {
                Ok(Some(_)) => Some(supervision.step_guard(&input.id)),
                Ok(None) => return Err(not_found(&input.id)),
                Err(error) => return Err(records_unreadable(&error)),
            },
            None => None,
        };
        let _guarded = guard.as_deref().map(|guard| {
            guard
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
        });
        let _held = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let record = match self.records.machine(&input.id) {
            Ok(Some(record)) => record,
            Ok(None) => return Err(not_found(&input.id)),
            Err(error) => return Err(records_unreadable(&error)),
        };
        if !record.state.is_active() {
            return Ok(success(json!({
                "destroyed": true,
                "changed": false,
                "freedGb": 0,
                "removed": { "container": false, "volumes": [] },
            }))
            .with_no_change());
        }
        let runs = self
            .records
            .machine_runs(&record.id)
            .map_err(|error| records_unreadable(&error))?;
        let running: Vec<&RunRecord> = runs
            .iter()
            .filter(|run| run.machine == record.id && run.state == RunState::Running)
            .collect();
        // A machine held for a stop that was not confirmed is busy with no run running: an
        // operator's destroy is how its hold is released, so it needs no `force`.
        let held_only = record.stop_pending && running.is_empty();
        if ((record.state == MachineState::Busy && !held_only) || !running.is_empty())
            && !input.force
        {
            let ids: Vec<&str> = running.iter().map(|run| run.id.as_str()).collect();
            return Err(failure(
                "RUN_ACTIVE",
                &format!("machine `{}` has a run active", record.id),
                "Stop the run with run-stop and wait for it with run-wait, then destroy the machine; or pass force: true to destroy it with the run.",
            )
            .with_error_details(json!({ "machineId": record.id, "runs": ids })));
        }
        if let Some(checkpoint) = &record.checkpointing
            && !input.force
        {
            return Err(failure(
                "CHECKPOINT_IN_PROGRESS",
                &format!(
                    "machine `{}` is reserved while checkpoint `{checkpoint}` is being created",
                    record.id
                ),
                "Wait for checkpoint-create to finish before destroying this machine, or pass force: true to abort it.",
            )
            .with_retryable(true)
            .with_error_details(json!({ "machineId": record.id, "checkpoint": checkpoint })));
        }
        // The reaper's own destroy, read under this lock: a machine that took a hold since its
        // scan (a stop or a settle still to carry out, or a run the active index names, cancelled
        // without the runtime confirming its stop) is left for a later round. An operator's
        // destroy of such a machine goes ahead: it is how a refused stop is resolved.
        let call = cx.call();
        if call.actor_kind == "service"
            && call.actor_id.as_deref() == Some(crate::reaper::REAPER)
            && !input.force
        {
            let held: Vec<String> = self
                .records
                .active_machine_runs(&record.id)
                .map_err(|error| records_unreadable(&error))?
                .into_iter()
                .map(|run| run.id)
                .collect();
            if record.stop_pending || record.settling.is_some() || !held.is_empty() {
                return Err(failure(
                    "RUN_ACTIVE",
                    &format!(
                        "machine `{}` holds a stop or a settle still to carry out",
                        record.id
                    ),
                    "The reaper tries again at a later round, once the hold is resolved.",
                )
                .with_error_details(json!({ "machineId": record.id, "runs": held })));
            }
        }
        let now = now_ms(cx)?;
        let mut record = record;
        if let Some(checkpoint) = record.checkpointing.take() {
            // Forced destroy during checkpoint creation: persist cancellation before touching
            // runtime objects so `checkpoint-create` cannot commit `Ready` if volume removal fails,
            // and remove the copy helper container so it releases its source volume mounts.
            self.records.put_machine(&record).map_err(|error| {
                records_unwritable(&error, "the checkpoint cancellation could not be recorded")
            })?;
            let helper = crate::runtime::checkpoint_helper_name("create", &checkpoint);
            let _ = self.runtime.remove_container(&helper, self.host);
        }
        let actor = actor(cx);
        let removed = self.remove(&record, &running, &actor, now, input.reason.as_deref())?;
        if let Some((code, message)) = &removed.held {
            let answer = success(json!({
                "destroyed": false,
                "changed": removed.changed,
                "freedGb": removed.freed_gb,
                "removed": { "container": removed.container, "volumes": removed.volumes },
            }));
            let answer = if removed.changed {
                naming(answer, "machine", &record.id)
            } else {
                answer.with_no_change()
            };
            return Ok(answer.with_warning(code, message));
        }
        Ok(naming(
            success(json!({
                "destroyed": true,
                "changed": true,
                "freedGb": removed.freed_gb,
                "removed": { "container": removed.container, "volumes": removed.volumes },
            })),
            "machine",
            &record.id,
        ))
    }

    /// Remove a machine's container and its private volumes, end the runs it cut short, then
    /// record it destroyed, in that order, so a repeat after any failure finishes the work: the
    /// machine stays active in its record until everything else is done. Legacy M1 shared cache
    /// volumes are left for `host-prune` once no active machine mounts them. What was already
    /// gone is not listed.
    pub(super) fn remove(
        &self,
        record: &MachineRecord,
        running: &[&RunRecord],
        actor: &ActorRecord,
        now: i64,
        reason: Option<&str>,
    ) -> Result<Removed, Outcome> {
        // A record that names no container gives nothing to inspect or remove by: nothing of it
        // is removed or released, and it is held, broken, for an operator (#3675).
        // A run still running in it (a forced destroy) is held too, on its own record, and not
        // ended: nothing of it was stopped.
        if record.container.is_none() {
            let mut held = record.clone();
            held.state = MachineState::Broken;
            held.reason = Some(unrecorded(&record.id));
            held.stop_pending = true;
            let mut changed = held != *record;
            if changed {
                self.records.put_machine(&held).map_err(|error| {
                    records_unwritable(&error, "its record names no container and is unchanged")
                })?;
            }
            for run in running {
                let mut kept = (*run).clone();
                kept.stop_unconfirmed = Some(true);
                kept.stop.get_or_insert_with(|| crate::records::StopRecord {
                    code: "STOP_UNCONFIRMED".to_owned(),
                    message: unrecorded(&record.id),
                });
                if kept != **run {
                    self.records.put_run(&kept).map_err(|error| {
                        records_unwritable(
                            &error,
                            "its record names no container, and a run of it is not yet held",
                        )
                    })?;
                    changed = true;
                }
            }
            return Ok(Removed {
                container: false,
                volumes: Vec::new(),
                freed_gb: None,
                held: Some((CONTAINER_UNRECORDED, unrecorded(&record.id))),
                changed,
            });
        }
        // What it frees, from the host's last measure: a destroy never waits for one (src/disk.rs).
        let sizes = self.disk.last();
        let removed = self.remove_objects(record, sizes.as_ref());
        self.disk.invalidate();
        // What was removed reaches the host's own disk only after a trim in the runtime's
        // virtual machine; it runs on a thread of its own, so the destroy does not wait for it.
        self.trimmer.trim(Arc::clone(self.runtime));
        let (container, volumes, freed) = removed?;
        // Once the runtime has no container of this machine, nothing of a run whose stop it did
        // not confirm can still run: that hold is cleared on the runs before the machine is
        // recorded destroyed, so a failed write is finished by the destroy's repeat (#3240). A
        // container another workspace's id or none labels is still there, and keeps it.
        let gone = self.container_gone(record, container)?;
        if !gone
            && let Some(name) = &record.container
            && (record.stop_pending
                || self
                    .records
                    .active_machine_runs(&record.id)
                    .map_err(|error| records_unreadable(&error))?
                    .iter()
                    .any(|run| run.stop_unconfirmed == Some(true)))
        {
            // A run's stop is held on a container that is still there and not this workspace's
            // to remove: the machine is not recorded destroyed, and keeps its container's name
            // and the hold, `broken`, so a destroy once the container is gone confirms it and
            // finishes. Its runs stay as they are.
            // Only an inspection that answered says whose it is: one that failed keeps the hold
            // and the record as they are, and the destroy is the runtime's to repeat.
            let owner = self
                .runtime
                .container_owner(name)
                .map_err(|error| runtime_unavailable(self.runtime.as_ref(), &error))?
                .owner;
            let held = crate::recover::not_ours(name, &owner);
            let mut broken = record.clone();
            broken.state = MachineState::Broken;
            broken.reason = Some(held.1.clone());
            let wrote = broken != *record;
            if wrote {
                self.records.put_machine(&broken).map_err(|error| {
                    records_unwritable(
                        &error,
                        "its container is still there, and its record is unchanged",
                    )
                })?;
            }
            // A repeat that finds it so, and removes nothing, changes nothing.
            let changed = wrote || container || !volumes.is_empty();
            return Ok(Removed {
                container,
                volumes,
                freed_gb: sizes.map(|_| gb(freed)),
                held: Some(held),
                changed,
            });
        }
        // The container is confirmed gone: the machine's hold and its runs' holds are released,
        // before it is recorded destroyed, so a failed write is finished by the destroy's repeat.
        if gone {
            let held = self
                .records
                .active_machine_runs(&record.id)
                .map_err(|error| records_unreadable(&error))?;
            for mut run in held {
                if run.stop_unconfirmed == Some(true) {
                    run.stop_unconfirmed = None;
                    self.records.put_run(&run).map_err(|error| {
                        records_unwritable(
                            &error,
                            "the machine's container is removed, and a run's record still holds its stop as unconfirmed",
                        )
                    })?;
                }
            }
        }
        // A destroy that cuts runs short ends them: they did not pass.
        for run in running {
            if let Some(supervision) = self.supervision {
                supervision.cancel(&run.id);
            }
            let mut ended = (*run).clone();
            ended.state = RunState::Cancelled;
            // Read before the holds were released above: the container is gone, so a hold the
            // run took while its step ran goes too, and is not written back (#3675).
            if gone {
                ended.stop_unconfirmed = None;
            }
            ended.reason = Some("its machine was destroyed".to_owned());
            ended.ended_at = Some(iso(now));
            self.records.put_run(&ended).map_err(|error| {
                records_unwritable(
                    &error,
                    "the machine's container and volumes are removed, and its run's record and its own still say they are active",
                )
            })?;
        }
        let mut destroyed = record.clone();
        destroyed.state = MachineState::Destroyed;
        destroyed.destroyed_at = Some(iso(now));
        destroyed.destroyed_by = Some(actor.clone());
        destroyed.reason = reason.map(str::to_owned);
        destroyed.container = None;
        destroyed.volumes = BTreeMap::new();
        destroyed.baseline_bytes = BTreeMap::new();
        destroyed.stop_pending = false;
        destroyed.settling = None;
        destroyed.checkpointing = None;
        self.records.put_machine(&destroyed).map_err(|error| {
            records_unwritable(
                &error,
                "its container and volumes are removed and its record still says it is active",
            )
        })?;
        if let Some(supervision) = self.supervision {
            supervision.ended();
        }
        Ok(Removed {
            container,
            volumes,
            freed_gb: sizes.map(|_| gb(freed)),
            held: None,
            changed: true,
        })
    }

    /// Whether the runtime has no container of `record` left, on positive evidence only:
    /// `removed` by this destroy, by the id its inspection answered, or an inspection by its name
    /// that answers there is no such container. A listing by label is no such evidence: a
    /// container with no Loam OS label at the name is in none, and is still there.
    fn container_gone(&self, record: &MachineRecord, removed: bool) -> Result<bool, Outcome> {
        // No name, nothing to inspect: never evidence ([`CONTAINER_UNRECORDED`]).
        let Some(name) = &record.container else {
            return Ok(false);
        };
        if removed {
            return Ok(true);
        }
        match self.runtime.container_owner(name) {
            Ok(_) => Ok(false),
            Err(error) if error.is_missing() => Ok(true),
            Err(error) => Err(runtime_unavailable(self.runtime.as_ref(), &error)),
        }
    }

    /// Remove a machine's container and its own volumes: whether the container went, the
    /// mounts whose volumes went, and the bytes `sizes` says they held.
    fn remove_objects(
        &self,
        record: &MachineRecord,
        sizes: Option<&Disk>,
    ) -> Result<(bool, Vec<String>, u64), Outcome> {
        let mut freed = 0_u64;
        let mut container = false;
        if let Some(name) = &record.container {
            container = self
                .runtime
                .remove_container(name, self.host)
                .map_err(|error| runtime_unavailable(self.runtime.as_ref(), &error))?;
            if container {
                freed += sizes
                    .and_then(|disk| disk.containers.get(name))
                    .copied()
                    .unwrap_or(0);
            }
        }
        let mut volumes = Vec::new();
        for mount in crate::runtime::MOUNTS {
            let Some(name) = record.volumes.get(mount) else {
                continue;
            };
            // Legacy M1 shared cache volumes are left alone here so destroying one pre-upgrade
            // machine never removes a volume another still mounts; `host-prune` removes the old
            // volume once no active machine mounts it (M2 step 4).
            if is_legacy_cache_volume(name) {
                continue;
            }
            if self
                .runtime
                .remove_volume(name, self.host)
                .map_err(|error| runtime_unavailable(self.runtime.as_ref(), &error))?
            {
                let baseline = record.baseline_bytes.get(mount).copied().unwrap_or(0);
                let bytes = sizes
                    .and_then(|disk| disk.volumes.get(name))
                    .copied()
                    .unwrap_or(0)
                    .saturating_sub(baseline);
                freed = freed.saturating_add(bytes);
                volumes.push(mount.to_owned());
            }
        }
        Ok((container, volumes, freed))
    }
}

use crate::records::is_record_id;
