//! The directory layout of a workspace (specification section 2).

use std::path::{Path, PathBuf};

use super::space::SpaceId;

/// Where each file of a workspace lives.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Layout {
    root: PathBuf,
}

impl Layout {
    /// The layout under `root`.
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    /// The workspace directory.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// `umbel.toml`, deployer-owned.
    pub fn config_file(&self) -> PathBuf {
        self.root.join("umbel.toml")
    }

    /// `spaces/`, content, deployer-owned; reserved until phase 2.
    pub fn spaces_dir(&self) -> PathBuf {
        self.root.join("spaces")
    }

    /// `state/`, written by the host.
    pub fn state_dir(&self) -> PathBuf {
        self.root.join("state")
    }

    /// `state/lock`, the workspace lock.
    pub fn lock_file(&self) -> PathBuf {
        self.state_dir().join("lock")
    }

    /// `state/journal.jsonl`, the active AFD journal segment.
    pub fn journal_file(&self) -> PathBuf {
        self.state_dir().join("journal.jsonl")
    }

    /// `state/journal/`, closed rotated journal segments (`seg-<first>-<last>.jsonl`, D230).
    pub fn journal_segments_dir(&self) -> PathBuf {
        self.state_dir().join("journal")
    }

    /// `state/journal.ahead.jsonl`, the write-ahead file of the required journal policy (D208,
    /// D221, D224): present only in a workspace whose embedder set journal policies.
    pub fn journal_ahead_file(&self) -> PathBuf {
        self.state_dir().join("journal.ahead.jsonl")
    }

    /// `state/projection.pending`, present only while an event may be missing.
    pub fn pending_marker(&self) -> PathBuf {
        self.state_dir().join("projection.pending")
    }

    /// `state/keys/`.
    pub fn keys_dir(&self) -> PathBuf {
        self.state_dir().join("keys")
    }

    /// `state/keys/approval.key`.
    pub fn approval_key(&self) -> PathBuf {
        self.keys_dir().join("approval.key")
    }

    /// `state/keys/confirmation.key`.
    pub fn confirmation_key(&self) -> PathBuf {
        self.keys_dir().join("confirmation.key")
    }

    /// `state/keys/http.token`.
    pub fn http_token(&self) -> PathBuf {
        self.keys_dir().join("http.token")
    }

    /// `state/keys/limits.key`: the key of the rate limits' counter names (phase 5 step 3), so
    /// that `limits.sqlite3` holds no identifier a dictionary could recover.
    pub fn limits_key(&self) -> PathBuf {
        self.keys_dir().join("limits.key")
    }

    /// `state/keys/cursor.key`: the key of sealed positions (phase 5 sections 9.3 and 10.2).
    pub fn cursor_key(&self) -> PathBuf {
        self.keys_dir().join("cursor.key")
    }

    /// `state/keys/person.key`: the person page's key (phase 5 sections 7.2 and 10.2): the MAC of
    /// a login's `state` and of a decision form's CSRF token.
    pub fn person_key(&self) -> PathBuf {
        self.keys_dir().join("person.key")
    }

    /// `state/keys/relay.key`: the key that seals the MCP approval relay's `requestState` (phase 5
    /// sections 7.3 and 10.2).
    pub fn relay_key(&self) -> PathBuf {
        self.keys_dir().join("relay.key")
    }

    /// `state/shared/`: the stores every process behind one URL shares (phase 5 section 10.2).
    pub fn shared_dir(&self) -> PathBuf {
        self.state_dir().join("shared")
    }

    /// `state/shared/limits.sqlite3`: the rate limits' counters (phase 5 sections 10.2 and 11).
    pub fn limits_store(&self) -> PathBuf {
        self.shared_dir().join("limits.sqlite3")
    }

    /// `state/shared/person.sqlite3`: person decisions and their logins (phase 5 sections 7.2
    /// and 10.2).
    pub fn person_store(&self) -> PathBuf {
        self.shared_dir().join("person.sqlite3")
    }

    /// `state/shared/nonces.sqlite3`: single-use values every process spends once (phase 5
    /// section 10.2): approval nonces, relay evidence, gateway `jti`s, spent person decisions.
    pub fn nonces_store(&self) -> PathBuf {
        self.shared_dir().join("nonces.sqlite3")
    }

    /// `state/shared/tasks.sqlite3`: MCP tasks, owner-checked and leased (phase 5 sections 10.2
    /// and 12.2).
    pub fn tasks_store(&self) -> PathBuf {
        self.shared_dir().join("tasks.sqlite3")
    }

    /// `state/usage/usage.sqlite3`: usage events, one content-free row per metered MCP HTTP
    /// request, shared by every process behind one URL (phase 5 sections 10.2 and 12.1; D122).
    pub fn usage_store(&self) -> PathBuf {
        self.state_dir().join("usage").join("usage.sqlite3")
    }

    /// `state/spaces/`.
    pub fn space_states_dir(&self) -> PathBuf {
        self.state_dir().join("spaces")
    }

    /// `state/spaces/<space>/`.
    pub fn space_state_dir(&self, space: &SpaceId) -> PathBuf {
        self.space_states_dir().join(space.as_str())
    }

    /// `state/spaces/<space>/events.jsonl`.
    pub fn events_file(&self, space: &SpaceId) -> PathBuf {
        self.space_state_dir(space).join("events.jsonl")
    }

    /// `state/spaces/<space>/projection.lock`, the per-space lock for projecting events (D230).
    pub fn space_projection_lock(&self, space: &SpaceId) -> PathBuf {
        self.space_state_dir(space).join("projection.lock")
    }

    /// `state/spaces/<space>/pending/`, per-space markers of journal entries awaiting projection
    /// (`<seq:020>`, D230).
    pub fn space_pending_dir(&self, space: &SpaceId) -> PathBuf {
        self.space_state_dir(space).join("pending")
    }

    /// `state/spaces/<space>/cursors/`.
    pub fn cursors_dir(&self, space: &SpaceId) -> PathBuf {
        self.space_state_dir(space).join("cursors")
    }

    /// `state/spaces/<space>/cursors/<cursor-key>.json`.
    pub fn cursor_file(&self, space: &SpaceId, cursor_key: &str) -> PathBuf {
        self.cursors_dir(space).join(format!("{cursor_key}.json"))
    }

    /// `evals/records/<space>/<plugin>.<kind>.json` (records host specification, section 10).
    pub fn record_eval_report(&self, space: &str, plugin: &str, kind: &str) -> PathBuf {
        self.root
            .join("evals")
            .join("records")
            .join(space)
            .join(format!("{plugin}.{kind}.json"))
    }
}
