//! Focused PostgreSQL `@state` integration tests (phase 6 specification, sections 5.3, 5.4 and
//! 5.6): forced RLS across all 15 `@state` tables (including `events` per-row access RLS),
//! mirror tamper refusal (`Corrupt`), `@state` 4-step epoch rotation & `EpochInUse` destruction,
//! `state_lookup` -> `state_lookup_prev` rotation fallback, PostgreSQL `clock_timestamp()`
//! agreement across +/-10 minute skewed caller clocks, and `PgDeploymentRegistry` split-brain
//! config/version guards.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{Map, json};
use umbel_store::conformance::suite_projection;
use umbel_store::state::{
    Admission, CursorActor, CursorRecord, CursorStore, DecisionStatus, EventLog, JournalAppend,
    KeyStore, LimitStore, LoginStart, NewDecision, NewLogin, NonceStore, PersonActorRef,
    PersonChainEntry, PersonDecisionFor, PersonStore, Readable, ReadableRange, StateError,
    TaskCreateOutcome, TaskLease, TaskLimits, TaskRecord, TaskStatus, TaskStore, UsageQuery,
    UsageStore, task_lost_result,
};
use umbel_store::{ActorKind, ReaderFilter, StoreError};
use umbel_store_postgres::{
    DEFAULT_STATE_LOOKUP_RETENTION_MS, LookupDomain, PgStateContext, PgStateStores,
    PostgresKeyring, STATE_SPACE_NAME, StateClockMode, TxAccess, all_state_tables, begin_read_tx,
    check_state_rls, lookup_value,
};
use umbel_testkit_pg::PgCluster;

fn test_event_entry(payload: &str, space: Option<&str>, access: Option<&[&str]>) -> JournalAppend {
    let payload = payload.to_owned();
    let sp = space.map(ToOwned::to_owned);
    let access_vec: Option<Vec<String>> =
        access.map(|a| a.iter().map(|s| (*s).to_owned()).collect());
    JournalAppend::new(
        move |seq| {
            let mut obj = json!({
                "seq": seq,
                "at": "2026-12-01T12:00:00.000Z",
                "traceId": format!("tr-{seq}"),
                "payload": payload,
                "space": sp,
            });
            if let Some(acc) = access_vec {
                obj["access"] = json!(acc);
            }
            obj.to_string()
        },
        space.map(ToOwned::to_owned),
    )
}

fn sample_decision(id: &str, now_ms: i64, ttl_ms: i64) -> NewDecision {
    NewDecision {
        id: id.to_owned(),
        for_: PersonDecisionFor {
            actor: PersonActorRef {
                kind: ActorKind::Agent,
                id: Some("corp/bot".to_owned()),
                on_behalf_of: Some("corp/ada".to_owned()),
            },
            client_id: Some("cli-1".to_owned()),
            issuer: Some("issuer".to_owned()),
            namespace: "corp".to_owned(),
            subject: "ada".to_owned(),
        },
        command: "doc-delete".to_owned(),
        input_digest: "sha256:state-test".to_owned(),
        properties: Map::new(),
        spaces: vec!["main".to_owned()],
        chain: vec![PersonChainEntry {
            kind: ActorKind::Service,
            id: "corp/gw".to_owned(),
        }],
        trace_id: Some("tr-dec".to_owned()),
        created_ms: now_ms,
        expires_ms: now_ms + ttl_ms,
        binding: Some("bind-1".to_owned()),
    }
}

fn sample_login(id: &str, decision: &str, now_ms: i64, ttl_ms: i64) -> NewLogin {
    NewLogin {
        id: id.to_owned(),
        decision: decision.to_owned(),
        verifier: format!("pkce-verifier-{id}"),
        nonce: format!("oidc-nonce-{id}"),
        browser_hash: "browser-cookie-hash-1".to_owned(),
        created_ms: now_ms,
        expires_ms: now_ms + ttl_ms,
    }
}

fn sample_task(id: &str, owner: &str, now_ms: i64, lease_ms: i64) -> TaskRecord {
    TaskRecord {
        id: id.to_owned(),
        owner_digest: owner.to_owned(),
        owner: json!({ "effectivePrincipal": owner }),
        command: "sources-sync".to_owned(),
        space: "main".to_owned(),
        readers: vec!["reader:space".to_owned()],
        mutation: true,
        status: TaskStatus::Working,
        status_message: None,
        created_ms: now_ms,
        updated_ms: now_ms,
        ttl_ms: 3_600_000,
        expires_ms: now_ms + 3_600_000,
        poll_interval_ms: 1_000,
        cancel_requested: false,
        lease: Some(TaskLease {
            process: "runner-a".to_owned(),
            until_ms: now_ms + lease_ms,
        }),
        result: None,
        error: None,
        input: umbel_store::state::TaskInput::default(),
    }
}

fn sample_usage(id: &str, task: &str, principal: &str, at: &str) -> serde_json::Value {
    json!({
        "id": id,
        "at": at,
        "method": "tools/call",
        "command": "sources-sync",
        "space": "main",
        "task": task,
        "principal": principal,
        "actor": "agent:corp/bot",
        "outcome": "ok",
    })
}

fn setup_state_env(
    clock_mode: StateClockMode,
) -> (
    PgCluster,
    PgCluster,
    umbel_store_postgres::PgAdminConnection,
    umbel_store_postgres::PgAdminConnection,
    Arc<PostgresKeyring>,
    PgStateContext,
    PgStateStores,
) {
    let env = crate::pair::PgStateEnv::start(clock_mode);
    (
        env.content_cluster,
        env.keyring_cluster,
        env.content_admin,
        env.keyring_admin,
        env.keyring,
        env.ctx,
        env.stores,
    )
}

