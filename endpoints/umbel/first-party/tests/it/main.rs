//! Consolidated integration tests for this crate (one test binary; #1774).
#![allow(dead_code, unreachable_pub, clippy::unwrap_used, clippy::expect_used)]

#[path = "../support/mod.rs"]
mod support;

mod curator_drafts;
mod curator_leaks;
mod curator_run;
mod exact_filtering;
#[cfg(feature = "store-postgres")]
mod exit_backends;
mod exit_curator;
mod exit_hosted;
mod exit_memory;
mod first_class;
mod forget_bytes;
mod guide_walk;
mod hook_readme;
mod hook_smoke;
mod hosted_leaks;
mod hosted_not_request_path;
mod ideas_first_use;
mod import_export;
mod init_plugins;
mod knowledge_process;
mod leak_probes;
mod loaders;
mod memory_process;
mod migrate_preview;
mod poisoning;
mod setup_skill;
mod version;
