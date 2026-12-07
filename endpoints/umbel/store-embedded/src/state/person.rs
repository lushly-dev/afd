//! Embedded SQLite implementation of [`umbel_store::state::PersonStore`]
//! (`state/shared/person.sqlite3`, schema `user_version` 4).

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use umbel_store::state::{
    DECLARED_LEVEL, DecidedPage, Decision, DecisionStatus, KEEP_AFTER_EXPIRY_MS, Login, LoginStart,
    LoginStatus, MAX_EXCLUDED, MAX_LIVE_LIST_LOGINS, MAX_LOGINS_PER_DECISION, NewDecision,
    NewListLogin, NewLogin, PageAction, PageChoice, PersonActorRef, PersonDecisionFor, PersonStore,
    RenderPage, RenderedPage, SeenPage, StateError, StateResult, VerifiedLogin,
};
use umbel_store::{ActorKind, Evidence};

use crate::files::{ensure_dir_private, ensure_file_private};

use super::{
    check_blocking, copy_before_migration_sql, map_sql_state, open_patiently, same_digest,
    state_failed,
};

/// Store name in errors and logs.
const STORE: &str = "person";
const SCHEMA_VERSION: i64 = 4;
const PURGE_BATCH: i64 = 64;
/// Maximum lifetime of a decision after it began, however often its pages render (24h).
const MAX_DECISION_LIFE_MS: i64 = 86_400_000;

const DECISION_COLUMNS: &str = "id, for_json, command, input_digest, properties, spaces, chain, trace_id, created_ms, expires_ms, status, decided_ms, auth_time_ms, acr, preview_hash, pages_total, pages, excluded, binding, level, evidence";

type RawDecision = (Decision, String, String, String, String, Option<String>);
type Proof = (i64, String, String, String, Option<Evidence>);

/// SQLite-backed shared person-decision and login store, opened lazily on first use.
pub struct SqlitePerson {
    path: PathBuf,
    lock_timeout_ms: u64,
    connection: Mutex<Option<Connection>>,
}

impl std::fmt::Debug for SqlitePerson {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SqlitePerson").finish_non_exhaustive()
    }
}

/// Exported person login row for `store-move --state` (section 6.4).
#[derive(Debug, Clone)]
pub struct ExportedLogin {
    /// Login id.
    pub id: String,
    /// Decision id (or empty string for list logins).
    pub decision: String,
    /// PKCE code verifier.
    pub verifier: String,
    /// OIDC nonce.
    pub nonce: String,
    /// Browser cookie hash.
    pub browser_hash: String,
    /// Creation timestamp (epoch ms).
    pub created_ms: i64,
    /// Expiry timestamp (epoch ms).
    pub expires_ms: i64,
    /// Login status.
    pub status: LoginStatus,
    /// IdP `auth_time` (epoch ms).
    pub auth_time_ms: Option<i64>,
    /// IdP `acr` claim.
    pub acr: Option<String>,
    /// Preview hash seen by the login.
    pub preview_hash: Option<String>,
    /// Whether the login has seen the current preview.
    pub preview_ok: bool,
    /// Optional login namespace.
    pub namespace: Option<String>,
    /// Recorded assurance level (`"verified"` or `"declared"`); `None` before schema version 4.
    pub level: Option<String>,
    /// The evidence a `declared` login carries.
    pub evidence: Option<Evidence>,
}

impl SqlitePerson {
    /// Create a lazy handle to the SQLite person store at `path`.
    #[must_use]
    pub fn new(path: &Path, lock_timeout_ms: u64) -> Self {
        Self {
            path: path.to_path_buf(),
            lock_timeout_ms,
            connection: Mutex::new(None),
        }
    }

    fn with<T>(&self, work: impl FnOnce(&mut Connection) -> StateResult<T>) -> StateResult<T> {
        let _move_guard = super::acquire_sqlite_write_guard(&self.path, STORE)?;
        let mut guard = self
            .connection
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.is_none() {
            let conn = open_patiently(STORE, self.lock_timeout_ms, || self.open())?;
            *guard = Some(conn);
        }
        let Some(conn) = guard.as_mut() else {
            return Err(state_failed(STORE, "the store is not open"));
        };
        work(conn)
    }

