//! Edge-case tests for space archive v1 verification, history-only embedded memory restores,
//! bounded JSONL line reads, and `knowledge-index` rebuild failure reporting.

use std::path::Path;

use afd::{CommandContext, CommandError, failure, fixed_clock};
use serde_json::{Value, json};
use umbel::plugins::sdk;

use super::{
    T0, cli_combined, combined_embedded_toml, copy_dir_recursive, human,
    recompute_manifest_digests, seal_combined, seed_space,
};
use crate::support::memory::MemoryProbe;
use crate::support::store::StoreProbe;
use crate::support::{self, Scripted, call};

#[tokio::test]
async fn history_only_embedded_memory_archive_preserves_store_id_and_accepts_new_writes() {
    let ws_a = support::workspace(&combined_embedded_toml());
    {
        let host_a = seal_combined(ws_a.path(), None);
        let m = call(
            &host_a,
            human("ada"),
            "mem-remember",
            json!({
                "space": "main",
                "args": {
                    "n": 1,
                    "subject": "ephemeral-history",
                    "text": "Written then forgotten before backup.",
                    "tags": ["ephemeral"]
                }
            }),
        )
        .await;
        assert!(m.success, "{m:?}");
        let id = m.data.unwrap()["ids"][0].as_str().unwrap().to_owned();
        let fg = call(
            &host_a,
            human("ada"),
            "mem-change",
            json!({ "space": "main", "args": { "op": "forget", "ids": [id] } }),
        )
        .await;
        assert!(fg.success, "{fg:?}");
    }

    let src_mem_store_id: String = {
        let conn =
            rusqlite::Connection::open(ws_a.path().join("state/spaces/main/store/memory.sqlite3"))
                .unwrap();
        conn.query_row("SELECT value FROM meta WHERE key = 'store_id'", [], |r| {
            r.get(0)
        })
        .unwrap()
    };

    let bak = cli_combined(ws_a.path(), &["call", "store-backup", "path=backups/hist"]).await;
    assert_eq!(bak.code, 0, "{}", bak.stdout);
    let man: Value = serde_json::from_str(
        &std::fs::read_to_string(ws_a.path().join("backups/hist/manifest.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(
        man["memoryKeys"]["storeId"],
        json!(src_mem_store_id),
        "history-only embedded backup must record memory.sqlite3's storeId, not store.sqlite3's: {man}"
    );

    let ws_b = support::workspace(&combined_embedded_toml());
    copy_dir_recursive(
        &ws_a.path().join("backups/hist"),
        &ws_b.path().join("backups/hist"),
    );
    let keys_arg = format!(
        "keys={}",
        ws_a.path()
            .join("state/spaces/main/store/memory.keys")
            .display()
    );
    let res = cli_combined(
        ws_b.path(),
        &["call", "store-restore", "path=backups/hist", &keys_arg],
    )
    .await;
    assert_eq!(res.code, 0, "{}", res.stdout);
    let data = &res.json()["data"];
    assert_eq!(data["memory"], json!(true));
    assert_eq!(data["memoryKeys"], json!("present"));
    assert_eq!(data["healthy"], json!(true));

    // Restored space must accept a brand-new `mem-remember` write cleanly (proving `memory.sqlite3`
    // and `memory.keys` agree on `store_id`).
    let host_b = seal_combined(ws_b.path(), None);
    let next = call(
        &host_b,
        human("ada"),
        "mem-remember",
        json!({
            "space": "main",
            "args": {
                "n": 2,
                "subject": "after-history-restore",
                "text": "Fresh memory after restoring history-only archive.",
                "tags": ["post"]
            }
        }),
    )
    .await;
    assert!(
        next.success,
        "mem-remember must succeed after history-only restore: {next:?}"
    );
}

#[tokio::test]
async fn history_only_embedded_memory_archive_restores_without_keys_flag_and_accepts_new_writes() {
    let ws_a = support::workspace(&combined_embedded_toml());
    {
        let host_a = seal_combined(ws_a.path(), None);
        let m = call(
            &host_a,
            human("ada"),
            "mem-remember",
            json!({
                "space": "main",
                "args": {
                    "n": 1,
                    "subject": "ephemeral-history-no-keys",
                    "text": "Written then forgotten before backup.",
                    "tags": ["ephemeral"]
                }
            }),
        )
        .await;
        assert!(m.success, "{m:?}");
        let id = m.data.unwrap()["ids"][0].as_str().unwrap().to_owned();
        let fg = call(
            &host_a,
            human("ada"),
            "mem-change",
            json!({ "space": "main", "args": { "op": "forget", "ids": [id] } }),
        )
        .await;
        assert!(fg.success, "{fg:?}");
    }

    let src_mem_store_id: String = {
        let conn =
            rusqlite::Connection::open(ws_a.path().join("state/spaces/main/store/memory.sqlite3"))
                .unwrap();
        conn.query_row("SELECT value FROM meta WHERE key = 'store_id'", [], |r| {
            r.get(0)
        })
        .unwrap()
    };

    let bak = cli_combined(ws_a.path(), &["call", "store-backup", "path=backups/hist"]).await;
    assert_eq!(bak.code, 0, "{}", bak.stdout);

    // Restore into an empty workspace WITHOUT passing `keys=`.
    let ws_b = support::workspace(&combined_embedded_toml());
    copy_dir_recursive(
        &ws_a.path().join("backups/hist"),
        &ws_b.path().join("backups/hist"),
    );
    let res = cli_combined(ws_b.path(), &["call", "store-restore", "path=backups/hist"]).await;
    assert_eq!(res.code, 0, "{}", res.stdout);
    let data = &res.json()["data"];
    assert_eq!(data["memory"], json!(true));
    assert_eq!(data["memoryKeys"], json!("present"));
    assert_eq!(data["healthy"], json!(true), "{data}");

    let keys_path = ws_b.path().join("state/spaces/main/store/memory.keys");
    assert!(
        keys_path.is_file(),
        "history-only restore without keys= must create memory.keys"
    );
    let (keys_store_id, key_count): (String, i64) = {
        let conn = rusqlite::Connection::open(&keys_path).unwrap();
        let sid: String = conn
            .query_row("SELECT store_id FROM meta", [], |r| r.get(0))
            .unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM record_keys", [], |r| r.get(0))
            .unwrap();
        (sid, count)
    };
    assert_eq!(
        keys_store_id, src_mem_store_id,
        "created memory.keys must carry the archive's store_id"
    );
    assert_eq!(
        key_count, 0,
        "created memory.keys for history-only archive must be empty"
    );

    // Restored space must accept a brand-new `mem-remember` write cleanly.
    let host_b = seal_combined(ws_b.path(), None);
    let next = call(
        &host_b,
        human("ada"),
        "mem-remember",
        json!({
            "space": "main",
            "args": {
                "n": 2,
                "subject": "after-keyless-history-restore",
                "text": "Fresh memory after keyless restore of history-only archive.",
                "tags": ["post"]
            }
        }),
    )
    .await;
    assert!(
        next.success,
        "mem-remember must succeed after keyless history-only restore: {next:?}"
    );

    // Control: an archive with one live memory restored without `keys=` still refuses with
    // `MEMORY_KEYS_MISSING` and writes nothing.
    let ws_live = support::workspace(&combined_embedded_toml());
    {
        let host_live = seal_combined(ws_live.path(), None);
        let m = call(
            &host_live,
            human("ada"),
            "mem-remember",
            json!({
                "space": "main",
                "args": {
                    "n": 1,
                    "subject": "single-live-memory",
                    "text": "Still live at backup time.",
                    "tags": ["live"]
                }
            }),
        )
        .await;
        assert!(m.success, "{m:?}");
    }
    let live_bak = cli_combined(
        ws_live.path(),
        &["call", "store-backup", "path=backups/live"],
    )
    .await;
    assert_eq!(live_bak.code, 0, "{}", live_bak.stdout);

    let ws_live_dst = support::workspace(&combined_embedded_toml());
    copy_dir_recursive(
        &ws_live.path().join("backups/live"),
        &ws_live_dst.path().join("backups/live"),
    );
    let live_res = cli_combined(
        ws_live_dst.path(),
        &["call", "store-restore", "path=backups/live"],
    )
    .await;
    assert_ne!(
        live_res.code, 0,
        "restore of an archive with a live memory without keys= must fail: {}",
        live_res.stdout
    );
    let err = &live_res.json()["error"];
    assert_eq!(err["code"], json!("MEMORY_KEYS_MISSING"), "{err}");
    let live_store = ws_live_dst.path().join("state/spaces/main/store");
    assert!(
        !live_store.join("store.sqlite3").exists()
            && !live_store.join("memory.sqlite3").exists()
            && !live_store.join("memory.keys").exists(),
        "refused live-memory restore must write no store or memory files"
    );
}

#[tokio::test]
async fn history_only_embedded_restore_refuses_non_regular_local_keyfile_entry() {
    let ws_a = support::workspace(&combined_embedded_toml());
    {
        let host_a = seal_combined(ws_a.path(), None);
        let m = call(
            &host_a,
            human("ada"),
            "mem-remember",
            json!({ "space": "main", "args": { "n": 1, "subject": "hist-nonreg", "text": "gone" } }),
        )
        .await;
        assert!(m.success, "{m:?}");
        let id = m.data.unwrap()["ids"][0].as_str().unwrap().to_owned();
        let fg = call(
            &host_a,
            human("ada"),
            "mem-change",
            json!({ "space": "main", "args": { "op": "forget", "ids": [id] } }),
        )
        .await;
        assert!(fg.success, "{fg:?}");
    }
    let bak = cli_combined(ws_a.path(), &["call", "store-backup", "path=backups/hist"]).await;
    assert_eq!(bak.code, 0, "{}", bak.stdout);

    // 1. Directory at `memory.keys`: refused before writing `store.sqlite3`.
    let ws_dir = support::workspace(&combined_embedded_toml());
    copy_dir_recursive(
        &ws_a.path().join("backups/hist"),
        &ws_dir.path().join("backups/hist"),
    );
    let dir_store = ws_dir.path().join("state/spaces/main/store");
    std::fs::create_dir_all(dir_store.join("memory.keys")).unwrap();
    let res = cli_combined(
        ws_dir.path(),
        &["call", "store-restore", "path=backups/hist"],
    )
    .await;
    assert_ne!(res.code, 0, "{}", res.stdout);
    assert_eq!(res.json()["error"]["code"], json!("STORE_RESTORE_INVALID"));
    assert!(
        !dir_store.join("store.sqlite3").exists() && dir_store.join("memory.keys").is_dir(),
        "refusal must not write store.sqlite3 or remove the existing directory"
    );

    // 2. Dangling symlink at `memory.keys` (Unix): refused instead of silently replaced.
    #[cfg(unix)]
    {
        let ws_sym = support::workspace(&combined_embedded_toml());
        copy_dir_recursive(
            &ws_a.path().join("backups/hist"),
            &ws_sym.path().join("backups/hist"),
        );
        let sym_store = ws_sym.path().join("state/spaces/main/store");
        std::fs::create_dir_all(&sym_store).unwrap();
        let sym_keys = sym_store.join("memory.keys");
        std::os::unix::fs::symlink(ws_sym.path().join("unmounted/memory.keys"), &sym_keys).unwrap();
        let res = cli_combined(
            ws_sym.path(),
            &["call", "store-restore", "path=backups/hist"],
        )
        .await;
        assert_ne!(res.code, 0, "{}", res.stdout);
        assert_eq!(res.json()["error"]["code"], json!("STORE_RESTORE_INVALID"));
        assert!(
            !sym_store.join("store.sqlite3").exists()
                && std::fs::symlink_metadata(&sym_keys)
                    .unwrap()
                    .file_type()
                    .is_symlink(),
            "refusal must not write store.sqlite3 or replace the dangling symlink"
        );
    }
}

#[tokio::test]
async fn archive_cross_item_invariants_refuse_rev_gaps_and_key_mismatches() {
    let ws_a = support::workspace(&combined_embedded_toml());
    {
        let host_a = seal_combined(ws_a.path(), None);
        seed_space(&host_a, "main").await;
    }
    let bak = cli_combined(ws_a.path(), &["call", "store-backup", "path=backups/snap"]).await;
    assert_eq!(bak.code, 0, "{}", bak.stdout);
    let snap = ws_a.path().join("backups/snap");

    // 1. Gapped `changes.jsonl` revision (`rev: 1` -> `rev: 3`) with recomputed sha256/heads/digest.
    {
        let ws = support::workspace(&combined_embedded_toml());
        let dir = ws.path().join("backups/gap");
        copy_dir_recursive(&snap, &dir);
        let ch_path = dir.join("changes.jsonl");
        let lines: Vec<String> = std::fs::read_to_string(&ch_path)
            .unwrap()
            .lines()
            .enumerate()
            .map(|(i, l)| {
                let mut v: Value = serde_json::from_str(l).unwrap();
                if i == 1 {
                    v["rev"] = json!(3);
                }
                serde_json::to_string(&v).unwrap()
            })
            .collect();
        std::fs::write(&ch_path, format!("{}\n", lines.join("\n"))).unwrap();
        let man_path = dir.join("manifest.json");
        let mut man: Value =
            serde_json::from_str(&std::fs::read_to_string(&man_path).unwrap()).unwrap();
        man["heads"]["documents"] = json!(3);
        std::fs::write(&man_path, serde_json::to_vec_pretty(&man).unwrap()).unwrap();
        recompute_manifest_digests(&dir);

        let res = cli_combined(ws.path(), &["call", "store-restore", "path=backups/gap"]).await;
        assert_ne!(res.code, 0);
        let err = &res.json()["error"];
        assert_eq!(err["code"], json!("STORE_RESTORE_INVALID"), "{err}");
        assert_eq!(err["details"]["file"], json!("changes.jsonl"), "{err}");
    }

    // 2. Missing `memory-keys.jsonl` descriptor for a live memory record.
    {
        let ws = support::workspace(&combined_embedded_toml());
        let dir = ws.path().join("backups/missing-key");
        copy_dir_recursive(&snap, &dir);
        let mk_path = dir.join("memory-keys.jsonl");
        let lines: Vec<String> = std::fs::read_to_string(&mk_path)
            .unwrap()
            .lines()
            .take(1)
            .map(str::to_owned)
            .collect();
        std::fs::write(&mk_path, format!("{}\n", lines.join("\n"))).unwrap();
        recompute_manifest_digests(&dir);

        let dropped: Vec<String> = std::fs::read_to_string(dir.join("memory.jsonl"))
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str::<Value>(l).unwrap())
            .filter(|v| v["state"] == json!("live"))
            .map(|v| v["id"].as_str().unwrap().to_owned())
            .filter(|id| !lines.iter().any(|l| l.contains(id.as_str())))
            .collect();
        assert!(
            !dropped.is_empty(),
            "the test drops a live record's descriptor"
        );

        let res = cli_combined(
            ws.path(),
            &["call", "store-restore", "path=backups/missing-key"],
        )
        .await;
        assert_ne!(res.code, 0);
        let err = &res.json()["error"];
        assert_eq!(err["code"], json!("STORE_RESTORE_INVALID"), "{err}");
        assert_eq!(err["details"]["file"], json!("memory-keys.jsonl"), "{err}");
        // The host answers in the words of the shared rule both stores apply (#4539 row 26(a)).
        assert_eq!(
            err["message"],
            json!(format!(
                "live memory record `{}` has no descriptor in memory-keys.jsonl",
                dropped[0]
            )),
            "{err}"
        );
    }

    // 3. Orphan `memory-keys.jsonl` descriptor naming a non-live record.
    {
        let ws = support::workspace(&combined_embedded_toml());
        let dir = ws.path().join("backups/orphan-key");
        copy_dir_recursive(&snap, &dir);
        let mk_path = dir.join("memory-keys.jsonl");
        let mut lines: Vec<String> = std::fs::read_to_string(&mk_path)
            .unwrap()
            .lines()
            .map(str::to_owned)
            .collect();
        let mut extra: Value = serde_json::from_str(&lines[0]).unwrap();
        extra["id"] = json!("mem_zzz_orphan");
        lines.push(serde_json::to_string(&extra).unwrap());
        lines.sort();
        std::fs::write(&mk_path, format!("{}\n", lines.join("\n"))).unwrap();
        recompute_manifest_digests(&dir);

        let res = cli_combined(
            ws.path(),
            &["call", "store-restore", "path=backups/orphan-key"],
        )
        .await;
        assert_ne!(res.code, 0);
        let err = &res.json()["error"];
        assert_eq!(err["code"], json!("STORE_RESTORE_INVALID"), "{err}");
        assert_eq!(err["details"]["file"], json!("memory-keys.jsonl"), "{err}");
    }

    // 4. `manifest.memoryKeys.storeId` disagrees with `memory-keys.jsonl`.
    {
        let ws = support::workspace(&combined_embedded_toml());
        let dir = ws.path().join("backups/bad-store-id");
        copy_dir_recursive(&snap, &dir);
        let man_path = dir.join("manifest.json");
        let mut man: Value =
            serde_json::from_str(&std::fs::read_to_string(&man_path).unwrap()).unwrap();
        man["memoryKeys"]["storeId"] = json!("00000000000000000000000000000000");
        std::fs::write(&man_path, serde_json::to_vec_pretty(&man).unwrap()).unwrap();

        let res = cli_combined(
            ws.path(),
            &["call", "store-restore", "path=backups/bad-store-id"],
        )
        .await;
        assert_ne!(res.code, 0);
        let err = &res.json()["error"];
        assert_eq!(err["code"], json!("STORE_RESTORE_INVALID"), "{err}");
        assert_eq!(err["details"]["file"], json!("manifest.json"), "{err}");
    }
}

/// #4539 row 26(b), D251: an embedded archive holding live memory restored with no `keys=` and no
/// `memory.keys` in the target space is refused with `MEMORY_KEYS_MISSING` and a suggestion that
/// says how to supply the keys. Nothing is written, documents included: the keyed restore that
/// follows meets an empty target, not the non-empty refusal.
#[tokio::test]
async fn embedded_restore_without_memory_keys_is_refused_and_writes_nothing() {
    let ws_a = support::workspace(&combined_embedded_toml());
    {
        let host_a = seal_combined(ws_a.path(), None);
        seed_space(&host_a, "main").await;
    }
    let bak = cli_combined(ws_a.path(), &["call", "store-backup", "path=backups/snap"]).await;
    assert_eq!(bak.code, 0, "{}", bak.stdout);

    let ws_b = support::workspace(&combined_embedded_toml());
    copy_dir_recursive(
        &ws_a.path().join("backups/snap"),
        &ws_b.path().join("backups/snap"),
    );
    let res = cli_combined(ws_b.path(), &["call", "store-restore", "path=backups/snap"]).await;
    assert_ne!(
        res.code, 0,
        "keyless restore must be refused: {}",
        res.stdout
    );
    let err = &res.json()["error"];
    assert_eq!(err["code"], json!("MEMORY_KEYS_MISSING"), "{err}");
    assert!(
        err["suggestion"]
            .as_str()
            .is_some_and(|s| s.contains("keys=")),
        "the refusal says how to supply the keys: {err}"
    );
    let store = ws_b.path().join("state/spaces/main/store");
    assert!(
        !store.join("memory.sqlite3").exists() && !store.join("memory.keys").exists(),
        "a refused restore writes no memory"
    );

    let keys = ws_a
        .path()
        .join("state/spaces/main/store/memory.keys")
        .display()
        .to_string();
    let keyed = cli_combined(
        ws_b.path(),
        &[
            "call",
            "store-restore",
            "path=backups/snap",
            "--keys",
            &keys,
        ],
    )
    .await;
    assert_eq!(
        keyed.code, 0,
        "the keyed restore finds the target empty after the refusal: {}",
        keyed.stdout
    );
}

/// #4539 row 26(b), D251: a supplied `memory.keys` that lacks one live record's entry is refused
/// with `MEMORY_KEY_ABSENT` naming the record, and nothing is written.
#[tokio::test]
async fn embedded_restore_with_a_key_file_missing_an_entry_is_refused() {
    let ws_a = support::workspace(&combined_embedded_toml());
    {
        let host_a = seal_combined(ws_a.path(), None);
        seed_space(&host_a, "main").await;
    }
    let bak = cli_combined(ws_a.path(), &["call", "store-backup", "path=backups/snap"]).await;
    assert_eq!(bak.code, 0, "{}", bak.stdout);

    let ws_b = support::workspace(&combined_embedded_toml());
    copy_dir_recursive(
        &ws_a.path().join("backups/snap"),
        &ws_b.path().join("backups/snap"),
    );
    // A copy of the source key file without one live record's entry.
    let partial = ws_b.path().join("partial.keys");
    std::fs::copy(
        ws_a.path().join("state/spaces/main/store/memory.keys"),
        &partial,
    )
    .unwrap();
    let dropped: String = {
        let conn = rusqlite::Connection::open(&partial).unwrap();
        let id: String = conn
            .query_row(
                "SELECT id FROM record_keys WHERE key IS NOT NULL ORDER BY id LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        conn.execute("DELETE FROM record_keys WHERE id = ?1", [&id])
            .unwrap();
        id
    };
    let keys = partial.display().to_string();
    let res = cli_combined(
        ws_b.path(),
        &[
            "call",
            "store-restore",
            "path=backups/snap",
            "--keys",
            &keys,
        ],
    )
    .await;
    assert_ne!(res.code, 0, "restore must be refused: {}", res.stdout);
    let err = &res.json()["error"];
    assert_eq!(err["code"], json!("MEMORY_KEY_ABSENT"), "{err}");
    assert!(
        err["message"]
            .as_str()
            .is_some_and(|m| m.contains(&dropped)),
        "the refusal names the record: {err}"
    );
    let store = ws_b.path().join("state/spaces/main/store");
    assert!(
        !store.join("store.sqlite3").exists() && !store.join("memory.sqlite3").exists(),
        "a refused restore writes nothing"
    );
}

#[tokio::test]
async fn oversized_archive_jsonl_line_is_refused_with_file_detail() {
    let ws_a = support::workspace(&combined_embedded_toml());
    {
        let host_a = seal_combined(ws_a.path(), None);
        seed_space(&host_a, "main").await;
    }
    let bak = cli_combined(ws_a.path(), &["call", "store-backup", "path=backups/snap"]).await;
    assert_eq!(bak.code, 0, "{}", bak.stdout);

    let ws_b = support::workspace(&combined_embedded_toml());
    let dir = ws_b.path().join("backups/huge-line");
    copy_dir_recursive(&ws_a.path().join("backups/snap"), &dir);

    // Replace `documents.jsonl` with a single 33 MiB line (no newline) exceeding the 32 MiB cap.
    let huge = vec![b'a'; 33 * 1024 * 1024];
    std::fs::write(dir.join("documents.jsonl"), &huge).unwrap();

    let res = cli_combined(
        ws_b.path(),
        &["call", "store-restore", "path=backups/huge-line"],
    )
    .await;
    assert_ne!(res.code, 0, "oversized archive line must be refused");
    let err = &res.json()["error"];
    assert_eq!(err["code"], json!("STORE_RESTORE_INVALID"), "{err}");
    assert_eq!(err["details"]["file"], json!("documents.jsonl"), "{err}");
    assert!(
        err["message"]
            .as_str()
            .is_some_and(|m| m.contains("exceeding") && m.contains("limit")),
        "oversized line must be refused by the byte limit before JSON parsing: {err}"
    );
}

#[tokio::test]
async fn failing_knowledge_index_rebuild_returns_success_with_warning_and_readable_docs() {
    let ws_a = support::workspace(&combined_embedded_toml());
    {
        let host_a = seal_combined(ws_a.path(), None);
        seed_space(&host_a, "main").await;
    }
    let bak = cli_combined(ws_a.path(), &["call", "store-backup", "path=backups/snap"]).await;
    assert_eq!(bak.code, 0, "{}", bak.stdout);

    let ws_b = support::workspace(&combined_embedded_toml());
    copy_dir_recursive(
        &ws_a.path().join("backups/snap"),
        &ws_b.path().join("backups/snap"),
    );
    let keys_arg = format!(
        "keys={}",
        ws_a.path()
            .join("state/spaces/main/store/memory.keys")
            .display()
    );

    let run = support::cli_with(
        ws_b.path(),
        &["call", "store-restore", "path=backups/snap", &keys_arg],
        Scripted::no_terminal(),
        |b| {
            let failing_idx =
                support::fixture("knowledge-index", |_input: Value, _ctx: CommandContext| {
                    failure::<Value>(
                        CommandError::new("INDEX_REBUILD_BOOM", "synthetic rebuild failure")
                            .with_suggestion("Retry knowledge-index."),
                    )
                });
            b.with_compiled(sdk(StoreProbe::new()))
                .with_compiled(sdk(MemoryProbe::new()))
                .with_clock(fixed_clock(T0))
                .register_with_schema(
                    failing_idx,
                    json!({
                        "type": "object",
                        "properties": {
                            "space": { "type": "string" },
                            "rebuild": { "type": "boolean" }
                        },
                        "additionalProperties": false
                    }),
                )
        },
    )
    .await;
    assert_eq!(
        run.code, 0,
        "store-restore must still succeed when knowledge-index fails: {}",
        run.stdout
    );
    let body = run.json();
    assert_eq!(body["success"], json!(true), "{body}");
    let data = &body["data"];
    assert_eq!(data["indexRebuilt"], json!(false), "{data}");
    assert!(
        data["indexRebuildError"]
            .as_str()
            .is_some_and(|s| s.contains("synthetic rebuild failure")),
        "expected indexRebuildError detail: {data}"
    );
    assert!(
        body["warnings"].as_array().is_some_and(|ws| ws
            .iter()
            .any(|w| w["code"] == json!("STORE_INDEX_REBUILD_FAILED"))),
        "expected STORE_INDEX_REBUILD_FAILED warning: {body}"
    );

    // Committed documents must remain readable despite the index rebuild failure.
    let host_b = seal_combined(ws_b.path(), None);
    let doc = call(
        &host_b,
        human("ada"),
        "sp-read",
        json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
    )
    .await;
    assert!(doc.success, "committed doc must be readable: {doc:?}");
    assert_eq!(doc.data.unwrap()["result"], json!("notes/alpha"));
}

#[tokio::test]
async fn embedded_digest_mismatch_rolls_back_and_preserves_preexisting_empty_memory() {
    // Seed a documents+graph-only space (no memory!) with 2 graph nodes.
    let ws_a = support::workspace(&combined_embedded_toml());
    {
        let host_a = seal_combined(ws_a.path(), None);
        let put = call(
            &host_a,
            human("ada"),
            "sp-write",
            json!({
                "space": "main",
                "op": "doc-put",
                "args": { "id": "notes/alpha", "text": "alpha doc", "access": ["space"] }
            }),
        )
        .await;
        assert!(put.success, "{put:?}");
    }
    {
        let spaces_dir = ws_a.path().join("state/spaces");
        std::thread::spawn(move || {
            use umbel_store::{Backend, DocGraph, Edge, GraphBatch, Node};
            use umbel_store_embedded::{EmbeddedBackend, StoreOptions};
            let backend = EmbeddedBackend::new(
                spaces_dir,
                StoreOptions {
                    lock_timeout_ms: 5_000,
                },
            );
            let space = backend.open_space("main").expect("open space");
            space
                .graph
                .apply(
                    GraphBatch {
                        entries: vec![(
                            "notes/alpha".to_owned(),
                            Some(DocGraph {
                                nodes: vec![
                                    Node {
                                        id: "tag:a".to_owned(),
                                        kind: "tag".to_owned(),
                                        label: "a".to_owned(),
                                    },
                                    Node {
                                        id: "tag:z".to_owned(),
                                        kind: "tag".to_owned(),
                                        label: "z".to_owned(),
                                    },
                                ],
                                edges: vec![
                                    Edge {
                                        from: "notes/alpha".to_owned(),
                                        to: "tag:a".to_owned(),
                                        kind: "tags".to_owned(),
                                        weight: 1,
                                    },
                                    Edge {
                                        from: "notes/alpha".to_owned(),
                                        to: "tag:z".to_owned(),
                                        kind: "tags".to_owned(),
                                        weight: 1,
                                    },
                                ],
                            }),
                        )],
                    },
                    1,
                )
                .expect("apply graph");
        })
        .join()
        .unwrap();
    }
    let bak = cli_combined(ws_a.path(), &["call", "store-backup", "path=backups/good"]).await;
    assert_eq!(bak.code, 0, "{}", bak.stdout);

    // Prepare a mutated copy whose `graph.jsonl` lists edges in reverse canonical order (recomputing
    // sha256 + manifest digest so `verify_archive_dir` accepts it, while re-export sorts edges back
    // into canonical order and triggers a post-import `archive_digest` mismatch!).
    let ws_b = support::workspace(&combined_embedded_toml());
    let good_dir = ws_b.path().join("backups/good");
    let bad_dir = ws_b.path().join("backups/bad-graph-order");
    copy_dir_recursive(&ws_a.path().join("backups/good"), &good_dir);
    copy_dir_recursive(&ws_a.path().join("backups/good"), &bad_dir);
    {
        let gp = bad_dir.join("graph.jsonl");
        let line = std::fs::read_to_string(&gp).unwrap();
        let mut v: Value = serde_json::from_str(line.trim()).unwrap();
        let edges = v["contribution"]["edges"].as_array_mut().unwrap();
        assert!(edges.len() >= 2, "expected >= 2 edges: {v}");
        edges.reverse();
        std::fs::write(&gp, format!("{}\n", serde_json::to_string(&v).unwrap())).unwrap();
        recompute_manifest_digests(&bad_dir);
    }

    // Pre-create an initialized empty `memory.sqlite3` with a pre-existing `erasure_log` row on
    // target `ws_b` (no memory items are in this doc-only archive).
    {
        let host_b = seal_combined(ws_b.path(), None);
        let m = call(
            &host_b,
            human("ada"),
            "mem-remember",
            json!({ "space": "main", "args": { "n": 1, "subject": "tmp", "text": "tmp" } }),
        )
        .await;
        assert!(m.success, "{m:?}");
    }
    let b_store = ws_b.path().join("state/spaces/main/store");
    {
        let mconn = rusqlite::Connection::open(b_store.join("memory.sqlite3")).unwrap();
        for tbl in [
            "record_access",
            "records",
            "versions",
            "observations",
            "tombstones",
            "changes",
            "change_access",
            "change_actor",
            "capture_erasures",
            "idempotency",
            "records_fts",
            "record_derived",
        ] {
            let _ = mconn.execute(&format!("DELETE FROM {tbl}"), []);
        }
        mconn
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS erasure_log (\
                    seq INTEGER PRIMARY KEY AUTOINCREMENT, \
                    ids TEXT NOT NULL, \
                    at  INTEGER NOT NULL\
                 ) STRICT; \
                 INSERT INTO erasure_log (seq, ids, at) VALUES (1, '[\"kept\"]', 1000);",
            )
            .unwrap();
    }

    // Restoring `bad-graph-order` must fail with `STORE_RESTORE_INVALID`, roll back `store.sqlite3`
    // to empty, AND preserve the pre-existing empty `memory.sqlite3` + `erasure_log`!
    let bad_res = cli_combined(
        ws_b.path(),
        &["call", "store-restore", "path=backups/bad-graph-order"],
    )
    .await;
    assert_ne!(
        bad_res.code, 0,
        "digest mismatch must fail: {}",
        bad_res.stdout
    );
    assert_eq!(
        bad_res.json()["error"]["code"],
        json!("STORE_RESTORE_INVALID"),
        "{}",
        bad_res.stdout
    );
    assert!(
        b_store.join("memory.sqlite3").is_file(),
        "doc-only restore rollback must not delete pre-existing empty memory.sqlite3"
    );
    {
        let mconn = rusqlite::Connection::open(b_store.join("memory.sqlite3")).unwrap();
        let count: i64 = mconn
            .query_row("SELECT COUNT(*) FROM erasure_log", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            count, 1,
            "pre-existing erasure_log must survive doc-only rollback"
        );
    }

    // Target space was rolled back cleanly to empty, so retrying with the genuine backup succeeds!
    let retry = cli_combined(ws_b.path(), &["call", "store-restore", "path=backups/good"]).await;
    assert_eq!(
        retry.code, 0,
        "retry with genuine backup must succeed after embedded digest-mismatch rollback: {}",
        retry.stdout
    );
}

#[tokio::test]
async fn large_legal_graph_contribution_crossing_32mib_round_trips_backup_and_restore() {
    use umbel_store::{Backend, DocGraph, Expect, GraphBatch, Node};
    use umbel_store_embedded::{EmbeddedBackend, StoreOptions};

    let ws_a = support::workspace(&combined_embedded_toml());
    {
        let host_a = seal_combined(ws_a.path(), None);
        let put = call(
            &host_a,
            human("ada"),
            "sp-write",
            json!({
                "space": "main",
                "op": "doc-put",
                "args": { "id": "notes/big-graph", "text": "doc with large graph", "access": ["space"] }
            }),
        )
        .await;
        assert!(put.success, "{put:?}");
    }
    // Insert a legal DocGraph whose serialized JSONL line exceeds 32 MiB (9,200 nodes × 3,700-byte
    // labels ≈ 34.8 MiB) directly into the embedded graph store.
    {
        let spaces_dir = ws_a.path().join("state/spaces");
        std::thread::spawn(move || {
            let backend = EmbeddedBackend::new(
                spaces_dir,
                StoreOptions {
                    lock_timeout_ms: 5_000,
                },
            );
            let space = backend.open_space("main").expect("open space");
            let label = "L".repeat(3_700);
            let nodes: Vec<Node> = (0..9_200)
                .map(|i| Node {
                    id: format!("tag:n-{i:05}"),
                    kind: "tag".to_owned(),
                    label: label.clone(),
                })
                .collect();
            space
                .graph
                .apply(
                    GraphBatch {
                        entries: vec![(
                            "notes/big-graph".to_owned(),
                            Some(DocGraph {
                                nodes,
                                edges: Vec::new(),
                            }),
                        )],
                    },
                    1,
                )
                .expect("apply legal large graph");
            let _ = Expect::Absent;
        })
        .join()
        .unwrap();
    }

    let bak = cli_combined(ws_a.path(), &["call", "store-backup", "path=backups/big"]).await;
    assert_eq!(
        bak.code, 0,
        "backup of legal >32 MiB graph failed: {}",
        bak.stdout
    );
    let graph_len = std::fs::metadata(ws_a.path().join("backups/big/graph.jsonl"))
        .unwrap()
        .len();
    assert!(
        graph_len > 32 * 1024 * 1024,
        "expected graph.jsonl line > 32 MiB, got {graph_len} bytes"
    );

    let ws_b = support::workspace(&combined_embedded_toml());
    copy_dir_recursive(
        &ws_a.path().join("backups/big"),
        &ws_b.path().join("backups/big"),
    );
    let res = cli_combined(ws_b.path(), &["call", "store-restore", "path=backups/big"]).await;
    assert_eq!(
        res.code, 0,
        "restore of legal >32 MiB graph must succeed: {}",
        res.stdout
    );
    assert_eq!(res.json()["data"]["healthy"], json!(true));
}

#[tokio::test]
async fn history_only_pg_archive_restores_into_embedded_target_with_existing_keyfile() {
    // Build a valid history-only PostgreSQL archive (0 live memory records, 1 tombstone + 2 memory
    // changes) and restore into an empty embedded target that ALREADY holds a valid `memory.keys`.
    let ws_src = support::workspace(&combined_embedded_toml());
    {
        let host = seal_combined(ws_src.path(), None);
        let m = call(
            &host,
            human("ada"),
            "mem-remember",
            json!({ "space": "main", "args": { "n": 1, "subject": "hist", "text": "gone" } }),
        )
        .await;
        assert!(m.success, "{m:?}");
        let id = m.data.unwrap()["ids"][0].as_str().unwrap().to_owned();
        let fg = call(
            &host,
            human("ada"),
            "mem-change",
            json!({ "space": "main", "args": { "op": "forget", "ids": [id] } }),
        )
        .await;
        assert!(fg.success, "{fg:?}");
    }
    let bak = cli_combined(
        ws_src.path(),
        &["call", "store-backup", "path=backups/pg-hist"],
    )
    .await;
    assert_eq!(bak.code, 0, "{}", bak.stdout);
    let pg_hist = ws_src.path().join("backups/pg-hist");
    // Rewrite manifest source to `postgres` / `epochs: []` (identical wire shape to a PG
    // history-only archive with 0 live records).
    {
        let mp = pg_hist.join("manifest.json");
        let mut man: Value = serde_json::from_str(&std::fs::read_to_string(&mp).unwrap()).unwrap();
        man["source"]["kind"] = json!("postgres");
        man["memoryKeys"] = json!({ "kind": "epochs", "epochs": [] });
        std::fs::write(&mp, serde_json::to_vec_pretty(&man).unwrap()).unwrap();
    }

    // Prepare an empty embedded target workspace that ALREADY has a valid `memory.keys` on disk.
    let ws_dst = support::workspace(&combined_embedded_toml());
    let dst_store = ws_dst.path().join("state/spaces/main/store");
    std::fs::create_dir_all(&dst_store).unwrap();
    std::fs::copy(
        ws_src.path().join("state/spaces/main/store/memory.keys"),
        dst_store.join("memory.keys"),
    )
    .unwrap();
    copy_dir_recursive(&pg_hist, &ws_dst.path().join("backups/pg-hist"));

    let res = cli_combined(
        ws_dst.path(),
        &["call", "store-restore", "path=backups/pg-hist"],
    )
    .await;
    assert_eq!(
        res.code, 0,
        "history-only PG archive must adopt pre-existing embedded memory.keys: {}",
        res.stdout
    );
    assert_eq!(res.json()["data"]["memoryKeys"], json!("present"));
    assert_eq!(res.json()["data"]["healthy"], json!(true));

    // New `mem-remember` write must succeed immediately using the adopted keyfile.
    let host_dst = seal_combined(ws_dst.path(), None);
    let next = call(
        &host_dst,
        human("ada"),
        "mem-remember",
        json!({ "space": "main", "args": { "n": 2, "subject": "post", "text": "works" } }),
    )
    .await;
    assert!(
        next.success,
        "mem-remember after history-only PG restore failed: {next:?}"
    );
}

/// #3701, amended by #4539 row 26 (D251): an embedded space archive holding unresolved PostgreSQL
/// `Wrapped` descriptors and AD v2 mirrors validates against `space-archive.v1.json` +
/// `archive-item.v1.json`, but an embedded target has no keyring to resolve them, so
/// `store-restore` refuses it whole (`KEYRING_EPOCH_MISSING`, or `MEMORY_KEYS_MISSING` without
/// `--keys`) and writes nothing, both mixed and wrapped-only. Only a D83 destroyed marker for the
/// wrapped record settles it, and that restore succeeds.
#[tokio::test]
async fn embedded_restore_refuses_unresolved_wrapped_descriptors_unless_destroyed() {
    use super::validate_archive_schemas;
    use umbel_store::archive::base64url_encode;

    // 1. Seed a two-record embedded space and back it up.
    let ws_src = support::workspace(&combined_embedded_toml());
    let (id_local, id_wrapped) = {
        let host = seal_combined(ws_src.path(), None);
        let m1 = call(
            &host,
            human("ada"),
            "mem-remember",
            json!({ "space": "main", "args": { "n": 1, "subject": "local", "text": "Readable local memory." } }),
        )
        .await;
        assert!(m1.success, "{m1:?}");
        let m2 = call(
            &host,
            human("ada"),
            "mem-remember",
            json!({ "space": "main", "args": { "n": 2, "subject": "wrapped", "text": "Pending PG memory." } }),
        )
        .await;
        assert!(m2.success, "{m2:?}");
        (
            m1.data.unwrap()["ids"][0].as_str().unwrap().to_owned(),
            m2.data.unwrap()["ids"][0].as_str().unwrap().to_owned(),
        )
    };
    let bak = cli_combined(
        ws_src.path(),
        &["call", "store-backup", "path=backups/mixed"],
    )
    .await;
    assert_eq!(bak.code, 0, "{}", bak.stdout);

    // 2. Rewrite `id_wrapped` in the archive into an unresolved PG AD v2 wrapped descriptor
    //    (matching what PG->Embedded produces when epoch 7 is missing), recomputing digests.
    let mixed_dir = ws_src.path().join("backups/mixed");
    let rec_mirror = base64url_encode(b"pg-record-mirror-epoch-7");
    let ver_mirror = base64url_encode(b"pg-version-mirror-epoch-7");
    let ver_blob = base64url_encode(b"pg-version-ciphertext-epoch-7");
    let wrapped_blob = base64url_encode(&[0x01; 73]);
    {
        let mp = mixed_dir.join("memory.jsonl");
        let lines: Vec<String> = std::fs::read_to_string(&mp)
            .unwrap()
            .lines()
            .map(|line| {
                let mut v: Value = serde_json::from_str(line).unwrap();
                if v["id"] == json!(id_wrapped) {
                    v["aad"] = json!(2);
                    v["sealed"]["version"] = json!(ver_blob);
                    v["sealed"]["recordMirror"] = json!(rec_mirror);
                    v["sealed"]["versionMirror"] = json!(ver_mirror);
                }
                serde_json::to_string(&v).unwrap()
            })
            .collect();
        std::fs::write(&mp, format!("{}\n", lines.join("\n"))).unwrap();

        let kp = mixed_dir.join("memory-keys.jsonl");
        let klines: Vec<String> = std::fs::read_to_string(&kp)
            .unwrap()
            .lines()
            .map(|line| {
                let mut v: Value = serde_json::from_str(line).unwrap();
                if v["id"] == json!(id_wrapped) {
                    v["key"] = json!({
                        "kind": "wrapped",
                        "epoch": 7,
                        "wrapped": wrapped_blob,
                    });
                }
                serde_json::to_string(&v).unwrap()
            })
            .collect();
        std::fs::write(&kp, format!("{}\n", klines.join("\n"))).unwrap();
        recompute_manifest_digests(&mixed_dir);
    }
    validate_archive_schemas(&mixed_dir);

    // 3. Fail closed (#4539 row 26, D251): an embedded target has no keyring, so the unresolved
    //    `Wrapped` record cannot be restored readable. A keyfile holding only `id_local`'s key is
    //    refused whole with `KEYRING_EPOCH_MISSING` naming epoch 7, and nothing is written.
    let ws_dst = support::workspace(&combined_embedded_toml());
    copy_dir_recursive(&mixed_dir, &ws_dst.path().join("backups/mixed"));
    let partial_keyfile_path = ws_dst.path().join("partial.keys");
    std::fs::copy(
        ws_src.path().join("state/spaces/main/store/memory.keys"),
        &partial_keyfile_path,
    )
    .unwrap();
    {
        let kconn = rusqlite::Connection::open(&partial_keyfile_path).unwrap();
        kconn
            .execute("DELETE FROM record_keys WHERE id = ?1", [&id_wrapped])
            .unwrap();
    }
    let partial_keyfile = partial_keyfile_path.display().to_string();
    let assert_epoch_refusal = |res: &support::Run, what: &str| {
        assert_ne!(res.code, 0, "{what} must be refused: {}", res.stdout);
        let err = &res.json()["error"];
        assert_eq!(err["code"], json!("KEYRING_EPOCH_MISSING"), "{what}: {err}");
        assert_eq!(err["details"]["epochs"], json!([7]), "{what}: {err}");
        assert!(
            err["suggestion"]
                .as_str()
                .is_some_and(|s| s.contains("keys=")),
            "{what}: the refusal says how to supply the keys: {err}"
        );
    };
    let assert_nothing_written = |ws: &Path, what: &str| {
        let store = ws.join("state/spaces/main/store");
        assert!(
            !store.join("memory.sqlite3").exists(),
            "{what}: a refused restore writes no memory"
        );
    };
    let res = cli_combined(
        ws_dst.path(),
        &[
            "call",
            "store-restore",
            "path=backups/mixed",
            "--keys",
            &partial_keyfile,
        ],
    )
    .await;
    assert_epoch_refusal(&res, "partial keyfile");
    assert_nothing_written(ws_dst.path(), "partial keyfile");

    // 4. A keyfile that also holds a `Live` key for the `Wrapped` record does not resolve it: the
    //    descriptor names a PostgreSQL epoch, not this keyfile, so the restore is refused the same
    //    way rather than adopting the stray key.
    let full_src_keys = ws_src
        .path()
        .join("state/spaces/main/store/memory.keys")
        .display()
        .to_string();
    {
        let ws_stray = support::workspace(&combined_embedded_toml());
        copy_dir_recursive(&mixed_dir, &ws_stray.path().join("backups/mixed"));
        let stray_res = cli_combined(
            ws_stray.path(),
            &[
                "call",
                "store-restore",
                "path=backups/mixed",
                "--keys",
                &full_src_keys,
            ],
        )
        .await;
        assert_epoch_refusal(&stray_res, "stray Live keyfile entry");
        assert_nothing_written(ws_stray.path(), "stray Live keyfile entry");
    }

    // 5. Wrapped-only embedded archive (0 Keyfile records, 2 Wrapped records): refused without
    //    `--keys` (`MEMORY_KEYS_MISSING`) and with them (`KEYRING_EPOCH_MISSING`).
    let ws_wrapped_only = support::workspace(&combined_embedded_toml());
    let wrapped_only_dir = ws_wrapped_only.path().join("backups/wrapped-only");
    copy_dir_recursive(&mixed_dir, &wrapped_only_dir);
    {
        let mp = wrapped_only_dir.join("memory.jsonl");
        let lines: Vec<String> = std::fs::read_to_string(&mp)
            .unwrap()
            .lines()
            .map(|line| {
                let mut v: Value = serde_json::from_str(line).unwrap();
                if v["id"] == json!(id_local) {
                    v["aad"] = json!(2);
                    v["sealed"]["version"] = json!(ver_blob);
                    v["sealed"]["recordMirror"] = json!(rec_mirror);
                    v["sealed"]["versionMirror"] = json!(ver_mirror);
                }
                serde_json::to_string(&v).unwrap()
            })
            .collect();
        std::fs::write(&mp, format!("{}\n", lines.join("\n"))).unwrap();

        let kp = wrapped_only_dir.join("memory-keys.jsonl");
        let klines: Vec<String> = std::fs::read_to_string(&kp)
            .unwrap()
            .lines()
            .map(|line| {
                let mut v: Value = serde_json::from_str(line).unwrap();
                if v["id"] == json!(id_local) {
                    v["key"] = json!({
                        "kind": "wrapped",
                        "epoch": 7,
                        "wrapped": wrapped_blob,
                    });
                }
                serde_json::to_string(&v).unwrap()
            })
            .collect();
        std::fs::write(&kp, format!("{}\n", klines.join("\n"))).unwrap();
        recompute_manifest_digests(&wrapped_only_dir);
    }
    validate_archive_schemas(&wrapped_only_dir);
    let wo_res = cli_combined(
        ws_wrapped_only.path(),
        &["call", "store-restore", "path=backups/wrapped-only"],
    )
    .await;
    assert_ne!(wo_res.code, 0, "{}", wo_res.stdout);
    assert_eq!(
        wo_res.json()["error"]["code"],
        json!("MEMORY_KEYS_MISSING"),
        "{}",
        wo_res.stdout
    );
    assert_nothing_written(ws_wrapped_only.path(), "wrapped-only without keys");
    let wo_keyed = cli_combined(
        ws_wrapped_only.path(),
        &[
            "call",
            "store-restore",
            "path=backups/wrapped-only",
            "--keys",
            &full_src_keys,
        ],
    )
    .await;
    assert_epoch_refusal(&wo_keyed, "wrapped-only with keys");
    assert_nothing_written(ws_wrapped_only.path(), "wrapped-only with keys");

    // 6. D83 forget covers an unresolved wrapped record: forget `id_wrapped` at the source, then
    //    restore the pre-forget archive (`backups/mixed`) with the post-forget `memory.keys`. The
    //    destroyed marker settles the record (D83), so the restore succeeds in one pass with
    //    `id_local` readable and `id_wrapped` erased, and no pending row is left.
    {
        let host_src = seal_combined(ws_src.path(), None);
        let fg = call(
            &host_src,
            human("ada"),
            "mem-change",
            json!({ "space": "main", "args": { "op": "forget", "ids": [id_wrapped] } }),
        )
        .await;
        assert!(fg.success, "forgetting the source record failed: {fg:?}");
    }
    let ws_d83 = support::workspace(&combined_embedded_toml());
    copy_dir_recursive(&mixed_dir, &ws_d83.path().join("backups/mixed"));
    let d83_res = cli_combined(
        ws_d83.path(),
        &[
            "call",
            "store-restore",
            "path=backups/mixed",
            "--keys",
            &full_src_keys,
        ],
    )
    .await;
    assert_eq!(
        d83_res.code, 0,
        "pre-forget restore with post-forget keyfile for wrapped record must succeed: {}",
        d83_res.stdout
    );
    let d83_json = d83_res.json();
    assert_eq!(d83_json["data"]["memoryKeys"], json!("present"));
    assert!(d83_json["data"].get("unreadableMemory").is_none());
    {
        let mconn = rusqlite::Connection::open(
            ws_d83.path().join("state/spaces/main/store/memory.sqlite3"),
        )
        .unwrap();
        let pending_cnt: i64 = mconn
            .query_row("SELECT COUNT(*) FROM pending_wrapped_records", [], |r| {
                r.get(0)
            })
            .unwrap();
        let rec_cnt: i64 = mconn
            .query_row(
                "SELECT COUNT(*) FROM records WHERE id = ?1",
                [&id_wrapped],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            pending_cnt, 0,
            "D83-dropped wrapped record must have zero pending_wrapped_records rows"
        );
        assert_eq!(
            rec_cnt, 0,
            "D83-dropped wrapped record must have zero rows in records"
        );
        let host_d83 = seal_combined(ws_d83.path(), None);
        let got = call(
            &host_d83,
            human("ada"),
            "mem-read",
            json!({ "space": "main", "args": { "op": "show", "id": id_local } }),
        )
        .await;
        assert!(got.success, "{got:?}");
        assert_eq!(
            got.data.unwrap()["result"]["text"],
            json!("Readable local memory.")
        );
        let gone = call(
            &host_d83,
            human("ada"),
            "mem-read",
            json!({ "space": "main", "args": { "op": "show", "id": id_wrapped } }),
        )
        .await;
        assert!(
            !gone.success || gone.data.as_ref().is_some_and(|d| d["result"].is_null()),
            "D83-dropped wrapped record must not be readable: {gone:?}"
        );
    }
}

/// An archive `store-backup` wrote before the collapse to one version (D259, #1931) holds
/// envelopes this umbel no longer reads: `store-restore` refuses it before writing anything and
/// names the route forward, restoring with the umbel that wrote it and then migrating.
#[tokio::test]
async fn an_archive_holding_an_old_envelope_version_is_refused_naming_the_migrator() {
    let ws_a = support::workspace(&combined_embedded_toml());
    {
        let host_a = seal_combined(ws_a.path(), None);
        seed_space(&host_a, "main").await;
    }
    let bak = cli_combined(ws_a.path(), &["call", "store-backup", "path=backups/snap"]).await;
    assert_eq!(bak.code, 0, "{}", bak.stdout);

    let ws = support::workspace(&combined_embedded_toml());
    let dir = ws.path().join("backups/old");
    copy_dir_recursive(&ws_a.path().join("backups/snap"), &dir);
    // The first item that holds an envelope, as version 4 wrote it.
    let mut aged = None;
    let mut names: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .filter(|name| name.ends_with(".jsonl"))
        .collect();
    names.sort();
    'files: for name in names {
        let path = dir.join(&name);
        let text = std::fs::read_to_string(&path).unwrap();
        let mut lines: Vec<String> = text.lines().map(str::to_owned).collect();
        for line in &mut lines {
            let mut item: Value = serde_json::from_str(line).unwrap();
            if item["envelope"]["version"].is_u64() {
                item["envelope"]["version"] = json!(4);
                *line = serde_json::to_string(&item).unwrap();
                std::fs::write(&path, format!("{}\n", lines.join("\n"))).unwrap();
                aged = Some(name);
                break 'files;
            }
        }
    }
    let aged = aged.expect("the seeded archive holds an envelope");
    recompute_manifest_digests(&dir);

    let res = cli_combined(ws.path(), &["call", "store-restore", "path=backups/old"]).await;
    assert_ne!(res.code, 0, "{}", res.stdout);
    let err = &res.json()["error"];
    assert_eq!(err["code"], json!("WORKSPACE_MIGRATION_REQUIRED"), "{err}");
    assert!(
        err["message"].as_str().unwrap().contains(&aged)
            && err["message"]
                .as_str()
                .unwrap()
                .contains("envelope version 4"),
        "{err}"
    );
    assert!(
        err["suggestion"]
            .as_str()
            .unwrap()
            .contains("umbel workspace migrate backup="),
        "{err}"
    );
    // Nothing was written: the target space holds no store.
    assert!(
        !ws.path()
            .join("state/spaces/main/store/store.sqlite3")
            .exists()
    );
}
