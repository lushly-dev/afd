//! `@state` schema DDL, idempotent admin-role migration, least-privilege runtime grants, and
//! forced per-command RLS inspection (phase 6 specification, sections 4.5, 4.10, 5.3 and 5.6).

use std::sync::Arc;

use tokio_postgres::Transaction;
use umbel_store::StoreError;

use crate::connect::{PgAdminConnection, PgPool};
use crate::error::map_pg_error;
use crate::keyservice::now_ms;
use crate::migrate::{
    MigrationReport, MigrationStatus, RlsCheckReport, RlsKind, acquire_migration_lock,
    apply_rls_policies, check_rls_entries, ensure_meta_schema_current, verify_tables_rls_in_tx,
};
use crate::schema::{SCHEMA_VERSION, SchemaName, quote_ident, validate_pg_name};
use crate::tx::{TxMode, begin_write_tx};

/// `@state` tables governed by per-row `access bytea[]` forced RLS (`umbel.reader` in `read`
/// mode; section 5.3).
pub const STATE_ACCESS_TABLES: &[&str] = &["events"];

/// `@state` tables with no per-row access filter, admitted under any declared `umbel.mode` for
/// reads and privileged modes (`derivation`, `admin`, `rotation`, `erase`) for writes.
pub const STATE_SHARED_TABLES: &[&str] = &[
    "head",
    "event_heads",
    "journal",
    "cursors",
    "nonces",
    "limit_hits",
    "limit_bytes",
    "limit_delete_gen",
    "person_decisions",
    "person_logins",
    "tasks",
    "usage_events",
    "usage_drops",
    "deployment_instances",
];

/// Every epoch-bearing table in the `@state` schema (rotated and reference-checked by
/// [`super::PgStateKeyAdmin`]).
pub const STATE_EPOCH_TABLES: &[&str] = &[
    "event_heads",
    "journal",
    "events",
    "cursors",
    "nonces",
    "limit_hits",
    "limit_bytes",
    "person_decisions",
    "person_logins",
    "tasks",
    "usage_events",
    "usage_drops",
    "deployment_instances",
];

/// Every table in the `@state` schema, in creation order.
#[must_use]
pub fn all_state_tables() -> Vec<&'static str> {
    let mut out = Vec::with_capacity(STATE_SHARED_TABLES.len() + STATE_ACCESS_TABLES.len());
    out.extend_from_slice(STATE_SHARED_TABLES);
    out.extend_from_slice(STATE_ACCESS_TABLES);
    out
}

