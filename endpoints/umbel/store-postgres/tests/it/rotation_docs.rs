//! Minimal test-only sealed PostgreSQL `DocumentStore` and cluster descriptor helpers used by
//! `rotation.rs` to run the `#3513` conformance `rotation` group against real PostgreSQL +
//! SoftHSM before step 4c implements the full `PgDocumentStore`.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use umbel_store::lane::{
    Decided, DeclaredPut, FindPage, LaneRecord, LaneStatus, LaneWrite, Marked, MatchPage,
    MatchVectors, OwnInfo, OwnMark, RecordDecision, RecordDecl, RecordFind, RecordMatch,
    ReindexReport, StandingView,
};
use umbel_store::{
    Change, ChangeKind, ContentHash, DocMeta, Document, DocumentStore, DocumentWrite, Embedder,
    Envelope, Expect, ListQuery, MemoryFlag, ModelId, Page, ReaderFilter, Record, RecordMeta, Rev,
    StoreError, canonical_json,
};
use umbel_store_postgres::{
    AAD_VERSION_V2, ChangeMirror, ChangeRowColumns, DataKey, DocumentMirror, DocumentRowColumns,
    KeyService, Keyring, KeyringBackend, LookupDomain, PaddingBucket, PgAdminConnection,
    PgConnectConfig, PgEndpoint, PgKeyAdmin, PgPool, PgRoleCredentials, Pkcs11Config,
    Pkcs11KeyService, PostgresKeyring, RecordMirror, RecordRowColumns, SchemaName, TxAccess,
    TxMode, ValueAad, access_lookups, begin_read_tx, begin_space_write_tx, canonical_access_tokens,
    check_readable_head, composite_row_pk, derive_space_lookup_key, lookup_value, next_doc_rev,
    open_mirror, open_value, seal_mirror, seal_value, unwrap_data_key, wrap_data_key,
};

pub(crate) const SPACE_META_FILE: &str = "pg-space.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct ClusterRef {
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) database: String,
    pub(crate) user: String,
    pub(crate) password_file: PathBuf,
    pub(crate) ca_file: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct SpaceDescriptor {
    pub(crate) backend_id: String,
    pub(crate) space_id: String,
    pub(crate) schema_name: String,
    pub(crate) content: ClusterRef,
    pub(crate) keyring: ClusterRef,
    pub(crate) pkcs11_module: PathBuf,
    pub(crate) pkcs11_label: String,
    pub(crate) pkcs11_pin_file: PathBuf,
}

pub(crate) struct LiveEnv {
    pub(crate) content: ClusterRef,
    pub(crate) keyring: ClusterRef,
    pub(crate) content_admin: PgAdminConnection,
    pub(crate) content_runtime_user: String,
    pub(crate) pkcs11_module: PathBuf,
    pub(crate) pkcs11_label: String,
    pub(crate) pkcs11_pin_file: PathBuf,
}

pub(crate) static LIVE_ENV: OnceLock<LiveEnv> = OnceLock::new();

pub(crate) fn write_secret_file(path: &Path, secret: &str) {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)
            .expect("create secret file");
        f.write_all(secret.as_bytes()).expect("write secret");
    }
    #[cfg(not(unix))]
    {
        fs::write(path, secret).expect("write secret");
    }
}

fn connect_pool_from_ref(c: &ClusterRef) -> Result<PgPool, StoreError> {
    let pw = fs::read_to_string(&c.password_file)
        .map_err(|e| StoreError::Io(format!("read pg secret: {e}")))?;
    let cfg = PgConnectConfig::runtime(
        PgEndpoint::Tcp {
            host: c.host.clone(),
            port: c.port,
        },
        &c.database,
        PgRoleCredentials::with_password(&c.user, pw.trim_end_matches(['\r', '\n'])),
    )
    .with_ca_file(&c.ca_file)
    .with_pool_size(4);
    PgPool::connect_runtime(cfg)
}

pub(crate) fn open_from_descriptor(
    desc: &SpaceDescriptor,
) -> Result<(PgPool, Arc<Keyring>, PgKeyAdmin, SchemaName), StoreError> {
    let content_pool = connect_pool_from_ref(&desc.content)?;
    let keyring_pool = connect_pool_from_ref(&desc.keyring)?;
    let ks_cfg = Pkcs11Config::from_pin_file(
        &desc.pkcs11_module,
        &desc.pkcs11_label,
        &desc.pkcs11_pin_file,
        0,
    )
    .map_err(|e| e.to_store_error())?;
    let ks: Arc<dyn KeyService> =
        Arc::new(Pkcs11KeyService::open(ks_cfg).map_err(|e| e.to_store_error())?);
    let pg_kr = Arc::new(PostgresKeyring::open_verified(
        &content_pool,
        keyring_pool,
        ks,
    )?);
    let keyring = Arc::new(Keyring::new(pg_kr as Arc<dyn KeyringBackend>));
    let schema = SchemaName::parse(&desc.schema_name)?;
    let key_admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        &desc.backend_id,
        &desc.space_id,
        schema.clone(),
        24,
    );
    Ok((content_pool, keyring, key_admin, schema))
}

pub(crate) fn read_descriptor(dir: &Path) -> Result<SpaceDescriptor, StoreError> {
    let raw = fs::read(dir.join(SPACE_META_FILE))
        .map_err(|e| StoreError::Io(format!("read pg-space.json: {e}")))?;
    serde_json::from_slice(&raw)
        .map_err(|e| StoreError::Corrupt(format!("parse pg-space.json: {e}")))
}

/// Build `TxAccess` covering `reader`'s tokens under every live epoch (section 4.5 & 4.7).
pub(crate) fn reader_tx_access(
    keyring: &Keyring,
    backend_id: &str,
    schema: &SchemaName,
    space_id: &str,
    live_epochs: &[u64],
    reader: &ReaderFilter,
) -> Result<TxAccess, StoreError> {
    match reader.token_list() {
        None => Ok(TxAccess::Derivation),
        Some(tokens) => {
            let mut lookups = Vec::with_capacity(tokens.len() * live_epochs.len());
            for &ep in live_epochs {
                let lk = keyring.lookup_key(backend_id, schema.as_str(), space_id, ep)?;
                for tok in tokens {
                    lookups.push(lookup_value(&lk, LookupDomain::AccessToken, tok.as_bytes()));
                }
            }
            Ok(TxAccess::Read(lookups))
        }
    }
}