#[test]
fn state_forced_rls_enforces_mode_and_per_row_event_access() {
    let (_content_cluster, _keyring_cluster, _c_admin, _k_admin, _pg_kr, ctx, stores) =
        setup_state_env(StateClockMode::Caller);

    // Populate events (open v0, Alice-only, Bob-only) plus one row in other state tables.
    stores
        .events
        .append(test_event_entry("open-0", Some("main"), None))
        .expect("append open");
    stores
        .events
        .append(test_event_entry(
            "alice-1",
            Some("main"),
            Some(&["principal:human:alice"]),
        ))
        .expect("append alice");
    stores
        .events
        .append(test_event_entry(
            "bob-2",
            Some("main"),
            Some(&["principal:human:bob"]),
        ))
        .expect("append bob");
    stores
        .nonces
        .consume("rls-nonce", 10_000, 1_000)
        .expect("consume nonce");

    // 1. `check_state_rls` confirms forced RLS + exact Umbel policies on all 15 @state tables.
    let report = check_state_rls(ctx.pool(), ctx.schema()).expect("check_state_rls");
    assert!(report.is_ok(), "unexpected RLS gaps: {:?}", report.missing);

    // 2. Unset `umbel.mode` admits ZERO rows on EVERY ONE of the 15 @state tables.
    let pool = ctx.pool().inner().clone();
    let s = ctx.schema().as_str().to_owned();
    let empty_counts: Vec<(&'static str, i64)> = ctx
        .pool()
        .runtime()
        .block_on(async move {
            let mut client = pool.get().await.map_err(|_| StoreError::Busy)?;
            let tx = client
                .transaction()
                .await
                .map_err(|e| StoreError::Io(e.to_string()))?;
            let mut out = Vec::new();
            for table in all_state_tables() {
                let count: i64 = tx
                    .query_one(&format!("SELECT pg_catalog.count(*) FROM {s}.{table}"), &[])
                    .await
                    .map_err(|e| StoreError::Io(e.to_string()))?
                    .get(0);
                out.push((table, count));
            }
            tx.commit()
                .await
                .map_err(|e| StoreError::Io(e.to_string()))?;
            Ok(out)
        })
        .expect("unset mode query");
    for (table, count) in empty_counts {
        assert_eq!(
            count, 0,
            "unset umbel.mode must admit 0 rows from @state.{table}"
        );
    }

    // 3. `umbel.mode = 'read'` with empty `umbel.reader` admits ZERO rows from `events` (I6).
    let pool = ctx.pool().inner().clone();
    let s = ctx.schema().as_str().to_owned();
    let count_empty_reader: i64 = ctx
        .pool()
        .runtime()
        .block_on(async move {
            let mut client = pool.get().await.map_err(|_| StoreError::Busy)?;
            let tx = begin_read_tx(&mut client, &TxAccess::Read(Vec::new()), true).await?;
            let count: i64 = tx
                .query_one(&format!("SELECT pg_catalog.count(*) FROM {s}.events"), &[])
                .await
                .map_err(|e| StoreError::Io(e.to_string()))?
                .get(0);
            tx.commit()
                .await
                .map_err(|e| StoreError::Io(e.to_string()))?;
            Ok(count)
        })
        .expect("empty reader query");
    assert_eq!(
        count_empty_reader, 0,
        "empty umbel.reader must admit 0 events"
    );

    // 4. `scan_readable` for Alice sees ONLY open-0 (seq 1) and alice-1 (seq 2), never bob-2.
    let alice = ReaderFilter::tokens(["principal:human:alice"]).expect("alice filter");
    let scan = stores
        .events
        .scan_readable(
            "main",
            ReadableRange {
                start: 0,
                mark: 3,
                limit: 10,
                head: 3,
            },
            &alice,
        )
        .expect("alice scan");
    let seqs: Vec<u64> = scan.events.iter().map(|e| e.seq()).collect();
    assert_eq!(seqs, vec![1, 2]);
    assert_eq!(scan.head, 2);

    // 5. `scan_readable` for `ReaderFilter::derivation()` sees ONLY open-0 (seq 1).
    let deriv_scan = stores
        .events
        .scan_readable(
            "main",
            ReadableRange {
                start: 0,
                mark: 3,
                limit: 10,
                head: 3,
            },
            &ReaderFilter::derivation(),
        )
        .expect("derivation scan");
    let deriv_seqs: Vec<u64> = deriv_scan.events.iter().map(|e| e.seq()).collect();
    assert_eq!(deriv_seqs, vec![1]);
}

#[test]
fn state_mirror_tamper_fails_closed_with_corrupt() {
    let (content_cluster, _keyring_cluster, _c_admin, _k_admin, _pg_kr, ctx, stores) =
        setup_state_env(StateClockMode::Caller);

    stores
        .events
        .append(test_event_entry(
            "secret-bob",
            Some("main"),
            Some(&["principal:human:bob"]),
        ))
        .expect("append bob");
    stores
        .nonces
        .consume("tamper-nonce", 10_000, 1_000)
        .expect("consume nonce");
    stores
        .person
        .create(&sample_decision("dec-tamper", 1_000, 60_000), 1_000)
        .expect("create decision");
    stores
        .tasks
        .create(
            &sample_task("task-tamper-00000000000000", "owner-a", 1_000, 30_000),
            TaskLimits {
                max_per_owner: 10,
                max_total: 100,
            },
            &|| 1_000,
        )
        .expect("create task");

    let s = ctx.schema().as_str();
    let lk = ctx
        .keyring()
        .lookup_key(ctx.backend_id(), s, STATE_SPACE_NAME, 1)
        .expect("epoch 1 lk");
    let alice_tok_hex = umbel_store_postgres::encode_hex(&lookup_value(
        &lk,
        LookupDomain::AccessToken,
        b"principal:human:alice",
    ));

    // 1. Widen `events.access` in DB to include Alice -> Alice's scan must fail closed with Corrupt.
    content_cluster
        .run_sql_tcp(
            content_cluster.superuser(),
            &format!(
                "UPDATE {s}.events SET access = pg_catalog.array_append(access, E'\\\\x{alice_tok_hex}'::bytea) WHERE seq = 1"
            ),
        )
        .expect("tamper events.access");
    let alice = ReaderFilter::tokens(["principal:human:alice"]).expect("alice");
    let err = stores
        .events
        .scan_readable(
            "main",
            ReadableRange {
                start: 0,
                mark: 1,
                limit: 10,
                head: 1,
            },
            &alice,
        )
        .expect_err("widened events.access must fail closed");
    assert!(matches!(err, StateError::Corrupt { .. }), "got {err:?}");

    // 2. Tamper `person_decisions.status` -> reading decision fails with Corrupt.
    content_cluster
        .run_sql_tcp(
            content_cluster.superuser(),
            &format!("UPDATE {s}.person_decisions SET status = 'approved'"),
        )
        .expect("tamper decision status");
    let err = stores
        .person
        .decision("dec-tamper")
        .expect_err("tampered decision status must fail closed");
    assert!(matches!(err, StateError::Corrupt { .. }), "got {err:?}");

    // 3. Tamper `tasks.lease_until_ms` -> reading task fails with Corrupt.
    content_cluster
        .run_sql_tcp(
            content_cluster.superuser(),
            &format!("UPDATE {s}.tasks SET lease_until_ms = 999999999"),
        )
        .expect("tamper task lease");
    let err = stores
        .tasks
        .get("task-tamper-00000000000000", "owner-a", &|| 2_000, None)
        .expect_err("tampered task lease must fail closed");
    assert!(matches!(err, StateError::Corrupt { .. }), "got {err:?}");
}

#[test]
fn state_epoch_rotation_rewraps_all_12_tables_and_refuses_in_use_destroy() {
    let (_content_cluster, _keyring_cluster, _c_admin, _k_admin, _pg_kr, ctx, stores) =
        setup_state_env(StateClockMode::Caller);

    // Populate all 12 epoch-bearing @state tables on epoch 1.
    stores
        .events
        .append(test_event_entry(
            "ev-ep1",
            Some("main"),
            Some(&["principal:human:alice"]),
        ))
        .expect("append ev1");
    let ckey = "a".repeat(64);
    stores
        .cursors
        .write(
            "main",
            &ckey,
            &CursorRecord {
                version: 0,
                actor: CursorActor {
                    kind: "human".to_owned(),
                    id: "alice".to_owned(),
                },
                consumer: "default".to_owned(),
                cursor: "main:1".to_owned(),
                updated_at: "2026-12-01T12:00:00.000Z".to_owned(),
            },
        )
        .expect("write cursor");
    assert!(
        stores
            .nonces
            .consume("ep1-nonce", 100_000, 1_000)
            .expect("nonce")
    );
    assert_eq!(
        stores
            .limits
            .hit("ep1-limit", 2, 60_000, 1_000)
            .expect("hit"),
        Admission::Allowed
    );
    stores
        .limits
        .bytes_add("ep1-bytes", 512, 60_000, 1_000)
        .expect("bytes_add");
    stores
        .person
        .create(&sample_decision("dec-ep1", 1_000, 60_000), 1_000)
        .expect("create dec");
    assert_eq!(
        stores
            .person
            .start_login(&sample_login("log-ep1", "dec-ep1", 1_001, 60_000), 1_001)
            .expect("start login"),
        LoginStart::Started
    );
    assert_eq!(
        stores
            .tasks
            .create(
                &sample_task("task-ep1-00000000000000000", "owner-ep1", 1_000, 30_000),
                TaskLimits {
                    max_per_owner: 10,
                    max_total: 100,
                },
                &|| 1_000,
            )
            .expect("create task"),
        TaskCreateOutcome::Created
    );
    stores
        .usage
        .append(
            &[sample_usage(
                "u-ep1",
                "task-ep1-00000000000000000",
                "human:alice",
                "2026-12-01T12:00:00.000Z",
            )],
            0,
            1_000,
            0,
        )
        .expect("append usage");

    // Switch to epoch 2.
    let admin = ctx.key_admin();
    assert_eq!(admin.begin_epoch_now().expect("begin epoch 2"), 2);

    // Destroying epoch 1 while rows still live on epoch 1 must fail with EpochInUse.
    let err = admin
        .destroy_epoch(1)
        .expect_err("epoch 1 in use must refuse destroy");
    assert!(
        matches!(err, StoreError::EpochInUse { epoch: 1, .. }),
        "got {err:?}"
    );

    // Mid-rotation write lands on epoch 2 while epoch 1 rows remain readable.
    stores
        .events
        .append(test_event_entry(
            "ev-ep2",
            Some("main"),
            Some(&["principal:human:alice"]),
        ))
        .expect("append ev2");

    // Rotate in small batches until complete.
    let mut steps = 0;
    loop {
        steps += 1;
        let res = admin.rotate_step(4).expect("rotate_step");
        if res.completed {
            assert_eq!(res.remaining_rows, 0);
            break;
        }
        assert!(steps < 20, "rotation did not converge");
    }

    // Now epoch 1 has 0 rows and is retired -> destroy_epoch(1) succeeds!
    admin.destroy_epoch(1).expect("destroy epoch 1");
    let st = admin.status().expect("status");
    assert_eq!(st.current, 2);
    assert_eq!(st.live, vec![2]);

    // Every pre-rotation record still reads back cleanly after epoch 1 destruction.
    let alice = ReaderFilter::tokens(["principal:human:alice"]).expect("alice");
    let scan = stores
        .events
        .scan_readable(
            "main",
            ReadableRange {
                start: 0,
                mark: 2,
                limit: 10,
                head: 2,
            },
            &alice,
        )
        .expect("post-rotation scan");
    assert_eq!(scan.events.len(), 2);
    assert!(
        stores
            .cursors
            .read("main", &ckey, &[])
            .expect("cursor")
            .is_some()
    );
    assert!(
        !stores
            .nonces
            .consume("ep1-nonce", 100_000, 2_000)
            .expect("replayed nonce")
    );
    assert_eq!(
        stores
            .limits
            .hit("ep1-limit", 2, 60_000, 2_000)
            .expect("2nd hit"),
        Admission::Allowed
    );
    assert!(matches!(
        stores
            .limits
            .hit("ep1-limit", 2, 60_000, 2_001)
            .expect("3rd hit"),
        Admission::Refused { .. }
    ));
    assert_eq!(
        stores
            .person
            .for_call("doc-delete", "sha256:state-test")
            .expect("for_call")
            .len(),
        1
    );
    assert_eq!(
        stores
            .person
            .pending_for("corp", "ada", 2_000)
            .expect("pending_for")
            .len(),
        1
    );
    assert!(
        stores
            .person
            .take_login("log-ep1", "browser-cookie-hash-1", 2_000)
            .expect("take login")
            .is_some()
    );
    assert!(
        stores
            .tasks
            .get("task-ep1-00000000000000000", "owner-ep1", &|| 2_000, None)
            .expect("get task")
            .is_some()
    );
    assert_eq!(
        stores
            .usage
            .list(&UsageQuery {
                readable: Readable::Own(vec!["human:alice".to_owned()]),
                principal: None,
                since_ms: None,
                until_ms: None,
                before: None,
                limit: 10,
                keep_from_ms: 0,
            })
            .expect("usage list")
            .rows
            .len(),
        1
    );
}

#[test]
fn state_lookup_key_rotation_falls_back_to_prev_and_retires() {
    let (_content_cluster, _keyring_cluster, _c_admin, keyring_admin, pg_kr, ctx, stores) =
        setup_state_env(StateClockMode::Caller);

    // Write live rows under `state_lookup` v1.
    assert!(
        stores
            .nonces
            .consume("pre-rot-nonce", 100_000, 1_000)
            .expect("nonce v1")
    );
    assert_eq!(
        stores
            .limits
            .hit("pre-rot-lim", 1, 60_000, 1_000)
            .expect("hit v1"),
        Admission::Allowed
    );
    stores
        .person
        .create(&sample_decision("dec-v1", 1_000, 60_000), 1_000)
        .expect("dec v1");
    assert_eq!(
        stores
            .person
            .start_login(&sample_login("log-v1", "dec-v1", 1_001, 60_000), 1_001)
            .expect("login v1"),
        LoginStart::Started
    );
    assert_eq!(
        stores
            .tasks
            .create(
                &sample_task("task-v1-000000000000000000", "owner-v1", 1_000, 30_000),
                TaskLimits {
                    max_per_owner: 10,
                    max_total: 100,
                },
                &|| 1_000,
            )
            .expect("task v1"),
        TaskCreateOutcome::Created
    );
    // Also create 60-day (> 31d `state_lookup_prev` window) rows in `limit_hits`, `limit_bytes`,
    // `person_decisions`, and `person_logins` so retirement MUST reindex all surviving
    // `state_lookup`-keyed tables, not only `usage_events` and `tasks` (Astra B3).
    const SIXTY_DAYS_I64: i64 = 60 * 24 * 3_600_000;
    assert_eq!(
        stores
            .limits
            .hit("pre-rot-lim-60d", 1, SIXTY_DAYS_I64, 1_000)
            .expect("60d hit v1"),
        Admission::Allowed
    );
    stores
        .limits
        .bytes_add("pre-rot-bytes-60d", 100, SIXTY_DAYS_I64, 1_000)
        .expect("60d bytes v1");
    stores
        .person
        .create(&sample_decision("dec-60d-v1", 1_000, SIXTY_DAYS_I64), 1_000)
        .expect("60d dec v1");
    assert_eq!(
        stores
            .person
            .start_login(
                &sample_login("log-60d-v1", "dec-60d-v1", 1_001, SIXTY_DAYS_I64),
                1_001
            )
            .expect("60d login v1"),
        LoginStart::Started
    );

    // Also create and complete a task with a 60-day retention TTL (`> 31d` `state_lookup_prev`
    // retirement window) so retirement MUST reindex `tasks.id_lookup` as well as `usage_events`.
    const SIXTY_DAYS_MS: u64 = 60 * 24 * 3_600_000;
    let mut long_task = sample_task("task-60d-00000000000000000", "owner-v1", 1_000, 30_000);
    long_task.ttl_ms = SIXTY_DAYS_MS;
    long_task.expires_ms = 1_000 + i64::try_from(SIXTY_DAYS_MS).expect("60d fits i64");
    assert_eq!(
        stores
            .tasks
            .create(
                &long_task,
                TaskLimits {
                    max_per_owner: 10,
                    max_total: 100,
                },
                &|| 1_000,
            )
            .expect("60-day task v1"),
        TaskCreateOutcome::Created
    );
    let completed_payload = json!({ "ok": true, "retained": "60d" });
    stores
        .tasks
        .update(
            "task-60d-00000000000000000",
            "owner-v1",
            &umbel_store::state::TaskUpdate::Completed {
                result: completed_payload.clone(),
                mutation_result: completed_payload.clone(),
                unstarted_result: completed_payload,
                approval_refusal: false,
                updated_ms: 1_500,
                ttl_ms: None,
            },
            &|| 1_500,
        )
        .expect("complete 60-day task v1");
    stores
        .usage
        .append(
            &[sample_usage(
                "u-v1",
                "task-v1-000000000000000000",
                "human:alice",
                "2026-12-01T12:00:00.000Z",
            )],
            0,
            1_000,
            0,
        )
        .expect("usage v1");

    // Rotate `state_lookup`: v1 moves to `state_lookup_prev`, fresh v2 becomes `state_lookup`.
    let (new_key, prev_key) = pg_kr
        .rotate_state_lookup_key(&keyring_admin)
        .expect("rotate state_lookup");
    assert_ne!(&*new_key, &*prev_key);
    ctx.keyring().force_refresh().expect("refresh keyring");

    // Every pre-rotation row remains discoverable via `state_lookup_prev`.
    assert!(
        !stores
            .nonces
            .consume("pre-rot-nonce", 100_000, 2_000)
            .expect("replay nonce under v2"),
        "pre-rotation nonce must stay spent after state_lookup rotation"
    );
    assert!(
        matches!(
            stores
                .limits
                .hit("pre-rot-lim", 1, 60_000, 2_000)
                .expect("hit under v2"),
            Admission::Refused { .. }
        ),
        "pre-rotation rate-limit hit must still count after state_lookup rotation"
    );
    assert_eq!(
        stores
            .person
            .decision("dec-v1")
            .expect("read dec-v1")
            .expect("found")
            .status,
        DecisionStatus::Pending
    );
    assert!(
        stores
            .person
            .take_login("log-v1", "browser-cookie-hash-1", 2_000)
            .expect("take log-v1")
            .is_some()
    );
    assert!(
        stores
            .tasks
            .get("task-v1-000000000000000000", "owner-v1", &|| 2_000, None)
            .expect("get task-v1")
            .is_some()
    );
    assert_eq!(
        stores
            .usage
            .creation(
                "task-v1-000000000000000000",
                "human:alice",
                "agent:corp/bot"
            )
            .expect("usage creation")
            .and_then(|c| c.0),
        Some("sources-sync".to_owned())
    );

    // A second rotation while `state_lookup_prev` is still active must fail closed (`Conflict`),
    // and premature retirement within the retention window must also fail closed (`Conflict`).
    let err = pg_kr
        .rotate_state_lookup_key(&keyring_admin)
        .expect_err("second rotation while state_lookup_prev exists must be refused");
    assert!(matches!(err, StoreError::Conflict { .. }), "got {err:?}");
    // Production retirement API goes through `PgStateKeyAdmin` (reindexing `usage_events` first),
    // refuses any retention below DEFAULT_STATE_LOOKUP_RETENTION_MS (`Invalid`), and refuses
    // premature retirement within retention (`Conflict`).
    let key_admin = ctx.key_admin();
    let err = key_admin
        .retire_prev_state_lookup_key(&keyring_admin, 0)
        .expect_err("production retire API must refuse retention below 31-day minimum");
    assert!(matches!(err, StoreError::Invalid(_)), "got {err:?}");
    let err = key_admin
        .retire_prev_state_lookup_key(&keyring_admin, DEFAULT_STATE_LOOKUP_RETENTION_MS)
        .expect_err("premature retirement within retention window must be refused");
    assert!(matches!(err, StoreError::Conflict { .. }), "got {err:?}");

    // Test-only unchecked retirement succeeds once retention has elapsed.
    assert!(
        key_admin
            .retire_prev_state_lookup_key_unchecked(&keyring_admin, 0)
            .expect("retire prev")
    );
    assert!(
        !key_admin
            .retire_prev_state_lookup_key_unchecked(&keyring_admin, 0)
            .expect("retire prev idempotent")
    );
    ctx.keyring().force_refresh().expect("refresh after retire");

    // After `state_lookup_prev` is retired, the 60-day completed task MUST remain readable by
    // its owner (with intact result) AND duplicate-ID creation MUST still be rejected.
    let after_retire = stores
        .tasks
        .get("task-60d-00000000000000000", "owner-v1", &|| 2_000, None)
        .expect("get 60-day task after state_lookup_prev retirement")
        .expect("60-day task must remain reachable after state_lookup_prev retirement");
    assert_eq!(after_retire.status, TaskStatus::Completed);
    assert_eq!(
        after_retire.result,
        Some(json!({ "ok": true, "retained": "60d" }))
    );
    let dup_err = stores
        .tasks
        .create(
            &long_task,
            TaskLimits {
                max_per_owner: 10,
                max_total: 100,
            },
            &|| 2_000,
        )
        .expect_err("duplicate 60-day task id must still be rejected after retirement");
    assert!(
        matches!(dup_err, umbel_store::state::StateError::Conflict(_)),
        "got {dup_err:?}"
    );

    // Surviving 60-day `limit_hits`, `limit_bytes`, `person_decisions`, and `person_logins` MUST
    // ALSO remain live and reachable after `state_lookup_prev` retirement (Astra B3).
    assert!(
        matches!(
            stores
                .limits
                .hit("pre-rot-lim-60d", 1, SIXTY_DAYS_I64, 2_000)
                .expect("60d hit after retire"),
            Admission::Refused { .. }
        ),
        "60-day limit_hits counter must still count toward its window after retirement"
    );
    assert!(
        matches!(
            stores
                .limits
                .bytes_admit("pre-rot-bytes-60d", 100, SIXTY_DAYS_I64, 2_000)
                .expect("60d bytes after retire"),
            Admission::Refused { .. }
        ),
        "60-day limit_bytes counter must still count toward its window after retirement"
    );
    assert_eq!(
        stores
            .person
            .decision("dec-60d-v1")
            .expect("read 60d decision after retire")
            .expect("60d decision must remain reachable after retirement")
            .status,
        DecisionStatus::Pending
    );
    assert!(
        stores
            .person
            .take_login("log-60d-v1", "browser-cookie-hash-1", 2_000)
            .expect("take 60d login after retire")
            .is_some(),
        "60-day person_login must remain reachable after retirement"
    );
}

#[test]
fn task_create_caller_clock_samples_after_acquiring_create_lock() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicI64, Ordering};

    let (_content_cluster, _keyring_cluster, _c_admin, _k_admin, _pg_kr, ctx, stores) =
        setup_state_env(StateClockMode::Caller);

    // Fill the single-slot owner capacity with a working task whose lease expires at t = 10_000.
    let limits = TaskLimits {
        max_per_owner: 1,
        max_total: 1,
    };
    assert_eq!(
        stores
            .tasks
            .create(
                &sample_task("task-holder-00000000000000", "owner-lock", 1_000, 9_000),
                limits,
                &|| 1_000,
            )
            .expect("create holder task"),
        TaskCreateOutcome::Created
    );

    // Hold the `tasks:create` advisory lock on an independent dedicated connection while a
    // contender enters `create` with caller clock at t = 5_000 (lease still live).
    let (k1, k2) = umbel_store_postgres::tx::advisory_lock_key(
        umbel_store_postgres::tx::AdvisoryNamespace::StateOp,
        &format!("{}:tasks:create", ctx.schema().as_str()),
    );
    let blocker = ctx.pool().connect_dedicated().expect("dedicated lock conn");
    blocker
        .with_client(move |c| async move {
            let client = c.lock().await;
            client
                .query_one("SELECT pg_catalog.pg_advisory_lock($1, $2)", &[&k1, &k2])
                .await
                .map_err(|e| StoreError::Io(e.to_string()))?;
            Ok(())
        })
        .expect("acquire tasks:create lock");

    let clock_ms = Arc::new(AtomicI64::new(5_000));
    let clock_for_thread = Arc::clone(&clock_ms);
    let tasks_clone = stores.tasks.clone();
    let contender = std::thread::spawn(move || {
        tasks_clone.create(
            &sample_task("task-contend-0000000000000", "owner-lock", 5_000, 30_000),
            limits,
            &|| clock_for_thread.load(Ordering::SeqCst),
        )
    });

    // Wait until the contender is genuinely blocked on the PG advisory lock (deterministic
    // `pg_locks` poll), advance the caller clock past lease expiry (t = 15_000), then release
    // the lock.
    let inner_poll = ctx.pool().inner().clone();
    let k1_oid = u32::from_ne_bytes(k1.to_ne_bytes());
    let k2_oid = u32::from_ne_bytes(k2.to_ne_bytes());
    let waited = ctx
        .pool()
        .runtime()
        .block_on(async move {
            let client = inner_poll.get().await.expect("probe conn");
            for _ in 0..200 {
                let waiting: bool = client
                    .query_one(
                        "SELECT EXISTS (\
                            SELECT 1 FROM pg_catalog.pg_locks \
                            WHERE locktype = 'advisory' AND classid = $1 AND objid = $2 AND NOT granted\
                        )",
                        &[&k1_oid, &k2_oid],
                    )
                    .await
                    .expect("query pg_locks")
                    .get(0);
                if waiting {
                    return Ok(true);
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            Ok(false)
        })
        .expect("poll pg_locks");
    assert!(
        waited,
        "contender should be waiting on tasks:create advisory lock"
    );
    clock_ms.store(15_000, Ordering::SeqCst);

    blocker
        .with_client(move |c| async move {
            let client = c.lock().await;
            client
                .query_one("SELECT pg_catalog.pg_advisory_unlock($1, $2)", &[&k1, &k2])
                .await
                .map_err(|e| StoreError::Io(e.to_string()))?;
            Ok(())
        })
        .expect("release tasks:create lock");

    let outcome = contender
        .join()
        .expect("contender thread")
        .expect("create after lock wait");
    assert_eq!(
        outcome,
        TaskCreateOutcome::Created,
        "create must sample caller clock AFTER acquiring tasks:create lock so leases that expired during lock contention free capacity"
    );
}

/// #4699: a purge in another transaction commits between one of `create`'s counts (`stage`, as
/// [`PgTaskStore::with_room_check_hook`] names them) and its select of eviction candidates,
/// removing every finished task. The create finds no candidate, counts again, sees room and
/// creates the task, rather than answering `refused`. Two finished tasks fill `limits`.
fn create_after_a_purge_between_count_and_select(stage: &'static str, limits: TaskLimits) {
    use std::sync::atomic::{AtomicBool, Ordering};
    use umbel_store::state::TaskUpdate;
    use umbel_store_postgres::PgTaskStore;

    let (_content_cluster, _keyring_cluster, _c_admin, _k_admin, _pg_kr, ctx, stores) =
        setup_state_env(StateClockMode::Caller);
    // Two tasks finished at t = 2_000, which expire an hour later.
    for n in 0..2 {
        let id = format!("task-finished-{n}000000000000");
        assert_eq!(
            stores
                .tasks
                .create(
                    &sample_task(&id, "owner-purge", 1_000, 30_000),
                    limits,
                    &|| 1_000
                )
                .expect("create task"),
            TaskCreateOutcome::Created
        );
        assert!(
            stores
                .tasks
                .update(
                    &id,
                    "owner-purge",
                    &TaskUpdate::Completed {
                        result: json!({ "content": [], "isError": false }),
                        mutation_result: json!({ "content": [], "isError": false }),
                        unstarted_result: json!({ "content": [], "isError": false }),
                        approval_refusal: false,
                        updated_ms: 2_000,
                        ttl_ms: None,
                    },
                    &|| 2_000,
                )
                .expect("complete task")
        );
    }

    // At `stage`, the hook purges at a time past their expiry, in its own transaction, while the
    // create (whose own purge ran at t = 3_000 and removed nothing) holds its count.
    let purged = Arc::new(AtomicBool::new(false));
    let purged_in_hook = Arc::clone(&purged);
    let purger = PgTaskStore::new(ctx.clone());
    let hooked = PgTaskStore::new(ctx).with_room_check_hook(Arc::new(move |at| {
        if at != stage || purged_in_hook.swap(true, Ordering::SeqCst) {
            return;
        }
        let purger = purger.clone();
        let removed = std::thread::spawn(move || purger.purge_expired(4_000_000))
            .join()
            .expect("purge thread")
            .expect("concurrent purge");
        assert_eq!(removed, 2, "the purge removes both finished tasks");
    }));
    let outcome = hooked
        .create(
            &sample_task("task-after-purge-000000000", "owner-purge", 3_000, 30_000),
            limits,
            &|| 3_000,
        )
        .expect("create after the purge");
    assert!(purged.load(Ordering::SeqCst), "the hook ran at {stage}");
    assert_eq!(outcome, TaskCreateOutcome::Created, "purged at {stage}");
}

#[test]
fn task_create_succeeds_when_a_concurrent_purge_empties_the_owners_finished_tasks() {
    create_after_a_purge_between_count_and_select(
        "owner",
        TaskLimits {
            max_per_owner: 2,
            max_total: 100,
        },
    );
}

#[test]
fn task_create_succeeds_when_a_concurrent_purge_empties_every_finished_task() {
    create_after_a_purge_between_count_and_select(
        "total",
        TaskLimits {
            max_per_owner: 100,
            max_total: 2,
        },
    );
}

#[test]
fn state_database_clock_mode_agrees_across_skewed_caller_clocks() {
    let (_content_cluster, _keyring_cluster, _c_admin, _k_admin, _pg_kr, ctx, handle_a) =
        setup_state_env(StateClockMode::Database);
    let handle_b = PgStateStores::new(ctx.clone(), suite_projection());

    let db_now = ctx.query_db_clock_ms().expect("db clock");
    let skew_plus = db_now + 600_000; // +10 minutes
    let skew_minus = db_now - 600_000; // -10 minutes

    // 1. Nonces: `expires_ms` is an absolute deadline (e.g., JWT `exp + leeway`). A fast host
    //    (+10m local clock) spending a token expiring at `db_now + 30s` MUST preserve `db_now + 30s`
    //    (never collapsing `expires_ms - now_ms` to 0), AND a slow peer (-10m local clock) must
    //    reject replay; an oversized deadline is still bounded by `db_now + MAX_KEEP_MS`.
    let abs_exp = db_now + 30_000;
    assert!(
        handle_a
            .nonces
            .consume("skew-nonce", abs_exp, skew_plus)
            .expect("A spend")
    );
    let snap = handle_a.nonces.snapshot_rows().expect("nonce snapshot");
    let (_, _, stored_exp) = snap
        .iter()
        .find(|(k, _, _)| k == "skew-nonce")
        .expect("skew-nonce row");
    assert_eq!(
        *stored_exp, abs_exp,
        "fast host must preserve absolute nonce expiry in Database clock mode"
    );
    assert!(
        !handle_b
            .nonces
            .consume("skew-nonce", abs_exp, skew_minus)
            .expect("B replay"),
        "skewed caller clocks must agree on spent nonce via PG clock_timestamp()"
    );
    assert!(
        handle_a
            .nonces
            .consume("skew-nonce-far", i64::MAX, skew_plus)
            .expect("A spend far")
    );
    let snap_far = handle_a.nonces.snapshot_rows().expect("nonce snapshot far");
    let (_, _, far_exp) = snap_far
        .iter()
        .find(|(k, _, _)| k == "skew-nonce-far")
        .expect("skew-nonce-far row");
    assert!(
        *far_exp <= db_now + umbel_store::state::MAX_KEEP_MS + 60_000,
        "oversized nonce expiry must clamp to db_now + MAX_KEEP_MS: stored={far_exp}, db_now={db_now}"
    );

    // 2. Rate limits: A hits limit=1 window=30s with +10m clock; B with -10m clock is refused.
    assert_eq!(
        handle_a
            .limits
            .hit("skew-lim", 1, 30_000, skew_plus)
            .expect("A hit"),
        Admission::Allowed
    );
    assert!(
        matches!(
            handle_b
                .limits
                .hit("skew-lim", 1, 30_000, skew_minus)
                .expect("B hit"),
            Admission::Refused { .. }
        ),
        "skewed caller clocks must agree on sliding rate-limit window via PG clock_timestamp()"
    );

    // 3. Person decisions: A creates 60s decision anchored in the shared DB clock domain; B with
    //    -10m clock sees it live and starts a login; a 1ms decision expires immediately for both.
    let dec_now = ctx
        .query_db_clock_ms()
        .expect("db clock for person skew test");
    handle_a
        .person
        .create(
            &sample_decision("dec-skew-live", dec_now, 60_000),
            skew_plus,
        )
        .expect("A create live dec");
    assert_eq!(
        handle_b
            .person
            .pending_for("corp", "ada", skew_minus)
            .expect("B pending_for")
            .len(),
        1
    );
    handle_a
        .person
        .create(&sample_decision("dec-skew-short", dec_now, 1), skew_plus)
        .expect("A create short dec");
    std::thread::sleep(Duration::from_millis(20));
    assert_eq!(
        handle_b
            .person
            .start_login(
                &sample_login("log-skew-short", "dec-skew-short", skew_minus, 60_000),
                skew_minus,
            )
            .expect("B start login on expired"),
        LoginStart::NoDecision,
        "expired decision must be dead for a -10m skewed caller"
    );

    // 4. Tasks: A creates a task with a 1ms lease anchored in the shared DB clock domain; after
    //    20ms, B with -10m clock settles it as TASK_LOST via PostgreSQL `clock_timestamp()` rather
    //    than treating the lease as valid for 10 more minutes.
    let task_now = ctx
        .query_db_clock_ms()
        .expect("db clock for task skew test");
    assert_eq!(
        handle_a
            .tasks
            .create(
                &sample_task("task-skew-0000000000000000", "owner-skew", task_now, 1),
                TaskLimits {
                    max_per_owner: 10,
                    max_total: 100,
                },
                &|| task_now,
            )
            .expect("A create task"),
        TaskCreateOutcome::Created
    );
    std::thread::sleep(Duration::from_millis(20));
    let settled = handle_b
        .tasks
        .get(
            "task-skew-0000000000000000",
            "owner-skew",
            &|| skew_minus,
            None,
        )
        .expect("B get task")
        .expect("task present");
    assert_eq!(settled.status, TaskStatus::Completed);
    assert_eq!(settled.result, Some(task_lost_result(true)));

    // 5. Usage: A appends a record at `db_now`, then a fast host (+10m clock) appends another
    //    with a 60s retention window (`keep_from = skew_plus - 60_000`, which would falsely purge
    //    `db_now` if caller time were used!). In Database mode, retention is computed against
    //    PostgreSQL `clock_timestamp()` so the recent record is preserved.
    let db_now_iso = umbel_store::memory::format_instant(db_now);
    handle_a
        .usage
        .append(
            &[sample_usage(
                "u-db-clock-1",
                "task-db-1",
                "human:alice",
                &db_now_iso,
            )],
            0,
            db_now,
            db_now - 60_000,
        )
        .expect("append recent usage");
    handle_a
        .usage
        .append(
            &[sample_usage(
                "u-db-clock-2",
                "task-db-2",
                "human:alice",
                &db_now_iso,
            )],
            1,
            skew_plus,
            skew_plus - 60_000,
        )
        .expect("append with fast caller clock");
    let retained = handle_b.usage.snapshot_records().expect("snap retained");
    assert_eq!(
        retained.len(),
        2,
        "fast caller clock must not prematurely purge recent usage records in Database mode"
    );

    // 6. Keystore race-safe sharing across both handles.
    let key_a = handle_a
        .keys
        .ensure_key("approval")
        .expect("A approval key");
    let key_b = handle_b
        .keys
        .ensure_key("approval")
        .expect("B approval key");
    assert_eq!(key_a, key_b);
}

#[test]
fn pg_event_log_read_journal_reports_retained_bounds_at_tail() {
    // Astra B4: `EventLog::read_journal(after, ...)` must report the log's retained `first_seq`
    // and `last_seq` bounds even when `after` is at or past the tail and 0 entries are visited.
    let (_c, _k, _ca, _ka, _kr, _ctx, stores) = setup_state_env(StateClockMode::Caller);

    // Empty log reports no bounds.
    let mut visited = 0usize;
    let empty_scan = stores
        .events
        .read_journal(0, &mut |_| {
            visited += 1;
            Ok(())
        })
        .expect("read empty journal");
    assert_eq!(visited, 0);
    assert_eq!(empty_scan.entries, 0);
    assert_eq!(empty_scan.first_seq, None);
    assert_eq!(empty_scan.last_seq, 0);
    assert_eq!(empty_scan.earliest_ms, None);

    let timed_entry = |payload: &'static str| {
        JournalAppend::new(
            move |seq| {
                json!({
                    "seq": seq,
                    "ms": 1_700_000_000_000_i64 + i64::try_from(seq).unwrap() * 1_000,
                    "traceId": format!("tr-{seq}"),
                    "payload": payload,
                    "space": "main",
                })
                .to_string()
            },
            Some("main".to_owned()),
        )
    };
    let s1 = stores.events.append(timed_entry("e1")).expect("append 1");
    let s2 = stores.events.append(timed_entry("e2")).expect("append 2");
    let s3 = stores.events.append(timed_entry("e3")).expect("append 3");
    assert_eq!((s1, s2, s3), (1, 2, 3));

    // Scanning at the tail (`after = s3`) visits 0 entries yet reports retained `first_seq = Some(1)`
    // and `last_seq = 3`.
    let mut tail_visited = 0usize;
    let tail_scan = stores
        .events
        .read_journal(s3, &mut |_| {
            tail_visited += 1;
            Ok(())
        })
        .expect("read journal at tail");
    assert_eq!(tail_visited, 0);
    assert_eq!(tail_scan.entries, 0);
    assert_eq!(tail_scan.first_seq, Some(s1));
    assert_eq!(tail_scan.last_seq, s3);
    assert_eq!(tail_scan.earliest_ms, None);

    // Scanning partway (`after = s1`) visits 2 entries (`s2`, `s3`) while still reporting
    // retained `first_seq = Some(1)` and `last_seq = 3` and `earliest_ms` of visited entries.
    let mut partial_seqs = Vec::new();
    let partial_scan = stores
        .events
        .read_journal(s1, &mut |entry| {
            partial_seqs.push(entry.seq());
            Ok(())
        })
        .expect("read journal after 1");
    assert_eq!(partial_seqs, vec![s2, s3]);
    assert_eq!(partial_scan.entries, 2);
    assert_eq!(partial_scan.first_seq, Some(s1));
    assert_eq!(partial_scan.last_seq, s3);
    assert_eq!(partial_scan.earliest_ms, Some(1_700_000_002_000));
}

