//! Integration tests for `umbel-testkit-pg` (phase 6 specification, step 3, D147).
//!
//! Runs against the system's installed PostgreSQL (`initdb`, `postgres`, `psql`) and SoftHSM
//! (`softhsm2-util`, `libsofthsm2`) binaries, failing closed if any binary is missing.

mod cluster;
mod softhsm;