pub(crate) fn read_live_epochs(pool: &PgPool, schema: &SchemaName) -> Result<Vec<u64>, StoreError> {
    let inner = pool.inner().clone();
    let schema = schema.clone();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|_| StoreError::Busy)?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let head = check_readable_head(&tx, &schema).await?;
        tx.commit()
            .await
            .map_err(|e| StoreError::Io(e.to_string()))?;
        Ok(head.live_epochs)
    })
}

/// Minimal test-only sealed PostgreSQL `DocumentStore` implementing only the 8 methods called by
/// the conformance `rotation` group (`put_document`, `put_record`, `list_documents`,
/// `get_document`, `list_records`, `changes`, `head`, `last_readable_document`) on the real v1
/// space tables. Step 4c replaces this with the full `PgDocumentStore`.
pub(crate) struct PgRotationDocStore {
    pub(crate) pool: PgPool,
    pub(crate) keyring: Arc<Keyring>,
    pub(crate) backend_id: String,
    pub(crate) space_id: String,
    pub(crate) schema: SchemaName,
}

#[derive(Serialize, Deserialize)]
struct StoredDocMeta {
    meta: DocMeta,
    write: DocumentWrite,
}

#[derive(Serialize, Deserialize)]
struct StoredRecordMeta {
    content_hash: ContentHash,
    envelope: Envelope,
}

impl PgRotationDocStore {
    pub(crate) fn preload_live(
        &self,
        live_epochs: &[u64],
    ) -> Result<
        BTreeMap<
            u64,
            (
                umbel_store_postgres::EpochKey,
                umbel_store_postgres::LookupKey,
            ),
        >,
        StoreError,
    > {
        let mut map = BTreeMap::new();
        for &ep in live_epochs {
            let ek = self
                .keyring
                .epoch_key(&self.backend_id, self.schema.as_str(), ep)?;
            let lk = derive_space_lookup_key(&ek, &self.space_id, ep);
            map.insert(ep, (ek, lk));
        }
        Ok(map)
    }
}

pub(crate) fn unsupported_step4c<T>() -> Result<T, StoreError> {
    Err(StoreError::Unsupported(
        "not implemented in step 4b rotation harness (step 4c)".to_owned(),
    ))
}

