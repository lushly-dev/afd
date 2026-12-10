//! Space archive (`store-backup` and `store-restore` across embedded and PostgreSQL backends;
//! phase 6 specification, sections 2.2, 6.1, 6.2 and step 6; #3315).
//!
//! Covers:
//! - Space archive v1 schema validation (`space-archive.v1.json`, `archive-item.v1.json`),
//!   plaintext-knowledge disclosure, `keys: "excluded"`, and `0700`/`0600` file modes.
//! - Embedded -> Embedded round trip with external `--keys <path>`, `knowledge-index` rebuild,
//!   tamper detection (`STORE_RESTORE_INVALID` + `details.file`), space mismatch, and non-empty
//!   target refusal.
//! - Backwards compatibility with D214 embedded physical backups (`store-backup.v1.json`).
//! - CLI-only, operator-only exposure (`COMMAND_NOT_EXPOSED` for non-operators).
//! - All four cross-backend directions (`embedded->embedded`, `embedded->postgres`,
//!   `postgres->postgres`, `postgres->embedded`) with SoftHSM + PostgreSQL, in-process memory key
//!   rewrapping, AD v2 -> AD v1 re-sealing, cross-kind `content_digest` equality, the fail-closed
//!   refusals of a restore whose memory keys are not supplied (`MEMORY_KEYS_MISSING`,
//!   `KEYRING_EPOCH_MISSING`; #4539 row 26, D251), and zero secrets/passwords/key material printed
//!   or written to archives.

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use afd::{Actor, ActorKind, CommandContext, fixed_clock, success};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use umbel::plugins::sdk;
use umbel::{Host, HostBuilder};
use umbel_store::archive::{ARCHIVE_FILES, ArchiveDigestHasher, ArchiveItem, base64url_encode};

use crate::support::memory::{MemoryProbe, NOW as MEM_NOW};
use crate::support::store::{ALLOW_ALL, StoreProbe, config as store_config};
use crate::support::{self, Scripted, agent, call};

const T0: i64 = MEM_NOW;

fn human(id: &str) -> Actor {
    Actor::new(ActorKind::Human).with_id(id)
}

/// Recompute every file's SHA-256 + item count and the manifest's canonical `archive_digest`
/// after mutating archive JSONL files in a test copy, so only cross-item invariant checks fire.
fn recompute_manifest_digests(archive_dir: &Path) {
    let manifest_path = archive_dir.join("manifest.json");
    let mut man: Value =
        serde_json::from_str(&std::fs::read_to_string(&manifest_path).unwrap()).unwrap();
    let mut all_items = Vec::new();
    for entry in man["files"].as_array_mut().unwrap() {
        let name = entry["name"].as_str().unwrap().to_owned();
        let bytes = std::fs::read(archive_dir.join(&name)).unwrap();
        entry["sha256"] = json!(hex_lower(&Sha256::digest(&bytes)));
        let text = String::from_utf8(bytes).unwrap();
        let mut count = 0u64;
        for line in text.lines() {
            if !line.trim().is_empty() {
                all_items.push(ArchiveItem::from_json(line).unwrap());
                count += 1;
            }
        }
        entry["items"] = json!(count);
    }
    all_items.sort_by_key(ArchiveItem::sort_key);
    let mut hasher = ArchiveDigestHasher::new();
    for item in &all_items {
        hasher.push(item).unwrap();
    }
    man["digest"] = json!(hasher.finish().as_str());
    std::fs::write(&manifest_path, serde_json::to_vec_pretty(&man).unwrap()).unwrap();
}

fn combined_embedded_toml() -> String {
    r#"config_version = 10
default_space = "main"

[principal]
local_id = "ada"

[spaces.main]
[spaces.main.collections.notes]
root = "spaces/main/notes"

[spaces.second]
title = "Second"
[spaces.second.collections.notes]
root = "spaces/second/notes"

[plugins]
enabled = ["sp", "mem"]

[plugins.sp]
source = "compiled:sp"

[plugins.sp.grants.content_write]
allow = ["main/*", "second/*"]
[plugins.sp.grants.documents_write]
allow = ["main/*", "second/*"]
[plugins.sp.grants.records_write]
allow = ["main", "second"]
[plugins.sp.grants.index_write]
allow = ["main", "second"]
[plugins.sp.grants.graph_write]
allow = ["main", "second"]

[plugins.mem]
source = "compiled:mem"

[plugins.mem.grants.memory_write]
allow = ["main", "second"]
"#
    .to_owned()
}

async fn cli_combined(dir: &Path, args: &[&str]) -> support::Run {
    support::cli_with(dir, args, Scripted::no_terminal(), |b| {
        b.with_compiled(sdk(StoreProbe::new()))
            .with_compiled(sdk(MemoryProbe::new()))
            .with_clock(fixed_clock(T0))
    })
    .await
}

