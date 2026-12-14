#![allow(clippy::unwrap_used, clippy::expect_used)]
use super::*;
use crate::principal::{Authentication, Transport};
use afd::{
    Actor, ActorKind, CommandContext, CommandDefinition, CommandError, Credentials, ManualClock,
};

const NOW: i64 = 1_793_016_000_000;
const TTL: u64 = 3_600_000;

struct Nothing;

#[async_trait::async_trait]
impl afd::CommandHandler for Nothing {
    async fn execute(&self, _input: Value, _context: CommandContext) -> afd::CommandResult<Value> {
        afd::success(Value::Null)
    }
}

fn command(mutation: bool) -> CommandDefinition {
    let mut command = CommandDefinition::new("job-run", "Run a job.", vec![], Nothing);
    command.mutation = Some(mutation);
    command
}

/// A verified caller's context: `agent:corp/<client>` for `corp/<subject>`, issuer `as`,
/// its token expiring at `exp` seconds.
fn context(subject: &str, client: &str, exp: i64) -> CommandContext {
    let actor = Actor::new(ActorKind::Agent)
        .with_id(format!("corp/{client}"))
        .with_on_behalf_of(format!("corp/{subject}"))
        .with_label("Some label");
    let mut principal = Principal::new(actor.clone(), Transport::Http, Authentication::Verified);
    principal.namespace = Some("corp".into());
    principal.issuer = Some("as".into());
    let mut context = CommandContext::new().with_actor(actor);
    principal.apply(&mut context);
    context.credentials = Some(Arc::new(Credentials::new(
        "https://as.example",
        subject,
        client,
        "https://umbel.example/mcp",
        NOW / 1000,
        exp,
    )));
    context
}

/// As [`context`], for an hour, its token granting `scopes`, as the auth hook records them.
fn scoped(subject: &str, client: &str, scopes: &[&str]) -> CommandContext {
    let mut context = context(subject, client, NOW / 1000 + 3_600);
    let mut principal = Principal::from_context(&context).unwrap();
    principal.scopes = Some(scopes.iter().map(|scope| (*scope).to_owned()).collect());
    principal.apply(&mut context);
    context
}

/// As [`scoped`], with token claim groups set as the auth hook records them.
fn scoped_with_groups(
    subject: &str,
    client: &str,
    scopes: &[&str],
    groups: &[&str],
) -> CommandContext {
    let mut context = scoped(subject, client, scopes);
    context
        .extra
        .insert(crate::principal::CLAIM_GROUPS_KEY.to_owned(), json!(groups));
    context
}

/// `alpha` is ada's, `private` is bo's; `main`, the default, is anyone's.
const SPACES: &str = r#"
config_version = 10
default_space = "main"
[principal]
local_id = "corp/ada"
[http]
public_url = "https://umbel.example.com/mcp"
allowed_hosts = ["umbel.example.com"]
[auth]
mode = "oauth"
[auth.namespaces.corp]
[auth.issuers.as]
issuer = "https://as.example.com"
namespace = "corp"
[spaces.main]
[spaces.alpha]
readers = ["human:corp/ada"]
[spaces.private]
readers = ["human:corp/bo"]
"#;

fn spaces() -> Arc<crate::Config> {
    Arc::new(
        crate::workspace::ConfigFile::parse(SPACES)
            .and_then(|file| file.into_config(std::path::Path::new("/w")))
            .expect("a valid configuration"),
    )
}

fn spaces_with_groups() -> Arc<crate::Config> {
    let text = format!(
        "{SPACES}\n\
         [access.groups.eng]\n\
         members = []\n\
         claim = {{ issuer = \"as\", name = \"groups\", value = \"eng\" }}\n\
         [access.groups.extra]\n\
         members = []\n\
         claim = {{ issuer = \"as\", name = \"groups\", value = \"extra\" }}\n"
    );
    Arc::new(
        crate::workspace::ConfigFile::parse(&text)
            .and_then(|file| file.into_config(std::path::Path::new("/w")))
            .expect("a valid configuration"),
    )
}

fn owner(context: &CommandContext) -> TaskOwner {
    TaskOwner::from_binding(
        afd::principal_binding(context.actor.as_ref(), context.credentials.as_deref()).unwrap(),
    )
}

struct Fixture {
    dir: tempfile::TempDir,
    clock: ManualClock,
}

impl Fixture {
    fn new() -> Self {
        Self {
            dir: tempfile::tempdir().unwrap(),
            clock: afd::fixed_clock(NOW),
        }
    }

    /// A store, as one process opens it, checking no space.
    fn store(&self) -> SqliteTasks {
        self.store_with(None)
    }

    /// A store, as one process opens it, re-checking each `tasks/*` caller against `readers`.
    fn store_with(&self, readers: Option<Arc<crate::Config>>) -> SqliteTasks {
        SqliteTasks::new(
            &self.dir.path().join("shared").join("tasks.sqlite3"),
            1_000,
            vec![7; 32],
            Arc::new(self.clock.clone()),
            "main".into(),
            readers,
            None,
        )
        .unwrap()
    }
}

fn new_id() -> String {
    crate::person::service::random_id().unwrap()
}

async fn create(
    store: &SqliteTasks,
    context: &CommandContext,
    input: Value,
    ttl: u64,
    mutation: bool,
) -> Result<String, TaskStoreError> {
    create_at(store, context, input, ttl, mutation, NOW).await
}

/// As [`create`], at `at`.
async fn create_at(
    store: &SqliteTasks,
    context: &CommandContext,
    input: Value,
    ttl: u64,
    mutation: bool,
    at: i64,
) -> Result<String, TaskStoreError> {
    let id = new_id();
    let record = TaskRecord::new(id.clone(), owner(context), "job-run", at, ttl, 1_000);
    let command = command(mutation);
    store
        .create_for(record, TaskCall::new(&command, &input, context))
        .await
        .map(|()| id)
}

fn completed(data: Value) -> Map<String, Value> {
    afd::server::tasks::failure_result(CommandError::new("X", "x"))
        .map(|_| ())
        .unwrap();
    let Value::Object(result) = json!({
        "resultType": "complete",
        "content": [{ "type": "text", "text": data.to_string() }],
        "structuredContent": { "success": true, "data": data },
        "isError": false,
    }) else {
        unreachable!()
    };
    result
}

#[tokio::test]
async fn a_task_is_found_only_by_its_owner_and_only_its_owners_fields_are_kept() {
    let fixture = Fixture::new();
    let store = fixture.store();
    let ada = context("ada", "app", NOW / 1000 + 300);
    let id = create(
        &store,
        &ada,
        json!({ "space": "alpha", "secret": "canary-input" }),
        TTL,
        true,
    )
    .await
    .unwrap();
    let found = store.get(&id, &owner(&ada)).await.unwrap().unwrap();
    assert_eq!(found.id, id);
    assert_eq!(found.status, TaskState::Working);
    assert!(found.owner.matches(&owner(&ada)));
    // Another subject, another client, another issuer, another actor: nothing, as for an
    // unknown id.
    let mut other_issuer = context("ada", "app", NOW / 1000 + 300);
    other_issuer.credentials = Some(Arc::new(Credentials::new(
        "https://other.example",
        "ada",
        "app",
        "https://umbel.example/mcp",
        NOW / 1000,
        NOW / 1000 + 300,
    )));
    let mut other_actor = context("ada", "app", NOW / 1000 + 300);
    other_actor.actor = Some(Actor::new(ActorKind::Agent).with_id("corp/other"));
    for stranger in [
        context("bo", "app", NOW / 1000 + 300),
        context("ada", "other-app", NOW / 1000 + 300),
        other_issuer,
        other_actor,
    ] {
        assert!(store.get(&id, &owner(&stranger)).await.unwrap().is_none());
        // Nor can a stranger change it.
        store
            .update(&id, &owner(&stranger), TaskChange::CancelRequested)
            .await
            .unwrap();
    }
    assert!(
        !store
            .get(&id, &owner(&ada))
            .await
            .unwrap()
            .unwrap()
            .cancel_requested
    );
    assert!(store.get(&new_id(), &owner(&ada)).await.unwrap().is_none());
    // The record is task-record.v2, and holds nothing of the token, the input or the label: a
    // task that is not gated keeps no input (D231).
    let v1 = store.record_v2(&id).unwrap();
    let schema: Value =
        serde_json::from_str(include_str!("../../../schemas/task-record.v2.json")).unwrap();
    let validator = jsonschema::validator_for(&schema).unwrap();
    assert!(validator.is_valid(&v1), "{v1}");
    assert_eq!(v1["inputSnapshot"], Value::Null);
    assert_eq!(
        v1["owner"],
        json!({
            "effectivePrincipal": "human:corp/ada",
            "actor": { "kind": "agent", "id": "corp/app", "onBehalfOf": "corp/ada" },
            "issuer": "as",
            "clientId": "app",
        })
    );
    assert_eq!(v1["space"], json!("alpha"));
    assert_eq!(v1["lease"]["process"], json!(store.process()));
    let file = std::fs::read(fixture.dir.path().join("shared").join("tasks.sqlite3")).unwrap();
    let text = String::from_utf8_lossy(&file);
    for canary in ["canary-input", "Some label", "https://as.example"] {
        assert!(!text.contains(canary), "{canary}");
    }
}

#[tokio::test]
async fn a_space_is_the_input_s_well_formed_space_else_the_default() {
    let fixture = Fixture::new();
    let store = fixture.store();
    let ada = context("ada", "app", NOW / 1000 + 300);
    for (input, space) in [
        (json!({}), "main"),
        (json!({ "space": "beta" }), "beta"),
        (json!({ "space": "Not A Space" }), "main"),
        (json!({ "space": 7 }), "main"),
    ] {
        let id = create(&store, &ada, input, TTL, true).await.unwrap();
        assert_eq!(store.record_v2(&id).unwrap()["space"], json!(space));
    }
}

#[tokio::test]
async fn a_call_with_no_owner_the_record_can_name_is_refused() {
    let fixture = Fixture::new();
    let store = fixture.store();
    // Credentials without the principal's issuer alias: the record could not say who owns it.
    let mut context = context("ada", "app", NOW / 1000 + 300);
    context.extra.clear();
    let error = create(&store, &context, json!({}), TTL, true)
        .await
        .unwrap_err();
    assert!(matches!(error, TaskStoreError::Unavailable(_)), "{error:?}");
    // A bare record, without its call, is refused too.
    let record = TaskRecord::new(new_id(), owner(&context), "job-run", NOW, TTL, 1_000);
    assert!(store.create(record).await.is_err());
}

#[tokio::test]
async fn an_owner_holds_at_most_its_limit_and_a_finished_task_makes_room() {
    let fixture = Fixture::new();
    let store = fixture.store();
    let ada = context("ada", "app", NOW / 1000 + 300);
    let mut ids = Vec::new();
    for _ in 0..MAX_TASKS_PER_OWNER {
        ids.push(create(&store, &ada, json!({}), TTL, true).await.unwrap());
    }
    assert_eq!(
        create(&store, &ada, json!({}), TTL, true)
            .await
            .unwrap_err(),
        TaskStoreError::OwnerLimit {
            limit: MAX_TASKS_PER_OWNER as usize
        }
    );
    // Another owner is not held back by ada's tasks.
    let bo = context("bo", "app", NOW / 1000 + 300);
    create(&store, &bo, json!({}), TTL, true).await.unwrap();
    // A finished task of ada's makes room, and is the one dropped.
    store
        .update(
            &ids[3],
            &owner(&ada),
            TaskChange::Cancelled {
                at: NOW,
                ttl_ms: None,
            },
        )
        .await
        .unwrap();
    create(&store, &ada, json!({}), TTL, true).await.unwrap();
    assert!(store.get(&ids[3], &owner(&ada)).await.unwrap().is_none());
    assert!(store.get(&ids[4], &owner(&ada)).await.unwrap().is_some());
}

#[tokio::test]
async fn a_dead_process_s_tasks_hold_no_slot_once_their_lease_ran_out() {
    let fixture = Fixture::new();
    let dead = fixture.store();
    let ada = context("ada", "app", NOW / 1000 + 7_200);
    let mut ids = Vec::new();
    for _ in 0..MAX_TASKS_PER_OWNER {
        ids.push(create(&dead, &ada, json!({}), TTL, true).await.unwrap());
    }
    // Within their lease the dead process's tasks are live, and refuse another.
    let live = fixture.store();
    fixture.clock.advance(LEASE_MS - 1);
    assert_eq!(
        create_at(&live, &ada, json!({}), TTL, true, fixture.clock_now())
            .await
            .unwrap_err(),
        TaskStoreError::OwnerLimit {
            limit: MAX_TASKS_PER_OWNER as usize
        }
    );
    // Once it ran out, a new task finishes them as lost and takes the oldest one's slot, without
    // anyone having polled them.
    fixture.clock.advance(1);
    create_at(&live, &ada, json!({}), TTL, true, fixture.clock_now())
        .await
        .unwrap();
    let mut gone = 0;
    for id in &ids {
        match live.get(id, &owner(&ada)).await.unwrap() {
            None => gone += 1,
            Some(record) => {
                assert_eq!(record.status, TaskState::Completed);
                assert_eq!(
                    record.result.unwrap()["structuredContent"]["error"]["code"],
                    json!(TASK_LOST)
                );
            }
        }
    }
    assert_eq!(gone, 1);
}

/// The schema version of `tasks.sqlite3`, as the embedded store writes it.
const TASKS_SCHEMA_VERSION: i64 = 4;

/// Run `work` on a connection of its own to `store`'s file, which the store opens (creating its
/// schema) first.
fn with_db<T>(
    store: &SqliteTasks,
    work: impl FnOnce(&rusqlite::Connection) -> rusqlite::Result<T>,
) -> T {
    umbel_store::blocking::in_blocking(|| store.0.store.purge_expired(i64::MIN)).unwrap();
    let connection = rusqlite::Connection::open(&store.0.path).unwrap();
    connection
        .busy_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    work(&connection).unwrap()
}

/// Run `sql` on a connection of its own to `store`'s file.
fn sql(store: &SqliteTasks, sql: &'static str, args: Vec<String>) {
    with_db(store, |connection| {
        connection
            .execute(sql, rusqlite::params_from_iter(args))
            .map(drop)
    });
}