impl DocumentStore for PgRotationDocStore {
    fn put_document(&self, doc: DocumentWrite, _expect: Expect) -> Result<DocMeta, StoreError> {
        umbel_store::blocking::check()?;
        let live = read_live_epochs(&self.pool, &self.schema)?;
        let cur_guess = live.iter().copied().max().unwrap_or(1);
        let cur_ek = self
            .keyring
            .epoch_key(&self.backend_id, self.schema.as_str(), cur_guess)?;
        let cur_lk = derive_space_lookup_key(&cur_ek, &self.space_id, cur_guess);

        let content_hash = ContentHash::of(&doc.bytes);
        let size = u64::try_from(doc.bytes.len()).unwrap_or(0);
        let access_plain = canonical_access_tokens(doc.access.tokens());
        let trace_id = doc.envelope.trace_id.clone();

        let inner = self.pool.inner().clone();
        let schema = self.schema.clone();
        let space_id = self.space_id.clone();
        let keyring = Arc::clone(&self.keyring);
        let backend_id = self.backend_id.clone();

        // Allocate rev & read authoritative current_epoch under head FOR UPDATE, seal, and commit.
        // We preload `cur_guess` above; if `head.current_epoch` moved concurrently, retry once.
        let mut attempt_epoch = cur_guess;
        let mut attempt_ek = cur_ek;
        let mut attempt_lk = cur_lk;
        loop {
            let inner_c = inner.clone();
            let schema_c = schema.clone();
            let space_c = space_id.clone();
            let doc_c = doc.clone();
            let hash_c = content_hash.clone();
            let acc_plain_c = access_plain.clone();
            let trace_c = trace_id.clone();
            let ek_c = attempt_ek.clone();
            let lk_c = attempt_lk.clone();
            let expected_ep = attempt_epoch;

            let outcome: Result<DocMeta, u64> =
                self.pool.runtime().block_on(async move {
                    let mut client = inner_c.get().await.map_err(|_| StoreError::Busy)?;
                    let (tx, head) =
                        begin_space_write_tx(&mut client, &schema_c, TxMode::Derivation).await?;
                    if head.current_epoch != expected_ep {
                        return Ok(Err(head.current_epoch));
                    }
                    let (rev, _) = next_doc_rev(&tx, &schema_c).await?;
                    let rev_i64 = i64::try_from(rev).unwrap();
                    let ep_i64 = i64::try_from(expected_ep).unwrap();

                    let meta = DocMeta {
                        id: doc_c.id.clone(),
                        rev,
                        collection: doc_c.collection.clone(),
                        path: doc_c.path.clone(),
                        doc_type: doc_c.doc_type.clone(),
                        title: doc_c.title.clone(),
                        status: doc_c.status,
                        content_hash: hash_c.clone(),
                        size,
                        sensitivity: doc_c.sensitivity,
                        access: doc_c.access.clone(),
                        flags: doc_c.flags.clone(),
                    };

                    let dk = DataKey::generate()?;
                    let id_lookup = lookup_value(&lk_c, LookupDomain::DocId, doc_c.id.as_bytes());
                    let access_l = access_lookups(&lk_c, &acc_plain_c);
                    let wrapped_key = wrap_data_key(
                        &ek_c,
                        &space_c,
                        expected_ep,
                        "documents",
                        &id_lookup,
                        &dk,
                    )?;
                    let sealed_id = seal_value(
                        &dk,
                        &ValueAad {
                            space_id: &space_c,
                            table: "documents",
                            row_id: &doc_c.id,
                            rev,
                            column: "sealed_id",
                        },
                        doc_c.id.as_bytes(),
                        PaddingBucket::Identifier,
                    )?;
                    let sealed_body = seal_value(
                        &dk,
                        &ValueAad {
                            space_id: &space_c,
                            table: "documents",
                            row_id: &doc_c.id,
                            rev,
                            column: "sealed_body",
                        },
                        &doc_c.bytes,
                        PaddingBucket::Content,
                    )?;
                    let mut write_without_bytes = doc_c.clone();
                    write_without_bytes.bytes = Vec::new();
                    let meta_payload = serde_json::to_vec(&StoredDocMeta {
                        meta: meta.clone(),
                        write: write_without_bytes,
                    })
                    .unwrap();
                    let sealed_meta = seal_value(
                        &dk,
                        &ValueAad {
                            space_id: &space_c,
                            table: "documents",
                            row_id: &doc_c.id,
                            rev,
                            column: "sealed_meta",
                        },
                        &meta_payload,
                        PaddingBucket::Content,
                    )?;
                    let padded_size = i64::try_from(sealed_body.len()).unwrap();
                    let status_str = serde_json::to_value(doc_c.status)
                        .unwrap()
                        .as_str()
                        .unwrap()
                        .to_owned();
                    let sens_str = serde_json::to_value(doc_c.sensitivity)
                        .unwrap()
                        .as_str()
                        .unwrap()
                        .to_owned();
                    let doc_mirror = DocumentMirror {
                        id: doc_c.id.clone(),
                        rev: rev_i64,
                        collection: doc_c.collection.clone(),
                        doc_type: doc_c.doc_type.clone(),
                        status: status_str.clone(),
                        sensitivity: sens_str.clone(),
                        flags: 0,
                        padded_size,
                        updated_at: 1_795_946_400_000,
                        trace_id: trace_c.clone(),
                        access: acc_plain_c.clone(),
                    };
                    let (sealed_mirror, _) =
                        seal_mirror(&dk, &space_c, "documents", AAD_VERSION_V2, &doc_mirror)?;

                    let s = schema_c.as_str();
                    tx.execute(
                        &format!(
                            "INSERT INTO {s}.documents \
                             (id_lookup, rev, epoch, collection, doc_type, status, sensitivity, \
                              flags, padded_size, updated_at, trace_id, access, wrapped_key, \
                              sealed_id, sealed_body, sealed_meta, sealed_mirror) \
                             VALUES ($1,$2,$3,$4,$5,$6,$7,0,$8,1795946400000,$9,$10,$11,$12,$13,$14,$15)"
                        ),
                        &[
                            &id_lookup,
                            &rev_i64,
                            &ep_i64,
                            &doc_c.collection,
                            &doc_c.doc_type,
                            &status_str,
                            &sens_str,
                            &padded_size,
                            &trace_c,
                            &access_l,
                            &wrapped_key,
                            &sealed_id,
                            &sealed_body,
                            &sealed_meta,
                            &sealed_mirror,
                        ],
                    )
                    .await
                    .map_err(|e| StoreError::Io(e.to_string()))?;

                    // Write matching change row sealed under the same current epoch.
                    let ch_dk = DataKey::generate()?;
                    let ch_pk = rev_i64.to_be_bytes();
                    let ch_target =
                        lookup_value(&lk_c, LookupDomain::ChangeTarget, doc_c.id.as_bytes());
                    let ch_wrapped = wrap_data_key(
                        &ek_c,
                        &space_c,
                        expected_ep,
                        "changes",
                        &ch_pk,
                        &ch_dk,
                    )?;
                    let ch_sealed_target = seal_value(
                        &ch_dk,
                        &ValueAad {
                            space_id: &space_c,
                            table: "changes",
                            row_id: &doc_c.id,
                            rev,
                            column: "sealed_target",
                        },
                        doc_c.id.as_bytes(),
                        PaddingBucket::Identifier,
                    )?;
                    let change_obj = Change {
                        rev,
                        kind: ChangeKind::Put,
                        target: doc_c.id.clone(),
                        content_hash: Some(hash_c.as_str().to_owned()),
                        trace_id: trace_c.clone(),
                        principal: None,
                        at: doc_c.envelope.observed_at.clone(),
                    };
                    let ch_meta_bytes = serde_json::to_vec(&change_obj).unwrap();
                    let ch_sealed_meta = seal_value(
                        &ch_dk,
                        &ValueAad {
                            space_id: &space_c,
                            table: "changes",
                            row_id: &doc_c.id,
                            rev,
                            column: "sealed_meta",
                        },
                        &ch_meta_bytes,
                        PaddingBucket::Content,
                    )?;
                    let ch_mirror = ChangeMirror {
                        rev: rev_i64,
                        kind: "put".to_owned(),
                        target: doc_c.id.clone(),
                        trace_id: trace_c.clone(),
                        at: 1_795_946_400_000,
                        access: acc_plain_c,
                    };
                    let (ch_sealed_mirror, _) =
                        seal_mirror(&ch_dk, &space_c, "changes", AAD_VERSION_V2, &ch_mirror)?;
                    tx.execute(
                        &format!(
                            "INSERT INTO {s}.changes \
                             (rev, kind, epoch, target_lookup, trace_id, at, access, \
                              wrapped_key, sealed_target, sealed_meta, sealed_mirror) \
                             VALUES ($1,'put',$2,$3,$4,1795946400000,$5,$6,$7,$8,$9)"
                        ),
                        &[
                            &rev_i64,
                            &ep_i64,
                            &ch_target,
                            &trace_c,
                            &access_l,
                            &ch_wrapped,
                            &ch_sealed_target,
                            &ch_sealed_meta,
                            &ch_sealed_mirror,
                        ],
                    )
                    .await
                    .map_err(|e| StoreError::Io(e.to_string()))?;

                    tx.commit().await.map_err(|e| StoreError::Io(e.to_string()))?;
                    Ok(Ok(meta))
                })?;

            match outcome {
                Ok(meta) => return Ok(meta),
                Err(actual_ep) => {
                    attempt_epoch = actual_ep;
                    attempt_ek = keyring.epoch_key(&backend_id, schema.as_str(), actual_ep)?;
                    attempt_lk = derive_space_lookup_key(&attempt_ek, &space_id, actual_ep);
                }
            }
        }
    }