fn seal_combined(dir: &Path, rebuild_called: Option<Arc<AtomicBool>>) -> Host {
    let mut builder = HostBuilder::open(dir)
        .expect("open workspace")
        .with_compiled(sdk(StoreProbe::new()))
        .with_compiled(sdk(MemoryProbe::new()))
        .with_clock(fixed_clock(T0));
    if let Some(flag) = rebuild_called {
        let cmd = support::fixture(
            "knowledge-index",
            move |input: Value, _ctx: CommandContext| {
                assert_eq!(
                    input.get("rebuild"),
                    Some(&json!(true)),
                    "store-restore must invoke knowledge-index with rebuild=true: {input}"
                );
                flag.store(true, Ordering::SeqCst);
                success(json!({ "rebuilt": true }))
            },
        );
        builder = builder.register_with_schema(
            cmd,
            json!({
                "type": "object",
                "properties": {
                    "space": { "type": "string" },
                    "rebuild": { "type": "boolean" }
                },
                "additionalProperties": false
            }),
        );
    }
    builder.seal().expect("seal host")
}

async fn seed_space(host: &Host, space: &str) -> (String, String, String) {
    for (id, text, access) in [
        (
            "notes/alpha",
            "alpha document text for archive",
            json!(["space"]),
        ),
        (
            "notes/beta",
            "beta document text for archive",
            json!(["principal:human:ada"]),
        ),
    ] {
        let res = call(
            host,
            agent("writer"),
            "sp-write",
            json!({
                "space": space,
                "op": "doc-put",
                "args": { "id": id, "text": text, "access": access }
            }),
        )
        .await;
        assert!(res.success, "doc-put {id} failed: {res:?}");
    }
    let idx = call(
        host,
        agent("writer"),
        "sp-write",
        json!({
            "space": space,
            "op": "index-replace",
            "args": { "id": "notes/alpha", "text": "alpha document text for archive", "applied": 2 }
        }),
    )
    .await;
    assert!(idx.success, "index-replace failed: {idx:?}");

    let graph = call(
        host,
        agent("writer"),
        "sp-write",
        json!({
            "space": space,
            "op": "graph-apply",
            "args": {
                "applied": 2,
                "edges": [{
                    "from": "notes/alpha",
                    "to": "notes/beta",
                    "kind": "references",
                    "access": ["space"]
                }]
            }
        }),
    )
    .await;
    assert!(graph.success, "graph-apply failed: {graph:?}");

    // Seed 2 live memory records (one space-shared, one private to Ada) + 1 forgotten record.
    let m1 = call(
        host,
        human("ada"),
        "mem-remember",
        json!({
            "space": space,
            "args": {
                "n": 1,
                "share": "space",
                "subject": "archive-pref-1",
                "text": "Ada prefers concise PostgreSQL checklists.",
                "tags": ["prefs", "postgres"]
            }
        }),
    )
    .await;
    assert!(m1.success, "mem-remember 1 failed: {m1:?}");
    let id1 = m1.data.unwrap()["ids"][0].as_str().unwrap().to_owned();

    let m2 = call(
        host,
        human("ada"),
        "mem-remember",
        json!({
            "space": space,
            "args": {
                "n": 2,
                "share": "private",
                "subject": "archive-pref-2",
                "text": "Ada keeps workspace backups offline.",
                "tags": ["backups"]
            }
        }),
    )
    .await;
    assert!(m2.success, "mem-remember 2 failed: {m2:?}");
    let id2 = m2.data.unwrap()["ids"][0].as_str().unwrap().to_owned();

    let m3 = call(
        host,
        human("ada"),
        "mem-remember",
        json!({
            "space": space,
            "args": {
                "n": 3,
                "subject": "archive-forgotten",
                "text": "Temporary note that will be erased.",
                "tags": ["temp"]
            }
        }),
    )
    .await;
    assert!(m3.success, "mem-remember 3 failed: {m3:?}");
    let id3 = m3.data.unwrap()["ids"][0].as_str().unwrap().to_owned();

    let forget = call(
        host,
        human("ada"),
        "mem-change",
        json!({
            "space": space,
            "args": { "op": "forget", "ids": [id3] }
        }),
    )
    .await;
    assert!(forget.success, "mem-change forget failed: {forget:?}");

    (id1, id2, id3)
}