#[tokio::test]
async fn a_caller_who_may_no_longer_read_a_task_s_space_finds_nothing() {
    let fixture = Fixture::new();
    let store = fixture.store_with(Some(spaces()));
    let full = scoped("ada", "app", &["umbel:read", "umbel:write"]);
    let in_alpha = || json!({ "space": "alpha" });
    let working = create(&store, &full, in_alpha(), TTL, true).await.unwrap();
    let done = create(&store, &full, in_alpha(), TTL, true).await.unwrap();
    let main = create(&store, &full, json!({}), TTL, true).await.unwrap();
    let failed = create(&store, &full, in_alpha(), TTL, true).await.unwrap();
    let refused = create(&store, &full, in_alpha(), TTL, true).await.unwrap();
    let older = create(&store, &full, in_alpha(), TTL, true).await.unwrap();
    let cancelled = create(&store, &full, in_alpha(), TTL, true).await.unwrap();
    let refusal = || afd::server::failure_result(crate::access::space_unavailable()).unwrap();
    let canary = "canary-own-words";
    for (id, result) in [
        (&done, completed(json!({ "documents": ["doc-1"] }))),
        (&main, completed(json!(1))),
        (
            &failed,
            afd::server::failure_result(CommandError::new("COLLECTION_NOT_FOUND", canary)).unwrap(),
        ),
        (&refused, refusal()),
        (&older, completed(json!(0))),
    ] {
        store
            .update(
                id,
                &owner(&full),
                TaskChange::Completed {
                    result,
                    at: NOW,
                    ttl_ms: None,
                },
            )
            .await
            .unwrap();
    }
    store
        .update(
            &cancelled,
            &owner(&full),
            TaskChange::Cancelled {
                at: NOW,
                ttl_ms: None,
            },
        )
        .await
        .unwrap();
    // A row written before #3010 kept a failure in the command's own words.
    let raw = afd::server::failure_result(
        CommandError::new("SPACE_NOT_READABLE", canary).with_suggestion(canary),
    )
    .unwrap();
    sql(
        &store,
        "UPDATE tasks4 SET result = ?1 WHERE id = ?2",
        vec![Value::Object(raw).to_string(), older.clone()],
    );
    let narrowed = scoped("ada", "app", &["umbel:read:main", "umbel:write:main"]);
    // A refreshed token is the same owner: only the space tells them apart.
    assert_eq!(owner(&full), owner(&narrowed));
    let seen = |store: SqliteTasks, id: String, caller: CommandContext| async move {
        store.get_for(&id, &owner(&caller), &caller).await.unwrap()
    };
    // Whatever state a task of alpha is in, the narrowed token finds nothing, and so can neither
    // read nor cancel it; its owner with the space finds each.
    for id in [&working, &done, &failed, &refused, &older, &cancelled] {
        assert!(
            seen(store.clone(), id.clone(), narrowed.clone())
                .await
                .is_none(),
            "{id}"
        );
        assert!(
            seen(store.clone(), id.clone(), full.clone())
                .await
                .is_some(),
            "{id}"
        );
    }
    assert!(
        seen(store.clone(), main.clone(), narrowed.clone())
            .await
            .is_some()
    );
    // A refresh that keeps the space reads the task again.
    let kept = scoped("ada", "app", &["umbel:read:alpha"]);
    let again = seen(store.clone(), done.clone(), kept).await.unwrap();
    assert_eq!(
        again.result.unwrap()["structuredContent"]["data"],
        json!({ "documents": ["doc-1"] })
    );
    // Another owner finds nothing, whatever it may read.
    let bo = scoped("bo", "app", &["umbel:read", "umbel:write"]);
    assert!(seen(store.clone(), done.clone(), bo).await.is_none());
    // The runner's own reads check no space, and a store given no configuration checks none.
    assert!(store.get(&done, &owner(&narrowed)).await.unwrap().is_some());
    assert!(seen(fixture.store(), done, narrowed).await.is_some());
}

#[tokio::test]
async fn a_task_in_a_space_its_caller_cannot_read_is_refused_before_it_exists() {
    let fixture = Fixture::new();
    let store = fixture.store_with(Some(spaces()));
    let full = scoped("ada", "app", &["umbel:read", "umbel:write"]);
    let narrowed = scoped("ada", "app", &["umbel:read:main", "umbel:write:main"]);
    // bo's space, a space nobody declared, and one the narrowed token no longer reads: the
    // access check's own answer, section 5.4's one answer, and no row.
    for (caller, space) in [
        (&full, "private"),
        (&full, "nowhere"),
        (&full, "Not A Space!"),
        (&narrowed, "alpha"),
    ] {
        let error = create(&store, caller, json!({ "space": space }), TTL, true)
            .await
            .unwrap_err();
        let TaskStoreError::Refused(error) = error else {
            panic!("{space}: {error:?}");
        };
        assert_eq!(
            serde_json::to_value(&*error).unwrap(),
            serde_json::to_value(crate::access::space_unavailable()).unwrap(),
            "{space}"
        );
    }
    // Several spaces: a task records one, so none.
    let error = create(
        &store,
        &full,
        json!({ "spaces": ["main", "alpha"] }),
        TTL,
        true,
    )
    .await
    .unwrap_err();
    let TaskStoreError::Refused(error) = error else {
        panic!("{error:?}");
    };
    assert_eq!(error.code, TASK_SPACES_UNSUPPORTED);
    assert_eq!(error.retryable, Some(false));
    let rows: i64 = with_db(&store, |connection| {
        connection.query_row("SELECT COUNT(*) FROM tasks4", [], |row| row.get(0))
    });
    assert_eq!(rows, 0);
    // A space it reads is a task as before; a store given no configuration checks none.
    create(&store, &full, json!({ "space": "alpha" }), TTL, true)
        .await
        .unwrap();
    create(
        &fixture.store(),
        &full,
        json!({ "space": "private" }),
        TTL,
        true,
    )
    .await
    .unwrap();
}

/// The schema version 1 host's own open, as it ran it.
const V1_OPEN: &str = "BEGIN IMMEDIATE;
     CREATE TABLE IF NOT EXISTS tasks (
         id TEXT PRIMARY KEY NOT NULL, owner_key TEXT NOT NULL, owner_json TEXT NOT NULL,
         command TEXT NOT NULL, space TEXT NOT NULL, mutation INTEGER NOT NULL,
         status TEXT NOT NULL, status_message TEXT, created_ms INTEGER NOT NULL,
         updated_ms INTEGER NOT NULL, ttl_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL,
         content_until_ms INTEGER NOT NULL, poll_ms INTEGER NOT NULL,
         cancel_requested INTEGER NOT NULL DEFAULT 0, lease_process TEXT,
         lease_until_ms INTEGER, result TEXT, error TEXT
     ) WITHOUT ROWID;
     CREATE INDEX IF NOT EXISTS tasks_owner ON tasks (owner_key);
     CREATE INDEX IF NOT EXISTS tasks_expires ON tasks (expires_ms);
     COMMIT;";

#[tokio::test]
async fn a_version_1_store_s_tasks_are_dropped_when_it_is_opened() {
    // Version 1 recorded a space from the input as sent, which a schema's default could change
    // before the command ran: none of its rows is trusted with a reader. Its table is dropped,
    // so a version 1 process still holding a connection finds nothing to read or write.
    let fixture = Fixture::new();
    let path = fixture.dir.path().join("shared").join("tasks.sqlite3");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let old = rusqlite::Connection::open(&path).unwrap();
    old.execute_batch(
        "PRAGMA journal_mode = WAL;
         CREATE TABLE tasks (id TEXT PRIMARY KEY NOT NULL, owner_key TEXT NOT NULL,
             space TEXT NOT NULL, result TEXT) WITHOUT ROWID;
         INSERT INTO tasks VALUES ('old-task', 'k', 'main', '{\"canary\":\"old-result\"}');
         PRAGMA user_version = 1;",
    )
    .unwrap();
    let full = scoped("ada", "app", &["umbel:read", "umbel:write"]);
    let store = fixture.store_with(Some(spaces()));
    let kept = create(&store, &full, json!({ "space": "alpha" }), TTL, true)
        .await
        .unwrap();
    let (version, old_table): (i64, i64) = with_db(&store, |connection| {
        let version = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        let old_table = connection.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE name = 'tasks' AND type = 'table'",
            [],
            |row| row.get(0),
        )?;
        Ok((version, old_table))
    });
    assert_eq!((version, old_table), (TASKS_SCHEMA_VERSION, 0));
    // The version 1 connection, held across the migration, reads no task and records none.
    let seen: i64 = old
        .query_row("SELECT COUNT(*) FROM tasks", [], |row| row.get(0))
        .unwrap();
    assert_eq!(seen, 0);
    assert!(
        old.execute(
            "INSERT INTO tasks (id, owner_key, space) VALUES ('late', 'k', 'main')",
            []
        )
        .is_err()
    );
    drop(old);
    // A version 1 host opening the store afresh cannot make its table again: its open fails,
    // and the name stays a view.
    let fresh = rusqlite::Connection::open(&path).unwrap();
    assert!(fresh.execute_batch(V1_OPEN).is_err());
    let _ = fresh.execute_batch("ROLLBACK");
    let kind: String = fresh
        .query_row(
            "SELECT type FROM sqlite_master WHERE name = 'tasks'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(kind, "view");
    drop(fresh);
    // The new task is kept across opens; a store of a later version than this host reads is
    // refused.
    let reopened = fixture.store_with(Some(spaces()));
    assert!(reopened.get(&kept, &owner(&full)).await.unwrap().is_some());
    sql(&store, "PRAGMA user_version = 99", vec![]);
    let later = fixture.store_with(Some(spaces()));
    assert!(later.get(&kept, &owner(&full)).await.is_err());
}

#[tokio::test]
async fn a_migrated_store_a_late_version_1_open_marked_again_is_restored_with_its_tasks() {
    // A version 1 host that read version 0 before this host migrated can still set version 1
    // after it, over `tasks4` and the views. The next open finds the views, restores version 4
    // and keeps the tasks.
    let fixture = Fixture::new();
    let full = scoped("ada", "app", &["umbel:read", "umbel:write"]);
    let store = fixture.store_with(Some(spaces()));
    let id = create(&store, &full, json!({ "space": "alpha" }), TTL, true)
        .await
        .unwrap();
    sql(&store, "PRAGMA user_version = 1", vec![]);
    drop(store);
    let store = fixture.store_with(Some(spaces()));
    assert!(store.get(&id, &owner(&full)).await.unwrap().is_some());
    let version: i64 = with_db(&store, |connection| {
        connection.query_row("PRAGMA user_version", [], |row| row.get(0))
    });
    assert_eq!(version, TASKS_SCHEMA_VERSION);
}

#[tokio::test]
async fn a_task_hidden_from_its_caller_is_never_decoded_for_them() {
    // Visibility is decided on the row's space alone, before its result is decoded: a result too
    // deep for the reader is an error for its owner, and for a caller it is hidden from the one
    // answer an unknown id gets.
    let fixture = Fixture::new();
    let store = fixture.store_with(Some(spaces()));
    let full = scoped("ada", "app", &["umbel:read", "umbel:write"]);
    let narrowed = scoped("ada", "app", &["umbel:read:main", "umbel:write:main"]);
    let id = create(&store, &full, json!({ "space": "alpha" }), TTL, true)
        .await
        .unwrap();
    let deep = format!(
        "{{\"structuredContent\":{}0{}}}",
        "[".repeat(300),
        "]".repeat(300)
    );
    sql(
        &store,
        "UPDATE tasks4 SET status = 'completed', result = ?1 WHERE id = ?2",
        vec![deep, id.clone()],
    );
    assert!(
        store
            .get_for(&id, &owner(&narrowed), &narrowed)
            .await
            .unwrap()
            .is_none()
    );
    assert!(store.get_for(&id, &owner(&full), &full).await.is_err());
}

#[tokio::test]
async fn a_task_hidden_from_its_caller_is_never_settled_by_their_read() {
    // A read that finds a task gone purges it, and one that finds its lease run out ends it: a
    // write, and a lock to wait for. A caller the task is hidden from must answer as for an
    // unknown id, so their read writes nothing.
    let fixture = Fixture::new();
    let store = fixture.store_with(Some(spaces()));
    let full = scoped("ada", "app", &["umbel:read", "umbel:write"]);
    let narrowed = scoped("ada", "app", &["umbel:read:main", "umbel:write:main"]);
    let gone = create(&store, &full, json!({ "space": "alpha" }), 1_000, true)
        .await
        .unwrap();
    let lost = create(&store, &full, json!({ "space": "alpha" }), TTL, true)
        .await
        .unwrap();
    fixture.clock.advance(LEASE_MS);
    for id in [&gone, &lost] {
        assert!(
            store
                .get_for(id, &owner(&narrowed), &narrowed)
                .await
                .unwrap()
                .is_none()
        );
    }
    assert!(store.record_v2(&gone).is_some());
    assert_eq!(store.record_v2(&lost).unwrap()["status"], json!("working"));
    // Its owner with the space settles both.
    assert!(
        store
            .get_for(&gone, &owner(&full), &full)
            .await
            .unwrap()
            .is_none()
    );
    assert!(store.record_v2(&gone).is_none());
    let found = store
        .get_for(&lost, &owner(&full), &full)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        found.result.unwrap()["structuredContent"]["error"]["code"],
        json!(TASK_LOST)
    );
}

#[tokio::test]
async fn the_store_holds_at_most_its_total() {
    let fixture = Fixture::new();
    let store = fixture.store();
    let per = MAX_TASKS_PER_OWNER;
    let owners = MAX_TASKS / per;
    let mut first = None;
    for n in 0..owners {
        let caller = context(&format!("u{n}"), "app", NOW / 1000 + 300);
        for _ in 0..per {
            let id = create(&store, &caller, json!({}), TTL, true).await.unwrap();
            first.get_or_insert((caller.clone(), id));
        }
    }
    let late = context("late", "app", NOW / 1000 + 300);
    assert_eq!(
        create(&store, &late, json!({}), TTL, true)
            .await
            .unwrap_err(),
        TaskStoreError::TotalLimit {
            limit: MAX_TASKS as usize
        }
    );
    let (caller, id) = first.unwrap();
    store
        .update(
            &id,
            &owner(&caller),
            TaskChange::Cancelled {
                at: NOW,
                ttl_ms: None,
            },
        )
        .await
        .unwrap();
    create(&store, &late, json!({}), TTL, true).await.unwrap();
    assert!(store.get(&id, &owner(&caller)).await.unwrap().is_none());
    // Full again, of working tasks only: once their process's leases ran out, they make room for
    // a new owner without anyone having polled them.
    let later = context("later", "app", NOW / 1000 + 300);
    assert_eq!(
        create(&store, &later, json!({}), TTL, true)
            .await
            .unwrap_err(),
        TaskStoreError::TotalLimit {
            limit: MAX_TASKS as usize
        }
    );
    fixture.clock.advance(LEASE_MS);
    create_at(&store, &later, json!({}), TTL, true, fixture.clock_now())
        .await
        .unwrap();
}

