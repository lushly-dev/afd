//! The host's erasure sweep (phase 5 specification, section 8.5; D120, owner decision 11).
//!
//! A forget or an erase appends, in the memory transaction that removes the erased rows, an entry
//! to its space's erasure log ([`umbel_store::outbox`]). The drain hands each entry an instance has
//! not swept to that instance's [`CompiledPlugin::erasure_sweep`], with services from
//! [`super::Services::host_call`], and records the instance's progress only when the sweep
//! answered a success, so a crash or a failure sweeps it again; the sweep is idempotent. An
//! instance that was disabled, is new, or was restored from a copy sweeps what it has not seen.
//!
//! **Who.** Only the knowledge plugin's instances ([`SWEEPING_PLUGINS`]): D120 admits a knowledge
//! sweep, and a plugin's own `sweeps_erasures` does not choose itself in.
//!
//! **When.** At open (the host's seal), after a call that erased memory (the plugin gate, from the
//! call's ledger), and before a call of a sweeping instance's command that reads its drafts
//! ([`CompiledPlugin::sweep_before`]), in the call's spaces: so such a read never sees a draft
//! whose source is gone, also when another process erased it.
//!
//! **Reach.** The sweep is no registered command: no surface, batch, pipeline or library call of
//! the registry reaches it, and only the host sets `host_task`. Under it the record services admit
//! the instance's own `proposal` records whatever their access set, and nothing else. The host
//! keeps a typed receipt of the four counts the sweep answers, and logs that alone.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use serde_json::Value;
use umbel_sdk::HostTask;
use umbel_store::outbox::ErasureNotice;

use super::compiled::CompiledPlugin;
use super::grants::Services;
use crate::store::Hub;
use crate::workspace::SpaceId;

/// The plugins whose instances the host sweeps (D120: the knowledge sweep).
pub(crate) const SWEEPING_PLUGINS: &[&str] = &["knowledge"];

/// The entries one drain reads from a space's log at a time.
#[cfg_attr(
    not(any(feature = "store-embedded", feature = "store-postgres")),
    allow(dead_code)
)]
const PAGE: u32 = 16;

/// One loaded instance of a compiled plugin that the host sweeps.
#[derive(Clone)]
pub(crate) struct ErasureSweeper {
    pub instance: String,
    pub plugin: Arc<dyn CompiledPlugin>,
    pub services: Services,
    /// The spaces the instance is enabled for.
    pub spaces: Vec<SpaceId>,
    /// The instance's commands that read its drafts, before which the host sweeps.
    pub before: Vec<String>,
}

impl ErasureSweeper {
    /// The sweeper of an instance of `plugin_id`, when it is one of [`SWEEPING_PLUGINS`] and
    /// its compiled plugin sweeps erasures. `commands` are its manifest's command names.
    pub(crate) fn of(
        (instance, plugin_id): (&str, &str),
        plugin: Option<&Arc<dyn CompiledPlugin>>,
        services: &Services,
        spaces: &[SpaceId],
        commands: &[String],
    ) -> Option<Self> {
        if !SWEEPING_PLUGINS.contains(&plugin_id) {
            return None;
        }
        let plugin = plugin.filter(|plugin| plugin.sweeps_erasures())?;
        Some(Self {
            instance: instance.to_owned(),
            plugin: Arc::clone(plugin),
            services: services.clone(),
            spaces: spaces.to_vec(),
            before: commands
                .iter()
                .filter(|command| plugin.sweep_before(command))
                .cloned()
                .collect(),
        })
    }
}

impl std::fmt::Debug for ErasureSweeper {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ErasureSweeper")
            .field("instance", &self.instance)
            .field("spaces", &self.spaces)
            .finish_non_exhaustive()
    }
}

impl PartialEq for ErasureSweeper {
    fn eq(&self, other: &Self) -> bool {
        (&self.instance, &self.spaces, &self.before)
            == (&other.instance, &other.spaces, &other.before)
    }
}

/// What a drain did: the entries swept, and the ones whose sweep failed (left for the next).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Drained {
    pub swept: u64,
    pub failed: u64,
}

/// The receipt the host keeps of one sweep: the four counts, and nothing a plugin wrote.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Receipt {
    pub scanned: u64,
    pub redacted: u64,
    pub withdrawn: u64,
    pub forgotten: u64,
}

impl Receipt {
    /// The counts of a sweep's `data`; a member missing or not a count is 0.
    pub(crate) fn of(result: &Value) -> Self {
        let count = |key: &str| {
            result
                .pointer(&format!("/data/{key}"))
                .and_then(Value::as_u64)
                .unwrap_or(0)
        };
        Self {
            scanned: count("scanned"),
            redacted: count("redacted"),
            withdrawn: count("withdrawn"),
            forgotten: count("forgotten"),
        }
    }
}

