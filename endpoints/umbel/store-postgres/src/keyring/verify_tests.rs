use super::*;

#[test]
fn ct_eq_32_matches_and_distinguishes_single_bit_flips() {
    let a = [0x5Au8; KEY_BYTES];
    let b = [0x5Au8; KEY_BYTES];
    assert!(ct_eq_32(&a, &b));
    for byte_idx in 0..KEY_BYTES {
        let mut c = a;
        c[byte_idx] ^= 0x01;
        assert!(!ct_eq_32(&a, &c));
    }
    assert!(!bool::from(a.as_slice().ct_eq(&a[..KEY_BYTES - 1])));
}

fn schema_v2_ddl_with_rls() -> String {
    let mut ddl = String::from(
        "CREATE SCHEMA umbel_keyring;\n\
         CREATE TABLE umbel_keyring.schema_version (id smallint NOT NULL, version integer NOT NULL, updated_at bigint NOT NULL, CONSTRAINT schema_version_id_check CHECK ((id = 1)), CONSTRAINT schema_version_version_check CHECK ((version >= 0)));\n\
         CREATE TABLE umbel_keyring.state (id smallint NOT NULL, generation bigint DEFAULT 1 NOT NULL, root_key_handle text COLLATE pg_catalog.\"C\" NOT NULL, root_created_at bigint NOT NULL, last_verified_at bigint, updated_at bigint NOT NULL, CONSTRAINT state_generation_check CHECK ((generation >= 1)), CONSTRAINT state_id_check CHECK ((id = 1)), CONSTRAINT state_root_key_handle_check CHECK ((root_key_handle ~~ 'umbel-root-%'::text)));\n\
         CREATE TABLE umbel_keyring.period_keys (backend_id text COLLATE pg_catalog.\"C\" NOT NULL, period_id bigint NOT NULL, key_handle text COLLATE pg_catalog.\"C\" NOT NULL, state text COLLATE pg_catalog.\"C\" NOT NULL, created_at bigint NOT NULL, destroyed_at bigint, CONSTRAINT period_keys_key_handle_check CHECK ((key_handle ~~ 'umbel-p-%'::text)), CONSTRAINT period_keys_period_id_check CHECK ((period_id >= 0)));\n\
         CREATE TABLE umbel_keyring.long_lived_keys (name text COLLATE pg_catalog.\"C\" NOT NULL, version bigint DEFAULT 1 NOT NULL, root_key_handle text COLLATE pg_catalog.\"C\" NOT NULL, wrapped_key bytea NOT NULL, created_at bigint NOT NULL, updated_at bigint NOT NULL, CONSTRAINT long_lived_keys_root_key_handle_check CHECK ((root_key_handle ~~ 'umbel-root-%'::text)), CONSTRAINT long_lived_keys_version_check CHECK ((version >= 1)));\n\
         CREATE TABLE umbel_keyring.epoch_keys (backend_id text COLLATE pg_catalog.\"C\" NOT NULL, schema_name text COLLATE pg_catalog.\"C\" NOT NULL, epoch bigint NOT NULL, period_id bigint NOT NULL, state text COLLATE pg_catalog.\"C\" NOT NULL, wrapped_key bytea NOT NULL, created_at bigint NOT NULL, switched_at bigint, retired_at bigint, CONSTRAINT epoch_keys_epoch_check CHECK ((epoch >= 1)), CONSTRAINT epoch_keys_period_id_check CHECK ((period_id >= 0)));\n\
         CREATE TABLE umbel_keyring.pending_key_destructions (key_handle text COLLATE pg_catalog.\"C\" NOT NULL, kind text COLLATE pg_catalog.\"C\" NOT NULL, created_at bigint NOT NULL, destroyed_at bigint);\n\
         CREATE TABLE umbel_keyring.move_reservations (id smallint NOT NULL, move_id text COLLATE pg_catalog.\"C\" NOT NULL, created_at bigint NOT NULL, revision bigint DEFAULT 1 NOT NULL, CONSTRAINT move_reservations_id_check CHECK ((id = 1)), CONSTRAINT move_reservations_revision_check CHECK ((revision >= 1)));\n\
         CREATE TABLE umbel_keyring.state_binding (id smallint NOT NULL, state_system_identifier text COLLATE pg_catalog.\"C\" NOT NULL, state_database text COLLATE pg_catalog.\"C\" NOT NULL, state_endpoint text COLLATE pg_catalog.\"C\" DEFAULT ''::text NOT NULL, state_timeline_id integer DEFAULT 1 NOT NULL, fence_seq bigint DEFAULT 1 NOT NULL, fence_nonce text COLLATE pg_catalog.\"C\" DEFAULT ''::text NOT NULL, bound_at bigint NOT NULL, CONSTRAINT state_binding_id_check CHECK ((id = 1)), CONSTRAINT state_binding_state_timeline_id_check CHECK ((state_timeline_id >= 1)), CONSTRAINT state_binding_fence_seq_check CHECK ((fence_seq >= 1)));\n\
         ALTER TABLE ONLY umbel_keyring.schema_version ADD CONSTRAINT schema_version_pkey PRIMARY KEY (id);\n\
         ALTER TABLE ONLY umbel_keyring.state ADD CONSTRAINT state_pkey PRIMARY KEY (id);\n\
         ALTER TABLE ONLY umbel_keyring.period_keys ADD CONSTRAINT period_keys_pkey PRIMARY KEY (backend_id, period_id);\n\
         ALTER TABLE ONLY umbel_keyring.period_keys ADD CONSTRAINT period_keys_key_handle_key UNIQUE (key_handle);\n\
         ALTER TABLE ONLY umbel_keyring.long_lived_keys ADD CONSTRAINT long_lived_keys_pkey PRIMARY KEY (name);\n\
         ALTER TABLE ONLY umbel_keyring.epoch_keys ADD CONSTRAINT epoch_keys_pkey PRIMARY KEY (backend_id, schema_name, epoch);\n\
         ALTER TABLE ONLY umbel_keyring.epoch_keys ADD CONSTRAINT epoch_keys_fk FOREIGN KEY (backend_id, period_id) REFERENCES umbel_keyring.period_keys (backend_id, period_id);\n\
         CREATE INDEX epoch_keys_period_idx ON umbel_keyring.epoch_keys USING btree (backend_id, period_id);\n\
         ALTER TABLE ONLY umbel_keyring.pending_key_destructions ADD CONSTRAINT pending_key_destructions_pkey PRIMARY KEY (key_handle);\n\
         ALTER TABLE ONLY umbel_keyring.move_reservations ADD CONSTRAINT move_reservations_pkey PRIMARY KEY (id);\n\
         ALTER TABLE ONLY umbel_keyring.state_binding ADD CONSTRAINT state_binding_pkey PRIMARY KEY (id);\n",
    );
    for &tbl in KEYRING_TABLES {
        ddl.push_str(&format!(
            "ALTER TABLE umbel_keyring.{tbl} ENABLE ROW LEVEL SECURITY;\n\
             ALTER TABLE umbel_keyring.{tbl} FORCE ROW LEVEL SECURITY;\n\
             CREATE POLICY umbel_rls_select ON umbel_keyring.{tbl} FOR SELECT USING ((current_setting('umbel.mode'::text, true) = ANY (ARRAY['read'::text, 'derivation'::text, 'admin'::text, 'rotation'::text, 'erase'::text])));\n\
             CREATE POLICY umbel_rls_insert ON umbel_keyring.{tbl} FOR INSERT WITH CHECK ((current_setting('umbel.mode'::text, true) = ANY (ARRAY['derivation'::text, 'admin'::text, 'rotation'::text, 'erase'::text])));\n\
             CREATE POLICY umbel_rls_update ON umbel_keyring.{tbl} FOR UPDATE USING ((current_setting('umbel.mode'::text, true) = ANY (ARRAY['derivation'::text, 'admin'::text, 'rotation'::text, 'erase'::text]))) WITH CHECK ((current_setting('umbel.mode'::text, true) = ANY (ARRAY['derivation'::text, 'admin'::text, 'rotation'::text, 'erase'::text])));\n\
             CREATE POLICY umbel_rls_delete ON umbel_keyring.{tbl} FOR DELETE USING ((current_setting('umbel.mode'::text, true) = ANY (ARRAY['derivation'::text, 'admin'::text, 'rotation'::text, 'erase'::text])));\n"
        ));
    }
    ddl
}

