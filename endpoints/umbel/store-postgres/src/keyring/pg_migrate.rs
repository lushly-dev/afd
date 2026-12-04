//! Admin-only idempotent migration and schema DDL for `umbel_keyring` (phase 6 specification,
//! section 4.7; D138, D149).

use std::sync::Arc;

use tokio_postgres::Transaction;
use umbel_store::StoreError;

use crate::connect::PgAdminConnection;
use crate::error::map_pg_error;
use crate::keyservice::now_ms;
use crate::migrate::{
    MigrationReport, MigrationStatus, RlsKind, acquire_migration_lock, apply_rls_policies,
};
use crate::schema::{quote_ident, validate_pg_name};
use crate::tx::{AdvisoryNamespace, TxMode, advisory_lock_key, begin_write_tx};

/// Schema name holding the PostgreSQL keyring tables.
pub const KEYRING_SCHEMA: &str = "umbel_keyring";
/// Supported PostgreSQL keyring schema version (`2` adds `state_binding`; `3` adds
/// `move_reservations` with `SECURITY DEFINER` state-machine functions).
pub const KEYRING_SCHEMA_VERSION: u32 = 3;
/// Required key-handle prefix for period keys (disjoint from [`ROOT_KEY_PREFIX`]).
pub(crate) const PERIOD_KEY_PREFIX: &str = "umbel-p-";
/// Required key-handle prefix for root keys (disjoint from [`PERIOD_KEY_PREFIX`]).
pub(crate) const ROOT_KEY_PREFIX: &str = "umbel-root-";
/// All tables inside `umbel_keyring`.
pub const KEYRING_TABLES: &[&str] = &[
    "schema_version",
    "state",
    "period_keys",
    "epoch_keys",
    "long_lived_keys",
    "pending_key_destructions",
    "move_reservations",
    "state_binding",
];

fn keyring_tables_ddl() -> &'static str {
    r#"
CREATE TABLE IF NOT EXISTS umbel_keyring.schema_version (
    id         smallint PRIMARY KEY CHECK (id = 1),
    version    integer  NOT NULL CHECK (version >= 0),
    updated_at bigint   NOT NULL
);

CREATE TABLE IF NOT EXISTS umbel_keyring.state (
    id               smallint         PRIMARY KEY CHECK (id = 1),
    generation       bigint           NOT NULL DEFAULT 1 CHECK (generation >= 1),
    root_key_handle  text COLLATE "C" NOT NULL CHECK (root_key_handle LIKE 'umbel-root-%'),
    root_created_at  bigint           NOT NULL,
    last_verified_at bigint,
    updated_at       bigint           NOT NULL
);

CREATE TABLE IF NOT EXISTS umbel_keyring.period_keys (
    backend_id   text COLLATE "C" NOT NULL,
    period_id    bigint           NOT NULL CHECK (period_id >= 0),
    key_handle   text COLLATE "C" NOT NULL UNIQUE CHECK (key_handle LIKE 'umbel-p-%'),
    state        text COLLATE "C" NOT NULL,
    created_at   bigint           NOT NULL,
    destroyed_at bigint,
    PRIMARY KEY (backend_id, period_id)
);

CREATE TABLE IF NOT EXISTS umbel_keyring.epoch_keys (
    backend_id  text COLLATE "C" NOT NULL,
    schema_name text COLLATE "C" NOT NULL,
    epoch       bigint           NOT NULL CHECK (epoch >= 1),
    period_id   bigint           NOT NULL CHECK (period_id >= 0),
    state       text COLLATE "C" NOT NULL,
    wrapped_key bytea            NOT NULL,
    created_at  bigint           NOT NULL,
    switched_at bigint,
    retired_at  bigint,
    PRIMARY KEY (backend_id, schema_name, epoch),
    FOREIGN KEY (backend_id, period_id) REFERENCES umbel_keyring.period_keys (backend_id, period_id)
);
CREATE INDEX IF NOT EXISTS epoch_keys_period_idx ON umbel_keyring.epoch_keys (backend_id, period_id);

CREATE TABLE IF NOT EXISTS umbel_keyring.long_lived_keys (
    name            text COLLATE "C" PRIMARY KEY,
    version         bigint           NOT NULL DEFAULT 1 CHECK (version >= 1),
    root_key_handle text COLLATE "C" NOT NULL CHECK (root_key_handle LIKE 'umbel-root-%'),
    wrapped_key     bytea            NOT NULL,
    created_at      bigint           NOT NULL,
    updated_at      bigint           NOT NULL
);

CREATE TABLE IF NOT EXISTS umbel_keyring.pending_key_destructions (
    key_handle   text COLLATE "C" PRIMARY KEY,
    kind         text COLLATE "C" NOT NULL,
    created_at   bigint           NOT NULL,
    destroyed_at bigint
);

CREATE TABLE IF NOT EXISTS umbel_keyring.move_reservations (
    id         smallint         PRIMARY KEY CHECK (id = 1),
    move_id    text COLLATE "C" NOT NULL
        CHECK (move_id OPERATOR(pg_catalog.~) '^(open:[A-Za-z0-9_-]{1,64}:[A-Za-z0-9_-]{0,64}|(sealed|cleaning):[A-Za-z0-9_-]{1,64}:[A-Za-z0-9_-]{1,64})$'),
    created_at bigint           NOT NULL,
    revision   bigint           NOT NULL DEFAULT 1 CHECK (revision >= 1)
);
ALTER TABLE umbel_keyring.move_reservations
    ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1);

