//! Schema v4 `SECURITY DEFINER` state-machine functions for `umbel_keyring` (#4010).
//!
//! Starting at `KEYRING_SCHEMA_VERSION = 4`, `runtime_role` holds **zero** direct `INSERT`,
//! `UPDATE`, or `DELETE` grants (table- or column-level) on any `umbel_keyring` table, and zero
//! grants of any kind on `umbel_keyring.move_reservations`. Every legitimate runtime mutation
//! passes through one of the narrowly scoped `SECURITY DEFINER` functions defined here, owned by
//! the keyring admin role with `SET search_path = pg_catalog, pg_temp`, enforcing `umbel.mode`,
//! advisory locking, monotonic counters, and forward-only lifecycle transitions at the database
//! boundary.

use umbel_store::StoreError;

use crate::error::map_pg_error;
use crate::keyring::postgres_ops::{ALLOC_INTENT_SCOPE_PREFIX, PERIOD_ITEM_SCOPE_PREFIX};
use crate::tx::AdvisoryNamespace;

/// Map PostgreSQL errors raised by `umbel_keyring.*` `SECURITY DEFINER` state-machine functions
/// into typed [`StoreError`] variants.
pub(crate) fn map_keyring_fn_pg_error(error: &tokio_postgres::Error) -> StoreError {
    if let Some(db) = error.as_db_error() {
        let code = db.code().code();
        if code == "23505" {
            return StoreError::Conflict { current: None };
        }
        if code == "P0001" {
            let msg = db.message();
            if let Some(rest) = msg.strip_prefix("invalid:") {
                return StoreError::Invalid(rest.to_owned());
            }
            if let Some(rest) = msg.strip_prefix("corrupt:") {
                return StoreError::Corrupt(rest.to_owned());
            }
            if let Some(rest) = msg.strip_prefix("conflict:") {
                return StoreError::Conflict {
                    current: Some(rest.to_owned()),
                };
            }
            return StoreError::Conflict {
                current: Some(msg.to_owned()),
            };
        }
    }
    map_pg_error(error)
}

/// Build the `SECURITY DEFINER` DDL for `long_lived_keys`, `state_binding`, `state` verification,
/// `pending_key_destructions`, `period_keys`, and `epoch_keys` runtime state-machine functions.
#[allow(clippy::too_many_lines)]
pub(super) fn keyring_v4_functions_ddl(root_k1: i32, root_k2: i32, role_q: &str) -> String {
    let mut ddl = String::with_capacity(16_384);
    ddl.push_str(&long_lived_and_state_binding_ddl(root_k1, root_k2, role_q));
    ddl.push_str(&state_verify_and_pending_ddl(root_k1, root_k2, role_q));
    ddl.push_str(&period_and_epoch_ddl(role_q));
    ddl
}