#[test]
fn parses_positional_inserts_column_inserts_and_multiline_rows_per_insert() {
    let schema_v2_ddl = schema_v2_ddl_with_rls();
    let sql = format!(
        "\n\\restrict abc123\n{schema_v2_ddl}\
INSERT INTO umbel_keyring.schema_version VALUES (1, 2, 1765000000000);
INSERT INTO umbel_keyring.state (id, generation, root_key_handle, root_created_at, last_verified_at, updated_at) VALUES (1, 2, 'umbel-root-abc', 1765000000000, NULL, 1765000000000);
INSERT INTO umbel_keyring.long_lived_keys VALUES
\t('naming', 1, 'umbel-root-abc', '\\x0102'::bytea, 1765000000000, 1765000000000),
\t('attest', 1, 'umbel-root-abc', '\\x0304'::bytea, 1765000000000, 1765000000000);
INSERT INTO umbel_keyring.pending_key_destructions VALUES ('umbel-root-old', 'root', 1765000000000, 1765000001000);
INSERT INTO umbel_keyring.state_binding VALUES (1, '7400000000000000001', 'umbel_state', '127.0.0.1:5432', 1, 3, 'nonce-abc', 1765000000000);
\\unrestrict abc123\n"
    );
    let parsed = parse_pg_keyring_dump(&sql).expect("parse multi-line inserts");
    assert_eq!(parsed.schema_version, Some(2));
    assert!(parsed.state_binding.is_some());
    assert_eq!(parsed.root_key_handle.as_deref(), Some("umbel-root-abc"));
    assert_eq!(parsed.long_lived.len(), 2);
    assert_eq!(parsed.long_lived[0].name, "naming");
    assert_eq!(parsed.long_lived[0].wrapped_key, vec![1, 2]);
    assert_eq!(parsed.long_lived[1].name, "attest");
    assert_eq!(parsed.long_lived[1].wrapped_key, vec![3, 4]);
    assert_eq!(parsed.pending_destructions.len(), 1);
    assert_eq!(parsed.pending_destructions[0].key_handle, "umbel-root-old");
    for &tbl in KEYRING_TABLES {
        assert!(parsed.saw_tables.contains(tbl), "missing {tbl}");
    }
}

#[test]
fn ignores_block_comments_dollar_quotes_and_non_keyring_copy_data() {
    let sql = r#"
/* Block comment containing fake rows:
INSERT INTO umbel_keyring.state VALUES (1, 9, 'umbel-root-commented', 1, NULL, 1);
/* nested comment
CREATE TABLE umbel_keyring.pending_key_destructions (key_handle text);
*/
*/
COMMENT ON TABLE public.decoy IS $$
INSERT INTO umbel_keyring.state VALUES (1, 9, 'umbel-root-dollar', 1, NULL, 1);
$$;
SELECT '
INSERT INTO umbel_keyring.state VALUES (1, 9, ''umbel-root-quoted'', 1, NULL, 1);
';
COPY public.notes (id, body) FROM stdin;
1	INSERT INTO umbel_keyring.state VALUES (1, 9, 'umbel-root-spoofed', 1, NULL, 1);
\.
INSERT INTO umbel_keyring.schema_version VALUES (1, 1, 100);
INSERT INTO umbel_keyring.state VALUES (1, 1, 'umbel-root-real', 100, NULL, 100);
"#;
    let parsed = parse_pg_keyring_dump(sql).expect("parse with comments and quotes");
    assert_eq!(parsed.root_key_handle.as_deref(), Some("umbel-root-real"));
    assert!(
        !parsed.saw_tables.contains("pending_key_destructions"),
        "commented CREATE TABLE must not count as present"
    );
}

#[test]
fn rejects_duplicate_primary_keys_and_unique_handles() {
    let dup_ll = r#"
INSERT INTO umbel_keyring.long_lived_keys VALUES ('naming', 1, 'umbel-root-a', '\x01'::bytea, 1, 1);
INSERT INTO umbel_keyring.long_lived_keys VALUES ('naming', 1, 'umbel-root-a', '\x02'::bytea, 1, 1);
"#;
    assert!(matches!(
        parse_pg_keyring_dump(dup_ll),
        Err(StoreError::Corrupt(_))
    ));

    let dup_period_handle = r#"
INSERT INTO umbel_keyring.period_keys VALUES ('main', 1, 'umbel-p-dup', 'active', 1, NULL);
INSERT INTO umbel_keyring.period_keys VALUES ('main', 2, 'umbel-p-dup', 'active', 1, NULL);
"#;
    assert!(matches!(
        parse_pg_keyring_dump(dup_period_handle),
        Err(StoreError::Corrupt(_))
    ));

    let dup_epoch = r#"
INSERT INTO umbel_keyring.period_keys VALUES ('main', 1, 'umbel-p-1', 'active', 1, NULL);
INSERT INTO umbel_keyring.epoch_keys VALUES ('main', 's1', 1, 1, 'current', '\x01'::bytea, 1, 1, NULL);
INSERT INTO umbel_keyring.epoch_keys VALUES ('main', 's1', 1, 1, 'current', '\x02'::bytea, 1, 1, NULL);
"#;
    assert!(matches!(
        parse_pg_keyring_dump(dup_epoch),
        Err(StoreError::Corrupt(_))
    ));

    let dup_state = r#"
INSERT INTO umbel_keyring.state VALUES (1, 1, 'umbel-root-a', 1, NULL, 1);
INSERT INTO umbel_keyring.state VALUES (1, 2, 'umbel-root-b', 1, NULL, 1);
"#;
    assert!(matches!(
        parse_pg_keyring_dump(dup_state),
        Err(StoreError::Corrupt(_))
    ));
}

#[test]
fn rejects_truncated_copy_truncated_insert_and_unclosed_comment() {
    let truncated_copy =
        "COPY umbel_keyring.schema_version (id, version, updated_at) FROM stdin;\n1\t1\t100\n";
    assert!(matches!(
        parse_pg_keyring_dump(truncated_copy),
        Err(StoreError::Corrupt(_))
    ));

    let truncated_insert = "INSERT INTO umbel_keyring.schema_version VALUES (1, 1, 100)";
    assert!(matches!(
        parse_pg_keyring_dump(truncated_insert),
        Err(StoreError::Corrupt(_))
    ));

    let unclosed_comment = "/* unterminated comment";
    assert!(matches!(
        parse_pg_keyring_dump(unclosed_comment),
        Err(StoreError::Corrupt(_))
    ));
}

#[test]
fn rejects_column_count_mismatch_and_unterminated_string() {
    let bad_cols =
        "COPY umbel_keyring.schema_version (id, version, updated_at) FROM stdin;\n1\t1\n\\.\n";
    assert!(matches!(
        parse_pg_keyring_dump(bad_cols),
        Err(StoreError::Corrupt(_))
    ));

    let bad_quote =
        "INSERT INTO umbel_keyring.state VALUES (1, 1, 'umbel-root-unterminated, 1, NULL, 1);";
    assert!(matches!(
        parse_pg_keyring_dump(bad_quote),
        Err(StoreError::Corrupt(_))
    ));
}