#[test]
fn usage_append_verifies_sealed_record_on_duplicate_and_conflict_paths() {
    let (content_cluster, _k, _content_admin, _ka, _kr, ctx, stores) =
        setup_state_env(StateClockMode::Caller);
    let schema = ctx.schema().as_str().to_owned();
    let now_ms = 1_796_126_400_000_i64;

    // 1. Duplicate fast-path (`id_lookup` hit on pre-scan): flipping a byte in `sealed_record`
    //    while leaving `sealed_mirror` untouched MUST fail closed as `StateError::Corrupt`.
    let u1 = sample_usage("u-dup-fast", "t-1", "human:ada", "2026-12-01T12:00:00.000Z");
    stores
        .usage
        .append(std::slice::from_ref(&u1), 0, now_ms, 0)
        .expect("append u1");
    // Sanity check: unmodified duplicate succeeds idempotently.
    stores
        .usage
        .append(std::slice::from_ref(&u1), 0, now_ms, 0)
        .expect("idempotent duplicate append u1");

    content_cluster
        .run_sql_tcp(
            content_cluster.superuser(),
            &format!(
                "UPDATE {schema}.usage_events \
                 SET sealed_record = pg_catalog.set_byte( \
                     sealed_record, 0, \
                     (pg_catalog.get_byte(sealed_record, 0) # 255) \
                 )"
            ),
        )
        .expect("corrupt u1 sealed_record");

    let err = stores
        .usage
        .append(std::slice::from_ref(&u1), 0, now_ms, 0)
        .expect_err("duplicate fast-path must refuse tampered sealed_record");
    assert!(
        matches!(err, StateError::Corrupt { store: "usage", .. }),
        "expected Corrupt on duplicate fast-path, got {err:?}"
    );

    // 2. `INSERT ... ON CONFLICT (id_lookup) DO NOTHING` (`inserted == 0`) path: install a
    //    test-only BEFORE INSERT trigger that races a row with the same `id_lookup` directly into
    //    `usage_events` (first with a tampered `sealed_record`, then with an authentic copy)
    //    immediately before the outer INSERT executes, forcing `inserted == 0` after the pre-scan
    //    saw 0 rows.
    content_cluster
        .run_sql_tcp(
            content_cluster.superuser(),
            &format!(
                "CREATE FUNCTION {schema}.test_race_tampered_usage() RETURNS trigger AS $$ \
                 BEGIN \
                   IF pg_catalog.pg_trigger_depth() = 1 THEN \
                     INSERT INTO {schema}.usage_events \
                       (seq, id_lookup, owner_lookup, task_lookup, epoch, at_ms, \
                        wrapped_key, sealed_mirror, sealed_record) \
                     OVERRIDING SYSTEM VALUE \
                     VALUES ( \
                       NEW.seq, NEW.id_lookup, NEW.owner_lookup, NEW.task_lookup, \
                       NEW.epoch, NEW.at_ms, NEW.wrapped_key, NEW.sealed_mirror, \
                       pg_catalog.set_byte(NEW.sealed_record, 0, (pg_catalog.get_byte(NEW.sealed_record, 0) # 255)) \
                     ); \
                   END IF; \
                   RETURN NEW; \
                 END; $$ LANGUAGE plpgsql; \
                 CREATE TRIGGER trg_test_race_tampered_usage \
                 BEFORE INSERT ON {schema}.usage_events \
                 FOR EACH ROW EXECUTE FUNCTION {schema}.test_race_tampered_usage();"
            ),
        )
        .expect("install tampered race trigger");

    let u2 = sample_usage(
        "u-conflict-tamper",
        "t-2",
        "human:ada",
        "2026-12-01T12:00:01.000Z",
    );
    let err = stores
        .usage
        .append(std::slice::from_ref(&u2), 0, now_ms, 0)
        .expect_err("ON CONFLICT DO NOTHING path must refuse tampered sealed_record");
    assert!(
        matches!(err, StateError::Corrupt { store: "usage", .. }),
        "expected Corrupt on ON CONFLICT path, got {err:?}"
    );

    // 3. Same `ON CONFLICT DO NOTHING` (`inserted == 0`) path when the racing row is authentic:
    //    verification passes and `append` succeeds idempotently.
    content_cluster
        .run_sql_tcp(
            content_cluster.superuser(),
            &format!(
                "CREATE OR REPLACE FUNCTION {schema}.test_race_tampered_usage() RETURNS trigger AS $$ \
                 BEGIN \
                   IF pg_catalog.pg_trigger_depth() = 1 THEN \
                     INSERT INTO {schema}.usage_events \
                       (seq, id_lookup, owner_lookup, task_lookup, epoch, at_ms, \
                        wrapped_key, sealed_mirror, sealed_record) \
                     OVERRIDING SYSTEM VALUE \
                     VALUES ( \
                       NEW.seq, NEW.id_lookup, NEW.owner_lookup, NEW.task_lookup, \
                       NEW.epoch, NEW.at_ms, NEW.wrapped_key, NEW.sealed_mirror, NEW.sealed_record \
                     ); \
                   END IF; \
                   RETURN NEW; \
                 END; $$ LANGUAGE plpgsql;"
            ),
        )
        .expect("switch trigger to authentic race row");

    let u3 = sample_usage(
        "u-conflict-valid",
        "t-3",
        "human:ada",
        "2026-12-01T12:00:02.000Z",
    );
    stores
        .usage
        .append(std::slice::from_ref(&u3), 0, now_ms, 0)
        .expect("ON CONFLICT DO NOTHING path must accept authentic racing row");
}

