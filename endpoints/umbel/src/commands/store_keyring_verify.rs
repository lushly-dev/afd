//! `store-keyring-verify`: verify a backup copy of the workspace keyring by opening every wrapped
//! key through the live key service (or validating every file in a `files` keyring copy), checking
//! deployment identity (`naming`), and recording `last_verified_at` for `keyring.backup` (phase 6
//! specification, sections 4.7, 7.1 and 7.2; D149).
//!
//! CLI-only and operator-only in every auth mode (`COMMAND_NOT_EXPOSED` otherwise). Non-mutating
//! inspect command per section 7.1 (updates only the `last_verified_at` audit timestamp once every
//! key verifies cleanly). Never prints or returns secrets, passwords, PINs, or key material.

use std::sync::Arc;

#[cfg(feature = "store-postgres")]
use afd::success;
use afd::{
    CommandContext, CommandDefinition, CommandError, CommandHandler, CommandResult, ExposeOptions,
    failure,
};
use async_trait::async_trait;
use serde_json::{Value, json};

#[cfg(feature = "store-postgres")]
use super::blocking;
use super::{Builtin, returns_object, validation_error};
#[cfg(feature = "store-postgres")]
use crate::backends::keyring_ops::verify_workspace_keyring_copy;
use crate::store::Hub;
#[cfg(not(feature = "store-postgres"))]
use crate::store::codes;
#[cfg(feature = "store-postgres")]
use crate::store::command_error;
use crate::workspace::Workspace;

struct Handler {
    #[cfg_attr(not(feature = "store-postgres"), allow(dead_code))]
    workspace: Arc<Workspace>,
    #[cfg_attr(not(feature = "store-postgres"), allow(dead_code))]
    stores: Hub,
}

fn cli_operator_only() -> CommandError {
    CommandError::new(
        afd::error_codes::COMMAND_NOT_EXPOSED,
        "store-keyring-verify is CLI-only and operator-only",
    )
    .with_suggestion(
        "Run `umbel call store-keyring-verify from=<path>` at the host's command line.",
    )
    .with_retryable(false)
}

#[async_trait]
impl CommandHandler for Handler {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        if !crate::access::is_operator(&context) {
            return failure(cli_operator_only());
        }
        let from = match input.get("from") {
            Some(Value::String(path)) if !path.trim().is_empty() => path.clone(),
            _ => {
                return failure(validation_error(
                    "from must be a non-empty path to a keyring backup copy".to_owned(),
                    "Pass `from=<path>` pointing at a keyring pg_dump SQL file, a restored keyring connection TOML, or a copied files keyring directory.",
                ));
            }
        };
        #[cfg(feature = "store-postgres")]
        {
            let workspace = Arc::clone(&self.workspace);
            let stores = Arc::clone(&self.stores);
            let now_ms = context.clock().now();
            match blocking(move || {
                verify_workspace_keyring_copy(&workspace, &stores, &from, now_ms)
                    .map_err(|e| command_error(&e))
            })
            .await
            {
                Ok(data) => success(data),
                Err(error) => failure(error),
            }
        }
        #[cfg(not(feature = "store-postgres"))]
        {
            let _ = from;
            failure(
                CommandError::new(
                    codes::STORE_UNAVAILABLE,
                    "This umbel binary was built without the store-postgres feature",
                )
                .with_suggestion(
                    "Rebuild umbel with `--features store-postgres` to verify PostgreSQL keyring backups.",
                )
                .with_retryable(false),
            )
        }
    }
}

/// `store-keyring-verify`: CLI-only, operator-only keyring backup verifier.
pub(crate) fn store_keyring_verify(workspace: Arc<Workspace>, stores: Hub) -> Builtin {
    let definition = CommandDefinition::new(
        "store-keyring-verify",
        "Verify a keyring backup copy opens every key and matches this deployment, recording last_verified_at (CLI-only, operator-only)",
        vec![],
        Handler { workspace, stores },
    )
    .with_category("store")
    .with_returns(returns_object(
        "verification counts, deployment identity match, and verification timestamp (never secret material)",
    ))
    .with_expose(
        ExposeOptions::new()
            .with_palette(false)
            .with_mcp(false)
            .with_agent(false)
            .with_cli(true),
    );
    Builtin {
        definition,
        schema: json!({
            "type": "object",
            "required": ["from"],
            "properties": {
                "from": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 4096,
                    "description": "Path to a keyring pg_dump plain SQL file, a restored backup connection TOML file, or a separate copy of a files keyring directory"
                }
            },
            "additionalProperties": false,
        }),
    }
}