#[tokio::test]
async fn a_row_s_old_content_deadline_is_read_by_nothing() {
    // Since D228 (#2506) the old `content_until_ms` deadline is unused; `tasks4` omits the column
    // altogether (while the empty `tasks2` view still exposes it for version 2 queries), and a
    // finished row lasts to its TTL past the starting token's `exp`.
    let fixture = Fixture::new();
    let store = fixture.store();
    let ada = context("ada", "app", NOW / 1000 + 60);
    let id = create(&store, &ada, json!({}), TTL, true).await.unwrap();
    store
        .update(
            &id,
            &owner(&ada),
            TaskChange::Completed {
                result: completed(json!({ "indexed": 3 })),
                at: NOW,
                ttl_ms: None,
            },
        )
        .await
        .unwrap();
    let has_content_until: i64 = with_db(&store, |connection| {
        connection.query_row(
            "SELECT COUNT(*) FROM pragma_table_info('tasks4') WHERE name = 'content_until_ms'",
            [],
            |row| row.get(0),
        )
    });
    assert_eq!(has_content_until, 0, "tasks4 omits content_until_ms");
    fixture.clock.advance(120_000);
    // Neither a purge nor a read takes the starting token's exp.
    assert_eq!(store.expire(fixture.clock_now()).await.unwrap(), 0);
    assert!(store.get(&id, &owner(&ada)).await.unwrap().is_some());
    let expires = store
        .get(&id, &owner(&ada))
        .await
        .unwrap()
        .unwrap()
        .expires_at();
    fixture
        .clock
        .advance(expires - Clock::now(&fixture.clock) - 1);
    assert!(store.get(&id, &owner(&ada)).await.unwrap().is_some());
    fixture.clock.advance(1);
    assert!(store.get(&id, &owner(&ada)).await.unwrap().is_none());
}

#[tokio::test]
async fn a_finished_task_outlives_its_starting_token_for_a_later_token_until_its_ttl() {
    // #2506: the token bounds the run, not the result.
    let fixture = Fixture::new();
    let store = fixture.store();
    let exp = NOW / 1000 + 120;
    let ada = context("ada", "app", exp);
    let ttl = 600_000;
    let done = create(&store, &ada, json!({}), ttl, true).await.unwrap();
    let expired = create(&store, &ada, json!({}), ttl, true).await.unwrap();
    let cancelled = create(&store, &ada, json!({}), ttl, true).await.unwrap();
    store
        .update(
            &done,
            &owner(&ada),
            TaskChange::Completed {
                result: completed(json!({ "indexed": 3 })),
                at: NOW,
                ttl_ms: None,
            },
        )
        .await
        .unwrap();
    store
        .update(
            &cancelled,
            &owner(&ada),
            TaskChange::Cancelled {
                at: NOW,
                ttl_ms: None,
            },
        )
        .await
        .unwrap();
    // The runner writes the notice once the token has expired.
    fixture.clock.advance(120_000);
    let notice = afd::server::tasks::failure_result(CommandError::new(
        afd::error_codes::TASK_TOKEN_EXPIRED,
        "expired",
    ))
    .unwrap();
    store
        .update(
            &expired,
            &owner(&ada),
            TaskChange::Completed {
                result: notice,
                at: NOW + 120_000,
                ttl_ms: None,
            },
        )
        .await
        .unwrap();
    // Past the token's exp, a later token of the same principal is the owner of all three;
    // another client of the same person is not.
    let later = context("ada", "app", exp + 3_600);
    let elsewhere = context("ada", "other-app", exp + 3_600);
    fixture.clock.advance(ttl as i64 - 120_000 - 1);
    for id in [&done, &expired, &cancelled] {
        assert!(store.get(id, &owner(&later)).await.unwrap().is_some());
        assert!(store.get(id, &owner(&elsewhere)).await.unwrap().is_none());
    }
    // Gone at the task's own TTL, and purged: no row is left.
    fixture.clock.advance(1);
    for id in [&done, &expired, &cancelled] {
        assert!(store.get(id, &owner(&later)).await.unwrap().is_none());
    }
    assert_eq!(store.expire(fixture.clock_now()).await.unwrap(), 0);
    assert!(store.record_v2(&expired).is_none());
    assert!(store.record_v2(&done).is_none());
}

#[tokio::test]
async fn a_command_s_own_failure_named_like_the_notice_lasts_its_ttl_as_any_result_does() {
    let fixture = Fixture::new();
    let store = fixture.store();
    let exp = NOW / 1000 + 120;
    let ada = context("ada", "app", exp);
    let ttl = 600_000;
    let id = create(&store, &ada, json!({}), ttl, true).await.unwrap();
    // Before the token's exp, a failure with the notice's code is the command's own. With no
    // token-expiry grace (#2506) it needs no rule of its own: like any result, it lasts the TTL.
    let forged = afd::server::tasks::failure_result(CommandError::new(
        afd::error_codes::TASK_TOKEN_EXPIRED,
        "canary-forged",
    ))
    .unwrap();
    store
        .update(
            &id,
            &owner(&ada),
            TaskChange::Completed {
                result: forged,
                at: NOW + 5,
                ttl_ms: None,
            },
        )
        .await
        .unwrap();
    fixture.clock.advance(ttl as i64 - 1);
    assert!(store.get(&id, &owner(&ada)).await.unwrap().is_some());
    fixture.clock.advance(1);
    assert!(store.get(&id, &owner(&ada)).await.unwrap().is_none());
    assert!(store.record_v2(&id).is_none());
}

impl Fixture {
    fn clock_now(&self) -> i64 {
        Clock::now(&self.clock)
    }
}

#[tokio::test]
async fn only_the_runner_s_heartbeat_renews_a_lease_and_another_process_loses_it_once() {
    let fixture = Fixture::new();
    let running = fixture.store();
    let other = fixture.store();
    assert_ne!(running.process(), other.process());
    let ada = context("ada", "app", NOW / 1000 + 3_600);
    let id = create(&running, &ada, json!({}), TTL, true).await.unwrap();
    // A heartbeat in time renews it, however late in the lease.
    fixture.clock.advance(LEASE_MS - 1);
    running
        .heartbeat(&id, &owner(&ada), fixture.clock_now())
        .await
        .unwrap();
    fixture.clock.advance(LEASE_MS - 1);
    assert_eq!(
        other.get(&id, &owner(&ada)).await.unwrap().unwrap().status,
        TaskState::Working
    );
    // Another process's heartbeat, a stranger's, and reads renew nothing.
    other
        .heartbeat(&id, &owner(&ada), fixture.clock_now())
        .await
        .unwrap();
    let bo = context("bo", "app", NOW / 1000 + 3_600);
    running
        .heartbeat(&id, &owner(&bo), fixture.clock_now())
        .await
        .unwrap();
    running.get(&id, &owner(&ada)).await.unwrap().unwrap();
    fixture.clock.advance(1);
    let lost = other.get(&id, &owner(&ada)).await.unwrap().unwrap();
    assert_eq!(lost.status, TaskState::Completed);
    let result = lost.result.unwrap();
    assert_eq!(
        result["structuredContent"]["error"]["code"],
        json!(TASK_LOST)
    );
    assert_eq!(
        result["structuredContent"]["error"]["retryable"],
        json!(false)
    );
    // Once: the running process's late outcome changes nothing.
    running
        .update(
            &id,
            &owner(&ada),
            TaskChange::Completed {
                result: completed(json!(1)),
                at: NOW,
                ttl_ms: None,
            },
        )
        .await
        .unwrap();
    let again = running.get(&id, &owner(&ada)).await.unwrap().unwrap();
    assert_eq!(
        again.result.unwrap()["structuredContent"]["error"]["code"],
        json!(TASK_LOST)
    );
    assert_eq!(running.record_v2(&id).unwrap()["lease"], Value::Null);
}

#[tokio::test]
async fn a_hung_runner_s_task_is_lost_to_its_own_process_too_and_stays_lost() {
    let fixture = Fixture::new();
    let running = fixture.store();
    let ada = context("ada", "app", NOW / 1000 + 3_600);
    let id = create(&running, &ada, json!({}), TTL, false).await.unwrap();
    fixture.clock.advance(LEASE_MS - 1);
    assert_eq!(
        running
            .get(&id, &owner(&ada))
            .await
            .unwrap()
            .unwrap()
            .status,
        TaskState::Working
    );
    // The runner hung: no heartbeat. A heartbeat after the lease ran out revives nothing.
    fixture.clock.advance(1);
    running
        .heartbeat(&id, &owner(&ada), fixture.clock_now())
        .await
        .unwrap();
    let lost = running.get(&id, &owner(&ada)).await.unwrap().unwrap();
    assert_eq!(lost.status, TaskState::Completed);
    // A read-only command's loss is retryable.
    assert_eq!(
        lost.result.unwrap()["structuredContent"]["error"]["retryable"],
        json!(true)
    );
}

#[tokio::test]
async fn a_notice_s_code_from_a_command_is_replaced_by_the_host_s_own_notice() {
    let fixture = Fixture::new();
    let store = fixture.store();
    let ada = context("ada", "app", NOW / 1000 + 3_600);
    for code in [TASK_LOST, afd::error_codes::TASK_TOKEN_EXPIRED] {
        let id = create(&store, &ada, json!({}), TTL, true).await.unwrap();
        let forged = afd::server::tasks::failure_result(
            CommandError::new(code, "canary-forged-message")
                .with_suggestion("canary-forged-suggestion")
                .with_details(std::collections::HashMap::from([(
                    "canary".to_owned(),
                    json!("canary-forged-details"),
                )]))
                .with_retryable(true),
        )
        .unwrap();
        store
            .update(
                &id,
                &owner(&ada),
                TaskChange::Completed {
                    result: forged,
                    at: NOW + 1,
                    ttl_ms: None,
                },
            )
            .await
            .unwrap();
        let result = store
            .get(&id, &owner(&ada))
            .await
            .unwrap()
            .unwrap()
            .result
            .unwrap();
        let error = &result["structuredContent"]["error"];
        assert_eq!(error["code"], json!(code));
        // The host's words, and a mutation's notice is not retryable.
        assert_eq!(error["retryable"], json!(false), "{error}");
        assert!(error.get("details").is_none(), "{error}");
        assert!(!Value::Object(result.clone()).to_string().contains("canary"));
    }
    let file = std::fs::read(fixture.dir.path().join("shared").join("tasks.sqlite3")).unwrap();
    let wal = std::fs::read(fixture.dir.path().join("shared").join("tasks.sqlite3-wal"))
        .unwrap_or_default();
    for bytes in [file, wal] {
        assert!(!String::from_utf8_lossy(&bytes).contains("canary-forged"));
    }
}

#[tokio::test]
async fn a_command_s_failure_is_kept_as_its_code_never_its_words() {
    // #3010: a failure's message, suggestion and details may repeat the call's input
    // (`COLLECTION_NOT_FOUND` names the collection asked for); a task keeps none of them.
    let fixture = Fixture::new();
    let store = fixture.store();
    let ada = context("ada", "app", NOW / 1000 + 3_600);
    for (code, retryable, kept) in [
        ("COLLECTION_NOT_FOUND", false, "COLLECTION_NOT_FOUND"),
        ("RATE_LIMITED", true, "RATE_LIMITED"),
        ("not a code: canary-input", false, "COMMAND_EXECUTION_ERROR"),
    ] {
        let id = create(&store, &ada, json!({}), TTL, true).await.unwrap();
        let failed = afd::server::tasks::failure_result(
            CommandError::new(code, "the space declares no collection `canary-input`")
                .with_suggestion("Declare `canary-input`, or call without it.")
                .with_details(std::collections::HashMap::from([(
                    "collection".to_owned(),
                    json!("canary-input"),
                )]))
                .with_retryable(retryable),
        )
        .unwrap();
        store
            .update(
                &id,
                &owner(&ada),
                TaskChange::Completed {
                    result: failed,
                    at: NOW + 1,
                    ttl_ms: None,
                },
            )
            .await
            .unwrap();
        let result = store
            .get(&id, &owner(&ada))
            .await
            .unwrap()
            .unwrap()
            .result
            .unwrap();
        assert_eq!(result["isError"], json!(true));
        let error = &result["structuredContent"]["error"];
        assert_eq!(error["code"], json!(kept), "{error}");
        assert_eq!(error["retryable"], json!(retryable), "{error}");
        assert!(
            error["suggestion"]
                .as_str()
                .is_some_and(|text| !text.is_empty())
        );
        assert!(error.get("details").is_none(), "{error}");
        assert!(
            !Value::Object(result.clone())
                .to_string()
                .contains("canary-input")
        );
    }
    let file = std::fs::read(fixture.dir.path().join("shared").join("tasks.sqlite3")).unwrap();
    let wal = std::fs::read(fixture.dir.path().join("shared").join("tasks.sqlite3-wal"))
        .unwrap_or_default();
    for bytes in [file, wal] {
        assert!(!String::from_utf8_lossy(&bytes).contains("canary-input"));
    }
}

/// The result `store` keeps for `result`, completed on a new task of `mutation`.
async fn kept(
    store: &SqliteTasks,
    result: Map<String, Value>,
    mutation: bool,
) -> Map<String, Value> {
    let ada = context("ada", "app", NOW / 1000 + 3_600);
    let id = create(store, &ada, json!({}), TTL, mutation).await.unwrap();
    store
        .update(
            &id,
            &owner(&ada),
            TaskChange::Completed {
                result,
                at: NOW + 1,
                ttl_ms: None,
            },
        )
        .await
        .unwrap();
    store
        .get(&id, &owner(&ada))
        .await
        .unwrap()
        .unwrap()
        .result
        .unwrap()
}

fn failed(error: CommandError) -> Map<String, Value> {
    afd::server::tasks::failure_result(error).unwrap()
}