async fn verify_seeded_reads(host: &Host, space: &str, id1: &str, id2: &str, forgotten_id: &str) {
    let doc_a = call(
        host,
        human("ada"),
        "sp-read",
        json!({ "space": space, "op": "doc-get", "args": { "id": "notes/alpha" } }),
    )
    .await;
    assert!(doc_a.success, "doc-get alpha failed: {doc_a:?}");
    assert_eq!(doc_a.data.unwrap()["result"], json!("notes/alpha"));

    let doc_b = call(
        host,
        human("ada"),
        "sp-read",
        json!({ "space": space, "op": "doc-get", "args": { "id": "notes/beta" } }),
    )
    .await;
    assert!(doc_b.success, "doc-get beta failed: {doc_b:?}");
    assert_eq!(doc_b.data.unwrap()["result"], json!("notes/beta"));

    let mem1 = call(
        host,
        human("ada"),
        "mem-read",
        json!({ "space": space, "args": { "op": "show", "id": id1 } }),
    )
    .await;
    assert!(mem1.success, "mem-read 1 failed: {mem1:?}");
    assert_eq!(
        mem1.data.unwrap()["result"]["text"],
        json!("Ada prefers concise PostgreSQL checklists.")
    );

    let mem2 = call(
        host,
        human("ada"),
        "mem-read",
        json!({ "space": space, "args": { "op": "show", "id": id2 } }),
    )
    .await;
    assert!(mem2.success, "mem-read 2 failed: {mem2:?}");
    assert_eq!(
        mem2.data.unwrap()["result"]["text"],
        json!("Ada keeps workspace backups offline.")
    );

    let mem3 = call(
        host,
        human("ada"),
        "mem-read",
        json!({ "space": space, "args": { "op": "show", "id": forgotten_id } }),
    )
    .await;
    assert!(
        !mem3.success || mem3.data.as_ref().is_some_and(|d| d["result"].is_null()),
        "forgotten memory record must stay unreadable/absent: {mem3:?}"
    );

    // Verify `memory_recall` returns identical complete hit payloads AND respects access
    // visibility for both `human:ada` (owner of private record `id2`) and `human:ben` (only
    // sees shared `space` record `id1`) across every restore direction.
    let expected_pg = json!({
        "unreadable": 0,
        "hits": [{
            "rank": 1,
            "id": id1,
            "subject": "archive-pref-1",
            "text": "Ada prefers concise PostgreSQL checklists.",
            "class": "semantic",
            "tags": ["prefs", "postgres"],
            "authority": "person",
            "owner": "human:ada",
            "flags": [],
        }]
    });
    for who in ["ada", "ben"] {
        let recall_pg = call(
            host,
            human(who),
            "mem-read",
            json!({ "space": space, "args": { "op": "recall", "query": "PostgreSQL" } }),
        )
        .await;
        assert!(
            recall_pg.success,
            "mem-read recall PostgreSQL for {who} failed: {recall_pg:?}"
        );
        assert_eq!(recall_pg.data.unwrap()["result"], expected_pg);
    }

    let recall_offline_ada = call(
        host,
        human("ada"),
        "mem-read",
        json!({ "space": space, "args": { "op": "recall", "query": "offline" } }),
    )
    .await;
    assert!(
        recall_offline_ada.success,
        "mem-read recall offline for ada failed: {recall_offline_ada:?}"
    );
    assert_eq!(
        recall_offline_ada.data.unwrap()["result"],
        json!({
            "unreadable": 0,
            "hits": [{
                "rank": 1,
                "id": id2,
                "subject": "archive-pref-2",
                "text": "Ada keeps workspace backups offline.",
                "class": "semantic",
                "tags": ["backups"],
                "authority": "person",
                "owner": "human:ada",
                "flags": [],
            }]
        })
    );

    let recall_offline_ben = call(
        host,
        human("ben"),
        "mem-read",
        json!({ "space": space, "args": { "op": "recall", "query": "offline" } }),
    )
    .await;
    assert!(
        recall_offline_ben.success,
        "mem-read recall offline for ben failed: {recall_offline_ben:?}"
    );
    assert_eq!(
        recall_offline_ben.data.unwrap()["result"],
        json!({
            "unreadable": 0,
            "hits": []
        }),
        "principal:human:ada memory must remain hidden from human:ben after restore"
    );
}

fn validate_archive_schemas(archive_dir: &Path) {
    let schemas_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("schemas");
    let manifest_schema: Value = serde_json::from_str(
        &std::fs::read_to_string(schemas_dir.join("space-archive.v1.json")).unwrap(),
    )
    .unwrap();
    let item_schema: Value = serde_json::from_str(
        &std::fs::read_to_string(schemas_dir.join("archive-item.v1.json")).unwrap(),
    )
    .unwrap();

    let manifest_validator = jsonschema::validator_for(&manifest_schema).unwrap();
    let item_validator = jsonschema::validator_for(&item_schema).unwrap();

    let manifest: Value =
        serde_json::from_str(&std::fs::read_to_string(archive_dir.join("manifest.json")).unwrap())
            .unwrap();
    if let Err(err) = manifest_validator.validate(&manifest) {
        panic!("manifest.json failed space-archive.v1.json schema: {err}\n{manifest}");
    }
    for file in manifest["files"].as_array().unwrap() {
        let name = file["name"].as_str().unwrap();
        assert!(
            ARCHIVE_FILES.contains(&name),
            "unexpected archive file name `{name}`"
        );
        let text = std::fs::read_to_string(archive_dir.join(name)).unwrap();
        for (idx, line) in text.lines().enumerate() {
            let item: Value = serde_json::from_str(line).unwrap_or_else(|e| {
                panic!("{name}:{} invalid JSON: {e}", idx + 1);
            });
            if let Err(err) = item_validator.validate(&item) {
                panic!(
                    "{name}:{} failed archive-item.v1.json schema: {err}\n{item}",
                    idx + 1
                );
            }
        }
    }
}

fn copy_dir_recursive(src: &Path, dst: &Path) {
    std::fs::create_dir_all(dst).unwrap();
    for entry in std::fs::read_dir(src).unwrap() {
        let entry = entry.unwrap();
        let to = dst.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir_recursive(&entry.path(), &to);
        } else {
            std::fs::copy(entry.path(), &to).unwrap();
        }
    }
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(s, "{b:02x}");
    }
    s
}