    fn put_document_held(
        &self,
        _doc: DocumentWrite,
        _expect: Expect,
    ) -> Result<DocMeta, StoreError> {
        unsupported_step4c()
    }
    fn hold_document(&self, _doc: &str, _hash: &ContentHash) -> Result<bool, StoreError> {
        unsupported_step4c()
    }
    fn unheld_documents(&self, _collection: &str) -> Result<u64, StoreError> {
        unsupported_step4c()
    }
    fn delete_document(
        &self,
        _id: &str,
        _expect: Expect,
        _envelope: Envelope,
    ) -> Result<Rev, StoreError> {
        unsupported_step4c()
    }

    fn get_document(
        &self,
        id: &str,
        reader: &ReaderFilter,
    ) -> Result<Option<Document>, StoreError> {
        umbel_store::blocking::check()?;
        let mut live = read_live_epochs(&self.pool, &self.schema)?;
        let (keys, row_opt) = {
            let mut attempt = 0u8;
            loop {
                let keys = self.preload_live(&live)?;
                let tx_access = reader_tx_access(
                    &self.keyring,
                    &self.backend_id,
                    &self.schema,
                    &self.space_id,
                    &live,
                    reader,
                )?;
                let id_lookups: Vec<Vec<u8>> = keys
                    .values()
                    .map(|(_, lk)| lookup_value(lk, LookupDomain::DocId, id.as_bytes()))
                    .collect();
                let inner = self.pool.inner().clone();
                let schema = self.schema.clone();
                let live_snapshot = live.clone();

                let fetched = self.pool.runtime().block_on(async move {
                    let mut client = inner.get().await.map_err(|_| StoreError::Busy)?;
                    let tx = begin_read_tx(&mut client, &tx_access, true).await?;
                    // Verify inside the repeatable-read snapshot that no newer epoch appeared
                    // between preloading lookups and opening the snapshot.
                    let head = check_readable_head(&tx, &schema).await?;
                    if !head.live_epochs.iter().all(|e| live_snapshot.contains(e)) {
                        tx.commit()
                            .await
                            .map_err(|e| StoreError::Io(e.to_string()))?;
                        return Ok(Err(head.live_epochs));
                    }
                    let s = schema.as_str();
                    let row = tx
                        .query_opt(
                            &format!(
                                "SELECT id_lookup, rev, epoch, collection, doc_type, status, sensitivity, \
                                        flags, padded_size, updated_at, trace_id, access, wrapped_key, \
                                        sealed_id, sealed_body, sealed_meta, sealed_mirror \
                                 FROM {s}.documents WHERE id_lookup = ANY($1)"
                            ),
                            &[&id_lookups],
                        )
                        .await
                        .map_err(|e| StoreError::Io(e.to_string()))?;
                    tx.commit()
                        .await
                        .map_err(|e| StoreError::Io(e.to_string()))?;
                    Ok(Ok(row))
                })?;
                match fetched {
                    Ok(row) => break (keys, row),
                    Err(newer_live) if attempt < 4 => {
                        live = newer_live;
                        attempt += 1;
                    }
                    Err(_) => return Err(StoreError::Busy),
                }
            }
        };
        let space_id = self.space_id.clone();

        let Some(row) = row_opt else {
            return Ok(None);
        };
        let obs_lookup: Vec<u8> = row.get(0);
        let rev_i64: i64 = row.get(1);
        let ep = u64::try_from(row.get::<_, i64>(2)).unwrap();
        let collection: String = row.get(3);
        let doc_type: String = row.get(4);
        let status: String = row.get(5);
        let sensitivity: String = row.get(6);
        let flags: i32 = row.get(7);
        let padded_size: i64 = row.get(8);
        let updated_at: i64 = row.get(9);
        let trace_id: Option<String> = row.get(10);
        let access: Vec<Vec<u8>> = row.get(11);
        let wrapped_key: Vec<u8> = row.get(12);
        let sealed_id: Vec<u8> = row.get(13);
        let sealed_body: Vec<u8> = row.get(14);
        let sealed_meta: Vec<u8> = row.get(15);
        let sealed_mirror: Vec<u8> = row.get(16);

        let (ek, lk) = keys
            .get(&ep)
            .ok_or(StoreError::EpochMissing { epoch: ep })?;
        let dk = unwrap_data_key(ek, &space_id, ep, "documents", &obs_lookup, &wrapped_key)?;
        let (mirror, _): (DocumentMirror, _) =
            open_mirror(&dk, &space_id, "documents", AAD_VERSION_V2, &sealed_mirror)?;
        mirror.verify(
            lk,
            &DocumentRowColumns {
                id_lookup: &obs_lookup,
                rev: rev_i64,
                collection: &collection,
                doc_type: &doc_type,
                status: &status,
                sensitivity: &sensitivity,
                flags,
                padded_size,
                updated_at,
                trace_id: trace_id.as_deref(),
                access: &access,
            },
        )?;
        let rev = u64::try_from(rev_i64).unwrap();
        let _ = open_value(
            &dk,
            &ValueAad {
                space_id: &space_id,
                table: "documents",
                row_id: &mirror.id,
                rev,
                column: "sealed_id",
            },
            &sealed_id,
            PaddingBucket::Identifier,
        )?;
        let body = open_value(
            &dk,
            &ValueAad {
                space_id: &space_id,
                table: "documents",
                row_id: &mirror.id,
                rev,
                column: "sealed_body",
            },
            &sealed_body,
            PaddingBucket::Content,
        )?;
        let meta_bytes = open_value(
            &dk,
            &ValueAad {
                space_id: &space_id,
                table: "documents",
                row_id: &mirror.id,
                rev,
                column: "sealed_meta",
            },
            &sealed_meta,
            PaddingBucket::Content,
        )?;
        let mut stored: StoredDocMeta =
            serde_json::from_slice(&meta_bytes).map_err(|e| StoreError::Corrupt(e.to_string()))?;
        stored.write.bytes = body;
        Ok(Some(Document {
            rev,
            write: stored.write,
        }))
    }