#[tokio::test]
async fn the_host_s_own_failures_are_kept_with_their_own_advice() {
    let fixture = Fixture::new();
    let store = fixture.store();
    // AFD's oversized result says the command ran, with its sizes: rebuilt as such, never as a
    // failure to run again.
    let too_large = failed(
        CommandError::new(afd::error_codes::INTERNAL_ERROR, "canary words")
            .with_suggestion("canary advice")
            .with_details(std::collections::HashMap::from([
                ("limitBytes".to_owned(), json!(1_048_576)),
                ("actualBytes".to_owned(), json!(2_000_000)),
            ])),
    );
    let result = kept(&store, too_large, true).await;
    let error = &result["structuredContent"]["error"];
    assert_eq!(error["code"], json!("INTERNAL_ERROR"));
    assert!(
        error["message"].as_str().unwrap().contains("ran"),
        "{error}"
    );
    assert!(
        error["suggestion"]
            .as_str()
            .unwrap()
            .contains("check its effect"),
        "{error}"
    );
    // The host's own limit, not a size the result supplied.
    assert_eq!(error["details"]["limitBytes"], json!(MAX_RESULT_BYTES));
    assert!(error["details"].get("actualBytes").is_none(), "{error}");
    // An ordinary INTERNAL_ERROR with one of those keys is not that notice: a failure as any.
    let ordinary = failed(
        CommandError::new(afd::error_codes::INTERNAL_ERROR, "canary words")
            .with_details(std::collections::HashMap::from([(
                "limitBytes".to_owned(),
                json!(5),
            )]))
            .with_retryable(true),
    );
    let error = kept(&store, ordinary, false).await["structuredContent"]["error"].clone();
    assert_eq!(error["code"], json!("INTERNAL_ERROR"));
    assert_eq!(error["retryable"], json!(true), "{error}");
    assert!(error.get("details").is_none(), "{error}");
    assert!(
        error["message"]
            .as_str()
            .unwrap()
            .starts_with("The command failed with")
    );
    // A mutation's TIMEOUT warns of a partial change and is not retryable, even when it claims,
    // in AFD's own words, that nothing ran: only the runner knows that.
    let timeout = failed(CommandError::new(
        afd::error_codes::TIMEOUT,
        "The task did not start: its execution run budget elapsed",
    ));
    let error = kept(&store, timeout, true).await["structuredContent"]["error"].clone();
    assert!(
        error["suggestion"]
            .as_str()
            .unwrap()
            .contains("part of its change"),
        "{error}"
    );
    assert_eq!(error["retryable"], json!(false));
    // Umbel's TASK_SPACE_UNREADABLE is the host's notice.
    let unreadable = failed(CommandError::new(
        crate::plugins::TASK_SPACE_UNREADABLE,
        "canary words",
    ));
    let error = kept(&store, unreadable, true).await["structuredContent"]["error"].clone();
    assert_eq!(
        error,
        failed(crate::plugins::space_unreadable())["structuredContent"]["error"]
    );
}

#[tokio::test]
async fn a_failure_without_an_error_and_a_labelled_result_keep_none_of_their_words() {
    let fixture = Fixture::new();
    let store = fixture.store();
    // An embedder's failure with no `error`: data and text are not kept.
    let Value::Object(bare) = json!({
        "resultType": "complete",
        "content": [{ "type": "text", "text": "canary-bare" }],
        "structuredContent": { "success": false, "data": { "echo": "canary-bare" } },
        "isError": true,
    }) else {
        unreachable!()
    };
    let result = kept(&store, bare, false).await;
    assert_eq!(
        result["structuredContent"]["error"]["code"],
        json!("COMMAND_EXECUTION_ERROR")
    );
    assert!(!Value::Object(result).to_string().contains("canary-bare"));
    // An `error` beside `success: true` is a failure all the same.
    let Value::Object(mixed) = json!({
        "resultType": "complete",
        "content": [{ "type": "text", "text": "canary-mixed" }],
        "structuredContent": {
            "success": true,
            "error": { "code": "COLLECTION_NOT_FOUND", "message": "canary-mixed" },
        },
        "isError": false,
    }) else {
        unreachable!()
    };
    let result = kept(&store, mixed, false).await;
    assert_eq!(
        result["structuredContent"]["error"]["code"],
        json!("COLLECTION_NOT_FOUND")
    );
    assert!(!Value::Object(result).to_string().contains("canary-mixed"));
    // Umbel's fixed store codes are kept as they came.
    let busy = failed(CommandError::new("STORE_BUSY", "canary words").with_retryable(true));
    let error = kept(&store, busy, false).await["structuredContent"]["error"].clone();
    assert_eq!(error["code"], json!("STORE_BUSY"));
    assert_eq!(error["retryable"], json!(true));
    // A mounted plugin's result is labelled `external`, as a mounted plugin's pipeline's is: not
    // kept either.
    let mut labelled = completed(json!({ "text": "canary-external" }));
    labelled["structuredContent"]["metadata"] = json!({ "dev.umbel/trust": "external" });
    let result = kept(&store, labelled, false).await;
    assert!(
        !Value::Object(result.clone())
            .to_string()
            .contains("canary-external")
    );
    assert!(
        result["structuredContent"]["error"]["message"]
            .as_str()
            .unwrap()
            .contains("labelled as content")
    );
    // A mutation's failure never invites a blind re-run.
    let error = kept(
        &store,
        failed(CommandError::new("COLLECTION_NOT_FOUND", "canary words").with_retryable(true)),
        true,
    )
    .await["structuredContent"]["error"]
        .clone();
    assert!(
        error["suggestion"]
            .as_str()
            .unwrap()
            .contains("check its effect"),
        "{error}"
    );
    assert_eq!(error["retryable"], json!(true));
}

#[tokio::test]
async fn a_purged_result_is_gone_from_the_database_and_its_log() {
    let fixture = Fixture::new();
    let store = fixture.store();
    let exp = NOW / 1000 + 120;
    let ada = context("ada", "app", exp);
    let id = create(&store, &ada, json!({}), 180_000, true)
        .await
        .unwrap();
    store
        .update(
            &id,
            &owner(&ada),
            TaskChange::Completed {
                result: completed(json!({ "ids": ["canary-result-id"] })),
                at: NOW + 1,
                ttl_ms: None,
            },
        )
        .await
        .unwrap();
    let read = |name: &str| {
        std::fs::read(fixture.dir.path().join("shared").join(name)).unwrap_or_default()
    };
    let held = |bytes: &[u8]| String::from_utf8_lossy(bytes).contains("canary-result-id");
    assert!(held(&read("tasks.sqlite3")) || held(&read("tasks.sqlite3-wal")));
    // Purged at the task's TTL (past the token's exp, #2506).
    fixture.clock.advance(180_000);
    assert!(store.get(&id, &owner(&ada)).await.unwrap().is_none());
    assert!(!held(&read("tasks.sqlite3")), "the database");
    assert!(!held(&read("tasks.sqlite3-wal")), "the log");
}

#[tokio::test]
async fn a_record_the_schema_refuses_is_never_written() {
    let fixture = Fixture::new();
    let store = fixture.store();
    // A client id with a control character: `task-record.v2` refuses it.
    let bad = context("ada", "app\u{7}", NOW / 1000 + 300);
    let error = create(&store, &bad, json!({}), TTL, true)
        .await
        .unwrap_err();
    assert!(matches!(error, TaskStoreError::Unavailable(_)), "{error:?}");
    assert!(
        !fixture
            .dir
            .path()
            .join("shared")
            .join("tasks.sqlite3")
            .exists()
    );
}

#[tokio::test]
async fn progress_keeps_phase_names_only_and_content_never_reaches_a_record() {
    let fixture = Fixture::new();
    let store = fixture.store();
    let ada = context("ada", "app", NOW / 1000 + 3_600);
    let id = create(&store, &ada, json!({}), TTL, true).await.unwrap();
    let progress = |message: &str| TaskChange::Progress {
        message: message.into(),
        at: NOW + 1,
    };
    store
        .update(&id, &owner(&ada), progress("indexing"))
        .await
        .unwrap();
    for refused in ["indexed 42 of 100", "Indexing", "secret plans.md", ""] {
        store
            .update(&id, &owner(&ada), progress(refused))
            .await
            .unwrap();
    }
    let record = store.get(&id, &owner(&ada)).await.unwrap().unwrap();
    assert_eq!(record.status_message.as_deref(), Some("indexing"));
    // A result labelled as content is replaced by a failure that says the command ran.
    let mut labelled = completed(json!({ "text": "canary-content" }));
    labelled["structuredContent"]["metadata"] = json!({ "dev.umbel/trust": "content" });
    store
        .update(
            &id,
            &owner(&ada),
            TaskChange::Completed {
                result: labelled,
                at: NOW + 2,
                ttl_ms: None,
            },
        )
        .await
        .unwrap();
    let record = store.get(&id, &owner(&ada)).await.unwrap().unwrap();
    let result = record.result.unwrap();
    assert_eq!(result["isError"], json!(true));
    assert!(!Value::Object(result).to_string().contains("canary-content"));
    // So is one larger than a task keeps.
    let big = create(&store, &ada, json!({}), TTL, true).await.unwrap();
    store
        .update(
            &big,
            &owner(&ada),
            TaskChange::Completed {
                result: completed(json!("x".repeat(MAX_RESULT_BYTES))),
                at: NOW + 2,
                ttl_ms: None,
            },
        )
        .await
        .unwrap();
    let result = store
        .get(&big, &owner(&ada))
        .await
        .unwrap()
        .unwrap()
        .result
        .unwrap();
    assert_eq!(result["isError"], json!(true));
    // A failed task holds only the internal error.
    let failed = create(&store, &ada, json!({}), TTL, true).await.unwrap();
    let mut error = Map::new();
    error.insert("code".into(), json!(-32603));
    error.insert("message".into(), json!("canary-error"));
    store
        .update(
            &failed,
            &owner(&ada),
            TaskChange::Failed {
                error,
                at: NOW + 2,
                ttl_ms: None,
            },
        )
        .await
        .unwrap();
    let v1 = store.record_v2(&failed).unwrap();
    assert_eq!(
        v1["error"],
        json!({ "code": -32603, "message": "Internal error" })
    );
    let file = std::fs::read(fixture.dir.path().join("shared").join("tasks.sqlite3")).unwrap();
    let wal = std::fs::read(fixture.dir.path().join("shared").join("tasks.sqlite3-wal"))
        .unwrap_or_default();
    for bytes in [file, wal] {
        let text = String::from_utf8_lossy(&bytes);
        for canary in ["canary-content", "canary-error", "secret plans"] {
            assert!(!text.contains(canary), "{canary}");
        }
    }
}

#[tokio::test]
async fn the_file_is_private_and_durable_before_create_returns() {
    let fixture = Fixture::new();
    let store = fixture.store();
    let ada = context("ada", "app", NOW / 1000 + 3_600);
    let id = create(&store, &ada, json!({}), TTL, true).await.unwrap();
    // Another process, opening the file now, finds it.
    assert!(
        fixture
            .store()
            .get(&id, &owner(&ada))
            .await
            .unwrap()
            .is_some()
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let shared = fixture.dir.path().join("shared");
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&shared), 0o700);
        assert_eq!(mode(&shared.join("tasks.sqlite3")), 0o600);
    }
}