fn embedded_key_secrets(keyfile_path: &Path) -> Vec<String> {
    let path = keyfile_path.to_path_buf();
    let exported = std::thread::spawn(move || {
        umbel_store_embedded::read_keyfile_entries(&path, None, Duration::from_secs(5))
    })
    .join()
    .expect("read_keyfile_entries thread")
    .expect("read embedded keyfile entries for leak check");
    let mut out = Vec::new();
    for entry in exported.entries.values() {
        if let umbel_store_embedded::ExportedKeyEntry::Live(raw) = entry {
            out.push(hex_lower(raw.as_bytes()));
            out.push(base64url_encode(raw.as_bytes()));
        }
    }
    out
}

fn assert_dir_contains_no_secrets(dir: &Path, secrets: &[String]) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let entry = entry.unwrap();
        let path = entry.path();
        if path.is_dir() {
            assert_dir_contains_no_secrets(&path, secrets);
        } else {
            let bytes = std::fs::read(&path).unwrap();
            let text = String::from_utf8_lossy(&bytes);
            for secret in secrets {
                assert!(!secret.is_empty());
                assert!(
                    !text.contains(secret.as_str()),
                    "secret leaked into archive file {}",
                    path.display()
                );
            }
        }
    }
}

#[tokio::test]
async fn embedded_archive_round_trip_with_external_keys_tamper_and_index_rebuild() {
    let ws_a = support::workspace(&combined_embedded_toml());
    let (id1, id2, id3) = {
        let host_a = seal_combined(ws_a.path(), None);
        seed_space(&host_a, "main").await
    };

    let keyfile_a = ws_a.path().join("state/spaces/main/store/memory.keys");
    assert!(
        keyfile_a.is_file(),
        "seeded embedded space must have memory.keys"
    );
    let key_secrets = embedded_key_secrets(&keyfile_a);
    assert!(
        key_secrets.len() >= 4,
        "expected hex+b64 secrets for 2 live keys, got {}",
        key_secrets.len()
    );

    // 1. Run `store-backup` via CLI.
    let backup = support::cli_with(
        ws_a.path(),
        &["call", "store-backup", "path=backups/snap1"],
        Scripted::no_terminal(),
        |b| {
            b.with_compiled(sdk(StoreProbe::new()))
                .with_compiled(sdk(MemoryProbe::new()))
                .with_clock(fixed_clock(T0))
        },
    )
    .await;
    assert_eq!(backup.code, 0, "store-backup failed: {}", backup.stdout);
    for secret in &key_secrets {
        assert!(
            !backup.stdout.contains(secret.as_str()),
            "key leaked to stdout"
        );
    }
    let bdata = &backup.json()["data"];
    assert_eq!(bdata["format"], json!("space-archive.v1"));
    assert_eq!(bdata["backendKind"], json!("embedded"));
    assert_eq!(bdata["keys"], json!("excluded"));
    assert_eq!(bdata["memory"], json!(true));
    assert_eq!(bdata["plaintextKnowledge"], json!(true));
    assert!(
        bdata["disclosure"]
            .as_str()
            .unwrap()
            .to_ascii_lowercase()
            .contains("plaintext"),
        "store-backup must state plaintext knowledge disclosure: {bdata}"
    );

    let archive_a = ws_a.path().join("backups/snap1");
    validate_archive_schemas(&archive_a);
    assert_dir_contains_no_secrets(&archive_a, &key_secrets);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&archive_a).unwrap().permissions().mode() & 0o777,
            0o700,
            "archive directory must be mode 0700"
        );
        for entry in std::fs::read_dir(&archive_a).unwrap() {
            let p = entry.unwrap().path();
            assert_eq!(
                std::fs::metadata(&p).unwrap().permissions().mode() & 0o777,
                0o600,
                "archive file {} must be mode 0600",
                p.display()
            );
        }
    }

    // 2. Restore into a fresh empty workspace B using `--keys <external_path>` + `knowledge-index`.
    let ws_b = support::workspace(&combined_embedded_toml());
    let archive_b = ws_b.path().join("backups/snap1");
    copy_dir_recursive(&archive_a, &archive_b);

    let rebuilt_flag = Arc::new(AtomicBool::new(false));
    let flag_clone = Arc::clone(&rebuilt_flag);
    let keyfile_arg = keyfile_a.display().to_string();
    let restore = support::cli_with(
        ws_b.path(),
        &[
            "call",
            "store-restore",
            "path=backups/snap1",
            "--keys",
            &keyfile_arg,
        ],
        Scripted::no_terminal(),
        move |b| {
            let cmd = support::fixture(
                "knowledge-index",
                move |input: Value, _ctx: CommandContext| {
                    assert_eq!(input.get("rebuild"), Some(&json!(true)));
                    flag_clone.store(true, Ordering::SeqCst);
                    success(json!({ "rebuilt": true }))
                },
            );
            b.with_compiled(sdk(StoreProbe::new()))
                .with_compiled(sdk(MemoryProbe::new()))
                .register_with_schema(
                    cmd,
                    json!({
                        "type": "object",
                        "properties": {
                            "space": { "type": "string" },
                            "rebuild": { "type": "boolean" }
                        },
                        "additionalProperties": false
                    }),
                )
                .with_clock(fixed_clock(T0))
        },
    )
    .await;
    assert_eq!(restore.code, 0, "store-restore failed: {}", restore.stdout);
    for secret in &key_secrets {
        assert!(
            !restore.stdout.contains(secret.as_str()),
            "key leaked to stdout"
        );
    }
    let rdata = &restore.json()["data"];
    assert_eq!(rdata["format"], json!("space-archive.v1"));
    assert_eq!(rdata["sourceKind"], json!("embedded"));
    assert_eq!(rdata["targetKind"], json!("embedded"));
    assert_eq!(rdata["memoryKeys"], json!("present"));
    assert!(
        rdata.get("unreadableMemory").is_none(),
        "a restore never leaves memory unreadable (D251)"
    );
    assert_eq!(rdata["indexRebuilt"], json!(true));
    assert_eq!(rdata["healthy"], json!(true));
    assert!(
        rdata["contentDigest"]
            .as_str()
            .unwrap()
            .starts_with("sha256:")
    );
    assert!(
        rebuilt_flag.load(Ordering::SeqCst),
        "knowledge-index rebuild must run"
    );

    let host_b = seal_combined(ws_b.path(), None);
    verify_seeded_reads(&host_b, "main", &id1, &id2, &id3).await;
    drop(host_b);

    // 3. Non-empty target space refused with STORE_RESTORE_INVALID.
    let non_empty = cli_combined(
        ws_b.path(),
        &[
            "call",
            "store-restore",
            "path=backups/snap1",
            "--keys",
            &keyfile_arg,
        ],
    )
    .await;
    assert_ne!(non_empty.code, 0);
    assert_eq!(
        non_empty.json()["error"]["code"],
        json!("STORE_RESTORE_INVALID")
    );

    // 4. Space mismatch refused with STORE_RESTORE_SPACE_MISMATCH.
    let mismatch = cli_combined(
        ws_b.path(),
        &[
            "call",
            "store-restore",
            "space=second",
            "path=backups/snap1",
        ],
    )
    .await;
    assert_ne!(mismatch.code, 0);
    assert_eq!(
        mismatch.json()["error"]["code"],
        json!("STORE_RESTORE_SPACE_MISMATCH")
    );

    // 5. Tampered `documents.jsonl` refused with STORE_RESTORE_INVALID + `details.file` and leaves
    //    empty target untouched (no `store.sqlite3` created).
    let ws_tamper = support::workspace(&combined_embedded_toml());
    let tamper_dir = ws_tamper.path().join("backups/tampered");
    copy_dir_recursive(&archive_a, &tamper_dir);
    let doc_path = tamper_dir.join("documents.jsonl");
    let mut doc_text = std::fs::read_to_string(&doc_path).unwrap();
    doc_text.push(' ');
    std::fs::write(&doc_path, doc_text).unwrap();

    let tamper_res = cli_combined(
        ws_tamper.path(),
        &["call", "store-restore", "path=backups/tampered"],
    )
    .await;
    assert_ne!(tamper_res.code, 0);
    let terr = &tamper_res.json()["error"];
    assert_eq!(terr["code"], json!("STORE_RESTORE_INVALID"), "{terr}");
    assert_eq!(terr["details"]["file"], json!("documents.jsonl"), "{terr}");
    assert!(
        !ws_tamper
            .path()
            .join("state/spaces/main/store/store.sqlite3")
            .exists(),
        "failed restore must not create target store.sqlite3"
    );

    // 6. Unexpected extra file in archive directory refused with STORE_RESTORE_INVALID.
    let extra_dir = ws_tamper.path().join("backups/extra");
    copy_dir_recursive(&archive_a, &extra_dir);
    std::fs::write(extra_dir.join("sneaky.txt"), "extra").unwrap();
    let extra_res = cli_combined(
        ws_tamper.path(),
        &["call", "store-restore", "path=backups/extra"],
    )
    .await;
    assert_ne!(extra_res.code, 0);
    assert_eq!(
        extra_res.json()["error"]["code"],
        json!("STORE_RESTORE_INVALID")
    );
}

