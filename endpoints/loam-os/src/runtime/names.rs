//! What the host names and labels its containers and volumes by: the labels that say a machine's
//! and a workspace's (M1 step 8), the names it gives, and how a listing's label value is read.

use std::collections::BTreeMap;

/// The label on every container and volume the host makes; its value is the machine's id, or
/// [`CACHE_LABEL`] on a repository's shared cache.
pub const LABEL: &str = "dev.lushly.loam-os";

/// The label naming the workspace whose host made a container or volume: its value is the
/// workspace's own id (`h-` and 16 hexadecimal digits), made once and kept in its state
/// (`state/loamos/host-id`). Two workspaces can share one runtime, so a command acts only on what
/// carries its own workspace's id.
pub const HOST_LABEL: &str = "dev.lushly.loam-os.host";

/// Whether a label's value, as the engine's template answers it, names `host`: Docker answers an
/// empty string or `<no value>` for a label the object does not carry.
pub(super) fn owned_by(value: &str, host: &str) -> bool {
    !host.is_empty() && value.trim() == host
}

/// Whether a listing's value of [`HOST_LABEL`] says the object carries none: empty, or Docker's
/// `<no value>` for a label an object does not have.
pub(super) fn unlabelled_value(value: &str) -> bool {
    matches!(value.trim(), "" | "<no value>")
}

/// The value of [`LABEL`] on a legacy M1 repository-shared `downloads` volume (retired in M2
/// step 4, #4876; kept only to recognize and prune pre-upgrade volumes).
pub const CACHE_LABEL: &str = "cache";

/// The label `machine-create` puts on a machine's container and its own volumes, whose value is
/// the call's dispatch id (the host's draw, never a caller's text): after a crash between the
/// runtime and the record, the rebuild finds exactly what that call made, and nothing of another
/// workspace's host on the same runtime ([`super::Runtime::made_by`], M1 step 7). Never on the shared
/// cache, which no one call owns.
pub const MADE_BY_LABEL: &str = "dev.lushly.loam-os.made-by";

/// The label the session image carries when it has the step wrapper ([`super::STEP`], #3262):
/// its containers carry it too, and the host runs a step through the wrapper, and reads the codes
/// it kept, only in a container that does.
pub const STEP_EXITS_LABEL: &str = "dev.lushly.loam-os.step-exits";

/// The label the session image carries when its step wrapper also keeps each step's output and
/// can say whether a step still runs and follow it ([`super::STEP`]'s `--alive` and `--wait`,
/// #4464): the host takes up a step a restart left running only in a container that carries it as
/// well as [`STEP_EXITS_LABEL`].
pub const STEP_WAIT_LABEL: &str = "dev.lushly.loam-os.step-wait";

/// A machine's mounts, in the order the host makes them: the checkout, build output kept while
/// the machine lives, and package caches (the proposal's [A machine]).
///
/// [A machine]: ../../docs/features/active/loam-os/loam-os.proposal.md#a-machine
pub const MOUNTS: [&str; 3] = ["work", "build", "downloads"];

/// The mount whose volume was shared per repository in M1 (retired in M2 step 4, #4876: every
/// machine now gets a private `downloads` volume removed with the machine).
pub const SHARED_MOUNT: &str = "downloads";

/// The name of a machine's container.
pub fn container_name(machine: &str) -> String {
    format!("loam-os-{machine}")
}

/// The name of one of a machine's own volumes.
pub fn volume_name(machine: &str, mount: &str) -> String {
    format!("loam-os-{machine}-{mount}")
}

/// The name of one of a checkpoint's volumes (M2 step 2).
pub fn checkpoint_volume_name(checkpoint: &str, mount: &str) -> String {
    format!("loam-os-cp-{checkpoint}-{mount}")
}

/// A checkpoint's volumes by mount (`work`, `build`, `downloads`).
pub fn checkpoint_volumes(checkpoint: &str) -> BTreeMap<String, String> {
    MOUNTS
        .iter()
        .map(|mount| {
            (
                (*mount).to_owned(),
                checkpoint_volume_name(checkpoint, mount),
            )
        })
        .collect()
}

/// The name of the short-lived helper container that reflink-copies a checkpoint's volumes.
pub fn checkpoint_helper_name(operation: &str, id: &str) -> String {
    format!("loam-os-cp-{operation}-{id}")
}

/// The name of a legacy M1 repository-shared `downloads` volume in the workspace `host` (retired
/// in M2 step 4, #4876; kept to recognize and prune pre-upgrade volumes).
pub fn cache_volume_name(repository: &str, host: &str) -> String {
    format!("loam-os-cache-{host}-{repository}")
}

/// Whether `volume` is named like a legacy M1 shared `downloads` cache volume.
#[must_use]
pub fn is_legacy_cache_volume(volume: &str) -> bool {
    volume.starts_with("loam-os-cache-")
}

/// A machine's volumes by mount: private `work`, `build` and `downloads` volumes owned by this
/// machine alone (M2 step 4 retires the shared `downloads` cache).
pub fn machine_volumes(machine: &str, _repository: &str, _host: &str) -> BTreeMap<String, String> {
    MOUNTS
        .iter()
        .map(|mount| ((*mount).to_owned(), volume_name(machine, mount)))
        .collect()
}

