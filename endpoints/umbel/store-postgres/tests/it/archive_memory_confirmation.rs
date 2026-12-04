//! PostgreSQL memory archive import with a version 4 `declared` confirmation (carried from #3855
//! into step U3 of #3624; auth profiles specification, 6.3; D237):
//! - an archive holding a real version 4 `declared` memory confirmation written through
//!   `PgMemoryStore::confirm` restores cleanly and preserves its assurance and evidence;
//! - an archive whose sealed version mirror (aad 2) carries a `declared` confirmation stripped of
//!   its `evidence` — while its plaintext `metadata.envelope` still carries valid evidence — is
//!   refused by `check_archived_memory_envelope` on all three PostgreSQL import paths:
//!   1. `archive_import.rs` (key provided up front),
//!   2. `archive.rs` (canonical order: `Memory` staged before `MemoryKey` arrives),
//!   3. `archive_bind.rs` (deferred `bind_pending_memory_keys` on staged rows).

use std::collections::HashMap;
use std::sync::Arc;

use umbel_store::admin::StoreAdmin;
use umbel_store::archive::{
    ArchiveItem, ArchiveMemoryKey, MemoryArchiveState, base64url_decode, base64url_encode,
};
use umbel_store::conformance::{SPACE, samples};
use umbel_store::memory::{Confirm, MemoryStore};
use umbel_store::{Assurance, Evidence, ReaderFilter, StoreError};
use umbel_store_postgres::{
    AAD_VERSION_V2, DEFAULT_ROTATE_HOURS, DataKey, Keyring, KeyringBackend, MemoryAad,
    MemorySealPart, MemoryVersionMirror, NAMING_KEY, PgAdminConnection, PgMemoryStore, PgPool,
    PgSpaceAdmin, PgSpaceContext, PostgresKeyring, SchemaName, TestKeyService, migrate_keyring,
    migrate_meta, migrate_space, open_memory_part, open_mirror, seal_memory_part, seal_mirror,
    unwrap_archive_memory_keys,
};
use umbel_testkit_pg::PgCluster;

use crate::support::{open_runtime_and_admin, test_schema};

struct Harness {
    _content_cluster: PgCluster,
    _keyring_cluster: PgCluster,
    content_admin: PgAdminConnection,
    content_pool: PgPool,
    keyring: Arc<Keyring>,
    src_schema: SchemaName,
    runtime_user: String,
    src_mem: PgMemoryStore,
    src_admin: PgSpaceAdmin,
}

impl Harness {
    fn new() -> Self {
        let content_cluster = PgCluster::start().expect("content cluster");
        let keyring_cluster = PgCluster::start().expect("keyring cluster");
        let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
        let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);

        migrate_meta(&content_admin, content_cluster.runtime().user()).expect("migrate_meta");
        migrate_keyring(&keyring_admin, keyring_cluster.runtime().user()).expect("migrate_keyring");

        let ks = Arc::new(TestKeyService::new());
        let pg_kr = Arc::new(
            PostgresKeyring::open_verified(&content_pool, keyring_pool, ks).expect("open keyring"),
        );
        let keyring = Arc::new(Keyring::new(pg_kr as Arc<dyn KeyringBackend>));
        let naming_key = keyring.long_lived_key(NAMING_KEY).expect("naming key");
        let src_schema = SchemaName::for_space(&naming_key, SPACE);
        migrate_space(
            &content_admin,
            &src_schema,
            content_cluster.runtime().user(),
            "st-declared-src",
        )
        .expect("migrate_space");

