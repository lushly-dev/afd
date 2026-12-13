//! What can go wrong reading, writing and repairing the event log.

use crate::host::HostError;
use crate::workspace::{WorkspaceError, codes};
use afd::CommandError;
use std::path::Path;
use umbel_store::state::StateError;

/// `INVALID_CURSOR`: the cursor is malformed, of another space, or past the head.
pub const INVALID_CURSOR: &str = "INVALID_CURSOR";

const REBUILD: &str =
    "Run umbel workspace doctor, then umbel event rebuild to rebuild the streams from the journal.";

/// A failure of the event log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum EventsError {
    /// The workspace lock was not taken in time, or its file cannot be opened.
    Lock(WorkspaceError),
    /// A stream, the journal or a cursor file holds something that is not what it should be.
    Damaged(String),
    /// A file cannot be read or written.
    Io(String),
    /// A stream line, journal entry or cursor file of a version the collapse retired, which the
    /// migrator moves (D259): the operator's, not damage a caller may replace.
    MigrationRequired(String),
    /// A stream line, journal entry or cursor file a newer umbel wrote, which an upgrade reads:
    /// the operator's, not damage a caller may replace.
    UpgradeRequired(String),
    /// The log refused the call itself (a space id that is not one, a call from an async task):
    /// a host defect, not the workspace's.
    Internal(String),
}

impl EventsError {
    pub(crate) fn io(path: &Path, error: impl std::fmt::Display) -> Self {
        Self::Io(format!(
            "{} cannot be read or written: {error}",
            path.display()
        ))
    }

    /// Whether this is a line or file of a version the collapse retired, which the migrator moves
    /// (D259): `WORKSPACE_MIGRATION_REQUIRED` as a command error, whoever reports it.
    pub(crate) fn needs_migration(&self) -> bool {
        matches!(self, Self::MigrationRequired(_))
    }

    /// Whether this is something a newer umbel wrote, which an upgrade reads.
    pub(crate) fn needs_upgrade(&self) -> bool {
        matches!(self, Self::UpgradeRequired(_))
    }

    /// Whether this is state the operator moves (a migration or an upgrade), not damage a caller
    /// may replace by storing a cursor of its own.
    pub(crate) fn is_the_operators(&self) -> bool {
        self.needs_migration() || self.needs_upgrade()
    }

    pub(crate) fn damaged(path: &Path, problem: impl std::fmt::Display) -> Self {
        Self::Damaged(format!("{} is damaged: {problem}", path.display()))
    }

    /// The event log's failure (`umbel-store-embedded`'s `FileEventLog` words its messages as
    /// this type always has): a lock not taken within `lock_timeout_ms`, damage, or a file that
    /// cannot be read or written.
    pub(crate) fn from_state(error: StateError, lock_timeout_ms: u64) -> Self {
        match error {
            StateError::Timeout { .. } => Self::Lock(WorkspaceError::lock_timeout(lock_timeout_ms)),
            StateError::Corrupt { message, .. } => Self::Damaged(message),
            StateError::MigrationRequired { message, .. } => Self::MigrationRequired(message),
            StateError::UpgradeRequired { message, .. } => Self::UpgradeRequired(message),
            StateError::Failed { message, .. } | StateError::Unavailable { message, .. } => {
                Self::Io(message)
            }
            StateError::Invalid(message) => Self::Internal(message),
            other => Self::Damaged(other.to_string()),
        }
    }

    /// The error as a command failure: the lock keeps its own code, damaged state is
    /// `WORKSPACE_UNHEALTHY`, an unwritable file `WORKSPACE_STATE_UNWRITABLE`.
    pub(crate) fn to_command_error(&self) -> CommandError {
        match self {
            Self::Lock(error) => error.to_command_error(),
            // A line of an event version the collapse retired (D259) is not damage: the
            // migrator moves it, and a rebuild would refuse it again.
            Self::MigrationRequired(message) => {
                CommandError::new(codes::WORKSPACE_MIGRATION_REQUIRED, message)
                    .with_suggestion(codes::MIGRATE_SUGGESTION)
                    .with_retryable(false)
            }
            Self::UpgradeRequired(message) => CommandError::new(
                codes::WORKSPACE_UNHEALTHY,
                message,
            )
            .with_suggestion(
                "A newer umbel wrote this; upgrade umbel to read it, and leave the line as it is.",
            )
            .with_retryable(false),
            Self::Damaged(message) => CommandError::new(codes::WORKSPACE_UNHEALTHY, message)
                .with_suggestion(REBUILD)
                .with_retryable(false),
            Self::Io(message) => CommandError::new(codes::WORKSPACE_STATE_UNWRITABLE, message)
                .with_suggestion(
                    "Make the workspace's state directory writable by this user, then retry.",
                )
                .with_retryable(false),
            Self::Internal(message) => CommandError::new(afd::error_codes::INTERNAL_ERROR, message)
                .with_suggestion(
                    "This is a defect in umbel; report it with the command and its trace id.",
                )
                .with_retryable(false),
        }
    }