    fn list_documents(
        &self,
        query: &ListQuery,
        reader: &ReaderFilter,
    ) -> Result<Page<DocMeta>, StoreError> {
        umbel_store::blocking::check()?;
        let mut live = read_live_epochs(&self.pool, &self.schema)?;
        let (keys, rows) = {
            let mut attempt = 0u8;
            loop {
                let keys = self.preload_live(&live)?;
                let tx_access = reader_tx_access(
                    &self.keyring,
                    &self.backend_id,
                    &self.schema,
                    &self.space_id,
                    &live,
                    reader,
                )?;
                let inner = self.pool.inner().clone();
                let schema = self.schema.clone();
                let live_snapshot = live.clone();

                let fetched = self.pool.runtime().block_on(async move {
                    let mut client = inner.get().await.map_err(|_| StoreError::Busy)?;
                    let tx = begin_read_tx(&mut client, &tx_access, true).await?;
                    let head = check_readable_head(&tx, &schema).await?;
                    if !head.live_epochs.iter().all(|e| live_snapshot.contains(e)) {
                        tx.commit()
                            .await
                            .map_err(|e| StoreError::Io(e.to_string()))?;
                        return Ok(Err(head.live_epochs));
                    }
                    let s = schema.as_str();
                    let rows = tx
                        .query(
                            &format!(
                                "SELECT id_lookup, rev, epoch, collection, doc_type, status, sensitivity, \
                                        flags, padded_size, updated_at, trace_id, access, wrapped_key, \
                                        sealed_meta, sealed_mirror \
                                 FROM {s}.documents"
                            ),
                            &[],
                        )
                        .await
                        .map_err(|e| StoreError::Io(e.to_string()))?;
                    tx.commit()
                        .await
                        .map_err(|e| StoreError::Io(e.to_string()))?;
                    Ok(Ok(rows))
                })?;
                match fetched {
                    Ok(rows) => break (keys, rows),
                    Err(newer_live) if attempt < 4 => {
                        live = newer_live;
                        attempt += 1;
                    }
                    Err(_) => return Err(StoreError::Busy),
                }
            }
        };
        let space_id = self.space_id.clone();

        let mut items = Vec::new();
        for row in rows {
            let obs_lookup: Vec<u8> = row.get(0);
            let rev_i64: i64 = row.get(1);
            let ep = u64::try_from(row.get::<_, i64>(2)).unwrap();
            let collection: String = row.get(3);
            let doc_type: String = row.get(4);
            let status: String = row.get(5);
            let sensitivity: String = row.get(6);
            let flags: i32 = row.get(7);
            let padded_size: i64 = row.get(8);
            let updated_at: i64 = row.get(9);
            let trace_id: Option<String> = row.get(10);
            let access: Vec<Vec<u8>> = row.get(11);
            let wrapped_key: Vec<u8> = row.get(12);
            let sealed_meta: Vec<u8> = row.get(13);
            let sealed_mirror: Vec<u8> = row.get(14);

            let (ek, lk) = keys
                .get(&ep)
                .ok_or(StoreError::EpochMissing { epoch: ep })?;
            let dk = unwrap_data_key(ek, &space_id, ep, "documents", &obs_lookup, &wrapped_key)?;
            let (mirror, _): (DocumentMirror, _) =
                open_mirror(&dk, &space_id, "documents", AAD_VERSION_V2, &sealed_mirror)?;
            mirror.verify(
                lk,
                &DocumentRowColumns {
                    id_lookup: &obs_lookup,
                    rev: rev_i64,
                    collection: &collection,
                    doc_type: &doc_type,
                    status: &status,
                    sensitivity: &sensitivity,
                    flags,
                    padded_size,
                    updated_at,
                    trace_id: trace_id.as_deref(),
                    access: &access,
                },
            )?;
            let rev = u64::try_from(rev_i64).unwrap();
            let meta_bytes = open_value(
                &dk,
                &ValueAad {
                    space_id: &space_id,
                    table: "documents",
                    row_id: &mirror.id,
                    rev,
                    column: "sealed_meta",
                },
                &sealed_meta,
                PaddingBucket::Content,
            )?;
            let stored: StoredDocMeta = serde_json::from_slice(&meta_bytes)
                .map_err(|e| StoreError::Corrupt(e.to_string()))?;
            items.push(stored.meta);
        }
        // Host-side UTF-8 byte ordering (section 4.6).
        items.sort_by(|a, b| a.id.as_bytes().cmp(b.id.as_bytes()));
        if let Some(after) = &query.after {
            items.retain(|m| m.id.as_bytes() > after.as_bytes());
        }
        let lim = query.limit as usize;
        let next = if items.len() > lim {
            items.truncate(lim);
            items.last().map(|m| m.id.clone())
        } else {
            None
        };
        Ok(Page { items, next })
    }

