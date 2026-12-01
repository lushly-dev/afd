//! Canary-absent verification (phase 6 specification, section 8.2).
//!
//! Writes unique high-entropy canaries into every sealed field across PostgreSQL's document,
//! record, change, and graph tables — document body, document title/frontmatter, document id,
//! record id, record body, graph node id, graph node label, graph edge endpoints, and access
//! token — performs an overwrite, a delete, and `forget_record_history`, dumps the full database
//! with `pg_dump` under the superuser role, flushes buffers (`CHECKPOINT`) and stops the cluster
//! cleanly, and scans every file under `PGDATA` (table heap, indexes, `pg_wal`, stats) and the
//! `pg_dump` output.
//!
//! Asserts ZERO occurrences of any canary in raw UTF-8, lowercase/uppercase hex, standard base64,
//! or base64url, alongside a positive control proving the scan detects plain metadata columns.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Map, json};
use umbel_store::conformance::samples;
use umbel_store::lane::{
    Decision, Evidence, LaneWrite, OwnMark, Pointer, RecordDecision, RecordDecl, Standing,
    StandingView,
};
use umbel_store::memory::{
    Erase, Forget, ForgetSelector, Invalidate, InvalidationReason, MemoryClass, MemoryStore,
    erase_plan,
};
use umbel_store::{
    Actor, ActorKind, Assurance, DocGraph, DocumentStore, Edge, Expect, GraphBatch, GraphStore,
    ModelId, Node, Origin, ReaderFilter, SearchIndex, Sensitivity,
};
use umbel_store_postgres::{
    DEFAULT_ROTATE_HOURS, Keyring, KeyringBackend, PgDocumentStore, PgGraphStore, PgIndex,
    PgMemoryStore, PgSpaceContext, PostgresKeyring, SchemaName, TestKeyService, encode_hex,
    migrate_keyring, migrate_meta, migrate_space,
};
use umbel_testkit_pg::PgCluster;

use crate::support::open_runtime_and_admin;