#[test]
fn rejects_single_quoted_dotted_ident_and_invalid_columns_or_types() {
    // Single quoted relation name containing a dot must NOT match `umbel_keyring.state`.
    let dotted = r#"
CREATE TABLE "umbel_keyring.state" (id smallint);
COPY "umbel_keyring.state" (id, generation, root_key_handle, root_created_at, last_verified_at, updated_at) FROM stdin;
1	1	umbel-root-spoof	100	\N	100
\.
INSERT INTO "umbel_keyring.state" VALUES (1, 1, 'umbel-root-spoof2', 100, NULL, 100);
"#;
    let parsed = parse_pg_keyring_dump(dotted).expect("unrelated quoted table is ignored");
    assert!(!parsed.saw_tables.contains("state"));
    assert!(parsed.root_key_handle.is_none());

    // Duplicate column names in explicit column list must be rejected.
    let dup_col = "INSERT INTO umbel_keyring.state (id, id, generation, root_key_handle, root_created_at, updated_at) VALUES (1, 1, 1, 'umbel-root-a', 100, 100);";
    assert!(matches!(
        parse_pg_keyring_dump(dup_col),
        Err(StoreError::Corrupt(_))
    ));

    // Unknown column names in explicit column list must be rejected.
    let unknown_col = "INSERT INTO umbel_keyring.state (id, bogusbogus, root_key_handle, root_created_at, updated_at) VALUES (1, 1, 'umbel-root-a', 100, 100);";
    assert!(matches!(
        parse_pg_keyring_dump(unknown_col),
        Err(StoreError::Corrupt(_))
    ));

    // Missing/NULL NOT NULL column `root_created_at` must be rejected.
    let null_required =
        "INSERT INTO umbel_keyring.state VALUES (1, 1, 'umbel-root-a', NULL, NULL, 100);";
    assert!(matches!(
        parse_pg_keyring_dump(null_required),
        Err(StoreError::Corrupt(_))
    ));

    // Invalid bigint in `state.generation` or `schema_version.updated_at` must be rejected.
    let bad_gen = "INSERT INTO umbel_keyring.state VALUES (1, 0, 'umbel-root-a', 100, NULL, 100);";
    assert!(matches!(
        parse_pg_keyring_dump(bad_gen),
        Err(StoreError::Corrupt(_))
    ));
    let bad_ts = "INSERT INTO umbel_keyring.schema_version VALUES (1, 1, 'not-a-bigint');";
    assert!(matches!(
        parse_pg_keyring_dump(bad_ts),
        Err(StoreError::Corrupt(_))
    ));

    // Incompatible SQL casts and trailing expressions in INSERT VALUES must be rejected.
    let bad_cast =
        "INSERT INTO umbel_keyring.state VALUES (1, 1, 'umbel-root-a'::integer, 100, NULL, 100);";
    assert!(matches!(
        parse_pg_keyring_dump(bad_cast),
        Err(StoreError::Corrupt(_))
    ));
    let trailing_expr = "INSERT INTO umbel_keyring.state VALUES (1, 1, 'umbel-root-a' || '-suffix', 100, NULL, 100);";
    assert!(matches!(
        parse_pg_keyring_dump(trailing_expr),
        Err(StoreError::Corrupt(_))
    ));
    let expr_int = "INSERT INTO umbel_keyring.schema_version VALUES (1, 1 + 0, 100);";
    assert!(matches!(
        parse_pg_keyring_dump(expr_int),
        Err(StoreError::Corrupt(_))
    ));
    // Out-of-range numeric casts (`smallint`, `integer`) must be rejected even if the
    // destination column is `bigint`, WITHOUT echoing the literal value into the error!
    let overflow_smallint = "INSERT INTO umbel_keyring.state VALUES (1, 1, 'umbel-root-a', 1700000000000::smallint, NULL, 100);";
    let Err(err_small) = parse_pg_keyring_dump(overflow_smallint) else {
        panic!("smallint overflow must fail");
    };
    assert!(matches!(err_small, StoreError::Corrupt(_)));
    assert!(!err_small.to_string().contains("1700000000000"));
    let overflow_int4 = "INSERT INTO umbel_keyring.state VALUES (1, 1, 'umbel-root-a', 1700000000000::integer, NULL, 100);";
    assert!(matches!(
        parse_pg_keyring_dump(overflow_int4),
        Err(StoreError::Corrupt(_))
    ));
    // Unquoted bare identifiers (column references in PostgreSQL) and unquoted numbers for
    // text columns must be rejected without echoing the token.
    let bare_ident =
        "INSERT INTO umbel_keyring.state VALUES (1, 1, secret_token_xyz, 100, NULL, 100);";
    let Err(err_bare) = parse_pg_keyring_dump(bare_ident) else {
        panic!("bare ident must fail");
    };
    assert!(matches!(err_bare, StoreError::Corrupt(_)));
    assert!(!err_bare.to_string().contains("secret_token_xyz"));
    let unquoted_int_text = "INSERT INTO umbel_keyring.state VALUES (1, 1, 12345, 100, NULL, 100);";
    assert!(matches!(
        parse_pg_keyring_dump(unquoted_int_text),
        Err(StoreError::Corrupt(_))
    ));
    // Escaped non-ASCII UTF-8 character in E'...' must fail closed without panicking on char boundary!
    let escaped_utf8 =
        "INSERT INTO umbel_keyring.state VALUES (1, 1, E'umbel-root-\\é', 100, NULL, 100);";
    assert!(matches!(
        parse_pg_keyring_dump(escaped_utf8),
        Err(StoreError::Corrupt(_))
    ));
    // Mutating/destructive statements (`DELETE`, `UPDATE`, `TRUNCATE`, `DROP`) must fail closed.
    for bad_stmt in [
        "DELETE FROM umbel_keyring.epoch_keys;",
        "UPDATE umbel_keyring.state SET generation = 99;",
        "TRUNCATE umbel_keyring.long_lived_keys;",
        "DROP TABLE umbel_keyring.state;",
    ] {
        assert!(
            matches!(parse_pg_keyring_dump(bad_stmt), Err(StoreError::Corrupt(_))),
            "mutating statement must be rejected: {bad_stmt}"
        );
    }
    // Valid column-appropriate cast (`::bytea`, `::text`, `::bigint`) is accepted.
    let valid_cast = "INSERT INTO umbel_keyring.state VALUES (1::smallint, 1::bigint, 'umbel-root-ok'::text, 100::bigint, NULL, 100);";
    let parsed_cast = parse_pg_keyring_dump(valid_cast).expect("valid casts parse cleanly");
    assert_eq!(
        parsed_cast.root_key_handle.as_deref(),
        Some("umbel-root-ok")
    );
    assert_eq!(parsed_cast.state_generation, Some(1));
}

#[test]
fn rejects_unsafe_psql_directives_and_redacts_bad_row_values() {
    // Unsupported psql backslash directives and unqualified keyring statements must fail.
    for bad_sql in [
        "\\! echo pwned\nINSERT INTO umbel_keyring.schema_version VALUES (1, 1, 100);",
        "\\i /etc/passwd\nINSERT INTO umbel_keyring.schema_version VALUES (1, 1, 100);",
        "\\copy public.x FROM '/etc/passwd'\nINSERT INTO umbel_keyring.schema_version VALUES (1, 1, 100);",
        "\\connect otherdb\nINSERT INTO umbel_keyring.schema_version VALUES (1, 1, 100);",
        "INSERT INTO period_keys VALUES ('main', 1, 'umbel-p-x', 'active', 1, NULL);",
        "COPY epoch_keys FROM stdin;\n\\.\n",
        "CREATE TABLE state (id smallint);",
        "COPY umbel_keyring.state (id, generation, root_key_handle, root_created_at, last_verified_at, updated_at) FROM stdin;\n1\t1\tumbel-root-\\141\t100\t\\N\t100\n\\.\n",
        "COPY umbel_keyring.state (id, generation, root_key_handle, root_created_at, last_verified_at, updated_at) FROM stdin;\n1\t1\tumbel-root-\\x41\t100\t\\N\t100\n\\.\n",
        "INSERT INTO umbel_keyring.state VALUES (1, 1, E'umbel-root-\\141', 100, NULL, 100);",
        "INSERT INTO umbel_keyring.state VALUES (1, 1, E'umbel-root-\\x41', 100, NULL, 100);",
        "INSERT INTO umbel_keyring.state VALUES (1, 1, E'umbel-root-\\u0061', 100, NULL, 100);",
    ] {
        assert!(
            matches!(parse_pg_keyring_dump(bad_sql), Err(StoreError::Corrupt(_))),
            "unsafe SQL/meta-command must be rejected: {bad_sql}"
        );
    }

    // Invalid dump values must NEVER be echoed back into StoreError::Corrupt diagnostics.
    for (sql, sentinel) in [
        (
            "INSERT INTO umbel_keyring.state VALUES (1, 1, 'SENTINEL_ROOT_991', 100, NULL, 100);",
            "SENTINEL_ROOT_991",
        ),
        (
            "INSERT INTO umbel_keyring.period_keys VALUES ('main', 1, 'SENTINEL_PERIOD_992', 'active', 100, NULL);",
            "SENTINEL_PERIOD_992",
        ),
        (
            "INSERT INTO umbel_keyring.period_keys VALUES ('main', 1, 'umbel-p-ok', 'SENTINEL_STATE_993', 100, NULL);",
            "SENTINEL_STATE_993",
        ),
        (
            "INSERT INTO umbel_keyring.long_lived_keys VALUES ('SENTINEL_LL_994', 1, 'SENTINEL_BADROOT_994', '\\x01'::bytea, 100, 100);",
            "SENTINEL_BADROOT_994",
        ),
        (
            "INSERT INTO umbel_keyring.state (id, SENTINEL_COL_995) VALUES (1, 1);",
            "SENTINEL_COL_995",
        ),
        (
            "INSERT INTO umbel_keyring.state VALUES (1, 1, 'umbel-root-ok'::SENTINEL_CAST_996, 100, NULL, 100);",
            "SENTINEL_CAST_996",
        ),
        (
            "INSERT INTO umbel_keyring.state VALUES (1, 1, 'umbel-root-ok'::SENTINEL_BAD_CAST_888 trailing, 100, NULL, 100);",
            "SENTINEL_BAD_CAST_888",
        ),
    ] {
        let Err(err) = parse_pg_keyring_dump(sql) else {
            panic!("expected Corrupt for sentinel case: {sql}");
        };
        assert!(matches!(err, StoreError::Corrupt(_)));
        assert!(
            !err.to_string().contains(sentinel),
            "error message must not echo untrusted sentinel `{sentinel}`: {err}"
        );
    }
}