#[cfg(all(test, feature = "store-postgres", unix))]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use afd::failure;
    use umbel_store_postgres::{
        ATTEST_KEY, FilesKeyring, KeyringBackend, LivePgVerifyContext, NAMING_KEY,
        STATE_LOOKUP_KEY, TestKeyService, verify_files_keyring_copy, verify_pg_keyring_dump,
    };

    use crate::store::command_error;

    #[test]
    fn serialized_verify_command_errors_redact_malformed_cast_and_files_map_key_sentinels() {
        let tmp = tempfile::tempdir().expect("tempdir");

        // 1. Malformed SQL dump cast sentinel serialized through `command_error`.
        let dump_path = tmp.path().join("bad-cast.sql");
        std::fs::write(
            &dump_path,
            "INSERT INTO umbel_keyring.state VALUES (1, 1, 'umbel-root-ok'::SENTINEL_CMD_CAST_901 trailing, 100, NULL, 100);",
        )
        .unwrap();
        let ks = TestKeyService::new();
        let dump_err = verify_pg_keyring_dump(
            &dump_path,
            &ks,
            &[0x11u8; 32],
            &[],
            &LivePgVerifyContext::default(),
        )
        .expect_err("malformed cast must fail");
        let dump_res: afd::CommandResult<serde_json::Value> = failure(command_error(&dump_err));
        let dump_json = serde_json::to_string(&dump_res).expect("serialize dump error");
        assert!(
            !dump_json.contains("SENTINEL_CMD_CAST_901"),
            "serialized CLI error leaked cast sentinel (code={:?})",
            dump_res.error.as_ref().map(|e| e.code.as_str())
        );

        // 2. Tampered `files` keyring copy sentinel serialized through `command_error`.
        let live_dir = tmp.path().join("live");
        let copy_dir = tmp.path().join("copy");
        let kr = FilesKeyring::open(&live_dir).expect("open live");
        let naming = kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
        let _ = kr.get_or_create_long_lived(ATTEST_KEY).expect("attest");
        let _ = kr
            .get_or_create_long_lived(STATE_LOOKUP_KEY)
            .expect("state_lookup");
        let _ = kr.ensure_epoch_key("main", "s_alpha", 1, 1).expect("ep1");
        std::fs::create_dir_all(copy_dir.join("long_lived")).unwrap();
        let copy_state = copy_dir.join("state.json");
        let mut parsed: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(live_dir.join("state.json")).unwrap())
                .unwrap();
        let mut rec = parsed["epochs"]["main/s_alpha/1"].clone();
        rec["backendId"] = serde_json::json!("SENTINEL_CMD_BACKEND_903");
        parsed["epochs"]
            .as_object_mut()
            .unwrap()
            .insert("SENTINEL_CMD_MAPKEY_902".to_owned(), rec);
        std::fs::write(&copy_state, serde_json::to_vec_pretty(&parsed).unwrap()).unwrap();
        std::fs::set_permissions(&copy_state, std::fs::Permissions::from_mode(0o600)).unwrap();

        let files_err = verify_files_keyring_copy(&copy_dir, &live_dir, &kr, &naming, &[])
            .expect_err("tampered files copy must fail");
        let files_res: afd::CommandResult<serde_json::Value> = failure(command_error(&files_err));
        let files_json = serde_json::to_string(&files_res).expect("serialize files error");
        assert!(
            !files_json.contains("SENTINEL_CMD_MAPKEY_902"),
            "serialized CLI error leaked map key sentinel (code={:?})",
            files_res.error.as_ref().map(|e| e.code.as_str())
        );
        assert!(
            !files_json.contains("SENTINEL_CMD_BACKEND_903"),
            "serialized CLI error leaked backend sentinel (code={:?})",
            files_res.error.as_ref().map(|e| e.code.as_str())
        );

        // 3. Valid `files` backup copy containing an extra long-lived key not in the live keyring:
        // passes initial copy verification and fails in `record_backup_verified_if_current`
        // without echoing the backup-supplied key name into the serialized `CommandResult`.
        let extra_dir = tmp.path().join("copy-extra-ll");
        copy_dir_0600(&live_dir, &extra_dir);
        let sentinel_name = "host:SENTINEL_EXTRA_LL_904";
        let hex_name: String = sentinel_name.bytes().map(|b| format!("{b:02x}")).collect();
        let extra_key_path = extra_dir.join("long_lived").join(format!("{hex_name}.key"));
        std::fs::write(&extra_key_path, [0x77u8; 32]).expect("write extra ll key");
        std::fs::set_permissions(&extra_key_path, std::fs::Permissions::from_mode(0o600)).unwrap();

        let report = verify_files_keyring_copy(&extra_dir, &live_dir, &kr, &naming, &[])
            .expect("copy with extra long-lived key passes initial verify");
        let rec_err = kr
            .record_backup_verified_if_current(1_700_000_000_000, &report.snapshot())
            .expect_err(
                "record_backup_verified_if_current must reject extra backup long-lived key",
            );
        let rec_res: afd::CommandResult<serde_json::Value> = failure(command_error(&rec_err));
        let rec_json = serde_json::to_string(&rec_res).expect("serialize record conflict error");
        assert!(
            !rec_json.contains("SENTINEL_EXTRA_LL_904"),
            "serialized CLI conflict error leaked backup long-lived key name (code={:?})",
            rec_res.error.as_ref().map(|e| e.code.as_str())
        );
    }

    fn copy_dir_0600(src: &std::path::Path, dst: &std::path::Path) {
        std::fs::create_dir_all(dst).expect("create copy dir");
        std::fs::set_permissions(dst, std::fs::Permissions::from_mode(0o700))
            .expect("chmod copy dir");
        for entry in std::fs::read_dir(src).expect("read src dir") {
            let entry = entry.expect("dir entry");
            let name = entry.file_name();
            if name.to_string_lossy().starts_with('.') {
                continue;
            }
            let src_path = entry.path();
            let dst_path = dst.join(&name);
            if src_path.is_dir() {
                copy_dir_0600(&src_path, &dst_path);
            } else {
                std::fs::copy(&src_path, &dst_path).expect("copy file");
                std::fs::set_permissions(&dst_path, std::fs::Permissions::from_mode(0o600))
                    .expect("chmod copied file");
            }
        }
    }
}