#[tokio::test]
async fn d214_physical_backup_still_restores_into_embedded_space() {
    let ws_a = support::workspace(&store_config("", "", ALLOW_ALL));
    {
        let host_a = HostBuilder::open(ws_a.path())
            .unwrap()
            .with_compiled(sdk(StoreProbe::new()))
            .with_clock(fixed_clock(T0))
            .seal()
            .unwrap();
        let res = call(
            &host_a,
            agent("writer"),
            "sp-write",
            json!({
                "op": "doc-put",
                "args": { "id": "notes/legacy", "text": "d214 physical backup text", "access": ["space"] }
            }),
        )
        .await;
        assert!(res.success, "{res:?}");
        let idx = call(
            &host_a,
            agent("writer"),
            "sp-write",
            json!({
                "op": "index-replace",
                "args": { "id": "notes/legacy", "text": "d214 physical backup text", "applied": 1 }
            }),
        )
        .await;
        assert!(idx.success, "{idx:?}");
    }

    // Build a genuine D214 `store-backup.v1.json` physical backup directory.
    let ws_b = support::workspace(&store_config("", "", ALLOW_ALL));
    let phys_dir = ws_b.path().join("backups/d214-phys");
    std::fs::create_dir_all(phys_dir.join("index/v2")).unwrap();

    let src_db = ws_a.path().join("state/spaces/main/store/store.sqlite3");
    let dst_db = phys_dir.join("store.sqlite3");
    let conn = rusqlite::Connection::open(&src_db).unwrap();
    conn.execute(
        &format!(
            "VACUUM INTO '{}'",
            dst_db.display().to_string().replace('\'', "''")
        ),
        [],
    )
    .unwrap();
    drop(conn);

    let mut manifest_files = Vec::new();
    let db_bytes = std::fs::read(&dst_db).unwrap();
    manifest_files.push(json!({
        "path": "store.sqlite3",
        "bytes": db_bytes.len(),
        "sha256": format!("sha256:{}", hex_lower(&Sha256::digest(&db_bytes))),
    }));
    let src_index = ws_a.path().join("state/spaces/main/index/v2");
    for entry in std::fs::read_dir(&src_index).unwrap() {
        let entry = entry.unwrap();
        if entry.file_type().unwrap().is_file() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with(".tantivy-") {
                continue;
            }
            let to = phys_dir.join("index/v2").join(&name);
            std::fs::copy(entry.path(), &to).unwrap();
            let bytes = std::fs::read(&to).unwrap();
            manifest_files.push(json!({
                "path": format!("index/v2/{name}"),
                "bytes": bytes.len(),
                "sha256": format!("sha256:{}", hex_lower(&Sha256::digest(&bytes))),
            }));
        }
    }
    let d214_manifest = json!({
        "version": 1,
        "space": "main",
        "createdAt": "2026-01-01T00:00:00Z",
        "storeVersion": 4,
        "schemaVersion": umbel_store_embedded::SCHEMA_VERSION,
        "files": manifest_files,
    });
    std::fs::write(
        phys_dir.join("manifest.json"),
        serde_json::to_vec_pretty(&d214_manifest).unwrap(),
    )
    .unwrap();

    // A stale rollback journal left in the target store directory must refuse D214 physical
    // restore with `STORE_RESTORE_NOT_EMPTY` and survive untouched (#83).
    let target_store = ws_b.path().join("state/spaces/main/store");
    std::fs::create_dir_all(&target_store).unwrap();
    let stale_journal = target_store.join("store.sqlite3-journal");
    std::fs::write(&stale_journal, b"stale").unwrap();
    let refused = support::cli_with(
        ws_b.path(),
        &["call", "store-restore", "path=backups/d214-phys"],
        Scripted::no_terminal(),
        |b| {
            b.with_compiled(sdk(StoreProbe::new()))
                .with_clock(fixed_clock(T0))
        },
    )
    .await;
    assert_ne!(
        refused.code, 0,
        "stale journal must refuse physical restore"
    );
    assert_eq!(
        refused.json()["error"]["code"],
        json!("STORE_RESTORE_NOT_EMPTY"),
        "{}",
        refused.stdout
    );
    assert_eq!(
        std::fs::read(&stale_journal).unwrap(),
        b"stale",
        "stale rollback journal must survive refused physical restore"
    );
    std::fs::remove_file(&stale_journal).unwrap();

    let restore = support::cli_with(
        ws_b.path(),
        &["call", "store-restore", "path=backups/d214-phys"],
        Scripted::no_terminal(),
        |b| {
            b.with_compiled(sdk(StoreProbe::new()))
                .with_clock(fixed_clock(T0))
        },
    )
    .await;
    assert_eq!(
        restore.code, 0,
        "D214 physical restore failed: {}",
        restore.stdout
    );
    let rdata = &restore.json()["data"];
    assert_eq!(rdata["format"], json!("store-backup.v1"));
    assert_eq!(rdata["healthy"], json!(true));

    let host_b = HostBuilder::open(ws_b.path())
        .unwrap()
        .with_compiled(sdk(StoreProbe::new()))
        .with_clock(fixed_clock(T0))
        .seal()
        .unwrap();
    let doc = call(
        &host_b,
        human("ada"),
        "sp-read",
        json!({ "op": "doc-get", "args": { "id": "notes/legacy" } }),
    )
    .await;
    assert!(doc.success, "{doc:?}");
    assert_eq!(doc.data.unwrap()["result"], json!("notes/legacy"));
}