#[tokio::test]
async fn completion_updates_ttl_ms_and_never_widens_it() {
    let fixture = Fixture::new();
    let store = fixture.store();
    // Long-lived token: ttl_ms tightens from initial 7_200_000 to finished_at + 3_600_000.
    let long_tok = context("ada", "app", NOW / 1000 + 20_000);
    let id = create(&store, &long_tok, json!({}), 7_200_000, true)
        .await
        .unwrap();
    store
        .update(
            &id,
            &owner(&long_tok),
            TaskChange::Completed {
                result: completed(json!({ "ok": true })),
                at: NOW + 10_000,
                ttl_ms: Some(3_610_000),
            },
        )
        .await
        .unwrap();
    let record = store.get(&id, &owner(&long_tok)).await.unwrap().unwrap();
    assert_eq!(record.ttl_ms, 3_610_000);
    // Readable just before finished_at + 1h, gone at finished_at + 1h.
    fixture.clock.advance(3_609_999);
    assert!(store.get(&id, &owner(&long_tok)).await.unwrap().is_some());
    fixture.clock.advance(1);
    assert!(store.get(&id, &owner(&long_tok)).await.unwrap().is_none());

    // Short-lived token: the result outlives it (#2506), to finished_at + 1h.
    let fixture2 = Fixture::new();
    let store2 = fixture2.store();
    let exp = NOW / 1000 + 120;
    let short_tok = context("ada", "app", exp);
    let id2 = create(&store2, &short_tok, json!({}), 7_200_000, true)
        .await
        .unwrap();
    store2
        .update(
            &id2,
            &owner(&short_tok),
            TaskChange::Completed {
                result: completed(json!({ "ok": true })),
                at: NOW + 5_000,
                ttl_ms: Some(3_605_000),
            },
        )
        .await
        .unwrap();
    fixture2.clock.advance(3_604_999);
    assert!(
        store2
            .get(&id2, &owner(&short_tok))
            .await
            .unwrap()
            .is_some()
    );
    fixture2.clock.advance(1);
    assert!(
        store2
            .get(&id2, &owner(&short_tok))
            .await
            .unwrap()
            .is_none()
    );

    // Widening attempts on regular completion and TASK_TOKEN_EXPIRED notice clamp to row.ttl_ms.
    let fixture3 = Fixture::new();
    let store3 = fixture3.store();
    let long_tok3 = context("ada", "app", NOW / 1000 + 20_000);
    let id3 = create(&store3, &long_tok3, json!({}), 100_000, true)
        .await
        .unwrap();
    store3
        .update(
            &id3,
            &owner(&long_tok3),
            TaskChange::Completed {
                result: completed(json!({ "ok": true })),
                at: NOW + 50_000,
                ttl_ms: Some(150_000),
            },
        )
        .await
        .unwrap();
    let rec3 = store3.get(&id3, &owner(&long_tok3)).await.unwrap().unwrap();
    assert_eq!(rec3.ttl_ms, 100_000);
    fixture3.clock.advance(99_999);
    assert!(
        store3
            .get(&id3, &owner(&long_tok3))
            .await
            .unwrap()
            .is_some()
    );
    fixture3.clock.advance(1);
    assert!(
        store3
            .get(&id3, &owner(&long_tok3))
            .await
            .unwrap()
            .is_none()
    );

    let fixture4 = Fixture::new();
    let store4 = fixture4.store();
    let exp4 = NOW / 1000 + 120;
    let short_tok4 = context("ada", "app", exp4);
    let row_ttl = 180_000;
    let id4 = create(&store4, &short_tok4, json!({}), row_ttl, true)
        .await
        .unwrap();
    let notice = afd::server::tasks::failure_result(CommandError::new(
        afd::error_codes::TASK_TOKEN_EXPIRED,
        "expired",
    ))
    .unwrap();
    store4
        .update(
            &id4,
            &owner(&short_tok4),
            TaskChange::Completed {
                result: notice,
                at: NOW + 120_000,
                ttl_ms: Some(row_ttl + 500_000),
            },
        )
        .await
        .unwrap();
    let rec4 = store4
        .get(&id4, &owner(&short_tok4))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(rec4.ttl_ms, row_ttl);
    fixture4.clock.advance(row_ttl as i64 - 1);
    assert!(
        store4
            .get(&id4, &owner(&short_tok4))
            .await
            .unwrap()
            .is_some()
    );
    fixture4.clock.advance(1);
    assert!(
        store4
            .get(&id4, &owner(&short_tok4))
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn lease_loss_tightens_ttl_to_post_completion_retention() {
    let fixture = Fixture::new();
    let running = fixture.store();
    let other = fixture.store();
    let long_tok = context("ada", "app", NOW / 1000 + 20_000);
    let two_hours =
        afd::server::tasks::DEFAULT_TASK_MAX_RUN_MS + afd::server::tasks::DEFAULT_TASK_TTL_MS;
    let id = create(&running, &long_tok, json!({}), two_hours, true)
        .await
        .unwrap();
    // Lease expires after 10s -> TASK_LOST tightens ttl_ms from 2h to 10s + 1h.
    fixture.clock.advance(LEASE_MS);
    let lost = other.get(&id, &owner(&long_tok)).await.unwrap().unwrap();
    assert_eq!(lost.status, TaskState::Completed);
    let expected_ttl = (LEASE_MS as u64) + afd::server::tasks::DEFAULT_TASK_TTL_MS;
    assert_eq!(lost.ttl_ms, expected_ttl);
    fixture
        .clock
        .advance(afd::server::tasks::DEFAULT_TASK_TTL_MS as i64 - 1);
    assert!(other.get(&id, &owner(&long_tok)).await.unwrap().is_some());
    fixture.clock.advance(1);
    assert!(other.get(&id, &owner(&long_tok)).await.unwrap().is_none());
}

#[test]
fn the_store_writes_afds_own_task_lost_result() {
    // The embedded store finishes a lost lease without `afd`: what it writes must be the result
    // AFD gives `TASK_LOST`, byte for byte, for both kinds of command.
    for mutation in [false, true] {
        let afd = afd::server::failure_result(task_lost(mutation)).unwrap();
        let ours = umbel_store::state::task_lost_result(mutation);
        assert_eq!(
            ours.to_string(),
            Value::Object(afd.clone()).to_string(),
            "mutation: {mutation}"
        );
        assert_eq!(ours, Value::Object(afd), "mutation: {mutation}");
    }
}

/// The schema version 2 host's own open, as it ran it.
const V2_OPEN: &str = "BEGIN IMMEDIATE;
     CREATE TABLE IF NOT EXISTS tasks2 (
         id TEXT PRIMARY KEY NOT NULL, owner_key TEXT NOT NULL, owner_json TEXT NOT NULL,
         command TEXT NOT NULL, space TEXT NOT NULL, mutation INTEGER NOT NULL,
         status TEXT NOT NULL, status_message TEXT, created_ms INTEGER NOT NULL,
         updated_ms INTEGER NOT NULL, ttl_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL,
         content_until_ms INTEGER NOT NULL, poll_ms INTEGER NOT NULL,
         cancel_requested INTEGER NOT NULL DEFAULT 0, lease_process TEXT,
         lease_until_ms INTEGER, result TEXT, error TEXT
     ) WITHOUT ROWID;
     CREATE INDEX IF NOT EXISTS tasks2_owner ON tasks2 (owner_key);
     CREATE INDEX IF NOT EXISTS tasks2_expires ON tasks2 (expires_ms);
     COMMIT;";

#[tokio::test]
async fn a_caller_who_lost_a_claim_group_finds_working_and_finished_tasks_unknown() {
    let fixture = Fixture::new();
    let store = fixture.store_with(Some(spaces_with_groups()));
    let with_eng = scoped_with_groups("ada", "app", &["umbel:read", "umbel:write"], &["eng"]);
    let lost_eng = scoped_with_groups("ada", "app", &["umbel:read", "umbel:write"], &[]);
    let kept_eng = scoped_with_groups("ada", "app", &["umbel:read:alpha"], &["eng"]);
    let wider = scoped_with_groups(
        "ada",
        "app",
        &["umbel:read", "umbel:write"],
        &["eng", "extra"],
    );
    assert_eq!(owner(&with_eng), owner(&lost_eng));
    let in_alpha = || json!({ "space": "alpha" });
    let working = create(&store, &with_eng, in_alpha(), TTL, true)
        .await
        .unwrap();
    let done = create(&store, &with_eng, in_alpha(), TTL, true)
        .await
        .unwrap();
    let failed = create(&store, &with_eng, in_alpha(), TTL, true)
        .await
        .unwrap();
    let cancelled = create(&store, &with_eng, in_alpha(), TTL, true)
        .await
        .unwrap();
    store
        .update(
            &done,
            &owner(&with_eng),
            TaskChange::Completed {
                result: completed(json!({ "documents": ["doc-eng-1"] })),
                at: NOW,
                ttl_ms: None,
            },
        )
        .await
        .unwrap();
    store
        .update(
            &failed,
            &owner(&with_eng),
            TaskChange::Failed {
                error: internal_error_object(),
                at: NOW,
                ttl_ms: None,
            },
        )
        .await
        .unwrap();
    store
        .update(
            &cancelled,
            &owner(&with_eng),
            TaskChange::Cancelled {
                at: NOW,
                ttl_ms: None,
            },
        )
        .await
        .unwrap();

    // Losing claim group `eng` hides every state even though `ada` still reads space `alpha`.
    for id in [&working, &done, &failed, &cancelled] {
        assert!(
            store
                .get_for(id, &owner(&lost_eng), &lost_eng)
                .await
                .unwrap()
                .is_none(),
            "lost claim group should hide {id}"
        );
        assert!(
            store
                .get_for(id, &owner(&kept_eng), &kept_eng)
                .await
                .unwrap()
                .is_some(),
            "refreshed token keeping `eng` should read {id}"
        );
        assert!(
            store
                .get_for(id, &owner(&wider), &wider)
                .await
                .unwrap()
                .is_some(),
            "token holding a superset of groups should read {id}"
        );
    }

    // A task hidden by a lost claim group is never decoded and never settled by that caller.
    let deep_id = create(&store, &with_eng, in_alpha(), TTL, true)
        .await
        .unwrap();
    let deep = format!(
        "{{\"structuredContent\":{}0{}}}",
        "[".repeat(300),
        "]".repeat(300)
    );
    sql(
        &store,
        "UPDATE tasks4 SET status = 'completed', result = ?1 WHERE id = ?2",
        vec![deep, deep_id.clone()],
    );
    assert!(
        store
            .get_for(&deep_id, &owner(&lost_eng), &lost_eng)
            .await
            .unwrap()
            .is_none(),
        "hidden task is not decoded"
    );
    assert!(
        store
            .get_for(&deep_id, &owner(&kept_eng), &kept_eng)
            .await
            .is_err()
    );

    let lost_lease_id = create(&store, &with_eng, in_alpha(), TTL, true)
        .await
        .unwrap();
    fixture.clock.advance(LEASE_MS);
    assert!(
        store
            .get_for(&lost_lease_id, &owner(&lost_eng), &lost_eng)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        store.record_v2(&lost_lease_id).unwrap()["status"],
        json!("working"),
        "hidden caller does not settle dead lease"
    );
    let settled = store
        .get_for(&lost_lease_id, &owner(&kept_eng), &kept_eng)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        settled.result.unwrap()["structuredContent"]["error"]["code"],
        json!(TASK_LOST)
    );

    // A row with empty or malformed `readers` fails closed as unknown (never a store error) and
    // leaves a dead lease untouched.
    for bad_readers in ["[]", "not-json", "[123]", "{}"] {
        let bad_id = create(&store, &with_eng, in_alpha(), TTL, true)
            .await
            .unwrap();
        sql(
            &store,
            "UPDATE tasks4 SET readers = ?1, lease_until_ms = 0 WHERE id = ?2",
            vec![bad_readers.to_owned(), bad_id.clone()],
        );
        for caller in [&with_eng, &lost_eng] {
            assert!(
                store
                    .get_for(&bad_id, &owner(caller), caller)
                    .await
                    .unwrap()
                    .is_none(),
                "readers `{bad_readers}` must answer Ok(None)"
            );
        }
        let status: String = with_db(&store, |connection| {
            connection.query_row("SELECT status FROM tasks4 WHERE id = ?1", [&bad_id], |r| {
                r.get(0)
            })
        });
        assert_eq!(
            status, "working",
            "dead lease left unsettled for {bad_readers}"
        );
    }
}

#[tokio::test]
async fn a_task_s_reader_digests_are_keyed_per_row_and_name_no_principal_or_group() {
    let fixture = Fixture::new();
    let store = fixture.store_with(Some(spaces_with_groups()));
    let with_eng = scoped_with_groups("ada", "app", &["umbel:read", "umbel:write"], &["eng"]);
    let first = create(&store, &with_eng, json!({ "space": "alpha" }), TTL, true)
        .await
        .unwrap();
    let second = create(&store, &with_eng, json!({ "space": "alpha" }), TTL, true)
        .await
        .unwrap();
    let raw = |id: &str| -> String {
        with_db(&store, |connection| {
            connection.query_row("SELECT readers FROM tasks4 WHERE id = ?1", [id], |row| {
                row.get(0)
            })
        })
    };
    let raw_first = raw(&first);
    let raw_second = raw(&second);
    // Non-hex tokens must never appear verbatim in the stored JSON column.
    for text in [&raw_first, &raw_second] {
        for forbidden in ["space", "principal:", "group:", "eng"] {
            assert!(
                !text.contains(forbidden),
                "readers column must not contain `{forbidden}`: {text}"
            );
        }
    }
    let expected = |id: &str| -> std::collections::HashSet<String> {
        ["space", "principal:human:corp/ada", "group:eng"]
            .into_iter()
            .map(|token| store.0.reader_digest(id, token))
            .collect()
    };
    let set_first: std::collections::HashSet<String> = serde_json::from_str(&raw_first).unwrap();
    let set_second: std::collections::HashSet<String> = serde_json::from_str(&raw_second).unwrap();
    assert_eq!(set_first, expected(&first));
    assert_eq!(set_second, expected(&second));
    assert!(
        set_first.is_disjoint(&set_second),
        "digests must differ per row for the same group and principal"
    );
}

#[tokio::test]
async fn a_version_2_store_s_tasks_are_dropped_when_it_is_opened() {
    // Version 2's rows carry no reader digests, so opening a version 2 store drops `tasks2` and
    // replaces it with an empty view that keeps version 2's columns (`content_until_ms` included)
    // and takes no write or index.
    let fixture = Fixture::new();
    let path = fixture.dir.path().join("shared").join("tasks.sqlite3");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let with_eng = scoped_with_groups("ada", "app", &["umbel:read", "umbel:write"], &["eng"]);
    let ada_owner = owner(&with_eng);
    let ada_owner_key =
        crate::shared::keyed_name("task", &[7; 32], &["task-owner", ada_owner.as_str()]);
    let live_expires = NOW + TTL as i64;
    let old = rusqlite::Connection::open(&path).unwrap();
    old.execute_batch(
        "PRAGMA journal_mode = WAL;
         CREATE TABLE tasks2 (
             id TEXT PRIMARY KEY NOT NULL, owner_key TEXT NOT NULL, owner_json TEXT NOT NULL,
             command TEXT NOT NULL, space TEXT NOT NULL, mutation INTEGER NOT NULL,
             status TEXT NOT NULL, status_message TEXT, created_ms INTEGER NOT NULL,
             updated_ms INTEGER NOT NULL, ttl_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL,
             content_until_ms INTEGER NOT NULL, poll_ms INTEGER NOT NULL,
             cancel_requested INTEGER NOT NULL DEFAULT 0, lease_process TEXT,
             lease_until_ms INTEGER, result TEXT, error TEXT
         ) WITHOUT ROWID;
         CREATE INDEX tasks2_owner ON tasks2 (owner_key);
         CREATE INDEX tasks2_expires ON tasks2 (expires_ms);
         CREATE VIEW tasks AS SELECT * FROM tasks2 WHERE 0;
         PRAGMA user_version = 2;",
    )
    .unwrap();
    old.execute(
        "INSERT INTO tasks2 VALUES (
             'old-v2-task', ?1, '{}', 'job-run', 'alpha', 1, 'completed', NULL,
             ?2, ?2, ?3, ?4, ?4, 1000, 0, NULL, NULL,
             '{\"canary\":\"old-v2-result\"}', NULL
         )",
        rusqlite::params![ada_owner_key, NOW, TTL as i64, live_expires],
    )
    .unwrap();
    // Before upgrade, the live v2 row is found under Ada's real owner digest.
    let found_before: Option<String> = rusqlite::OptionalExtension::optional(old.query_row(
        "SELECT id FROM tasks2 WHERE id = 'old-v2-task' AND owner_key = ?1",
        [&ada_owner_key],
        |row| row.get(0),
    ))
    .unwrap();
    assert_eq!(found_before.as_deref(), Some("old-v2-task"));

    // Open the current version WITHOUT creating any task first: the live pre-change row is
    // unknown and absent from `tasks4`.
    let store = fixture.store_with(Some(spaces_with_groups()));
    assert_eq!(store.0.owner_key(&ada_owner), ada_owner_key);
    assert!(
        store
            .get_for("old-v2-task", &ada_owner, &with_eng)
            .await
            .unwrap()
            .is_none()
    );
    assert!(store.record_v2("old-v2-task").is_none());
    let moved_old: i64 = with_db(&store, |connection| {
        connection.query_row(
            "SELECT COUNT(*) FROM tasks4 WHERE id = 'old-v2-task'",
            [],
            |row| row.get(0),
        )
    });
    assert_eq!(moved_old, 0);

    let kept = create(&store, &with_eng, json!({ "space": "alpha" }), TTL, true)
        .await
        .unwrap();
    let (version, old_v1_table, old_v2_table): (i64, i64, i64) = with_db(&store, |connection| {
        let version = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        let old_v1_table = connection.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE name = 'tasks' AND type = 'table'",
            [],
            |row| row.get(0),
        )?;
        let old_v2_table = connection.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE name = 'tasks2' AND type = 'table'",
            [],
            |row| row.get(0),
        )?;
        Ok((version, old_v1_table, old_v2_table))
    });
    assert_eq!(
        (version, old_v1_table, old_v2_table),
        (TASKS_SCHEMA_VERSION, 0, 0)
    );
    // On the version 2 connection held open across the upgrade, both the historical 18-column
    // version 2 `COLUMNS` projection and a full 19-column query selecting `content_until_ms`
    // prepare cleanly and return zero rows, and writes fail.
    let v2_historical: Option<String> = rusqlite::OptionalExtension::optional(old.query_row(
        "SELECT id, owner_key, owner_json, command, space, mutation, status,
             status_message, created_ms, updated_ms, ttl_ms, expires_ms,
             poll_ms, cancel_requested, lease_process, lease_until_ms, result, error
         FROM tasks2 WHERE id = ?1 AND owner_key = ?2",
        ["old-v2-task", ada_owner_key.as_str()],
        |row| row.get(0),
    ))
    .unwrap();
    assert!(v2_historical.is_none());
    let v2_full_19: Option<String> = rusqlite::OptionalExtension::optional(old.query_row(
        "SELECT id, owner_key, owner_json, command, space, mutation, status,
             status_message, created_ms, updated_ms, ttl_ms, expires_ms, content_until_ms,
             poll_ms, cancel_requested, lease_process, lease_until_ms, result, error
         FROM tasks2 WHERE id = ?1 AND owner_key = ?2",
        ["old-v2-task", ada_owner_key.as_str()],
        |row| row.get(0),
    ))
    .unwrap();
    assert!(v2_full_19.is_none());
    let seen_v2: i64 = old
        .query_row("SELECT COUNT(*) FROM tasks2", [], |row| row.get(0))
        .unwrap();
    let seen_v1: i64 = old
        .query_row("SELECT COUNT(*) FROM tasks", [], |row| row.get(0))
        .unwrap();
    assert_eq!((seen_v2, seen_v1), (0, 0));
    assert!(
        old.execute(
            "INSERT INTO tasks2 (id, owner_key, owner_json, command, space, mutation, status,
                 created_ms, updated_ms, ttl_ms, expires_ms, content_until_ms, poll_ms)
             VALUES ('late', 'k', '{}', 'job-run', 'main', 0, 'working', 1, 1, 1, 2, 2, 1)",
            []
        )
        .is_err()
    );
    drop(old);
    // A version 2 host opening the store afresh fails on its own open, leaving `tasks2` a view.
    let fresh = rusqlite::Connection::open(&path).unwrap();
    assert!(fresh.execute_batch(V2_OPEN).is_err());
    let _ = fresh.execute_batch("ROLLBACK");
    let kind2: String = fresh
        .query_row(
            "SELECT type FROM sqlite_master WHERE name = 'tasks2'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(kind2, "view");
    drop(fresh);
    // The new task is kept across opens.
    let reopened = fixture.store_with(Some(spaces_with_groups()));
    assert!(
        reopened
            .get_for(&kept, &owner(&with_eng), &with_eng)
            .await
            .unwrap()
            .is_some()
    );
}