    fn changes(
        &self,
        after: Rev,
        limit: u32,
        reader: &ReaderFilter,
        _trace: Option<&str>,
    ) -> Result<Vec<Change>, StoreError> {
        umbel_store::blocking::check()?;
        let mut live = read_live_epochs(&self.pool, &self.schema)?;
        let after_i64 = i64::try_from(after).unwrap();
        let lim_i64 = i64::from(limit);
        let (keys, rows) = {
            let mut attempt = 0u8;
            loop {
                let keys = self.preload_live(&live)?;
                let tx_access = reader_tx_access(
                    &self.keyring,
                    &self.backend_id,
                    &self.schema,
                    &self.space_id,
                    &live,
                    reader,
                )?;
                let inner = self.pool.inner().clone();
                let schema = self.schema.clone();
                let live_snapshot = live.clone();

                let fetched = self.pool.runtime().block_on(async move {
                    let mut client = inner.get().await.map_err(|_| StoreError::Busy)?;
                    let tx = begin_read_tx(&mut client, &tx_access, true).await?;
                    let head = check_readable_head(&tx, &schema).await?;
                    if !head.live_epochs.iter().all(|e| live_snapshot.contains(e)) {
                        tx.commit()
                            .await
                            .map_err(|e| StoreError::Io(e.to_string()))?;
                        return Ok(Err(head.live_epochs));
                    }
                    let s = schema.as_str();
                    let rows = tx
                        .query(
                            &format!(
                                "SELECT rev, kind, epoch, target_lookup, trace_id, at, access, \
                                        wrapped_key, sealed_meta, sealed_mirror \
                                 FROM {s}.changes WHERE rev > $1 ORDER BY rev ASC LIMIT $2"
                            ),
                            &[&after_i64, &lim_i64],
                        )
                        .await
                        .map_err(|e| StoreError::Io(e.to_string()))?;
                    tx.commit()
                        .await
                        .map_err(|e| StoreError::Io(e.to_string()))?;
                    Ok(Ok(rows))
                })?;
                match fetched {
                    Ok(rows) => break (keys, rows),
                    Err(newer_live) if attempt < 4 => {
                        live = newer_live;
                        attempt += 1;
                    }
                    Err(_) => return Err(StoreError::Busy),
                }
            }
        };
        let space_id = self.space_id.clone();

        let mut out = Vec::new();
        for row in rows {
            let rev_i64: i64 = row.get(0);
            let kind: String = row.get(1);
            let ep = u64::try_from(row.get::<_, i64>(2)).unwrap();
            let target_lookup: Vec<u8> = row.get(3);
            let trace_id: Option<String> = row.get(4);
            let at: i64 = row.get(5);
            let access: Vec<Vec<u8>> = row.get(6);
            let wrapped_key: Vec<u8> = row.get(7);
            let sealed_meta: Vec<u8> = row.get(8);
            let sealed_mirror: Vec<u8> = row.get(9);

            let (ek, lk) = keys
                .get(&ep)
                .ok_or(StoreError::EpochMissing { epoch: ep })?;
            let pk = rev_i64.to_be_bytes();
            let dk = unwrap_data_key(ek, &space_id, ep, "changes", &pk, &wrapped_key)?;
            let (mirror, _): (ChangeMirror, _) =
                open_mirror(&dk, &space_id, "changes", AAD_VERSION_V2, &sealed_mirror)?;
            mirror.verify(
                lk,
                &ChangeRowColumns {
                    rev: rev_i64,
                    kind: &kind,
                    target_lookup: &target_lookup,
                    trace_id: trace_id.as_deref(),
                    at,
                    access: &access,
                },
            )?;
            let rev = u64::try_from(rev_i64).unwrap();
            let meta_bytes = open_value(
                &dk,
                &ValueAad {
                    space_id: &space_id,
                    table: "changes",
                    row_id: &mirror.target,
                    rev,
                    column: "sealed_meta",
                },
                &sealed_meta,
                PaddingBucket::Content,
            )?;
            let ch: Change = serde_json::from_slice(&meta_bytes)
                .map_err(|e| StoreError::Corrupt(e.to_string()))?;
            out.push(ch);
        }
        Ok(out)
    }

    fn head(&self) -> Result<Rev, StoreError> {
        umbel_store::blocking::check()?;
        let inner = self.pool.inner().clone();
        let schema = self.schema.clone();
        self.pool.runtime().block_on(async move {
            let mut client = inner.get().await.map_err(|_| StoreError::Busy)?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let head = check_readable_head(&tx, &schema).await?;
            tx.commit()
                .await
                .map_err(|e| StoreError::Io(e.to_string()))?;
            Ok(head.doc_rev)
        })
    }

