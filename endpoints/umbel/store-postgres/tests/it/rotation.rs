//! Conformance `rotation` group (#3513, phase 6 sections 3.3 and 4.7) against real PostgreSQL
//! (separate content and keyring clusters), SoftHSM (`Pkcs11KeyService`), `Hooks::begin_epoch`,
//! `Hooks::sealed_under`, and the multi-process `SIGKILL` `rotate_child`!
//!
//! Also exercises rotation across `index_atomic`, `index_files` + `index_chunks` (FK move),
//! `memory_*` tables, `RotationLease` contention (`StoreError::Busy`), and `EpochInUse` on
//! `memory_records` and `memory_erasure_outbox`.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

use umbel_store::admin::{
    CheckReport, FreezeMark, KeyAdmin, RetiredMark, SpaceShow, SpaceSnapshot, StoreAdmin,
};
use umbel_store::archive::{ArchiveItem, SpaceDigests};
use umbel_store::conformance::{
    BeginEpoch, ENV_WRITER, Hooks, SealedRow, SealedUnder, Stores, run_child, run_groups,
};
use umbel_store::{
    Direction, DocumentStore, Edge, EdgeKey, GraphBatch, GraphStore, Node, ReaderFilter, Rev,
    StoreError, Subgraph,
};
use umbel_store_postgres::{
    AAD_VERSION_V2, DataKey, GraphEdgeMirror, GraphNodeMirror, IndexAtomicMirror, IndexFileMirror,
    Keyring, KeyringBackend, LookupDomain, MemoryChangeMirror, MemoryEraseRequestMirror,
    MemoryErasureOutboxMirror, MemoryKeyMirror, MemoryMarkerMirror, MemoryPartitionMirror,
    PaddingBucket, PgAdminConnection, PgKeyAdmin, PgPool, PostgresKeyring, RotationLease,
    SchemaName, TestKeyService, TxAccess, TxMode, ValueAad, access_lookups, begin_read_tx,
    begin_space_write_tx, begin_write_tx, canonical_access_tokens, composite_row_pk,
    derive_space_lookup_key, lookup_value, migrate_keyring, migrate_meta, migrate_space,
    open_mirror, open_value, partition_id_lookup, seal_mirror, seal_value, unwrap_data_key,
    wrap_data_key,
};
use umbel_testkit_pg::PgCluster;

use crate::rotation_docs::{
    ClusterRef, LIVE_ENV, LiveEnv, PgRotationDocStore, SPACE_META_FILE, SpaceDescriptor,
    open_from_descriptor, read_descriptor, read_live_epochs, reader_tx_access, unsupported_step4c,
    write_secret_file,
};
use crate::support::{
    ENV_SOFTHSM_LABEL, ENV_SOFTHSM_MODULE, ENV_SOFTHSM_PIN_FILE, admin_tcp_config,
    open_runtime_and_admin, run_with_isolated_softhsm, runtime_tcp_config, test_schema,
};

/// Minimal test-only sealed PostgreSQL `GraphStore` for the conformance `rotation` group.
struct PgRotationGraphStore {
    docs: Arc<PgRotationDocStore>,
}

impl GraphStore for PgRotationGraphStore {
    fn apply(&self, batch: GraphBatch, applied: Rev) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        // Resolve each origin document's canonical access set under Derivation mode.
        let mut doc_access: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for (origin, _) in &batch.entries {
            if let Some(d) = self
                .docs
                .get_document(origin, &ReaderFilter::derivation())?
            {
                doc_access.insert(origin.clone(), canonical_access_tokens(d.access.tokens()));
            }
        }
        let live = read_live_epochs(&self.docs.pool, &self.docs.schema)?;
        let cur_ep = live.iter().copied().max().unwrap_or(1);
        let ek = self.docs.keyring.epoch_key(
            &self.docs.backend_id,
            self.docs.schema.as_str(),
            cur_ep,
        )?;
        let lk = derive_space_lookup_key(&ek, &self.docs.space_id, cur_ep);

        let inner = self.docs.pool.inner().clone();
        let schema = self.docs.schema.clone();
        let space_id = self.docs.space_id.clone();
        let applied_i64 = i64::try_from(applied).unwrap();