    fn open(&self) -> StateResult<Connection> {
        let path = &self.path;
        if let Some(dir) = path.parent() {
            ensure_dir_private(dir).map_err(|e| state_failed(STORE, e))?;
        }
        ensure_file_private(path).map_err(|e| state_failed(STORE, e))?;
        let conn = Connection::open(path).map_err(|e| map_sql_state(STORE, &e))?;
        crate::busy::set_busy_timeout(&conn, Duration::from_millis(self.lock_timeout_ms))
            .map_err(|e| map_sql_state(STORE, &e))?;
        let mode: String = conn
            .query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))
            .map_err(|e| map_sql_state(STORE, &e))?;
        if !mode.eq_ignore_ascii_case("wal") {
            return Err(state_failed(
                STORE,
                format!("the store could not enter WAL mode (it reports {mode})"),
            ));
        }
        conn.execute_batch(
            "PRAGMA synchronous = NORMAL;
             PRAGMA secure_delete = ON;
             BEGIN IMMEDIATE;
             CREATE TABLE IF NOT EXISTS decisions (
                 id TEXT PRIMARY KEY NOT NULL,
                 for_json TEXT NOT NULL,
                 command TEXT NOT NULL,
                 input_digest TEXT NOT NULL,
                 properties TEXT NOT NULL,
                 spaces TEXT NOT NULL,
                 chain TEXT NOT NULL,
                 trace_id TEXT,
                 created_ms INTEGER NOT NULL,
                 expires_ms INTEGER NOT NULL,
                 status TEXT NOT NULL,
                 decided_ms INTEGER,
                 auth_time_ms INTEGER,
                 acr TEXT,
                 preview_hash TEXT,
                 pages_total INTEGER,
                 pages TEXT NOT NULL DEFAULT '[]',
                 excluded TEXT NOT NULL DEFAULT '[]',
                 binding TEXT,
                 level TEXT,
                 evidence TEXT
             ) WITHOUT ROWID;
             CREATE INDEX IF NOT EXISTS decisions_expires ON decisions (expires_ms);
             CREATE TABLE IF NOT EXISTS logins (
                 id TEXT PRIMARY KEY NOT NULL,
                 decision TEXT NOT NULL,
                 verifier TEXT NOT NULL,
                 nonce TEXT NOT NULL,
                 browser_hash TEXT NOT NULL,
                 created_ms INTEGER NOT NULL,
                 expires_ms INTEGER NOT NULL,
                 status TEXT NOT NULL,
                 auth_time_ms INTEGER,
                 acr TEXT,
                 preview_hash TEXT,
                 preview_ok INTEGER NOT NULL DEFAULT 0,
                 namespace TEXT,
                 level TEXT,
                 evidence TEXT
             ) WITHOUT ROWID;
             CREATE INDEX IF NOT EXISTS logins_expires ON logins (expires_ms);
             CREATE INDEX IF NOT EXISTS logins_decision ON logins (decision);
             COMMIT;",
        )
        .map_err(|e| map_sql_state(STORE, &e))?;
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|e| map_sql_state(STORE, &e))?;
        match version {
            0 => conn
                .execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION}"))
                .map_err(|e| map_sql_state(STORE, &e))?,
            1..=3 => migrate(&conn, path, SCHEMA_VERSION).map_err(|e| map_sql_state(STORE, &e))?,
            SCHEMA_VERSION => {}
            other => {
                return Err(state_failed(
                    STORE,
                    format!(
                        "the store has schema version {other}; this host reads {SCHEMA_VERSION}"
                    ),
                ));
            }
        }
        Ok(conn)
    }

    /// Export all decisions and logins sorted by `id` for `store-move --state`.
    /// Returns empty vectors when the file does not exist yet.
    ///
    /// # Errors
    /// [`StateError`] on SQLite read failure.
    pub fn export_all(&self) -> StateResult<(Vec<Decision>, Vec<ExportedLogin>)> {
        check_blocking(STORE)?;
        if !self.path.exists() {
            return Ok((Vec::new(), Vec::new()));
        }
        let conn = super::open_readonly(STORE, &self.path, self.lock_timeout_ms)?;
        Self::export_from_conn(&conn)
    }

    pub(crate) fn export_from_conn(
        conn: &Connection,
    ) -> StateResult<(Vec<Decision>, Vec<ExportedLogin>)> {
        let version = super::read_user_version(STORE, conn)?;
        let has_decisions = super::table_exists(STORE, conn, "decisions")?;
        let has_logins = super::table_exists(STORE, conn, "logins")?;
        match (version, has_decisions, has_logins) {
            (0, false, false) => {
                super::ensure_empty_v0(STORE, conn)?;
                return Ok((Vec::new(), Vec::new()));
            }
            (1..=SCHEMA_VERSION, true, true) => {}
            (0..=SCHEMA_VERSION, _, _) => {
                return Err(StateError::Corrupt {
                    store: STORE,
                    message: format!(
                        "inconsistent person schema (version {version}, decisions={has_decisions}, logins={has_logins})"
                    ),
                });
            }
            (other, _, _) => {
                return Err(state_failed(
                    STORE,
                    format!(
                        "the store has schema version {other}; this host reads {SCHEMA_VERSION}"
                    ),
                ));
            }
        }
        let dec_cols: &[&str] = match version {
            1 => &[
                "id",
                "for_json",
                "command",
                "input_digest",
                "properties",
                "spaces",
                "chain",
                "trace_id",
                "created_ms",
                "expires_ms",
                "status",
                "decided_ms",
                "auth_time_ms",
                "acr",
                "preview_hash",
            ],
            2 => &[
                "id",
                "for_json",
                "command",
                "input_digest",
                "properties",
                "spaces",
                "chain",
                "trace_id",
                "created_ms",
                "expires_ms",
                "status",
                "decided_ms",
                "auth_time_ms",
                "acr",
                "preview_hash",
                "pages_total",
                "pages",
                "excluded",
            ],
            _ => &[
                "id",
                "for_json",
                "command",
                "input_digest",
                "properties",
                "spaces",
                "chain",
                "trace_id",
                "created_ms",
                "expires_ms",
                "status",
                "decided_ms",
                "auth_time_ms",
                "acr",
                "preview_hash",
                "pages_total",
                "pages",
                "excluded",
                "binding",
                "level",
                "evidence",
            ],
        };
        let dec_cols: &[&str] = if version == 3 {
            &dec_cols[..dec_cols.len() - 2]
        } else {
            dec_cols
        };
        let login_cols: &[&str] = if version == 1 {
            &[
                "id",
                "decision",
                "verifier",
                "nonce",
                "browser_hash",
                "created_ms",
                "expires_ms",
                "status",
                "auth_time_ms",
                "acr",
                "preview_hash",
                "preview_ok",
            ]
        } else {
            &[
                "id",
                "decision",
                "verifier",
                "nonce",
                "browser_hash",
                "created_ms",
                "expires_ms",
                "status",
                "auth_time_ms",
                "acr",
                "preview_hash",
                "preview_ok",
                "namespace",
                "level",
                "evidence",
            ]
        };
        let login_cols: &[&str] = if (2..=3).contains(&version) {
            &login_cols[..login_cols.len() - 2]
        } else {
            login_cols
        };
        super::ensure_exact_schema(
            STORE,
            conn,
            &[("decisions", dec_cols), ("logins", login_cols)],
            &[],
        )?;
        let decisions_sql = match version {
            1 => {
                "SELECT id, for_json, command, input_digest, properties, spaces, chain, trace_id, \
                         created_ms, expires_ms, status, decided_ms, auth_time_ms, acr, \
                         preview_hash, NULL, '[]', '[]', NULL, NULL, NULL \
                  FROM decisions ORDER BY id ASC"
            }
            2 => {
                "SELECT id, for_json, command, input_digest, properties, spaces, chain, trace_id, \
                         created_ms, expires_ms, status, decided_ms, auth_time_ms, acr, \
                         preview_hash, pages_total, pages, excluded, NULL, NULL, NULL \
                  FROM decisions ORDER BY id ASC"
            }
            3 => {
                "SELECT id, for_json, command, input_digest, properties, spaces, chain, trace_id, \
                         created_ms, expires_ms, status, decided_ms, auth_time_ms, acr, \
                         preview_hash, pages_total, pages, excluded, binding, NULL, NULL \
                  FROM decisions ORDER BY id ASC"
            }
            _ => &format!("SELECT {DECISION_COLUMNS} FROM decisions ORDER BY id ASC"),
        };
        let mut d_stmt = conn
            .prepare(decisions_sql)
            .map_err(|e| map_sql_state(STORE, &e))?;
        let raw_decisions = d_stmt
            .query_map([], decision_row_strict)
            .map_err(|e| map_sql_state(STORE, &e))?;
        let mut decisions = Vec::new();
        for row in raw_decisions {
            let raw = row.map_err(|e| map_sql_state(STORE, &e))?;
            decisions.push(checked_strict(raw)?);
        }
        let logins_sql = match version {
            1 => {
                "SELECT id, decision, verifier, nonce, browser_hash, created_ms, expires_ms, \
                        status, auth_time_ms, acr, preview_hash, preview_ok, NULL, NULL, NULL \
                 FROM logins ORDER BY id ASC"
            }
            2 | 3 => {
                "SELECT id, decision, verifier, nonce, browser_hash, created_ms, expires_ms, \
                        status, auth_time_ms, acr, preview_hash, preview_ok, namespace, NULL, NULL \
                 FROM logins ORDER BY id ASC"
            }
            _ => {
                "SELECT id, decision, verifier, nonce, browser_hash, created_ms, expires_ms, \
                        status, auth_time_ms, acr, preview_hash, preview_ok, namespace, level, \
                        evidence \
                 FROM logins ORDER BY id ASC"
            }
        };
        let mut l_stmt = conn
            .prepare(logins_sql)
            .map_err(|e| map_sql_state(STORE, &e))?;
        let raw_logins = l_stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, i64>(6)?,
                    row.get::<_, String>(7)?,
                    row.get::<_, Option<i64>>(8)?,
                    row.get::<_, Option<String>>(9)?,
                    row.get::<_, Option<String>>(10)?,
                    row.get::<_, i64>(11)? != 0,
                    row.get::<_, Option<String>>(12)?,
                    row.get::<_, Option<String>>(13)?,
                    row.get::<_, Option<String>>(14)?,
                ))
            })
            .map_err(|e| map_sql_state(STORE, &e))?;
        let mut logins = Vec::new();
        for row in raw_logins {
            let (
                id,
                decision,
                verifier,
                nonce,
                browser_hash,
                created_ms,
                expires_ms,
                status_str,
                auth_time_ms,
                acr,
                preview_hash,
                preview_ok,
                namespace,
                level,
                evidence,
            ) = row.map_err(|e| map_sql_state(STORE, &e))?;
            let evidence = exported_evidence(level.as_deref(), evidence, || {
                format!("person login `{id}`")
            })?;
            let status = LoginStatus::parse(&status_str).ok_or_else(|| StateError::Corrupt {
                store: STORE,
                message: format!("person login `{id}` has unknown status `{status_str}`"),
            })?;
            logins.push(ExportedLogin {
                id,
                decision,
                verifier,
                nonce,
                browser_hash,
                created_ms,
                expires_ms,
                status,
                auth_time_ms,
                acr,
                preview_hash,
                preview_ok,
                namespace,
                level,
                evidence,
            });
        }
        Ok((decisions, logins))
    }

    fn decide_as(
        &self,
        decision: &str,
        login: Option<(&str, &str)>,
        choice: &PageChoice,
        now_ms: i64,
    ) -> StateResult<DecidedPage> {
        check_blocking(STORE)?;
        self.with(|conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| map_sql_state(STORE, &e))?;
            let proof = match login {
                Some((login_id, browser_hash)) => {
                    match usable_login(&tx, decision, login_id, browser_hash, now_ms)? {
                        Some(proof) => Some(proof),
                        None => return Ok(DecidedPage::Refused),
                    }
                }
                None => None,
            };
            let Some(row) = read_decision(&tx, decision)? else {
                return Ok(DecidedPage::Refused);
            };
            if row.status != DecisionStatus::Pending || !row.live(now_ms) {
                return Ok(DecidedPage::Refused);
            }
            if row.is_local() != proof.is_none() {
                return Ok(DecidedPage::Refused);
            }
            let total = row.pages_total.unwrap_or(0);
            let current = row
                .seen(choice.page)
                .is_some_and(|seen| same_digest(&seen.hash, &choice.hash));
            if choice.action != PageAction::Decline && !current {
                return Ok(DecidedPage::Changed);
            }
            let (status, excluded, preview_hash) = match choice.action {
                PageAction::Next | PageAction::Previous => {
                    let target = if choice.action == PageAction::Next {
                        choice.page.checked_add(1)
                    } else {
                        choice.page.checked_sub(1)
                    };
                    let Some(target) = target.filter(|t| (1..=total).contains(t)) else {
                        return Ok(DecidedPage::Changed);
                    };
                    let Some(excluded) = excluded_after(&row, choice.page, &choice.checked) else {
                        return Ok(DecidedPage::Changed);
                    };
                    tx.execute(
                        "UPDATE decisions SET excluded = ?2 WHERE id = ?1",
                        params![decision, json_text(&excluded)?],
                    )
                    .map_err(|e| map_sql_state(STORE, &e))?;
                    tx.commit().map_err(|e| map_sql_state(STORE, &e))?;
                    return Ok(DecidedPage::Moved(target));
                }
                PageAction::Approve => {
                    if let Some((auth_time_ms, _, _, _, _)) = &proof
                        && now_ms.saturating_sub(*auth_time_ms) > choice.max_age_ms
                    {
                        return Ok(DecidedPage::Stale);
                    }
                    if !row.every_page_seen() {
                        return Ok(DecidedPage::Changed);
                    }
                    let Some(excluded) = excluded_after(&row, choice.page, &choice.checked) else {
                        return Ok(DecidedPage::Changed);
                    };
                    let Some(seen) = row.seen(choice.page) else {
                        return Ok(DecidedPage::Changed);
                    };
                    (DecisionStatus::Approved, excluded, seen.hash.clone())
                }
                PageAction::Decline => {
                    let first = proof
                        .as_ref()
                        .map_or_else(|| choice.hash.clone(), |(_, _, first, _, _)| first.clone());
                    let hash = row
                        .seen(choice.page)
                        .map_or(first, |seen| seen.hash.clone());
                    (DecisionStatus::Declined, row.excluded.clone(), hash)
                }
            };
            let spent = match login {
                Some((login_id, _)) => tx
                    .execute(
                        "UPDATE logins SET status = ?2 WHERE id = ?1 AND status = 'verified'",
                        params![login_id, LoginStatus::Used.as_str()],
                    )
                    .map_err(|e| map_sql_state(STORE, &e))?,
                None => 1,
            };
            let (auth_time_ms, acr, level, evidence) = match &proof {
                Some((auth_time_ms, acr, _, level, evidence)) => (
                    Some(*auth_time_ms),
                    Some(acr.clone()),
                    Some(level.clone()),
                    evidence.as_ref().map(json_text).transpose()?,
                ),
                None => (None, None, None, None),
            };
            let recorded = tx
                .execute(
                    "UPDATE decisions SET status = ?2, decided_ms = ?3, auth_time_ms = ?4, acr = ?5,
                         preview_hash = ?6, excluded = ?7, level = ?8, evidence = ?9
                     WHERE id = ?1 AND status = 'pending' AND expires_ms > ?3",
                    params![
                        decision,
                        status.as_str(),
                        now_ms,
                        auth_time_ms,
                        acr,
                        preview_hash,
                        json_text(&excluded)?,
                        level,
                        evidence,
                    ],
                )
                .map_err(|e| map_sql_state(STORE, &e))?;
            if spent != 1 || recorded != 1 {
                return Ok(DecidedPage::Refused);
            }
            let decided = read_decision(&tx, decision)?;
            tx.commit().map_err(|e| map_sql_state(STORE, &e))?;
            Ok(decided.map_or(DecidedPage::Refused, |d| DecidedPage::Recorded(Box::new(d))))
        })
    }
}