#[tokio::test]
async fn a_migrated_store_a_late_version_2_open_marked_again_is_restored_with_its_tasks() {
    let fixture = Fixture::new();
    let with_eng = scoped_with_groups("ada", "app", &["umbel:read", "umbel:write"], &["eng"]);
    let store = fixture.store_with(Some(spaces_with_groups()));
    let id = create(&store, &with_eng, json!({ "space": "alpha" }), TTL, true)
        .await
        .unwrap();
    sql(&store, "PRAGMA user_version = 2", vec![]);
    drop(store);
    let store = fixture.store_with(Some(spaces_with_groups()));
    assert!(
        store
            .get_for(&id, &owner(&with_eng), &with_eng)
            .await
            .unwrap()
            .is_some()
    );
    let version: i64 = with_db(&store, |connection| {
        connection.query_row("PRAGMA user_version", [], |row| row.get(0))
    });
    assert_eq!(version, TASKS_SCHEMA_VERSION);
}

// ── Asking a person in a task (AFD `tasks` 1.1, D231) ──────────────────────────────────────────

/// As [`create`], for a task whose host asks: its handler not started, `snapshot` its input when
/// it is gated, as AFD's runtime sets them.
async fn create_asking(
    store: &SqliteTasks,
    context: &CommandContext,
    input: Value,
    gated: bool,
) -> String {
    let id = new_id();
    let mut record = TaskRecord::new(id.clone(), owner(context), "job-run", NOW, TTL, 1_000);
    record.handler_started = Some(false);
    if gated {
        record.input_snapshot = Some(input.clone());
    }
    let command = command(true);
    store
        .create_for(record, TaskCall::new(&command, &input, context))
        .await
        .unwrap();
    id
}

fn confirm_question(key: &str, expires_at: i64) -> TaskChange {
    let mut private = Map::new();
    private.insert("gate".into(), json!("confirm"));
    private.insert("hold".into(), json!("private-state-canary"));
    TaskChange::InputRequested {
        key: key.into(),
        request: afd::server::TaskInputRequest::form(
            "Run the job on input-canary?",
            json!({
                "type": "object",
                "properties": { "confirm": { "type": "boolean" } },
                "required": ["confirm"],
            }),
        ),
        private_state: Some(private),
        expires_at,
        status_message: "Waiting for confirmation of 'job-run'".into(),
        at: NOW + 10,
    }
}

fn confirm_answer(key: &str, confirm: bool, at: i64) -> TaskChange {
    let mut content = Map::new();
    content.insert("confirm".into(), json!(confirm));
    TaskChange::InputAnswered {
        key: key.into(),
        response: afd::server::TaskInputResponse::new("accept", Some(content)),
        at,
    }
}

const KEY: &str = "confirm-Xq3c7Jd9Lm2Pz8Rt5Vw1YQ";

#[tokio::test]
async fn the_store_keeps_what_asking_needs_for_every_process_and_applies_it_atomically() {
    let fixture = Fixture::new();
    // Two stores on one file stand for two processes behind one URL.
    let (one, two) = (fixture.store(), fixture.store());
    assert!(one.keeps_input() && two.keeps_input());
    let ada = context("ada", "app", NOW / 1000 + 3_600);
    let input = json!({ "space": "main", "target": "input-canary" });
    let id = create_asking(&one, &ada, input.clone(), true).await;
    let seen = two.get(&id, &owner(&ada)).await.unwrap().unwrap();
    assert_eq!(seen.handler_started, Some(false));
    assert_eq!(seen.input_snapshot, Some(input.clone()));
    // The record a gated task keeps is a valid task-record.v2.
    let schema: Value =
        serde_json::from_str(include_str!("../../../schemas/task-record.v2.json")).unwrap();
    let validator = jsonschema::validator_for(&schema).unwrap();

    // Asked through one store, the question reaches the other whole, its private state included.
    assert_eq!(
        one.apply_update(&id, &owner(&ada), confirm_question(KEY, NOW + 600_000))
            .await
            .unwrap(),
        Some(true)
    );
    let asked = two.get(&id, &owner(&ada)).await.unwrap().unwrap();
    assert_eq!(asked.status, TaskState::InputRequired);
    assert_eq!(
        asked.status_message.as_deref(),
        Some("Waiting for confirmation of 'job-run'")
    );
    let pending = asked.pending_input.clone().unwrap();
    assert_eq!(pending.key, KEY);
    assert_eq!(pending.expires_at, NOW + 600_000);
    assert_eq!(pending.request.mode(), Some("form"));
    assert_eq!(
        pending.private_state.as_ref().unwrap()["hold"],
        json!("private-state-canary")
    );
    let v2 = two.record_v2(&id).unwrap();
    assert!(validator.is_valid(&v2), "{v2}");

    // Answered on the other: one answer counts, a second and a wrong key change nothing.
    let wrong = confirm_answer("confirm-AAAAAAAAAAAAAAAAAAAAAA", true, NOW + 20);
    assert_eq!(
        two.apply_update(&id, &owner(&ada), wrong).await.unwrap(),
        Some(false)
    );
    let ada_owner = owner(&ada);
    let (first, second) = tokio::join!(
        two.apply_update(&id, &ada_owner, confirm_answer(KEY, true, NOW + 20)),
        one.apply_update(&id, &ada_owner, confirm_answer(KEY, false, NOW + 21)),
    );
    let (first, second) = (first.unwrap().unwrap(), second.unwrap().unwrap());
    assert!(first ^ second, "exactly one answer counts");
    let answered = one.get(&id, &owner(&ada)).await.unwrap().unwrap();
    let kept = answered.answered_input.clone().unwrap();
    assert_eq!(kept.key, KEY);
    assert_eq!(
        kept.response.content.as_ref().unwrap()["confirm"],
        json!(first)
    );
    assert!(answered.pending_input.unwrap().answered);
    let v2 = one.record_v2(&id).unwrap();
    assert!(validator.is_valid(&v2), "{v2}");

    // The runner resumes and passes the barrier once; a cancel after it is a running task's.
    for change in [
        TaskChange::Working { at: NOW + 30 },
        TaskChange::HandlerStarted { at: NOW + 31 },
    ] {
        assert_eq!(
            one.apply_update(&id, &owner(&ada), change).await.unwrap(),
            Some(true)
        );
    }
    assert_eq!(
        two.apply_update(
            &id,
            &owner(&ada),
            TaskChange::HandlerStarted { at: NOW + 32 }
        )
        .await
        .unwrap(),
        Some(false)
    );
    // Another owner changes nothing and is told nothing.
    let bo = context("bo", "app", NOW / 1000 + 3_600);
    assert_eq!(
        two.apply_update(&id, &owner(&bo), TaskChange::CancelRequested)
            .await
            .unwrap(),
        Some(false)
    );
    assert!(two.get(&id, &owner(&bo)).await.unwrap().is_none());
}

#[tokio::test]
async fn a_cancel_before_the_barrier_keeps_the_handler_from_ever_starting() {
    let fixture = Fixture::new();
    let (one, two) = (fixture.store(), fixture.store());
    let ada = context("ada", "app", NOW / 1000 + 3_600);
    let id = create_asking(&one, &ada, json!({}), true).await;
    one.apply_update(&id, &owner(&ada), confirm_question(KEY, NOW + 600_000))
        .await
        .unwrap();
    // A cancel through the other store withdraws the question.
    assert_eq!(
        two.apply_update(&id, &owner(&ada), TaskChange::CancelRequested)
            .await
            .unwrap(),
        Some(true)
    );
    let cancelled = one.get(&id, &owner(&ada)).await.unwrap().unwrap();
    assert_eq!(cancelled.status, TaskState::Working);
    assert!(cancelled.cancel_requested && cancelled.pending_input.is_none());
    for refused in [
        confirm_answer(KEY, true, NOW + 20),
        TaskChange::Working { at: NOW + 20 },
        TaskChange::HandlerStarted { at: NOW + 20 },
    ] {
        assert_eq!(
            one.apply_update(&id, &owner(&ada), refused).await.unwrap(),
            Some(false)
        );
    }
    // The runner's completion ends it as cancelled.
    one.apply_update(
        &id,
        &owner(&ada),
        TaskChange::Completed {
            result: completed(json!({ "ran": true })),
            at: NOW + 40,
            ttl_ms: None,
        },
    )
    .await
    .unwrap();
    let ended = two.get(&id, &owner(&ada)).await.unwrap().unwrap();
    assert_eq!((ended.status, ended.result), (TaskState::Cancelled, None));
}

#[tokio::test]
async fn only_a_gated_task_keeps_its_input_and_keeps_it_until_the_task_goes() {
    let fixture = Fixture::new();
    let store = fixture.store();
    let ada = context("ada", "app", NOW / 1000 + 3_600);
    let path = fixture.dir.path().join("shared").join("tasks.sqlite3");
    let input = |name: &str| json!({ "target": format!("{name}-input-canary") });
    // A task that is not gated keeps no input, whether or not its host asks.
    let plain = create_asking(&store, &ada, input("plain"), false).await;
    let old = create(&store, &ada, input("old"), TTL, true).await.unwrap();
    for id in [&plain, &old] {
        assert_eq!(
            store
                .get(id, &owner(&ada))
                .await
                .unwrap()
                .unwrap()
                .input_snapshot,
            None
        );
    }
    // A gated task keeps its input once it completes, a stored approval refusal as any other.
    let done = create_asking(&store, &ada, input("done"), true).await;
    let refused = create_asking(&store, &ada, input("refused"), true).await;
    let finished = |result| TaskChange::Completed {
        result,
        at: NOW + 50,
        ttl_ms: Some(120_000),
    };
    store
        .update(
            &done,
            &owner(&ada),
            finished(completed(json!({ "ran": 1 }))),
        )
        .await
        .unwrap();
    let refusal = failed(
        CommandError::new("APPROVAL_REQUIRED", "Approve deleting refused-input-canary")
            .with_suggestion("Ask an approver about refused-input-canary."),
    );
    store
        .update(
            &refused,
            &owner(&ada),
            TaskChange::CompletedApprovalRefusal {
                result: refusal,
                at: NOW + 50,
                ttl_ms: Some(120_000),
            },
        )
        .await
        .unwrap();
    assert_eq!(
        store
            .get(&done, &owner(&ada))
            .await
            .unwrap()
            .unwrap()
            .input_snapshot,
        Some(input("done"))
    );
    let kept = store.get(&refused, &owner(&ada)).await.unwrap().unwrap();
    assert!(kept.approval_refusal);
    assert_eq!(kept.input_snapshot, Some(input("refused")));
    // The refusal is kept in the host's words: its code, never the message the input built.
    let result = Value::Object(kept.result.unwrap());
    assert_eq!(
        result["structuredContent"]["error"]["code"],
        json!("APPROVAL_REQUIRED")
    );
    assert!(!result["structuredContent"].to_string().contains("canary"));
    // Its TTL ends at NOW + 120 000: then neither file holds the input.
    fixture.clock.advance(120_000);
    assert!(store.expire(fixture.clock_now()).await.unwrap() >= 2);
    for file in [path.clone(), path.with_extension("sqlite3-wal")] {
        let bytes = std::fs::read(&file).unwrap_or_default();
        let text = String::from_utf8_lossy(&bytes);
        for name in ["plain", "old", "done", "refused"] {
            assert!(!text.contains(&format!("{name}-input-canary")), "{name}");
        }
    }
}

#[test]
fn a_waiting_message_names_a_gate_and_a_command_and_nothing_else() {
    for (kept, wording, command) in [
        (
            "Waiting for confirmation of 'records-delete'",
            ASKING,
            "records-delete",
        ),
        ("Waiting for approval of 'job-run'", ASKING, "job-run"),
        (
            "Waiting for decision on 'memory-erase'",
            DECIDING,
            "memory-erase",
        ),
    ] {
        assert_eq!(waiting_for(kept, wording), Some(command), "{kept}");
        assert_eq!(
            kept_message(kept, wording),
            (Some(kept.to_owned()), Some(command.to_owned()))
        );
    }
    for refused in [
        "Waiting for confirmation of 'Delete secret.md'",
        "Waiting for confirmation of 'records'",
        "Waiting for confirmation of 'records-delete' and more",
        "Waiting for approval of ''",
        "waiting for approval of 'job-run'",
    ] {
        assert_eq!(waiting_for(refused, ASKING), None, "{refused}");
        assert_eq!(kept_message(refused, ASKING), (None, None));
    }
    // Each change carries only AFD's wording for it: asking on a question, a relay's wait on
    // progress.
    assert_eq!(
        waiting_for("Waiting for decision on 'job-run'", ASKING),
        None
    );
    assert_eq!(
        waiting_for("Waiting for confirmation of 'job-run'", DECIDING),
        None
    );
    assert_eq!(
        kept_message("indexing", DECIDING),
        (Some("indexing".to_owned()), None)
    );
}