        self.docs.pool.runtime().block_on(async move {
            let mut client = inner.get().await.map_err(|_| StoreError::Busy)?;
            let (tx, _) = begin_space_write_tx(&mut client, &schema, TxMode::Derivation).await?;
            let s = schema.as_str();
            let ep_i64 = i64::try_from(cur_ep).unwrap();

            for (origin, contrib) in batch.entries {
                let Some(doc_graph) = contrib else {
                    continue;
                };
                let acc_plain = doc_access
                    .get(&origin)
                    .cloned()
                    .unwrap_or_else(|| vec!["space".to_owned()]);
                let acc_l = access_lookups(&lk, &acc_plain);
                let origin_l = lookup_value(&lk, LookupDomain::GraphOrigin, origin.as_bytes());

                for node in doc_graph.nodes {
                    let dk = DataKey::generate()?;
                    let node_l = lookup_value(&lk, LookupDomain::GraphNode, node.id.as_bytes());
                    let pk = composite_row_pk(&[&origin_l, &node_l]);
                    let wk = wrap_data_key(&ek, &space_id, cur_ep, "graph_nodes", &pk, &dk)?;
                    let s_orig = seal_value(
                        &dk,
                        &ValueAad {
                            space_id: &space_id,
                            table: "graph_nodes",
                            row_id: &node.id,
                            rev: 0,
                            column: "sealed_origin",
                        },
                        origin.as_bytes(),
                        PaddingBucket::Identifier,
                    )?;
                    let s_node = seal_value(
                        &dk,
                        &ValueAad {
                            space_id: &space_id,
                            table: "graph_nodes",
                            row_id: &node.id,
                            rev: 0,
                            column: "sealed_node",
                        },
                        node.id.as_bytes(),
                        PaddingBucket::Identifier,
                    )?;
                    let s_label = seal_value(
                        &dk,
                        &ValueAad {
                            space_id: &space_id,
                            table: "graph_nodes",
                            row_id: &node.id,
                            rev: 0,
                            column: "sealed_label",
                        },
                        node.label.as_bytes(),
                        PaddingBucket::Content,
                    )?;
                    let mirror = GraphNodeMirror {
                        origin: origin.clone(),
                        node: node.id.clone(),
                        kind: node.kind.clone(),
                        access: acc_plain.clone(),
                    };
                    let (s_mirror, _) =
                        seal_mirror(&dk, &space_id, "graph_nodes", AAD_VERSION_V2, &mirror)?;
                    tx.execute(
                        &format!(
                            "INSERT INTO {s}.graph_nodes \
                             (origin_lookup, node_lookup, kind, epoch, access, wrapped_key, \
                              sealed_origin, sealed_node, sealed_label, sealed_mirror) \
                             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)"
                        ),
                        &[
                            &origin_l, &node_l, &node.kind, &ep_i64, &acc_l, &wk, &s_orig, &s_node,
                            &s_label, &s_mirror,
                        ],
                    )
                    .await
                    .map_err(|e| StoreError::Io(e.to_string()))?;
                }

                for edge in doc_graph.edges {
                    let dk = DataKey::generate()?;
                    let from_l = lookup_value(&lk, LookupDomain::GraphNode, edge.from.as_bytes());
                    let to_l = lookup_value(&lk, LookupDomain::GraphNode, edge.to.as_bytes());
                    let pk = composite_row_pk(&[&origin_l, &from_l, &to_l, edge.kind.as_bytes()]);
                    let wk = wrap_data_key(&ek, &space_id, cur_ep, "graph_edges", &pk, &dk)?;
                    let edge_bytes = serde_json::to_vec(&edge).unwrap();
                    let s_edge = seal_value(
                        &dk,
                        &ValueAad {
                            space_id: &space_id,
                            table: "graph_edges",
                            row_id: &format!("{}->{}", edge.from, edge.to),
                            rev: 0,
                            column: "sealed_edge",
                        },
                        &edge_bytes,
                        PaddingBucket::Content,
                    )?;
                    let weight_i64 = i64::try_from(edge.weight).unwrap();
                    let mirror = GraphEdgeMirror {
                        origin: origin.clone(),
                        from: edge.from.clone(),
                        to: edge.to.clone(),
                        kind: edge.kind.clone(),
                        weight: weight_i64,
                        access: acc_plain.clone(),
                    };
                    let (s_mirror, _) =
                        seal_mirror(&dk, &space_id, "graph_edges", AAD_VERSION_V2, &mirror)?;
                    tx.execute(
                        &format!(
                            "INSERT INTO {s}.graph_edges \
                             (origin_lookup, from_lookup, to_lookup, kind, weight, epoch, access, \
                              wrapped_key, sealed_edge, sealed_mirror) \
                             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)"
                        ),
                        &[
                            &origin_l,
                            &from_l,
                            &to_l,
                            &edge.kind,
                            &weight_i64,
                            &ep_i64,
                            &acc_l,
                            &wk,
                            &s_edge,
                            &s_mirror,
                        ],
                    )
                    .await
                    .map_err(|e| StoreError::Io(e.to_string()))?;
                }
            }

            tx.execute(
                &format!("UPDATE {s}.graph_applied SET rev = $1 WHERE id = 1"),
                &[&applied_i64],
            )
            .await
            .map_err(|e| StoreError::Io(e.to_string()))?;
            tx.commit()
                .await
                .map_err(|e| StoreError::Io(e.to_string()))?;
            Ok(())
        })
    }

    fn clear(&self, _applied: Rev) -> Result<(), StoreError> {
        unsupported_step4c()
    }
    fn applied(&self) -> Result<Rev, StoreError> {
        unsupported_step4c()
    }
    fn neighbors(
        &self,
        _node: &str,
        _kinds: &[String],
        _direction: Direction,
        _limit: u32,
        _reader: &ReaderFilter,
    ) -> Result<Vec<Edge>, StoreError> {
        unsupported_step4c()
    }
    fn nodes(&self, _ids: &[String], _reader: &ReaderFilter) -> Result<Vec<Node>, StoreError> {
        unsupported_step4c()
    }
    fn edges_of_kind(
        &self,
        _kind: &str,
        _limit: u32,
        _after: Option<&EdgeKey>,
        _reader: &ReaderFilter,
    ) -> Result<Vec<Edge>, StoreError> {
        unsupported_step4c()
    }

    fn subgraph(&self, reader: &ReaderFilter) -> Result<Subgraph, StoreError> {
        umbel_store::blocking::check()?;
        let live = read_live_epochs(&self.docs.pool, &self.docs.schema)?;
        let keys = self.docs.preload_live(&live)?;
        let tx_access = reader_tx_access(
            &self.docs.keyring,
            &self.docs.backend_id,
            &self.docs.schema,
            &self.docs.space_id,
            &live,
            reader,
        )?;
        let inner = self.docs.pool.inner().clone();
        let s = self.docs.schema.as_str().to_owned();
        let space_id = self.docs.space_id.clone();

        let (node_rows, edge_rows) = self.docs.pool.runtime().block_on(async move {
            let mut client = inner.get().await.map_err(|_| StoreError::Busy)?;
            let tx = begin_read_tx(&mut client, &tx_access, true).await?;
            let nr = tx
                .query(
                    &format!(
                        "SELECT origin_lookup, node_lookup, kind, epoch, access, wrapped_key, \
                                sealed_label, sealed_mirror \
                         FROM {s}.graph_nodes"
                    ),
                    &[],
                )
                .await
                .map_err(|e| StoreError::Io(e.to_string()))?;
            let er = tx
                .query(
                    &format!(
                        "SELECT origin_lookup, from_lookup, to_lookup, kind, weight, epoch, \
                                access, wrapped_key, sealed_edge, sealed_mirror \
                         FROM {s}.graph_edges"
                    ),
                    &[],
                )
                .await
                .map_err(|e| StoreError::Io(e.to_string()))?;
            tx.commit()
                .await
                .map_err(|e| StoreError::Io(e.to_string()))?;
            Ok((nr, er))
        })?;

        let mut nodes_by_id: BTreeMap<String, Node> = BTreeMap::new();
        for row in node_rows {
            let origin_l: Vec<u8> = row.get(0);
            let node_l: Vec<u8> = row.get(1);
            let kind: String = row.get(2);
            let ep = u64::try_from(row.get::<_, i64>(3)).unwrap();
            let access: Vec<Vec<u8>> = row.get(4);
            let wk: Vec<u8> = row.get(5);
            let s_label: Vec<u8> = row.get(6);
            let s_mirror: Vec<u8> = row.get(7);

            let (ek, lk) = keys
                .get(&ep)
                .ok_or(StoreError::EpochMissing { epoch: ep })?;
            let pk = composite_row_pk(&[&origin_l, &node_l]);
            let dk = unwrap_data_key(ek, &space_id, ep, "graph_nodes", &pk, &wk)?;
            let (mirror, _): (GraphNodeMirror, _) =
                open_mirror(&dk, &space_id, "graph_nodes", AAD_VERSION_V2, &s_mirror)?;
            mirror.verify(lk, &origin_l, &node_l, &kind, &access)?;
            let label = String::from_utf8(open_value(
                &dk,
                &ValueAad {
                    space_id: &space_id,
                    table: "graph_nodes",
                    row_id: &mirror.node,
                    rev: 0,
                    column: "sealed_label",
                },
                &s_label,
                PaddingBucket::Content,
            )?)
            .map_err(|_| StoreError::Corrupt("non-utf8 label".to_owned()))?;
            nodes_by_id.entry(mirror.node.clone()).or_insert(Node {
                id: mirror.node,
                kind: mirror.kind,
                label,
            });
        }

        let mut edges_by_key: BTreeMap<(String, String, String), Edge> = BTreeMap::new();
        for row in edge_rows {
            let origin_l: Vec<u8> = row.get(0);
            let from_l: Vec<u8> = row.get(1);
            let to_l: Vec<u8> = row.get(2);
            let kind: String = row.get(3);
            let weight: i64 = row.get(4);
            let ep = u64::try_from(row.get::<_, i64>(5)).unwrap();
            let access: Vec<Vec<u8>> = row.get(6);
            let wk: Vec<u8> = row.get(7);
            let s_edge: Vec<u8> = row.get(8);
            let s_mirror: Vec<u8> = row.get(9);

            let (ek, lk) = keys
                .get(&ep)
                .ok_or(StoreError::EpochMissing { epoch: ep })?;
            let pk = composite_row_pk(&[&origin_l, &from_l, &to_l, kind.as_bytes()]);
            let dk = unwrap_data_key(ek, &space_id, ep, "graph_edges", &pk, &wk)?;
            let (mirror, _): (GraphEdgeMirror, _) =
                open_mirror(&dk, &space_id, "graph_edges", AAD_VERSION_V2, &s_mirror)?;
            mirror.verify(lk, &origin_l, &from_l, &to_l, &kind, weight, &access)?;
            let edge_bytes = open_value(
                &dk,
                &ValueAad {
                    space_id: &space_id,
                    table: "graph_edges",
                    row_id: &format!("{}->{}", mirror.from, mirror.to),
                    rev: 0,
                    column: "sealed_edge",
                },
                &s_edge,
                PaddingBucket::Content,
            )?;
            let edge: Edge = serde_json::from_slice(&edge_bytes)
                .map_err(|e| StoreError::Corrupt(e.to_string()))?;
            let key = (edge.from.clone(), edge.to.clone(), edge.kind.clone());
            edges_by_key
                .entry(key)
                .and_modify(|e| e.weight = e.weight.saturating_add(edge.weight))
                .or_insert(edge);
        }

        Ok(Subgraph {
            nodes: nodes_by_id.into_values().collect(),
            edges: edges_by_key.into_values().collect(),
        })
    }
}