/// `PgTaskStore` is a `tasks` 1.1 store (#4544): `keeps_input()` returns `true`, `TaskInput`
/// round-trips sealed inside `sealed_body`, `update` delegates to `TaskRecord::apply`,
/// `InputRequired` tasks renew leases via `heartbeat` and settle as `TASK_LOST` on dead leases
/// during `get` and `create`'s room check, `import_task` preserves `TaskInput`, and unrelated
/// creation refusals remain enforced.
#[test]
fn pg_task_store_keeps_input_applies_shared_rules_and_retains_unrelated_refusals() {
    use umbel_store::state::{TaskAnswer, TaskInput, TaskQuestion, TaskUpdate};
    let (_content_cluster, _keyring_cluster, _c_admin, _k_admin, _pg_kr, _ctx, stores) =
        setup_state_env(StateClockMode::Caller);
    let tasks = &stores.tasks;
    assert!(tasks.keeps_input());
    let limits = TaskLimits {
        max_per_owner: 10,
        max_total: 100,
    };

    // Unrelated refusals remain intact: missing lease, non-working status, pre-populated
    // question/answer/approval_refusal.
    let mut no_lease = sample_task("task-nolease-0000000000000", "owner-in", 1_000, 30_000);
    no_lease.lease = None;
    assert!(matches!(
        tasks.create(&no_lease, limits, &|| 1_000),
        Err(StateError::Invalid(_))
    ));
    let mut bad_status = sample_task("task-badst-000000000000000", "owner-in", 1_000, 30_000);
    bad_status.status = TaskStatus::InputRequired;
    assert!(matches!(
        tasks.create(&bad_status, limits, &|| 1_000),
        Err(StateError::Invalid(_))
    ));
    let mut with_answer = sample_task("task-badans-00000000000000", "owner-in", 1_000, 30_000);
    with_answer.input.answer = Some(TaskAnswer {
        key: "k-1".into(),
        at_ms: 1_000,
        response: json!({ "action": "accept" }),
    });
    assert!(matches!(
        tasks.create(&with_answer, limits, &|| 1_000),
        Err(StateError::Invalid(_))
    ));

    // Create a gated task carrying `handler_started: Some(false)` and `snapshot`, verify
    // `InputRequested` -> `heartbeat` while `InputRequired` -> `InputAnswered` -> `Working` ->
    // `HandlerStarted` -> `Completed` (keeping `mutation_result`).
    let id = "task-asking-00000000000000";
    let snap = json!({ "space": "main", "doc": "notes/a" });
    let mut asking = sample_task(id, "owner-in", 1_000, 30_000);
    asking.input = TaskInput {
        handler_started: Some(false),
        snapshot: Some(snap.clone()),
        ..TaskInput::default()
    };
    assert_eq!(
        tasks
            .create(&asking, limits, &|| 1_000)
            .expect("create asking task"),
        TaskCreateOutcome::Created
    );
    // Duplicate id refusal remains intact.
    assert!(matches!(
        tasks.create(&asking, limits, &|| 1_000),
        Err(StateError::Conflict(_))
    ));
    assert!(
        tasks
            .update(
                id,
                "owner-in",
                &TaskUpdate::InputRequested {
                    question: TaskQuestion {
                        key: "confirm-k1".into(),
                        expires_ms: 50_000,
                        answered: true, // TaskRecord::apply resets to false
                        body: json!({
                            "request": { "method": "elicitation/create" },
                            "privateState": { "gate": "confirm" },
                        }),
                    },
                    status_message: Some("Waiting for confirmation of 'sources-sync'".into()),
                    names: Some("sources-sync".into()),
                    updated_ms: 1_100,
                },
                &|| 1_100,
            )
            .unwrap()
    );
    // Heartbeat MUST renew an `InputRequired` task's lease.
    assert!(
        tasks
            .heartbeat(
                id,
                "owner-in",
                "runner-a",
                25_000,
                umbel_store::state::TaskRenewal {
                    lease_ms: 30_000,
                    below_ms: 10_000,
                },
            )
            .unwrap(),
        "heartbeat must renew an InputRequired task"
    );
    let after_hb = tasks
        .get(id, "owner-in", &|| 25_000, None)
        .unwrap()
        .unwrap();
    assert_eq!(after_hb.status, TaskStatus::InputRequired);
    assert_eq!(after_hb.lease.as_ref().unwrap().until_ms, 55_000);
    assert_eq!(after_hb.input.snapshot, Some(snap.clone()));
    assert!(!after_hb.input.question.as_ref().unwrap().answered);

    // Answer, resume, start handler, and complete.
    assert!(
        tasks
            .update(
                id,
                "owner-in",
                &TaskUpdate::InputAnswered {
                    answer: TaskAnswer {
                        key: "confirm-k1".into(),
                        at_ms: 26_000,
                        response: json!({ "action": "accept", "content": { "confirm": true } }),
                    },
                },
                &|| 26_000,
            )
            .unwrap()
    );
    assert!(
        tasks
            .update(
                id,
                "owner-in",
                &TaskUpdate::Working { updated_ms: 27_000 },
                &|| 27_000
            )
            .unwrap()
    );
    assert!(
        tasks
            .update(
                id,
                "owner-in",
                &TaskUpdate::HandlerStarted { updated_ms: 28_000 },
                &|| 28_000,
            )
            .unwrap()
    );
    assert!(
        tasks
            .update(
                id,
                "owner-in",
                &TaskUpdate::Completed {
                    result: json!({ "kept": "plain" }),
                    mutation_result: json!({ "kept": "mutation" }),
                    unstarted_result: json!({ "kept": "unstarted" }),
                    approval_refusal: false,
                    updated_ms: 29_000,
                    ttl_ms: Some(60_000),
                },
                &|| 29_000,
            )
            .unwrap()
    );
    let done = tasks
        .get(id, "owner-in", &|| 29_500, None)
        .unwrap()
        .unwrap();
    assert_eq!(done.status, TaskStatus::Completed);
    assert_eq!(done.result, Some(json!({ "kept": "mutation" })));
    assert_eq!(done.input.handler_started, Some(true));
    assert_eq!(done.input.snapshot, Some(snap.clone()));
    assert_eq!(done.input.question, None);
    assert_eq!(done.input.answer, None);

    // Room check: live `InputRequired` task is NOT evicted (owner limit reached); once its lease
    // expires, `make_room_tx` settles it as `TASK_LOST` (clearing question/answer/status_message
    // while keeping snapshot) and evicts it to make room for the next create.
    let tight = TaskLimits {
        max_per_owner: 1,
        max_total: 100,
    };
    let room_id = "task-room-inp-000000000000";
    let mut room_task = sample_task(room_id, "owner-room", 10_000, 5_000);
    room_task.input = TaskInput {
        handler_started: Some(false),
        snapshot: Some(snap.clone()),
        ..TaskInput::default()
    };
    assert_eq!(
        tasks.create(&room_task, tight, &|| 10_000).unwrap(),
        TaskCreateOutcome::Created
    );
    assert!(
        tasks
            .update(
                room_id,
                "owner-room",
                &TaskUpdate::InputRequested {
                    question: TaskQuestion {
                        key: "confirm-room".into(),
                        expires_ms: 30_000,
                        answered: false,
                        body: json!({ "request": {} }),
                    },
                    status_message: Some("Waiting for confirmation of 'sources-sync'".into()),
                    names: Some("sources-sync".into()),
                    updated_ms: 10_100,
                },
                &|| 10_100,
            )
            .unwrap()
    );
    // Still live at t = 14_000: cannot evict `InputRequired`.
    let challenger = sample_task("task-room-next-00000000000", "owner-room", 14_000, 5_000);
    assert_eq!(
        tasks.create(&challenger, tight, &|| 14_000).unwrap(),
        TaskCreateOutcome::OwnerLimitReached
    );
    // Lease expired at t = 15_000: `make_room_tx` settles `InputRequired` as `TASK_LOST` and
    // evicts it so the new task succeeds.
    let challenger2 = sample_task("task-room-next2-0000000000", "owner-room", 15_001, 5_000);
    assert_eq!(
        tasks.create(&challenger2, tight, &|| 15_001).unwrap(),
        TaskCreateOutcome::Created
    );
    assert!(
        tasks
            .get(room_id, "owner-room", &|| 15_001, None)
            .unwrap()
            .is_none(),
        "expired-lease InputRequired task should have been settled and evicted"
    );

    // `import_task` preserves full `TaskInput` (including `InputRequired` question/answer) and
    // stays idempotent on identical re-import.
    let mut imported = sample_task("task-import-inp-0000000000", "owner-imp", 2_000, 30_000);
    imported.status = TaskStatus::InputRequired;
    imported.status_message = Some("Waiting for confirmation of 'sources-sync'".into());
    imported.input = TaskInput {
        handler_started: Some(false),
        snapshot: Some(json!({ "space": "main", "imported": true })),
        question: Some(TaskQuestion {
            key: "confirm-imp".into(),
            expires_ms: 50_000,
            answered: true,
            body: json!({ "request": { "method": "elicitation/create" } }),
        }),
        answer: Some(TaskAnswer {
            key: "confirm-imp".into(),
            at_ms: 2_500,
            response: json!({ "action": "accept" }),
        }),
        approval_refusal: false,
    };
    tasks
        .import_task(&imported)
        .expect("import task with input");
    tasks
        .import_task(&imported)
        .expect("idempotent re-import of task with input");
    assert_eq!(
        tasks.read_task_record(&imported.id).unwrap(),
        Some(imported)
    );

    // Snapshot presence parity (`None` vs `Some(Value::Null)`): both round-trip distinctly on
    // `create`/`get` and `import_task`, re-importing the identical record is idempotent, and
    // re-importing `None` over `Some(Value::Null)` is refused as a conflict.
    let mut null_snap_created =
        sample_task("task-nullsnap-cr-000000000", "owner-imp", 2_000, 30_000);
    null_snap_created.input = TaskInput {
        handler_started: Some(false),
        snapshot: Some(serde_json::Value::Null),
        ..TaskInput::default()
    };
    assert_eq!(
        tasks
            .create(&null_snap_created, limits, &|| 2_000)
            .expect("create task with JSON-null snapshot"),
        TaskCreateOutcome::Created
    );
    let read_null_snap = tasks
        .get(&null_snap_created.id, "owner-imp", &|| 2_100, None)
        .unwrap()
        .expect("task with JSON-null snapshot present");
    assert_eq!(read_null_snap.input.snapshot, Some(serde_json::Value::Null));

    let mut null_snap_imported =
        sample_task("task-nullsnap-im-000000000", "owner-imp", 2_000, 30_000);
    null_snap_imported.input = TaskInput {
        handler_started: Some(false),
        snapshot: Some(serde_json::Value::Null),
        ..TaskInput::default()
    };
    tasks
        .import_task(&null_snap_imported)
        .expect("import task with JSON-null snapshot");
    tasks
        .import_task(&null_snap_imported)
        .expect("idempotent re-import of JSON-null snapshot");
    assert_eq!(
        tasks.read_task_record(&null_snap_imported.id).unwrap(),
        Some(null_snap_imported.clone())
    );
    let mut absent_snap_conflict = null_snap_imported;
    absent_snap_conflict.input.snapshot = None;
    assert!(
        matches!(
            tasks.import_task(&absent_snap_conflict),
            Err(StateError::Conflict(_))
        ),
        "importing snapshot=None over snapshot=Some(Value::Null) must conflict"
    );

    let mut absent_snap_imported =
        sample_task("task-nonesnap-im-000000000", "owner-imp", 2_000, 30_000);
    absent_snap_imported.input = TaskInput {
        handler_started: Some(false),
        snapshot: None,
        ..TaskInput::default()
    };
    tasks
        .import_task(&absent_snap_imported)
        .expect("import task with absent snapshot");
    tasks
        .import_task(&absent_snap_imported)
        .expect("idempotent re-import of absent snapshot");
    assert_eq!(
        tasks.read_task_record(&absent_snap_imported.id).unwrap(),
        Some(absent_snap_imported)
    );
}