CREATE TABLE IF NOT EXISTS umbel_keyring.state_binding (
    id                      smallint         PRIMARY KEY CHECK (id = 1),
    state_system_identifier text COLLATE "C" NOT NULL,
    state_database          text COLLATE "C" NOT NULL,
    state_endpoint          text COLLATE "C" NOT NULL DEFAULT '',
    state_timeline_id       integer          NOT NULL DEFAULT 1 CHECK (state_timeline_id >= 1),
    fence_seq               bigint           NOT NULL DEFAULT 1 CHECK (fence_seq >= 1),
    fence_nonce             text COLLATE "C" NOT NULL DEFAULT '',
    bound_at                bigint           NOT NULL
);
"#
}

/// Create or idempotently migrate `umbel_keyring` on the **keyring cluster** under the keyring
/// admin role, applying forced per-command RLS policies and least-privilege runtime grants.
///
/// # Errors
/// - [`StoreError::Invalid`] if `runtime_role` is invalid or equals the admin role.
/// - [`StoreError::SchemaMismatch`] if `umbel_keyring.schema_version` is newer than supported.
/// - [`StoreError::Corrupt`] if `schema_version` is empty or an unmanaged RLS policy exists.
pub fn migrate_keyring(
    admin: &PgAdminConnection,
    runtime_role: &str,
) -> Result<MigrationReport, StoreError> {
    validate_pg_name("runtime_role", runtime_role)?;
    if runtime_role == admin.user() {
        return Err(StoreError::invalid(
            "keyring runtime_role must be distinct from the keyring admin role (section 4.2)",
        ));
    }
    let runtime_role = runtime_role.to_owned();
    let client_mutex = Arc::clone(admin.client());
    admin.runtime().block_on(async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let report = migrate_keyring_tx(&tx, &runtime_role).await?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(report)
    })
}

