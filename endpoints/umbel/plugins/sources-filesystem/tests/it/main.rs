//! Consolidated integration tests for this crate (one test binary; #1774).
#![allow(dead_code, unreachable_pub, clippy::unwrap_used, clippy::expect_used)]

#[path = "../support/mod.rs"]
mod support;

mod access_mirror;
mod confinement;
mod own_collection;
mod readable_results;
mod rename_to_md;
mod store_held;
mod sync;
