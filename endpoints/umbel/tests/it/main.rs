//! Consolidated integration tests for this crate (one test binary; #1774).
#![allow(dead_code, unreachable_pub, clippy::unwrap_used, clippy::expect_used)]

#[cfg(all(feature = "store-postgres", feature = "cli"))]
#[path = "../support/backends_pg.rs"]
mod backends_pg;
#[path = "../support/components.rs"]
mod components;
#[path = "../support/mounted.rs"]
mod mounted;
#[path = "../support/person_canaries.rs"]
mod person_canaries;
#[path = "../support/mod.rs"]
mod support;

mod access_filter;
mod approvals;
mod archive;
mod auth_keys;
mod auth_layers;
mod auth_profiles_config;
mod auth_profiles_tokens;
mod auth_show;
mod backup;
mod binary_exits;
mod call_person;
#[cfg(all(feature = "store-postgres", feature = "cli"))]
mod certify;
#[cfg(feature = "cli")]
mod cli;
mod cli_authority_prompt;
mod cli_confirm_preview;
#[cfg(feature = "cli")]
mod cli_forward;
mod cli_stdin_input;
mod compiled_limits;
#[cfg(feature = "component")]
mod component_components;
#[cfg(feature = "component")]
mod component_journal;
#[cfg(feature = "component")]
mod component_replay;
mod config_v3;
mod config_v4;
mod config_v5;
mod config_v6;
mod config_v7;
mod config_v8;
mod config_v9;
mod confirm_binding;
mod confirmations;
mod context_hook;
mod contexts_pipelines;
mod cursor_v1;
mod cursors;
mod default_tools;
#[cfg(all(feature = "store-postgres", feature = "cli"))]
mod deployment;
#[cfg(feature = "auth")]
mod discovery;
mod doctor;
mod doctor_auth;
mod doctor_auth_provider;
#[cfg(all(feature = "store-postgres", feature = "cli"))]
mod doctor_backends;
mod doctor_config_checks;
mod doctor_pack_checks;
mod doctor_plugins;
mod doctor_sealed;
mod doctor_stores;
mod events_index;
mod events_scale;
mod first_class_plugins;
mod grants;
mod guide_references;
#[cfg(all(feature = "component", feature = "mounted", feature = "cli"))]
mod hello_three_ways;
mod host_redaction;
mod hybrid_surface;
#[cfg(feature = "cli")]
mod init_options;
mod journal_digest;
mod journal_events;
mod journal_lifecycle;
mod journal_required;
mod journal_scale;
mod journal_secret;
#[cfg(all(feature = "store-postgres", feature = "cli"))]
mod keyring_ops;
#[cfg(all(feature = "store-postgres", feature = "cli"))]
mod keyring_ops_hardening;
#[cfg(all(feature = "store-postgres", feature = "cli"))]
mod keyring_ops_root_verify;
#[cfg(all(feature = "store-postgres", feature = "cli"))]
mod keyring_ops_scheduler;
mod limits;
mod limits_throughput;
mod manifest;
mod manifest_core;
mod manifest_v2;
mod manifest_v3;
mod manifest_v4;
mod manifest_v5;
mod manifest_v6;
mod manifest_v7;
mod manifest_v8;
mod memory_grants;
mod migrate_edges;
mod migrate_fixtures;
mod mount_naming;
#[cfg(all(feature = "store-postgres", feature = "cli"))]
mod moves;
mod multi_process;
mod no_auth_server;
mod packs;
mod person_assurance;
mod person_local;
mod person_local_dispatch;
mod person_page;
mod person_page_gateway;
mod person_paged;
mod person_pending;
mod person_ttl;
mod pipeline_attestation;
mod pipeline_expose;
mod plugin_commands;
mod plugin_compiled;
mod plugin_conflicts;
mod plugin_directory_loop;
mod plugin_instructions;
mod plugin_mounted;
#[cfg(feature = "cli")]
mod plugin_pack_links;
#[cfg(feature = "cli")]
mod plugin_scaffold;
#[cfg(feature = "cli")]
mod plugin_skill_links;
mod plugin_spaces;
#[cfg(all(feature = "store-postgres", feature = "cli"))]
mod preflight_hardening;
mod principal_v1;
#[cfg(feature = "cli")]
mod process;
mod protocol_http;
mod protocol_stdio;
mod readable_collections;
mod records_eval;
mod records_exit;
mod records_find;
mod records_match;
mod records_meaning;
mod records_own_source;
mod records_person_page;
mod records_put;
mod records_quota;
mod records_scale;
mod records_standing;
mod require_human;
mod schemas;
mod scope_gate;
mod seal;
mod shared_nonces;
mod skills;
#[cfg(feature = "cli")]
mod smoke;
mod space_visibility;
mod store_commands;
mod store_grants;
mod store_memory_journal;
mod store_truncate_wal;
mod tasks;
mod testkit;
mod trusted_keys;
mod trusted_proxies;
mod usage;
mod workspace;