/// DDL creating all 15 `@state` schema tables and indexes (zero `jsonb`, `COLLATE "C"`, `bigint`
/// millisecond timestamps).
pub(crate) fn state_tables_ddl(schema: &SchemaName) -> String {
    let s = schema.as_str();
    format!(
        r#"
CREATE TABLE IF NOT EXISTS {s}.head (
    id            smallint         PRIMARY KEY CHECK (id = 1),
    journal_seq   bigint           NOT NULL DEFAULT 0 CHECK (journal_seq >= 0),
    current_epoch bigint           NOT NULL DEFAULT 1 CHECK (current_epoch >= 1),
    live_epochs   bigint[]         NOT NULL DEFAULT ARRAY[1]::bigint[],
    store_id      text COLLATE "C" NOT NULL,
    updated_at    bigint           NOT NULL
);

CREATE TABLE IF NOT EXISTS {s}.event_heads (
    space_lookup     bytea  PRIMARY KEY,
    epoch            bigint NOT NULL CHECK (epoch >= 1),
    last_event_seq   bigint NOT NULL DEFAULT 0 CHECK (last_event_seq >= 0),
    last_journal_seq bigint NOT NULL DEFAULT 0 CHECK (last_journal_seq >= 0),
    wrapped_key      bytea  NOT NULL,
    sealed_mirror    bytea  NOT NULL,
    updated_at       bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS event_heads_epoch ON {s}.event_heads (epoch);

CREATE TABLE IF NOT EXISTS {s}.journal (
    seq           bigint           PRIMARY KEY CHECK (seq >= 1),
    epoch         bigint           NOT NULL CHECK (epoch >= 1),
    trace_id      text COLLATE "C",
    at_ms         bigint           NOT NULL,
    wrapped_key   bytea            NOT NULL,
    sealed_mirror bytea            NOT NULL,
    sealed_line   bytea            NOT NULL
);
CREATE INDEX IF NOT EXISTS journal_epoch ON {s}.journal (epoch);

CREATE TABLE IF NOT EXISTS {s}.events (
    space_lookup  bytea            NOT NULL,
    seq           bigint           NOT NULL CHECK (seq >= 1),
    journal_seq   bigint           NOT NULL CHECK (journal_seq >= 1),
    epoch         bigint           NOT NULL CHECK (epoch >= 1),
    trace_id      text COLLATE "C",
    at_ms         bigint           NOT NULL,
    access        bytea[]          NOT NULL,
    wrapped_key   bytea            NOT NULL,
    sealed_mirror bytea            NOT NULL,
    sealed_event  bytea            NOT NULL,
    PRIMARY KEY (space_lookup, seq)
);
CREATE INDEX IF NOT EXISTS events_epoch ON {s}.events (epoch);
CREATE INDEX IF NOT EXISTS events_access_gin ON {s}.events USING GIN (access);

CREATE TABLE IF NOT EXISTS {s}.cursors (
    space_lookup  bytea  NOT NULL,
    key_lookup    bytea  NOT NULL,
    epoch         bigint NOT NULL CHECK (epoch >= 1),
    updated_at    bigint NOT NULL,
    wrapped_key   bytea  NOT NULL,
    sealed_mirror bytea  NOT NULL,
    sealed_record bytea  NOT NULL,
    PRIMARY KEY (space_lookup, key_lookup)
);
CREATE INDEX IF NOT EXISTS cursors_epoch ON {s}.cursors (epoch);

CREATE TABLE IF NOT EXISTS {s}.nonces (
    key_lookup     bytea  PRIMARY KEY,
    epoch          bigint NOT NULL CHECK (epoch >= 1),
    at_ms          bigint NOT NULL,
    expires_ms     bigint NOT NULL,
    wrapped_key    bytea  NOT NULL,
    sealed_mirror  bytea  NOT NULL,
    sealed_payload bytea  NOT NULL
);
CREATE INDEX IF NOT EXISTS nonces_expires ON {s}.nonces (expires_ms);
CREATE INDEX IF NOT EXISTS nonces_epoch ON {s}.nonces (epoch);

CREATE TABLE IF NOT EXISTS {s}.limit_hits (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    key_lookup    bytea  NOT NULL,
    epoch         bigint NOT NULL CHECK (epoch >= 1),
    at_ms         bigint NOT NULL,
    expires_ms    bigint NOT NULL,
    wrapped_key   bytea  NOT NULL,
    sealed_mirror bytea  NOT NULL,
    sealed_key    bytea  NOT NULL,
    write_xid     xid8   NOT NULL DEFAULT '0'::xid8
);
CREATE INDEX IF NOT EXISTS limit_hits_key_at ON {s}.limit_hits (key_lookup, at_ms);
CREATE INDEX IF NOT EXISTS limit_hits_expires ON {s}.limit_hits (expires_ms);
CREATE INDEX IF NOT EXISTS limit_hits_epoch ON {s}.limit_hits (epoch);

CREATE TABLE IF NOT EXISTS {s}.limit_bytes (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    key_lookup    bytea  NOT NULL,
    epoch         bigint NOT NULL CHECK (epoch >= 1),
    at_ms         bigint NOT NULL,
    expires_ms    bigint NOT NULL,
    wrapped_key   bytea  NOT NULL,
    sealed_mirror bytea  NOT NULL,
    sealed_key    bytea  NOT NULL,
    write_xid     xid8   NOT NULL DEFAULT '0'::xid8
);
CREATE INDEX IF NOT EXISTS limit_bytes_key_at ON {s}.limit_bytes (key_lookup, at_ms);
CREATE INDEX IF NOT EXISTS limit_bytes_expires ON {s}.limit_bytes (expires_ms);
CREATE INDEX IF NOT EXISTS limit_bytes_epoch ON {s}.limit_bytes (epoch);

CREATE TABLE IF NOT EXISTS {s}.limit_delete_gen (
    table_kind smallint NOT NULL CHECK (table_kind IN (1, 2)),
    bucket     smallint NOT NULL CHECK (bucket >= 0 AND bucket < 256),
    gen        bigint   NOT NULL DEFAULT 0 CHECK (gen >= 0),
    PRIMARY KEY (table_kind, bucket)
);

CREATE TABLE IF NOT EXISTS {s}.person_decisions (
    id_lookup      bytea            PRIMARY KEY,
    call_lookup    bytea            NOT NULL,
    subject_lookup bytea            NOT NULL,
    epoch          bigint           NOT NULL CHECK (epoch >= 1),
    status         text COLLATE "C" NOT NULL,
    created_ms     bigint           NOT NULL,
    expires_ms     bigint           NOT NULL,
    decided_ms     bigint,
    wrapped_key    bytea            NOT NULL,
    sealed_mirror  bytea            NOT NULL,
    sealed_body    bytea            NOT NULL
);
CREATE INDEX IF NOT EXISTS person_decisions_call ON {s}.person_decisions (call_lookup, created_ms DESC);
CREATE INDEX IF NOT EXISTS person_decisions_subject ON {s}.person_decisions (subject_lookup, created_ms ASC);
CREATE INDEX IF NOT EXISTS person_decisions_expires ON {s}.person_decisions (expires_ms);
CREATE INDEX IF NOT EXISTS person_decisions_epoch ON {s}.person_decisions (epoch);

CREATE TABLE IF NOT EXISTS {s}.person_logins (
    id_lookup       bytea            PRIMARY KEY,
    decision_lookup bytea            NOT NULL,
    browser_lookup  bytea            NOT NULL,
    kind_lookup     bytea            NOT NULL,
    epoch           bigint           NOT NULL CHECK (epoch >= 1),
    status          text COLLATE "C" NOT NULL,
    created_ms      bigint           NOT NULL,
    expires_ms      bigint           NOT NULL,
    wrapped_key     bytea            NOT NULL,
    sealed_mirror   bytea            NOT NULL,
    sealed_body     bytea            NOT NULL
);
CREATE INDEX IF NOT EXISTS person_logins_decision ON {s}.person_logins (decision_lookup);
CREATE INDEX IF NOT EXISTS person_logins_list ON {s}.person_logins (kind_lookup, status, expires_ms);
CREATE INDEX IF NOT EXISTS person_logins_expires ON {s}.person_logins (expires_ms);
CREATE INDEX IF NOT EXISTS person_logins_epoch ON {s}.person_logins (epoch);

CREATE TABLE IF NOT EXISTS {s}.tasks (
    id_lookup      bytea  PRIMARY KEY,
    owner_lookup   bytea  NOT NULL,
    epoch          bigint NOT NULL CHECK (epoch >= 1),
    status_lookup  bytea  NOT NULL,
    created_ms     bigint NOT NULL,
    updated_ms     bigint NOT NULL,
    expires_ms     bigint NOT NULL,
    lease_until_ms bigint,
    wrapped_key    bytea  NOT NULL,
    sealed_mirror  bytea  NOT NULL,
    sealed_body    bytea  NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_owner_status ON {s}.tasks (owner_lookup, status_lookup, updated_ms);
CREATE INDEX IF NOT EXISTS tasks_expires ON {s}.tasks (expires_ms);
CREATE INDEX IF NOT EXISTS tasks_lease ON {s}.tasks (status_lookup, lease_until_ms);
CREATE INDEX IF NOT EXISTS tasks_epoch ON {s}.tasks (epoch);

CREATE TABLE IF NOT EXISTS {s}.usage_events (
    seq           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    id_lookup     bytea  NOT NULL UNIQUE,
    owner_lookup  bytea,
    task_lookup   bytea,
    epoch         bigint NOT NULL CHECK (epoch >= 1),
    at_ms         bigint NOT NULL,
    wrapped_key   bytea  NOT NULL,
    sealed_mirror bytea  NOT NULL,
    sealed_record bytea  NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_events_at ON {s}.usage_events (at_ms);
CREATE INDEX IF NOT EXISTS usage_events_owner_seq ON {s}.usage_events (owner_lookup, seq DESC) WHERE owner_lookup IS NOT NULL;
CREATE INDEX IF NOT EXISTS usage_events_task ON {s}.usage_events (task_lookup) WHERE task_lookup IS NOT NULL;
CREATE INDEX IF NOT EXISTS usage_events_epoch ON {s}.usage_events (epoch);

CREATE TABLE IF NOT EXISTS {s}.usage_drops (
    minute_ms     bigint PRIMARY KEY,
    epoch         bigint NOT NULL CHECK (epoch >= 1),
    wrapped_key   bytea  NOT NULL,
    sealed_mirror bytea  NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_drops_epoch ON {s}.usage_drops (epoch);

CREATE TABLE IF NOT EXISTS {s}.deployment_instances (
    instance_id    text COLLATE "C" PRIMARY KEY,
    epoch          bigint           NOT NULL CHECK (epoch >= 1),
    binary_version text COLLATE "C" NOT NULL,
    config_digest  text COLLATE "C" NOT NULL,
    started_at     bigint           NOT NULL,
    heartbeat_at   bigint           NOT NULL,
    wrapped_key    bytea            NOT NULL,
    sealed_mirror  bytea            NOT NULL
);
CREATE INDEX IF NOT EXISTS deployment_instances_heartbeat ON {s}.deployment_instances (heartbeat_at);
CREATE INDEX IF NOT EXISTS deployment_instances_epoch ON {s}.deployment_instances (epoch);
"#
    )
}

/// Idempotent DDL adding `write_xid`, its covering `(key_lookup, write_xid, id)` index, the
/// 512 `limit_delete_gen` seed rows (256 buckets per table kind), and the admin-owned triggers
/// that stamp `write_xid = pg_current_xact_id()` on every `INSERT`/`UPDATE` and advance
/// `limit_delete_gen` on every `DELETE`/`UPDATE`/`TRUNCATE` of `limit_hits` and `limit_bytes`.
fn limit_window_tracking_ddl(schema: &SchemaName, role_q: &str) -> String {
    let s = schema.as_str();
    format!(
        r#"
ALTER TABLE {s}.limit_hits
    ADD COLUMN IF NOT EXISTS write_xid xid8 NOT NULL DEFAULT '0'::xid8;
CREATE INDEX IF NOT EXISTS limit_hits_key_xid ON {s}.limit_hits (key_lookup, write_xid, id);
ALTER TABLE {s}.limit_bytes
    ADD COLUMN IF NOT EXISTS write_xid xid8 NOT NULL DEFAULT '0'::xid8;
CREATE INDEX IF NOT EXISTS limit_bytes_key_xid ON {s}.limit_bytes (key_lookup, write_xid, id);

INSERT INTO {s}.limit_delete_gen (table_kind, bucket, gen)
SELECT tk, b::smallint, 0::bigint
FROM (VALUES (1::smallint), (2::smallint)) AS t(tk)
CROSS JOIN pg_catalog.generate_series(0, 255) AS b
ON CONFLICT (table_kind, bucket) DO NOTHING;

CREATE OR REPLACE FUNCTION {s}.limit_stamp_write_xid()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
    NEW.write_xid := pg_catalog.pg_current_xact_id();
    RETURN NEW;
END;
$fn$;
REVOKE ALL ON FUNCTION {s}.limit_stamp_write_xid() FROM PUBLIC, {role_q};

CREATE OR REPLACE FUNCTION {s}.limit_bump_delete_gen_rows()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_kind      smallint := TG_ARGV[0]::smallint;
    v_prev_mode text     := pg_catalog.current_setting('umbel.mode', true);
    v_buckets   smallint[];
BEGIN
    SELECT pg_catalog.array_agg(DISTINCT b ORDER BY b ASC)
      INTO v_buckets
      FROM (
          SELECT CASE
                     WHEN pg_catalog.octet_length(key_lookup) OPERATOR(pg_catalog.>) 0
                     THEN pg_catalog.get_byte(key_lookup, 0)::smallint
                     ELSE 0::smallint
                 END AS b
          FROM old_rows
      ) AS buckets;
    IF v_buckets IS NOT NULL AND pg_catalog.cardinality(v_buckets) OPERATOR(pg_catalog.>) 0 THEN
        PERFORM pg_catalog.set_config('umbel.mode', 'admin', true);
        PERFORM 1
        FROM {s}.limit_delete_gen
        WHERE table_kind OPERATOR(pg_catalog.=) v_kind
          AND bucket OPERATOR(pg_catalog.=) ANY(v_buckets)
        ORDER BY bucket ASC
        FOR UPDATE;
        UPDATE {s}.limit_delete_gen
           SET gen = gen OPERATOR(pg_catalog.+) 1
         WHERE table_kind OPERATOR(pg_catalog.=) v_kind
           AND bucket OPERATOR(pg_catalog.=) ANY(v_buckets);
        PERFORM pg_catalog.set_config('umbel.mode', COALESCE(v_prev_mode, ''), true);
    END IF;
    RETURN NULL;
END;
$fn$;
REVOKE ALL ON FUNCTION {s}.limit_bump_delete_gen_rows() FROM PUBLIC, {role_q};

CREATE OR REPLACE FUNCTION {s}.limit_bump_delete_gen_trunc()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_kind      smallint := TG_ARGV[0]::smallint;
    v_prev_mode text     := pg_catalog.current_setting('umbel.mode', true);
BEGIN
    PERFORM pg_catalog.set_config('umbel.mode', 'admin', true);
    PERFORM 1
    FROM {s}.limit_delete_gen
    WHERE table_kind OPERATOR(pg_catalog.=) v_kind
    ORDER BY bucket ASC
    FOR UPDATE;
    UPDATE {s}.limit_delete_gen
       SET gen = gen OPERATOR(pg_catalog.+) 1
     WHERE table_kind OPERATOR(pg_catalog.=) v_kind;
    PERFORM pg_catalog.set_config('umbel.mode', COALESCE(v_prev_mode, ''), true);
    RETURN NULL;
END;
$fn$;
REVOKE ALL ON FUNCTION {s}.limit_bump_delete_gen_trunc() FROM PUBLIC, {role_q};

DROP TRIGGER IF EXISTS limit_hits_stamp_xid ON {s}.limit_hits;
CREATE TRIGGER limit_hits_stamp_xid
    BEFORE INSERT OR UPDATE ON {s}.limit_hits
    FOR EACH ROW EXECUTE FUNCTION {s}.limit_stamp_write_xid();

DROP TRIGGER IF EXISTS limit_hits_after_delete ON {s}.limit_hits;
CREATE TRIGGER limit_hits_after_delete
    AFTER DELETE ON {s}.limit_hits
    REFERENCING OLD TABLE AS old_rows
    FOR EACH STATEMENT EXECUTE FUNCTION {s}.limit_bump_delete_gen_rows('1');

DROP TRIGGER IF EXISTS limit_hits_after_update ON {s}.limit_hits;
CREATE TRIGGER limit_hits_after_update
    AFTER UPDATE ON {s}.limit_hits
    REFERENCING OLD TABLE AS old_rows
    FOR EACH STATEMENT EXECUTE FUNCTION {s}.limit_bump_delete_gen_rows('1');

DROP TRIGGER IF EXISTS limit_hits_after_truncate ON {s}.limit_hits;
CREATE TRIGGER limit_hits_after_truncate
    AFTER TRUNCATE ON {s}.limit_hits
    FOR EACH STATEMENT EXECUTE FUNCTION {s}.limit_bump_delete_gen_trunc('1');

DROP TRIGGER IF EXISTS limit_bytes_stamp_xid ON {s}.limit_bytes;
CREATE TRIGGER limit_bytes_stamp_xid
    BEFORE INSERT OR UPDATE ON {s}.limit_bytes
    FOR EACH ROW EXECUTE FUNCTION {s}.limit_stamp_write_xid();

DROP TRIGGER IF EXISTS limit_bytes_after_delete ON {s}.limit_bytes;
CREATE TRIGGER limit_bytes_after_delete
    AFTER DELETE ON {s}.limit_bytes
    REFERENCING OLD TABLE AS old_rows
    FOR EACH STATEMENT EXECUTE FUNCTION {s}.limit_bump_delete_gen_rows('2');

DROP TRIGGER IF EXISTS limit_bytes_after_update ON {s}.limit_bytes;
CREATE TRIGGER limit_bytes_after_update
    AFTER UPDATE ON {s}.limit_bytes
    REFERENCING OLD TABLE AS old_rows
    FOR EACH STATEMENT EXECUTE FUNCTION {s}.limit_bump_delete_gen_rows('2');

DROP TRIGGER IF EXISTS limit_bytes_after_truncate ON {s}.limit_bytes;
CREATE TRIGGER limit_bytes_after_truncate
    AFTER TRUNCATE ON {s}.limit_bytes
    FOR EACH STATEMENT EXECUTE FUNCTION {s}.limit_bump_delete_gen_trunc('2');
"#
    )
}

/// Create or idempotently migrate the `@state` schema (`us_*`) with all 15 tables, forced
/// per-command RLS policies, and least-privilege runtime grants (sections 4.5, 4.10, 5.3).
///
/// # Errors
/// [`StoreError::Invalid`] / [`StoreError::SchemaMismatch`] / [`StoreError::Corrupt`] / database
/// errors.
pub fn migrate_state(
    admin: &PgAdminConnection,
    schema: &SchemaName,
    runtime_role: &str,
    store_id: &str,
) -> Result<MigrationReport, StoreError> {
    validate_pg_name("runtime_role", runtime_role)?;
    if runtime_role == admin.user() {
        return Err(StoreError::invalid(
            "runtime_role must be distinct from the admin role (section 4.2)",
        ));
    }
    if store_id.is_empty()
        || store_id.len() > 128
        || !store_id.bytes().all(|b| b.is_ascii_graphic())
    {
        return Err(StoreError::invalid(
            "store_id must be 1 to 128 visible ASCII characters",
        ));
    }
    let schema = schema.clone();
    let runtime_role = runtime_role.to_owned();
    let store_id = store_id.to_owned();
    let client_mutex = Arc::clone(admin.client());
    admin.runtime().block_on(async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let report = migrate_state_tx(&tx, &schema, &runtime_role, &store_id).await?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(report)
    })
}

async fn migrate_state_tx(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    runtime_role: &str,
    store_id: &str,
) -> Result<MigrationReport, StoreError> {
    acquire_migration_lock(tx, schema.as_str()).await?;
    ensure_meta_schema_current(tx).await?;

    let s = schema.as_str();
    let existed: bool = tx
        .query_one(
            "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname OPERATOR(pg_catalog.=) $1)",
            &[&s],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);

    let role_q = quote_ident(runtime_role);
    tx.batch_execute(&format!(
        "CREATE SCHEMA IF NOT EXISTS {s};\n\
         REVOKE ALL ON SCHEMA {s} FROM PUBLIC;\n\
         REVOKE CREATE ON SCHEMA {s} FROM {role_q};\n\
         GRANT USAGE ON SCHEMA {s} TO {role_q};"
    ))
    .await
    .map_err(|e| map_pg_error(&e))?;

    tx.batch_execute(&state_tables_ddl(schema))
        .await
        .map_err(|e| map_pg_error(&e))?;

    for table in STATE_ACCESS_TABLES {
        apply_rls_policies(tx, s, table, RlsKind::RowAccess).await?;
    }
    for table in STATE_SHARED_TABLES {
        apply_rls_policies(tx, s, table, RlsKind::AnyDeclaredMode).await?;
    }

    tx.batch_execute(&limit_window_tracking_ddl(schema, &role_q))
        .await
        .map_err(|e| map_pg_error(&e))?;

    for table in all_state_tables() {
        let grants = if table == "limit_delete_gen" {
            // Runtime role reads `limit_delete_gen` to validate cached limit windows; only the
            // admin-owned `SECURITY DEFINER` triggers on `limit_hits`/`limit_bytes` may advance it.
            format!(
                "REVOKE ALL ON TABLE {s}.{table} FROM PUBLIC, {role_q};\n\
                 GRANT SELECT ON TABLE {s}.{table} TO {role_q};"
            )
        } else {
            format!(
                "REVOKE ALL ON TABLE {s}.{table} FROM PUBLIC, {role_q};\n\
                 GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE {s}.{table} TO {role_q};"
            )
        };
        tx.batch_execute(&grants)
            .await
            .map_err(|e| map_pg_error(&e))?;
    }
    tx.batch_execute(&format!(
        "GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA {s} TO {role_q};"
    ))
    .await
    .map_err(|e| map_pg_error(&e))?;

    let now = now_ms();
    tx.execute(
        &format!(
            "INSERT INTO {s}.head (id, journal_seq, current_epoch, live_epochs, store_id, updated_at) \
             VALUES (1, 0, 1, ARRAY[1]::bigint[], $1, $2) \
             ON CONFLICT (id) DO NOTHING"
        ),
        &[&store_id, &now],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;

    Ok(MigrationReport {
        schema: s.to_owned(),
        version: SCHEMA_VERSION,
        status: if existed {
            MigrationStatus::UpToDate
        } else {
            MigrationStatus::Created
        },
    })
}

/// Inspect forced RLS and managed policy coverage on a `@state` schema (`backends.rls`).
///
/// # Errors
/// Database errors mapped through [`StoreError`].
pub fn check_state_rls(
    pool: &PgPool,
    state_schema: &SchemaName,
) -> Result<RlsCheckReport, StoreError> {
    let s = state_schema.as_str().to_owned();
    let mut expected = Vec::with_capacity(STATE_ACCESS_TABLES.len() + STATE_SHARED_TABLES.len());
    for table in STATE_ACCESS_TABLES {
        expected.push((s.clone(), *table, RlsKind::RowAccess));
    }
    for table in STATE_SHARED_TABLES {
        expected.push((s.clone(), *table, RlsKind::AnyDeclaredMode));
    }
    check_rls_entries(pool, expected)
}

pub(crate) async fn verify_state_rotation_rls(
    tx: &Transaction<'_>,
    schema: &SchemaName,
) -> Result<(), StoreError> {
    let mut expected: Vec<(&'static str, RlsKind)> =
        Vec::with_capacity(STATE_ACCESS_TABLES.len() + STATE_SHARED_TABLES.len());
    for &t in STATE_ACCESS_TABLES {
        expected.push((t, RlsKind::RowAccess));
    }
    for &t in STATE_SHARED_TABLES {
        expected.push((t, RlsKind::AnyDeclaredMode));
    }
    verify_tables_rls_in_tx(tx, schema, expected, "migrate_state").await
}