#[tokio::test]
async fn archive_commands_are_cli_only_and_operator_only() {
    let ws = support::workspace(&combined_embedded_toml());
    let host = seal_combined(ws.path(), None);
    for (name, input) in [
        ("store-backup", json!({ "path": "backups/denied" })),
        ("store-restore", json!({ "path": "backups/denied" })),
    ] {
        let def = host
            .registry()
            .get(name)
            .unwrap_or_else(|| panic!("{name} must be registered"));
        assert!(def.expose.cli, "{name} must be exposed on CLI");
        assert!(!def.expose.mcp, "{name} must not be exposed on MCP");
        assert!(!def.expose.agent, "{name} must not be exposed to agents");
        assert!(!def.expose.palette, "{name} must not be exposed on palette");

        // Even on an embedded-only workspace in auth mode `none`, a non-operator library context
        // must be refused with `COMMAND_NOT_EXPOSED`.
        let refused = call(&host, human("ada"), name, input).await;
        assert!(
            !refused.success,
            "{name} must refuse non-operator library context: {refused:?}"
        );
        assert_eq!(
            refused.error.as_ref().map(|e| e.code.as_str()),
            Some("COMMAND_NOT_EXPOSED"),
            "{name} returned wrong error: {refused:?}"
        );
    }
    assert!(!ws.path().join("backups/denied").exists());
}