fn migrate(conn: &Connection, path: &Path, to: i64) -> rusqlite::Result<()> {
    conn.execute_batch("BEGIN IMMEDIATE")?;
    let migrated = (|| {
        let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        if !(1..=3).contains(&version) {
            return Ok(());
        }
        copy_before_migration_sql(path, version)?;
        if version == 1 {
            conn.execute_batch(
                "ALTER TABLE decisions ADD COLUMN pages_total INTEGER;
                 ALTER TABLE decisions ADD COLUMN pages TEXT NOT NULL DEFAULT '[]';
                 ALTER TABLE decisions ADD COLUMN excluded TEXT NOT NULL DEFAULT '[]';
                 ALTER TABLE logins ADD COLUMN namespace TEXT;",
            )?;
        }
        if version <= 2 {
            conn.execute_batch("ALTER TABLE decisions ADD COLUMN binding TEXT;")?;
        }
        conn.execute_batch(&format!(
            "ALTER TABLE decisions ADD COLUMN level TEXT;
             ALTER TABLE decisions ADD COLUMN evidence TEXT;
             ALTER TABLE logins ADD COLUMN level TEXT;
             ALTER TABLE logins ADD COLUMN evidence TEXT;
             PRAGMA user_version = {to};"
        ))
    })();
    match migrated {
        Ok(()) => conn.execute_batch("COMMIT"),
        Err(error) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(error)
        }
    }
}