#[allow(clippy::too_many_lines)]
fn long_lived_and_state_binding_ddl(k1: i32, k2: i32, role_q: &str) -> String {
    format!(
        r#"
CREATE OR REPLACE FUNCTION umbel_keyring.long_lived_insert(
    p_names                  text[],
    p_root_handle            text,
    p_wrapped_keys           bytea[],
    p_now                    bigint,
    p_on_conflict_do_nothing boolean,
    p_move_id                text,
    p_attempt_token          text
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_len        integer;
    v_idx        integer;
    v_name       text;
    v_base       text;
    v_wrapped    bytea;
    v_state_root text;
    v_move_raw   text;
    v_move_state text;
    v_move_id    text;
    v_has_host   boolean := false;
    v_inserted   integer := 0;
    v_row_count  integer;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'umbel.mode must be admin' USING ERRCODE = '42501';
    END IF;
    IF p_now IS NULL OR p_root_handle IS NULL OR p_root_handle !~ '^umbel-root-[!-~]{{1,117}}$' THEN
        RAISE EXCEPTION 'invalid:long_lived_insert requires a valid root key handle and timestamp';
    END IF;
    IF p_names IS NULL OR p_wrapped_keys IS NULL
       OR pg_catalog.array_ndims(p_names) IS DISTINCT FROM 1
       OR pg_catalog.array_ndims(p_wrapped_keys) IS DISTINCT FROM 1 THEN
        RAISE EXCEPTION 'invalid:long_lived_insert requires non-empty 1D arrays';
    END IF;
    v_len := pg_catalog.array_length(p_names, 1);
    IF v_len IS NULL OR v_len < 1 OR v_len > 4096
       OR pg_catalog.array_length(p_wrapped_keys, 1) IS DISTINCT FROM v_len THEN
        RAISE EXCEPTION 'invalid:long_lived_insert array length mismatch or out of bounds';
    END IF;
    IF COALESCE(p_on_conflict_do_nothing, false) AND v_len <> 1 THEN
        RAISE EXCEPTION 'invalid:on_conflict_do_nothing is only valid for single-row inserts';
    END IF;
    FOR v_idx IN 1..v_len LOOP
        v_name := p_names[v_idx];
        v_wrapped := p_wrapped_keys[v_idx];
        IF v_name IS NULL OR v_name = '' OR pg_catalog.length(v_name) > 256 THEN
            RAISE EXCEPTION 'invalid:long-lived key name must be 1..=256 characters';
        END IF;
        IF v_name = 'state_lookup_prev' THEN
            RAISE EXCEPTION 'invalid:runtime role cannot insert state_lookup_prev directly';
        END IF;
        IF v_name = 'host:' OR v_name ~ ':p0[0-9]*$' THEN
            RAISE EXCEPTION 'invalid:malformed long-lived key name %', v_name;
        END IF;
        IF v_name ~ ':(len|p[1-9][0-9]*)$' THEN
            v_base := pg_catalog.regexp_replace(v_name, ':(len|p[1-9][0-9]*)$', '');
            IF v_base = '' OR v_base = 'host:' OR NOT (v_base = ANY(p_names)) THEN
                RAISE EXCEPTION 'invalid:extended long-lived key part % requires base key % in the same batch', v_name, v_base;
            END IF;
        END IF;
        IF v_wrapped IS NULL OR pg_catalog.octet_length(v_wrapped) = 0 THEN
            RAISE EXCEPTION 'invalid:long-lived wrapped_key must not be empty';
        END IF;
        IF pg_catalog.starts_with(v_name, 'host:') THEN
            v_has_host := true;
        END IF;
    END LOOP;

    PERFORM pg_catalog.pg_advisory_xact_lock({k1}, {k2});

    SELECT root_key_handle INTO v_state_root
      FROM umbel_keyring.state
     WHERE id = 1
       FOR UPDATE;
    IF v_state_root IS NULL THEN
        RAISE EXCEPTION 'corrupt:missing umbel_keyring.state row';
    END IF;
    IF v_state_root <> p_root_handle THEN
        RAISE EXCEPTION 'conflict:root_key_handle rotated concurrently (expected %, live %)', p_root_handle, v_state_root;
    END IF;

    SELECT move_id INTO v_move_raw
      FROM umbel_keyring.move_reservations
     WHERE id = 1;

    IF p_move_id IS NOT NULL OR p_attempt_token IS NOT NULL THEN
        IF p_move_id IS NULL OR p_move_id !~ '^[A-Za-z0-9_-]{{1,64}}$' THEN
            RAISE EXCEPTION 'invalid:invalid state move_id';
        END IF;
        IF p_attempt_token IS NULL OR p_attempt_token !~ '^[A-Za-z0-9_-]{{1,64}}$' THEN
            RAISE EXCEPTION 'invalid:invalid state-move attempt token';
        END IF;
        FOR v_idx IN 1..v_len LOOP
            IF NOT pg_catalog.starts_with(p_names[v_idx], 'host:') THEN
                RAISE EXCEPTION 'invalid:move-fenced insert only accepts host:* keys';
            END IF;
        END LOOP;
        IF v_move_raw IS NULL
           OR v_move_raw <> ('open:' || p_move_id || ':' || p_attempt_token) THEN
            RAISE EXCEPTION 'conflict:keyring move reservation is not open for this attempt; refusing to import host key';
        END IF;
    ELSIF v_has_host AND v_move_raw IS NOT NULL THEN
        IF v_move_raw !~ '^(open:[A-Za-z0-9_-]{{1,64}}:[A-Za-z0-9_-]{{0,64}}|(sealed|cleaning):[A-Za-z0-9_-]{{1,64}}:[A-Za-z0-9_-]{{1,64}})$' THEN
            RAISE EXCEPTION 'corrupt:malformed keyring move_reservations entry';
        END IF;
        v_move_state := pg_catalog.split_part(v_move_raw, ':', 1);
        v_move_id    := pg_catalog.split_part(v_move_raw, ':', 2);
        RAISE EXCEPTION 'conflict:keyring is reserved by in-flight store-move --state % (%); refusing host key write', v_move_id, v_move_state;
    END IF;

    FOR v_idx IN 1..v_len LOOP
        IF COALESCE(p_on_conflict_do_nothing, false) THEN
            INSERT INTO umbel_keyring.long_lived_keys
                (name, version, root_key_handle, wrapped_key, created_at, updated_at)
            VALUES
                (p_names[v_idx], 1, v_state_root, p_wrapped_keys[v_idx], p_now, p_now)
            ON CONFLICT (name) DO NOTHING;
        ELSE
            INSERT INTO umbel_keyring.long_lived_keys
                (name, version, root_key_handle, wrapped_key, created_at, updated_at)
            VALUES
                (p_names[v_idx], 1, v_state_root, p_wrapped_keys[v_idx], p_now, p_now);
        END IF;
        GET DIAGNOSTICS v_row_count = ROW_COUNT;
        v_inserted := v_inserted + v_row_count;
    END LOOP;

    IF v_inserted > 0 THEN
        UPDATE umbel_keyring.state
           SET generation = generation + 1,
               updated_at = p_now
         WHERE id = 1;
        RETURN true;
    END IF;
    RETURN false;
END;
$fn$;

CREATE OR REPLACE FUNCTION umbel_keyring.state_binding_claim(
    p_system_id     text,
    p_database      text,
    p_endpoint      text,
    p_timeline_id   integer,
    p_initial_nonce text,
    p_now           bigint
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_existing umbel_keyring.state_binding%ROWTYPE;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'umbel.mode must be admin' USING ERRCODE = '42501';
    END IF;
    IF p_system_id IS NULL OR p_system_id = ''
       OR p_database IS NULL OR p_database = ''
       OR p_endpoint IS NULL
       OR p_timeline_id IS NULL OR p_timeline_id < 1
       OR p_initial_nonce IS NULL OR p_initial_nonce = ''
       OR p_now IS NULL THEN
        RAISE EXCEPTION 'invalid:state_binding_claim requires non-empty primary identity, timeline >= 1, nonce, and timestamp';
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock({k1}, {k2});
    SELECT * INTO v_existing
      FROM umbel_keyring.state_binding
     WHERE id = 1
       FOR UPDATE;
    IF FOUND THEN
        IF v_existing.state_system_identifier = p_system_id
           AND v_existing.state_database = p_database
           AND v_existing.state_endpoint = p_endpoint
           AND v_existing.state_timeline_id = p_timeline_id
           AND v_existing.fence_seq = 1
           AND v_existing.fence_nonce = p_initial_nonce THEN
            RETURN false;
        END IF;
        RAISE EXCEPTION 'conflict:keyring is already bound to authoritative @state primary %/%@% (timeline %, fence_seq=%); refusing to initialize %/%@% (timeline %)',
            v_existing.state_system_identifier,
            v_existing.state_database,
            v_existing.state_endpoint,
            v_existing.state_timeline_id,
            v_existing.fence_seq,
            p_system_id,
            p_database,
            p_endpoint,
            p_timeline_id;
    END IF;
    INSERT INTO umbel_keyring.state_binding
        (id, state_system_identifier, state_database, state_endpoint, state_timeline_id,
         fence_seq, fence_nonce, bound_at)
    VALUES
        (1, p_system_id, p_database, p_endpoint, p_timeline_id, 1, p_initial_nonce, p_now);
    RETURN true;
END;
$fn$;

CREATE OR REPLACE FUNCTION umbel_keyring.state_binding_advance_fence(
    p_system_id   text,
    p_database    text,
    p_endpoint    text,
    p_timeline_id integer,
    p_cur_seq     bigint,
    p_cur_nonce   text,
    p_next_nonce  text,
    p_now         bigint
)
RETURNS bigint
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_existing umbel_keyring.state_binding%ROWTYPE;
    v_next_seq bigint;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'umbel.mode must be admin' USING ERRCODE = '42501';
    END IF;
    IF p_system_id IS NULL OR p_system_id = ''
       OR p_database IS NULL OR p_database = ''
       OR p_endpoint IS NULL
       OR p_timeline_id IS NULL OR p_timeline_id < 1
       OR p_cur_seq IS NULL OR p_cur_seq < 1
       OR p_cur_nonce IS NULL OR p_cur_nonce = ''
       OR p_next_nonce IS NULL OR p_next_nonce = ''
       OR p_now IS NULL THEN
        RAISE EXCEPTION 'invalid:state_binding_advance_fence requires valid primary identity, cur_seq >= 1, non-empty nonces, and timestamp';
    END IF;
    IF p_cur_seq = 9223372036854775807 THEN
        RAISE EXCEPTION 'corrupt:state binding fence_seq overflow';
    END IF;
    v_next_seq := p_cur_seq + 1;

    PERFORM pg_catalog.pg_advisory_xact_lock({k1}, {k2});
    SELECT * INTO v_existing
      FROM umbel_keyring.state_binding
     WHERE id = 1
       FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'invalid:keyring has no authoritative @state database binding; run `umbel store init` on the authoritative @state database';
    END IF;
    IF v_existing.state_system_identifier <> p_system_id
       OR v_existing.state_database <> p_database
       OR v_existing.state_endpoint <> p_endpoint
       OR v_existing.state_timeline_id <> p_timeline_id THEN
        RAISE EXCEPTION 'conflict:keyring is bound to authoritative @state primary %/%@% (timeline %), not %/%@% (timeline %)',
            v_existing.state_system_identifier,
            v_existing.state_database,
            v_existing.state_endpoint,
            v_existing.state_timeline_id,
            p_system_id,
            p_database,
            p_endpoint,
            p_timeline_id;
    END IF;
    IF v_existing.fence_seq = p_cur_seq
       AND v_existing.fence_nonce <> ''
       AND v_existing.fence_nonce = p_cur_nonce THEN
        UPDATE umbel_keyring.state_binding
           SET fence_seq = v_next_seq,
               fence_nonce = p_next_nonce,
               bound_at = p_now
         WHERE id = 1;
        RETURN v_next_seq;
    END IF;
    IF v_existing.fence_seq = v_next_seq
       AND v_existing.fence_nonce = p_next_nonce THEN
        RETURN v_next_seq;
    END IF;
    RAISE EXCEPTION 'conflict:fence_mismatch:%:%', v_existing.fence_seq, p_cur_seq;
END;
$fn$;

REVOKE ALL ON FUNCTION umbel_keyring.long_lived_insert(text[], text, bytea[], bigint, boolean, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.long_lived_insert(text[], text, bytea[], bigint, boolean, text, text) TO {role_q};
REVOKE ALL ON FUNCTION umbel_keyring.state_binding_claim(text, text, text, integer, text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.state_binding_claim(text, text, text, integer, text, bigint) TO {role_q};
REVOKE ALL ON FUNCTION umbel_keyring.state_binding_advance_fence(text, text, text, integer, bigint, text, text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.state_binding_advance_fence(text, text, text, integer, bigint, text, text, bigint) TO {role_q};
"#
    )
}

#[allow(clippy::too_many_lines)]
fn state_verify_and_pending_ddl(root_k1: i32, root_k2: i32, role_q: &str) -> String {
    let alloc_scope = format!(
        "{}{}",
        AdvisoryNamespace::Migration.tag(),
        ALLOC_INTENT_SCOPE_PREFIX
    );
    format!(
        r#"
CREATE OR REPLACE FUNCTION umbel_keyring.state_lock_for_verify()
RETURNS TABLE (root_key_handle text, generation bigint)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'umbel.mode must be admin' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
        SELECT s.root_key_handle, s.generation
          FROM umbel_keyring.state s
         WHERE s.id = 1
           FOR UPDATE;
END;
$fn$;

CREATE OR REPLACE FUNCTION umbel_keyring.state_record_backup_verified(
    p_verified_at_ms bigint,
    p_now            bigint,
    p_expected_root  text,
    p_expected_gen   bigint
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_state  umbel_keyring.state%ROWTYPE;
    v_db_now bigint;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'umbel.mode must be admin' USING ERRCODE = '42501';
    END IF;
    IF p_verified_at_ms IS NULL OR p_verified_at_ms < 0
       OR p_now IS NULL
       OR p_expected_root IS NULL OR p_expected_root = ''
       OR p_expected_gen IS NULL OR p_expected_gen < 1 THEN
        RAISE EXCEPTION 'invalid:state_record_backup_verified requires non-negative timestamp, expected root, and expected generation >= 1';
    END IF;
    v_db_now := pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.clock_timestamp()) * 1000)::bigint;
    IF p_verified_at_ms > v_db_now + 60000 THEN
        RAISE EXCEPTION 'invalid:state_record_backup_verified timestamp % exceeds database clock %', p_verified_at_ms, v_db_now;
    END IF;
    SELECT * INTO v_state
      FROM umbel_keyring.state
     WHERE id = 1
       FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'corrupt:missing umbel_keyring.state row';
    END IF;
    IF v_state.root_key_handle <> p_expected_root
       OR v_state.generation <> p_expected_gen THEN
        RETURN false;
    END IF;
    IF EXISTS (
        SELECT 1 FROM umbel_keyring.pending_key_destructions
         WHERE kind = 'root_alloc'
           AND (destroyed_at IS NULL OR destroyed_at < 0)
    ) THEN
        RAISE EXCEPTION 'conflict:live keyring has an unresolved root_alloc allocation intent';
    END IF;
    IF EXISTS (
        SELECT 1 FROM umbel_keyring.period_keys
         WHERE state = 'creating'
    ) THEN
        RAISE EXCEPTION 'conflict:live keyring has an unresolved creating period allocation';
    END IF;
    UPDATE umbel_keyring.state
       SET last_verified_at = CASE
               WHEN last_verified_at IS NULL THEN p_verified_at_ms
               ELSE GREATEST(last_verified_at, p_verified_at_ms)
           END,
           updated_at = p_now
     WHERE id = 1;
    RETURN true;
END;
$fn$;

CREATE OR REPLACE FUNCTION umbel_keyring.pending_destruction_mark_done(
    p_key_handle      text,
    p_destroyed_at_ms bigint
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_row    umbel_keyring.pending_key_destructions%ROWTYPE;
    v_digest bytea;
    v_ak1    integer;
    v_ak2    integer;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'rotation' THEN
        RAISE EXCEPTION 'umbel.mode must be rotation' USING ERRCODE = '42501';
    END IF;
    IF p_key_handle IS NULL OR p_key_handle = ''
       OR p_destroyed_at_ms IS NULL OR p_destroyed_at_ms < 0 THEN
        RAISE EXCEPTION 'invalid:pending_destruction_mark_done requires a key handle and non-negative timestamp';
    END IF;
    v_digest := pg_catalog.sha256(pg_catalog.convert_to('{alloc_scope}' || p_key_handle, 'UTF8'));
    v_ak1 := ('x' || pg_catalog.encode(pg_catalog.substr(v_digest, 1, 4), 'hex'))::bit(32)::integer;
    v_ak2 := ('x' || pg_catalog.encode(pg_catalog.substr(v_digest, 5, 4), 'hex'))::bit(32)::integer;
    IF NOT pg_catalog.pg_try_advisory_xact_lock(v_ak1, v_ak2) THEN
        RAISE EXCEPTION 'conflict:root allocation intent % is locked by another operation', p_key_handle;
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock_shared({root_k1}, {root_k2});
    SELECT * INTO v_row
      FROM umbel_keyring.pending_key_destructions
     WHERE key_handle = p_key_handle
       FOR UPDATE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    IF EXISTS (SELECT 1 FROM umbel_keyring.state WHERE root_key_handle = p_key_handle)
       OR EXISTS (SELECT 1 FROM umbel_keyring.long_lived_keys WHERE root_key_handle = p_key_handle) THEN
        RAISE EXCEPTION 'corrupt:refusing to mark active or referenced root key handle % as destroyed', p_key_handle;
    END IF;
    IF v_row.destroyed_at IS NOT NULL AND v_row.destroyed_at >= 0 THEN
        RETURN false;
    END IF;
    UPDATE umbel_keyring.pending_key_destructions
       SET destroyed_at = GREATEST(created_at, p_destroyed_at_ms, 0)
     WHERE key_handle = p_key_handle;
    RETURN true;
END;
$fn$;

REVOKE ALL ON FUNCTION umbel_keyring.state_lock_for_verify() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.state_lock_for_verify() TO {role_q};
REVOKE ALL ON FUNCTION umbel_keyring.state_record_backup_verified(bigint, bigint, text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.state_record_backup_verified(bigint, bigint, text, bigint) TO {role_q};
REVOKE ALL ON FUNCTION umbel_keyring.pending_destruction_mark_done(text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.pending_destruction_mark_done(text, bigint) TO {role_q};
"#
    )
}

#[allow(clippy::too_many_lines)]
fn period_and_epoch_ddl(role_q: &str) -> String {
    let period_scope = format!(
        "{}{}",
        AdvisoryNamespace::RotationLease.tag(),
        PERIOD_ITEM_SCOPE_PREFIX
    );
    format!(
        r#"
CREATE OR REPLACE FUNCTION umbel_keyring.period_create_intent(
    p_backend_id text,
    p_period_id  bigint,
    p_now        bigint
)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_handle text;
    v_digest bytea;
    v_pk1    integer;
    v_pk2    integer;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'rotation' THEN
        RAISE EXCEPTION 'umbel.mode must be rotation' USING ERRCODE = '42501';
    END IF;
    IF p_backend_id IS NULL OR p_backend_id = '' OR pg_catalog.length(p_backend_id) > 64
       OR p_period_id IS NULL OR p_period_id < 0
       OR p_now IS NULL THEN
        RAISE EXCEPTION 'invalid:period_create_intent requires valid backend_id (1..=64 chars), period_id >= 0, and timestamp';
    END IF;
    v_digest := pg_catalog.sha256(pg_catalog.convert_to('{period_scope}' || p_backend_id || ':' || p_period_id::text, 'UTF8'));
    v_pk1 := ('x' || pg_catalog.encode(pg_catalog.substr(v_digest, 1, 4), 'hex'))::bit(32)::integer;
    v_pk2 := ('x' || pg_catalog.encode(pg_catalog.substr(v_digest, 5, 4), 'hex'))::bit(32)::integer;
    IF NOT pg_catalog.pg_try_advisory_xact_lock(v_pk1, v_pk2) THEN
        RAISE EXCEPTION 'conflict:period (%, %) is locked by another operation', p_backend_id, p_period_id;
    END IF;
    v_handle := 'umbel-p-' || pg_catalog.substr(pg_catalog.encode(pg_catalog.sha256(
        pg_catalog.convert_to(pg_catalog.gen_random_uuid()::text || pg_catalog.gen_random_uuid()::text, 'UTF8')
    ), 'hex'), 1, 16);
    IF EXISTS (SELECT 1 FROM umbel_keyring.state WHERE root_key_handle = v_handle)
       OR EXISTS (SELECT 1 FROM umbel_keyring.long_lived_keys WHERE root_key_handle = v_handle) THEN
        RAISE EXCEPTION 'corrupt:period handle % collides with root key handle', v_handle;
    END IF;
    INSERT INTO umbel_keyring.period_keys (backend_id, period_id, key_handle, state, created_at)
    VALUES (p_backend_id, p_period_id, v_handle, 'creating', p_now);
    RETURN v_handle;
END;
$fn$;

CREATE OR REPLACE FUNCTION umbel_keyring.period_abort_creating(
    p_backend_id      text,
    p_period_id       bigint,
    p_expected_handle text
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_state  text;
    v_handle text;
    v_digest bytea;
    v_pk1    integer;
    v_pk2    integer;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'rotation' THEN
        RAISE EXCEPTION 'umbel.mode must be rotation' USING ERRCODE = '42501';
    END IF;
    IF p_backend_id IS NULL OR p_backend_id = ''
       OR p_period_id IS NULL OR p_period_id < 0
       OR p_expected_handle IS NULL OR p_expected_handle = '' THEN
        RAISE EXCEPTION 'invalid:period_abort_creating requires valid backend_id, period_id >= 0, and expected handle';
    END IF;
    v_digest := pg_catalog.sha256(pg_catalog.convert_to('{period_scope}' || p_backend_id || ':' || p_period_id::text, 'UTF8'));
    v_pk1 := ('x' || pg_catalog.encode(pg_catalog.substr(v_digest, 1, 4), 'hex'))::bit(32)::integer;
    v_pk2 := ('x' || pg_catalog.encode(pg_catalog.substr(v_digest, 5, 4), 'hex'))::bit(32)::integer;
    IF NOT pg_catalog.pg_try_advisory_xact_lock(v_pk1, v_pk2) THEN
        RAISE EXCEPTION 'conflict:period (%, %) is locked by another operation', p_backend_id, p_period_id;
    END IF;
    SELECT state, key_handle INTO v_state, v_handle
      FROM umbel_keyring.period_keys
     WHERE backend_id = p_backend_id
       AND period_id = p_period_id
       FOR UPDATE;
    IF NOT FOUND OR v_state <> 'creating' THEN
        RETURN false;
    END IF;
    IF v_handle <> p_expected_handle THEN
        RAISE EXCEPTION 'corrupt:period_abort_creating handle mismatch for (%, %)', p_backend_id, p_period_id;
    END IF;
    IF EXISTS (
        SELECT 1 FROM umbel_keyring.epoch_keys
         WHERE backend_id = p_backend_id
           AND period_id = p_period_id
    ) THEN
        RAISE EXCEPTION 'corrupt:cannot abort creating period (%, %) while epoch_keys rows reference it', p_backend_id, p_period_id;
    END IF;
    DELETE FROM umbel_keyring.period_keys
     WHERE backend_id = p_backend_id
       AND period_id = p_period_id
       AND state = 'creating'
       AND key_handle = p_expected_handle;
    RETURN true;
END;
$fn$;

CREATE OR REPLACE FUNCTION umbel_keyring.period_activate_and_create_epoch(
    p_backend_id  text,
    p_period_id   bigint,
    p_key_handle  text,
    p_schema_name text,
    p_epoch       bigint,
    p_wrapped_key bytea,
    p_now         bigint
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_state  text;
    v_handle text;
    v_digest bytea;
    v_pk1    integer;
    v_pk2    integer;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'rotation' THEN
        RAISE EXCEPTION 'umbel.mode must be rotation' USING ERRCODE = '42501';
    END IF;
    IF p_backend_id IS NULL OR p_backend_id = ''
       OR p_period_id IS NULL OR p_period_id < 0
       OR p_key_handle IS NULL OR p_key_handle !~ '^umbel-p-[!-~]{{1,120}}$'
       OR p_schema_name IS NULL OR p_schema_name = ''
       OR p_epoch IS NULL OR p_epoch < 1
       OR p_wrapped_key IS NULL OR pg_catalog.octet_length(p_wrapped_key) = 0
       OR p_now IS NULL THEN
        RAISE EXCEPTION 'invalid:period_activate_and_create_epoch requires valid period, handle, schema, epoch >= 1, wrapped_key, and timestamp';
    END IF;
    v_digest := pg_catalog.sha256(pg_catalog.convert_to('{period_scope}' || p_backend_id || ':' || p_period_id::text, 'UTF8'));
    v_pk1 := ('x' || pg_catalog.encode(pg_catalog.substr(v_digest, 1, 4), 'hex'))::bit(32)::integer;
    v_pk2 := ('x' || pg_catalog.encode(pg_catalog.substr(v_digest, 5, 4), 'hex'))::bit(32)::integer;
    IF NOT pg_catalog.pg_try_advisory_xact_lock(v_pk1, v_pk2) THEN
        RAISE EXCEPTION 'conflict:period (%, %) is locked by another operation', p_backend_id, p_period_id;
    END IF;
    SELECT state, key_handle INTO v_state, v_handle
      FROM umbel_keyring.period_keys
     WHERE backend_id = p_backend_id
       AND period_id = p_period_id
       FOR UPDATE;
    IF NOT FOUND OR v_state <> 'creating' THEN
        RAISE EXCEPTION 'corrupt:period key activation expected creating row for (%, %), found %', p_backend_id, p_period_id, COALESCE(v_state, 'missing');
    END IF;
    IF v_handle <> p_key_handle THEN
        RAISE EXCEPTION 'corrupt:period key activation handle mismatch for (%, %)', p_backend_id, p_period_id;
    END IF;
    UPDATE umbel_keyring.period_keys
       SET state = 'active'
     WHERE backend_id = p_backend_id
       AND period_id = p_period_id
       AND state = 'creating';

    INSERT INTO umbel_keyring.epoch_keys
        (backend_id, schema_name, epoch, period_id, state, wrapped_key, created_at)
    VALUES
        (p_backend_id, p_schema_name, p_epoch, p_period_id, 'created', p_wrapped_key, p_now);

    UPDATE umbel_keyring.state
       SET generation = generation + 1,
           updated_at = p_now
     WHERE id = 1;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'corrupt:missing umbel_keyring.state row';
    END IF;
END;
$fn$;

CREATE OR REPLACE FUNCTION umbel_keyring.epoch_create(
    p_backend_id  text,
    p_schema_name text,
    p_epoch       bigint,
    p_period_id   bigint,
    p_wrapped_key bytea,
    p_now         bigint
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_state  text;
    v_digest bytea;
    v_pk1    integer;
    v_pk2    integer;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'rotation' THEN
        RAISE EXCEPTION 'umbel.mode must be rotation' USING ERRCODE = '42501';
    END IF;
    IF p_backend_id IS NULL OR p_backend_id = ''
       OR p_schema_name IS NULL OR p_schema_name = ''
       OR p_epoch IS NULL OR p_epoch < 1
       OR p_period_id IS NULL OR p_period_id < 0
       OR p_wrapped_key IS NULL OR pg_catalog.octet_length(p_wrapped_key) = 0
       OR p_now IS NULL THEN
        RAISE EXCEPTION 'invalid:epoch_create requires valid backend, schema, epoch >= 1, period >= 0, wrapped_key, and timestamp';
    END IF;
    v_digest := pg_catalog.sha256(pg_catalog.convert_to('{period_scope}' || p_backend_id || ':' || p_period_id::text, 'UTF8'));
    v_pk1 := ('x' || pg_catalog.encode(pg_catalog.substr(v_digest, 1, 4), 'hex'))::bit(32)::integer;
    v_pk2 := ('x' || pg_catalog.encode(pg_catalog.substr(v_digest, 5, 4), 'hex'))::bit(32)::integer;
    IF NOT pg_catalog.pg_try_advisory_xact_lock(v_pk1, v_pk2) THEN
        RAISE EXCEPTION 'conflict:period (%, %) is locked by another operation', p_backend_id, p_period_id;
    END IF;
    SELECT state INTO v_state
      FROM umbel_keyring.period_keys
     WHERE backend_id = p_backend_id
       AND period_id = p_period_id
       FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'invalid:missing period_keys row (%, %)', p_backend_id, p_period_id;
    END IF;
    IF v_state <> 'active' THEN
        RAISE EXCEPTION 'invalid:period % for backend % is %, not active', p_period_id, p_backend_id, v_state;
    END IF;
    INSERT INTO umbel_keyring.epoch_keys
        (backend_id, schema_name, epoch, period_id, state, wrapped_key, created_at)
    VALUES
        (p_backend_id, p_schema_name, p_epoch, p_period_id, 'created', p_wrapped_key, p_now);

    UPDATE umbel_keyring.state
       SET generation = generation + 1,
           updated_at = p_now
     WHERE id = 1;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'corrupt:missing umbel_keyring.state row';
    END IF;
END;
$fn$;

CREATE OR REPLACE FUNCTION umbel_keyring.epoch_mark_current(
    p_backend_id  text,
    p_schema_name text,
    p_epoch       bigint,
    p_at_ms       bigint
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_state text;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'rotation' THEN
        RAISE EXCEPTION 'umbel.mode must be rotation' USING ERRCODE = '42501';
    END IF;
    IF p_backend_id IS NULL OR p_backend_id = ''
       OR p_schema_name IS NULL OR p_schema_name = ''
       OR p_epoch IS NULL OR p_epoch < 1
       OR p_at_ms IS NULL THEN
        RAISE EXCEPTION 'invalid:epoch_mark_current requires valid backend, schema, epoch >= 1, and timestamp';
    END IF;
    SELECT state INTO v_state
      FROM umbel_keyring.epoch_keys
     WHERE backend_id = p_backend_id
       AND schema_name = p_schema_name
       AND epoch = p_epoch
       FOR UPDATE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    IF v_state = 'retired' THEN
        RAISE EXCEPTION 'conflict:cannot transition retired epoch (%, %, %) back to current', p_backend_id, p_schema_name, p_epoch;
    END IF;
    IF v_state <> 'created' AND v_state <> 'current' THEN
        RAISE EXCEPTION 'corrupt:unexpected epoch_keys state % for (%, %, %)', v_state, p_backend_id, p_schema_name, p_epoch;
    END IF;
    UPDATE umbel_keyring.epoch_keys
       SET state = 'current',
           switched_at = COALESCE(switched_at, p_at_ms)
     WHERE backend_id = p_backend_id
       AND schema_name = p_schema_name
       AND epoch = p_epoch;
    RETURN true;
END;
$fn$;

CREATE OR REPLACE FUNCTION umbel_keyring.epoch_mark_retired(
    p_backend_id  text,
    p_schema_name text,
    p_epoch       bigint,
    p_at_ms       bigint
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_state text;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'rotation' THEN
        RAISE EXCEPTION 'umbel.mode must be rotation' USING ERRCODE = '42501';
    END IF;
    IF p_backend_id IS NULL OR p_backend_id = ''
       OR p_schema_name IS NULL OR p_schema_name = ''
       OR p_epoch IS NULL OR p_epoch < 1
       OR p_at_ms IS NULL THEN
        RAISE EXCEPTION 'invalid:epoch_mark_retired requires valid backend, schema, epoch >= 1, and timestamp';
    END IF;
    SELECT state INTO v_state
      FROM umbel_keyring.epoch_keys
     WHERE backend_id = p_backend_id
       AND schema_name = p_schema_name
       AND epoch = p_epoch
       FOR UPDATE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    IF v_state <> 'created' AND v_state <> 'current' AND v_state <> 'retired' THEN
        RAISE EXCEPTION 'corrupt:unexpected epoch_keys state % for (%, %, %)', v_state, p_backend_id, p_schema_name, p_epoch;
    END IF;
    UPDATE umbel_keyring.epoch_keys
       SET retired_at = CASE WHEN state = 'retired'
                             THEN COALESCE(retired_at, p_at_ms)
                             ELSE p_at_ms END,
           state = 'retired'
     WHERE backend_id = p_backend_id
       AND schema_name = p_schema_name
       AND epoch = p_epoch;
    RETURN true;
END;
$fn$;

CREATE OR REPLACE FUNCTION umbel_keyring.epoch_destroy(
    p_backend_id         text,
    p_schema_name        text,
    p_epoch              bigint,
    p_expected_period_id bigint,
    p_now                bigint
)
RETURNS TABLE (new_generation bigint, period_destroying boolean, period_handle text)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_actual_period bigint;
    v_ep_state      text;
    v_pk_handle     text;
    v_pk_state      text;
    v_gen           bigint;
    v_remaining     bigint;
    v_digest        bytea;
    v_pk1           integer;
    v_pk2           integer;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'rotation' THEN
        RAISE EXCEPTION 'umbel.mode must be rotation' USING ERRCODE = '42501';
    END IF;
    IF p_backend_id IS NULL OR p_backend_id = ''
       OR p_schema_name IS NULL OR p_schema_name = ''
       OR p_epoch IS NULL OR p_epoch < 1
       OR p_expected_period_id IS NULL OR p_expected_period_id < 0
       OR p_now IS NULL THEN
        RAISE EXCEPTION 'invalid:epoch_destroy requires valid backend, schema, epoch >= 1, period_id >= 0, and timestamp';
    END IF;

    v_digest := pg_catalog.sha256(pg_catalog.convert_to('{period_scope}' || p_backend_id || ':' || p_expected_period_id::text, 'UTF8'));
    v_pk1 := ('x' || pg_catalog.encode(pg_catalog.substr(v_digest, 1, 4), 'hex'))::bit(32)::integer;
    v_pk2 := ('x' || pg_catalog.encode(pg_catalog.substr(v_digest, 5, 4), 'hex'))::bit(32)::integer;
    IF NOT pg_catalog.pg_try_advisory_xact_lock(v_pk1, v_pk2) THEN
        RAISE EXCEPTION 'conflict:period (%, %) is locked by another operation', p_backend_id, p_expected_period_id;
    END IF;

    SELECT key_handle, state INTO v_pk_handle, v_pk_state
      FROM umbel_keyring.period_keys
     WHERE backend_id = p_backend_id
       AND period_id = p_expected_period_id
       FOR UPDATE;

    SELECT period_id, state INTO v_actual_period, v_ep_state
      FROM umbel_keyring.epoch_keys
     WHERE backend_id = p_backend_id
       AND schema_name = p_schema_name
       AND epoch = p_epoch
       FOR UPDATE;
    IF NOT FOUND THEN
        RETURN;
    END IF;
    IF v_actual_period <> p_expected_period_id THEN
        RAISE EXCEPTION 'conflict:epoch_period_changed';
    END IF;
    IF v_ep_state = 'current' THEN
        RAISE EXCEPTION 'conflict:cannot destroy current epoch (%, %, %); retire it first', p_backend_id, p_schema_name, p_epoch;
    END IF;
    IF v_pk_state IS NULL THEN
        RAISE EXCEPTION 'corrupt:missing period_keys row (%, %) for epoch %', p_backend_id, v_actual_period, p_epoch;
    END IF;
    IF v_pk_state <> 'active' THEN
        RAISE EXCEPTION 'corrupt:period (%, %) has state % while destroying epoch %', p_backend_id, v_actual_period, v_pk_state, p_epoch;
    END IF;

    DELETE FROM umbel_keyring.epoch_keys
     WHERE backend_id = p_backend_id
       AND schema_name = p_schema_name
       AND epoch = p_epoch;

    UPDATE umbel_keyring.state
       SET generation = generation + 1,
           updated_at = p_now
     WHERE id = 1
    RETURNING generation INTO v_gen;
    IF v_gen IS NULL THEN
        RAISE EXCEPTION 'corrupt:missing umbel_keyring.state row';
    END IF;

    SELECT pg_catalog.count(*) INTO v_remaining
      FROM umbel_keyring.epoch_keys
     WHERE backend_id = p_backend_id
       AND period_id = v_actual_period;

    IF v_remaining = 0 THEN
        IF NOT pg_catalog.starts_with(v_pk_handle, 'umbel-p-') THEN
            RAISE EXCEPTION 'corrupt:refusing to destroy non-period handle %', v_pk_handle;
        END IF;
        IF EXISTS (SELECT 1 FROM umbel_keyring.state WHERE root_key_handle = v_pk_handle)
           OR EXISTS (SELECT 1 FROM umbel_keyring.long_lived_keys WHERE root_key_handle = v_pk_handle) THEN
            RAISE EXCEPTION 'corrupt:refusing to destroy active or referenced root key handle %', v_pk_handle;
        END IF;
        UPDATE umbel_keyring.period_keys
           SET state = 'destroying'
         WHERE backend_id = p_backend_id
           AND period_id = v_actual_period
           AND state = 'active';
        RETURN QUERY SELECT v_gen, true, v_pk_handle;
    ELSE
        RETURN QUERY SELECT v_gen, false, v_pk_handle;
    END IF;
END;
$fn$;

CREATE OR REPLACE FUNCTION umbel_keyring.period_mark_destroyed(
    p_backend_id      text,
    p_period_id       bigint,
    p_expected_handle text,
    p_destroyed_at_ms bigint
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_state  text;
    v_handle text;
    v_digest bytea;
    v_pk1    integer;
    v_pk2    integer;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'rotation' THEN
        RAISE EXCEPTION 'umbel.mode must be rotation' USING ERRCODE = '42501';
    END IF;
    IF p_backend_id IS NULL OR p_backend_id = ''
       OR p_period_id IS NULL OR p_period_id < 0
       OR p_expected_handle IS NULL OR p_expected_handle = ''
       OR p_destroyed_at_ms IS NULL OR p_destroyed_at_ms < 0 THEN
        RAISE EXCEPTION 'invalid:period_mark_destroyed requires valid backend_id, period_id >= 0, expected handle, and non-negative timestamp';
    END IF;
    v_digest := pg_catalog.sha256(pg_catalog.convert_to('{period_scope}' || p_backend_id || ':' || p_period_id::text, 'UTF8'));
    v_pk1 := ('x' || pg_catalog.encode(pg_catalog.substr(v_digest, 1, 4), 'hex'))::bit(32)::integer;
    v_pk2 := ('x' || pg_catalog.encode(pg_catalog.substr(v_digest, 5, 4), 'hex'))::bit(32)::integer;
    IF NOT pg_catalog.pg_try_advisory_xact_lock(v_pk1, v_pk2) THEN
        RAISE EXCEPTION 'conflict:period (%, %) is locked by another operation', p_backend_id, p_period_id;
    END IF;
    SELECT state, key_handle INTO v_state, v_handle
      FROM umbel_keyring.period_keys
     WHERE backend_id = p_backend_id
       AND period_id = p_period_id
       FOR UPDATE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    IF v_handle <> p_expected_handle THEN
        RAISE EXCEPTION 'corrupt:period_mark_destroyed handle mismatch for (%, %)', p_backend_id, p_period_id;
    END IF;
    IF v_state = 'destroyed' THEN
        RETURN false;
    END IF;
    IF v_state <> 'destroying' THEN
        RAISE EXCEPTION 'conflict:cannot mark period (%, %) destroyed from state %', p_backend_id, p_period_id, v_state;
    END IF;
    IF EXISTS (
        SELECT 1 FROM umbel_keyring.epoch_keys
         WHERE backend_id = p_backend_id
           AND period_id = p_period_id
    ) THEN
        RAISE EXCEPTION 'corrupt:refusing to mark period (%, %) destroyed while epoch_keys rows still reference it', p_backend_id, p_period_id;
    END IF;
    UPDATE umbel_keyring.period_keys
       SET state = 'destroyed',
           destroyed_at = GREATEST(created_at, p_destroyed_at_ms)
     WHERE backend_id = p_backend_id
       AND period_id = p_period_id
       AND state = 'destroying'
       AND key_handle = p_expected_handle;
    RETURN true;
END;
$fn$;

CREATE OR REPLACE FUNCTION umbel_keyring.epoch_copy_batch(
    p_backend_id   text,
    p_src_schema   text,
    p_dst_schema   text,
    p_epochs       bigint[],
    p_period_ids   bigint[],
    p_wrapped_keys bytea[],
    p_now          bigint
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    v_len             integer;
    v_idx             integer;
    v_ep              bigint;
    v_pid             bigint;
    v_wrapped         bytea;
    v_src_state       text;
    v_src_switched_at bigint;
    v_src_retired_at  bigint;
    v_pk_state        text;
    v_digest          bytea;
    v_pk1             integer;
    v_pk2             integer;
BEGIN
    IF pg_catalog.current_setting('umbel.mode', true) IS DISTINCT FROM 'admin' THEN
        RAISE EXCEPTION 'umbel.mode must be admin' USING ERRCODE = '42501';
    END IF;
    IF p_backend_id IS NULL OR p_backend_id = ''
       OR p_src_schema IS NULL OR p_src_schema = ''
       OR p_dst_schema IS NULL OR p_dst_schema = ''
       OR p_src_schema = p_dst_schema
       OR p_now IS NULL THEN
        RAISE EXCEPTION 'invalid:epoch_copy_batch requires valid distinct schemas, backend, and timestamp';
    END IF;
    IF p_epochs IS NULL OR p_period_ids IS NULL OR p_wrapped_keys IS NULL THEN
        RAISE EXCEPTION 'invalid:epoch_copy_batch arrays must not be null';
    END IF;
    v_len := COALESCE(pg_catalog.array_length(p_epochs, 1), 0);
    IF v_len = 0 THEN
        IF COALESCE(pg_catalog.array_length(p_period_ids, 1), 0) <> 0
           OR COALESCE(pg_catalog.array_length(p_wrapped_keys, 1), 0) <> 0 THEN
            RAISE EXCEPTION 'invalid:epoch_copy_batch array length mismatch or out of bounds';
        END IF;
        RETURN;
    END IF;
    IF pg_catalog.array_ndims(p_epochs) IS DISTINCT FROM 1
       OR pg_catalog.array_ndims(p_period_ids) IS DISTINCT FROM 1
       OR pg_catalog.array_ndims(p_wrapped_keys) IS DISTINCT FROM 1
       OR COALESCE(pg_catalog.array_length(p_period_ids, 1), 0) <> v_len
       OR COALESCE(pg_catalog.array_length(p_wrapped_keys, 1), 0) <> v_len
       OR v_len > 4096 THEN
        RAISE EXCEPTION 'invalid:epoch_copy_batch array length mismatch or out of bounds';
    END IF;
    FOR v_idx IN 1..v_len LOOP
        v_ep := p_epochs[v_idx];
        v_pid := p_period_ids[v_idx];
        v_wrapped := p_wrapped_keys[v_idx];
        IF v_ep IS NULL OR v_ep < 1 OR v_pid IS NULL OR v_pid < 0
           OR v_wrapped IS NULL OR pg_catalog.octet_length(v_wrapped) = 0 THEN
            RAISE EXCEPTION 'invalid:epoch_copy_batch element % is invalid', v_idx;
        END IF;
        v_digest := pg_catalog.sha256(pg_catalog.convert_to('{period_scope}' || p_backend_id || ':' || v_pid::text, 'UTF8'));
        v_pk1 := ('x' || pg_catalog.encode(pg_catalog.substr(v_digest, 1, 4), 'hex'))::bit(32)::integer;
        v_pk2 := ('x' || pg_catalog.encode(pg_catalog.substr(v_digest, 5, 4), 'hex'))::bit(32)::integer;
        IF NOT pg_catalog.pg_try_advisory_xact_lock(v_pk1, v_pk2) THEN
            RAISE EXCEPTION 'conflict:period (%, %) is locked by another operation', p_backend_id, v_pid;
        END IF;
        SELECT state INTO v_pk_state
          FROM umbel_keyring.period_keys
         WHERE backend_id = p_backend_id
           AND period_id = v_pid
           FOR UPDATE;
        IF NOT FOUND OR v_pk_state <> 'active' THEN
            RAISE EXCEPTION 'conflict:period (%, %) is not active', p_backend_id, v_pid;
        END IF;
        SELECT state, switched_at, retired_at
          INTO v_src_state, v_src_switched_at, v_src_retired_at
          FROM umbel_keyring.epoch_keys
         WHERE backend_id = p_backend_id
           AND schema_name = p_src_schema
           AND epoch = v_ep
           AND period_id = v_pid;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'conflict:source epoch (%, %, %) not found for period %', p_backend_id, p_src_schema, v_ep, v_pid;
        END IF;
        IF EXISTS (
            SELECT 1 FROM umbel_keyring.epoch_keys
             WHERE backend_id = p_backend_id
               AND schema_name = p_dst_schema
               AND epoch = v_ep
        ) THEN
            RAISE EXCEPTION 'conflict:destination epoch (%, %, %) already exists', p_backend_id, p_dst_schema, v_ep;
        END IF;
        INSERT INTO umbel_keyring.epoch_keys
            (backend_id, schema_name, epoch, period_id, state, wrapped_key, created_at, switched_at, retired_at)
        VALUES
            (p_backend_id, p_dst_schema, v_ep, v_pid, v_src_state, v_wrapped, p_now, v_src_switched_at, v_src_retired_at);
    END LOOP;

    UPDATE umbel_keyring.state
       SET generation = generation + 1,
           updated_at = p_now
     WHERE id = 1;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'corrupt:missing umbel_keyring.state row';
    END IF;
END;
$fn$;

REVOKE ALL ON FUNCTION umbel_keyring.period_create_intent(text, bigint, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.period_create_intent(text, bigint, bigint) TO {role_q};
REVOKE ALL ON FUNCTION umbel_keyring.period_abort_creating(text, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.period_abort_creating(text, bigint, text) TO {role_q};
REVOKE ALL ON FUNCTION umbel_keyring.period_activate_and_create_epoch(text, bigint, text, text, bigint, bytea, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.period_activate_and_create_epoch(text, bigint, text, text, bigint, bytea, bigint) TO {role_q};
REVOKE ALL ON FUNCTION umbel_keyring.epoch_create(text, text, bigint, bigint, bytea, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.epoch_create(text, text, bigint, bigint, bytea, bigint) TO {role_q};
REVOKE ALL ON FUNCTION umbel_keyring.epoch_mark_current(text, text, bigint, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.epoch_mark_current(text, text, bigint, bigint) TO {role_q};
REVOKE ALL ON FUNCTION umbel_keyring.epoch_mark_retired(text, text, bigint, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.epoch_mark_retired(text, text, bigint, bigint) TO {role_q};
REVOKE ALL ON FUNCTION umbel_keyring.epoch_destroy(text, text, bigint, bigint, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.epoch_destroy(text, text, bigint, bigint, bigint) TO {role_q};
REVOKE ALL ON FUNCTION umbel_keyring.period_mark_destroyed(text, bigint, text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.period_mark_destroyed(text, bigint, text, bigint) TO {role_q};
REVOKE ALL ON FUNCTION umbel_keyring.epoch_copy_batch(text, text, text, bigint[], bigint[], bytea[], bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION umbel_keyring.epoch_copy_batch(text, text, text, bigint[], bigint[], bytea[], bigint) TO {role_q};
"#
    )
}