#[test]
fn semantic_verify_rejects_non_retired_retired_at_and_redacts_untrusted_values() {
    use crate::keyservice::TestKeyService;
    use crate::seal::encode_hex;

    let ks = TestKeyService::new();
    let root_h = ks.create("umbel-root-live").expect("root");
    let other_root_h = ks.create("umbel-root-other").expect("other root");
    let period_h = ks.create("umbel-p-live").expect("period");
    let naming = [0x11u8; KEY_BYTES];
    let attest = [0x22u8; KEY_BYTES];
    let state_lookup = [0x33u8; KEY_BYTES];
    let ep1 = [0x44u8; KEY_BYTES];

    let wrap_ll = |h: &KeyHandle, name: &str, bytes: &[u8; KEY_BYTES]| {
        let aad = long_lived_aad(name, 1);
        encode_hex(&ks.wrap(h, bytes, &aad).expect("wrap ll"))
    };
    let ep1_hex = encode_hex(
        &ks.wrap(&period_h, &ep1, &epoch_key_aad("main", "s_alpha", 1, 1))
            .expect("wrap ep1"),
    );

    let schema_v2_ddl = schema_v2_ddl_with_rls();
    let base_header = format!(
        "{schema_v2_ddl}\
         INSERT INTO umbel_keyring.schema_version VALUES (1, {KEYRING_SCHEMA_VERSION}, 100);\n\
         INSERT INTO umbel_keyring.state VALUES (1, 1, '{r}', 100, NULL, 100);\n\
         INSERT INTO umbel_keyring.period_keys VALUES ('main', 1, '{p}', 'active', 100, NULL);\n\
         INSERT INTO umbel_keyring.long_lived_keys VALUES ('naming', 1, '{r}', '\\x{nm}'::bytea, 100, 100);\n\
         INSERT INTO umbel_keyring.long_lived_keys VALUES ('attest', 1, '{r}', '\\x{at}'::bytea, 100, 100);\n\
         INSERT INTO umbel_keyring.long_lived_keys VALUES ('state_lookup', 1, '{r}', '\\x{sl}'::bytea, 100, 100);\n",
        r = root_h.as_str(),
        p = period_h.as_str(),
        nm = wrap_ll(&root_h, NAMING_KEY, &naming),
        at = wrap_ll(&root_h, ATTEST_KEY, &attest),
        sl = wrap_ll(&root_h, STATE_LOOKUP_KEY, &state_lookup),
    );

    let dir = tempfile::tempdir().expect("tempdir");
    let ctx = LivePgVerifyContext::default();
    let expected = vec![("main".to_owned(), "s_alpha".to_owned(), 1)];

    // 1. Syntactically valid dump with mismatched long_lived_keys root handle + sentinel name.
    let bad_ll_path = dir.path().join("bad-ll.sql");
    let bad_ll_sql = format!(
        "{base_header}\
         INSERT INTO umbel_keyring.long_lived_keys VALUES ('SENTINEL_LL_NAME_777', 1, '{}', '\\x{}'::bytea, 100, 100);\n\
         INSERT INTO umbel_keyring.epoch_keys VALUES ('main', 's_alpha', 1, 1, 'current', '\\x{ep1_hex}'::bytea, 100, 100, NULL);\n",
        other_root_h.as_str(),
        wrap_ll(&other_root_h, "SENTINEL_LL_NAME_777", &[0x55u8; KEY_BYTES]),
    );
    fs::write(&bad_ll_path, bad_ll_sql).unwrap();
    let err1 = verify_pg_keyring_dump(&bad_ll_path, &ks, &naming, &expected, &ctx)
        .expect_err("mismatched root handle must fail semantic verification");
    assert!(matches!(err1, StoreError::Corrupt(_)));
    assert!(!err1.to_string().contains("SENTINEL_LL_NAME_777"));
    assert!(!err1.to_string().contains(other_root_h.as_str()));

    // 2. Syntactically valid dump with control-char handle in pending_key_destructions.
    let bad_pd_path = dir.path().join("bad-pd.sql");
    let bad_pd_sql = format!(
        "{base_header}\
         INSERT INTO umbel_keyring.epoch_keys VALUES ('main', 's_alpha', 1, 1, 'current', '\\x{ep1_hex}'::bytea, 100, 100, NULL);\n\
         INSERT INTO umbel_keyring.pending_key_destructions VALUES ('umbel-root-bad\x07SENTINEL_CTRL_779', 'root', 100, NULL);\n"
    );
    fs::write(&bad_pd_path, bad_pd_sql).unwrap();
    let err2 = verify_pg_keyring_dump(&bad_pd_path, &ks, &naming, &expected, &ctx)
        .expect_err("control-char key handle must fail KeyHandle::parse without echoing");
    assert!(matches!(err2, StoreError::Corrupt(_)));
    assert!(!err2.to_string().contains("SENTINEL_CTRL_779"));

    // 3. `current` epoch carrying a pre-populated `retired_at` timestamp must fail closed.
    let bad_ret_path = dir.path().join("bad-cur-ret.sql");
    let bad_ret_sql = format!(
        "{base_header}\
         INSERT INTO umbel_keyring.epoch_keys VALUES ('main', 's_alpha', 1, 1, 'current', '\\x{ep1_hex}'::bytea, 100, 100, 50);\n"
    );
    fs::write(&bad_ret_path, bad_ret_sql).unwrap();
    let err3 = verify_pg_keyring_dump(&bad_ret_path, &ks, &naming, &expected, &ctx)
        .expect_err("current epoch with retired_at must fail closed");
    assert!(matches!(err3, StoreError::Corrupt(_)));
}