const CANARIES: &[(&str, &str)] = &[
    ("doc_body", "CNRY-DOCBODY-9f8e7d6c5b4a3210-quasar"),
    ("doc_title", "CNRY-DOCTITLE-8a7b6c5d4e3f2109-nebula"),
    ("doc_frontmatter", "CNRY-DOCFRONT-7c6d5e4f3a2b1098-pulsar"),
    ("doc_id", "cnry-docid-6d5e4f3a2b1c0987-zenith"),
    ("deleted_doc_id", "cnry-delid-4a3b2c1d0e9f8765-umbra"),
    ("deleted_doc_body", "CNRY-DELDOC-5e4f3a2b1c0d9876-eclipse"),
    ("rec_id", "cnry-recid-4f3a2b1c0d9e8765-solstice"),
    ("rec_body", "CNRY-RECBODY-3a2b1c0d9e8f7654-equinox"),
    (
        "forgotten_rec_body",
        "CNRY-FORGOTREC-2b1c0d9e8f7a6543-apogee",
    ),
    ("node_id", "cnry-nodeid-1c0d9e8f7a6b5432-perigee"),
    ("node_label", "CNRY-NODELABEL-0d9e8f7a6b5c4321-corona"),
    ("edge_target", "cnry-edgeto-a1b2c3d4e5f60718-aurora"),
    ("access_token", "group:cnry-acctok-b2c3d4e5f6071829-helios"),
    ("principal", "human:cnry-princ-c3d4e5f60718293a-vega"),
    ("index_title", "CNRY-IDXTITLE-d4e5f60718293a4b-lyra"),
    ("index_body", "CNRY-IDXBODY-e5f60718293a4b5c-orion"),
    ("mem_subject", "CNRY-MEMSUBJ-d4e5f60718293a4b-rigel"),
    ("mem_text", "CNRY-MEMTEXT-e5f60718293a4b5c-altair"),
    ("mem_tag", "cnry-memtag-f60718293a4b5c6d-deneb"),
    ("mem_project", "cnry-memproj-0718293a4b5c6d7e-capella"),
    ("mem_agent_id", "cnry-memagid-18293a4b5c6d7e8f-spica"),
    ("mem_agent_label", "cnry-memlbl-293a4b5c6d7e8f90-antares"),
    ("mem_session", "cnry-memsess-3a4b5c6d7e8f90a1-pollux"),
    ("mem_capture_key", "cnry-memcap-4b5c6d7e8f90a1b2-procyon"),
    ("mem_inv_note", "CNRY-MEMINV-5c6d7e8f90a1b2c3-canopus"),
    ("mem_forgot_subj", "CNRY-MEMFORGS-6d7e8f90a1b2c3d4-sirius"),
    ("mem_forgot_text", "CNRY-MEMFORGT-7e8f90a1b2c3d4e5-achernar"),
    ("mem_erased_subj", "CNRY-MEMERASS-8f90a1b2c3d4e5f6-hadar"),
    ("mem_erased_text", "CNRY-MEMERAST-90a1b2c3d4e5f607-betel"),
    (
        "mem_erased_owner",
        "human:cnry-memown-a0b1c2d3e4f50617-mira",
    ),
    ("lane_rec_id", "cnry-laneid-b1c2d3e4f5061728-cassiopeia"),
    ("lane_term", "cnrylanetermc2d3e4f506172839andromeda"),
    ("lane_text", "CNRY-LANETEXT-d3e4f5061728394a-cygnus"),
    ("lane_key_val", "cnry-lanekey-e4f5061728394a5b-perseus"),
    ("lane_match_text", "CNRY-LANEMATCH-f5061728394a5b6c-draco"),
    ("lane_ev_rule", "cnry-lanerule-061728394a5b6c7d-aquila"),
    (
        "lane_ev_speaker",
        "human:cnry-lanespk-1728394a5b6c7d8e-taurus",
    ),
    ("lane_dec_by", "human:cnry-lanedec-28394a5b6c7d8e9f-gemini"),
    (
        "lane_own_by",
        "human:cnry-laneown-4a5b6c7d8e9fa0b1-scorpius",
    ),
    (
        "lane_own_speaker",
        "human:cnry-laneospk-5b6c7d8e9fa0b1c2-libra",
    ),
    (
        "lane_charged_principal",
        "human:cnry-lanechg-6c7d8e9fa0b1c2d3-pegasus",
    ),
    (
        "lane_overwritten_text",
        "CNRY-LANEOVER-7d8e9fa0b1c2d3e4-hydra",
    ),
];

fn encode_base64(input: &[u8], alphabet: &[u8; 64], pad: bool) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = if chunk.len() > 1 {
            u32::from(chunk[1])
        } else {
            0
        };
        let b2 = if chunk.len() > 2 {
            u32::from(chunk[2])
        } else {
            0
        };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(alphabet[((n >> 18) & 63) as usize]);
        out.push(alphabet[((n >> 12) & 63) as usize]);
        if chunk.len() > 1 {
            out.push(alphabet[((n >> 6) & 63) as usize]);
        } else if pad {
            out.push(b'=');
        }
        if chunk.len() > 2 {
            out.push(alphabet[(n & 63) as usize]);
        } else if pad {
            out.push(b'=');
        }
    }
    out
}

fn canary_needles(label: &str, value: &str) -> Vec<(String, Vec<u8>)> {
    const STD_ALPHA: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const URL_ALPHA: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

    let raw = value.as_bytes().to_vec();
    let hex_lower = encode_hex(&raw).into_bytes();
    let hex_upper = encode_hex(&raw).to_ascii_uppercase().into_bytes();
    let mut out = vec![
        (format!("{label}:utf8"), raw.clone()),
        (format!("{label}:hex-lower"), hex_lower),
        (format!("{label}:hex-upper"), hex_upper),
    ];
    // Test all three base64 byte-alignment offsets (0, 1, 2 leading prefix bytes) and extract the
    // invariant interior characters so a canary embedded anywhere inside a larger base64 /
    // base64url blob is guaranteed to match regardless of surrounding bytes.
    for (alpha_name, alphabet) in [("b64-std", STD_ALPHA), ("b64-url", URL_ALPHA)] {
        for offset in 0..3usize {
            let mut buf = vec![0u8; offset];
            buf.extend_from_slice(&raw);
            let encoded = encode_base64(&buf, alphabet, false);
            let skip_front = if offset == 0 { 0 } else { 4 };
            let trim_back = match (buf.len()) % 3 {
                0 => 0,
                1 => 2,
                _ => 3,
            };
            let end = encoded.len().saturating_sub(trim_back);
            if end > skip_front + 8 {
                out.push((
                    format!("{label}:{alpha_name}-off{offset}"),
                    encoded[skip_front..end].to_vec(),
                ));
            }
        }
    }
    out
}

fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    let Some((&first, rest)) = needle.split_first() else {
        return false;
    };
    if haystack.len() < needle.len() {
        return false;
    }
    let last_start = haystack.len() - needle.len();
    let mut i = 0usize;
    while i <= last_start {
        if haystack[i] == first && &haystack[i + 1..i + needle.len()] == rest {
            return true;
        }
        i += 1;
    }
    false
}

fn collect_files(root: &Path, out: &mut Vec<PathBuf>) {
    let entries =
        fs::read_dir(root).unwrap_or_else(|e| panic!("read_dir {} failed: {e}", root.display()));
    for entry in entries {
        let entry = entry.unwrap_or_else(|e| panic!("dir entry in {} failed: {e}", root.display()));
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)
            .unwrap_or_else(|e| panic!("symlink_metadata {} failed: {e}", path.display()));
        if meta.is_dir() {
            collect_files(&path, out);
        } else if meta.is_file() {
            out.push(path);
        }
    }
}

fn run_pg_dump(cluster: &PgCluster) -> Vec<u8> {
    let pg_dump = cluster
        .binaries()
        .pg_dump()
        .expect("pg_dump binary must be installed alongside postgres");
    let su = cluster.superuser();
    let output = Command::new(pg_dump)
        .args(["--format=plain", "--no-owner", "-h"])
        .arg(cluster.socket_dir())
        .args([
            "-p",
            &cluster.port().to_string(),
            "-U",
            su.user(),
            "-d",
            cluster.database(),
        ])
        .env("PGPASSWORD", su.password())
        .env("PGSSLMODE", "disable")
        .env("PGCONNECT_TIMEOUT", "10")
        .output()
        .expect("spawn pg_dump");
    assert!(
        output.status.success(),
        "pg_dump failed ({}): {}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
    output.stdout
}

#[test]
fn canary_absent_from_pgdata_wal_and_pg_dump() {
    let mut content_cluster = PgCluster::start().expect("content cluster");
    let keyring_cluster = PgCluster::start().expect("keyring cluster");
    let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
    let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);

    migrate_meta(&content_admin, content_cluster.runtime().user()).expect("migrate_meta");
    migrate_keyring(&keyring_admin, keyring_cluster.runtime().user()).expect("migrate_keyring");

    let schema = SchemaName::for_space(&[0x77u8; 32], "canary-space");
    migrate_space(
        &content_admin,
        &schema,
        content_cluster.runtime().user(),
        "st-canary-space",
    )
    .expect("migrate_space");

    let ks = Arc::new(TestKeyService::new());
    let pg_kr = Arc::new(
        PostgresKeyring::open_verified(&content_pool, keyring_pool, ks).expect("open keyring"),
    );
    let keyring = Arc::new(Keyring::new(pg_kr as Arc<dyn KeyringBackend>));
    let ctx = PgSpaceContext::new(
        content_pool,
        keyring,
        "main",
        "canary-space",
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    );
    ctx.key_admin().initialize_epoch().expect("init epoch 1");

    let docs = PgDocumentStore::new(ctx.clone());
    let graph = PgGraphStore::new(ctx.clone());
    let idx_cache = tempfile::tempdir().expect("canary idx cache");
    let index =
        PgIndex::open(ctx.clone(), idx_cache.path(), Duration::from_secs(5)).expect("canary index");
    let memory = PgMemoryStore::new(ctx);

    let canary = |key: &str| -> &'static str {
        CANARIES
            .iter()
            .find(|(k, _)| *k == key)
            .map(|(_, v)| *v)
            .expect("canary key")
    };

    let access_tok = canary("access_token");
    let mut env = samples::envelope(
        &["space", access_tok],
        "trace-canary",
        "2026-11-30T12:00:00.000Z",
    );
    env.space = "canary-space".to_owned();
    env.principal = Some(canary("principal").to_owned());
    env.sensitivity = Some(Sensitivity::Restricted);

    // 1. Live document with canaries in id, title, frontmatter record, body, and access token.
    //    Use a distinctive plain collection name for the positive control.
    let plain_control_collection = "plain-control-col";
    let doc_id = format!("{plain_control_collection}/{}", canary("doc_id"));
    let mut live_doc = samples::document(
        &doc_id,
        &["space", access_tok],
        canary("doc_body"),
        "trace-canary",
    );
    live_doc.space = "canary-space".to_owned();
    live_doc.title = canary("doc_title").to_owned();
    let mut fm = Map::new();
    fm.insert("secret_field".to_owned(), json!(canary("doc_frontmatter")));
    live_doc.frontmatter = fm;
    live_doc.sensitivity = Sensitivity::Restricted;
    live_doc.envelope = env.clone();
    let live_doc_meta = docs
        .put_document(live_doc, Expect::Absent)
        .expect("put live canary document");
    let live_doc_hash = live_doc_meta.content_hash;

    // 2. Deleted document canary (verifies dead tuples / WAL never contain plaintext id or body).
    let del_doc_id = format!("notes/{}", canary("deleted_doc_id"));
    let mut eph_doc = samples::document(
        &del_doc_id,
        &["space", access_tok],
        canary("deleted_doc_body"),
        "trace-canary",
    );
    eph_doc.space = "canary-space".to_owned();
    eph_doc.sensitivity = Sensitivity::Restricted;
    eph_doc.envelope = env.clone();
    docs.put_document(eph_doc, Expect::Absent)
        .expect("put ephemeral document");
    docs.delete_document(&del_doc_id, Expect::Any, env.clone())
        .expect("delete ephemeral document");

    // 3. Record with overwritten + forgotten history.
    let rec_id = canary("rec_id");
    docs.put_record(
        "plug",
        "item",
        rec_id,
        json!({ "body": canary("forgotten_rec_body") }),
        env.clone(),
        Expect::Absent,
    )
    .expect("put record v1");
    docs.put_record(
        "plug",
        "item",
        rec_id,
        json!({ "body": canary("rec_body") }),
        env,
        Expect::Any,
    )
    .expect("put record v2");
    docs.forget_record_history("plug", "item", rec_id)
        .expect("forget record history");

    // 3b. Declared record-lane rows (`record_lane`, `record_terms`, `record_keys`,
    //     `record_vectors`, `record_evidence`, `record_decisions`, `record_charges`,
    //     `doc_standing`), including overwritten text and own-mark/unmark history.
    let lane_decl = RecordDecl {
        kind: "idea".to_owned(),
        standing: true,
        text: vec![
            Pointer::parse("/summary").expect("ptr"),
            Pointer::parse("/detail").expect("ptr"),
            Pointer::parse("/match_text").expect("ptr"),
        ],
        keys: vec![Pointer::parse("/tag").expect("ptr")],
        matched: Some(2),
    };
    let lane_reader = ReaderFilter::tokens(vec!["space".to_owned(), access_tok.to_owned()])
        .expect("lane canary reader");
    let lane_view = StandingView {
        own: Vec::new(),
        command_writable: Vec::new(),
        person: vec![
            canary("lane_dec_by").to_owned(),
            canary("lane_own_by").to_owned(),
        ],
        admit: vec![Standing::Affirmed, Standing::Attested, Standing::Unverified],
        levels: Vec::new(),
    };
    let mut lane_env = samples::envelope(
        &["space", access_tok],
        "trace-lane-canary",
        "2026-11-30T12:05:00.000Z",
    );
    lane_env.space = "canary-space".to_owned();
    lane_env.principal = Some(canary("lane_charged_principal").to_owned());
    lane_env.sensitivity = Some(Sensitivity::Restricted);

    let lane_rec_id = canary("lane_rec_id");
    let lane_ev = Evidence {
        doc: doc_id.clone(),
        doc_hash: live_doc_hash.clone(),
        units: vec![1],
        rule: format!("{}/1", canary("lane_ev_rule")),
        speaker: Some(canary("lane_ev_speaker").to_owned()),
        verbatim: true,
    };
    let initial_body = json!({
        "summary": format!("{} {}", canary("lane_text"), canary("lane_term")),
        "detail": canary("lane_overwritten_text"),
        "tag": canary("lane_key_val"),
        "match_text": canary("lane_match_text"),
    });
    let initial_write = LaneWrite {
        evidence: Some(lane_ev.clone()),
        ..LaneWrite::default()
    };
    docs.put_declared_record(
        "ideas",
        &lane_decl,
        lane_rec_id,
        initial_body,
        lane_env.clone(),
        Expect::Absent,
        initial_write,
        &lane_reader,
    )
    .expect("put initial declared canary record");

    // Overwrite record so overwritten detail text enters dead tuples / WAL (must keep wording
    // text fields equal for a standing record; update non-text/extra field and re-put evidence).
    let updated_body = json!({
        "summary": format!("{} {}", canary("lane_text"), canary("lane_term")),
        "detail": canary("lane_overwritten_text"),
        "tag": canary("lane_key_val"),
        "match_text": canary("lane_match_text"),
        "extra": canary("lane_term"),
    });
    let updated_write = LaneWrite {
        evidence: Some(lane_ev),
        ..LaneWrite::default()
    };
    docs.put_declared_record(
        "ideas",
        &lane_decl,
        lane_rec_id,
        updated_body,
        lane_env,
        Expect::Any,
        updated_write,
        &lane_reader,
    )
    .expect("update declared canary record");

    let match_digest =
        umbel_store::lane::match_digest(canary("lane_match_text")).expect("match digest");
    let model = ModelId::parse("test-embed@0123456789abcdef").expect("model id");
    docs.put_record_vector(
        "ideas",
        &lane_decl,
        lane_rec_id,
        &match_digest,
        &model,
        vec![0.6, 0.8, 0.0],
    )
    .expect("put canary record vector");

    docs.decide_record(
        "ideas",
        &lane_decl,
        lane_rec_id,
        RecordDecision {
            decision: Decision::Affirm,
            by: canary("lane_dec_by").to_owned(),
            at: "2026-11-30T12:06:00.000Z".to_owned(),
            assurance: Assurance::terminal(),
            trace_id: Some("trace-lane-dec".to_owned()),
        },
        &lane_view,
        &lane_reader,
    )
    .expect("decide canary record");

    docs.mark_document_own(
        OwnMark {
            doc: doc_id.clone(),
            doc_hash: live_doc_hash,
            speaker: Some(canary("lane_own_speaker").to_owned()),
            by: canary("lane_own_by").to_owned(),
            at: "2026-11-30T12:07:00.000Z".to_owned(),
            assurance: Assurance::terminal(),
            trace_id: Some("trace-lane-own".to_owned()),
        },
        &lane_reader,
    )
    .expect("mark canary doc own");
    docs.reindex_records("ideas", &lane_decl, &|_| Vec::new(), None, false)
        .expect("reindex canary lane");

    // 4. Graph nodes & edges carrying canaries in node id, node label, and edge endpoints.
    let head = docs.head().expect("head");
    let node_id = canary("node_id");
    let edge_to = canary("edge_target");
    graph
        .apply(
            GraphBatch {
                entries: vec![(
                    doc_id,
                    Some(DocGraph {
                        nodes: vec![
                            Node {
                                id: node_id.to_owned(),
                                kind: "entity".to_owned(),
                                label: canary("node_label").to_owned(),
                            },
                            Node {
                                id: edge_to.to_owned(),
                                kind: "entity".to_owned(),
                                label: "Target".to_owned(),
                            },
                        ],
                        edges: vec![Edge {
                            from: node_id.to_owned(),
                            to: edge_to.to_owned(),
                            kind: "mentions".to_owned(),
                            weight: 3,
                        }],
                    }),
                )],
            },
            head,
        )
        .expect("graph apply");

    // 5. Lexical index chunks (index_atomic, index_files, index_chunks) carrying unique canaries.
    let mut idx_writer = index.writer().expect("index writer");
    idx_writer
        .replace(
            &format!("{plain_control_collection}/{}", canary("doc_id")),
            vec![samples::chunk(
                &format!("{plain_control_collection}/{}", canary("doc_id")),
                0,
                canary("index_title"),
                canary("index_body"),
                &["space", access_tok],
            )],
        )
        .expect("index replace");
    idx_writer.commit(head).expect("index commit");

    // 6. Memory records carrying canaries in scope values (project, agent id/model, session,
    //    capture_key), tags, subject, text, invalidation note, forgotten record, and erased record.
    let mem_owner = canary("principal");
    let mem_access = &[access_tok, "space"];
    let mut live_mem = samples::memory_entry(
        1,
        mem_owner,
        mem_access,
        canary("mem_subject"),
        canary("mem_text"),
    );
    live_mem.scope.space = "canary-space".to_owned();
    live_mem.scope.project = Some(canary("mem_project").to_owned());
    live_mem.scope.session = Some(canary("mem_session").to_owned());
    live_mem.scope.agent = Some(Actor {
        kind: ActorKind::Agent,
        id: Some(canary("mem_agent_id").to_owned()),
        label: Some(canary("mem_agent_label").to_owned()),
        on_behalf_of: None,
    });
    live_mem.tags = vec![canary("mem_tag").to_owned()];
    live_mem.envelope.space = "canary-space".to_owned();
    live_mem.envelope.access = vec![access_tok.to_owned(), "space".to_owned()];
    live_mem.envelope.origin = Origin::UserStated;
    live_mem.class = MemoryClass::Semantic;
    samples::agree(&mut live_mem);
    let mut mem_batch = samples::memory_batch(samples::MEMORY_AT, vec![live_mem]);
    mem_batch.capture_key = Some(canary("mem_capture_key").to_owned());
    let live_receipt = memory.write(mem_batch).expect("write live canary memory");
    let live_mem_id = live_receipt.entries[0].id.clone();

    let reader = ReaderFilter::tokens(vec![access_tok.to_owned(), "space".to_owned()])
        .expect("canary reader");
    memory
        .invalidate(
            Invalidate {
                id: live_mem_id,
                at: samples::MEMORY_AT + 1_000,
                valid_until: samples::MEMORY_AT + 500,
                by: mem_owner.to_owned(),
                reason: InvalidationReason::Outdated,
                note: Some(canary("mem_inv_note").to_owned()),
                expect_version: Some(1),
                trace_id: Some("trace-canary-inv".to_owned()),
            },
            &reader,
        )
        .expect("invalidate canary memory");

    // Forgotten memory record (verify deleted keys/rows/WAL never leak plaintext).
    let mut forgot_mem = samples::memory_entry(
        2,
        mem_owner,
        mem_access,
        canary("mem_forgot_subj"),
        canary("mem_forgot_text"),
    );
    forgot_mem.scope.space = "canary-space".to_owned();
    forgot_mem.envelope.space = "canary-space".to_owned();
    samples::agree(&mut forgot_mem);
    let forgot_receipt = memory
        .write(samples::memory_batch(
            samples::MEMORY_AT + 2_000,
            vec![forgot_mem],
        ))
        .expect("write forgotten canary memory");
    let forgot_id = forgot_receipt.entries[0].id.clone();
    memory
        .forget(Forget {
            owner: mem_owner.to_owned(),
            equivalents: vec![],
            selector: ForgetSelector::Ids(vec![forgot_id]),
            at: samples::MEMORY_AT + 3_000,
            trace_id: Some("trace-canary-forget".to_owned()),
        })
        .expect("forget canary memory");

    // Erased memory record (blind erasure + erasure outbox).
    let erased_owner = canary("mem_erased_owner");
    let mut erased_mem = samples::memory_entry(
        3,
        erased_owner,
        &[&format!("principal:{erased_owner}")],
        canary("mem_erased_subj"),
        canary("mem_erased_text"),
    );
    erased_mem.scope.space = "canary-space".to_owned();
    erased_mem.envelope.space = "canary-space".to_owned();
    samples::agree(&mut erased_mem);
    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT + 4_000,
            vec![erased_mem],
        ))
        .expect("write erased canary memory");
    let targets = memory
        .erase_targets(&[erased_owner.to_owned()], None)
        .expect("erase_targets canary memory");
    memory
        .erase(Erase {
            owners: vec![erased_owner.to_owned()],
            ids: None,
            plan: erase_plan(&targets),
            request: None,
            at: samples::MEMORY_AT + 5_000,
            trace_id: Some("trace-canary-erase".to_owned()),
        })
        .expect("erase canary memory");

    // Dump the entire database as superuser (bypasses RLS, dumps every table and column).
    let dump_bytes = run_pg_dump(&content_cluster);

    // Close all client handles and background index maintenance, flush dirty shared buffers and
    // WAL with `CHECKPOINT`, and stop the cluster cleanly so PGDATA (including `pg_wal/`) is
    // completely quiescent and every file can be read without skipping `NotFound`.
    drop(memory);
    drop(index);
    drop(graph);
    drop(docs);
    drop(content_admin);
    content_cluster
        .run_sql_tcp(content_cluster.superuser(), "CHECKPOINT;")
        .expect("checkpoint content cluster");
    content_cluster
        .shutdown()
        .expect("stop content cluster cleanly before scanning PGDATA");
    assert!(
        content_cluster.pid().is_none(),
        "content cluster must be stopped before scanning PGDATA"
    );
    assert!(
        !content_cluster.data_dir().join("postmaster.pid").exists(),
        "clean fast shutdown must remove postmaster.pid before PGDATA scan"
    );

    // Positive control: confirm `pg_dump` actually contains the schema name and plain `collection`
    // column so the scanner is proven active against the real database contents.
    assert!(
        contains_subslice(&dump_bytes, schema.as_str().as_bytes()),
        "positive control failed: schema name not found in pg_dump"
    );
    assert!(
        contains_subslice(&dump_bytes, plain_control_collection.as_bytes()),
        "positive control failed: plain collection column not found in pg_dump"
    );

    let mut needles = Vec::new();
    for &(label, val) in CANARIES {
        needles.extend(canary_needles(label, val));
    }

    // 1. Scan pg_dump output.
    for (needle_name, needle) in &needles {
        assert!(
            !contains_subslice(&dump_bytes, needle),
            "canary `{needle_name}` leaked into pg_dump output!"
        );
    }

    // 2. Scan every file in the stopped PGDATA (heap files under `base/`, WAL segments under
    //    `pg_wal/`, `global/`, etc.), requiring readable heap and WAL files with separate positive
    //    controls and zero skipped `NotFound` files.
    let mut pgdata_files = Vec::new();
    collect_files(content_cluster.data_dir(), &mut pgdata_files);
    assert!(
        !pgdata_files.is_empty(),
        "expected PGDATA files under {}",
        content_cluster.data_dir().display()
    );
    let mut heap_files_read = 0usize;
    let mut wal_segments_read = 0usize;
    let mut saw_plain_control_in_heap = false;
    let mut saw_plain_control_in_wal = false;
    for path in &pgdata_files {
        let is_wal = path.components().any(|c| c.as_os_str() == "pg_wal");
        let is_base = path.components().any(|c| c.as_os_str() == "base");
        let bytes = fs::read(path)
            .unwrap_or_else(|e| panic!("failed to read PGDATA file {}: {e}", path.display()));
        if is_base && !bytes.is_empty() {
            heap_files_read += 1;
            if contains_subslice(&bytes, plain_control_collection.as_bytes()) {
                saw_plain_control_in_heap = true;
            }
        }
        if is_wal && bytes.len() >= 1_048_576 {
            wal_segments_read += 1;
            if contains_subslice(&bytes, plain_control_collection.as_bytes()) {
                saw_plain_control_in_wal = true;
            }
        }
        for (needle_name, needle) in &needles {
            assert!(
                !contains_subslice(&bytes, needle),
                "canary `{needle_name}` leaked on disk in {}!",
                path.display()
            );
        }
    }
    assert!(
        heap_files_read > 0,
        "expected to read non-empty heap files under PGDATA/base"
    );
    assert!(
        wal_segments_read > 0,
        "expected to read >= 1MB WAL segments under PGDATA/pg_wal"
    );
    assert!(
        saw_plain_control_in_heap,
        "positive control failed: plain collection column not observed in PGDATA/base heap files"
    );
    assert!(
        saw_plain_control_in_wal,
        "positive control failed: plain collection column not observed in PGDATA/pg_wal segments"
    );
}