fn decision_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RawDecision> {
    let for_json: String = row.get(1)?;
    let properties: String = row.get(4)?;
    let chain: String = row.get(6)?;
    let status: String = row.get(10)?;
    let decision = Decision {
        id: row.get(0)?,
        for_: serde_json::from_str(&for_json).unwrap_or(PersonDecisionFor {
            actor: PersonActorRef {
                kind: ActorKind::Test,
                id: None,
                on_behalf_of: None,
            },
            client_id: None,
            issuer: None,
            namespace: String::new(),
            subject: String::new(),
        }),
        command: row.get(2)?,
        input_digest: row.get(3)?,
        properties: serde_json::from_str(&properties).unwrap_or_default(),
        spaces: serde_json::from_str(&row.get::<_, String>(5)?).unwrap_or_default(),
        chain: serde_json::from_str(&chain).unwrap_or_default(),
        trace_id: row.get(7)?,
        created_ms: row.get(8)?,
        expires_ms: row.get(9)?,
        status: DecisionStatus::Pending,
        decided_ms: row.get(11)?,
        auth_time_ms: row.get(12)?,
        acr: row.get(13)?,
        level: row.get(19)?,
        evidence: None,
        preview_hash: row.get(14)?,
        pages_total: row.get(15)?,
        pages: Vec::new(),
        excluded: Vec::new(),
        binding: row.get(18)?,
    };
    Ok((
        decision,
        status,
        for_json,
        row.get(16)?,
        row.get(17)?,
        row.get(20)?,
    ))
}