struct PgRotationAdmin {
    key_admin: PgKeyAdmin,
}

impl StoreAdmin for PgRotationAdmin {
    fn show(&self, _reader: &ReaderFilter, _include_totals: bool) -> Result<SpaceShow, StoreError> {
        unsupported_step4c()
    }
    fn check(&self) -> Result<CheckReport, StoreError> {
        unsupported_step4c()
    }
    fn digest(&self) -> Result<SpaceDigests, StoreError> {
        unsupported_step4c()
    }
    fn snapshot(&self) -> Result<Box<dyn SpaceSnapshot>, StoreError> {
        unsupported_step4c()
    }
    fn freeze(&self, _mark: FreezeMark) -> Result<(), StoreError> {
        unsupported_step4c()
    }
    fn thaw(&self) -> Result<(), StoreError> {
        unsupported_step4c()
    }
    fn export(
        &self,
        _sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
    ) -> Result<(), StoreError> {
        unsupported_step4c()
    }
    fn import(
        &self,
        _items: &mut dyn Iterator<Item = Result<ArchiveItem, StoreError>>,
    ) -> Result<(), StoreError> {
        unsupported_step4c()
    }
    fn retire(&self, _mark: RetiredMark) -> Result<(), StoreError> {
        unsupported_step4c()
    }
    fn retire_resume(&self) -> Result<bool, StoreError> {
        unsupported_step4c()
    }
    fn keys(&self) -> Result<Box<dyn KeyAdmin>, StoreError> {
        Ok(Box::new(self.key_admin.clone()))
    }
}

fn pg_begin_epoch(dir: &Path, _space: &str) -> Result<(), StoreError> {
    let desc = read_descriptor(dir)?;
    let (_pool, _kr, key_admin, _schema) = open_from_descriptor(&desc)?;
    let _ = key_admin.begin_epoch_now()?;
    Ok(())
}

fn pg_sealed_under(dir: &Path, _space: &str, row: SealedRow<'_>) -> Result<u64, StoreError> {
    let SealedRow::Document(doc_id) = row else {
        return Err(StoreError::invalid(
            "step 4b rotation harness covers document rows",
        ));
    };
    let desc = read_descriptor(dir)?;
    let (pool, keyring, _key_admin, schema) = open_from_descriptor(&desc)?;
    let mut live = read_live_epochs(&pool, &schema)?;
    for _attempt in 0..4 {
        let mut lookups = Vec::with_capacity(live.len());
        for &ep in &live {
            let lk = keyring.lookup_key(&desc.backend_id, schema.as_str(), &desc.space_id, ep)?;
            lookups.push(lookup_value(&lk, LookupDomain::DocId, doc_id.as_bytes()));
        }
        let inner = pool.inner().clone();
        let schema_c = schema.clone();
        let live_c = live.clone();
        let fetched: Result<i64, Vec<u64>> = pool.runtime().block_on(async move {
            let mut client = inner.get().await.map_err(|_| StoreError::Busy)?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
            let head = umbel_store_postgres::check_readable_head(&tx, &schema_c).await?;
            if !head.live_epochs.iter().all(|e| live_c.contains(e)) {
                tx.commit()
                    .await
                    .map_err(|e| StoreError::Io(e.to_string()))?;
                return Ok(Err(head.live_epochs));
            }
            let s = schema_c.as_str();
            let r = tx
                .query_opt(
                    &format!("SELECT epoch FROM {s}.documents WHERE id_lookup = ANY($1)"),
                    &[&lookups],
                )
                .await
                .map_err(|e| StoreError::Io(e.to_string()))?
                .ok_or(StoreError::NotFound)?;
            tx.commit()
                .await
                .map_err(|e| StoreError::Io(e.to_string()))?;
            Ok(Ok(r.get(0)))
        })?;
        match fetched {
            Ok(ep_i64) => {
                return u64::try_from(ep_i64)
                    .map_err(|_| StoreError::Corrupt("negative epoch".to_owned()));
            }
            Err(newer) => live = newer,
        }
    }
    Err(StoreError::Busy)
}