#[tokio::test]
async fn archive_round_trip_with_capture_erasure_and_idempotency_receipt() {
    let ws_a = support::workspace(&combined_embedded_toml());
    let (live_id, erased_id) = {
        let host_a = seal_combined(ws_a.path(), None);
        // Write a live record with an idempotency receipt (`memory_receipt`, rank 8 in
        // `memory.jsonl`).
        let m1 = call(
            &host_a,
            human("ada"),
            "mem-remember",
            json!({
                "space": "main",
                "args": {
                    "n": 1,
                    "subject": "receipt-note",
                    "text": "Idempotent archive round trip memory.",
                    "tags": ["receipt"],
                    "idempotency": "idem-archive-1"
                }
            }),
        )
        .await;
        assert!(m1.success, "mem-remember with idempotency failed: {m1:?}");
        let live_id = m1.data.unwrap()["ids"][0].as_str().unwrap().to_owned();

        // Write a captured record and forget it so a capture-erasure marker (`memory_erasure`,
        // rank 7 in `memory.jsonl`) exists alongside `memory-keys.jsonl` (rank 5) and
        // `memory-changes.jsonl` (rank 6).
        let m2 = call(
            &host_a,
            human("ada"),
            "mem-remember",
            json!({
                "space": "main",
                "args": {
                    "n": 2,
                    "subject": "captured-note",
                    "text": "Captured note to be forgotten.",
                    "tags": ["capture"],
                    "captureKey": "cap/archive-erasure-1"
                }
            }),
        )
        .await;
        assert!(m2.success, "mem-remember with captureKey failed: {m2:?}");
        let erased_id = m2.data.unwrap()["ids"][0].as_str().unwrap().to_owned();

        let forget = call(
            &host_a,
            human("ada"),
            "mem-change",
            json!({
                "space": "main",
                "args": { "op": "forget", "ids": [erased_id] }
            }),
        )
        .await;
        assert!(forget.success, "forget failed: {forget:?}");
        (live_id, erased_id)
    };

    let backup = cli_combined(ws_a.path(), &["call", "store-backup", "path=backups/snap"]).await;
    assert_eq!(backup.code, 0, "backup failed: {}", backup.stdout);
    let archive_a = ws_a.path().join("backups/snap");
    validate_archive_schemas(&archive_a);

    let mem_jsonl = std::fs::read_to_string(archive_a.join("memory.jsonl")).unwrap();
    assert!(
        mem_jsonl.contains("\"kind\":\"memory-erasure\""),
        "expected memory-erasure item in memory.jsonl: {mem_jsonl}"
    );
    assert!(
        mem_jsonl.contains("\"kind\":\"memory-receipt\""),
        "expected memory-receipt item in memory.jsonl: {mem_jsonl}"
    );

    // Restore into a fresh embedded workspace using the source keyfile.
    let ws_b = support::workspace(&combined_embedded_toml());
    copy_dir_recursive(&archive_a, &ws_b.path().join("backups/snap"));
    let keyfile_arg = ws_a
        .path()
        .join("state/spaces/main/store/memory.keys")
        .display()
        .to_string();
    let restore = cli_combined(
        ws_b.path(),
        &[
            "call",
            "store-restore",
            "path=backups/snap",
            "--keys",
            &keyfile_arg,
        ],
    )
    .await;
    assert_eq!(
        restore.code, 0,
        "restore with memory_erasure + memory_receipt failed: {}",
        restore.stdout
    );
    let rdata = &restore.json()["data"];
    assert_eq!(rdata["healthy"], json!(true));
    assert_eq!(rdata["archiveDigest"], backup.json()["data"]["digest"]);

    // Verify restored live record is readable and recalled, and forgotten record stays absent.
    let host_b = seal_combined(ws_b.path(), None);
    let show_live = call(
        &host_b,
        human("ada"),
        "mem-read",
        json!({ "space": "main", "args": { "op": "show", "id": live_id } }),
    )
    .await;
    assert!(show_live.success, "{show_live:?}");
    assert_eq!(
        show_live.data.unwrap()["result"]["text"],
        json!("Idempotent archive round trip memory.")
    );
    let show_erased = call(
        &host_b,
        human("ada"),
        "mem-read",
        json!({ "space": "main", "args": { "op": "show", "id": erased_id } }),
    )
    .await;
    assert!(
        !show_erased.success
            || show_erased
                .data
                .as_ref()
                .is_some_and(|d| d["result"].is_null()),
        "{show_erased:?}"
    );
}