#[test]
fn dump_parser_blocks_ident_dollar_desync_and_bad_casts() {
    // 1. `$` and UTF-8 bytes inside SQL identifiers must never start dollar quotes or E'...'.
    for desync in [
        "CREATE TABLE public.t (a$x$ int);\nDELETE FROM umbel_keyring.epoch_keys;\nCREATE TABLE public.u (b$x$ int);",
        "CREATE TABLE public.t (é$x$ int);\nDELETE FROM umbel_keyring.epoch_keys;\nCREATE TABLE public.u (ö$x$ int);",
        "CREATE TABLE public.t (a$E'\\' int);\nDELETE FROM umbel_keyring.epoch_keys;\n-- '",
    ] {
        assert!(
            matches!(parse_pg_keyring_dump(desync), Err(StoreError::Corrupt(_))),
            "identifier dollar/escape desync must fail closed: `{desync}`"
        );
    }

    // 2. Keyring INSERT casts must preserve identifier boundaries (`"pg_catalog.text"` != `pg_catalog.text`).
    let bad_quoted_cast = "INSERT INTO umbel_keyring.state VALUES (1, 1, 'umbel-root-ok'::\"pg_catalog.text\", 100, NULL, 100);";
    assert!(matches!(
        parse_pg_keyring_dump(bad_quoted_cast),
        Err(StoreError::Corrupt(_))
    ));
    let ok_qualified_cast = "INSERT INTO umbel_keyring.state VALUES (1, 1, 'umbel-root-ok'::pg_catalog.text, 100, NULL, 100);";
    assert!(
        parse_pg_keyring_dump(ok_qualified_cast).is_ok(),
        "valid pg_catalog.text cast must pass"
    );
}

#[test]
fn pr2_review_accepts_root_alloc_creating_period_and_unreferenced_active_period() {
    use crate::keyservice::TestKeyService;
    use crate::seal::encode_hex;

    let ks = TestKeyService::new();
    let root_h = ks.create("umbel-root-live").expect("root");
    let dead_alloc_h = ks.create("umbel-root-alloc-dead").expect("alloc dead");
    ks.destroy(&dead_alloc_h).expect("destroy dead alloc");
    let inflight_alloc_h = ks.create("umbel-root-alloc-fly").expect("alloc fly");
    let period_h = ks.create("umbel-p-live").expect("period");
    let orphan_active_p = ks.create("umbel-p-copy-orphan").expect("orphan active");
    let creating_p = ks.create("umbel-p-creating").expect("creating period");

    let naming = [0x11u8; KEY_BYTES];
    let attest = [0x22u8; KEY_BYTES];
    let state_lookup = [0x33u8; KEY_BYTES];
    let ep1 = [0x44u8; KEY_BYTES];

    let wrap_ll = |h: &KeyHandle, name: &str, bytes: &[u8; KEY_BYTES]| {
        encode_hex(
            &ks.wrap(h, bytes, &long_lived_aad(name, 1))
                .expect("wrap ll"),
        )
    };
    let ep1_hex = encode_hex(
        &ks.wrap(&period_h, &ep1, &epoch_key_aad("main", "s_alpha", 1, 1))
            .expect("wrap ep1"),
    );

    let base_sql = format!(
        "{ddl}\
         INSERT INTO umbel_keyring.schema_version VALUES (1, {KEYRING_SCHEMA_VERSION}, 100);\n\
         INSERT INTO umbel_keyring.state VALUES (1, 1, '{r}', 100, NULL, 100);\n\
         INSERT INTO umbel_keyring.period_keys VALUES ('main', 1, '{p}', 'active', 100, NULL);\n\
         INSERT INTO umbel_keyring.period_keys VALUES ('main', 2, '{op}', 'active', 100, NULL);\n\
         INSERT INTO umbel_keyring.long_lived_keys VALUES ('naming', 1, '{r}', '\\x{nm}'::bytea, 100, 100);\n\
         INSERT INTO umbel_keyring.long_lived_keys VALUES ('attest', 1, '{r}', '\\x{at}'::bytea, 100, 100);\n\
         INSERT INTO umbel_keyring.long_lived_keys VALUES ('state_lookup', 1, '{r}', '\\x{sl}'::bytea, 100, 100);\n\
         INSERT INTO umbel_keyring.epoch_keys VALUES ('main', 's_alpha', 1, 1, 'current', '\\x{ep1_hex}'::bytea, 100, 100, NULL);\n\
         INSERT INTO umbel_keyring.pending_key_destructions VALUES ('{da}', 'root_alloc', 100, 120);\n",
        ddl = schema_v2_ddl_with_rls(),
        r = root_h.as_str(),
        p = period_h.as_str(),
        op = orphan_active_p.as_str(),
        da = dead_alloc_h.as_str(),
        nm = wrap_ll(&root_h, NAMING_KEY, &naming),
        at = wrap_ll(&root_h, ATTEST_KEY, &attest),
        sl = wrap_ll(&root_h, STATE_LOOKUP_KEY, &state_lookup),
    );

    let dir = tempfile::tempdir().expect("tempdir");
    let expected = vec![("main".to_owned(), "s_alpha".to_owned(), 1)];

    // 1. Completed `root_alloc` (`destroyed_at >= created_at` + HSM Destroyed) and unreferenced
    //    active period verify cleanly.
    let dump_path = dir.path().join("valid-runtime-states.sql");
    fs::write(&dump_path, &base_sql).expect("write dump");
    let ctx = LivePgVerifyContext::default();
    let report = verify_pg_keyring_dump(&dump_path, &ks, &naming, &expected, &ctx)
        .expect("completed root_alloc and unreferenced active period must verify");
    assert_eq!(report.period_keys_checked, 2);
    assert_eq!(report.pending_destructions_checked, 1);

    // 2. Unresolved `creating` period or unresolved `root_alloc` (`-1` or `NULL`) MUST be refused
    //    with `Conflict` even when live_ctx records the same in-flight allocation.
    let creating_sql = format!(
        "{base_sql}INSERT INTO umbel_keyring.period_keys VALUES ('main', 3, '{}', 'creating', 100, NULL);\n",
        creating_p.as_str()
    );
    let creating_path = dir.path().join("creating-period.sql");
    fs::write(&creating_path, &creating_sql).expect("write creating dump");
    let mut ctx_creating = ctx.clone();
    ctx_creating
        .live_creating_periods
        .insert(("main".to_owned(), 3), creating_p.as_str().to_owned());
    assert!(matches!(
        verify_pg_keyring_dump(&creating_path, &ks, &naming, &expected, &ctx_creating),
        Err(StoreError::Conflict { .. })
    ));

    let inflight_alloc_sql = format!(
        "{base_sql}INSERT INTO umbel_keyring.pending_key_destructions VALUES ('{}', 'root_alloc', 100, -1);\n",
        inflight_alloc_h.as_str()
    );
    let inflight_alloc_path = dir.path().join("inflight-root-alloc.sql");
    fs::write(&inflight_alloc_path, &inflight_alloc_sql).expect("write inflight alloc dump");
    let mut ctx_alloc = ctx.clone();
    ctx_alloc
        .live_retired_roots
        .insert(inflight_alloc_h.as_str().to_owned());
    ctx_alloc
        .live_unfinished_roots
        .insert(inflight_alloc_h.as_str().to_owned());
    assert!(matches!(
        verify_pg_keyring_dump(&inflight_alloc_path, &ks, &naming, &expected, &ctx_alloc),
        Err(StoreError::Conflict { .. })
    ));

    // A copy row marked `destroying` must NOT satisfy coverage for a live `creating` reservation.
    let bad_state_sql = format!(
        "{base_sql}INSERT INTO umbel_keyring.period_keys VALUES ('main', 3, '{}', 'destroying', 100, NULL);\n",
        creating_p.as_str()
    );
    let bad_state_path = dir.path().join("destroying-for-creating.sql");
    fs::write(&bad_state_path, bad_state_sql).expect("write bad state dump");
    let err = verify_pg_keyring_dump(&bad_state_path, &ks, &naming, &expected, &ctx_creating)
        .expect_err("copy `destroying` must not cover live `creating` reservation");
    assert!(matches!(err, StoreError::Corrupt(_)));

    // 3. A completed `root_alloc` destruction record whose handle was never created in the HSM
    //    (`KeyServiceError::KeyDestroyed`) verifies cleanly, while a `NULL` `root_alloc` is refused.
    struct AbsentRootAllocKs<'a> {
        inner: &'a TestKeyService,
        absent_handle: String,
    }
    impl KeyService for AbsentRootAllocKs<'_> {
        fn descriptor(&self) -> crate::keyservice::KeyServiceDescriptor {
            self.inner.descriptor()
        }
        fn create(&self, label: &str) -> Result<KeyHandle, KeyServiceError> {
            self.inner.create(label)
        }
        fn wrap(
            &self,
            key: &KeyHandle,
            plaintext: &[u8; 32],
            aad: &[u8],
        ) -> Result<Vec<u8>, KeyServiceError> {
            self.inner.wrap(key, plaintext, aad)
        }
        fn unwrap(
            &self,
            key: &KeyHandle,
            ciphertext: &[u8],
            aad: &[u8],
        ) -> Result<Zeroizing<[u8; 32]>, KeyServiceError> {
            self.inner.unwrap(key, ciphertext, aad)
        }
        fn destroy(
            &self,
            key: &KeyHandle,
        ) -> Result<crate::keyservice::Destroyed, KeyServiceError> {
            self.inner.destroy(key)
        }
        fn state(&self, key: &KeyHandle) -> Result<KeyState, KeyServiceError> {
            if key.as_str() == self.absent_handle {
                return Err(KeyServiceError::KeyDestroyed("never created".to_owned()));
            }
            self.inner.state(key)
        }
    }
    let absent_alloc_h = "umbel-root-absent-done";
    let ks_absent = AbsentRootAllocKs {
        inner: &ks,
        absent_handle: absent_alloc_h.to_owned(),
    };
    let done_absent_sql = format!(
        "{base_sql}INSERT INTO umbel_keyring.pending_key_destructions VALUES ('{absent_alloc_h}', 'root_alloc', 100, 120);\n"
    );
    let done_absent_path = dir.path().join("done-absent-root-alloc.sql");
    fs::write(&done_absent_path, done_absent_sql).expect("write done absent dump");
    let report_done_absent =
        verify_pg_keyring_dump(&done_absent_path, &ks_absent, &naming, &expected, &ctx)
            .expect("completed root_alloc with absent HSM key must verify");
    assert_eq!(report_done_absent.pending_destructions_checked, 2);

    let null_alloc_sql = format!(
        "{base_sql}INSERT INTO umbel_keyring.pending_key_destructions VALUES ('{absent_alloc_h}', 'root_alloc', 100, NULL);\n"
    );
    let null_alloc_path = dir.path().join("null-root-alloc.sql");
    fs::write(&null_alloc_path, null_alloc_sql).expect("write null alloc dump");
    assert!(matches!(
        verify_pg_keyring_dump(&null_alloc_path, &ks_absent, &naming, &expected, &ctx),
        Err(StoreError::Conflict { .. })
    ));
}