/// Whose labels a container carries, as one inspection read them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Owner {
    /// [`HOST_LABEL`] with this value: the workspace of that id's.
    Workspace(String),
    /// [`LABEL`] and no [`HOST_LABEL`]: made by a host from before the workspace's id (M1 step 8).
    Unlabelled,
    /// No [`LABEL`]: not Loam OS's at all, whatever its name.
    NotLoam,
}

/// A container's id and [`Owner`], from one inspection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerOwner {
    /// The id the runtime answered, which names this container and no other made since.
    pub id: String,
    /// Whose labels it carries.
    pub owner: Owner,
}

/// A container this workspace owns, as one inspection found it: the only thing a restart takes
/// ([`super::Runtime::restart`]), so no container is ever restarted by its name. Only
/// [`stop_owned`] makes one, from an inspection that showed this workspace's id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnedContainer {
    id: String,
}

impl OwnedContainer {
    /// The id the inspection answered.
    pub fn id(&self) -> &str {
        &self.id
    }
}

/// Why [`stop_owned`] stopped nothing: its inspection failed, so nothing is known of whose the
/// container is, or the restart failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StopError {
    /// The container could not be inspected (or is gone: [`super::RuntimeError::is_missing`]).
    Inspect(super::RuntimeError),
    /// It was this workspace's, and the restart failed.
    Restart(super::RuntimeError),
}

impl std::fmt::Display for StopError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Inspect(error) => write!(f, "the container could not be inspected: {error}"),
            Self::Restart(error) => write!(f, "{error}"),
        }
    }
}

impl StopError {
    /// The runtime's error either way.
    pub fn into_error(self) -> super::RuntimeError {
        match self {
            Self::Inspect(error) | Self::Restart(error) => error,
        }
    }
}

/// Stop what runs in the container `name` only when it carries the workspace `host`'s id, by
/// the id its inspection answered: `Ok(None)` when stopped, and `Ok(Some(owner))`, nothing
/// stopped, when it is another's. Every stop the host makes goes through it (M1 step 8).
///
/// # Errors
/// A [`StopError`] when the inspection or the restart failed.
pub fn stop_owned(
    runtime: &dyn super::Runtime,
    name: &str,
    host: &str,
) -> Result<Option<Owner>, StopError> {
    let inspected = runtime.container_owner(name).map_err(StopError::Inspect)?;
    match inspected.owner {
        Owner::Workspace(id) if !host.is_empty() && id == host => {
            match runtime.restart(&OwnedContainer {
                id: inspected.id.clone(),
            }) {
                Ok(()) => Ok(None),
                // Refused because the container is being removed: stopped once an inspection by
                // its name answers it missing, the evidence a hold's release takes (#4321).
                Err(error)
                    if error.is_removing() && removed_soon(runtime, name, None, REMOVAL_WAIT) =>
                {
                    Ok(None)
                }
                // Gone between the inspection and the restart (#6286): stopped only once a
                // second inspection by its name answers it missing too.
                Err(error)
                    if error.is_missing()
                        && matches!(runtime.container_owner(name), Err(again) if again.is_missing()) =>
                {
                    Ok(None)
                }
                Err(error) => Err(StopError::Restart(error)),
            }
        }
        owner => Ok(Some(owner)),
    }
}

/// How long a stop refused because its container is being removed waits for the removal to
/// finish before it is held as unconfirmed (#4321). A supervisor's stop of a run still active waits
/// under its machine's step guard alone, holding up no other machine (#3409); the others wait
/// under the host's lifecycle lock, so one stop's wait is well inside a call's 25-second deadline (the rebuild does not try such a stop twice);
/// a removal that outlives it holds, as any stop the runtime does not confirm, and a destroy
/// releases it.
pub(crate) const REMOVAL_WAIT: std::time::Duration = std::time::Duration::from_secs(8);

/// How often [`removed_soon`] asks.
const REMOVAL_POLL: std::time::Duration = std::time::Duration::from_millis(250);

/// Whether the container `name`, refused a restart because it is being removed, is shown gone
/// within `wait`: an inspection by its name answers there is no such container, or, for `same`,
/// that the container at the name is another (made since, as a later run makes its own). Only
/// that positive evidence counts (M1 step 8); an inspection that fails is asked again.
pub(crate) fn removed_soon(
    runtime: &dyn super::Runtime,
    name: &str,
    same: Option<&str>,
    wait: std::time::Duration,
) -> bool {
    let until = std::time::Instant::now() + wait;
    loop {
        match runtime.container_owner(name) {
            Err(error) if error.is_missing() => return true,
            Ok(found) if same.is_some_and(|id| id != found.id) => return true,
            _ => {}
        }
        if std::time::Instant::now() >= until {
            return false;
        }
        std::thread::sleep(REMOVAL_POLL);
    }
}

/// What became of a stop of the very container a run used ([`stop_same`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SameStop {
    /// It was restarted.
    Stopped,
    /// It is gone, or another container is at the name now: nothing of the run runs on.
    Gone,
    /// It is there and not this workspace's: never stopped.
    NotOurs(Owner),
}