fn build_stores_from_dir(dir: &Path) -> Result<Stores, StoreError> {
    let desc = read_descriptor(dir)?;
    let (pool, keyring, key_admin, schema) = open_from_descriptor(&desc)?;
    let docs = Arc::new(PgRotationDocStore {
        pool,
        keyring,
        backend_id: desc.backend_id,
        space_id: desc.space_id,
        schema,
    });
    let graph = Arc::new(PgRotationGraphStore {
        docs: Arc::clone(&docs),
    });
    let admin = Arc::new(PgRotationAdmin { key_admin });
    let begin: BeginEpoch = pg_begin_epoch;
    let sealed: SealedUnder = pg_sealed_under;
    Ok(Stores {
        documents: docs,
        graph,
        index: None,
        memory: None,
        memory_restore: None,
        lane: None,
        admin: Some(admin),
        hooks: Hooks {
            begin_epoch: Some(begin),
            sealed_under: Some(sealed),
            ..Hooks::default()
        },
    })
}

fn spawn_rotate_writer(dir: &Path) -> Command {
    let mut cmd = Command::new(std::env::current_exe().expect("current_exe"));
    cmd.args(["--exact", "rotation::writer_child", "--nocapture"])
        .env(ENV_WRITER, dir);
    cmd
}

/// Child entry point for conformance `rotation::resumed` (`SIGKILL` mid-rotation).
#[test]
fn writer_child() {
    let Some(dir) = std::env::var_os(ENV_WRITER) else {
        return;
    };
    let dir = PathBuf::from(dir);
    let stores = build_stores_from_dir(&dir).expect("open stores in writer child");
    run_child(&stores).expect("rotation writer child");
}

#[test]
fn rotation_conformance_group_against_postgres_and_softhsm() {
    run_with_isolated_softhsm(
        "rotation::rotation_conformance_group_against_postgres_and_softhsm",
        |pkcs11_svc| {
            // Keep the initial SoftHSM handle alive while clusters run; child opens by path.
            let _keep_alive = pkcs11_svc;
            let content_cluster = PgCluster::start().expect("content cluster");
            let keyring_cluster = PgCluster::start().expect("keyring cluster");
            let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
            let (_keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);

            migrate_meta(&content_admin, content_cluster.runtime().user()).expect("migrate_meta");
            migrate_keyring(&keyring_admin, keyring_cluster.runtime().user())
                .expect("migrate_keyring");

            let secrets_dir = tempfile::tempdir().expect("secrets dir");
            let content_pw = secrets_dir.path().join("content.pw");
            let keyring_pw = secrets_dir.path().join("keyring.pw");
            write_secret_file(&content_pw, content_cluster.runtime().password());
            write_secret_file(&keyring_pw, keyring_cluster.runtime().password());

            let content_ref = ClusterRef {
                host: content_cluster.host().to_owned(),
                port: content_cluster.port(),
                database: content_cluster.database().to_owned(),
                user: content_cluster.runtime().user().to_owned(),
                password_file: content_pw,
                ca_file: content_cluster.tls().ca_file().to_path_buf(),
            };
            let keyring_ref = ClusterRef {
                host: keyring_cluster.host().to_owned(),
                port: keyring_cluster.port(),
                database: keyring_cluster.database().to_owned(),
                user: keyring_cluster.runtime().user().to_owned(),
                password_file: keyring_pw,
                ca_file: keyring_cluster.tls().ca_file().to_path_buf(),
            };
            let module_path =
                PathBuf::from(std::env::var_os(ENV_SOFTHSM_MODULE).expect("module env"));
            let label = std::env::var(ENV_SOFTHSM_LABEL).expect("label env");
            let pin_file =
                PathBuf::from(std::env::var_os(ENV_SOFTHSM_PIN_FILE).expect("pin file env"));

            let admin_for_factory = PgAdminConnection::connect_with(
                admin_tcp_config(&content_cluster),
                Arc::clone(content_pool.runtime()),
            )
            .expect("content admin");

            let _ = LIVE_ENV.set(LiveEnv {
                content: content_ref,
                keyring: keyring_ref,
                content_admin: admin_for_factory,
                content_runtime_user: content_cluster.runtime().user().to_owned(),
                pkcs11_module: module_path,
                pkcs11_label: label,
                pkcs11_pin_file: pin_file,
            });

            let factory = |dir: &Path, space: &str| -> Result<Stores, StoreError> {
                let meta_path = dir.join(SPACE_META_FILE);
                if !meta_path.exists() {
                    let env = LIVE_ENV.get().expect("live env");
                    let mut rand = [0u8; 8];
                    umbel_store_postgres::fill_random(&mut rand)?;
                    let unique_space =
                        format!("{space}-{}", umbel_store_postgres::encode_hex(&rand));
                    let schema = SchemaName::for_space(&[0x51u8; 32], &unique_space);
                    migrate_space(
                        &env.content_admin,
                        &schema,
                        &env.content_runtime_user,
                        &format!("st-{unique_space}"),
                    )?;
                    let desc = SpaceDescriptor {
                        backend_id: "main".to_owned(),
                        space_id: space.to_owned(),
                        schema_name: schema.as_str().to_owned(),
                        content: env.content.clone(),
                        keyring: env.keyring.clone(),
                        pkcs11_module: env.pkcs11_module.clone(),
                        pkcs11_label: env.pkcs11_label.clone(),
                        pkcs11_pin_file: env.pkcs11_pin_file.clone(),
                    };
                    let json = serde_json::to_vec(&desc).unwrap();
                    fs::write(&meta_path, json).map_err(|e| StoreError::Io(e.to_string()))?;
                    // Initialize epoch 1 in keyring and umbel_meta.epochs.
                    let (_, _, key_admin, _) = open_from_descriptor(&desc)?;
                    key_admin.initialize_epoch()?;
                }
                build_stores_from_dir(dir)
            };

            let report = run_groups(&factory, Some(spawn_rotate_writer), &["rotation"]);
            report.assert_passed();
            assert!(
                report.skipped().is_empty(),
                "rotation group must have zero skips:\n{report}"
            );
            let group = report.group("rotation").expect("rotation group ran");
            assert_eq!(
                group.cases.len(),
                5,
                "all 5 rotation cases must run:\n{report}"
            );
        },
    );
}