async fn migrate_keyring_tx(
    tx: &Transaction<'_>,
    runtime_role: &str,
) -> Result<MigrationReport, StoreError> {
    acquire_migration_lock(tx, KEYRING_SCHEMA).await?;
    // Acquire the exclusive keyring root advisory lock immediately after the schema migration
    // lock and before touching any keyring table so concurrent DDL/RLS updates on
    // `move_reservations` and `long_lived_keys` cannot invert table locks against `@state`
    // rebind or other `"umbel_keyring:root"` writers (`KEYRING_SCHEMA -> AUTHORITY_REBIND_LOCK ->
    // umbel_keyring:root -> keyring tables`).
    acquire_migration_lock(tx, "umbel_keyring:root").await?;
    let existing = read_keyring_version_state(tx).await?;
    match existing {
        VersionState::EmptyTable => {
            return Err(StoreError::Corrupt(
                "umbel_keyring.schema_version exists with no version row".to_owned(),
            ));
        }
        VersionState::Version(found) if found > KEYRING_SCHEMA_VERSION => {
            return Err(StoreError::SchemaMismatch {
                found,
                supported: KEYRING_SCHEMA_VERSION,
            });
        }
        VersionState::MissingTable | VersionState::Version(_) => {}
    }

    let role_q = quote_ident(runtime_role);
    tx.batch_execute(&format!(
        "CREATE SCHEMA IF NOT EXISTS {KEYRING_SCHEMA};\n\
         REVOKE ALL ON SCHEMA {KEYRING_SCHEMA} FROM PUBLIC;\n\
         REVOKE CREATE ON SCHEMA {KEYRING_SCHEMA} FROM {role_q};\n\
         GRANT USAGE ON SCHEMA {KEYRING_SCHEMA} TO {role_q};"
    ))
    .await
    .map_err(|e| map_pg_error(&e))?;

    tx.batch_execute(keyring_tables_ddl())
        .await
        .map_err(|e| map_pg_error(&e))?;

    for table in KEYRING_TABLES {
        apply_rls_policies(tx, KEYRING_SCHEMA, table, RlsKind::Meta).await?;
    }

    // Enforce least-privilege runtime grants at the database level (section 4.7):
    // - `schema_version`: SELECT only.
    // - `state`: SELECT and UPDATE ONLY on `(generation, last_verified_at, updated_at)` so the
    //   runtime role can NEVER choose or switch `root_key_handle` or delete state; the first row
    //   is inserted only by `root_bootstrap_publish` behind its intent (#3940).
    // - `long_lived_keys`: SELECT, INSERT only so only the keyring admin role can rewrap/UPDATE.
    // - `pending_key_destructions`: SELECT and UPDATE (`destroyed_at`) only so only admin can
    //   schedule root destructions while runtime can resume interrupted destructions. The first
    //   root key's `'root_alloc'` intent goes only through the `root_bootstrap_*` functions
    //   below, which act only while `state` has no row (#3940).
    // - `period_keys`, `epoch_keys`: CRUD needed by rotation and epoch destruction.
    // - `move_reservations`: NO direct table grants for runtime (Class B); runtime reaches the
    //   reservation row ONLY through the narrowly scoped `SECURITY DEFINER` state-machine
    //   functions below, which hide `attempt_token` from reads and enforce forward-only
    //   `absent -> open -> sealed -> cleaning` transitions.
    tx.batch_execute(&format!(
        "REVOKE ALL ON TABLE {KEYRING_SCHEMA}.schema_version FROM PUBLIC, {role_q};\n\
         GRANT SELECT ON TABLE {KEYRING_SCHEMA}.schema_version TO {role_q};\n\
         REVOKE ALL ON TABLE {KEYRING_SCHEMA}.state FROM PUBLIC, {role_q};\n\
         GRANT SELECT, UPDATE (generation, last_verified_at, updated_at) \
             ON TABLE {KEYRING_SCHEMA}.state TO {role_q};\n\
         REVOKE ALL ON TABLE {KEYRING_SCHEMA}.long_lived_keys FROM PUBLIC, {role_q};\n\
         GRANT SELECT, INSERT ON TABLE {KEYRING_SCHEMA}.long_lived_keys TO {role_q};\n\
         REVOKE ALL ON TABLE {KEYRING_SCHEMA}.pending_key_destructions FROM PUBLIC, {role_q};\n\
         GRANT SELECT, UPDATE (destroyed_at) ON TABLE {KEYRING_SCHEMA}.pending_key_destructions TO {role_q};\n\
         REVOKE ALL ON TABLE {KEYRING_SCHEMA}.period_keys FROM PUBLIC, {role_q};\n\
         GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE {KEYRING_SCHEMA}.period_keys TO {role_q};\n\
         REVOKE ALL ON TABLE {KEYRING_SCHEMA}.epoch_keys FROM PUBLIC, {role_q};\n\
         GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE {KEYRING_SCHEMA}.epoch_keys TO {role_q};\n\
         REVOKE ALL ON TABLE {KEYRING_SCHEMA}.move_reservations FROM PUBLIC, {role_q};\n\
         REVOKE ALL ON TABLE {KEYRING_SCHEMA}.state_binding FROM PUBLIC, {role_q};\n\
         GRANT SELECT, INSERT, UPDATE (fence_seq, fence_nonce, bound_at) \
             ON TABLE {KEYRING_SCHEMA}.state_binding TO {role_q};"
    ))
    .await
    .map_err(|e| map_pg_error(&e))?;

    let (root_k1, root_k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
    tx.batch_execute(&move_reservation_functions_ddl(root_k1, root_k2, &role_q))
        .await
        .map_err(|e| map_pg_error(&e))?;
    tx.batch_execute(&root_bootstrap_functions_ddl(root_k1, root_k2, &role_q))
        .await
        .map_err(|e| map_pg_error(&e))?;

    let now = now_ms();
    let ver_i32 = i32::try_from(KEYRING_SCHEMA_VERSION)
        .map_err(|_| StoreError::Corrupt("KEYRING_SCHEMA_VERSION exceeds i32".to_owned()))?;
    let status = match existing {
        VersionState::MissingTable => {
            tx.execute(
                "INSERT INTO umbel_keyring.schema_version (id, version, updated_at) \
                 VALUES (1, $1, $2)",
                &[&ver_i32, &now],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            MigrationStatus::Created
        }
        VersionState::Version(found) if found < KEYRING_SCHEMA_VERSION => {
            tx.execute(
                "UPDATE umbel_keyring.schema_version SET version = $1, updated_at = $2 \
                 WHERE id OPERATOR(pg_catalog.=) 1",
                &[&ver_i32, &now],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            MigrationStatus::Upgraded { from: found }
        }
        VersionState::Version(_) => MigrationStatus::UpToDate,
        VersionState::EmptyTable => unreachable!("handled above"),
    };

    Ok(MigrationReport {
        schema: KEYRING_SCHEMA.to_owned(),
        version: KEYRING_SCHEMA_VERSION,
        status,
    })
}

#[derive(Debug, Clone, Copy)]
pub(crate) enum VersionState {
    MissingTable,
    EmptyTable,
    Version(u32),
}

pub(crate) async fn read_keyring_version_state(
    tx: &Transaction<'_>,
) -> Result<VersionState, StoreError> {
    let exists: bool = tx
        .query_one(
            "SELECT EXISTS ( \
                 SELECT 1 FROM pg_catalog.pg_class c \
                 JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace \
                 WHERE n.nspname OPERATOR(pg_catalog.=) 'umbel_keyring' \
                   AND c.relname OPERATOR(pg_catalog.=) 'schema_version' \
                   AND c.relkind OPERATOR(pg_catalog.=) 'r' \
             )",
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    if !exists {
        return Ok(VersionState::MissingTable);
    }
    let row = tx
        .query_opt(
            "SELECT version FROM umbel_keyring.schema_version WHERE id OPERATOR(pg_catalog.=) 1",
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    match row {
        None => Ok(VersionState::EmptyTable),
        Some(r) => {
            let v: i32 = r.get(0);
            let v_u32 = u32::try_from(v).map_err(|_| {
                StoreError::Corrupt(format!("negative umbel_keyring.schema_version: {v}"))
            })?;
            Ok(VersionState::Version(v_u32))
        }
    }
}

/// Build the narrowly scoped `SECURITY DEFINER` state-machine functions for
/// `umbel_keyring.move_reservations` (Class B).
///
/// Direct `SELECT`/`INSERT`/`UPDATE`/`DELETE` on `umbel_keyring.move_reservations` are revoked
/// from `runtime_role`; runtime sessions interact with the reservation row ONLY through these
/// functions, which:
/// - enforce `umbel.mode = 'admin'` (matching forced RLS on `umbel_keyring`),
/// - serialize on `"umbel_keyring:root"` (`k1, k2`),
/// - hide `attempt_token` from status reads (`move_status` returns `<state>:<move_id>` only),
/// - enforce forward-only `absent -> open -> sealed -> cleaning` transitions,
/// - forbid reserving a move while `host:*` keys exist,
/// - forbid releasing an `open:` reservation while `host:*` keys exist, and
/// - forbid releasing `sealed:` / `cleaning:` without the exact secret `(move_id, receipt_token)`.
#[allow(clippy::too_many_lines)]
fn move_reservation_functions_ddl(k1: i32, k2: i32, role_q: &str) -> String {
    format!(
        r#"
CREATE OR REPLACE FUNCTION umbel_keyring.move_status()
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_raw   text;
    v_state text;
    v_id    text;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'umbel.mode must be admin' USING ERRCODE = '42501';
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock_shared({k1}, {k2});
    SELECT move_id INTO v_raw
      FROM umbel_keyring.move_reservations
     WHERE id = 1;
    IF v_raw IS NULL THEN
        RETURN NULL;
    END IF;
    IF v_raw !~ '^(open:[A-Za-z0-9_-]{{1,64}}:[A-Za-z0-9_-]{{0,64}}|(sealed|cleaning):[A-Za-z0-9_-]{{1,64}}:[A-Za-z0-9_-]{{1,64}})$' THEN
        RAISE EXCEPTION 'corrupt:malformed keyring move_reservations entry';
    END IF;
    v_state := pg_catalog.split_part(v_raw, ':', 1);
    v_id    := pg_catalog.split_part(v_raw, ':', 2);
    RETURN v_state || ':' || v_id;
END;
$fn$;

CREATE OR REPLACE FUNCTION umbel_keyring.move_verification_status()
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_raw   text;
    v_rev   bigint;
    v_state text;
    v_id    text;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'umbel.mode must be admin' USING ERRCODE = '42501';
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock_shared({k1}, {k2});
    SELECT move_id, revision INTO v_raw, v_rev
      FROM umbel_keyring.move_reservations
     WHERE id = 1;
    IF v_raw IS NULL THEN
        RETURN NULL;
    END IF;
    IF v_raw !~ '^(open:[A-Za-z0-9_-]{{1,64}}:[A-Za-z0-9_-]{{0,64}}|(sealed|cleaning):[A-Za-z0-9_-]{{1,64}}:[A-Za-z0-9_-]{{1,64}})$' THEN
        RAISE EXCEPTION 'corrupt:malformed keyring move_reservations entry';
    END IF;
    IF v_rev IS NULL OR v_rev < 1 THEN
        RAISE EXCEPTION 'corrupt:invalid keyring move_reservations revision';
    END IF;
    v_state := pg_catalog.split_part(v_raw, ':', 1);
    v_id    := pg_catalog.split_part(v_raw, ':', 2);
    RETURN v_state || ':' || v_id || ':' || v_rev::text;
END;
$fn$;

CREATE OR REPLACE FUNCTION umbel_keyring.move_check_open(
    p_move_id       text,
    p_attempt_token text
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_raw text;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'umbel.mode must be admin' USING ERRCODE = '42501';
    END IF;
    IF p_move_id IS NULL OR p_move_id !~ '^[A-Za-z0-9_-]{{1,64}}$' THEN
        RAISE EXCEPTION 'invalid:invalid state move_id';
    END IF;
    IF p_attempt_token IS NULL OR p_attempt_token !~ '^[A-Za-z0-9_-]{{0,64}}$' THEN
        RAISE EXCEPTION 'invalid:invalid state-move attempt token';
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock_shared({k1}, {k2});
    SELECT move_id INTO v_raw
      FROM umbel_keyring.move_reservations
     WHERE id = 1;
    RETURN v_raw IS NOT NULL AND v_raw = ('open:' || p_move_id || ':' || p_attempt_token);
END;
$fn$;

CREATE OR REPLACE FUNCTION umbel_keyring.move_check_sealed(
    p_move_id       text,
    p_attempt_token text,
    p_require_row   boolean
)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_raw text;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'umbel.mode must be admin' USING ERRCODE = '42501';
    END IF;
    IF p_move_id IS NULL OR p_move_id !~ '^[A-Za-z0-9_-]{{1,64}}$' THEN
        RAISE EXCEPTION 'invalid:invalid state move_id';
    END IF;
    IF p_attempt_token IS NULL OR p_attempt_token !~ '^[A-Za-z0-9_-]{{1,64}}$' THEN
        RAISE EXCEPTION 'invalid:cleanup authorization requires a non-empty attempt token';
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock_shared({k1}, {k2});
    SELECT move_id INTO v_raw
      FROM umbel_keyring.move_reservations
     WHERE id = 1;
    IF v_raw IS NULL THEN
        IF p_require_row THEN
            RAISE EXCEPTION 'expected sealed/cleaning keyring reservation for % before initial cleanup, but reservation is absent', p_move_id;
        END IF;
        RETURN 'absent';
    END IF;
    IF v_raw !~ '^(open:[A-Za-z0-9_-]{{1,64}}:[A-Za-z0-9_-]{{0,64}}|(sealed|cleaning):[A-Za-z0-9_-]{{1,64}}:[A-Za-z0-9_-]{{1,64}})$' THEN
        RAISE EXCEPTION 'corrupt:malformed keyring move_reservations entry';
    END IF;
    IF v_raw = ('sealed:' || p_move_id || ':' || p_attempt_token) THEN
        RETURN 'sealed';
    END IF;
    IF v_raw = ('cleaning:' || p_move_id || ':' || p_attempt_token) THEN
        RETURN 'cleaning';
    END IF;
    RAISE EXCEPTION 'keyring move reservation does not match verified receipt for %; refusing to delete local state', p_move_id;
END;
$fn$;

DROP FUNCTION IF EXISTS umbel_keyring.move_reserve(text, text, text, bigint);
CREATE OR REPLACE FUNCTION umbel_keyring.move_reserve(
    p_move_id          text,
    p_attempt_token    text,
    p_expected_current text,
    p_now              bigint
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_raw   text;
    v_state text;
    v_id    text;
    v_tok   text;
    v_host  text;
    v_gen   bigint;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'umbel.mode must be admin' USING ERRCODE = '42501';
    END IF;
    IF p_move_id IS NULL OR p_move_id !~ '^[A-Za-z0-9_-]{{1,64}}$' THEN
        RAISE EXCEPTION 'invalid:invalid state move_id';
    END IF;
    IF p_attempt_token IS NULL OR p_attempt_token !~ '^[A-Za-z0-9_-]{{1,64}}$' THEN
        RAISE EXCEPTION 'invalid:state-move attempt token must not be empty';
    END IF;
    IF p_expected_current IS NOT NULL AND p_expected_current !~ '^[A-Za-z0-9_-]{{1,64}}$' THEN
        RAISE EXCEPTION 'invalid:expected current attempt token must not be empty when specified';
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock({k1}, {k2});
    SELECT move_id INTO v_raw
      FROM umbel_keyring.move_reservations
     WHERE id = 1
       FOR UPDATE;
    IF v_raw IS NOT NULL THEN
        IF v_raw !~ '^(open:[A-Za-z0-9_-]{{1,64}}:[A-Za-z0-9_-]{{0,64}}|(sealed|cleaning):[A-Za-z0-9_-]{{1,64}}:[A-Za-z0-9_-]{{1,64}})$' THEN
            RAISE EXCEPTION 'corrupt:malformed keyring move_reservations entry';
        END IF;
        v_state := pg_catalog.split_part(v_raw, ':', 1);
        v_id    := pg_catalog.split_part(v_raw, ':', 2);
        v_tok   := pg_catalog.split_part(v_raw, ':', 3);
        IF v_id = p_move_id THEN
            IF v_state = 'open' THEN
                IF v_tok = p_attempt_token THEN
                    RETURN true;
                ELSIF p_expected_current IS NOT NULL AND v_tok = p_expected_current THEN
                    UPDATE umbel_keyring.state
                       SET generation = generation + 1,
                           last_verified_at = NULL
                     WHERE id = 1
                    RETURNING generation INTO v_gen;
                    IF v_gen IS NULL THEN
                        RAISE EXCEPTION 'corrupt:umbel_keyring.state row is missing; bootstrap keyring before mutating move_reservations';
                    END IF;
                    UPDATE umbel_keyring.move_reservations
                       SET move_id = 'open:' || p_move_id || ':' || p_attempt_token,
                           revision = GREATEST(revision + 1, v_gen)
                     WHERE id = 1;
                    RETURN true;
                ELSE
                    RAISE EXCEPTION 'keyring open reservation for % belongs to a different attempt; refusing to rotate token without current attempt token', p_move_id;
                END IF;
            ELSIF v_state = 'sealed' THEN
                IF p_expected_current IS NOT NULL AND v_tok = p_expected_current THEN
                    RETURN true;
                END IF;
                RAISE EXCEPTION 'keyring reservation for % is sealed after receipt publication (or belongs to a newer attempt)', p_move_id;
            ELSE
                RAISE EXCEPTION 'keyring reservation for % is already in cleanup phase; cannot re-reserve for copy', p_move_id;
            END IF;
        END IF;
        RAISE EXCEPTION 'keyring is reserved by another in-flight store-move --state %', v_id;
    END IF;

    SELECT name INTO v_host
      FROM umbel_keyring.long_lived_keys
     WHERE pg_catalog.starts_with(name, 'host:')
     ORDER BY name ASC
     LIMIT 1;
    IF v_host IS NOT NULL THEN
        RAISE EXCEPTION 'keyring already holds host key %; target keyring must have no existing host:* keys before running store-move --state', v_host;
    END IF;

    UPDATE umbel_keyring.state
       SET generation = generation + 1,
           last_verified_at = NULL
     WHERE id = 1
    RETURNING generation INTO v_gen;
    IF v_gen IS NULL THEN
        RAISE EXCEPTION 'corrupt:umbel_keyring.state row is missing; bootstrap keyring before mutating move_reservations';
    END IF;
    INSERT INTO umbel_keyring.move_reservations (id, move_id, created_at, revision)
    VALUES (1, 'open:' || p_move_id || ':' || p_attempt_token, p_now, v_gen);
    RETURN false;
END;
$fn$;

CREATE OR REPLACE FUNCTION umbel_keyring.move_seal(
    p_move_id       text,
    p_attempt_token text
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_raw text;
    v_gen bigint;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'umbel.mode must be admin' USING ERRCODE = '42501';
    END IF;
    IF p_move_id IS NULL OR p_move_id !~ '^[A-Za-z0-9_-]{{1,64}}$' THEN
        RAISE EXCEPTION 'invalid:invalid state move_id';
    END IF;
    IF p_attempt_token IS NULL OR p_attempt_token !~ '^[A-Za-z0-9_-]{{1,64}}$' THEN
        RAISE EXCEPTION 'invalid:attempt_token must not be empty when sealing keyring reservation';
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock({k1}, {k2});
    SELECT move_id INTO v_raw
      FROM umbel_keyring.move_reservations
     WHERE id = 1
       FOR UPDATE;
    IF v_raw IS NULL THEN
        RAISE EXCEPTION 'keyring move reservation is missing when sealing %; refusing to commit receipt', p_move_id;
    END IF;
    IF v_raw !~ '^(open:[A-Za-z0-9_-]{{1,64}}:[A-Za-z0-9_-]{{0,64}}|(sealed|cleaning):[A-Za-z0-9_-]{{1,64}}:[A-Za-z0-9_-]{{1,64}})$' THEN
        RAISE EXCEPTION 'corrupt:malformed keyring move_reservations entry';
    END IF;
    IF v_raw = ('open:' || p_move_id || ':' || p_attempt_token) THEN
        UPDATE umbel_keyring.state
           SET generation = generation + 1,
               last_verified_at = NULL
         WHERE id = 1
        RETURNING generation INTO v_gen;
        IF v_gen IS NULL THEN
            RAISE EXCEPTION 'corrupt:umbel_keyring.state row is missing; bootstrap keyring before mutating move_reservations';
        END IF;
        UPDATE umbel_keyring.move_reservations
           SET move_id = 'sealed:' || p_move_id || ':' || p_attempt_token,
               revision = GREATEST(revision + 1, v_gen)
         WHERE id = 1;
        RETURN;
    END IF;
    IF v_raw = ('sealed:' || p_move_id || ':' || p_attempt_token)
       OR v_raw = ('cleaning:' || p_move_id || ':' || p_attempt_token) THEN
        RETURN;
    END IF;
    RAISE EXCEPTION 'keyring reservation does not match active attempt for % when sealing host-key inventory', p_move_id;
END;
$fn$;

CREATE OR REPLACE FUNCTION umbel_keyring.move_mark_cleaning(
    p_move_id       text,
    p_attempt_token text,
    p_require_row   boolean
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_raw text;
    v_gen bigint;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'umbel.mode must be admin' USING ERRCODE = '42501';
    END IF;
    IF p_move_id IS NULL OR p_move_id !~ '^[A-Za-z0-9_-]{{1,64}}$' THEN
        RAISE EXCEPTION 'invalid:invalid state move_id';
    END IF;
    IF p_attempt_token IS NULL OR p_attempt_token !~ '^[A-Za-z0-9_-]{{1,64}}$' THEN
        RAISE EXCEPTION 'invalid:attempt_token must not be empty when entering cleanup state';
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock({k1}, {k2});
    SELECT move_id INTO v_raw
      FROM umbel_keyring.move_reservations
     WHERE id = 1
       FOR UPDATE;
    IF v_raw IS NULL THEN
        IF p_require_row THEN
            RAISE EXCEPTION 'expected sealed/cleaning keyring reservation for % before initial cleanup, but reservation is absent', p_move_id;
        END IF;
        RETURN;
    END IF;
    IF v_raw !~ '^(open:[A-Za-z0-9_-]{{1,64}}:[A-Za-z0-9_-]{{0,64}}|(sealed|cleaning):[A-Za-z0-9_-]{{1,64}}:[A-Za-z0-9_-]{{1,64}})$' THEN
        RAISE EXCEPTION 'corrupt:malformed keyring move_reservations entry';
    END IF;
    IF v_raw = ('sealed:' || p_move_id || ':' || p_attempt_token) THEN
        UPDATE umbel_keyring.state
           SET generation = generation + 1,
               last_verified_at = NULL
         WHERE id = 1
        RETURNING generation INTO v_gen;
        IF v_gen IS NULL THEN
            RAISE EXCEPTION 'corrupt:umbel_keyring.state row is missing; bootstrap keyring before mutating move_reservations';
        END IF;
        UPDATE umbel_keyring.move_reservations
           SET move_id = 'cleaning:' || p_move_id || ':' || p_attempt_token,
               revision = GREATEST(revision + 1, v_gen)
         WHERE id = 1;
        RETURN;
    END IF;
    IF v_raw = ('cleaning:' || p_move_id || ':' || p_attempt_token) THEN
        RETURN;
    END IF;
    RAISE EXCEPTION 'keyring move reservation does not match verified receipt for %; refusing to delete local state', p_move_id;
END;
$fn$;

DROP FUNCTION IF EXISTS umbel_keyring.move_release_open(text, boolean, text);
DROP FUNCTION IF EXISTS umbel_keyring.move_release_open(text, boolean, text, text);
CREATE OR REPLACE FUNCTION umbel_keyring.move_release_open(
    p_move_id                 text,
    p_require_empty_host_keys boolean,
    p_expected_token          text,
    p_alt_expected_token      text
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_raw   text;
    v_state text;
    v_id    text;
    v_tok   text;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'umbel.mode must be admin' USING ERRCODE = '42501';
    END IF;
    IF p_move_id IS NULL OR p_move_id !~ '^[A-Za-z0-9_-]{{1,64}}$' THEN
        RAISE EXCEPTION 'invalid:invalid state move_id';
    END IF;
    IF p_expected_token IS NULL OR p_expected_token !~ '^[A-Za-z0-9_-]{{1,64}}$' THEN
        RAISE EXCEPTION 'invalid:releasing an open keyring reservation requires an authenticated attempt token';
    END IF;
    IF p_alt_expected_token IS NOT NULL AND p_alt_expected_token !~ '^[A-Za-z0-9_-]{{1,64}}$' THEN
        RAISE EXCEPTION 'invalid:alternate expected attempt token must not be empty when specified';
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock({k1}, {k2});
    SELECT move_id INTO v_raw
      FROM umbel_keyring.move_reservations
     WHERE id = 1
       FOR UPDATE;
    IF v_raw IS NULL THEN
        RETURN true;
    END IF;
    IF v_raw !~ '^(open:[A-Za-z0-9_-]{{1,64}}:[A-Za-z0-9_-]{{0,64}}|(sealed|cleaning):[A-Za-z0-9_-]{{1,64}}:[A-Za-z0-9_-]{{1,64}})$' THEN
        RAISE EXCEPTION 'corrupt:malformed keyring move_reservations entry';
    END IF;
    v_state := pg_catalog.split_part(v_raw, ':', 1);
    v_id    := pg_catalog.split_part(v_raw, ':', 2);
    v_tok   := pg_catalog.split_part(v_raw, ':', 3);
    IF v_id <> p_move_id THEN
        RAISE EXCEPTION 'keyring reservation belongs to %, not %; refusing to release', v_id, p_move_id;
    END IF;
    IF v_state <> 'open' THEN
        RAISE EXCEPTION 'keyring reservation for % is sealed/cleaning for cutover; refusing unverified release', p_move_id;
    END IF;
    IF v_tok <> p_expected_token
       AND (p_alt_expected_token IS NULL OR v_tok <> p_alt_expected_token) THEN
        RAISE EXCEPTION 'keyring open reservation for % belongs to a different attempt; refusing release without authenticated attempt token', p_move_id;
    END IF;
    IF EXISTS (
        SELECT 1
          FROM umbel_keyring.long_lived_keys
         WHERE pg_catalog.starts_with(name, 'host:')
    ) THEN
        IF p_require_empty_host_keys THEN
            RETURN false;
        END IF;
        RAISE EXCEPTION 'keyring holds host:* keys for %; runtime role cannot release open reservation while host keys exist', p_move_id;
    END IF;
    DELETE FROM umbel_keyring.move_reservations
     WHERE id = 1 AND move_id = v_raw;
    UPDATE umbel_keyring.state
       SET generation = generation + 1,
           last_verified_at = NULL
     WHERE id = 1;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'corrupt:umbel_keyring.state row is missing; bootstrap keyring before mutating move_reservations';
    END IF;
    RETURN true;
END;
$fn$;

CREATE OR REPLACE FUNCTION umbel_keyring.move_release_sealed(
    p_move_id       text,
    p_receipt_token text
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_raw text;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'umbel.mode must be admin' USING ERRCODE = '42501';
    END IF;
    IF p_move_id IS NULL OR p_move_id !~ '^[A-Za-z0-9_-]{{1,64}}$' THEN
        RAISE EXCEPTION 'invalid:invalid state move_id';
    END IF;
    IF p_receipt_token IS NULL OR p_receipt_token !~ '^[A-Za-z0-9_-]{{1,64}}$' THEN
        RAISE EXCEPTION 'invalid:releasing a sealed keyring reservation requires a non-empty receipt attempt token';
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock({k1}, {k2});
    SELECT move_id INTO v_raw
      FROM umbel_keyring.move_reservations
     WHERE id = 1
       FOR UPDATE;
    IF v_raw IS NULL THEN
        RETURN;
    END IF;
    IF v_raw !~ '^(open:[A-Za-z0-9_-]{{1,64}}:[A-Za-z0-9_-]{{0,64}}|(sealed|cleaning):[A-Za-z0-9_-]{{1,64}}:[A-Za-z0-9_-]{{1,64}})$' THEN
        RAISE EXCEPTION 'corrupt:malformed keyring move_reservations entry';
    END IF;
    IF v_raw <> ('sealed:' || p_move_id || ':' || p_receipt_token)
       AND v_raw <> ('cleaning:' || p_move_id || ':' || p_receipt_token) THEN
        RAISE EXCEPTION 'keyring reservation does not match verified receipt for %; refusing to release', p_move_id;
    END IF;
    DELETE FROM umbel_keyring.move_reservations
     WHERE id = 1 AND move_id = v_raw;
    UPDATE umbel_keyring.state
       SET generation = generation + 1,
           last_verified_at = NULL
     WHERE id = 1;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'corrupt:umbel_keyring.state row is missing; bootstrap keyring before mutating move_reservations';
    END IF;
END;
$fn$;

CREATE OR REPLACE FUNCTION umbel_keyring.lock_state_binding_shared()
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'umbel.mode must be admin' USING ERRCODE = '42501';
    END IF;
    -- Acquire a table-level SHARE lock on `umbel_keyring.state_binding` so
    -- `record_backup_verified_if_current` serializes at the database boundary against BOTH
    -- first-binding `INSERT`s and fence-advance `UPDATE`s by direct runtime-role connections
    -- that do not follow the advisory-lock protocol (D238), without blocking `SELECT` readers.
    LOCK TABLE umbel_keyring.state_binding IN SHARE MODE;
END;
$fn$;

REVOKE ALL ON FUNCTION umbel_keyring.move_status() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.move_status() TO {role_q};
REVOKE ALL ON FUNCTION umbel_keyring.move_verification_status() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.move_verification_status() TO {role_q};
REVOKE ALL ON FUNCTION umbel_keyring.lock_state_binding_shared() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.lock_state_binding_shared() TO {role_q};
REVOKE ALL ON FUNCTION umbel_keyring.move_check_open(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.move_check_open(text, text) TO {role_q};
REVOKE ALL ON FUNCTION umbel_keyring.move_check_sealed(text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.move_check_sealed(text, text, boolean) TO {role_q};
REVOKE ALL ON FUNCTION umbel_keyring.move_reserve(text, text, text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.move_reserve(text, text, text, bigint) TO {role_q};
REVOKE ALL ON FUNCTION umbel_keyring.move_seal(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.move_seal(text, text) TO {role_q};
REVOKE ALL ON FUNCTION umbel_keyring.move_mark_cleaning(text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.move_mark_cleaning(text, text, boolean) TO {role_q};
REVOKE ALL ON FUNCTION umbel_keyring.move_release_open(text, boolean, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.move_release_open(text, boolean, text, text) TO {role_q};
REVOKE ALL ON FUNCTION umbel_keyring.move_release_sealed(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.move_release_sealed(text, text) TO {role_q};
"#
    )
}

/// Build the `SECURITY DEFINER` functions through which the runtime role bootstraps the first
/// root key with a durable allocation intent (#3940), without a direct grant on
/// `umbel_keyring.pending_key_destructions`:
/// - `root_bootstrap_intent(created_at)` makes a fresh random `umbel-root-<16 hex>` handle, takes
///   its session allocation lock (the key `alloc_intent_lock_key` derives, so
///   `destroy_root_alloc_if_unheld` cannot run on it until the caller lets go), and records a
///   `'root_alloc'` row (`destroyed_at = -1`, as `rotate_root_key` does), only while
///   `umbel_keyring.state` has no row. It returns the handle, or `NULL` (holding no lock) once a
///   root key is published. The caller never names the handle, so it cannot have recovery
///   destroy a key it did not create, such as another keyring's root on a shared token.
/// - `root_bootstrap_publish(handle, now)` inserts the `state` row naming `handle` and deletes
///   its intent in the same transaction, only while `state` has no row and the in-flight intent
///   exists; it returns `false` when another bootstrap published first.
///
/// Both enforce `umbel.mode = 'admin'` and serialize on `"umbel_keyring:root"` (`k1, k2`), after
/// the allocation lock, the order `destroy_root_alloc_if_unheld` uses. Neither acts on a keyring
/// that already has a root key. The migration re-creates them on every run, so `store-init`
/// installs them on a keyring migrated by an older binary without a schema version change.
fn root_bootstrap_functions_ddl(k1: i32, k2: i32, role_q: &str) -> String {
    let alloc_scope = format!(
        "{}{}",
        AdvisoryNamespace::Migration.tag(),
        crate::keyring::postgres_ops::ALLOC_INTENT_SCOPE_PREFIX
    );
    format!(
        r#"
CREATE OR REPLACE FUNCTION umbel_keyring.root_bootstrap_intent(p_created_at bigint)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_handle text;
    v_digest bytea;
    v_k1     integer;
    v_k2     integer;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'umbel.mode must be admin' USING ERRCODE = '42501';
    END IF;
    IF p_created_at IS NULL THEN
        RAISE EXCEPTION 'invalid:bootstrap root intent needs a creation time';
    END IF;
    v_handle := 'umbel-root-' || pg_catalog.substr(pg_catalog.encode(pg_catalog.sha256(
        pg_catalog.convert_to(pg_catalog.gen_random_uuid()::text || pg_catalog.gen_random_uuid()::text, 'UTF8')
    ), 'hex'), 1, 16);
    v_digest := pg_catalog.sha256(pg_catalog.convert_to('{alloc_scope}' || v_handle, 'UTF8'));
    v_k1 := ('x' || pg_catalog.encode(pg_catalog.substr(v_digest, 1, 4), 'hex'))::bit(32)::integer;
    v_k2 := ('x' || pg_catalog.encode(pg_catalog.substr(v_digest, 5, 4), 'hex'))::bit(32)::integer;
    PERFORM pg_catalog.pg_advisory_lock(v_k1, v_k2);
    PERFORM pg_catalog.pg_advisory_xact_lock({k1}, {k2});
    IF EXISTS (SELECT 1 FROM umbel_keyring.state WHERE id = 1) THEN
        PERFORM pg_catalog.pg_advisory_unlock(v_k1, v_k2);
        RETURN NULL;
    END IF;
    INSERT INTO umbel_keyring.pending_key_destructions (key_handle, kind, created_at, destroyed_at)
    VALUES (v_handle, 'root_alloc', p_created_at, -1)
    ON CONFLICT (key_handle) DO NOTHING;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'corrupt:pending_key_destructions already records bootstrap root handle %', v_handle;
    END IF;
    RETURN v_handle;
END;
$fn$;

CREATE OR REPLACE FUNCTION umbel_keyring.root_bootstrap_publish(
    p_handle text,
    p_now    bigint
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'umbel.mode must be admin' USING ERRCODE = '42501';
    END IF;
    IF p_handle IS NULL OR p_handle !~ '^umbel-root-[0-9a-f]{{16}}$' THEN
        RAISE EXCEPTION 'invalid:bootstrap root handle must be umbel-root- and 16 hex digits';
    END IF;
    IF p_now IS NULL THEN
        RAISE EXCEPTION 'invalid:bootstrap root publish needs a time';
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock({k1}, {k2});
    IF EXISTS (SELECT 1 FROM umbel_keyring.state WHERE id = 1) THEN
        RETURN false;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM umbel_keyring.pending_key_destructions
         WHERE key_handle = p_handle
           AND kind = 'root_alloc'
           AND destroyed_at < 0
    ) THEN
        RAISE EXCEPTION 'corrupt:no in-flight root_alloc intent for bootstrap root handle %', p_handle;
    END IF;
    INSERT INTO umbel_keyring.state (id, generation, root_key_handle, root_created_at, updated_at)
    VALUES (1, 1, p_handle, p_now, p_now);
    DELETE FROM umbel_keyring.pending_key_destructions
     WHERE key_handle = p_handle
       AND kind = 'root_alloc';
    RETURN true;
END;
$fn$;

REVOKE ALL ON FUNCTION umbel_keyring.root_bootstrap_intent(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.root_bootstrap_intent(bigint) TO {role_q};
REVOKE ALL ON FUNCTION umbel_keyring.root_bootstrap_publish(text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.root_bootstrap_publish(text, bigint) TO {role_q};
"#
    )
}
