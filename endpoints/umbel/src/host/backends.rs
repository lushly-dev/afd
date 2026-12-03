//! Backend startup verification and background rotation scheduling on [`Host`]
//! (phase 6 specification, sections 4.2, 4.7, 4.10, 4.11, 5.3 and D235).

use std::sync::Arc;

use super::{Host, HostError};

impl Host {
    /// Verify all configured PostgreSQL backends at `serve` startup (reachability, server
    /// major/EOL, pooling proxy, schema version, runtime-role keyring separation, and
    /// certification with `Space` scope for space backends and `Full` scope for
    /// `deployment.state`; phase 6 sections 4.2, 4.7, 4.10, 4.11 and D235).
    ///
    /// # Errors
    /// [`HostError`] refusing to start if any configured PostgreSQL backend fails verification.
    pub fn check_backends_at_start(&self) -> Result<(), HostError> {
        let workspace = Arc::clone(&self.workspace);
        let stores = Arc::clone(&self.stores);
        #[cfg(feature = "store-postgres")]
        let shared = self.shared_state.clone();
        crate::store::run_off_runtime(move || {
            crate::backends::check_at_start(
                &workspace,
                &stores,
                #[cfg(feature = "store-postgres")]
                shared.as_ref(),
            )
        })
    }

    #[cfg(feature = "store-postgres")]
    fn has_pg_rotation_target(&self) -> bool {
        let cfg = self.workspace.config();
        cfg.backends.state.is_some()
            || cfg
                .spaces
                .iter()
                .any(|s| cfg.backends.backend_of(&s.id) != crate::workspace::EMBEDDED_BACKEND)
    }

    /// Start the background epoch-rotation and post-window destruction scheduler (sections 4.7
    /// and 5.3).
    ///
    /// Must be called from within a Tokio runtime. Runs [`Self::check_backends_at_start`] before
    /// scheduling any maintenance so direct embedders cannot start destructive rotation against an
    /// uncertified or same-cluster backend. In `shared` deployments, the scheduler also acquires
    /// a ref-counted serving lease before its first tick and stops immediately on lease
    /// revocation. Returns `Ok(None)` when neither any space nor `deployment.state` uses
    /// PostgreSQL.
    ///
    /// # Errors
    /// [`HostError`] if called outside a Tokio runtime or if backend startup verification fails.
    #[cfg(feature = "store-postgres")]
    pub fn start_rotation_scheduler(
        &self,
        stop: Option<tokio::sync::watch::Receiver<bool>>,
    ) -> Result<Option<crate::RotationSchedulerHandle>, HostError> {
        self.start_rotation_scheduler_with(stop, crate::RotationSchedulerConfig::default())
    }

    /// Start the background rotation scheduler with custom polling, batching, or clock settings.
    ///
    /// Must be called from within a Tokio runtime. Runs [`Self::check_backends_at_start`] before
    /// scheduling any maintenance.
    ///
    /// # Errors
    /// [`HostError`] if called outside a Tokio runtime or if backend startup verification fails.
    #[cfg(feature = "store-postgres")]
    pub fn start_rotation_scheduler_with(
        &self,
        stop: Option<tokio::sync::watch::Receiver<bool>>,
        config: crate::RotationSchedulerConfig,
    ) -> Result<Option<crate::RotationSchedulerHandle>, HostError> {
        if !self.has_pg_rotation_target() {
            return Ok(None);
        }
        self.check_backends_at_start()?;
        if tokio::runtime::Handle::try_current().is_err() {
            return Err(HostError::new(
                crate::workspace::codes::SERVER_START_FAILED,
                "Rotation scheduler must be started from within an active Tokio runtime."
                    .to_owned(),
                "Invoke `start_rotation_scheduler` inside a Tokio runtime context.".to_owned(),
            ));
        }
        Ok(self.start_rotation_scheduler_prechecked(stop, config))
    }

    /// Start the background rotation scheduler after the caller (such as `cli::serve`) has already
    /// succeeded in [`Self::check_backends_at_start`] and serving-lease admission, avoiding a
    /// duplicate backend preflight.
    #[cfg(feature = "store-postgres")]
    pub(crate) fn start_rotation_scheduler_prechecked(
        &self,
        stop: Option<tokio::sync::watch::Receiver<bool>>,
        config: crate::RotationSchedulerConfig,
    ) -> Option<crate::RotationSchedulerHandle> {
        if !self.has_pg_rotation_target() {
            return None;
        }
        crate::backends::scheduler::start_rotation_scheduler(
            Arc::clone(&self.workspace),
            Arc::clone(&self.stores),
            self.shared_state.clone(),
            self.clock.clone(),
            stop,
            config,
        )
    }
}
