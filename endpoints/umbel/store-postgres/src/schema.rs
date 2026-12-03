//! PostgreSQL schema naming, table inventory and v1 DDL (phase 6 specification, sections 4.3,
//! 4.5 and 4.10; D136, D148).
//!
//! Every identifier in SQL is schema-qualified and every key column is `bytea` or
//! `text COLLATE "C"`. No column is `jsonb`; times are `bigint` milliseconds since the Unix epoch.

use std::fmt;

use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use umbel_store::StoreError;

/// PostgreSQL schema version supported by this build (section 4.10, D148; v2 adds the
/// declared record lane tables for #3655).
pub const SCHEMA_VERSION: u32 = 2;

/// Shared metadata schema name (section 4.3).
pub const META_SCHEMA: &str = "umbel_meta";

/// Reserved space name mapped to the shared deployment's host-state schema (section 5.3).
pub const STATE_SPACE_NAME: &str = "@state";

/// Admin-managed table inside `umbel_meta` durably recording ephemeral `store-certify` scratch
/// schemas before creation so a hard-stopped (`SIGKILL`) certification run leaves no untracked
/// scratch schemas or `certify:<ns>:*` keyring keys behind.
pub const CERTIFY_SCRATCH_TABLE: &str = "certify_scratch";

/// All core tables inside `umbel_meta` (section 4.3).
pub const META_TABLES: &[&str] = &[
    "schema_version",
    "spaces",
    "certifications",
    "moves",
    "epochs",
    "index_files",
];

/// Per-space tables governed by per-row `access` RLS (`access && umbel.reader` in `read` mode,
/// or privileged mode `derivation`, `admin`, `rotation`, `erase`; section 4.5).
pub const SPACE_ACCESS_TABLES: &[&str] = &[
    "documents",
    "records",
    "changes",
    "graph_nodes",
    "graph_edges",
    "memory_records",
    "memory_versions",
    "memory_keys",
    "memory_partitions",
    "memory_terms",
    "memory_changes",
    "record_lane",
    "record_terms",
    "record_keys",
    "record_vectors",
    "record_evidence",
    "record_decisions",
];

/// Per-space tables with no per-row access, admitted under any declared mode (`read`,
/// `derivation`, `admin`, `rotation`, `erase`; section 4.5).
pub const SPACE_SHARED_TABLES: &[&str] = &[
    "head",
    "graph_applied",
    "index_meta",
    "index_atomic",
    "index_files",
    "index_chunks",
    "record_kinds",
    "record_lane_meta",
    "doc_standing",
];

/// Per-space tables admitted only under `derivation`, `admin`, `rotation` or `erase`
/// (section 4.5, amended in step 4b so `KeyAdmin`'s `rotation` mode rotates and counts their
/// `epoch` / `wrapped_key` columns while `read` mode remains closed).
pub const SPACE_PRIVILEGED_TABLES: &[&str] = &[
    "memory_markers",
    "memory_erase_requests",
    "memory_erasure_outbox",
    "record_charges",
];

/// Lowercase RFC 4648 base32 alphabet (`a-z`, `2-7`), 26 characters = 130 bits.
const BASE32_ALPHABET: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";
const SCHEMA_PREFIX: &str = "us_";
const SCHEMA_HASH_CHARS: usize = 26;
const SCHEMA_NAME_LEN: usize = SCHEMA_PREFIX.len() + SCHEMA_HASH_CHARS;

/// Validated PostgreSQL space schema identifier: `us_` followed by 26 lowercase base32
/// characters (`[a-z2-7]`), derived from HMAC-SHA256 under the deployment's naming key (4.3).
///
/// Fixed at 29 ASCII bytes so it fits PostgreSQL's 63-byte identifier limit, requires no
/// quoting, and cannot carry SQL metacharacters.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct SchemaName(String);

impl SchemaName {
    /// Parse and validate an existing schema name of the form `us_<26 base32 chars>`.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] if `name` does not match the fixed `us_` + 26 base32 grammar.
    pub fn parse(name: &str) -> Result<Self, StoreError> {
        let Some(suffix) = name.strip_prefix(SCHEMA_PREFIX) else {
            return Err(StoreError::invalid(format!(
                "invalid space schema name `{name}`: must start with `{SCHEMA_PREFIX}`"
            )));
        };
        if suffix.len() != SCHEMA_HASH_CHARS
            || !suffix
                .bytes()
                .all(|b| b.is_ascii_lowercase() || (b'2'..=b'7').contains(&b))
        {
            return Err(StoreError::invalid(format!(
                "invalid space schema name `{name}`: expected 26 lowercase base32 characters"
            )));
        }
        Ok(Self(name.to_owned()))
    }