fn checked(found: Option<RawDecision>) -> StateResult<Option<Decision>> {
    let Some((mut decision, status, for_json, pages, excluded, evidence)) = found else {
        return Ok(None);
    };
    let status = DecisionStatus::parse(&status).ok_or_else(|| StateError::Corrupt {
        store: STORE,
        message: "a person decision has an unknown status".to_owned(),
    })?;
    if serde_json::from_str::<PersonDecisionFor>(&for_json).is_err() {
        return Err(StateError::Corrupt {
            store: STORE,
            message: "a person decision's `for` cannot be read".to_owned(),
        });
    }
    decision.pages = serde_json::from_str(&pages).map_err(|_| StateError::Corrupt {
        store: STORE,
        message: "a person decision's pages cannot be read".to_owned(),
    })?;
    decision.excluded = serde_json::from_str(&excluded).map_err(|_| StateError::Corrupt {
        store: STORE,
        message: "a person decision's excluded items cannot be read".to_owned(),
    })?;
    decision.evidence = match evidence {
        Some(text) => Some(
            serde_json::from_str(&text).map_err(|_| StateError::Corrupt {
                store: STORE,
                message: "a person decision's evidence cannot be read".to_owned(),
            })?,
        ),
        None => None,
    };
    let level_ok = match (decision.level.as_deref(), decision.evidence.as_ref()) {
        (None | Some("verified"), None) => true,
        (Some(DECLARED_LEVEL), Some(ev)) => ev.is_valid(),
        _ => false,
    };
    if !level_ok {
        return Err(StateError::Corrupt {
            store: STORE,
            message: "a person decision's level and evidence disagree".to_owned(),
        });
    }
    decision.status = status;
    Ok(Some(decision))
}

struct StrictRawDecision {
    decision: Decision,
    status: String,
    for_json: String,
    properties_json: String,
    spaces_json: String,
    chain_json: String,
    pages_json: String,
    excluded_json: String,
    evidence_json: Option<String>,
}

fn decision_row_strict(row: &rusqlite::Row<'_>) -> rusqlite::Result<StrictRawDecision> {
    let status: String = row.get(10)?;
    let for_json: String = row.get(1)?;
    let properties_json: String = row.get(4)?;
    let spaces_json: String = row.get(5)?;
    let chain_json: String = row.get(6)?;
    let pages_json: String = row.get(16)?;
    let excluded_json: String = row.get(17)?;
    let evidence_json: Option<String> = row.get(20)?;
    let decision = Decision {
        id: row.get(0)?,
        for_: PersonDecisionFor {
            actor: PersonActorRef {
                kind: ActorKind::Test,
                id: None,
                on_behalf_of: None,
            },
            client_id: None,
            issuer: None,
            namespace: String::new(),
            subject: String::new(),
        },
        command: row.get(2)?,
        input_digest: row.get(3)?,
        properties: serde_json::Map::new(),
        spaces: Vec::new(),
        chain: Vec::new(),
        trace_id: row.get(7)?,
        created_ms: row.get(8)?,
        expires_ms: row.get(9)?,
        status: DecisionStatus::Pending,
        decided_ms: row.get(11)?,
        auth_time_ms: row.get(12)?,
        acr: row.get(13)?,
        level: row.get(19)?,
        evidence: None,
        preview_hash: row.get(14)?,
        pages_total: row.get(15)?,
        pages: Vec::new(),
        excluded: Vec::new(),
        binding: row.get(18)?,
    };
    Ok(StrictRawDecision {
        decision,
        status,
        for_json,
        properties_json,
        spaces_json,
        chain_json,
        pages_json,
        excluded_json,
        evidence_json,
    })
}

fn checked_strict(raw: StrictRawDecision) -> StateResult<Decision> {
    let mut decision = raw.decision;
    decision.status = DecisionStatus::parse(&raw.status).ok_or_else(|| StateError::Corrupt {
        store: STORE,
        message: format!(
            "person decision `{}` has unknown status `{}`",
            decision.id, raw.status
        ),
    })?;
    decision.for_ = serde_json::from_str(&raw.for_json).map_err(|_| StateError::Corrupt {
        store: STORE,
        message: format!("person decision `{}` `for` JSON is corrupt", decision.id),
    })?;
    decision.properties =
        serde_json::from_str(&raw.properties_json).map_err(|_| StateError::Corrupt {
            store: STORE,
            message: format!(
                "person decision `{}` `properties` JSON is corrupt",
                decision.id
            ),
        })?;
    decision.spaces = serde_json::from_str(&raw.spaces_json).map_err(|_| StateError::Corrupt {
        store: STORE,
        message: format!("person decision `{}` `spaces` JSON is corrupt", decision.id),
    })?;
    decision.chain = serde_json::from_str(&raw.chain_json).map_err(|_| StateError::Corrupt {
        store: STORE,
        message: format!("person decision `{}` `chain` JSON is corrupt", decision.id),
    })?;
    decision.pages = serde_json::from_str(&raw.pages_json).map_err(|_| StateError::Corrupt {
        store: STORE,
        message: format!("person decision `{}` `pages` JSON is corrupt", decision.id),
    })?;
    decision.excluded =
        serde_json::from_str(&raw.excluded_json).map_err(|_| StateError::Corrupt {
            store: STORE,
            message: format!(
                "person decision `{}` `excluded` JSON is corrupt",
                decision.id
            ),
        })?;
    let id = decision.id.clone();
    decision.evidence = exported_evidence(decision.level.as_deref(), raw.evidence_json, || {
        format!("person decision `{id}`")
    })?;
    Ok(decision)
}

/// Read an exported row's `evidence` and hold it to its `level` as the live readers do: no level
/// or `verified` carries none, and `declared` carries valid evidence.
fn exported_evidence(
    level: Option<&str>,
    evidence: Option<String>,
    row: impl Fn() -> String,
) -> StateResult<Option<Evidence>> {
    let evidence: Option<Evidence> = match evidence {
        Some(text) => Some(
            serde_json::from_str(&text).map_err(|_| StateError::Corrupt {
                store: STORE,
                message: format!("{} `evidence` JSON is corrupt", row()),
            })?,
        ),
        None => None,
    };
    let agrees = match (level, evidence.as_ref()) {
        (None | Some("verified"), None) => true,
        (Some(DECLARED_LEVEL), Some(evidence)) => evidence.is_valid(),
        _ => false,
    };
    if !agrees {
        return Err(StateError::Corrupt {
            store: STORE,
            message: format!("{} level and evidence disagree", row()),
        });
    }
    Ok(evidence)
}