#[test]
fn pr2_review_rejects_uncommitted_tx_and_redacts_psql_meta_credentials() {
    for bad_tx in [
        "BEGIN;\nINSERT INTO umbel_keyring.schema_version VALUES (1, 1, 100);",
        "START TRANSACTION;\nINSERT INTO umbel_keyring.schema_version VALUES (1, 1, 100);",
        "BEGIN;\nINSERT INTO umbel_keyring.schema_version VALUES (1, 1, 100);\nROLLBACK;",
        "COMMIT;",
        "BEGIN;\nINSERT INTO umbel_keyring.schema_version VALUES (1, 1, 100);\nCOMMIT AND CHAIN;",
        "BEGIN;\nINSERT INTO umbel_keyring.schema_version VALUES (1, 1, 100);\nCOMMIT PREPARED 'xid1';",
        "BEGIN;\nINSERT INTO umbel_keyring.schema_version VALUES (1, 1, 100);\nEND PREPARED 'xid1';",
    ] {
        assert!(
            matches!(parse_pg_keyring_dump(bad_tx), Err(StoreError::Corrupt(_))),
            "uncommitted/invalid transaction control must fail closed: {bad_tx}"
        );
    }
    let ok_tx = "BEGIN;\nINSERT INTO umbel_keyring.schema_version VALUES (1, 1, 100);\nCOMMIT;";
    assert_eq!(
        parse_pg_keyring_dump(ok_tx)
            .expect("matched BEGIN/COMMIT must parse")
            .schema_version,
        Some(1)
    );

    let secret_meta = "\\connect postgres://admin:SECRET_PW_999@db.example/keyring\nINSERT INTO umbel_keyring.schema_version VALUES (1, 1, 100);";
    let Err(err) = parse_pg_keyring_dump(secret_meta) else {
        panic!("unsupported \\connect meta-command must fail");
    };
    assert!(matches!(err, StoreError::Corrupt(_)));
    assert!(
        !err.to_string().contains("SECRET_PW_999"),
        "error must NOT echo credentials from psql meta-command: {err}"
    );
}

#[test]
fn state_binding_dump_rows_enforce_schema_v2_constraints() {
    for bad_sb in [
        "INSERT INTO umbel_keyring.state_binding VALUES (2, 'sys', 'db', '', 1, 1, '', 100);",
        "INSERT INTO umbel_keyring.state_binding VALUES (1, 'sys', 'db', '', 0, 1, '', 100);",
        "INSERT INTO umbel_keyring.state_binding VALUES (1, 'sys', 'db', '', 1, 0, '', 100);",
        "INSERT INTO umbel_keyring.state_binding VALUES (1, 'sys', 'db', '', 1, 1, '', 100);\n\
         INSERT INTO umbel_keyring.state_binding VALUES (1, 'sys', 'db', '', 1, 2, '', 101);",
        "INSERT INTO umbel_keyring.state_binding VALUES (1, 'sys', 'db', '', 1, 1, 12345, 100);",
    ] {
        assert!(
            matches!(parse_pg_keyring_dump(bad_sb), Err(StoreError::Corrupt(_))),
            "invalid state_binding dump row must be rejected: {bad_sb}"
        );
    }

    let ok_casts = "INSERT INTO umbel_keyring.state_binding VALUES \
(1::smallint, 'sys'::text, 'db'::text, ''::text, 1::integer, 2::bigint, 'nonce'::text, 100::bigint);";
    let parsed_casts =
        parse_pg_keyring_dump(ok_casts).expect("valid state_binding casts must parse");
    assert!(parsed_casts.state_binding.is_some());

    let ok_copy = "COPY umbel_keyring.state_binding (id, state_system_identifier, state_database, state_endpoint, state_timeline_id, fence_seq, fence_nonce, bound_at) FROM stdin;\n\
1\t7400000000000000001\tumbel_state\t127.0.0.1:5432\t1\t5\tnonce-1\t1765000000000\n\\.\n";
    let parsed = parse_pg_keyring_dump(ok_copy).expect("valid state_binding COPY must parse");
    assert!(parsed.state_binding.is_some());
    assert!(parsed.saw_tables.contains("state_binding"));
}

#[test]
fn files_keyring_rotates_extended_host_keys_and_rejects_orphans() {
    use crate::keyring::KeyringBackend as _;

    let dir = tempfile::tempdir().expect("tempdir");
    let kr = FilesKeyring::open(dir.path()).expect("open files keyring");
    let original = vec![0x5Au8; 70];
    kr.import_extended_long_lived("host:approval", &original, None)
        .expect("import 70-byte extended host key");
    let fixed_32 = [0x33u8; 32];
    kr.import_long_lived("host:relay", &fixed_32)
        .expect("import 32-byte host key");

    let rotated = kr
        .rotate_host_keys_detailed()
        .expect("rotate logical host keys");
    assert_eq!(rotated, vec!["host:approval", "host:relay"]);

    let after_ext = kr
        .load_extended_long_lived("host:approval")
        .expect("load rotated extended host key")
        .expect("extended host key must remain readable");
    assert_eq!(after_ext.len(), 70);
    assert_ne!(&*after_ext, original.as_slice());

    let after_32 = kr
        .load_long_lived("host:relay")
        .expect("load rotated 32-byte host key")
        .expect("32-byte host key present");
    assert_ne!(&*after_32, &fixed_32);

    // Simulate a crash mid-extended-key-rotation: `pendingHostRotation = true` in `state.json`
    // while `host:approval:p1` was overwritten with mismatched bytes (so `:len` digest mismatches).
    // Re-running `rotate_host_keys_detailed()` MUST recover cleanly instead of failing closed.
    let p1_path = dir.path().join("long_lived").join(format!(
        "{}.key",
        crate::seal::encode_hex(b"host:approval:p1")
    ));
    fs::write(&p1_path, [0xEEu8; 32])
        .expect("simulate mixed extended chunk from mid-rotation crash");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&p1_path, fs::Permissions::from_mode(0o600)).expect("chmod p1 0600");
    }
    let state_path = dir.path().join("state.json");
    let mut state_val: serde_json::Value =
        serde_json::from_slice(&fs::read(&state_path).expect("read state.json"))
            .expect("parse state.json");
    state_val["pendingHostRotation"] = serde_json::json!(true);
    fs::write(
        &state_path,
        serde_json::to_vec(&state_val).expect("serialize state.json"),
    )
    .expect("write pendingHostRotation=true");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&state_path, fs::Permissions::from_mode(0o600)).expect("chmod 0600");
    }
    let recovered = kr
        .rotate_host_keys_detailed()
        .expect("retry after mid-extended-key crash must recover cleanly");
    assert_eq!(recovered, vec!["host:approval", "host:relay"]);
    let after_recovery = kr
        .load_extended_long_lived("host:approval")
        .expect("load recovered extended host key")
        .expect("recovered extended key present");
    assert_eq!(after_recovery.len(), 70);
    assert_ne!(&*after_recovery, &*after_ext);

    // An orphan extended chunk (`host:orphan:p1` with no `:len`) must fail closed with Corrupt.
    kr.import_long_lived("host:orphan:p1", &[0x99u8; 32])
        .expect("seed orphan chunk");
    let err = kr
        .rotate_host_keys_detailed()
        .expect_err("orphan extended chunk must fail rotation");
    assert!(
        matches!(err.error, StoreError::Corrupt(_)),
        "expected Corrupt on orphan extended chunk, got: {:?}",
        err.error
    );
}

