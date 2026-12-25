//! The Loam OS host's integration tests, in one binary (as Umbel's crates keep theirs, #1774):
//! `host-status` and the configuration checks, the machine commands, the runs, the limits, the
//! network, clearing (the reaper and `host-prune`), the sizes Docker prints, the fakes, and the
//! scenario harness.
mod binary_exits;
mod checkpoints;
mod clearing;
mod docker_size_exponent;
mod fakes;
mod forward;
mod host_status;
mod inspect;
mod journal;
mod limits;
mod machines;
mod network;
mod real_exit;
mod real_runtime;
mod recover;
mod runs;
mod scenarios;
mod step_wrapper;
mod support;
mod warm_start;