    /// Derive the deterministic PostgreSQL schema name for `space_id` under `naming_key` (4.3).
    ///
    /// Pass [`STATE_SPACE_NAME`] (`"@state"`) for the shared deployment's state backend schema
    /// (section 5.3).
    #[must_use]
    pub fn for_space(naming_key: &[u8; 32], space_id: &str) -> Self {
        type HmacSha256 = Hmac<Sha256>;
        // HMAC-SHA256 accepts any key length; 32 bytes is always valid.
        let mut mac = match HmacSha256::new_from_slice(naming_key) {
            Ok(mac) => mac,
            Err(_) => unreachable!("HMAC-SHA256 accepts 32-byte keys"),
        };
        mac.update(space_id.as_bytes());
        let digest = mac.finalize().into_bytes();
        let encoded = encode_base32_prefix(&digest, SCHEMA_HASH_CHARS);
        let mut out = String::with_capacity(SCHEMA_NAME_LEN);
        out.push_str(SCHEMA_PREFIX);
        out.push_str(&encoded);
        Self(out)
    }

    /// Raw schema identifier (`us_<26 base32 chars>`).
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for SchemaName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Encode the first `chars` 5-bit groups of `bytes` using lowercase RFC 4648 base32.
fn encode_base32_prefix(bytes: &[u8], chars: usize) -> String {
    let mut out = String::with_capacity(chars);
    let mut bit_buffer: u32 = 0;
    let mut bits_in_buffer: u32 = 0;
    let mut idx = 0usize;
    while out.len() < chars {
        while bits_in_buffer < 5 {
            let next = bytes.get(idx).copied().unwrap_or(0);
            idx += 1;
            bit_buffer = (bit_buffer << 8) | u32::from(next);
            bits_in_buffer += 8;
        }
        bits_in_buffer -= 5;
        let group = ((bit_buffer >> bits_in_buffer) & 0x1f) as usize;
        out.push(char::from(BASE32_ALPHABET[group]));
    }
    out
}

/// Validate a PostgreSQL role or database name (1 to 63 visible ASCII characters, matching
/// configuration version 9's identifier rule in `backends.rs`).
///
/// # Errors
/// [`StoreError::Invalid`] if `name` is empty, longer than 63 bytes, or contains non-graphic
/// ASCII characters.
pub(crate) fn validate_pg_name(label: &str, name: &str) -> Result<(), StoreError> {
    if name.is_empty() || name.len() > 63 || !name.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(StoreError::invalid(format!(
            "{label} must be 1 to 63 visible ASCII characters"
        )));
    }
    Ok(())
}

/// Safely double-quote a validated PostgreSQL identifier for DDL statements where bind parameters
/// are not permitted by PostgreSQL grammar (such as `GRANT ... TO "role"`).
pub(crate) fn quote_ident(ident: &str) -> String {
    let mut out = String::with_capacity(ident.len() + 2);
    out.push('"');
    for ch in ident.chars() {
        if ch == '"' {
            out.push('"');
        }
        out.push(ch);
    }
    out.push('"');
    out
}

/// Return every table name in a space schema, in creation order.
#[must_use]
pub fn all_space_tables() -> Vec<&'static str> {
    let mut tables = Vec::with_capacity(
        SPACE_SHARED_TABLES.len() + SPACE_ACCESS_TABLES.len() + SPACE_PRIVILEGED_TABLES.len(),
    );
    tables.extend_from_slice(SPACE_SHARED_TABLES);
    tables.extend_from_slice(SPACE_ACCESS_TABLES);
    tables.extend_from_slice(SPACE_PRIVILEGED_TABLES);
    tables
}

/// DDL creating all tables inside `umbel_meta` (schema version 1, sections 4.3 & 4.10).
pub(crate) fn meta_tables_ddl() -> &'static str {
    r#"
CREATE TABLE IF NOT EXISTS umbel_meta.schema_version (
    id         smallint PRIMARY KEY CHECK (id = 1),
    version    integer  NOT NULL CHECK (version >= 0),
    updated_at bigint   NOT NULL
);

CREATE TABLE IF NOT EXISTS umbel_meta.spaces (
    space_lookup     bytea           PRIMARY KEY,
    schema_name      text COLLATE "C" NOT NULL UNIQUE,
    sealed_space_id  bytea,
    epoch            bigint          NOT NULL DEFAULT 1,
    frozen_move_id   text COLLATE "C",
    frozen_target    text COLLATE "C",
    frozen_at        bigint,
    retired_move_id  text COLLATE "C",
    retired_target   text COLLATE "C",
    retired_at       bigint,
    retired_complete boolean         NOT NULL DEFAULT false,
    created_at       bigint          NOT NULL,
    updated_at       bigint          NOT NULL
);

CREATE TABLE IF NOT EXISTS umbel_meta.certifications (
    crate_name        text COLLATE "C" NOT NULL,
    crate_version     text COLLATE "C" NOT NULL,
    schema_version    integer          NOT NULL,
    server_product    text COLLATE "C" NOT NULL,
    server_major      integer          NOT NULL,
    suite_version     integer          NOT NULL,
    system_identifier text COLLATE "C" NOT NULL,
    outcome           text COLLATE "C" NOT NULL,
    report_json       bytea            NOT NULL,
    mac               bytea            NOT NULL,
    recorded_at       bigint           NOT NULL,
    PRIMARY KEY (crate_name, crate_version, schema_version, server_product, server_major, suite_version)
);