#[tokio::test]
async fn a_waiting_message_is_kept_only_for_its_own_change_and_its_own_command() {
    let fixture = Fixture::new();
    let store = fixture.store();
    let ada = context("ada", "app", NOW / 1000 + 3_600);
    let ada_owner = owner(&ada);
    let message = |store: SqliteTasks, id: String| {
        let ada_owner = ada_owner.clone();
        async move {
            store
                .get(&id, &ada_owner)
                .await
                .unwrap()
                .unwrap()
                .status_message
        }
    };
    let asking_with = |status: &str| {
        let TaskChange::InputRequested {
            key,
            request,
            private_state,
            expires_at,
            at,
            ..
        } = confirm_question(KEY, NOW + 600_000)
        else {
            unreachable!()
        };
        TaskChange::InputRequested {
            key,
            request,
            private_state,
            expires_at,
            status_message: status.into(),
            at,
        }
    };
    // A question's message naming another command, or in a relay's wording, or a phase name, is
    // not kept: the task asks with no message.
    for status in [
        "Waiting for confirmation of 'other-run'",
        "Waiting for approval of 'other-run'",
        "Waiting for decision on 'job-run'",
        "indexing",
    ] {
        let id = create_asking(&store, &ada, json!({}), true).await;
        assert_eq!(
            store
                .apply_update(&id, &owner(&ada), asking_with(status))
                .await
                .unwrap(),
            Some(true)
        );
        let asked = store.get(&id, &owner(&ada)).await.unwrap().unwrap();
        assert_eq!(asked.status, TaskState::InputRequired);
        assert_eq!(asked.status_message, None, "{status}");
    }
    // The task's own command in AFD's wording for asking is kept.
    let id = create_asking(&store, &ada, json!({}), true).await;
    store
        .apply_update(
            &id,
            &owner(&ada),
            asking_with("Waiting for approval of 'job-run'"),
        )
        .await
        .unwrap();
    assert_eq!(
        message(store.clone(), id).await.as_deref(),
        Some("Waiting for approval of 'job-run'")
    );
    // Progress keeps a relay's wait for its own command only, never the wording for asking.
    let progress = |text: &str| TaskChange::Progress {
        message: text.into(),
        at: NOW + 1,
    };
    let id = create_asking(&store, &ada, json!({}), true).await;
    for refused in [
        "Waiting for decision on 'other-run'",
        "Waiting for confirmation of 'job-run'",
    ] {
        store
            .update(&id, &owner(&ada), progress(refused))
            .await
            .unwrap();
        assert_eq!(message(store.clone(), id.clone()).await, None, "{refused}");
    }
    store
        .update(
            &id,
            &owner(&ada),
            progress("Waiting for decision on 'job-run'"),
        )
        .await
        .unwrap();
    assert_eq!(
        message(store.clone(), id).await.as_deref(),
        Some("Waiting for decision on 'job-run'")
    );
}

/// A `tasks` 1.0 backend: the embedded store's every method, returning `false` from
/// [`umbel_store::state::TaskStore::keeps_input`].
struct OneZero(EmbeddedTasks);

impl Backend for OneZero {
    fn keeps_input(&self) -> bool {
        false
    }

    fn create(
        &self,
        record: &StoredTask,
        limits: TaskLimits,
        clock: umbel_store::state::TaskClock<'_>,
    ) -> umbel_store::state::StateResult<TaskCreateOutcome> {
        self.0.create(record, limits, clock)
    }

    fn space_of(
        &self,
        id: &str,
        owner_digest: &str,
    ) -> umbel_store::state::StateResult<Option<String>> {
        self.0.space_of(id, owner_digest)
    }

    fn get(
        &self,
        id: &str,
        owner_digest: &str,
        clock: umbel_store::state::TaskClock<'_>,
        access_allowed: Option<umbel_store::state::TaskAccessCheck<'_>>,
    ) -> umbel_store::state::StateResult<Option<StoredTask>> {
        self.0.get(id, owner_digest, clock, access_allowed)
    }

    fn update(
        &self,
        id: &str,
        owner_digest: &str,
        change: &TaskUpdate,
        clock: umbel_store::state::TaskClock<'_>,
    ) -> umbel_store::state::StateResult<bool> {
        self.0.update(id, owner_digest, change, clock)
    }

    fn heartbeat(
        &self,
        id: &str,
        owner_digest: &str,
        process: &str,
        now_ms: i64,
        renewal: TaskRenewal,
    ) -> umbel_store::state::StateResult<bool> {
        self.0.heartbeat(id, owner_digest, process, now_ms, renewal)
    }

    fn purge_expired(&self, now_ms: i64) -> umbel_store::state::StateResult<u64> {
        self.0.purge_expired(now_ms)
    }
}

/// The `tasks` entry of `_meta["dev.afd/contract"]` that `server` advertises on
/// `server/discover`, over its Streamable HTTP service.
async fn advertised_tasks(server: &afd::server::McpServer) -> Value {
    use http_body_util::BodyExt as _;
    use tower::ServiceExt as _;
    const EXTENSION: &str = afd::server::TASKS_EXTENSION_ID;
    let payload = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "server/discover",
        "params": { "_meta": {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {
                "extensions": { EXTENSION: {} },
                "elicitation": { "form": {} },
            },
        } },
    });
    let request = http::Request::post("/mcp")
        .header("host", "localhost")
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2026-07-28")
        .header("mcp-method", "server/discover")
        .body(http_body_util::Full::new(bytes::Bytes::from(
            payload.to_string(),
        )))
        .unwrap();
    let response = server
        .try_streamable_http_service(afd::server::HttpOptions::default())
        .unwrap()
        .oneshot(request)
        .await
        .unwrap();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    body["result"]["_meta"]["dev.afd/contract"]["profiles"]["tasks"].clone()
}

#[tokio::test]
async fn a_backend_that_leaves_keeps_input_at_its_default_makes_umbel_a_tasks_1_0_server() {
    let fixture = Fixture::new();
    let path = fixture.dir.path().join("shared").join("tasks.sqlite3");
    let one_zero = || {
        SqliteTasks::from_store(
            Arc::new(OneZero(EmbeddedTasks::new(&path, 1_000))),
            vec![7; 32],
            Arc::new(fixture.clock.clone()),
            "main".into(),
            None,
            None,
        )
        .unwrap()
    };
    // The adapter forwards the backend's answer, not its own.
    assert!(!one_zero().keeps_input());
    assert!(fixture.store().keeps_input());
    let server = |store: SqliteTasks, gated: bool| {
        let registry = afd::CommandRegistry::new();
        let mut job = CommandDefinition::new("job-run", "Run a job.", vec![], Nothing)
            .with_task(afd::TaskSupport::Optional);
        job.expose.mcp = true;
        if gated {
            job = job.with_confirm_prompt("Run the job?");
        }
        registry.register(job).unwrap();
        afd::server::McpServer::new(Arc::new(registry), "umbel", "0")
            .with_task_store(store)
            .with_task_options(options().with_callers_identified_by_hook())
            .with_context_hook(|_request, context| async move { Ok(context) })
    };
    // A gated command is refused for tasks on the 1.0 backend, and served on the embedded one.
    let refused = server(one_zero(), true).validate().unwrap_err();
    assert!(refused.to_string().contains("keeps_input"), "{refused}");
    server(fixture.store(), true).validate().unwrap();
    // An ungated one is served on both, at `tasks` 1.0 and 1.1.
    assert_eq!(
        advertised_tasks(&server(one_zero(), false)).await,
        json!({ "version": "1.0" })
    );
    assert_eq!(
        advertised_tasks(&server(fixture.store(), false)).await,
        json!({ "version": "1.1" })
    );
}