    /// The error as a caller whose positions are sealed is told of it (phase 5 section 9.3): its
    /// code, and no message naming a line, which would count events it cannot read, or a path.
    pub(crate) fn to_sealed_command_error(&self) -> CommandError {
        let error = self.to_command_error();
        let message = match self {
            Self::Lock(_) => return error,
            Self::MigrationRequired(_) => {
                "this space's state predates this umbel's upgrade; the operator migrates it"
            }
            Self::UpgradeRequired(_) => {
                "a newer umbel wrote this space's state; the operator upgrades umbel"
            }
            Self::Damaged(_) => "this space's event stream is damaged; the operator repairs it",
            Self::Io(_) | Self::Internal(_) => "this space's event stream could not be read",
        };
        let mut sealed = CommandError::new(&error.code, message).with_retryable(false);
        if let Some(suggestion) = error.suggestion {
            sealed = sealed.with_suggestion(suggestion);
        }
        sealed
    }

    /// The error as `seals` says the caller is told of it: [`Self::to_sealed_command_error`] for a
    /// caller whose positions are sealed, [`Self::to_command_error`] for any other.
    pub(crate) fn to_caller_error(&self, seals: bool) -> CommandError {
        if seals {
            self.to_sealed_command_error()
        } else {
            self.to_command_error()
        }
    }

    /// The same, for opening or repairing a host.
    pub(crate) fn into_host_error(self) -> HostError {
        match self {
            Self::Lock(error) => error.into(),
            other => {
                let error = other.to_command_error();
                HostError::new(
                    &error.code,
                    error.message,
                    error.suggestion.unwrap_or_default(),
                )
            }
        }
    }
}

impl std::fmt::Display for EventsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Lock(error) => write!(f, "{error}"),
            Self::Damaged(message)
            | Self::Io(message)
            | Self::MigrationRequired(message)
            | Self::UpgradeRequired(message)
            | Self::Internal(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for EventsError {}

impl From<WorkspaceError> for EventsError {
    fn from(error: WorkspaceError) -> Self {
        Self::Lock(error)
    }
}

/// The `INVALID_CURSOR` failure.
pub(crate) fn invalid_cursor(message: String) -> CommandError {
    CommandError::new(INVALID_CURSOR, message)
        .with_suggestion("Use a cursor returned by event-list for this space, or omit it to start after your acknowledged cursor.")
        .with_retryable(false)
}

/// The `INVALID_CURSOR` failure for a cursor of a version the collapse retired (`v0:` or `v1.`;
/// the phase 7 specification, section 1 item 6): a client held it from before the upgrade, and the
/// host does not translate it. It names nothing of the stream, so a caller whose positions are
/// sealed is told the same.
pub(crate) fn retired_cursor() -> CommandError {
    CommandError::new(
        INVALID_CURSOR,
        format!(
            "This cursor predates the upgrade to cursor version {}, and umbel no longer reads it",
            crate::versions::CURSOR_VERSION
        ),
    )
    .with_suggestion("The cursor predates this umbel's upgrade: list again without a cursor (leave out after, or acknowledge a cursor event-list returns now), then use the cursors it returns.")
    .with_retryable(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sealed_stream_error_names_no_line_or_path() {
        let path = Path::new("/srv/umbel/state/spaces/main/events.jsonl");
        for error in [
            EventsError::damaged(path, "line 4127 is not an event"),
            EventsError::io(path, "permission denied"),
        ] {
            let plain = error.to_command_error();
            let sealed = error.to_sealed_command_error();
            assert_eq!(sealed.code, plain.code);
            assert!(plain.message.contains("events.jsonl"));
            assert!(
                !sealed.message.contains("events.jsonl"),
                "{}",
                sealed.message
            );
            assert!(!sealed.message.contains("4127"), "{}", sealed.message);
            assert!(!sealed.message.contains("/srv"), "{}", sealed.message);
        }
    }

    /// Under a workspace whose path names the migrator or an upgrade, damage is still damage: a
    /// class is its variant, never a phrase in its message (#4872).
    #[test]
    fn a_path_naming_the_migrator_or_an_upgrade_does_not_change_the_class() {
        for root in ["/srv/umbel workspace migrate", "/srv/upgrade umbel"] {
            let path = Path::new(root).join("state/spaces/main/cursors/a.json");
            let damaged = EventsError::damaged(&path, "it holds a cursor of space other");
            assert!(!damaged.is_the_operators(), "{damaged}");
            let error = damaged.to_command_error();
            assert_eq!(error.code, codes::WORKSPACE_UNHEALTHY, "{damaged}");
            assert_eq!(error.suggestion.as_deref(), Some(REBUILD), "{damaged}");
        }
        let retired = EventsError::MigrationRequired("anything at all".to_owned());
        assert!(retired.needs_migration() && !retired.needs_upgrade());
        assert_eq!(
            retired.to_command_error().code,
            codes::WORKSPACE_MIGRATION_REQUIRED
        );
        let newer = EventsError::UpgradeRequired("anything at all".to_owned());
        assert!(newer.needs_upgrade() && !newer.needs_migration());
    }
}