/// Stop what runs in the container `name` only when it is still the container of id `id` and
/// carries the workspace `host`'s id, restarting it by that id: a container made at the name
/// since (a later run's) is never touched, and counts as this one gone.
///
/// # Errors
/// A [`StopError`] when the inspection (other than "no such container") or the restart failed.
pub fn stop_same(
    runtime: &dyn super::Runtime,
    name: &str,
    host: &str,
    id: &str,
) -> Result<SameStop, StopError> {
    let inspected = match runtime.container_owner(name) {
        Ok(inspected) => inspected,
        Err(error) if error.is_missing() => return Ok(SameStop::Gone),
        Err(error) => return Err(StopError::Inspect(error)),
    };
    if inspected.id != id {
        return Ok(SameStop::Gone);
    }
    match inspected.owner {
        Owner::Workspace(owner) if !host.is_empty() && owner == host => {
            match runtime.restart(&OwnedContainer {
                id: inspected.id.clone(),
            }) {
                Ok(()) => Ok(SameStop::Stopped),
                // Being removed: gone once an inspection shows it (#4321), as [`stop_owned`].
                Err(error)
                    if error.is_removing()
                        && removed_soon(runtime, name, Some(id), REMOVAL_WAIT) =>
                {
                    Ok(SameStop::Gone)
                }
                // Gone between the inspection and the restart (#6286): the restart is by the
                // container's own id, so the answer is about no other.
                Err(error) if error.is_missing() => Ok(SameStop::Gone),
                Err(error) => Err(StopError::Restart(error)),
            }
        }
        owner => Ok(SameStop::NotOurs(owner)),
    }
}

/// Stop the container `name` without restarting it, only when it carries the workspace `host`'s
/// id, by the id its inspection answered: `Ok(None)` when stopped, and `Ok(Some(owner))`, nothing
/// stopped, when it is another's (M2 step 3, `checkpoint-create`).
///
/// # Errors
/// A [`StopError`] when the inspection or the stop failed.
pub fn halt_owned(
    runtime: &dyn super::Runtime,
    name: &str,
    host: &str,
) -> Result<Option<Owner>, StopError> {
    let inspected = runtime.container_owner(name).map_err(StopError::Inspect)?;
    match inspected.owner {
        Owner::Workspace(id) if !host.is_empty() && id == host => runtime
            .halt(&OwnedContainer { id: inspected.id })
            .map(|()| None)
            .map_err(StopError::Restart),
        owner => Ok(Some(owner)),
    }
}

/// [`stop_owned`] as one result: a container that is another's is an error carrying its
/// warning's code ([`super::RuntimeError::warning`]), so its stop stays unconfirmed and holds.
///
/// # Errors
/// A [`super::RuntimeError`] when nothing was stopped.
pub fn stop_container(
    runtime: &dyn super::Runtime,
    name: &str,
    host: &str,
) -> Result<(), super::RuntimeError> {
    match stop_owned(runtime, name, host) {
        Ok(None) => Ok(()),
        Ok(Some(owner)) => {
            let (code, message) = not_ours(name, &owner);
            Err(super::RuntimeError::not_ours(code, message))
        }
        Err(error) => Err(error.into_error()),
    }
}

/// The warning a rebuild gives for a machine whose container carries no workspace's id: made by
/// a host from before M1 step 8, so left held, as it was, for the operator.
pub const CONTAINER_UNOWNED: &str = "CONTAINER_UNOWNED";

/// The warning for a machine whose recorded container carries another workspace's id: that
/// workspace's to resolve, never removed or stopped here.
pub const CONTAINER_FOREIGN: &str = "CONTAINER_FOREIGN";

/// What a host says of machine's container `container` that carries `owner`'s labels, not this
/// workspace's: the warning's code and its message, telling a container from before the
/// workspace's id (destroy or drain advice) from another workspace's (resolve it there).
pub fn not_ours(container: &str, owner: &Owner) -> (&'static str, String) {
    match owner {
        Owner::Unlabelled => (
            CONTAINER_UNOWNED,
            format!(
                "the machine's container `{container}` carries no workspace's id (a host from before M1 step 8 made it), so this host neither stops nor removes it and the machine stays held: remove the container with the runtime (`docker rm --force {container}`) and destroy the machine with machine-destroy; drain or destroy machines before upgrading a host"
            ),
        ),
        Owner::Workspace(other) => (
            CONTAINER_FOREIGN,
            format!(
                "the container `{container}` this machine's record names carries workspace `{other}`'s id: it is that workspace's, so this host never stops or removes it and the machine stays held; resolve it from workspace `{other}`'s host"
            ),
        ),
        Owner::NotLoam => (
            CONTAINER_UNOWNED,
            format!(
                "the container named `{container}` is not Loam OS's (it carries no Loam OS label), so this host never stops or removes it, and while it is at the name nothing shows the machine's own container gone, so the machine stays held: once it is checked, remove it with the runtime (`docker rm --force {container}`) and destroy the machine with machine-destroy"
            ),
        ),
    }
}