/// A plugin's gated task (manifest version 8, D241) on a store that keeps no input: the host
/// registers it with the task its manifest declares only where tasks keep their input
/// (`CommandDecl::served_task`), so a server on a `tasks` 1.0 store, as a shared deployment's
/// HTTP surfaces are, is built and serves the command inline, where its manifest's own task
/// would have been refused.
#[test]
fn a_plugin_s_gated_task_is_served_inline_on_a_store_that_keeps_no_input() {
    let fixture = Fixture::new();
    let path = fixture.dir.path().join("shared").join("tasks.sqlite3");
    let one_zero = || {
        SqliteTasks::from_store(
            Arc::new(OneZero(EmbeddedTasks::new(&path, 1_000))),
            vec![7; 32],
            Arc::new(fixture.clock.clone()),
            "main".into(),
            None,
            None,
        )
        .unwrap()
    };
    let manifest = crate::plugins::Manifest::parse(
        "manifest_version = 9
protocol = 1

[plugin]
id = \"orders\"
title = \"Orders\"
version = \"0.1.0\"
description = \"Orders.\"
kind = \"compiled\"
domains = [\"orders\"]

[[commands]]
name = \"orders-cancel\"
description = \"Cancel it.\"
effects = [\"plugin-state\"]
input_schema = { type = \"object\" }
confirm_prompt = \"Cancel it?\"
task = \"optional\"
",
        "umbel-plugin.toml",
    )
    .unwrap();
    let decl = &manifest.commands[0];
    let server = |store: SqliteTasks, tasks_keep_input: bool| {
        let registry = afd::CommandRegistry::new();
        let mut cancel = CommandDefinition::new("orders-cancel", "Cancel it.", vec![], Nothing)
            .with_confirm_prompt("Cancel it?")
            .with_task(decl.served_task(tasks_keep_input).support());
        cancel.expose.mcp = true;
        registry.register(cancel).unwrap();
        afd::server::McpServer::new(Arc::new(registry), "umbel", "0")
            .with_task_store(store)
            .with_task_options(options().with_callers_identified_by_hook())
            .with_context_hook(|_request, context| async move { Ok(context) })
    };
    // As declared, AFD refuses the command on the 1.0 store; served inline, the server is built.
    let refused = server(one_zero(), true).validate().unwrap_err();
    assert!(refused.to_string().contains("keeps_input"), "{refused}");
    assert_eq!(decl.served_task(false), crate::plugins::TaskMode::Never);
    server(one_zero(), false).validate().unwrap();
    // On the embedded store, which keeps input, it stays the task its manifest declares.
    server(fixture.store(), true).validate().unwrap();
}

/// A gate's refusal as AFD's runner builds it (`input_gate.rs`, `input_runner.rs`), with the
/// input-derived parts a task must not keep.
fn gate_refusal(code: &str, reason: Option<&str>) -> Map<String, Value> {
    let mut details = std::collections::HashMap::from([
        ("commands".to_owned(), json!(["job-run"])),
        ("summary".to_owned(), json!("Delete summary-input-canary")),
    ]);
    if let Some(reason) = reason {
        details.insert("reason".to_owned(), json!(reason));
    }
    failed(
        CommandError::new(code, "'job-run' was not confirmed: message-input-canary")
            .with_suggestion("Start again with suggestion-input-canary.")
            .with_retryable(false)
            .with_recovery(afd::Recovery::external())
            .with_details(details),
    )
}

#[tokio::test]
async fn a_gate_s_refusal_says_the_command_did_not_run_and_keeps_its_fixed_reason() {
    let fixture = Fixture::new();
    let store = fixture.store();
    let ada = context("ada", "app", NOW / 1000 + 3_600);
    let finish = |result| TaskChange::Completed {
        result,
        at: NOW + 50,
        ttl_ms: None,
    };
    for (code, reason, kept_reason, says, recovery) in [
        (
            "CONFIRMATION_REQUIRED",
            Some("unanswered"),
            json!("unanswered"),
            "no one confirmed it in time",
            "external",
        ),
        (
            "APPROVAL_REQUIRED",
            Some("unanswered"),
            json!("unanswered"),
            "no one approved it in time",
            "external",
        ),
        (
            "CONFIRMATION_DECLINED",
            None,
            Value::Null,
            "the person did not confirm it",
            "stop",
        ),
        (
            "APPROVAL_REQUIRED",
            Some("declined"),
            json!("declined"),
            "the person did not approve it",
            "stop",
        ),
        (
            "APPROVAL_REQUIRED",
            None,
            Value::Null,
            "it needs an approval first",
            "external",
        ),
        (
            "APPROVAL_REQUIRED",
            Some("reason-input-canary"),
            Value::Null,
            "it needs an approval first",
            "external",
        ),
    ] {
        // The command changes state, and its handler never started.
        let id = create_asking(&store, &ada, json!({}), true).await;
        store
            .update(&id, &owner(&ada), finish(gate_refusal(code, reason)))
            .await
            .unwrap();
        let record = store.get(&id, &owner(&ada)).await.unwrap().unwrap();
        let result = Value::Object(record.result.unwrap());
        let error = &result["structuredContent"]["error"];
        assert_eq!(error["code"], json!(code), "{result}");
        assert_eq!(error["details"]["reason"], kept_reason, "{result}");
        assert_eq!(error["details"]["commands"], Value::Null, "{result}");
        assert_eq!(error["details"]["summary"], Value::Null, "{result}");
        assert_eq!(error["retryable"], json!(false), "{result}");
        assert_eq!(error["recovery"]["kind"], json!(recovery), "{result}");
        let message = error["message"].as_str().unwrap();
        assert!(message.starts_with("The command did not run"), "{message}");
        assert!(message.contains(says), "{message}");
        assert!(
            !error["suggestion"]
                .as_str()
                .unwrap()
                .contains("may have made"),
            "{result}"
        );
        assert!(!result.to_string().contains("input-canary"), "{result}");
    }
    // Once the handler started, a failure is kept as a running command's: it may have made its
    // change, and no reason is kept.
    let id = create_asking(&store, &ada, json!({}), true).await;
    store
        .update(
            &id,
            &owner(&ada),
            TaskChange::HandlerStarted { at: NOW + 40 },
        )
        .await
        .unwrap();
    store
        .update(
            &id,
            &owner(&ada),
            finish(gate_refusal("CONFIRMATION_REQUIRED", Some("unanswered"))),
        )
        .await
        .unwrap();
    let record = store.get(&id, &owner(&ada)).await.unwrap().unwrap();
    let error = Value::Object(record.result.unwrap())["structuredContent"]["error"].clone();
    assert_eq!(error["details"], Value::Null, "{error}");
    assert!(
        error["suggestion"]
            .as_str()
            .unwrap()
            .contains("may have made part of its change"),
        "{error}"
    );
}

#[tokio::test]
async fn a_run_budget_spent_before_the_handler_started_says_nothing_ran_and_may_be_retried() {
    let fixture = Fixture::new();
    let store = fixture.store();
    let ada = context("ada", "app", NOW / 1000 + 3_600);
    // AFD's `run_timeout(Stage::NotStarted, true)`, for a command that changes state.
    let timeout = failed(
        CommandError::new(
            "TIMEOUT",
            "The task did not start: its execution run budget elapsed",
        )
        .with_suggestion("Nothing ran. Start the task again.")
        .with_retryable(true)
        .with_recovery(afd::Recovery::retry(None).unwrap()),
    );
    let id = create_asking(&store, &ada, json!({}), true).await;
    store
        .update(
            &id,
            &owner(&ada),
            TaskChange::Completed {
                result: timeout,
                at: NOW + 50,
                ttl_ms: None,
            },
        )
        .await
        .unwrap();
    let record = store.get(&id, &owner(&ada)).await.unwrap().unwrap();
    let result = Value::Object(record.result.unwrap());
    let error = &result["structuredContent"]["error"];
    assert_eq!(error["code"], json!("TIMEOUT"), "{result}");
    assert_eq!(error["retryable"], json!(true), "{result}");
    assert_eq!(error["recovery"]["kind"], json!("retry"), "{result}");
    assert_eq!(
        error["suggestion"],
        json!("Nothing ran. Start the task again."),
        "{result}"
    );
    assert!(
        error["message"]
            .as_str()
            .unwrap()
            .starts_with("The command did not run"),
        "{result}"
    );
}

#[tokio::test]
async fn an_approval_the_server_cannot_ask_for_keeps_its_fixed_reason() {
    let fixture = Fixture::new();
    let store = fixture.store();
    let ada = context("ada", "app", NOW / 1000 + 3_600);
    for reason in ["input-changed", "no-approval-step", "admission-mismatch"] {
        let id = create_asking(&store, &ada, json!({}), true).await;
        store
            .update(
                &id,
                &owner(&ada),
                TaskChange::Completed {
                    result: gate_refusal("APPROVAL_UNAVAILABLE", Some(reason)),
                    at: NOW + 50,
                    ttl_ms: None,
                },
            )
            .await
            .unwrap();
        let record = store.get(&id, &owner(&ada)).await.unwrap().unwrap();
        let result = Value::Object(record.result.unwrap());
        let error = &result["structuredContent"]["error"];
        assert_eq!(error["code"], json!("APPROVAL_UNAVAILABLE"), "{result}");
        assert_eq!(error["details"], json!({ "reason": reason }), "{result}");
        assert_eq!(error["retryable"], json!(false), "{result}");
        assert_eq!(error["recovery"]["kind"], json!("external"), "{result}");
        assert!(!result.to_string().contains("input-canary"), "{result}");
    }
}

/// Astra B3: `attach_shared_approval_options` MUST bind AFD's approval middleware to the
/// shared PostgreSQL clock (`SharedDbClock::new_exact`) so approval issuance and expiry follow
/// the database clock even when the host wall clock lags far behind.
#[cfg(feature = "store-postgres")]
#[tokio::test]
async fn attach_shared_approval_options_uses_shared_db_clock_for_expiry() {
    use std::sync::atomic::{AtomicI64, Ordering};

    use afd::{
        ApprovalMiddlewareOptions, ApprovalPolicy, CommandContext, CommandDefinition,
        CommandHandler, CommandRegistry, CommandResult, create_approval_middleware, error_codes,
        success,
    };
    use async_trait::async_trait;

    struct NoopHandler;
    #[async_trait]
    impl CommandHandler for NoopHandler {
        async fn execute(&self, _input: Value, _context: CommandContext) -> CommandResult<Value> {
            success(json!({ "ok": true }))
        }
    }

    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("umbel.toml"),
        "config_version = 10\n\
         default_space = \"main\"\n\
         [principal]\n\
         local_id = \"corp/ops\"\n\
         [http]\n\
         bind = \"127.0.0.1:0\"\n\
         public_url = \"https://umbel.example.com/mcp\"\n\
         allowed_hosts = [\"umbel.example.com\"]\n\
         [auth]\n\
         mode = \"oauth\"\n\
         [auth.namespaces.corp]\n\
         [auth.issuers.corp]\n\
         issuer = \"https://idp.example.test\"\n\
         access_tokens = true\n\
         namespace = \"corp\"\n\
         [spaces.main]\n",
    )
    .unwrap();
    std::fs::create_dir_all(dir.path().join("spaces/main")).unwrap();
    let ws = crate::Workspace::open(dir.path()).unwrap();

    let registry = CommandRegistry::new();
    registry
        .register(
            CommandDefinition::new("doc-delete", "Delete doc", vec![], NoopHandler)
                .with_approval(ApprovalPolicy::Required),
        )
        .unwrap();

    // Mock PostgreSQL clock far ahead of host `SYSTEM_CLOCK` (+10 years).
    let db_now = Arc::new(AtomicI64::new(2_000_000_000_000));
    let db_now_reader = Arc::clone(&db_now);
    let shared_fn: crate::backends::state::SharedClockFn =
        Arc::new(move || Ok(db_now_reader.load(Ordering::SeqCst)));
    let overrides = crate::backends::state::BackendStateOverrides {
        shared_clock: Some(shared_fn),
        ..Default::default()
    };
    let options = ApprovalMiddlewareOptions::new([0x55u8; 32], registry.list())
        .with_include_token(true)
        .with_ttl_ms(1_000);
    let options = crate::backends::state::attach_shared_approval_options(options, &ws, &overrides)
        .expect("attach shared approval options");
    registry.add_middleware(create_approval_middleware(options).expect("approval middleware"));

    // First call issues a token expiring at `db_now + 1_000`.
    let held = registry
        .execute("doc-delete", json!({}), Some(CommandContext::new()))
        .await;
    assert!(!held.success);
    let err = held.error.as_ref().expect("approval required error");
    assert_eq!(err.code, error_codes::APPROVAL_REQUIRED);
    let token = err
        .details
        .as_ref()
        .and_then(|d| d.get("approvalToken"))
        .and_then(Value::as_str)
        .expect("approvalToken")
        .to_owned();

    // Advance ONLY the shared DB clock past the 1s TTL (host wall clock is still years behind).
    db_now.fetch_add(5_000, Ordering::SeqCst);

    let expired = registry
        .execute(
            "doc-delete",
            json!({}),
            Some(CommandContext::new().with_approval(&token)),
        )
        .await;
    assert!(
        !expired.success,
        "approval token MUST expire on the shared DB clock even when host wall clock lags behind"
    );
    let exp_err = expired.error.as_ref().expect("expired error");
    assert_eq!(exp_err.code, error_codes::APPROVAL_REQUIRED);
    assert_eq!(
        exp_err
            .details
            .as_ref()
            .and_then(|d| d.get("reason"))
            .and_then(Value::as_str),
        Some("expired"),
        "expected reason == \"expired\" on shared DB clock advance, got {exp_err:?}"
    );
}

/// Astra B3: `SharedDbClock::new_exact` MUST NOT short-circuit concurrent callers onto a stale
/// extrapolated sample while another caller's refresh is in flight.
#[cfg(feature = "store-postgres")]
#[test]
fn shared_db_clock_exact_does_not_extrapolate_during_concurrent_refresh() {
    use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
    use std::sync::mpsc;

    let db_now = Arc::new(AtomicI64::new(1_000_000));
    let call_num = Arc::new(AtomicUsize::new(0));
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let release_rx = Arc::new(std::sync::Mutex::new(release_rx));

    let db_now_c = Arc::clone(&db_now);
    let call_num_c = Arc::clone(&call_num);
    let entered_tx_c = std::sync::Mutex::new(Some(entered_tx));
    let shared_fn: crate::backends::state::SharedClockFn = Arc::new(move || {
        let n = call_num_c.fetch_add(1, Ordering::SeqCst);
        if n == 1 {
            // Pause caller 1 inside the DB query while caller 2 runs concurrently!
            if let Some(tx) = entered_tx_c.lock().unwrap().take() {
                let _ = tx.send(());
            }
            let _ = release_rx
                .lock()
                .unwrap()
                .recv_timeout(std::time::Duration::from_secs(5));
        }
        Ok(db_now_c.load(Ordering::SeqCst))
    });

    let clock =
        Arc::new(super::SharedDbClock::new_exact(shared_fn).expect("init exact shared db clock"));
    let c1 = Arc::clone(&clock);
    let t1 = std::thread::spawn(move || c1.now());
    // Wait until t1 is actively inside `shared_clock()`.
    entered_rx.recv().unwrap();
    // Advance DB clock by +60s while t1's refresh is in flight.
    db_now.store(1_060_000, Ordering::SeqCst);
    // Concurrent caller MUST query the live DB clock and observe 1_060_000 (NOT ~1_000_000)!
    let concurrent_reading = clock.now();
    release_tx.send(()).unwrap();
    let _ = t1.join().unwrap();
    assert!(
        concurrent_reading >= 1_060_000,
        "exact SharedDbClock MUST observe authoritative DB clock ({concurrent_reading} < 1_060_000) instead of extrapolating during concurrent refresh"
    );
}

/// Astra B3: On a current-thread Tokio runtime (1 worker thread), delayed `SharedDbClock` reads
/// inside BOTH AFD's approval middleware (exact clock) and AFD's MCP task lookup/creation (cached
/// clock) MUST offload off the Tokio worker thread so unrelated tasks and timers on the SAME
/// current-thread runtime keep progressing while the database round-trip is in flight.
#[cfg(feature = "store-postgres")]
#[tokio::test]
async fn delayed_shared_db_clock_does_not_block_current_thread_worker_for_approvals_or_tasks() {
    use afd::{
        ApprovalMiddlewareOptions, CommandContext, CommandDefinition, CommandHandler,
        CommandRegistry, CommandResult, create_approval_middleware, error_codes,
        server::{InMemoryTaskStore, McpServer},
        success,
    };
    use async_trait::async_trait;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::mpsc;

    struct Noop;
    #[async_trait]
    impl CommandHandler for Noop {
        async fn execute(&self, _input: Value, _context: CommandContext) -> CommandResult<Value> {
            success(json!({ "ok": true }))
        }
    }

    // Helper: creates a `SharedClockFn` whose next post-init call signals `entered_tx` and then
    // blocks on `release_rx.recv()`. On a single-threaded Tokio runtime, the concurrent Tokio task
    // that sends `release_tx` can ONLY run if the worker thread is NOT blocked by `clock.now()`.
    fn blocking_clock_fn(
        base_ms: i64,
    ) -> (
        crate::backends::state::SharedClockFn,
        tokio::sync::oneshot::Receiver<()>,
        mpsc::Sender<()>,
    ) {
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let entered_tx = std::sync::Mutex::new(Some(entered_tx));
        let release_rx = std::sync::Mutex::new(release_rx);
        let calls = AtomicUsize::new(0);
        let f: crate::backends::state::SharedClockFn = Arc::new(move || {
            let n = calls.fetch_add(1, Ordering::SeqCst);
            if n == 1 {
                if let Some(tx) = entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                let _ = release_rx
                    .lock()
                    .unwrap()
                    .recv_timeout(std::time::Duration::from_secs(5));
            }
            Ok(base_ms + i64::try_from(n).unwrap() * 1_000)
        });
        (f, entered_rx, release_tx)
    }

    // 1. Approval middleware (exact `SharedDbClock::new_exact`, zero cache TTL).
    {
        let (clock_fn, entered_rx, release_tx) = blocking_clock_fn(1_750_000_000_000);
        let clock = Arc::new(super::SharedDbClock::new_exact(clock_fn).expect("init exact clock"));
        assert!(clock.may_block());
        let registry = CommandRegistry::new();
        let mut def = CommandDefinition::new("doc-delete", "Delete", vec![], Noop);
        def.expose.mcp = true;
        def.mutation = Some(true);
        def.approval = Some(afd::ApprovalPolicy::Required);
        registry.register(def).unwrap();
        let opts = ApprovalMiddlewareOptions::new([0x33u8; 32], registry.list()).with_clock(clock);
        registry.add_middleware(create_approval_middleware(opts).expect("approval middleware"));

        let progressed = Arc::new(AtomicBool::new(false));
        let progressed_c = Arc::clone(&progressed);
        let unblocker = tokio::spawn(async move {
            entered_rx.await.expect("clock entered on blocking thread");
            progressed_c.store(true, Ordering::SeqCst);
            release_tx.send(()).expect("release approval clock");
        });

        let res = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            registry.execute("doc-delete", json!({}), Some(CommandContext::new())),
        )
        .await
        .expect("approval middleware must not deadlock current-thread Tokio runtime");
        unblocker.await.unwrap();
        assert!(progressed.load(Ordering::SeqCst));
        assert_eq!(
            res.error.as_ref().map(|e| e.code.as_str()),
            Some(error_codes::APPROVAL_REQUIRED)
        );
    }

    // 2. MCP server task path (`SharedDbClock::new` after cache TTL expires).
    {
        let (clock_fn, entered_rx, release_tx) = blocking_clock_fn(1_750_000_000_000);
        let clock = Arc::new(super::SharedDbClock::new(clock_fn).expect("init cached clock"));
        assert!(clock.may_block());
        // Wait out the 25ms cache TTL so the next task clock read hits the DB callback.
        tokio::time::sleep(std::time::Duration::from_millis(35)).await;

        let registry = CommandRegistry::new();
        let mut def = CommandDefinition::new("job-run", "Run", vec![], Noop)
            .with_task(afd::TaskSupport::Required);
        def.expose.mcp = true;
        registry.register(def).unwrap();
        let server = McpServer::new(Arc::new(registry), "t", "1.0.0")
            .with_task_store(Arc::new(InMemoryTaskStore::new()))
            .with_task_options(afd::server::TaskOptions::new().with_callers_identified_by_hook())
            .with_task_clock(clock)
            .with_context_hook(|_req, mut ctx| async move {
                ctx.actor = Some(Actor::new(ActorKind::Agent).with_id("agent:test"));
                Ok(ctx)
            });

        let progressed = Arc::new(AtomicBool::new(false));
        let progressed_c = Arc::clone(&progressed);
        let unblocker = tokio::spawn(async move {
            entered_rx
                .await
                .expect("task clock entered on blocking thread");
            progressed_c.store(true, Ordering::SeqCst);
            release_tx.send(()).expect("release task clock");
        });

        use http_body_util::{BodyExt as _, Full};
        use tower::ServiceExt as _;
        let body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "job-run",
                "arguments": {},
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                    "io.modelcontextprotocol/clientCapabilities": {
                        "extensions": { afd::server::TASKS_EXTENSION_ID: {} }
                    }
                }
            }
        });
        let req = http::Request::post("/mcp")
            .header("host", "localhost")
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", "2026-07-28")
            .header("mcp-method", "tools/call")
            .header("mcp-name", "job-run")
            .body(Full::new(bytes::Bytes::from(body.to_string())))
            .unwrap();
        let service = server.streamable_http_service(afd::server::HttpOptions::default());
        let resp = tokio::time::timeout(std::time::Duration::from_secs(5), service.oneshot(req))
            .await
            .expect("MCP task creation must not deadlock current-thread Tokio runtime")
            .expect("HTTP service response");
        let text = String::from_utf8(
            resp.into_body()
                .collect()
                .await
                .expect("read body")
                .to_bytes()
                .to_vec(),
        )
        .expect("utf8 body");
        assert!(
            text.contains("taskId"),
            "expected task creation response: {text}"
        );
        tokio::time::timeout(std::time::Duration::from_secs(5), unblocker)
            .await
            .expect("unblocker task should have observed task clock entry")
            .unwrap();
        assert!(progressed.load(Ordering::SeqCst));
    }
}
