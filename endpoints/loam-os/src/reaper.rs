//! The reaper (M1 step 8, #2920): long-lived work the binary's `main` runs beside the server and
//! the supervisor (the proposal's [The host]). On a schedule it destroys each machine that is
//! idle past its `expiresAt`, and less often it prunes ([`crate::prune`]), so a machine a caller
//! forgets ends and a year of use never fills the disk.
//!
//! It acts only by calling commands through the host's registry as the `service` actor
//! [`REAPER`] ([`crate::call_as_service`]): `machine-destroy`, never with `force`, and
//! `host-prune`. So each of its actions has a dispatch id of its own and is in the journal and the
//! event log beside its callers' (job 11), and a machine with a run in progress is never
//! destroyed: `machine-destroy` refuses it with `RUN_ACTIVE` under the lock `run-start` takes, and
//! the reaper leaves it for a later round, after the run has ended.
//!
//! It reads the machines' records to choose, and the host's clock (the one every call gets) to
//! say what has expired, so it chooses as a call would.
//!
//! [The host]: ../../docs/features/active/loam-os/loam-os.proposal.md#the-host

use std::collections::BTreeSet;
use std::io::Write as _;
use std::sync::Arc;
use std::time::Duration;

use afd::{Actor, ActorKind, CommandResult};
use serde_json::{Value, json};

use crate::prune::instant;
use crate::records::{MachineState, Records};

/// The reaper's actor id, as the journal and the event log name it.
pub const REAPER: &str = "reaper";

/// How often the reaper looks for idle machines past their time by default. A machine lives at
/// least a minute (`ttl_minutes`), so it is destroyed within about a minute of its expiry.
pub const DEFAULT_REAP_EVERY: Duration = Duration::from_secs(60);

/// How often the reaper calls `host-prune` by default, the first time one interval after the
/// host starts: keeping times are days, and leftovers come only from a crash or a removal that
/// failed.
pub const DEFAULT_PRUNE_EVERY: Duration = Duration::from_secs(60 * 60);

/// The reason the reaper gives each machine it destroys, kept on the machine's record.
pub const EXPIRED: &str = "expired: idle past its expiresAt";

/// The reaper: the records it chooses from, and how often it reaps and prunes.
#[derive(Clone)]
pub struct Reaper {
    records: Arc<dyn Records>,
    every: Duration,
    prune_every: Duration,
}

impl std::fmt::Debug for Reaper {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Reaper")
            .field("every", &self.every)
            .field("prune_every", &self.prune_every)
            .finish_non_exhaustive()
    }
}

/// What one round of reaping did.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Reaped {
    /// The machines it destroyed, by id.
    pub destroyed: Vec<String>,
    /// The machines past their time it left because a run was active in them.
    pub left: Vec<String>,
}

/// Say `message` on standard error, never panicking when it cannot be written.
fn say(message: &str) {
    let _ = writeln!(std::io::stderr(), "loam-os: the reaper {message}");
}

impl Reaper {
    /// A reaper choosing from `records`, the records the plugin keeps
    /// ([`crate::LoamOs::with_records`]), on the default schedule.
    pub fn new(records: Arc<dyn Records>) -> Self {
        Self {
            records,
            every: DEFAULT_REAP_EVERY,
            prune_every: DEFAULT_PRUNE_EVERY,
        }
    }

    /// The reaper, reaping every `every` and pruning every `prune_every` instead, each at least a
    /// millisecond.
    #[must_use]
    pub fn with_schedule(mut self, every: Duration, prune_every: Duration) -> Self {
        self.every = every.max(Duration::from_millis(1));
        self.prune_every = prune_every.max(Duration::from_millis(1));
        self
    }