fn excluded_after(decision: &Decision, number: u32, checked_pos: &[usize]) -> Option<Vec<String>> {
    let seen = decision.seen(number)?;
    let mut kept = vec![false; seen.items.len()];
    for &position in checked_pos {
        let slot = kept.get_mut(position)?;
        if *slot {
            return None;
        }
        *slot = true;
    }
    let mut excluded: Vec<String> = decision
        .excluded
        .iter()
        .filter(|id| !seen.items.contains(id))
        .cloned()
        .collect();
    excluded.extend(
        seen.items
            .iter()
            .zip(kept)
            .filter(|(_, kept)| !kept)
            .map(|(id, _)| id.clone()),
    );
    (excluded.len() <= MAX_EXCLUDED).then_some(excluded)
}

fn usable_login(
    conn: &Connection,
    decision: &str,
    login: &str,
    browser_hash: &str,
    now_ms: i64,
) -> StateResult<Option<Proof>> {
    type Row = (
        String,
        String,
        i64,
        String,
        Option<i64>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    );
    let found: Option<Row> = conn
        .query_row(
            "SELECT decision, browser_hash, expires_ms, status, auth_time_ms, acr, preview_hash, level, evidence
             FROM logins WHERE id = ?1",
            params![login],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                    row.get(8)?,
                ))
            },
        )
        .optional()
        .map_err(|e| map_sql_state(STORE, &e))?;
    let Some((
        of,
        hash,
        expires_ms,
        status,
        Some(auth_time_ms),
        Some(acr),
        Some(preview_hash),
        level,
        evidence_text,
    )) = found
    else {
        return Ok(None);
    };
    let level = level.unwrap_or_else(|| "verified".to_owned());
    let evidence: Option<Evidence> = match evidence_text {
        Some(text) => Some(
            serde_json::from_str(&text).map_err(|_| StateError::Corrupt {
                store: STORE,
                message: "a login's evidence cannot be read".to_owned(),
            })?,
        ),
        None => None,
    };
    let level_ok = match (level.as_str(), evidence.as_ref()) {
        ("verified", None) => true,
        (DECLARED_LEVEL, Some(ev)) => ev.is_valid(),
        _ => false,
    };
    let usable = level_ok
        && !decision.is_empty()
        && of == decision
        && same_digest(&hash, browser_hash)
        && now_ms < expires_ms
        && LoginStatus::parse(&status) == Some(LoginStatus::Verified);
    Ok(usable.then_some((auth_time_ms, acr, preview_hash, level, evidence)))
}

fn json_text(value: &impl serde::Serialize) -> StateResult<String> {
    serde_json::to_string(value).map_err(|e| state_failed(STORE, e))
}

fn purge(tx: &rusqlite::Transaction<'_>, now_ms: i64) -> StateResult<()> {
    let before = now_ms.saturating_sub(KEEP_AFTER_EXPIRY_MS);
    for table in ["decisions", "logins"] {
        tx.execute(
            &format!(
                "DELETE FROM {table} WHERE id IN
                 (SELECT id FROM {table} WHERE expires_ms < ?1 LIMIT ?2)"
            ),
            params![before, PURGE_BATCH],
        )
        .map_err(|e| map_sql_state(STORE, &e))?;
    }
    Ok(())
}

fn read_decision(conn: &Connection, id: &str) -> StateResult<Option<Decision>> {
    let found = conn
        .query_row(
            &format!("SELECT {DECISION_COLUMNS} FROM decisions WHERE id = ?1"),
            params![id],
            decision_row,
        )
        .optional()
        .map_err(|e| map_sql_state(STORE, &e))?;
    checked(found)
}