CREATE TABLE IF NOT EXISTS umbel_meta.moves (
    move_id      text COLLATE "C" PRIMARY KEY,
    space_lookup bytea            NOT NULL,
    state        text COLLATE "C" NOT NULL,
    record_json  bytea            NOT NULL,
    mac          bytea            NOT NULL,
    updated_at   bigint           NOT NULL
);

CREATE TABLE IF NOT EXISTS umbel_meta.epochs (
    schema_name  text COLLATE "C" NOT NULL,
    epoch        bigint           NOT NULL,
    state        text COLLATE "C" NOT NULL,
    created_at   bigint           NOT NULL,
    switched_at  bigint,
    retired_at   bigint,
    destroyed_at bigint,
    PRIMARY KEY (schema_name, epoch)
);

CREATE TABLE IF NOT EXISTS umbel_meta.index_files (
    schema_name text COLLATE "C" NOT NULL,
    name_lookup bytea            NOT NULL,
    size_bytes  bigint           NOT NULL,
    epoch       bigint           NOT NULL,
    deleted_at  bigint,
    PRIMARY KEY (schema_name, name_lookup)
);

CREATE TABLE IF NOT EXISTS umbel_meta.certify_scratch (
    schema_name         text COLLATE "C" PRIMARY KEY,
    is_state            boolean          NOT NULL,
    backend_id          text COLLATE "C" NOT NULL DEFAULT '',
    keyring_fingerprint text COLLATE "C" NOT NULL DEFAULT '',
    created_at          bigint           NOT NULL
);
"#
}