        let src_ctx = PgSpaceContext::new(
            content_pool.clone(),
            Arc::clone(&keyring),
            "main",
            SPACE,
            src_schema.clone(),
            DEFAULT_ROTATE_HOURS,
        );
        src_ctx
            .key_admin()
            .initialize_epoch()
            .expect("init epoch 1");
        let src_mem = PgMemoryStore::new(src_ctx.clone());
        let src_admin = PgSpaceAdmin::new(src_ctx);
        let runtime_user = content_cluster.runtime().user().to_owned();
        Self {
            _content_cluster: content_cluster,
            _keyring_cluster: keyring_cluster,
            content_admin,
            content_pool,
            keyring,
            src_schema,
            runtime_user,
            src_mem,
            src_admin,
        }
    }

    fn open_empty_target(&self, schema_key: &str) -> (PgMemoryStore, PgSpaceAdmin) {
        let schema: SchemaName = test_schema(schema_key);
        migrate_space(
            &self.content_admin,
            &schema,
            &self.runtime_user,
            &format!("st-{schema_key}"),
        )
        .expect("migrate target space");
        let ctx = PgSpaceContext::new(
            self.content_pool.clone(),
            Arc::clone(&self.keyring),
            "main",
            SPACE,
            schema,
            DEFAULT_ROTATE_HOURS,
        );
        ctx.key_admin()
            .initialize_epoch()
            .expect("init target epoch 1");
        let mem = PgMemoryStore::new(ctx.clone());
        let admin = PgSpaceAdmin::new(ctx);
        (mem, admin)
    }

    fn open_same_keyring_empty_target(
        &self,
        store_tag: &str,
    ) -> (PgCluster, PgMemoryStore, PgSpaceAdmin) {
        let cluster = PgCluster::start().expect("target cluster");
        let (pool, admin_conn) = open_runtime_and_admin(&cluster);
        migrate_meta(&admin_conn, cluster.runtime().user()).expect("migrate target meta");
        let schema = self.src_schema.clone();
        migrate_space(
            &admin_conn,
            &schema,
            cluster.runtime().user(),
            &format!("st-{store_tag}"),
        )
        .expect("migrate target space");
        let ctx = PgSpaceContext::new(
            pool,
            Arc::clone(&self.keyring),
            "main",
            SPACE,
            schema,
            DEFAULT_ROTATE_HOURS,
        );
        ctx.key_admin()
            .initialize_epoch()
            .expect("init target epoch 1 from shared keyring");
        let mem = PgMemoryStore::new(ctx.clone());
        let admin = PgSpaceAdmin::new(ctx);
        (cluster, mem, admin)
    }
}

fn declared_assurance() -> Assurance {
    Assurance::declared(
        "work",
        "2026-12-02T08:00:00.000Z",
        "c1",
        Evidence {
            rule: "entra-passkey".to_owned(),
            acr_claim: "acrs".to_owned(),
            amr: vec!["fido".to_owned(), "mfa".to_owned()],
        },
    )
}

fn ada() -> ReaderFilter {
    ReaderFilter::tokens(["space", "principal:human:ada"]).expect("ada reader filter")
}

/// Forge the confirmed live version's aad-2 `versionMirror` in `items` so its sealed copy of the
/// envelope holds a `declared` confirmation without `evidence`, while keeping the plaintext
/// `metadata.envelope` valid (with its evidence) and re-sealing both `versionMirror` and `version`
/// under `rk` so every cryptographic AAD check passes.
fn forge_sealed_mirror_without_evidence(
    items: &[ArchiveItem],
    id: &str,
    rk: &DataKey,
) -> Vec<ArchiveItem> {
    let mut forged = items.to_vec();
    let mut patched = false;
    for item in &mut forged {
        let ArchiveItem::Memory {
            id: item_id,
            version,
            state: MemoryArchiveState::Live,
            sealed,
            aad,
            ..
        } = item
        else {
            continue;
        };
        if item_id != id || *version != 2 {
            continue;
        }
        assert_eq!(*aad, 2, "PostgreSQL exports aad 2");
        let old_vsm_bytes = base64url_decode(sealed.get("versionMirror").expect("versionMirror"))
            .expect("decode versionMirror");
        let (mut vm, old_sha): (MemoryVersionMirror, [u8; 32]) =
            open_mirror(rk, SPACE, "memory_versions", AAD_VERSION_V2, &old_vsm_bytes)
                .expect("open versionMirror");

        // Strip `evidence` inside the sealed mirror's envelope while leaving plaintext metadata intact.
        let meta = vm.meta.as_mut().expect("version mirror meta");
        let assurance = meta
            .get_mut("envelope")
            .and_then(|e| e.get_mut("confirmation"))
            .and_then(|c| c.get_mut("assurance"))
            .and_then(serde_json::Value::as_object_mut)
            .expect("sealed declared confirmation assurance");
        assert!(assurance.remove("evidence").is_some(), "had evidence");

        let (new_vsm_bytes, new_sha) =
            seal_mirror(rk, SPACE, "memory_versions", AAD_VERSION_V2, &vm)
                .expect("re-seal versionMirror");

        // Re-seal `sealed["version"]` under the new mirror SHA-256 so AAD v2 still authenticates.
        let old_ver_bytes = base64url_decode(sealed.get("version").expect("sealed version"))
            .expect("decode sealed version");
        let plain_ver = open_memory_part(
            rk,
            &MemoryAad {
                aad_version: AAD_VERSION_V2,
                space_id: SPACE,
                record_id: id,
                owner: "human:ada",
                part: MemorySealPart::Version(2),
                mirror_sha256: Some(&old_sha),
            },
            &old_ver_bytes,
        )
        .expect("open sealed version");
        let new_ver_bytes = seal_memory_part(
            rk,
            &MemoryAad {
                aad_version: AAD_VERSION_V2,
                space_id: SPACE,
                record_id: id,
                owner: "human:ada",
                part: MemorySealPart::Version(2),
                mirror_sha256: Some(&new_sha),
            },
            &plain_ver,
        )
        .expect("re-seal version");

        sealed.insert("versionMirror".to_owned(), base64url_encode(&new_vsm_bytes));
        sealed.insert("version".to_owned(), base64url_encode(&new_ver_bytes));
        patched = true;
    }
    assert!(patched, "expected live version 2 of {id}");
    forged
}