/// A failure's code as the log keeps it: an upper-case code of at most 64 characters, else
/// `PLUGIN_FAILURE`, so nothing a plugin wrote reaches the log.
fn logged_code(result: &Value) -> &str {
    result
        .pointer("/error/code")
        .and_then(Value::as_str)
        .filter(|code| {
            (1..=64).contains(&code.len())
                && code
                    .bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
        })
        .unwrap_or("PLUGIN_FAILURE")
}

/// One instance's turn at the drain in one space.
type Turn = Arc<Mutex<()>>;

/// The sweeping instances of a host and the stores their logs are in.
pub(crate) struct ErasureDrain {
    sweepers: Vec<ErasureSweeper>,
    stores: Hub,
    /// The host's clock, which a sweep's context carries.
    clock: Option<Arc<dyn afd::Clock>>,
    /// One drain at a time per instance and space in this process, so two of its sweeps never
    /// race on one proposal, and other spaces never wait.
    running: Mutex<BTreeMap<(String, String), Turn>>,
}

impl ErasureDrain {
    pub(crate) fn new(
        sweepers: Vec<ErasureSweeper>,
        stores: Hub,
        clock: Option<Arc<dyn afd::Clock>>,
    ) -> Self {
        Self {
            sweepers,
            stores,
            clock,
            running: Mutex::new(BTreeMap::new()),
        }
    }

    /// Whether the host sweeps before `command` of `instance`.
    pub(crate) fn sweeps_before(&self, instance: &str, command: &str) -> bool {
        self.sweepers.iter().any(|sweeper| {
            sweeper.instance == instance && sweeper.before.iter().any(|name| name == command)
        })
    }

    /// Drain what every sweeping instance (or `instance` alone) has not swept in `spaces` (or in
    /// every space it is enabled for). Blocking: it reads the log and runs plugin code. Never fails
    /// as a whole: an entry whose sweep failed stays, is counted in `failed`, and is logged.
    pub(crate) fn drain(&self, instance: Option<&str>, spaces: Option<&[String]>) -> Drained {
        let mut drained = Drained::default();
        for sweeper in &self.sweepers {
            if instance.is_some_and(|wanted| wanted != sweeper.instance) {
                continue;
            }
            for space in &sweeper.spaces {
                if spaces.is_some_and(|wanted| !wanted.iter().any(|s| s == space.as_str())) {
                    continue;
                }
                let lock = self.lock(&sweeper.instance, space);
                // A sweep that panicked holding it left nothing half done: the log is the truth.
                let _held = lock
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                self.drain_one(sweeper, space, &mut drained);
            }
        }
        drained
    }

    fn lock(&self, instance: &str, space: &SpaceId) -> Turn {
        let mut locks = self
            .running
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        Arc::clone(
            locks
                .entry((instance.to_owned(), space.as_str().to_owned()))
                .or_default(),
        )
    }

    #[cfg(not(any(feature = "store-embedded", feature = "store-postgres")))]
    fn drain_one(&self, _: &ErasureSweeper, _: &SpaceId, _: &mut Drained) {
        let _ = &self.stores;
    }

    /// The entries `sweeper` has not swept in `space`, until none is left or one fails; then a
    /// checkpoint when it swept any.
    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn drain_one(&self, sweeper: &ErasureSweeper, space: &SpaceId, drained: &mut Drained) {
        let store = match self.stores.memory(space.as_str()) {
            Ok(store) => store,
            Err(error) => {
                tracing::warn!(target: "umbel::erasure", space = %space, %error, "the memory store did not open for the erasure drain");
                drained.failed += 1;
                return;
            }
        };
        let mut swept_here = false;
        loop {
            let notices = match store.erasures_after(&sweeper.instance, PAGE) {
                Ok(notices) => notices,
                Err(error) => {
                    tracing::warn!(target: "umbel::erasure", space = %space, instance = %sweeper.instance, %error, "the erasure log did not read");
                    drained.failed += 1;
                    break;
                }
            };
            if notices.is_empty() {
                break;
            }
            let mut stopped = false;
            for notice in notices {
                if !self.sweep(sweeper, space, &notice) {
                    drained.failed += 1;
                    stopped = true;
                    break;
                }
                if let Err(error) = store.erasure_swept(&sweeper.instance, notice.seq) {
                    tracing::warn!(target: "umbel::erasure", space = %space, instance = %sweeper.instance, %error, "a sweep's progress was not recorded; it is swept again");
                    drained.failed += 1;
                    stopped = true;
                    break;
                }
                drained.swept += 1;
                swept_here = true;
            }
            if stopped {
                break;
            }
        }
        if swept_here {
            self.checkpoint(space);
        }
    }

