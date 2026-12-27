//! Consolidated integration tests for this crate (one test binary; #1774).
#![allow(dead_code, unreachable_pub, clippy::unwrap_used, clippy::expect_used)]

#[path = "../support/mod.rs"]
mod support;

#[test]
fn writer_child() {
    support::writer_child();
}

mod admin_archive;
mod admin_review;
mod admin_seams;
mod conformance;
mod connection_limit;
mod import_assurance;
mod import_keys;
mod import_memory_confirmation;
mod import_rollback;
mod import_seals;
mod index;
mod index_suite_detects;
mod lane_batch;
mod lane_conformance;
mod lane_delete_bytes;
mod lane_query_direction;
mod lane_rebuild;
mod lane_schema;
mod lane_standing_rows;
mod lane_suite_detects;
mod lock_timeouts;
mod memory_backup;
mod memory_conformance;
mod memory_erase;
mod memory_erasure_bytes;
mod memory_keyfile;
mod memory_list_paging;
mod memory_machine_backup;
mod memory_multiprocess;
mod memory_outbox;
mod memory_seal;
mod memory_sqlite;
mod move_protocol_d240;
mod move_protocol_d240_r7;
mod move_protocol_d240_r8;
mod move_recovery_guards;
mod multiprocess;
mod partitioned_stats;
mod query_syntax;
mod readable_graph;
mod secure_delete;
mod snapshot_move_guards;
mod sqlite;
mod state_files;
mod state_stores;
mod state_tasks;
mod suite_v4_detects;