    /// Reap every [`DEFAULT_REAP_EVERY`] (the first round at once, so a machine that expired
    /// while the host was down goes when it starts) and prune every [`DEFAULT_PRUNE_EVERY`], or
    /// as [`Self::with_schedule`] set, through `host`'s registry. It runs as long as the server
    /// beside it: the binary's `main` ends both together.
    pub async fn run(self, host: &umbel::Host) {
        let mut reaping = tokio::time::interval(self.every);
        reaping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut pruning = tokio::time::interval_at(
            tokio::time::Instant::now() + self.prune_every,
            self.prune_every,
        );
        pruning.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = reaping.tick() => {
                    self.reap(host).await;
                }
                _ = pruning.tick() => {
                    let result = self.prune(host).await;
                    if let Some(error) = result.error {
                        say(&format!("could not prune: {}: {}", error.code, error.message));
                    }
                }
            }
        }
    }

    /// One round: destroy each machine that is `ready` or `broken` and past its `expiresAt` on
    /// the host's clock, calling `machine-destroy` as [`REAPER`]. A `busy` one is left, as is one
    /// whose stop is not yet confirmed (`stopPending`) or whose run's end is still being settled
    /// (`settling`, M1 step 7), and one `machine-destroy` finds a run active in; a machine whose
    /// record keeps no expiry is never chosen.
    pub async fn reap(&self, host: &umbel::Host) -> Reaped {
        let now = host
            .context(Actor::new(ActorKind::Service).with_id(REAPER))
            .clock()
            .now();
        let records = Arc::clone(&self.records);
        // The records are files: read off the async runtime, as the supervisor's work is. With
        // the machines, those the active index names (#3247): a run cancelled without the runtime
        // confirming its stop (#3240) may still run there. One whose index cannot be read is held.
        let read = tokio::task::spawn_blocking(move || {
            let machines = records.machines()?;
            let held: BTreeSet<String> = machines
                .iter()
                .filter(|machine| machine.state.is_active())
                .filter(|machine| {
                    records
                        .active_machine_runs(&machine.id)
                        .map_or(true, |runs| !runs.is_empty())
                })
                .map(|machine| machine.id.clone())
                .collect();
            Ok::<_, crate::records::RecordsError>((machines, held))
        });
        let (machines, held) = match read.await {
            Ok(Ok(read)) => read,
            Ok(Err(error)) => {
                say(&format!("could not read the machines' records: {error}"));
                return Reaped::default();
            }
            Err(error) => {
                say(&format!("could not read the machines' records: {error}"));
                return Reaped::default();
            }
        };
        let past: Vec<_> = machines
            .iter()
            .filter(|machine| machine.state.is_active())
            .filter(|machine| instant(machine.expires_at.as_deref()).is_some_and(|at| at <= now))
            .collect();
        let mut reaped = Reaped::default();
        // A busy machine has a run in progress, one with a stop or a settle still to carry out may
        // still have one, and one reserved for checkpoint creation is being copied: left, and not
        // even asked about.
        let mut expired = Vec::new();
        for machine in past {
            if machine.state == MachineState::Busy
                || machine.stop_pending
                || machine.settling.is_some()
                || machine.checkpointing.is_some()
                || held.contains(&machine.id)
            {
                reaped.left.push(machine.id.clone());
            } else {
                expired.push(machine.id.clone());
            }
        }
        expired.sort();
        reaped.left.sort();
        for id in expired {
            let result = crate::call_as_service(
                host,
                REAPER,
                "machine-destroy",
                json!({ "id": id, "reason": EXPIRED }),
            )
            .await;
            match (&result.error, &result.data) {
                (None, Some(data)) if data["changed"] == json!(true) => reaped.destroyed.push(id),
                (None, _) => {}
                // A run or checkpoint create began after the records were read: it is left until
                // it finishes.
                (Some(error), _)
                    if error.code == "RUN_ACTIVE" || error.code == "CHECKPOINT_IN_PROGRESS" =>
                {
                    reaped.left.push(id);
                }
                (Some(error), _) => {
                    say(&format!(
                        "could not destroy machine `{id}`: {}: {}",
                        error.code, error.message
                    ));
                }
            }
        }
        reaped
    }

    /// Call `host-prune` as [`REAPER`]: what the prune answered.
    pub async fn prune(&self, host: &umbel::Host) -> CommandResult<Value> {
        crate::call_as_service(host, REAPER, "host-prune", json!({})).await
    }
}
