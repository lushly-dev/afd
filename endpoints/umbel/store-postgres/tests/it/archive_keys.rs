//! Unit-level integration checks for cross-backend archive key unwrapping (`archive_keys`).

use std::sync::Arc;

use umbel_store::archive::{ArchiveMemoryKey, base64url_encode};
use umbel_store_postgres::archive_keys::unwrap_archive_memory_keys;
use umbel_store_postgres::keyring::{FilesKeyring, Keyring, KeyringBackend, NAMING_KEY};
use umbel_store_postgres::schema::SchemaName;
use umbel_store_postgres::seal::{
    DataKey, LookupDomain, derive_space_lookup_key, lookup_value, wrap_data_key,
};

#[test]
fn unwrap_archive_memory_keys_resolves_duplicate_epoch_across_backends() {
    let dir = tempfile::tempdir().unwrap();
    let backend: Arc<dyn KeyringBackend> = Arc::new(FilesKeyring::open(dir.path()).unwrap());
    let naming = backend.get_or_create_long_lived(NAMING_KEY).unwrap();
    let schema = SchemaName::for_space(&naming, "main");
    let ek_a = backend
        .ensure_epoch_key("pg-a", schema.as_str(), 1, 0)
        .unwrap();
    let ek_b = backend
        .ensure_epoch_key("pg-b", schema.as_str(), 1, 0)
        .unwrap();
    let kr = Keyring::new(backend);
    let lk_a = derive_space_lookup_key(&ek_a, "main", 1);
    let lk_b = derive_space_lookup_key(&ek_b, "main", 1);

    let rk_a = DataKey::from_bytes([0x11; 32]);
    let rk_b = DataKey::from_bytes([0x22; 32]);
    let lu_a = lookup_value(&lk_a, LookupDomain::MemoryRecord, b"mem_a");
    let lu_b = lookup_value(&lk_b, LookupDomain::MemoryRecord, b"mem_b");
    let wk_a = wrap_data_key(&ek_a, "main", 1, "memory_keys", &lu_a, &rk_a).unwrap();
    let wk_b = wrap_data_key(&ek_b, "main", 1, "memory_keys", &lu_b, &rk_b).unwrap();

    let entries = vec![
        (
            "mem_a".to_owned(),
            ArchiveMemoryKey::Wrapped {
                epoch: 1,
                wrapped: base64url_encode(&wk_a),
            },
        ),
        (
            "mem_b".to_owned(),
            ArchiveMemoryKey::Wrapped {
                epoch: 1,
                wrapped: base64url_encode(&wk_b),
            },
        ),
    ];

    let out = unwrap_archive_memory_keys(&kr, "main", Some("pg-a"), false, &entries)
        .expect("both backend entries sharing epoch 1 must unwrap cleanly");
    assert!(out.missing_epochs.is_empty(), "{:?}", out.missing_epochs);
    assert_eq!(out.keys.get("mem_a").unwrap().as_bytes(), rk_a.as_bytes());
    assert_eq!(out.keys.get("mem_b").unwrap().as_bytes(), rk_b.as_bytes());
}

#[test]
fn unwrap_archive_memory_keys_multi_resolves_duplicate_epoch_across_two_keyrings() {
    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    let backend_a: Arc<dyn KeyringBackend> = Arc::new(FilesKeyring::open(dir_a.path()).unwrap());
    let backend_b: Arc<dyn KeyringBackend> = Arc::new(FilesKeyring::open(dir_b.path()).unwrap());
    let naming_a = backend_a.get_or_create_long_lived(NAMING_KEY).unwrap();
    let naming_b = backend_b.get_or_create_long_lived(NAMING_KEY).unwrap();
    let schema_a = SchemaName::for_space(&naming_a, "main");
    let schema_b = SchemaName::for_space(&naming_b, "main");
    let ek_a = backend_a
        .ensure_epoch_key("pg-primary", schema_a.as_str(), 1, 0)
        .unwrap();
    let ek_b = backend_b
        .ensure_epoch_key("pg-external", schema_b.as_str(), 1, 0)
        .unwrap();
    let kr_a = Keyring::new(backend_a);
    let kr_b = Keyring::new(backend_b);
    let lk_a = derive_space_lookup_key(&ek_a, "main", 1);
    let lk_b = derive_space_lookup_key(&ek_b, "main", 1);

    let rk_a = DataKey::from_bytes([0x33; 32]);
    let rk_b = DataKey::from_bytes([0x44; 32]);
    let lu_a = lookup_value(&lk_a, LookupDomain::MemoryRecord, b"mem_primary");
    let lu_b = lookup_value(&lk_b, LookupDomain::MemoryRecord, b"mem_external");
    let wk_a = wrap_data_key(&ek_a, "main", 1, "memory_keys", &lu_a, &rk_a).unwrap();
    let wk_b = wrap_data_key(&ek_b, "main", 1, "memory_keys", &lu_b, &rk_b).unwrap();

    let entries = vec![
        (
            "mem_primary".to_owned(),
            ArchiveMemoryKey::Wrapped {
                epoch: 1,
                wrapped: base64url_encode(&wk_a),
            },
        ),
        (
            "mem_external".to_owned(),
            ArchiveMemoryKey::Wrapped {
                epoch: 1,
                wrapped: base64url_encode(&wk_b),
            },
        ),
    ];

    let out = umbel_store_postgres::unwrap_archive_memory_keys_multi(
        &[(&kr_a, Some("pg-primary")), (&kr_b, None)],
        "main",
        true,
        &entries,
    )
    .expect("primary + external keyrings sharing epoch 1 must both unwrap cleanly");
    assert!(out.missing_epochs.is_empty(), "{:?}", out.missing_epochs);
    assert_eq!(
        out.keys.get("mem_primary").unwrap().as_bytes(),
        rk_a.as_bytes()
    );
    assert_eq!(
        out.keys.get("mem_external").unwrap().as_bytes(),
        rk_b.as_bytes()
    );
    assert!(out.preferred_keys.contains("mem_primary"));
    assert!(!out.preferred_keys.contains("mem_external"));
}