    fn put_record(
        &self,
        ns: &str,
        kind: &str,
        id: &str,
        body: Value,
        envelope: Envelope,
        _expect: Expect,
    ) -> Result<RecordMeta, StoreError> {
        umbel_store::blocking::check()?;
        let live = read_live_epochs(&self.pool, &self.schema)?;
        let cur_ep = live.iter().copied().max().unwrap_or(1);
        let ek = self
            .keyring
            .epoch_key(&self.backend_id, self.schema.as_str(), cur_ep)?;
        let lk = derive_space_lookup_key(&ek, &self.space_id, cur_ep);

        let canonical = canonical_json(&body);
        let content_hash = ContentHash::of(canonical.as_bytes());
        let access_plain = canonical_access_tokens(&envelope.access);
        let trace_id = envelope.trace_id.clone();

        let inner = self.pool.inner().clone();
        let schema = self.schema.clone();
        let space_id = self.space_id.clone();
        let ns_o = ns.to_owned();
        let kind_o = kind.to_owned();
        let id_o = id.to_owned();
        let hash_c = content_hash.clone();

        let rev = self.pool.runtime().block_on(async move {
            let mut client = inner.get().await.map_err(|_| StoreError::Busy)?;
            let (tx, _) = begin_space_write_tx(&mut client, &schema, TxMode::Derivation).await?;
            let (rev, _) = next_doc_rev(&tx, &schema).await?;
            let rev_i64 = i64::try_from(rev).unwrap();
            let ep_i64 = i64::try_from(cur_ep).unwrap();

            let dk = DataKey::generate()?;
            let id_lookup = lookup_value(&lk, LookupDomain::RecordId, id_o.as_bytes());
            let access_l = access_lookups(&lk, &access_plain);
            let pk = composite_row_pk(&[ns_o.as_bytes(), kind_o.as_bytes(), &id_lookup]);
            let wrapped_key = wrap_data_key(&ek, &space_id, cur_ep, "records", &pk, &dk)?;
            let sealed_id = seal_value(
                &dk,
                &ValueAad {
                    space_id: &space_id,
                    table: "records",
                    row_id: &id_o,
                    rev,
                    column: "sealed_id",
                },
                id_o.as_bytes(),
                PaddingBucket::Identifier,
            )?;
            let sealed_body = seal_value(
                &dk,
                &ValueAad {
                    space_id: &space_id,
                    table: "records",
                    row_id: &id_o,
                    rev,
                    column: "sealed_body",
                },
                canonical.as_bytes(),
                PaddingBucket::Content,
            )?;
            let meta_bytes = serde_json::to_vec(&StoredRecordMeta {
                content_hash: hash_c.clone(),
                envelope: envelope.clone(),
            })
            .unwrap();
            let sealed_meta = seal_value(
                &dk,
                &ValueAad {
                    space_id: &space_id,
                    table: "records",
                    row_id: &id_o,
                    rev,
                    column: "sealed_meta",
                },
                &meta_bytes,
                PaddingBucket::Content,
            )?;
            let mirror = RecordMirror {
                ns: ns_o.clone(),
                kind: kind_o.clone(),
                id: id_o.clone(),
                rev: rev_i64,
                updated_at: 1_795_946_400_000,
                trace_id: trace_id.clone(),
                access: access_plain.clone(),
            };
            let (sealed_mirror, _) =
                seal_mirror(&dk, &space_id, "records", AAD_VERSION_V2, &mirror)?;
            let s = schema.as_str();
            tx.execute(
                &format!(
                    "INSERT INTO {s}.records \
                     (ns, kind, id_lookup, rev, epoch, updated_at, trace_id, access, \
                      wrapped_key, sealed_id, sealed_body, sealed_meta, sealed_mirror) \
                     VALUES ($1,$2,$3,$4,$5,1795946400000,$6,$7,$8,$9,$10,$11,$12)"
                ),
                &[
                    &ns_o,
                    &kind_o,
                    &id_lookup,
                    &rev_i64,
                    &ep_i64,
                    &trace_id,
                    &access_l,
                    &wrapped_key,
                    &sealed_id,
                    &sealed_body,
                    &sealed_meta,
                    &sealed_mirror,
                ],
            )
            .await
            .map_err(|e| StoreError::Io(e.to_string()))?;

            // Matching change row.
            let target_str = format!("{ns_o}/{kind_o}/{id_o}");
            let ch_dk = DataKey::generate()?;
            let ch_pk = rev_i64.to_be_bytes();
            let ch_target = lookup_value(&lk, LookupDomain::ChangeTarget, target_str.as_bytes());
            let ch_wrapped = wrap_data_key(&ek, &space_id, cur_ep, "changes", &ch_pk, &ch_dk)?;
            let ch_sealed_target = seal_value(
                &ch_dk,
                &ValueAad {
                    space_id: &space_id,
                    table: "changes",
                    row_id: &target_str,
                    rev,
                    column: "sealed_target",
                },
                target_str.as_bytes(),
                PaddingBucket::Identifier,
            )?;
            let change_obj = Change {
                rev,
                kind: ChangeKind::Record,
                target: target_str.clone(),
                content_hash: Some(hash_c.as_str().to_owned()),
                trace_id: trace_id.clone(),
                principal: None,
                at: envelope.observed_at.clone(),
            };
            let ch_meta_bytes = serde_json::to_vec(&change_obj).unwrap();
            let ch_sealed_meta = seal_value(
                &ch_dk,
                &ValueAad {
                    space_id: &space_id,
                    table: "changes",
                    row_id: &target_str,
                    rev,
                    column: "sealed_meta",
                },
                &ch_meta_bytes,
                PaddingBucket::Content,
            )?;
            let ch_mirror = ChangeMirror {
                rev: rev_i64,
                kind: "record".to_owned(),
                target: target_str,
                trace_id: trace_id.clone(),
                at: 1_795_946_400_000,
                access: access_plain,
            };
            let (ch_sealed_mirror, _) =
                seal_mirror(&ch_dk, &space_id, "changes", AAD_VERSION_V2, &ch_mirror)?;
            tx.execute(
                &format!(
                    "INSERT INTO {s}.changes \
                     (rev, kind, epoch, target_lookup, trace_id, at, access, \
                      wrapped_key, sealed_target, sealed_meta, sealed_mirror) \
                     VALUES ($1,'record',$2,$3,$4,1795946400000,$5,$6,$7,$8,$9)"
                ),
                &[
                    &rev_i64,
                    &ep_i64,
                    &ch_target,
                    &trace_id,
                    &access_l,
                    &ch_wrapped,
                    &ch_sealed_target,
                    &ch_sealed_meta,
                    &ch_sealed_mirror,
                ],
            )
            .await
            .map_err(|e| StoreError::Io(e.to_string()))?;

            tx.commit()
                .await
                .map_err(|e| StoreError::Io(e.to_string()))?;
            Ok(rev)
        })?;
        Ok(RecordMeta {
            ns: ns.to_owned(),
            kind: kind.to_owned(),
            id: id.to_owned(),
            rev,
            content_hash,
        })
    }

    fn get_record(
        &self,
        _ns: &str,
        _kind: &str,
        _id: &str,
        _reader: &ReaderFilter,
    ) -> Result<Option<Record>, StoreError> {
        unsupported_step4c()
    }