impl PersonStore for SqlitePerson {
    fn create(&self, decision: &NewDecision, now_ms: i64) -> StateResult<()> {
        check_blocking(STORE)?;
        let for_json = json_text(&decision.for_)?;
        let properties = json_text(&decision.properties)?;
        let chain = json_text(&decision.chain)?;
        let spaces = json_text(&decision.spaces)?;
        self.with(|conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| map_sql_state(STORE, &e))?;
            let inserted = tx
                .execute(
                    &format!(
                        "INSERT INTO decisions ({DECISION_COLUMNS}) VALUES
                         (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'pending', NULL, NULL, NULL, NULL,
                          NULL, '[]', '[]', ?11, NULL, NULL)
                         ON CONFLICT (id) DO NOTHING"
                    ),
                    params![
                        decision.id,
                        for_json,
                        decision.command,
                        decision.input_digest,
                        properties,
                        spaces,
                        chain,
                        decision.trace_id,
                        decision.created_ms,
                        decision.expires_ms,
                        decision.binding,
                    ],
                )
                .map_err(|e| map_sql_state(STORE, &e))?;
            if inserted != 1 {
                return Err(StateError::Conflict(
                    "a person decision id was already taken".to_owned(),
                ));
            }
            purge(&tx, now_ms)?;
            tx.commit().map_err(|e| map_sql_state(STORE, &e))
        })
    }

    fn decision(&self, id: &str) -> StateResult<Option<Decision>> {
        check_blocking(STORE)?;
        self.with(|conn| read_decision(conn, id))
    }

    fn start_login(&self, login: &NewLogin, now_ms: i64) -> StateResult<LoginStart> {
        check_blocking(STORE)?;
        self.with(|conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| map_sql_state(STORE, &e))?;
            let Some(decision) = read_decision(&tx, &login.decision)? else {
                return Ok(LoginStart::NoDecision);
            };
            if decision.status != DecisionStatus::Pending || !decision.live(now_ms) {
                return Ok(LoginStart::NoDecision);
            }
            let count: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM logins WHERE decision = ?1",
                    params![login.decision],
                    |row| row.get(0),
                )
                .map_err(|e| map_sql_state(STORE, &e))?;
            if count >= MAX_LOGINS_PER_DECISION {
                return Ok(LoginStart::TooMany);
            }
            let expires_ms = login.expires_ms.min(decision.expires_ms);
            let inserted = tx
                .execute(
                    "INSERT INTO logins (id, decision, verifier, nonce, browser_hash, created_ms, expires_ms, status)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'started') ON CONFLICT (id) DO NOTHING",
                    params![
                        login.id,
                        login.decision,
                        login.verifier,
                        login.nonce,
                        login.browser_hash,
                        login.created_ms,
                        expires_ms,
                    ],
                )
                .map_err(|e| map_sql_state(STORE, &e))?;
            if inserted != 1 {
                return Err(StateError::Conflict(
                    "a login id was already taken".to_owned(),
                ));
            }
            purge(&tx, now_ms)?;
            tx.commit().map_err(|e| map_sql_state(STORE, &e))?;
            Ok(LoginStart::Started)
        })
    }

    fn take_login(&self, id: &str, browser_hash: &str, now_ms: i64) -> StateResult<Option<Login>> {
        check_blocking(STORE)?;
        self.with(|conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| map_sql_state(STORE, &e))?;
            let held: Option<String> = tx
                .query_row(
                    "SELECT browser_hash FROM logins WHERE id = ?1",
                    params![id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| map_sql_state(STORE, &e))?;
            if !held.is_some_and(|h| same_digest(&h, browser_hash)) {
                return Ok(None);
            }
            let taken = tx
                .execute(
                    "UPDATE logins SET status = 'returning'
                     WHERE id = ?1 AND status = 'started' AND expires_ms > ?2",
                    params![id, now_ms],
                )
                .map_err(|e| map_sql_state(STORE, &e))?;
            if taken != 1 {
                return Ok(None);
            }
            let login = tx
                .query_row(
                    "SELECT id, decision, verifier, nonce, created_ms, status, namespace
                     FROM logins WHERE id = ?1",
                    params![id],
                    |row| {
                        let status: String = row.get(5)?;
                        Ok(Login {
                            id: row.get(0)?,
                            decision: row.get(1)?,
                            namespace: row.get(6)?,
                            verifier: row.get(2)?,
                            nonce: row.get(3)?,
                            created_ms: row.get(4)?,
                            status: LoginStatus::parse(&status).unwrap_or(LoginStatus::Failed),
                        })
                    },
                )
                .map_err(|e| map_sql_state(STORE, &e))?;
            tx.commit().map_err(|e| map_sql_state(STORE, &e))?;
            Ok(Some(login))
        })
    }

    fn finish_login(&self, id: &str, verified: Option<&VerifiedLogin>) -> StateResult<bool> {
        check_blocking(STORE)?;
        if let Some(verified) = verified {
            let valid = match (verified.level.as_str(), verified.evidence.as_ref()) {
                ("verified", None) => true,
                (DECLARED_LEVEL, Some(ev)) => ev.is_valid(),
                _ => false,
            };
            if !valid {
                return Err(state_failed(
                    STORE,
                    "a verified login's level and evidence disagree",
                ));
            }
        }
        self.with(|conn| {
            let changed = match verified {
                Some(verified) => {
                    let evidence = verified.evidence.as_ref().map(json_text).transpose()?;
                    conn.execute(
                        "UPDATE logins SET status = 'verified', auth_time_ms = ?2, acr = ?3,
                             preview_hash = ?4, preview_ok = ?5, level = ?6, evidence = ?7,
                             expires_ms = COALESCE(
                                 (SELECT d.expires_ms FROM decisions d WHERE d.id = logins.decision),
                                 expires_ms)
                         WHERE id = ?1 AND status = 'returning'",
                        params![
                            id,
                            verified.auth_time_ms,
                            verified.acr,
                            verified.preview_hash,
                            i64::from(verified.preview_ok),
                            verified.level,
                            evidence,
                        ],
                    )
                }
                None => conn.execute(
                    "UPDATE logins SET status = 'failed' WHERE id = ?1 AND status = 'returning'",
                    params![id],
                ),
            }
            .map_err(|e| map_sql_state(STORE, &e))?;
            Ok(changed == 1)
        })
    }

    fn start_list_login(&self, login: &NewListLogin, now_ms: i64) -> StateResult<LoginStart> {
        check_blocking(STORE)?;
        self.with(|conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| map_sql_state(STORE, &e))?;
            let live: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM logins
                     WHERE decision = '' AND status = 'started' AND expires_ms > ?1",
                    params![now_ms],
                    |row| row.get(0),
                )
                .map_err(|e| map_sql_state(STORE, &e))?;
            if live >= MAX_LIVE_LIST_LOGINS {
                return Ok(LoginStart::TooMany);
            }
            let inserted = tx
                .execute(
                    "INSERT INTO logins (id, decision, verifier, nonce, browser_hash, created_ms, expires_ms, status, namespace)
                     VALUES (?1, '', ?2, ?3, ?4, ?5, ?6, 'started', ?7) ON CONFLICT (id) DO NOTHING",
                    params![
                        login.id,
                        login.verifier,
                        login.nonce,
                        login.browser_hash,
                        login.created_ms,
                        login.expires_ms,
                        login.namespace,
                    ],
                )
                .map_err(|e| map_sql_state(STORE, &e))?;
            if inserted != 1 {
                return Err(StateError::Conflict(
                    "a login id was already taken".to_owned(),
                ));
            }
            purge(&tx, now_ms)?;
            tx.commit().map_err(|e| map_sql_state(STORE, &e))?;
            Ok(LoginStart::Started)
        })
    }

    fn clear_pages(&self, decision: &str) -> StateResult<()> {
        check_blocking(STORE)?;
        self.with(|conn| {
            conn.execute(
                "UPDATE decisions SET pages_total = NULL, pages = '[]', excluded = '[]'
                 WHERE id = ?1 AND status = 'pending'",
                params![decision],
            )
            .map_err(|e| map_sql_state(STORE, &e))?;
            Ok(())
        })
    }

    fn verified_login(
        &self,
        decision: &str,
        login: &str,
        browser_hash: &str,
        now_ms: i64,
    ) -> StateResult<bool> {
        check_blocking(STORE)?;
        self.with(|conn| {
            if usable_login(conn, decision, login, browser_hash, now_ms)?.is_none() {
                return Ok(false);
            }
            Ok(read_decision(conn, decision)?
                .is_some_and(|d| d.status == DecisionStatus::Pending && d.live(now_ms)))
        })
    }

    fn render(&self, render: &RenderPage, now_ms: i64) -> StateResult<RenderedPage> {
        check_blocking(STORE)?;
        self.with(|conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| map_sql_state(STORE, &e))?;
            let Some(mut decision) = read_decision(&tx, &render.decision)? else {
                return Ok(RenderedPage::Gone);
            };
            if decision.status != DecisionStatus::Pending || !decision.live(now_ms) {
                return Ok(RenderedPage::Gone);
            }
            let changed = decision
                .pages_total
                .is_some_and(|total| total != render.pages)
                || decision
                    .seen(render.page)
                    .is_some_and(|seen| !same_digest(&seen.hash, &render.hash));
            if changed {
                tx.execute(
                    "UPDATE decisions SET pages_total = NULL, pages = '[]', excluded = '[]'
                     WHERE id = ?1",
                    params![render.decision],
                )
                .map_err(|e| map_sql_state(STORE, &e))?;
                tx.commit().map_err(|e| map_sql_state(STORE, &e))?;
                return Ok(RenderedPage::Changed);
            }
            let elsewhere = decision
                .pages
                .iter()
                .filter(|seen| seen.page != render.page)
                .any(|seen| seen.items.iter().any(|id| render.items.contains(id)));
            if elsewhere {
                return Ok(RenderedPage::Duplicate);
            }
            decision.pages.retain(|seen| seen.page != render.page);
            decision.pages.push(SeenPage {
                page: render.page,
                hash: render.hash.clone(),
                items: render.items.clone(),
            });
            decision.pages.sort_by_key(|seen| seen.page);
            decision.pages_total = Some(render.pages);
            let cap = decision.created_ms.saturating_add(MAX_DECISION_LIFE_MS);
            decision.expires_ms = decision
                .expires_ms
                .max(now_ms.saturating_add(render.ttl_ms).min(cap));
            tx.execute(
                "UPDATE decisions SET pages_total = ?2, pages = ?3, expires_ms = ?4 WHERE id = ?1",
                params![
                    render.decision,
                    render.pages,
                    json_text(&decision.pages)?,
                    decision.expires_ms,
                ],
            )
            .map_err(|e| map_sql_state(STORE, &e))?;
            tx.execute(
                "UPDATE logins SET expires_ms = MAX(expires_ms, ?3) WHERE id = ?1 AND decision = ?2",
                params![render.login, render.decision, decision.expires_ms],
            )
            .map_err(|e| map_sql_state(STORE, &e))?;
            tx.commit().map_err(|e| map_sql_state(STORE, &e))?;
            Ok(RenderedPage::Recorded(Box::new(decision)))
        })
    }

    fn decide(
        &self,
        decision: &str,
        login: &str,
        browser_hash: &str,
        choice: &PageChoice,
        now_ms: i64,
    ) -> StateResult<DecidedPage> {
        self.decide_as(decision, Some((login, browser_hash)), choice, now_ms)
    }

    fn decide_local(
        &self,
        decision: &str,
        choice: &PageChoice,
        now_ms: i64,
    ) -> StateResult<DecidedPage> {
        self.decide_as(decision, None, choice, now_ms)
    }

    fn for_call(&self, command: &str, input_digest: &str) -> StateResult<Vec<Decision>> {
        check_blocking(STORE)?;
        self.with(|conn| {
            let mut stmt = conn
                .prepare(&format!(
                    "SELECT {DECISION_COLUMNS} FROM decisions
                     WHERE command = ?1 AND input_digest = ?2 ORDER BY created_ms DESC, id"
                ))
                .map_err(|e| map_sql_state(STORE, &e))?;
            let rows = stmt
                .query_map(params![command, input_digest], decision_row)
                .map_err(|e| map_sql_state(STORE, &e))?;
            let mut found = Vec::new();
            for row in rows {
                if let Ok(Some(decision)) =
                    checked(Some(row.map_err(|e| map_sql_state(STORE, &e))?))
                {
                    found.push(decision);
                }
            }
            Ok(found)
        })
    }

    fn pending_for(
        &self,
        namespace: &str,
        subject: &str,
        now_ms: i64,
    ) -> StateResult<Vec<Decision>> {
        check_blocking(STORE)?;
        self.with(|conn| {
            let mut stmt = conn
                .prepare(&format!(
                    "SELECT {DECISION_COLUMNS} FROM decisions
                     WHERE status = 'pending' AND expires_ms > ?1 ORDER BY created_ms, id"
                ))
                .map_err(|e| map_sql_state(STORE, &e))?;
            let rows = stmt
                .query_map(params![now_ms], decision_row)
                .map_err(|e| map_sql_state(STORE, &e))?;
            let mut found = Vec::new();
            for row in rows {
                let Ok(Some(decision)) = checked(Some(row.map_err(|e| map_sql_state(STORE, &e))?))
                else {
                    continue;
                };
                if decision.for_.namespace == namespace && decision.for_.subject == subject {
                    found.push(decision);
                }
            }
            Ok(found)
        })
    }
}