/// DDL creating all 20 tables and indexes inside one space schema `s` (sections 4.3, 4.4, 4.5).
pub(crate) fn space_tables_ddl(schema: &SchemaName) -> String {
    let s = schema.as_str();
    format!(
        r#"
CREATE TABLE IF NOT EXISTS {s}.head (
    id               smallint         PRIMARY KEY CHECK (id = 1),
    doc_rev          bigint           NOT NULL DEFAULT 0 CHECK (doc_rev >= 0),
    memory_rev       bigint           NOT NULL DEFAULT 0 CHECK (memory_rev >= 0),
    current_epoch    bigint           NOT NULL DEFAULT 1 CHECK (current_epoch >= 1),
    live_epochs      bigint[]         NOT NULL DEFAULT ARRAY[1]::bigint[],
    frozen_move_id   text COLLATE "C",
    frozen_target    text COLLATE "C",
    frozen_at        bigint,
    retired_move_id  text COLLATE "C",
    retired_target   text COLLATE "C",
    retired_at       bigint,
    retired_complete boolean          NOT NULL DEFAULT false,
    store_id         text COLLATE "C" NOT NULL
);

CREATE TABLE IF NOT EXISTS {s}.documents (
    id_lookup     bytea            PRIMARY KEY,
    rev           bigint           NOT NULL,
    epoch         bigint           NOT NULL,
    collection    text COLLATE "C" NOT NULL,
    doc_type      text COLLATE "C" NOT NULL,
    status        text COLLATE "C" NOT NULL,
    sensitivity   text COLLATE "C" NOT NULL,
    flags         integer          NOT NULL DEFAULT 0,
    padded_size   bigint           NOT NULL,
    updated_at    bigint           NOT NULL,
    trace_id      text COLLATE "C",
    access        bytea[]          NOT NULL,
    wrapped_key   bytea            NOT NULL,
    sealed_id     bytea            NOT NULL,
    sealed_body   bytea            NOT NULL,
    sealed_meta   bytea            NOT NULL,
    sealed_mirror bytea            NOT NULL
);
CREATE INDEX IF NOT EXISTS documents_access_gin ON {s}.documents USING gin (access);
CREATE INDEX IF NOT EXISTS documents_epoch_idx ON {s}.documents (epoch);
CREATE INDEX IF NOT EXISTS documents_collection_idx ON {s}.documents (collection);
CREATE INDEX IF NOT EXISTS documents_type_idx ON {s}.documents (doc_type);

CREATE TABLE IF NOT EXISTS {s}.records (
    ns            text COLLATE "C" NOT NULL,
    kind          text COLLATE "C" NOT NULL,
    id_lookup     bytea            NOT NULL,
    rev           bigint           NOT NULL,
    epoch         bigint           NOT NULL,
    updated_at    bigint           NOT NULL,
    trace_id      text COLLATE "C",
    access        bytea[]          NOT NULL,
    wrapped_key   bytea            NOT NULL,
    sealed_id     bytea            NOT NULL,
    sealed_body   bytea            NOT NULL,
    sealed_meta   bytea            NOT NULL,
    sealed_mirror bytea            NOT NULL,
    rec_uid       bigint           GENERATED ALWAYS AS IDENTITY NOT NULL,
    PRIMARY KEY (ns, kind, id_lookup)
);
CREATE UNIQUE INDEX IF NOT EXISTS records_rec_uid_uidx ON {s}.records (rec_uid);
CREATE INDEX IF NOT EXISTS records_access_gin ON {s}.records USING gin (access);
CREATE INDEX IF NOT EXISTS records_epoch_idx ON {s}.records (epoch);

CREATE TABLE IF NOT EXISTS {s}.changes (
    rev           bigint           PRIMARY KEY,
    kind          text COLLATE "C" NOT NULL,
    epoch         bigint           NOT NULL,
    target_lookup bytea            NOT NULL,
    trace_id      text COLLATE "C",
    at            bigint           NOT NULL,
    access        bytea[]          NOT NULL,
    wrapped_key   bytea            NOT NULL,
    sealed_target bytea            NOT NULL,
    sealed_meta   bytea            NOT NULL,
    sealed_mirror bytea            NOT NULL
);
CREATE INDEX IF NOT EXISTS changes_access_gin ON {s}.changes USING gin (access);
CREATE INDEX IF NOT EXISTS changes_epoch_idx ON {s}.changes (epoch);
CREATE INDEX IF NOT EXISTS changes_trace_idx ON {s}.changes (trace_id, rev) WHERE trace_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS {s}.graph_nodes (
    origin_lookup bytea            NOT NULL,
    node_lookup   bytea            NOT NULL,
    kind          text COLLATE "C" NOT NULL,
    epoch         bigint           NOT NULL,
    access        bytea[]          NOT NULL,
    wrapped_key   bytea            NOT NULL,
    sealed_origin bytea            NOT NULL,
    sealed_node   bytea            NOT NULL,
    sealed_label  bytea            NOT NULL,
    sealed_mirror bytea            NOT NULL,
    PRIMARY KEY (origin_lookup, node_lookup)
);
CREATE INDEX IF NOT EXISTS graph_nodes_access_gin ON {s}.graph_nodes USING gin (access);
CREATE INDEX IF NOT EXISTS graph_nodes_lookup_idx ON {s}.graph_nodes (node_lookup, origin_lookup);
CREATE INDEX IF NOT EXISTS graph_nodes_epoch_idx ON {s}.graph_nodes (epoch);

CREATE TABLE IF NOT EXISTS {s}.graph_edges (
    origin_lookup bytea            NOT NULL,
    from_lookup   bytea            NOT NULL,
    to_lookup     bytea            NOT NULL,
    kind          text COLLATE "C" NOT NULL,
    weight        bigint           NOT NULL,
    epoch         bigint           NOT NULL,
    access        bytea[]          NOT NULL,
    wrapped_key   bytea            NOT NULL,
    sealed_edge   bytea            NOT NULL,
    sealed_mirror bytea            NOT NULL,
    PRIMARY KEY (origin_lookup, from_lookup, to_lookup, kind)
);
CREATE INDEX IF NOT EXISTS graph_edges_access_gin ON {s}.graph_edges USING gin (access);
CREATE INDEX IF NOT EXISTS graph_edges_from_idx ON {s}.graph_edges (from_lookup, kind);
CREATE INDEX IF NOT EXISTS graph_edges_to_idx ON {s}.graph_edges (to_lookup, kind);
CREATE INDEX IF NOT EXISTS graph_edges_epoch_idx ON {s}.graph_edges (epoch);

CREATE TABLE IF NOT EXISTS {s}.graph_applied (
    id  smallint PRIMARY KEY CHECK (id = 1),
    rev bigint   NOT NULL DEFAULT 0 CHECK (rev >= 0)
);

CREATE TABLE IF NOT EXISTS {s}.index_meta (
    id         smallint PRIMARY KEY CHECK (id = 1),
    generation bigint   NOT NULL DEFAULT 0 CHECK (generation >= 0),
    applied_rev bigint  NOT NULL DEFAULT 0 CHECK (applied_rev >= 0),
    updated_at bigint   NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS {s}.index_atomic (
    name_lookup   bytea  PRIMARY KEY,
    epoch         bigint NOT NULL,
    generation    bigint NOT NULL,
    wrapped_key   bytea  NOT NULL,
    sealed_name   bytea  NOT NULL,
    sealed_bytes  bytea  NOT NULL,
    sealed_mirror bytea  NOT NULL
);
CREATE INDEX IF NOT EXISTS index_atomic_epoch_idx ON {s}.index_atomic (epoch);

CREATE TABLE IF NOT EXISTS {s}.index_files (
    name_lookup   bytea  PRIMARY KEY,
    size_bytes    bigint NOT NULL CHECK (size_bytes >= 0),
    chunk_count   integer NOT NULL CHECK (chunk_count >= 0),
    epoch         bigint NOT NULL,
    deleted_at    bigint,
    wrapped_key   bytea  NOT NULL,
    sealed_name   bytea  NOT NULL,
    sealed_mirror bytea  NOT NULL
);
CREATE INDEX IF NOT EXISTS index_files_epoch_idx ON {s}.index_files (epoch);
CREATE INDEX IF NOT EXISTS index_files_deleted_idx ON {s}.index_files (deleted_at) WHERE deleted_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS {s}.index_chunks (
    name_lookup  bytea   NOT NULL REFERENCES {s}.index_files (name_lookup) ON DELETE CASCADE,
    chunk_index  integer NOT NULL CHECK (chunk_index >= 0),
    epoch        bigint  NOT NULL,
    sealed_bytes bytea   NOT NULL,
    PRIMARY KEY (name_lookup, chunk_index)
);
CREATE INDEX IF NOT EXISTS index_chunks_epoch_idx ON {s}.index_chunks (epoch);

CREATE TABLE IF NOT EXISTS {s}.memory_partitions (
    partition_id  bytea   PRIMARY KEY,
    epoch         bigint  NOT NULL,
    access        bytea[] NOT NULL,
    wrapped_key   bytea   NOT NULL,
    sealed_access bytea   NOT NULL,
    sealed_mirror bytea   NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_partitions_access_gin ON {s}.memory_partitions USING gin (access);
CREATE INDEX IF NOT EXISTS memory_partitions_epoch_idx ON {s}.memory_partitions (epoch);

CREATE TABLE IF NOT EXISTS {s}.memory_keys (
    record_lookup bytea   PRIMARY KEY,
    partition_id  bytea   NOT NULL,
    epoch         bigint  NOT NULL,
    access        bytea[] NOT NULL,
    wrapped_key   bytea   NOT NULL,
    sealed_mirror bytea   NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_keys_access_gin ON {s}.memory_keys USING gin (access);
CREATE INDEX IF NOT EXISTS memory_keys_epoch_idx ON {s}.memory_keys (epoch);

CREATE TABLE IF NOT EXISTS {s}.memory_records (
    record_lookup      bytea            PRIMARY KEY,
    partition_id       bytea            NOT NULL,
    epoch              bigint           NOT NULL,
    class              text COLLATE "C" NOT NULL,
    owner_lookup       bytea            NOT NULL,
    project_lookup     bytea,
    agent_id_lookup    bytea,
    agent_lookup       bytea,
    session_lookup     bytea,
    capture_key_lookup bytea,
    content_hash_lookup bytea,
    tags               bytea[]          NOT NULL DEFAULT ARRAY[]::bytea[],
    flags              integer          NOT NULL DEFAULT 0,
    flagged            boolean          NOT NULL DEFAULT false,
    expires_at         bigint           NOT NULL,
    created_rev        bigint           NOT NULL,
    stored_bytes       bigint           NOT NULL,
    sensitivity        text COLLATE "C" NOT NULL,
    aad_version        smallint         NOT NULL DEFAULT 2,
    access             bytea[]          NOT NULL,
    sealed_record      bytea            NOT NULL,
    sealed_mirror      bytea            NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_records_access_gin ON {s}.memory_records USING gin (access);
CREATE INDEX IF NOT EXISTS memory_records_tags_gin ON {s}.memory_records USING gin (tags);
CREATE INDEX IF NOT EXISTS memory_records_owner_idx ON {s}.memory_records (owner_lookup, class);
CREATE INDEX IF NOT EXISTS memory_records_expiry_idx ON {s}.memory_records (expires_at);
CREATE INDEX IF NOT EXISTS memory_records_epoch_idx ON {s}.memory_records (epoch);

CREATE TABLE IF NOT EXISTS {s}.memory_versions (
    record_lookup  bytea            NOT NULL,
    record_version bigint           NOT NULL,
    partition_id   bytea            NOT NULL,
    epoch          bigint           NOT NULL,
    valid_from     bigint           NOT NULL,
    valid_until    bigint,
    recorded_at    bigint           NOT NULL,
    recorded_until bigint,
    authority      text COLLATE "C" NOT NULL,
    inv_at         bigint,
    subject_tokens integer          NOT NULL DEFAULT 0,
    tags_tokens    integer          NOT NULL DEFAULT 0,
    text_tokens    integer          NOT NULL DEFAULT 0,
    aad_version    smallint         NOT NULL DEFAULT 2,
    access         bytea[]          NOT NULL,
    sealed_version bytea            NOT NULL,
    sealed_mirror  bytea            NOT NULL,
    PRIMARY KEY (record_lookup, record_version)
);
CREATE INDEX IF NOT EXISTS memory_versions_access_gin ON {s}.memory_versions USING gin (access);
CREATE INDEX IF NOT EXISTS memory_versions_current_idx ON {s}.memory_versions (record_lookup) WHERE recorded_until IS NULL;
CREATE INDEX IF NOT EXISTS memory_versions_epoch_idx ON {s}.memory_versions (epoch);

CREATE TABLE IF NOT EXISTS {s}.memory_terms (
    record_lookup  bytea   NOT NULL,
    record_version bigint  NOT NULL,
    column_idx     smallint NOT NULL CHECK (column_idx BETWEEN 0 AND 2),
    partition_id   bytea   NOT NULL,
    epoch          bigint  NOT NULL,
    access         bytea[] NOT NULL,
    terms          bytea[] NOT NULL,
    prefixes       bytea[] NOT NULL,
    PRIMARY KEY (record_lookup, record_version, column_idx)
);
CREATE INDEX IF NOT EXISTS memory_terms_access_gin ON {s}.memory_terms USING gin (access);
CREATE INDEX IF NOT EXISTS memory_terms_terms_gin ON {s}.memory_terms USING gin (terms);
CREATE INDEX IF NOT EXISTS memory_terms_prefixes_gin ON {s}.memory_terms USING gin (prefixes);
CREATE INDEX IF NOT EXISTS memory_terms_epoch_idx ON {s}.memory_terms (epoch);

CREATE TABLE IF NOT EXISTS {s}.memory_changes (
    rev            bigint           PRIMARY KEY,
    kind           text COLLATE "C" NOT NULL,
    epoch          bigint           NOT NULL,
    record_lookup  bytea            NOT NULL,
    record_version bigint           NOT NULL,
    owner_lookup   bytea            NOT NULL,
    trace_id       text COLLATE "C",
    at             bigint           NOT NULL,
    bytes          bigint           NOT NULL,
    access         bytea[]          NOT NULL,
    wrapped_key    bytea            NOT NULL,
    sealed_change  bytea            NOT NULL,
    sealed_mirror  bytea            NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_changes_access_gin ON {s}.memory_changes USING gin (access);
CREATE INDEX IF NOT EXISTS memory_changes_epoch_idx ON {s}.memory_changes (epoch);
CREATE INDEX IF NOT EXISTS memory_changes_trace_idx ON {s}.memory_changes (trace_id, rev) WHERE trace_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS {s}.memory_markers (
    record_lookup bytea            PRIMARY KEY,
    kind          text COLLATE "C" NOT NULL,
    epoch         bigint           NOT NULL,
    created_at    bigint           NOT NULL,
    trace_id      text COLLATE "C",
    wrapped_key   bytea            NOT NULL,
    sealed_marker bytea            NOT NULL,
    sealed_mirror bytea            NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_markers_epoch_idx ON {s}.memory_markers (epoch);

CREATE TABLE IF NOT EXISTS {s}.memory_erase_requests (
    request_id    text COLLATE "C" PRIMARY KEY,
    target_lookup bytea            NOT NULL,
    plan_hash     bytea            NOT NULL,
    epoch         bigint           NOT NULL,
    created_at    bigint           NOT NULL,
    expires_at    bigint           NOT NULL,
    wrapped_key   bytea            NOT NULL,
    sealed_eraser bytea            NOT NULL,
    sealed_mirror bytea            NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_erase_requests_expiry_idx ON {s}.memory_erase_requests (expires_at);
CREATE INDEX IF NOT EXISTS memory_erase_requests_epoch_idx ON {s}.memory_erase_requests (epoch);

CREATE TABLE IF NOT EXISTS {s}.memory_erasure_outbox (
    seq           bigint           PRIMARY KEY,
    instance_id   text COLLATE "C" NOT NULL,
    epoch         bigint           NOT NULL,
    created_at    bigint           NOT NULL,
    swept_at      bigint,
    wrapped_key   bytea            NOT NULL,
    sealed_notice bytea            NOT NULL,
    sealed_mirror bytea            NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_erasure_outbox_pending_idx ON {s}.memory_erasure_outbox (instance_id, seq) WHERE swept_at IS NULL;
CREATE INDEX IF NOT EXISTS memory_erasure_outbox_epoch_idx ON {s}.memory_erasure_outbox (epoch);

CREATE TABLE IF NOT EXISTS {s}.record_kinds (
    ns          text COLLATE "C" NOT NULL,
    kind        text COLLATE "C" NOT NULL,
    decl_hash   text COLLATE "C" NOT NULL,
    decl_json   text COLLATE "C" NOT NULL,
    stale       boolean          NOT NULL DEFAULT false,
    generation  bigint           NOT NULL DEFAULT 1,
    postings    bigint           NOT NULL DEFAULT 0 CHECK (postings >= 0),
    updated_rev bigint           NOT NULL DEFAULT 0 CHECK (updated_rev >= 0),
    PRIMARY KEY (ns, kind)
);

CREATE TABLE IF NOT EXISTS {s}.record_lane_meta (
    id        smallint PRIMARY KEY CHECK (id = 1),
    next_lane bigint   NOT NULL DEFAULT 0 CHECK (next_lane >= 0)
);

CREATE TABLE IF NOT EXISTS {s}.doc_standing (
    id_lookup     bytea  PRIMARY KEY,
    epoch         bigint NOT NULL,
    wrapped_key   bytea  NOT NULL,
    sealed_attest bytea  NOT NULL,
    sealed_mirror bytea  NOT NULL
);
CREATE INDEX IF NOT EXISTS doc_standing_epoch_idx ON {s}.doc_standing (epoch);

CREATE TABLE IF NOT EXISTS {s}.record_lane (
    lane                bigint           PRIMARY KEY,
    rec_uid             bigint           NOT NULL UNIQUE REFERENCES {s}.records (rec_uid) ON DELETE CASCADE,
    ns                  text COLLATE "C" NOT NULL,
    kind                text COLLATE "C" NOT NULL,
    id_lookup           bytea            NOT NULL,
    epoch               bigint           NOT NULL,
    rev                 bigint           NOT NULL,
    created_rev         bigint           NOT NULL,
    created_at          bigint           NOT NULL,
    updated_at          bigint           NOT NULL,
    match_digest_lookup bytea,
    n0                  integer          NOT NULL DEFAULT 0,
    n1                  integer          NOT NULL DEFAULT 0,
    n2                  integer          NOT NULL DEFAULT 0,
    n3                  integer          NOT NULL DEFAULT 0,
    affirmed_seq        bigint,
    access              bytea[]          NOT NULL,
    wrapped_key         bytea            NOT NULL,
    sealed_lane         bytea            NOT NULL,
    sealed_mirror       bytea            NOT NULL,
    UNIQUE (ns, kind, id_lookup)
);
CREATE INDEX IF NOT EXISTS record_lane_kind_match_idx ON {s}.record_lane (ns, kind, match_digest_lookup) WHERE match_digest_lookup IS NOT NULL;
CREATE INDEX IF NOT EXISTS record_lane_kind_recent_idx ON {s}.record_lane (ns, kind, created_rev DESC, lane DESC);
CREATE INDEX IF NOT EXISTS record_lane_access_gin ON {s}.record_lane USING gin (access);
CREATE INDEX IF NOT EXISTS record_lane_epoch_idx ON {s}.record_lane (epoch);

CREATE TABLE IF NOT EXISTS {s}.record_terms (
    ns          text COLLATE "C" NOT NULL,
    kind        text COLLATE "C" NOT NULL,
    field       smallint         NOT NULL,
    term_lookup bytea            NOT NULL,
    lane        bigint           NOT NULL REFERENCES {s}.record_lane (lane) ON DELETE CASCADE,
    tf          integer          NOT NULL,
    epoch       bigint           NOT NULL,
    access      bytea[]          NOT NULL,
    PRIMARY KEY (ns, kind, field, term_lookup, lane)
);
CREATE INDEX IF NOT EXISTS record_terms_lane_idx ON {s}.record_terms (lane);
CREATE INDEX IF NOT EXISTS record_terms_access_gin ON {s}.record_terms USING gin (access);
CREATE INDEX IF NOT EXISTS record_terms_epoch_idx ON {s}.record_terms (epoch);

CREATE TABLE IF NOT EXISTS {s}.record_keys (
    ns           text COLLATE "C" NOT NULL,
    kind         text COLLATE "C" NOT NULL,
    key_pos      smallint         NOT NULL,
    value_lookup bytea            NOT NULL,
    lane         bigint           NOT NULL REFERENCES {s}.record_lane (lane) ON DELETE CASCADE,
    epoch        bigint           NOT NULL,
    access       bytea[]          NOT NULL,
    PRIMARY KEY (ns, kind, key_pos, value_lookup, lane)
);
CREATE INDEX IF NOT EXISTS record_keys_lane_idx ON {s}.record_keys (lane);
CREATE INDEX IF NOT EXISTS record_keys_access_gin ON {s}.record_keys USING gin (access);
CREATE INDEX IF NOT EXISTS record_keys_epoch_idx ON {s}.record_keys (epoch);

CREATE TABLE IF NOT EXISTS {s}.record_vectors (
    lane          bigint           NOT NULL REFERENCES {s}.record_lane (lane) ON DELETE CASCADE,
    model         text COLLATE "C" NOT NULL,
    epoch         bigint           NOT NULL,
    dims          integer          NOT NULL,
    access        bytea[]          NOT NULL,
    wrapped_key   bytea            NOT NULL,
    sealed_vector bytea            NOT NULL,
    sealed_mirror bytea            NOT NULL,
    PRIMARY KEY (lane, model)
);
CREATE INDEX IF NOT EXISTS record_vectors_access_gin ON {s}.record_vectors USING gin (access);
CREATE INDEX IF NOT EXISTS record_vectors_epoch_idx ON {s}.record_vectors (epoch);

CREATE TABLE IF NOT EXISTS {s}.record_evidence (
    lane            bigint   PRIMARY KEY REFERENCES {s}.record_lane (lane) ON DELETE CASCADE,
    epoch           bigint   NOT NULL,
    doc_lookup      bytea    NOT NULL,
    verbatim        boolean  NOT NULL,
    access          bytea[]  NOT NULL,
    wrapped_key     bytea    NOT NULL,
    sealed_evidence bytea    NOT NULL,
    sealed_mirror   bytea    NOT NULL
);
CREATE INDEX IF NOT EXISTS record_evidence_doc_idx ON {s}.record_evidence (doc_lookup);
CREATE INDEX IF NOT EXISTS record_evidence_access_gin ON {s}.record_evidence USING gin (access);
CREATE INDEX IF NOT EXISTS record_evidence_epoch_idx ON {s}.record_evidence (epoch);

CREATE TABLE IF NOT EXISTS {s}.record_decisions (
    seq             bigint           PRIMARY KEY,
    ns              text COLLATE "C" NOT NULL,
    kind            text COLLATE "C" NOT NULL,
    id_lookup       bytea            NOT NULL,
    epoch           bigint           NOT NULL,
    decision        text COLLATE "C" NOT NULL CHECK (decision IN ('affirm', 'withdraw')),
    by_lookup       bytea            NOT NULL,
    at              bigint           NOT NULL,
    trace_id        text COLLATE "C",
    access          bytea[]          NOT NULL,
    wrapped_key     bytea            NOT NULL,
    sealed_decision bytea            NOT NULL,
    sealed_mirror   bytea            NOT NULL
);
CREATE INDEX IF NOT EXISTS record_decisions_record_idx ON {s}.record_decisions (ns, kind, id_lookup, seq);
CREATE INDEX IF NOT EXISTS record_decisions_access_gin ON {s}.record_decisions USING gin (access);
CREATE INDEX IF NOT EXISTS record_decisions_epoch_idx ON {s}.record_decisions (epoch);

CREATE TABLE IF NOT EXISTS {s}.record_charges (
    lane             bigint           PRIMARY KEY REFERENCES {s}.record_lane (lane) ON DELETE CASCADE,
    ns               text COLLATE "C" NOT NULL,
    kind             text COLLATE "C" NOT NULL,
    principal_lookup bytea            NOT NULL,
    postings         bigint           NOT NULL CHECK (postings >= 0),
    epoch            bigint           NOT NULL,
    wrapped_key      bytea            NOT NULL,
    sealed_mirror    bytea            NOT NULL
);
CREATE INDEX IF NOT EXISTS record_charges_principal_idx ON {s}.record_charges (ns, kind, principal_lookup);
CREATE INDEX IF NOT EXISTS record_charges_epoch_idx ON {s}.record_charges (epoch);
"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schema_name_is_deterministic_fixed_length_and_keyed() {
        let key_a = [0x11u8; 32];
        let key_b = [0x22u8; 32];
        let s1 = SchemaName::for_space(&key_a, "alpha");
        let s2 = SchemaName::for_space(&key_a, "alpha");
        let s3 = SchemaName::for_space(&key_a, "beta");
        let s4 = SchemaName::for_space(&key_b, "alpha");
        let state = SchemaName::for_space(&key_a, STATE_SPACE_NAME);

        assert_eq!(s1, s2);
        assert_ne!(s1, s3);
        assert_ne!(s1, s4);
        assert_ne!(s1, state);
        assert_eq!(s1.as_str().len(), 29);
        assert!(s1.as_str().starts_with("us_"));
        assert!(!s1.as_str().contains("alpha"));
        assert!(SchemaName::parse(s1.as_str()).is_ok());
        assert!(SchemaName::parse(state.as_str()).is_ok());
    }

    #[test]
    fn schema_name_parse_rejects_malformed_and_injection() {
        for bad in [
            "",
            "umbel_meta",
            "us_short",
            "us_aaaaaaaaaaaaaaaaaaaaaaaaaaa", // 27 chars
            "us_AAAAAAAAAAAAAAAAAAAAAAAAAA",  // uppercase
            "us_0189aaaaaaaaaaaaaaaaaaaaaa",  // invalid base32 digits 0,1,8,9
            "us_aaaaaaaaaaaaaaaaaaaaaaaaa;",
            "public",
        ] {
            assert!(SchemaName::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn space_tables_count_matches_spec_section_4_3_and_4_5() {
        assert_eq!(META_TABLES.len(), 6);
        assert_eq!(SPACE_ACCESS_TABLES.len(), 17);
        assert_eq!(SPACE_SHARED_TABLES.len(), 9);
        assert_eq!(SPACE_PRIVILEGED_TABLES.len(), 4);
        assert_eq!(all_space_tables().len(), 30);
        // Zero jsonb columns anywhere in v2 DDL (section 4.3, I1).
        let sample = SchemaName::for_space(&[0u8; 32], "sample");
        let meta_lower = meta_tables_ddl().to_ascii_lowercase();
        let space_lower = space_tables_ddl(&sample).to_ascii_lowercase();
        assert!(!meta_lower.contains("jsonb"));
        assert!(!space_lower.contains("jsonb"));
    }
}