    /// After a space's sweeps, a reporting checkpoint of its embedded document store with no lock
    /// wait, as a redacting batch runs (phase 4 section 9.1): the redacted bytes leave the
    /// write-ahead log now, or at a later checkpoint when a reader holds it. PostgreSQL spaces
    /// erase by data-key deletion and need no WAL truncation.
    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    fn checkpoint(&self, space: &SpaceId) {
        #[cfg(feature = "store-embedded")]
        {
            match self.stores.space(space.as_str()) {
                Ok(stores) => {
                    if let Some(sqlite) = &stores.sqlite {
                        match sqlite.truncate_wal() {
                            Ok(umbel_store_embedded::WalCheckpoint::Clean) => {}
                            Ok(umbel_store_embedded::WalCheckpoint::Pending) => {
                                tracing::info!(target: "umbel::erasure", space = %space, "a reader holds the store's log; a later checkpoint clears what the sweep redacted");
                            }
                            Err(error) => {
                                tracing::warn!(target: "umbel::erasure", space = %space, %error, "the checkpoint after the erasure sweep failed");
                            }
                        }
                    }
                }
                Err(error) => {
                    tracing::warn!(target: "umbel::erasure", space = %space, %error, "the checkpoint after the erasure sweep failed");
                }
            }
        }
        #[cfg(not(feature = "store-embedded"))]
        {
            let _ = space;
        }
    }

    /// One entry's sweep: whether it answered a success. Logs its receipt, or its code.
    #[cfg_attr(
        not(any(feature = "store-embedded", feature = "store-postgres")),
        allow(dead_code)
    )]
    fn sweep(&self, sweeper: &ErasureSweeper, space: &SpaceId, notice: &ErasureNotice) -> bool {
        let mut context = afd::CommandContext::new();
        // No dispatch id: no gate holds a ledger slot for the sweep, so it notes nothing.
        context.trace_id = Some(crate::host::new_trace_id());
        context.clock.clone_from(&self.clock);
        let services = sweeper.services.host_call(
            space,
            HostTask::Erasure {
                ids: notice.ids.clone(),
            },
            &context,
        );
        let plugin = Arc::clone(&sweeper.plugin);
        // A panicking plugin leaves the entry for the next drain, as a failure does.
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            plugin.erasure_sweep(services)
        }));
        let Ok(result) = result else {
            tracing::error!(target: "umbel::erasure", space = %space, instance = %sweeper.instance, "the erasure sweep panicked; it is swept again");
            return false;
        };
        if result.get("success").and_then(Value::as_bool) != Some(true) {
            tracing::warn!(target: "umbel::erasure", space = %space, instance = %sweeper.instance, code = logged_code(&result), "the erasure sweep failed; it is swept again");
            return false;
        }
        let receipt = Receipt::of(&result);
        tracing::info!(
            target: "umbel::erasure",
            space = %space,
            instance = %sweeper.instance,
            scanned = receipt.scanned,
            redacted = receipt.redacted,
            withdrawn = receipt.withdrawn,
            forgotten = receipt.forgotten,
            "erasure sweep"
        );
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_receipt_keeps_the_four_counts_and_nothing_else() {
        let result = json!({ "success": true, "data": {
            "scanned": 3, "redacted": 2, "withdrawn": 1, "forgotten": 4,
            "ids": ["mem-1"], "note": "text", "extra": 9,
        } });
        assert_eq!(
            Receipt::of(&result),
            Receipt {
                scanned: 3,
                redacted: 2,
                withdrawn: 1,
                forgotten: 4
            }
        );
        assert_eq!(Receipt::of(&json!({ "success": true })), Receipt::default());
    }

    #[test]
    fn a_logged_code_is_a_code_or_nothing_the_plugin_wrote() {
        let code = |value: &str| logged_code(&json!({ "error": { "code": value } })).to_owned();
        assert_eq!(code("PROPOSAL_CONFLICT"), "PROPOSAL_CONFLICT");
        assert_eq!(code("a draft about mem-1"), "PLUGIN_FAILURE");
        assert_eq!(code(&"A".repeat(65)), "PLUGIN_FAILURE");
        assert_eq!(code(""), "PLUGIN_FAILURE");
        assert_eq!(logged_code(&json!({})), "PLUGIN_FAILURE");
    }
}