#[test]
fn move_reservations_dump_v3_and_v2_backward_compat_enforced() {
    use crate::keyservice::TestKeyService;
    use crate::seal::encode_hex;

    // 1. Explicit casts on `move_id` & `revision` (positional order matches both fresh and
    //    ALTER TABLE upgraded tables: `id, move_id, created_at, revision`), token redaction,
    //    and constraint/duplicate rejection.
    let ok_cast = "INSERT INTO umbel_keyring.move_reservations VALUES \
(1::smallint, 'open:mv1:SECRET_TOK_999'::text, 1760000001000::bigint, 2::bigint);";
    let parsed_cast = parse_pg_keyring_dump(ok_cast).expect("valid move_reservations cast");
    assert_eq!(parsed_cast.move_reservation.as_deref(), Some("open:mv1:2"));

    for bad_mr in [
        "INSERT INTO umbel_keyring.move_reservations VALUES (2, 'open:mv1:tok', 100, 1);",
        "INSERT INTO umbel_keyring.move_reservations VALUES (1, 'bogus:SENTINEL_MR_991', 100, 1);",
        "INSERT INTO umbel_keyring.move_reservations VALUES (1, 'sealed:mv1:', 100, 1);",
        "INSERT INTO umbel_keyring.move_reservations VALUES (1, 'open:mv1:tok', 100, 0);",
        "INSERT INTO umbel_keyring.move_reservations VALUES (1, 'open:mv1:tok', 100, -1);",
        "INSERT INTO umbel_keyring.move_reservations VALUES (1, 'open:mv1:tok1', 100, 1);\n\
         INSERT INTO umbel_keyring.move_reservations VALUES (1, 'sealed:mv1:tok1', 101, 2);",
    ] {
        let Err(err) = parse_pg_keyring_dump(bad_mr) else {
            panic!("expected Corrupt for invalid move_reservations row: {bad_mr}");
        };
        assert!(matches!(err, StoreError::Corrupt(_)));
        assert!(!err.to_string().contains("SENTINEL_MR_991"));
    }

    // 2. Legacy v2 full dump (no `move_reservations` table) verifies cleanly against upgraded v3
    //    live keyring when no move is active, and fails closed when a move is active.
    let ks = TestKeyService::new();
    let root_h = ks.create("umbel-root-v2").expect("root");
    let period_h = ks.create("umbel-p-v2").expect("period");
    let naming = [0x11u8; KEY_BYTES];
    let attest = [0x22u8; KEY_BYTES];
    let state_lookup = [0x33u8; KEY_BYTES];
    let ep1 = [0x44u8; KEY_BYTES];
    let wrap_ll = |name: &str, bytes: &[u8; KEY_BYTES]| {
        encode_hex(
            &ks.wrap(&root_h, bytes, &long_lived_aad(name, 1))
                .expect("wrap ll"),
        )
    };
    let ep1_hex = encode_hex(
        &ks.wrap(&period_h, &ep1, &epoch_key_aad("main", "s_v2", 1, 1))
            .expect("wrap ep1"),
    );
    let v2_ddl: String = schema_v2_ddl_with_rls()
        .lines()
        .filter(|line| !line.contains("move_reservations"))
        .map(|line| format!("{line}\n"))
        .collect();
    let v2_rows = format!(
        "INSERT INTO umbel_keyring.state VALUES (1, 1, '{r}', 100, NULL, 100);\n\
         INSERT INTO umbel_keyring.period_keys VALUES ('main', 1, '{p}', 'active', 100, NULL);\n\
         INSERT INTO umbel_keyring.long_lived_keys VALUES ('naming', 1, '{r}', '\\x{nm}'::bytea, 100, 100);\n\
         INSERT INTO umbel_keyring.long_lived_keys VALUES ('attest', 1, '{r}', '\\x{at}'::bytea, 100, 100);\n\
         INSERT INTO umbel_keyring.long_lived_keys VALUES ('state_lookup', 1, '{r}', '\\x{sl}'::bytea, 100, 100);\n\
         INSERT INTO umbel_keyring.epoch_keys VALUES ('main', 's_v2', 1, 1, 'current', '\\x{ep1_hex}'::bytea, 100, 100, NULL);\n",
        r = root_h.as_str(),
        p = period_h.as_str(),
        nm = wrap_ll(NAMING_KEY, &naming),
        at = wrap_ll(ATTEST_KEY, &attest),
        sl = wrap_ll(STATE_LOOKUP_KEY, &state_lookup),
    );
    let dir = tempfile::tempdir().expect("tempdir");
    let v2_path = dir.path().join("legacy-v2.sql");
    fs::write(
        &v2_path,
        format!("{v2_ddl}INSERT INTO umbel_keyring.schema_version VALUES (1, 2, 100);\n{v2_rows}"),
    )
    .expect("write v2 dump");
    let expected = vec![("main".to_owned(), "s_v2".to_owned(), 1)];
    let mut ctx = LivePgVerifyContext::default();
    let rep_v2 = verify_pg_keyring_dump(&v2_path, &ks, &naming, &expected, &ctx)
        .expect("valid v2 dump must verify cleanly when live has no active move");
    assert_eq!(rep_v2.schema_version, 2);
    assert_eq!(rep_v2.verified_move_reservation, None);

    // 3. Stale v3 `open:mv1:1` dump (same keys & generation!) MUST be rejected against BOTH
    //    rotated `open:mv1:2` (open-to-open token rotation) AND `sealed:mv1:2`.
    let v3_open_path = dir.path().join("v3-open.sql");
    fs::write(
        &v3_open_path,
        format!(
            "{ddl}INSERT INTO umbel_keyring.schema_version VALUES (1, {KEYRING_SCHEMA_VERSION}, 100);\n\
             {v2_rows}INSERT INTO umbel_keyring.move_reservations VALUES (1, 'open:mv1:tok1', 100, 1);\n",
            ddl = schema_v2_ddl_with_rls(),
        ),
    )
    .expect("write v3 open dump");
    ctx.live_move_reservation = Some("open:mv1:1".to_owned());
    let rep_v3_match = verify_pg_keyring_dump(&v3_open_path, &ks, &naming, &expected, &ctx)
        .expect("matching v3 open:mv1:1 dump must verify");
    assert_eq!(
        rep_v3_match.verified_move_reservation.as_deref(),
        Some("open:mv1:1")
    );
    ctx.live_move_reservation = Some("open:mv1:2".to_owned());
    let err_rotated_open = verify_pg_keyring_dump(&v3_open_path, &ks, &naming, &expected, &ctx)
        .expect_err("pre-rotation v3 open:mv1:1 dump must fail against rotated live open:mv1:2");
    assert!(matches!(err_rotated_open, StoreError::Corrupt(_)));

    ctx.live_move_reservation = Some("sealed:mv1:2".to_owned());
    let err_v2_active = verify_pg_keyring_dump(&v2_path, &ks, &naming, &expected, &ctx)
        .expect_err("v2 dump must fail when live has active sealed reservation");
    assert!(matches!(err_v2_active, StoreError::Corrupt(_)));
    let err_stale_open = verify_pg_keyring_dump(&v3_open_path, &ks, &naming, &expected, &ctx)
        .expect_err("stale v3 open:mv1:1 dump must fail against live sealed:mv1:2");
    assert!(matches!(err_stale_open, StoreError::Corrupt(_)));

    // 4. Legacy v3 dump verifies cleanly alongside v4 (`KEYRING_SCHEMA_VERSION == 4`).
    let legacy_v3_path = dir.path().join("legacy-v3.sql");
    fs::write(
        &legacy_v3_path,
        format!(
            "{ddl}INSERT INTO umbel_keyring.schema_version VALUES (1, 3, 100);\n\
             {v2_rows}INSERT INTO umbel_keyring.move_reservations VALUES (1, 'open:mv1:tok1', 100, 1);\n",
            ddl = schema_v2_ddl_with_rls(),
        ),
    )
    .expect("write legacy v3 dump");
    ctx.live_move_reservation = Some("open:mv1:1".to_owned());
    let rep_legacy_v3 = verify_pg_keyring_dump(&legacy_v3_path, &ks, &naming, &expected, &ctx)
        .expect("legacy v3 dump must verify cleanly under schema v4");
    assert_eq!(rep_legacy_v3.schema_version, 3);
    assert_eq!(
        rep_legacy_v3.verified_move_reservation.as_deref(),
        Some("open:mv1:1")
    );
}