#[test]
fn postgres_archive_import_restores_declared_confirmation_and_refuses_forged_sealed_mirror() {
    let h = Harness::new();
    let id = samples::memory_id(1);
    let at = samples::MEMORY_AT;
    let confirm_at = at + 60_000;

    // 1. Write an agent memory and confirm it with a `declared` assurance at envelope version 4.
    h.src_mem
        .write(samples::memory_batch(
            at,
            vec![samples::memory_entry(
                1,
                "human:ada",
                &["space"],
                "Fact",
                "a memory confirmed under a declared rule",
            )],
        ))
        .expect("write memory");
    let before = h
        .src_mem
        .history(&id, &ada())
        .expect("history before confirm")
        .pop()
        .expect("v1");
    let declared = declared_assurance();
    let meta = h
        .src_mem
        .confirm(
            Confirm {
                id: id.clone(),
                at: confirm_at,
                by: "human:ada".to_owned(),
                equivalents: Vec::new(),
                content_hash: before.content_hash.as_str().to_owned(),
                trace_id: Some("tr-confirm-declared".to_owned()),
                assurance: Some(declared.clone()),
            },
            &ada(),
        )
        .expect("confirm with declared assurance");
    assert_eq!(meta.record_version, 2);

    // Export canonical archive from the PostgreSQL source.
    let mut exported = Vec::new();
    let snap = h.src_admin.snapshot().expect("source snapshot");
    snap.export(&mut |item| {
        exported.push(item);
        Ok(())
    })
    .expect("export");
    drop(snap);

    // Verify exported version 2 carries envelope version 4 with the declared assurance.
    let exported_env = exported
        .iter()
        .find_map(|item| match item {
            ArchiveItem::Memory {
                id: item_id,
                version: 2,
                state: MemoryArchiveState::Live,
                metadata,
                ..
            } if item_id == &id => metadata.get("envelope"),
            _ => None,
        })
        .expect("exported live v2 envelope");
    assert_eq!(exported_env["version"], 4);
    assert_eq!(
        exported_env["confirmation"]["assurance"]["level"],
        "declared"
    );
    assert_eq!(
        exported_env["confirmation"]["assurance"]["evidence"]["rule"],
        "entra-passkey"
    );

    // Unwrap the record key so we can test key-first import, deferred bind, and sealed-mirror forgery.
    let archive_keys: Vec<(String, ArchiveMemoryKey)> = exported
        .iter()
        .filter_map(|item| match item {
            ArchiveItem::MemoryKey { id, key } => Some((id.clone(), key.clone())),
            _ => None,
        })
        .collect();
    let unwrapped =
        unwrap_archive_memory_keys(&h.keyring, SPACE, Some("main"), true, &archive_keys)
            .expect("unwrap source archive memory key");
    let rk = unwrapped
        .keys
        .get(&id)
        .expect("record key for confirmed memory");

    // 2. Valid archive with a version 4 `declared` confirmation restores cleanly on PostgreSQL.
    let (_target_cluster, target_mem, target_admin) =
        h.open_same_keyring_empty_target("declared-ok");
    target_admin
        .import(&mut exported.iter().cloned().map(Ok))
        .expect("valid declared confirmation archive imports cleanly");
    let restored = target_mem
        .history(&id, &ada())
        .expect("restored history")
        .pop()
        .expect("restored v2");
    assert_eq!(
        restored.provenance.version,
        umbel_store::DECLARED_ASSURANCE_ENVELOPE_VERSION
    );
    assert_eq!(
        restored
            .provenance
            .confirmation
            .as_ref()
            .and_then(|c| c.assurance.clone()),
        Some(declared)
    );

    // 3. Forged sealed version mirror (aad 2) with `declared` confirmation stripped of `evidence`
    //    (plaintext metadata still valid) is refused on all three PostgreSQL paths.
    let forged = forge_sealed_mirror_without_evidence(&exported, &id, rk);
    let mut provided = HashMap::new();
    provided.insert(id.clone(), DataKey::from_bytes(*rk.as_bytes()));
    let no_destroyed = HashMap::new();

    // 3a. `archive_import.rs`: key already provided up front.
    let (mem_direct, admin_direct) = h.open_empty_target("declared-forged-direct");
    let err = admin_direct
        .import_with_memory_keys(
            &mut forged.iter().cloned().map(Ok),
            &provided,
            &no_destroyed,
        )
        .expect_err("forged sealed mirror must fail in archive_import.rs");
    assert!(matches!(err, StoreError::Invalid(_)), "{err:?}");
    assert!(err.to_string().contains("archived memory"), "{err}");
    assert_memory_empty(&mem_direct);

    // 3b. `archive.rs`: canonical order (`Memory` staged before `MemoryKey` arrives) on same keyring.
    let (_c_staged, mem_staged, admin_staged) =
        h.open_same_keyring_empty_target("declared-forged-staged");
    let err = admin_staged
        .import(&mut forged.iter().cloned().map(Ok))
        .expect_err("forged sealed mirror must fail in archive.rs");
    assert!(matches!(err, StoreError::Invalid(_)), "{err:?}");
    assert!(err.to_string().contains("archived memory"), "{err}");
    assert_memory_empty(&mem_staged);

    // 3c. `archive_bind.rs`: staged with a keyfile reference, then bound via `bind_pending_memory_keys`.
    let (mem_bind, admin_bind) = h.open_empty_target("declared-forged-bind");
    let pending_items: Vec<ArchiveItem> = forged
        .iter()
        .cloned()
        .map(|item| match item {
            ArchiveItem::MemoryKey { id, .. } => ArchiveItem::MemoryKey {
                id,
                key: ArchiveMemoryKey::Keyfile {
                    store_id: "external-keyfile".to_owned(),
                },
            },
            other => other,
        })
        .collect();
    admin_bind
        .import(&mut pending_items.into_iter().map(Ok))
        .expect("staging pending rows succeeds before key binding");
    assert_eq!(admin_bind.pending_memory_count().expect("pending count"), 1);
    let err = admin_bind
        .bind_pending_memory_keys(&provided, &no_destroyed, None, None)
        .expect_err("forged sealed mirror must fail in archive_bind.rs");
    assert!(matches!(err, StoreError::Invalid(_)), "{err:?}");
    assert!(err.to_string().contains("archived memory"), "{err}");
    assert_eq!(
        admin_bind
            .pending_memory_count()
            .expect("pending count after failed bind"),
        1,
        "failed bind must roll back and leave the record pending"
    );
    assert!(
        matches!(
            mem_bind.history(&id, &ada()),
            Err(StoreError::KeyAbsent { .. })
        ),
        "failed bind must leave the memory record unbound and unreadable"
    );
}

/// A failed import leaves the target's memory store empty: no revision, or never provisioned,
/// which is how PostgreSQL answers `head` before anything is written.
fn assert_memory_empty(memory: &impl MemoryStore) {
    match memory.head() {
        Ok(head) => assert_eq!(head, 0, "a failed import wrote memory"),
        Err(StoreError::NotProvisioned) => {}
        Err(other) => panic!("memory head: {other:?}"),
    }
}
