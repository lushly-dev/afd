//! Phase 6 exit criterion (specification section 9; step 11, lushly-dev/afd#3320).
//!
//! Consolidated into `first-party/tests/it/main.rs` behind `#[cfg(feature = "store-postgres")]`
//! (#1774). Runs against throwaway local PostgreSQL clusters (`umbel-testkit-pg`, TLS + SCRAM +
//! runtime/admin roles), an isolated SoftHSM PKCS#11 token (`SOFTHSM2_CONF` child re-exec, zero
//! `unsafe`), and `umbel-testkit-idp`:
//!
//! - [`certified_and_diff`]: exit points 1 (certified embedded & PostgreSQL backends, `store-certify`
//!   as runtime role, `mac` tamper check, `STORE_BACKEND_UNCERTIFIED`) and 2 (identical knowledge,
//!   memory and `knowledge-eval` answers across backends, cleanly and mid-rotation).
//! - [`moves_and_archive`]: exit points 3 (space moves by configuration while another space stays
//!   embedded, `SPACE_MOVING`, byte-identical reads/events/sealed positions, D240 retained files &
//!   zero memory canaries under `state/`, `SPACE_MOVED` revert, move back, and post-`switched`
//!   crash recovery) and 4 (cross-backend `store-backup`/`store-restore` with equal content digests,
//!   byte-identical Ada & Ben memory recalls, and tampered archive `STORE_RESTORE_INVALID`).
//! - [`shared_machines`]: exit point 5 (two workspace directories behind phase 5's balancer,
//!   `instances = "shared"`, store-held collections, mode `oauth`: phase 5 points 2/5/6/7 on
//!   PostgreSQL `@state`, cross-machine approval nonce replay refusal, third-machine startup
//!   refusals including a real PostgreSQL v3 transaction-pooling proxy, and 64-caller journal
//!   throughput >= 200 journaled commands/s on Linux, warned below the 300 target; D243, #4390,
//!   #4476).
//! - [`journal_report`]: what a short journal count in [`shared_machines`] prints before it fails
//!   (#5413).
//! - [`shared_leaks`]: exit point 5 (`hosted_leaks` probe suite re-run with every space on
//!   PostgreSQL in `instances = "shared"`).
//! - [`erasure_and_local`]: exit points 6 (end-to-end erasure across `pg_dump`s and keyring copies
//!   before and after epoch + recovery window + key-service deletion delay, `PGDATA`/`pg_wal`/dump
//!   canary scan, and `files` keyring contrast) and 7 (all-embedded `single` workspace unchanged).

mod certified_and_diff;
mod erasure_and_local;
mod fixture;
mod journal_report;
mod moves_and_archive;
mod shared_leaks;
mod shared_machines;