#[test]
fn dump_verify_enforces_state_binding_and_rejects_unresolved_allocations() {
    use crate::keyring::StateBindingSnapshot;
    use crate::keyservice::TestKeyService;
    use std::sync::Arc;

    let clock = Arc::new(crate::clock::FixedClock::new(1_760_000_000_000));
    let ks = TestKeyService::with_clock_and_delay(clock, 0);
    let root = ks.create("umbel-root-dump-sb").expect("root");
    let naming = [0x11u8; KEY_BYTES];
    let attest = [0x22u8; KEY_BYTES];
    let lookup = [0x33u8; KEY_BYTES];
    let wrap_hex = |name: &str, bytes: &[u8; KEY_BYTES]| -> String {
        let w = ks
            .wrap(&root, bytes, &long_lived_aad(name, 1))
            .expect("wrap");
        format!("\\\\x{}", crate::seal::encode_hex(&w))
    };
    let base_dump = |extra_period: &str, extra_pd: &str, state_binding_row: &str| {
        format!(
            "COPY umbel_keyring.schema_version (id, version, updated_at) FROM stdin;\n\
             1\t{KEYRING_SCHEMA_VERSION}\t1000\n\
             \\.\n\
             COPY umbel_keyring.state (id, generation, root_key_handle, root_created_at, last_verified_at, updated_at) FROM stdin;\n\
             1\t1\t{root}\t1000\t\\N\t1000\n\
             \\.\n\
             COPY umbel_keyring.period_keys (backend_id, period_id, key_handle, state, created_at, destroyed_at) FROM stdin;\n\
             {extra_period}\
             \\.\n\
             COPY umbel_keyring.long_lived_keys (name, version, root_key_handle, wrapped_key, created_at, updated_at) FROM stdin;\n\
             naming\t1\t{root}\t{}\t1000\t1000\n\
             attest\t1\t{root}\t{}\t1000\t1000\n\
             state_lookup\t1\t{root}\t{}\t1000\t1000\n\
             \\.\n\
             COPY umbel_keyring.epoch_keys (backend_id, schema_name, epoch, period_id, state, wrapped_key, created_at, switched_at, retired_at) FROM stdin;\n\
             \\.\n\
             COPY umbel_keyring.pending_key_destructions (key_handle, kind, created_at, destroyed_at) FROM stdin;\n\
             {extra_pd}\
             \\.\n\
             COPY umbel_keyring.state_binding (id, state_system_identifier, state_database, state_endpoint, state_timeline_id, fence_seq, fence_nonce, bound_at) FROM stdin;\n\
             {state_binding_row}\
             \\.\n\
             COPY umbel_keyring.move_reservations (id, move_id, created_at, revision) FROM stdin;\n\
             \\.\n",
            wrap_hex(NAMING_KEY, &naming),
            wrap_hex(ATTEST_KEY, &attest),
            wrap_hex(STATE_LOOKUP_KEY, &lookup),
        )
    };

    let dir = tempfile::tempdir().expect("tempdir");
    let live_sb = StateBindingSnapshot {
        state_system_identifier: "7400000000000000009".to_owned(),
        state_database: "umbel_state".to_owned(),
        state_endpoint: "127.0.0.1:5432".to_owned(),
        state_timeline_id: 1,
        fence_seq: 5,
        fence_nonce: "nonce-5".to_owned(),
        bound_at: 1_760_000_000_500,
    };
    let ctx = LivePgVerifyContext {
        live_state_binding: Some(live_sb.clone()),
        ..Default::default()
    };

    // 1. Missing state_binding row -> Corrupt.
    let p_missing = dir.path().join("missing-sb.sql");
    std::fs::write(&p_missing, base_dump("", "", "")).expect("write");
    assert!(matches!(
        verify_pg_keyring_dump(&p_missing, &ks, &naming, &[], &ctx),
        Err(StoreError::Corrupt(_))
    ));

    // 2. Stale fence_seq in state_binding -> Corrupt.
    let p_stale = dir.path().join("stale-sb.sql");
    std::fs::write(
        &p_stale,
        base_dump(
            "",
            "",
            "1\t7400000000000000009\tumbel_state\t127.0.0.1:5432\t1\t4\tnonce-4\t1760000000400\n",
        ),
    )
    .expect("write");
    assert!(matches!(
        verify_pg_keyring_dump(&p_stale, &ks, &naming, &[], &ctx),
        Err(StoreError::Corrupt(_))
    ));

    // 3. Matching state_binding -> Ok and snapshot preserves binding.
    let matching_sb_row =
        "1\t7400000000000000009\tumbel_state\t127.0.0.1:5432\t1\t5\tnonce-5\t1760000000500\n";
    let p_ok = dir.path().join("ok-sb.sql");
    std::fs::write(&p_ok, base_dump("", "", matching_sb_row)).expect("write");
    let rep = verify_pg_keyring_dump(&p_ok, &ks, &naming, &[], &ctx).expect("matching sb verifies");
    assert_eq!(rep.verified_state_binding, Some(live_sb));
    assert_eq!(
        rep.snapshot().verified_state_binding,
        rep.verified_state_binding
    );

    // 4. Unresolved `creating` period -> Conflict.
    let creating_h = ks.create("umbel-p-dump-creating").expect("creating");
    let p_creating = dir.path().join("creating.sql");
    std::fs::write(
        &p_creating,
        base_dump(
            &format!("main\t1\t{creating_h}\tcreating\t1000\t\\N\n"),
            "",
            matching_sb_row,
        ),
    )
    .expect("write");
    assert!(matches!(
        verify_pg_keyring_dump(&p_creating, &ks, &naming, &[], &ctx),
        Err(StoreError::Conflict { .. })
    ));

    // 5. Unresolved `root_alloc` (`destroyed_at = -1`) -> Conflict.
    let alloc_h = ks.create("umbel-root-dump-alloc").expect("alloc");
    let p_alloc = dir.path().join("root-alloc.sql");
    std::fs::write(
        &p_alloc,
        base_dump(
            "",
            &format!("{alloc_h}\troot_alloc\t1000\t-1\n"),
            matching_sb_row,
        ),
    )
    .expect("write");
    assert!(matches!(
        verify_pg_keyring_dump(&p_alloc, &ks, &naming, &[], &ctx),
        Err(StoreError::Conflict { .. })
    ));
}
