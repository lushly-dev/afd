//! Errors returned by container runtime operations ([`super::Runtime`]).

/// Why the runtime did not do what it was asked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimeError {
    /// What happened, in a sentence.
    pub message: String,
    /// Whether the runtime answered that the object it was asked about does not exist.
    pub(super) missing: bool,
    /// Whether the host itself refused: an object by the name is another workspace's, so the
    /// host made nothing on it and removed what it had made for it ([`Self::is_foreign`]).
    pub(super) foreign: bool,
    /// The warning's code when nothing was stopped because the container is not this
    /// workspace's ([`super::stop_container`]).
    pub(super) warning: Option<&'static str>,
    /// Whether the container is already being removed ([`Self::is_removing`]).
    pub(super) removing: bool,
    /// Whether this runtime kind does not support the requested operation (for example,
    /// checkpoints on Podman; M2 step 2).
    pub(super) unsupported: bool,
}

impl RuntimeError {
    /// An error saying `message`.
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            missing: false,
            foreign: false,
            warning: None,
            removing: false,
            unsupported: false,
        }
    }

    /// An error saying `message`, from a runtime that answered that the object it was asked about
    /// does not exist ([`Self::is_missing`]).
    pub fn missing(message: impl Into<String>) -> Self {
        Self {
            missing: true,
            ..Self::new(message)
        }
    }

    /// An error saying `message`, from the host's own refusal of an object by the name that is
    /// not the workspace's, after which nothing it made for it is left ([`Self::is_foreign`]).
    pub fn foreign(message: impl Into<String>) -> Self {
        Self {
            foreign: true,
            ..Self::new(message)
        }
    }

    /// An error saying `message`: nothing was stopped, as the container is not this workspace's,
    /// with the warning's `code` ([`Self::warning`]).
    pub fn not_ours(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            warning: Some(code),
            ..Self::new(message)
        }
    }

    /// An error saying `message`: the runtime kind does not support this operation (e.g.
    /// checkpoints on Podman).
    pub fn unsupported(message: impl Into<String>) -> Self {
        Self {
            unsupported: true,
            ..Self::new(message)
        }
    }

    /// The warning's code when nothing was stopped because the container is not this
    /// workspace's (`CONTAINER_UNOWNED`, `CONTAINER_FOREIGN`).
    pub fn warning(&self) -> Option<&'static str> {
        self.warning
    }

    /// Whether the host refused because an object by the name is another workspace's, and left
    /// nothing it made for it: an end the host saw, not the runtime's going.
    pub fn is_foreign(&self) -> bool {
        self.foreign
    }

    /// Whether the runtime ran and answered that the object it was asked about does not exist,
    /// as opposed to not answering at all.
    pub fn is_missing(&self) -> bool {
        self.missing
    }

    /// An error saying `message`, the container already being removed ([`Self::is_removing`]).
    pub fn removing(message: impl Into<String>) -> Self {
        Self {
            removing: true,
            ..Self::new(message)
        }
    }

    /// Whether the runtime refused because the container is already being removed (Docker's
    /// "marked for removal" and "removal of container ... is already in progress"): it is on its
    /// way out, and an inspection that answers it missing confirms it gone (#4321).
    pub fn is_removing(&self) -> bool {
        self.removing
    }

    /// Whether this runtime kind does not support the requested operation.
    pub fn is_unsupported(&self) -> bool {
        self.unsupported
    }
}

impl std::fmt::Display for RuntimeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for RuntimeError {}