    fn list_records(
        &self,
        ns: &str,
        kind: &str,
        after: Option<&str>,
        limit: u32,
        reader: &ReaderFilter,
    ) -> Result<Page<Record>, StoreError> {
        umbel_store::blocking::check()?;
        let mut live = read_live_epochs(&self.pool, &self.schema)?;
        let (keys, rows) = {
            let mut attempt = 0u8;
            loop {
                let keys = self.preload_live(&live)?;
                let tx_access = reader_tx_access(
                    &self.keyring,
                    &self.backend_id,
                    &self.schema,
                    &self.space_id,
                    &live,
                    reader,
                )?;
                let inner = self.pool.inner().clone();
                let schema = self.schema.clone();
                let live_snapshot = live.clone();
                let ns_o = ns.to_owned();
                let kind_o = kind.to_owned();

                let fetched = self.pool.runtime().block_on(async move {
                    let mut client = inner.get().await.map_err(|_| StoreError::Busy)?;
                    let tx = begin_read_tx(&mut client, &tx_access, true).await?;
                    let head = check_readable_head(&tx, &schema).await?;
                    if !head.live_epochs.iter().all(|e| live_snapshot.contains(e)) {
                        tx.commit()
                            .await
                            .map_err(|e| StoreError::Io(e.to_string()))?;
                        return Ok(Err(head.live_epochs));
                    }
                    let s = schema.as_str();
                    let rows = tx
                        .query(
                            &format!(
                                "SELECT id_lookup, rev, epoch, updated_at, trace_id, access, \
                                        wrapped_key, sealed_body, sealed_meta, sealed_mirror \
                                 FROM {s}.records WHERE ns = $1 AND kind = $2"
                            ),
                            &[&ns_o, &kind_o],
                        )
                        .await
                        .map_err(|e| StoreError::Io(e.to_string()))?;
                    tx.commit()
                        .await
                        .map_err(|e| StoreError::Io(e.to_string()))?;
                    Ok(Ok(rows))
                })?;
                match fetched {
                    Ok(rows) => break (keys, rows),
                    Err(newer_live) if attempt < 4 => {
                        live = newer_live;
                        attempt += 1;
                    }
                    Err(_) => return Err(StoreError::Busy),
                }
            }
        };
        let space_id = self.space_id.clone();

        let mut items = Vec::new();
        for row in rows {
            let obs_lookup: Vec<u8> = row.get(0);
            let rev_i64: i64 = row.get(1);
            let ep = u64::try_from(row.get::<_, i64>(2)).unwrap();
            let updated_at: i64 = row.get(3);
            let trace_id: Option<String> = row.get(4);
            let access: Vec<Vec<u8>> = row.get(5);
            let wrapped_key: Vec<u8> = row.get(6);
            let sealed_body: Vec<u8> = row.get(7);
            let sealed_meta: Vec<u8> = row.get(8);
            let sealed_mirror: Vec<u8> = row.get(9);

            let (ek, lk) = keys
                .get(&ep)
                .ok_or(StoreError::EpochMissing { epoch: ep })?;
            let pk = composite_row_pk(&[ns.as_bytes(), kind.as_bytes(), &obs_lookup]);
            let dk = unwrap_data_key(ek, &space_id, ep, "records", &pk, &wrapped_key)?;
            let (mirror, _): (RecordMirror, _) =
                open_mirror(&dk, &space_id, "records", AAD_VERSION_V2, &sealed_mirror)?;
            mirror.verify(
                lk,
                &RecordRowColumns {
                    ns,
                    kind,
                    id_lookup: &obs_lookup,
                    rev: rev_i64,
                    updated_at,
                    trace_id: trace_id.as_deref(),
                    access: &access,
                },
            )?;
            let rev = u64::try_from(rev_i64).unwrap();
            let body_bytes = open_value(
                &dk,
                &ValueAad {
                    space_id: &space_id,
                    table: "records",
                    row_id: &mirror.id,
                    rev,
                    column: "sealed_body",
                },
                &sealed_body,
                PaddingBucket::Content,
            )?;
            let meta_bytes = open_value(
                &dk,
                &ValueAad {
                    space_id: &space_id,
                    table: "records",
                    row_id: &mirror.id,
                    rev,
                    column: "sealed_meta",
                },
                &sealed_meta,
                PaddingBucket::Content,
            )?;
            let body: Value = serde_json::from_slice(&body_bytes)
                .map_err(|e| StoreError::Corrupt(e.to_string()))?;
            let meta: StoredRecordMeta = serde_json::from_slice(&meta_bytes)
                .map_err(|e| StoreError::Corrupt(e.to_string()))?;
            items.push(Record {
                ns: ns.to_owned(),
                kind: kind.to_owned(),
                id: mirror.id,
                rev,
                content_hash: meta.content_hash,
                body,
                envelope: meta.envelope,
            });
        }
        items.sort_by(|a, b| a.id.as_bytes().cmp(b.id.as_bytes()));
        if let Some(a) = after {
            items.retain(|r| r.id.as_bytes() > a.as_bytes());
        }
        let lim = limit as usize;
        let next = if items.len() > lim {
            items.truncate(lim);
            items.last().map(|r| r.id.clone())
        } else {
            None
        };
        Ok(Page { items, next })
    }

    fn forget_record_history(&self, _ns: &str, _kind: &str, _id: &str) -> Result<u64, StoreError> {
        unsupported_step4c()
    }
    fn put_declared_record(
        &self,
        _ns: &str,
        _decl: &RecordDecl,
        _id: &str,
        _body: Value,
        _envelope: Envelope,
        _expect: Expect,
        _lane: LaneWrite,
        _writer: &ReaderFilter,
    ) -> Result<DeclaredPut, StoreError> {
        unsupported_step4c()
    }
    fn put_record_vector(
        &self,
        _ns: &str,
        _decl: &RecordDecl,
        _id: &str,
        _digest: &[u8; 32],
        _model: &ModelId,
        _vector: Vec<f32>,
    ) -> Result<bool, StoreError> {
        unsupported_step4c()
    }
    fn read_record(
        &self,
        _ns: &str,
        _decl: &RecordDecl,
        _id: &str,
        _view: &StandingView,
        _reader: &ReaderFilter,
    ) -> Result<Option<LaneRecord>, StoreError> {
        unsupported_step4c()
    }
    fn find_records(
        &self,
        _ns: &str,
        _decl: &RecordDecl,
        _query: &RecordFind,
        _view: &StandingView,
        _reader: &ReaderFilter,
    ) -> Result<FindPage, StoreError> {
        unsupported_step4c()
    }
    fn match_records(
        &self,
        _ns: &str,
        _decl: &RecordDecl,
        _query: &RecordMatch,
        _vectors: Option<&MatchVectors>,
        _view: &StandingView,
        _reader: &ReaderFilter,
    ) -> Result<MatchPage, StoreError> {
        unsupported_step4c()
    }
    fn decide_record(
        &self,
        _ns: &str,
        _decl: &RecordDecl,
        _id: &str,
        _decision: RecordDecision,
        _view: &StandingView,
        _reader: &ReaderFilter,
    ) -> Result<Decided, StoreError> {
        unsupported_step4c()
    }
    fn mark_document_own(
        &self,
        _mark: OwnMark,
        _reader: &ReaderFilter,
    ) -> Result<Marked, StoreError> {
        unsupported_step4c()
    }
    fn unmark_document_own(
        &self,
        _doc: &str,
        _at: &str,
        _trace_id: Option<&str>,
        _reader: &ReaderFilter,
    ) -> Result<Rev, StoreError> {
        unsupported_step4c()
    }
    fn document_own(
        &self,
        _doc: &str,
        _view: &StandingView,
        _reader: &ReaderFilter,
    ) -> Result<Option<OwnInfo>, StoreError> {
        unsupported_step4c()
    }
    fn reindex_records(
        &self,
        _ns: &str,
        _decl: &RecordDecl,
        _scan: &dyn Fn(&str) -> Vec<MemoryFlag>,
        _embedder: Option<&dyn Embedder>,
        _vectors_only: bool,
    ) -> Result<ReindexReport, StoreError> {
        unsupported_step4c()
    }
    fn lane_status(&self, _ns: &str, _decl: &RecordDecl) -> Result<LaneStatus, StoreError> {
        unsupported_step4c()
    }
}