#[test]
fn rotation_rewraps_index_and_memory_tables_enforces_lease_and_epoch_in_use() {
    let content_cluster = PgCluster::start().expect("content cluster");
    let keyring_cluster = PgCluster::start().expect("keyring cluster");
    let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
    let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);

    migrate_meta(&content_admin, content_cluster.runtime().user()).expect("migrate_meta");
    migrate_keyring(&keyring_admin, keyring_cluster.runtime().user()).expect("migrate_keyring");
    let schema = test_schema("beta");
    migrate_space(
        &content_admin,
        &schema,
        content_cluster.runtime().user(),
        "st-all-tables",
    )
    .expect("migrate_space");

    let ks = Arc::new(TestKeyService::new());
    let pg_kr = Arc::new(
        PostgresKeyring::open_verified(&content_pool, keyring_pool, ks).expect("open keyring"),
    );
    let keyring = Arc::new(Keyring::new(pg_kr as Arc<dyn KeyringBackend>));
    let key_admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "beta",
        schema.clone(),
        24,
    );
    key_admin.initialize_epoch().expect("init epoch 1");

    // Verify dedicated-connection RotationLease contention returns Busy.
    let lease = RotationLease::acquire(&content_pool, &schema).expect("acquire lease");
    let content_pool_2 =
        PgPool::connect_runtime(runtime_tcp_config(&content_cluster)).expect("second pool");
    assert!(matches!(
        RotationLease::try_acquire(&content_pool_2, &schema),
        Err(StoreError::Busy)
    ));
    lease.release();
    let lease2 = RotationLease::try_acquire(&content_pool_2, &schema)
        .expect("lease available after release");
    lease2.release();

    // Seed rows in index_atomic, index_files + index_chunks (with FK), memory_partitions,
    // memory_keys, memory_changes, memory_markers, memory_erase_requests, memory_erasure_outbox.
    let ek1 = keyring.epoch_key("main", schema.as_str(), 1).expect("ek1");
    let lk1 = derive_space_lookup_key(&ek1, "beta", 1);
    let s = schema.as_str();
    let acc_plain = vec!["principal:human:ada".to_owned()];
    let acc_l = access_lookups(&lk1, &acc_plain);
    let pid = partition_id_lookup(&lk1, &acc_plain);
    let rec_l = lookup_value(&lk1, LookupDomain::MemoryRecord, b"mem-1");
    let owner_l = lookup_value(&lk1, LookupDomain::Owner, b"human:ada");

    let seed_atomic = {
        let dk = DataKey::generate().unwrap();
        let nl = lookup_value(&lk1, LookupDomain::IndexFile, b"meta.json");
        let wk = wrap_data_key(&ek1, "beta", 1, "index_atomic", &nl, &dk).unwrap();
        let m = IndexAtomicMirror {
            name: "meta.json".to_owned(),
            generation: 1,
        };
        let (sm, _) = seal_mirror(&dk, "beta", "index_atomic", AAD_VERSION_V2, &m).unwrap();
        (nl, wk, sm)
    };
    let seed_idx_file = {
        let dk = DataKey::generate().unwrap();
        let nl = lookup_value(&lk1, LookupDomain::IndexFile, b"seg-01.store");
        let wk = wrap_data_key(&ek1, "beta", 1, "index_files", &nl, &dk).unwrap();
        let m = IndexFileMirror {
            name: "seg-01.store".to_owned(),
            size_bytes: 1024,
            chunk_count: 1,
            deleted_at: None,
        };
        let (sm, _) = seal_mirror(&dk, "beta", "index_files", AAD_VERSION_V2, &m).unwrap();
        (nl, wk, sm)
    };
    let seed_mpart = {
        let dk = DataKey::generate().unwrap();
        let wk = wrap_data_key(&ek1, "beta", 1, "memory_partitions", &pid, &dk).unwrap();
        let m = MemoryPartitionMirror {
            access: acc_plain.clone(),
        };
        let (sm, _) = seal_mirror(&dk, "beta", "memory_partitions", AAD_VERSION_V2, &m).unwrap();
        (wk, sm)
    };
    let seed_mkey = {
        let dk = DataKey::generate().unwrap();
        let wk = wrap_data_key(&ek1, "beta", 1, "memory_keys", &rec_l, &dk).unwrap();
        let m = MemoryKeyMirror {
            record_id: "mem-1".to_owned(),
            access: acc_plain.clone(),
        };
        let (sm, _) = seal_mirror(&dk, "beta", "memory_keys", AAD_VERSION_V2, &m).unwrap();
        (wk, sm)
    };
    let seed_mchange = {
        let dk = DataKey::generate().unwrap();
        let pk = 1i64.to_be_bytes();
        let wk = wrap_data_key(&ek1, "beta", 1, "memory_changes", &pk, &dk).unwrap();
        let m = MemoryChangeMirror {
            rev: 1,
            kind: "create".to_owned(),
            record_id: "mem-1".to_owned(),
            record_version: 1,
            owner: "human:ada".to_owned(),
            trace_id: None,
            at: 1000,
            bytes: 64,
            access: acc_plain.clone(),
        };
        let (sm, _) = seal_mirror(&dk, "beta", "memory_changes", AAD_VERSION_V2, &m).unwrap();
        (wk, sm)
    };
    let seed_mmarker = {
        let dk = DataKey::generate().unwrap();
        let wk = wrap_data_key(&ek1, "beta", 1, "memory_markers", &rec_l, &dk).unwrap();
        let m = MemoryMarkerMirror {
            record_id: "mem-1".to_owned(),
            kind: "erasing".to_owned(),
            created_at: 1000,
            trace_id: None,
        };
        let (sm, _) = seal_mirror(&dk, "beta", "memory_markers", AAD_VERSION_V2, &m).unwrap();
        (wk, sm)
    };
    let seed_merase = {
        let dk = DataKey::generate().unwrap();
        let plan_hash = vec![0xAAu8; 32];
        let wk = wrap_data_key(&ek1, "beta", 1, "memory_erase_requests", b"er-1", &dk).unwrap();
        let m = MemoryEraseRequestMirror {
            request_id: "er-1".to_owned(),
            target: "human:ada".to_owned(),
            plan_hash_hex: umbel_store_postgres::encode_hex(&plan_hash),
            created_at: 1000,
            expires_at: 2000,
        };
        let (sm, _) =
            seal_mirror(&dk, "beta", "memory_erase_requests", AAD_VERSION_V2, &m).unwrap();
        (plan_hash, wk, sm)
    };
    let seed_moutbox = {
        let dk = DataKey::generate().unwrap();
        let pk = 1i64.to_be_bytes();
        let wk = wrap_data_key(&ek1, "beta", 1, "memory_erasure_outbox", &pk, &dk).unwrap();
        let m = MemoryErasureOutboxMirror {
            seq: 1,
            instance_id: "inst-1".to_owned(),
            created_at: 1000,
            swept_at: None,
        };
        let (sm, _) =
            seal_mirror(&dk, "beta", "memory_erasure_outbox", AAD_VERSION_V2, &m).unwrap();
        (wk, sm)
    };

    let inner = content_pool.inner().clone();
    let s_owned = s.to_owned();
    let pid_c = pid.clone();
    let rec_l_c = rec_l.clone();
    let owner_l_c = owner_l.clone();
    let acc_l_c = acc_l.clone();
    content_pool
        .runtime()
        .block_on(async move {
            let mut client = inner.get().await.unwrap();
            let tx = begin_write_tx(&mut client, TxMode::Derivation).await?;
            let dummy = b"blob".as_slice();
            tx.execute(
                &format!(
                    "INSERT INTO {s_owned}.index_atomic \
                     (name_lookup, epoch, generation, wrapped_key, sealed_name, sealed_bytes, sealed_mirror) \
                     VALUES ($1,1,1,$2,$3,$3,$4)"
                ),
                &[&seed_atomic.0, &seed_atomic.1, &dummy, &seed_atomic.2],
            )
            .await
            .unwrap();
            tx.execute(
                &format!(
                    "INSERT INTO {s_owned}.index_files \
                     (name_lookup, size_bytes, chunk_count, epoch, wrapped_key, sealed_name, sealed_mirror) \
                     VALUES ($1,1024,1,1,$2,$3,$4)"
                ),
                &[&seed_idx_file.0, &seed_idx_file.1, &dummy, &seed_idx_file.2],
            )
            .await
            .unwrap();
            tx.execute(
                "INSERT INTO umbel_meta.index_files (schema_name, name_lookup, size_bytes, epoch) \
                 VALUES ($1,$2,1024,1)",
                &[&s_owned, &seed_idx_file.0],
            )
            .await
            .unwrap();
            tx.execute(
                &format!(
                    "INSERT INTO {s_owned}.index_chunks (name_lookup, chunk_index, epoch, sealed_bytes) \
                     VALUES ($1,0,1,$2)"
                ),
                &[&seed_idx_file.0, &dummy],
            )
            .await
            .unwrap();
            tx.execute(
                &format!(
                    "INSERT INTO {s_owned}.memory_partitions \
                     (partition_id, epoch, access, wrapped_key, sealed_access, sealed_mirror) \
                     VALUES ($1,1,$2,$3,$4,$5)"
                ),
                &[&pid_c, &acc_l_c, &seed_mpart.0, &dummy, &seed_mpart.1],
            )
            .await
            .unwrap();
            tx.execute(
                &format!(
                    "INSERT INTO {s_owned}.memory_keys \
                     (record_lookup, partition_id, epoch, access, wrapped_key, sealed_mirror) \
                     VALUES ($1,$2,1,$3,$4,$5)"
                ),
                &[&rec_l_c, &pid_c, &acc_l_c, &seed_mkey.0, &seed_mkey.1],
            )
            .await
            .unwrap();
            tx.execute(
                &format!(
                    "INSERT INTO {s_owned}.memory_changes \
                     (rev, kind, epoch, record_lookup, record_version, owner_lookup, at, bytes, \
                      access, wrapped_key, sealed_change, sealed_mirror) \
                     VALUES (1,'create',1,$1,1,$2,1000,64,$3,$4,$5,$6)"
                ),
                &[&rec_l_c, &owner_l_c, &acc_l_c, &seed_mchange.0, &dummy, &seed_mchange.1],
            )
            .await
            .unwrap();
            tx.execute(
                &format!(
                    "INSERT INTO {s_owned}.memory_markers \
                     (record_lookup, kind, epoch, created_at, wrapped_key, sealed_marker, sealed_mirror) \
                     VALUES ($1,'erasing',1,1000,$2,$3,$4)"
                ),
                &[&rec_l_c, &seed_mmarker.0, &dummy, &seed_mmarker.1],
            )
            .await
            .unwrap();
            tx.execute(
                &format!(
                    "INSERT INTO {s_owned}.memory_erase_requests \
                     (request_id, target_lookup, plan_hash, epoch, created_at, expires_at, \
                      wrapped_key, sealed_eraser, sealed_mirror) \
                     VALUES ('er-1',$1,$2,1,1000,2000,$3,$4,$5)"
                ),
                &[&owner_l_c, &seed_merase.0, &seed_merase.1, &dummy, &seed_merase.2],
            )
            .await
            .unwrap();
            tx.execute(
                &format!(
                    "INSERT INTO {s_owned}.memory_erasure_outbox \
                     (seq, instance_id, epoch, created_at, wrapped_key, sealed_notice, sealed_mirror) \
                     VALUES (1,'inst-1',1,1000,$1,$2,$3)"
                ),
                &[&seed_moutbox.0, &dummy, &seed_moutbox.1],
            )
            .await
            .unwrap();
            tx.commit().await.unwrap();
            Ok(())
        })
        .expect("seed all auxiliary tables");

    // Begin epoch 2 and rotate all 8 seeded table rows + 1 index_chunks row = 9 rows total.
    key_admin.begin_epoch_now().expect("begin epoch 2");
    let step = key_admin.rotate_step(64).expect("rotate all");
    assert_eq!(step.rotated_rows, 9);
    assert_eq!(step.remaining_rows, 0);
    assert!(step.completed);

    // Bounded batch test for a consistent 5-chunk `index_files` segment: replace `seg-01.store`
    // on epoch 2 with a 5-chunk file (chunk_count = 5 in row + mirror, 5 distinct chunk blobs),
    // begin epoch 3, and verify `rotate_step(2)` never moves more than 2 rows per batch while
    // every intermediate state still reconstructs all 5 chunks byte-for-byte across live epochs.
    let ek2 = keyring.epoch_key("main", s, 2).expect("ek2");
    let lk2 = derive_space_lookup_key(&ek2, "beta", 2);
    let idx2_name = lookup_value(&lk2, LookupDomain::IndexFile, b"seg-01.store");
    let idx2_dk = DataKey::generate().unwrap();
    let idx2_wk = wrap_data_key(&ek2, "beta", 2, "index_files", &idx2_name, &idx2_dk).unwrap();
    let (idx2_m, _) = seal_mirror(
        &idx2_dk,
        "beta",
        "index_files",
        AAD_VERSION_V2,
        &IndexFileMirror {
            name: "seg-01.store".to_owned(),
            size_bytes: 5120,
            chunk_count: 5,
            deleted_at: None,
        },
    )
    .unwrap();
    let expected_chunks: Vec<Vec<u8>> = (0..5i32)
        .map(|i| format!("chunk-payload-{i}").into_bytes())
        .collect();
    let inner = content_pool.inner().clone();
    let s_owned = s.to_owned();
    let idx2_name_c = idx2_name.clone();
    let chunks_c = expected_chunks.clone();
    content_pool
        .runtime()
        .block_on(async move {
            let mut client = inner.get().await.unwrap();
            let tx = begin_write_tx(&mut client, TxMode::Derivation).await?;
            tx.execute(
                &format!(
                    "UPDATE {s_owned}.index_files \
                     SET size_bytes = 5120, chunk_count = 5, wrapped_key = $1, sealed_mirror = $2 \
                     WHERE name_lookup = $3"
                ),
                &[&idx2_wk, &idx2_m, &idx2_name_c],
            )
            .await
            .unwrap();
            tx.execute(
                &format!(
                    "UPDATE {s_owned}.index_chunks SET sealed_bytes = $1 \
                     WHERE name_lookup = $2 AND chunk_index = 0"
                ),
                &[&chunks_c[0], &idx2_name_c],
            )
            .await
            .unwrap();
            for (i, payload) in chunks_c.iter().enumerate().skip(1) {
                let chunk_idx = i32::try_from(i).unwrap();
                tx.execute(
                    &format!(
                        "INSERT INTO {s_owned}.index_chunks \
                         (name_lookup, chunk_index, epoch, sealed_bytes) \
                         VALUES ($1, $2, 2, $3)"
                    ),
                    &[&idx2_name_c, &chunk_idx, payload],
                )
                .await
                .unwrap();
            }
            tx.commit().await.unwrap();
            Ok(())
        })
        .expect("seed consistent 5-chunk index file");

    key_admin.begin_epoch_now().expect("begin epoch 3");
    let ek3 = keyring.epoch_key("main", s, 3).expect("ek3");
    let expected_ep3_idx_name = lookup_value(
        &derive_space_lookup_key(&ek3, "beta", 3),
        LookupDomain::IndexFile,
        b"seg-01.store",
    );
    let mut total_steps = 0u32;
    loop {
        let st = key_admin.rotate_step(2).expect("bounded step");
        assert!(
            st.rotated_rows <= 2,
            "rotate_step(2) must never exceed batch_limit: got {}",
            st.rotated_rows
        );
        // After EVERY bounded step (including while chunks are split across epoch 2 and epoch 3
        // lookups), querying `index_chunks` across both live-epoch lookups reconstructs all 5
        // chunks byte-for-byte with zero duplicates or gaps.
        let inner = content_pool.inner().clone();
        let s_owned = s.to_owned();
        let lookups = vec![idx2_name.clone(), expected_ep3_idx_name.clone()];
        let reconstructed: Vec<(i32, Vec<u8>)> = content_pool
            .runtime()
            .block_on(async move {
                let mut client = inner.get().await.unwrap();
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                let rows = tx
                    .query(
                        &format!(
                            "SELECT chunk_index, sealed_bytes FROM {s_owned}.index_chunks \
                             WHERE name_lookup = ANY($1) ORDER BY chunk_index ASC"
                        ),
                        &[&lookups],
                    )
                    .await
                    .unwrap();
                tx.commit().await.unwrap();
                Ok(rows.into_iter().map(|r| (r.get(0), r.get(1))).collect())
            })
            .expect("reconstruct mid-rotation chunks");
        assert_eq!(reconstructed.len(), 5, "all 5 chunks readable mid-rotation");
        for (i, (idx, bytes)) in reconstructed.iter().enumerate() {
            assert_eq!(*idx, i32::try_from(i).unwrap());
            assert_eq!(bytes, &expected_chunks[i]);
        }

        total_steps += 1;
        assert!(total_steps < 30, "bounded rotation must terminate");
        if st.completed {
            break;
        }
    }
    assert!(
        total_steps >= 6,
        "5 chunks + 8 rows at batch_limit=2 needs >= 6 steps"
    );

    // Verify all 5 index_chunks now live on epoch 3 with the epoch 3 name_lookup.
    let inner = content_pool.inner().clone();
    let s_owned = s.to_owned();
    let moved_chunks: i64 = content_pool
        .runtime()
        .block_on(async move {
            let mut client = inner.get().await.unwrap();
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let r = tx
                .query_one(
                    &format!(
                        "SELECT pg_catalog.count(*) FROM {s_owned}.index_chunks \
                         WHERE name_lookup = $1 AND epoch = 3"
                    ),
                    &[&expected_ep3_idx_name],
                )
                .await
                .unwrap();
            tx.commit().await.unwrap();
            Ok(r.get(0))
        })
        .expect("count moved chunks");
    assert_eq!(moved_chunks, 5);

    // Seed a single row in `memory_records` on epoch 1 and prove `destroy_epoch(1)` refuses with
    // `EpochInUse { epoch: 1, rows: 1 }`.
    let inner = content_pool.inner().clone();
    let s_owned = s.to_owned();
    content_pool
        .runtime()
        .block_on(async move {
            let mut client = inner.get().await.unwrap();
            let tx = begin_write_tx(&mut client, TxMode::Derivation).await?;
            let dummy = b"blob".as_slice();
            tx.execute(
                &format!(
                    "INSERT INTO {s_owned}.memory_records \
                     (record_lookup, partition_id, epoch, class, owner_lookup, expires_at, \
                      created_rev, stored_bytes, sensitivity, access, sealed_record, sealed_mirror) \
                     VALUES ($1,$2,1,'episodic',$3,9999,1,64,'normal',$4,$5,$5)"
                ),
                &[&rec_l, &pid, &owner_l, &acc_l, &dummy],
            )
            .await
            .unwrap();
            tx.commit().await.unwrap();
            Ok(())
        })
        .expect("seed memory_records on epoch 1");

    assert_eq!(
        key_admin.destroy_epoch(1),
        Err(StoreError::EpochInUse { epoch: 1, rows: 1 })
    );

    // Pre-4b RLS policy regression check: temporarily downgrade `memory_erasure_outbox`'s SELECT
    // policy to omit `'rotation'` and prove `destroy_epoch` fails closed with `Invalid` rather
    // than silently undercounting.
    let s_owned = s.to_owned();
    content_cluster
        .run_sql_tcp(
            content_cluster.admin(),
            &format!(
                "DROP POLICY umbel_rls_select ON {s_owned}.memory_erasure_outbox; \
                 CREATE POLICY umbel_rls_select ON {s_owned}.memory_erasure_outbox \
                 AS PERMISSIVE FOR SELECT USING (pg_catalog.current_setting('umbel.mode', true) IN ('derivation', 'admin', 'erase'))"
            ),
        )
        .expect("downgrade policy to pre-4b");
    let outdated_err = key_admin
        .destroy_epoch(1)
        .expect_err("outdated pre-4b RLS policy must fail closed");
    assert!(
        matches!(outdated_err, StoreError::Corrupt(ref msg) if msg.contains("migrate_space")),
        "expected migrate_space hint, got: {outdated_err:?}"
    );
    // Re-applying idempotent `migrate_space` restores step 4b RLS policies cleanly.
    migrate_space(
        &content_admin,
        &schema,
        content_cluster.runtime().user(),
        "st-all-tables",
    )
    .expect("re-apply migrate_space");

    // Once that row is removed, destroy_epoch(1) succeeds!
    let inner = content_pool.inner().clone();
    let s_owned = s.to_owned();
    content_pool
        .runtime()
        .block_on(async move {
            let mut client = inner.get().await.unwrap();
            let tx = begin_write_tx(&mut client, TxMode::Derivation).await?;
            tx.execute(&format!("DELETE FROM {s_owned}.memory_records"), &[])
                .await
                .unwrap();
            tx.commit().await.unwrap();
            Ok(())
        })
        .expect("clear memory_records");

    key_admin
        .destroy_epoch(1)
        .expect("destroy epoch 1 succeeds");
    assert_eq!(
        key_admin.destroy_epoch(1),
        Err(StoreError::EpochMissing { epoch: 1 })
    );

    // Creating a brand-new space right after `--now` + immediate epoch/period destruction must
    // atomically advance past the destroyed period via `ensure_epoch_key_for_schedule` instead of
    // failing with `Invalid` on the destroyed scheduled period.
    let schema_gamma = test_schema("gamma");
    migrate_space(
        &content_admin,
        &schema_gamma,
        content_cluster.runtime().user(),
        "st-gamma",
    )
    .expect("migrate gamma");
    let gamma_admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "gamma",
        schema_gamma,
        24,
    );
    assert_eq!(
        gamma_admin
            .initialize_epoch()
            .expect("new space must succeed after scheduled period destruction"),
        1
    );

    // Restrictive SELECT RLS policy on a counted table (`documents`) MUST cause `destroy_epoch`
    // to fail closed with `Corrupt` and preserve the epoch key rather than undercounting hidden
    // rows.
    let s_owned = s.to_owned();
    content_cluster
        .run_sql_tcp(
            content_cluster.admin(),
            &format!(
                "CREATE POLICY hide_docs ON {s_owned}.documents AS RESTRICTIVE \
                 FOR SELECT TO PUBLIC USING (false)"
            ),
        )
        .expect("attach restrictive SELECT policy on documents");
    assert!(
        matches!(key_admin.destroy_epoch(2), Err(StoreError::Corrupt(_))),
        "restrictive SELECT policy on documents must block destroy_epoch"
    );
    assert!(
        keyring.backend().load_epoch_key("main", s, 2).is_ok(),
        "epoch 2 key must remain intact when restrictive policy blocks destruction"
    );
    content_cluster
        .run_sql_tcp(
            content_cluster.admin(),
            &format!("DROP POLICY hide_docs ON {s_owned}.documents"),
        )
        .expect("drop restrictive SELECT policy on documents");

    // Replay safety: inconsistent `destroyed` metadata pointing at the still-active current epoch
    // MUST fail closed with `Corrupt` and leave the live key intact in the keyring.
    content_cluster
        .run_sql_tcp(
            content_cluster.admin(),
            &format!(
                "SET umbel.mode = 'admin'; \
                 UPDATE umbel_meta.epochs SET state = 'destroyed', destroyed_at = 2000 \
                 WHERE schema_name = '{s_owned}' AND epoch = 3"
            ),
        )
        .expect("inject inconsistent destroyed metadata for current epoch");
    assert!(
        matches!(
            key_admin.verify_current_epoch(),
            Err(StoreError::Corrupt(_))
        ),
        "replay must refuse inconsistent destroyed metadata for active current epoch"
    );
    assert!(
        keyring.backend().load_epoch_key("main", s, 3).is_ok(),
        "live epoch 3 key must remain intact after refusing inconsistent replay"
    );
    content_cluster
        .run_sql_tcp(
            content_cluster.admin(),
            &format!(
                "SET umbel.mode = 'admin'; \
                 UPDATE umbel_meta.epochs SET state = 'current', destroyed_at = NULL \
                 WHERE schema_name = '{s_owned}' AND epoch = 3"
            ),
        )
        .expect("restore current epoch metadata");

    // Replaying a valid committed destruction intent: mark unreferenced retired epoch 2
    // `destroyed` in `umbel_meta.epochs` (and absent from `head.live_epochs`) while the keyring
    // still holds epoch 2, and prove `verify_current_epoch` (reopen) replays the keyring deletion.
    content_cluster
        .run_sql_tcp(
            content_cluster.admin(),
            &format!(
                "SET umbel.mode = 'admin'; \
                 UPDATE umbel_meta.epochs SET state = 'destroyed', destroyed_at = 2000 \
                 WHERE schema_name = '{s_owned}' AND epoch = 2"
            ),
        )
        .expect("simulate crash between content commit and keyring destroy");
    assert!(
        keyring.epoch_key("main", s, 2).is_ok(),
        "epoch 2 still present before replay"
    );
    assert_eq!(
        key_admin
            .verify_current_epoch()
            .expect("reopen must replay valid destroyed intent"),
        3
    );
    assert_eq!(
        keyring.epoch_key("main", s, 2).err(),
        Some(StoreError::EpochMissing { epoch: 2 })
    );

    // Reopening an existing space whose current epoch key was deleted from the keyring MUST fail
    // closed with `EpochMissing` even when the in-memory cache is still warm (NO `force_refresh`
    // call beforehand).
    assert!(keyring.has_cached_epoch("main", s, 3), "cache is warm");
    keyring_cluster
        .run_sql_tcp(
            keyring_cluster.admin(),
            &format!(
                "SET umbel.mode = 'admin'; \
                 DELETE FROM umbel_keyring.epoch_keys WHERE schema_name = '{s_owned}' AND epoch = 3; \
                 UPDATE umbel_keyring.state SET generation = generation + 1 WHERE id = 1"
            ),
        )
        .expect("simulate missing current epoch key");
    assert_eq!(
        key_admin.initialize_epoch(),
        Err(StoreError::EpochMissing { epoch: 3 })
    );
}