#[tokio::test]
async fn refusing_non_empty_memory_only_embedded_target_creates_no_store_db() {
    // Use a document-only archive so key preparation succeeds immediately and only the target
    // emptiness check can prevent opening/provisioning `store.sqlite3` on a memory-only space.
    let ws_a = support::workspace(&combined_embedded_toml());
    {
        let host_a = seal_combined(ws_a.path(), None);
        let put = call(
            &host_a,
            agent("writer"),
            "sp-write",
            json!({
                "space": "main",
                "op": "doc-put",
                "args": { "id": "notes/doc-only", "text": "doc only archive", "access": ["space"] }
            }),
        )
        .await;
        assert!(put.success, "{put:?}");
    }
    let backup = cli_combined(ws_a.path(), &["call", "store-backup", "path=backups/snap"]).await;
    assert_eq!(backup.code, 0, "{}", backup.stdout);

    // Prepare a target workspace that has ONLY `memory.sqlite3` + `memory.keys` (no
    // `store.sqlite3` document DB).
    let ws_mem_only = support::workspace(&combined_embedded_toml());
    {
        let host_m = seal_combined(ws_mem_only.path(), None);
        let m = call(
            &host_m,
            human("ada"),
            "mem-remember",
            json!({
                "space": "main",
                "args": {
                    "n": 1,
                    "subject": "existing-memory",
                    "text": "Pre-existing memory-only target.",
                    "tags": ["existing"]
                }
            }),
        )
        .await;
        assert!(m.success, "{m:?}");
    }
    let target_store_dir = ws_mem_only.path().join("state/spaces/main/store");
    assert!(
        !target_store_dir.join("store.sqlite3").exists(),
        "test setup requires memory-only target without store.sqlite3"
    );
    // The shared-memory file and an empty WAL are left out on both sides: memory keeps them after
    // its last connection closes (#4070), and a refused restore's reads may create them. A WAL
    // holding frames still counts, as does any other new file, a `-journal` included.
    let store_files = || -> std::collections::BTreeSet<String> {
        std::fs::read_dir(&target_store_dir)
            .unwrap()
            .map(|e| e.unwrap())
            .filter(|e| match e.file_name().to_str() {
                Some("memory.sqlite3-shm") => false,
                Some("memory.sqlite3-wal") => e.metadata().unwrap().len() != 0,
                _ => true,
            })
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect()
    };
    let files_before = store_files();

    copy_dir_recursive(
        &ws_a.path().join("backups/snap"),
        &ws_mem_only.path().join("backups/snap"),
    );
    let res = cli_combined(
        ws_mem_only.path(),
        &["call", "store-restore", "path=backups/snap"],
    )
    .await;
    assert_ne!(res.code, 0, "non-empty memory-only target must be refused");
    assert_eq!(
        res.json()["error"]["code"],
        json!("STORE_RESTORE_INVALID"),
        "{}",
        res.stdout
    );

    let files_after = store_files();
    assert!(
        !target_store_dir.join("store.sqlite3").exists(),
        "refusing a memory-only target must not create store.sqlite3"
    );
    assert_eq!(
        files_after, files_before,
        "refusing a memory-only target must not create store.sqlite3 or new store files"
    );
}

#[tokio::test]
async fn manifest_symlink_and_malformed_json_refused_with_manifest_file_detail() {
    let ws_a = support::workspace(&combined_embedded_toml());
    {
        let host_a = seal_combined(ws_a.path(), None);
        seed_space(&host_a, "main").await;
    }
    let backup = cli_combined(ws_a.path(), &["call", "store-backup", "path=backups/snap"]).await;
    assert_eq!(backup.code, 0, "{}", backup.stdout);

    let ws_b = support::workspace(&combined_embedded_toml());
    let bad_json_dir = ws_b.path().join("backups/bad-json");
    copy_dir_recursive(&ws_a.path().join("backups/snap"), &bad_json_dir);
    std::fs::write(bad_json_dir.join("manifest.json"), b"{not valid json").unwrap();

    let bad_res = cli_combined(
        ws_b.path(),
        &["call", "store-restore", "path=backups/bad-json"],
    )
    .await;
    assert_ne!(bad_res.code, 0);
    let berr = &bad_res.json()["error"];
    assert_eq!(berr["code"], json!("STORE_RESTORE_INVALID"), "{berr}");
    assert_eq!(berr["details"]["file"], json!("manifest.json"), "{berr}");

    #[cfg(unix)]
    {
        let sym_dir = ws_b.path().join("backups/sym-manifest");
        copy_dir_recursive(&ws_a.path().join("backups/snap"), &sym_dir);
        let outside = ws_b.path().join("outside-manifest.json");
        std::fs::copy(sym_dir.join("manifest.json"), &outside).unwrap();
        std::fs::remove_file(sym_dir.join("manifest.json")).unwrap();
        std::os::unix::fs::symlink(&outside, sym_dir.join("manifest.json")).unwrap();

        let sym_res = cli_combined(
            ws_b.path(),
            &["call", "store-restore", "path=backups/sym-manifest"],
        )
        .await;
        assert_ne!(sym_res.code, 0);
        let serr = &sym_res.json()["error"];
        assert_eq!(serr["code"], json!("STORE_RESTORE_INVALID"), "{serr}");
        assert_eq!(serr["details"]["file"], json!("manifest.json"), "{serr}");
    }
    assert!(
        !ws_b
            .path()
            .join("state/spaces/main/store/store.sqlite3")
            .exists(),
        "refused manifest checks must not create store.sqlite3"
    );
}

mod edge;

#[cfg(all(feature = "store-postgres", feature = "cli"))]
mod pg;
#[cfg(all(feature = "store-postgres", feature = "cli"))]
mod pg_v3;