/// In `StateClockMode::Database`, `PgTaskStore` enforces `InputAnswered` question deadlines and
/// `InputRequired` lease expiry against PostgreSQL's `clock_timestamp()` even when callers carry
/// skewed clocks.
#[test]
fn pg_task_input_database_clock_mode_enforces_deadlines_across_skewed_clocks() {
    use umbel_store::state::{TaskAnswer, TaskInput, TaskQuestion, TaskUpdate};
    let (_content_cluster, _keyring_cluster, _c_admin, _k_admin, _pg_kr, ctx, handle_a) =
        setup_state_env(StateClockMode::Database);
    let handle_b = PgStateStores::new(ctx.clone(), suite_projection());
    let db_now = ctx.query_db_clock_ms().expect("db clock");
    let skew_minus = db_now - 600_000;
    let limits = TaskLimits {
        max_per_owner: 10,
        max_total: 100,
    };

    // 1. A skewed caller's `updated_ms` is anchored to PostgreSQL `clock_timestamp()` under
    //    `StateClockMode::Database`, and a question with a still-future deadline refuses an answer
    //    stamped at or past that deadline (preserving `answer.at_ms` checking alongside DB clock).
    let id_skew_upd = "task-dbupd-000000000000000";
    let mut rec_upd = sample_task(id_skew_upd, "owner-dbin", db_now, 60_000);
    rec_upd.input = TaskInput {
        handler_started: Some(false),
        snapshot: Some(json!({ "space": "main" })),
        ..TaskInput::default()
    };
    assert_eq!(
        handle_a.tasks.create(&rec_upd, limits, &|| db_now).unwrap(),
        TaskCreateOutcome::Created
    );
    let future_deadline = db_now + 60_000;
    let db_before = ctx.query_db_clock_ms().expect("db clock before");
    assert!(
        handle_a
            .tasks
            .update(
                id_skew_upd,
                "owner-dbin",
                &TaskUpdate::InputRequested {
                    question: TaskQuestion {
                        key: "confirm-dbupd".into(),
                        expires_ms: future_deadline,
                        answered: false,
                        body: json!({ "request": {} }),
                    },
                    status_message: Some("Waiting for confirmation of 'sources-sync'".into()),
                    names: Some("sources-sync".into()),
                    updated_ms: skew_minus,
                },
                &|| skew_minus,
            )
            .unwrap()
    );
    let db_after = ctx.query_db_clock_ms().expect("db clock after");
    let asked_row = handle_b
        .tasks
        .get(id_skew_upd, "owner-dbin", &|| skew_minus, None)
        .unwrap()
        .expect("asked row present");
    assert!(
        db_before <= asked_row.updated_ms && asked_row.updated_ms <= db_after,
        "Database clock mode must replace skewed caller updated_ms ({skew_minus}) with PG clock_timestamp() in [{db_before}, {db_after}], got {}",
        asked_row.updated_ms
    );
    assert!(
        !handle_b
            .tasks
            .update(
                id_skew_upd,
                "owner-dbin",
                &TaskUpdate::InputAnswered {
                    answer: TaskAnswer {
                        key: "confirm-dbupd".into(),
                        at_ms: future_deadline,
                        response: json!({ "action": "accept" }),
                    },
                },
                &|| db_now,
            )
            .unwrap(),
        "answer stamped at a still-future deadline must still be refused in Database clock mode"
    );

    // 2. A question with a 1 ms deadline cannot be answered after 20 ms even when handle_b stamps
    //    `answer.at_ms` and its caller clock 10 minutes in the past.
    let id_dl = "task-dbdl-0000000000000000";
    let mut rec_dl = sample_task(id_dl, "owner-dbin", db_now, 60_000);
    rec_dl.input = TaskInput {
        handler_started: Some(false),
        snapshot: Some(json!({ "space": "main" })),
        ..TaskInput::default()
    };
    assert_eq!(
        handle_a.tasks.create(&rec_dl, limits, &|| db_now).unwrap(),
        TaskCreateOutcome::Created
    );
    assert!(
        handle_a
            .tasks
            .update(
                id_dl,
                "owner-dbin",
                &TaskUpdate::InputRequested {
                    question: TaskQuestion {
                        key: "confirm-dbdl".into(),
                        expires_ms: db_now + 1,
                        answered: false,
                        body: json!({ "request": {} }),
                    },
                    status_message: Some("Waiting for confirmation of 'sources-sync'".into()),
                    names: Some("sources-sync".into()),
                    updated_ms: db_now,
                },
                &|| db_now,
            )
            .unwrap()
    );
    std::thread::sleep(Duration::from_millis(20));
    assert!(
        !handle_b
            .tasks
            .update(
                id_dl,
                "owner-dbin",
                &TaskUpdate::InputAnswered {
                    answer: TaskAnswer {
                        key: "confirm-dbdl".into(),
                        at_ms: skew_minus,
                        response: json!({ "action": "accept" }),
                    },
                },
                &|| skew_minus,
            )
            .unwrap(),
        "expired question must be refused by PG clock_timestamp() despite -10m skewed caller"
    );

    // 3. An `InputRequired` task whose lease is 1 ms settles as `TASK_LOST` (clearing question and
    //    status_message, keeping snapshot) when handle_b polls with a -10m skewed clock.
    let id_lost = "task-dblost-00000000000000";
    let t_now = ctx.query_db_clock_ms().expect("db clock");
    let mut rec_lost = sample_task(id_lost, "owner-dbin", t_now, 1);
    rec_lost.input = TaskInput {
        handler_started: Some(false),
        snapshot: Some(json!({ "space": "main", "keep": true })),
        ..TaskInput::default()
    };
    assert_eq!(
        handle_a.tasks.create(&rec_lost, limits, &|| t_now).unwrap(),
        TaskCreateOutcome::Created
    );
    assert!(
        handle_a
            .tasks
            .update(
                id_lost,
                "owner-dbin",
                &TaskUpdate::InputRequested {
                    question: TaskQuestion {
                        key: "confirm-dblost".into(),
                        expires_ms: t_now + 60_000,
                        answered: false,
                        body: json!({ "request": {} }),
                    },
                    status_message: Some("Waiting for confirmation of 'sources-sync'".into()),
                    names: Some("sources-sync".into()),
                    updated_ms: t_now,
                },
                &|| t_now,
            )
            .unwrap()
    );
    std::thread::sleep(Duration::from_millis(20));
    let settled = handle_b
        .tasks
        .get(id_lost, "owner-dbin", &|| skew_minus, None)
        .unwrap()
        .expect("settled task present");
    assert_eq!(settled.status, TaskStatus::Completed);
    assert_eq!(settled.result, Some(task_lost_result(true)));
    assert_eq!(settled.status_message, None);
    assert_eq!(settled.input.question, None);
    assert_eq!(settled.input.answer, None);
    assert_eq!(
        settled.input.snapshot,
        Some(json!({ "space": "main", "keep": true }))
    );
}
