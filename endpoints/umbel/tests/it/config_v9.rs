//! `umbel.toml`, configuration version 9 (D142, version 6 in the phase 6 specification until
//! D170 gave it the next free number): `[backends.<id>]`, `[keyring]`, `[deployment]`,
//! `store.max_freeze_minutes`, `spaces.<id>.backend` and a collection's `source`, each rule of
//! the phase 6 specification section 2.1 refused naming its key; versions 1 to 8 refusing the
//! keys and reading as version 9 with every space embedded; `umbel init` writing version 9; and
//! the schema file accepting and refusing the same files. Nothing acts on the keys yet.
use std::fs;
use std::path::{Path, PathBuf};

use jsonschema::Validator;
use serde_json::{Value, json};
use umbel::workspace::{
    BackendsConfig, CollectionSource, Config, ConfigFile, DEFAULT_MAX_FREEZE_MINUTES,
    DEFAULT_PG_PORT, DEFAULT_POOL_SIZE, DEFAULT_RECOVERY_DAYS, DEFAULT_ROTATE_HOURS,
    DEFAULT_STATEMENT_TIMEOUT_MS, EMBEDDED_BACKEND, Endpoint, Instances, KeyServiceKind,
    KeyringConfig, Secret, SpaceId, Workspace, WorkspaceError,
};

fn read(text: &str) -> Result<Config, WorkspaceError> {
    ConfigFile::parse_retired(text)?.into_config(Path::new("/w/example"))
}

/// The refusal of `text`, which must be `WORKSPACE_CONFIG_INVALID` naming exactly `key`.
#[track_caller]
fn invalid(text: &str, key: &str) -> WorkspaceError {
    // The messages name the key, never the file: some files hold a test password, which a
    // failure would otherwise print.
    let error = read(text).expect_err(key);
    assert_eq!(
        error.code(),
        "WORKSPACE_CONFIG_INVALID",
        "refusing {key}: {error}"
    );
    assert_eq!(error.key(), Some(key), "refusing {key}: {error}");
    error
}

/// A workspace holding `text` as its `umbel.toml`, held until the caller drops the directory.
fn workspace_root(text: &str) -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("ws");
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("umbel.toml"), text).unwrap();
    (dir, root)
}

const TCP: &str = "[backends.main]\nkind = \"postgres\"\nhost = \"db.internal.example\"\ndatabase = \"umbel\"\nuser = \"umbel_runtime\"\npassword_file = \"/run/secrets/umbel-runtime\"\n";
const FILES_KEYRING: &str = "[keyring]\nkind = \"files\"\n";

/// Version 9's keys, at the one version the host reads (D259).
fn v9(body: &str) -> String {
    format!("config_version = 10\n\n{body}")
}

fn space(id: &str) -> SpaceId {
    SpaceId::parse(id).unwrap()
}

#[test]
fn a_postgres_instance_reads_with_its_defaults() {
    let config = read(&v9(&format!(
        "{TCP}{FILES_KEYRING}\n[spaces.alpha]\nbackend = \"main\"\n"
    )))
    .unwrap();
    let backends = &config.backends;
    assert_eq!(backends.backends.len(), 1);
    let main = &backends.backends[0];
    assert_eq!(main.id, "main");
    assert_eq!(
        main.connection.endpoint,
        Endpoint::Tcp {
            host: "db.internal.example".to_owned(),
            port: DEFAULT_PG_PORT
        }
    );
    assert_eq!(
        main.connection.password,
        Some(Secret::File("/run/secrets/umbel-runtime".to_owned()))
    );
    assert_eq!(
        (main.pool_size, main.statement_timeout_ms),
        (DEFAULT_POOL_SIZE, DEFAULT_STATEMENT_TIMEOUT_MS)
    );
    assert_eq!(
        (main.rotate_hours, main.recovery_days),
        (DEFAULT_ROTATE_HOURS, DEFAULT_RECOVERY_DAYS)
    );
    assert_eq!((DEFAULT_ROTATE_HOURS, DEFAULT_RECOVERY_DAYS), (24, 30));
    assert_eq!(backends.keyring, Some(KeyringConfig::Files));
    assert_eq!(backends.instances, Instances::Single);
    assert_eq!(backends.max_freeze_minutes, DEFAULT_MAX_FREEZE_MINUTES);
    assert_eq!(backends.backend_of(&space("alpha")), "main");
    assert_eq!(backends.backend_of(&space("main")), EMBEDDED_BACKEND);
    // Naming the embedded backend is the default said aloud.
    let named = read(&v9("[spaces.alpha]\nbackend = \"embedded\"\n")).unwrap();
    assert_eq!(named.backends, BackendsConfig::default());
}

#[test]
fn a_socket_needs_no_password_and_every_setting_has_its_range() {
    let config = read(&v9(
        "[backends.local]\nkind = \"postgres\"\nsocket = \"/run/postgresql\"\ndatabase = \"umbel\"\nuser = \"umbel\"\npool_size = 256\nstatement_timeout_ms = 1000\n[backends.local.epochs]\nrotate_hours = 168\nrecovery_days = 1\n\n[store]\nmax_freeze_minutes = 1440\n",
    ))
    .unwrap();
    let local = &config.backends.backends[0];
    assert_eq!(
        local.connection.endpoint,
        Endpoint::Socket("/run/postgresql".to_owned())
    );
    assert_eq!(local.connection.password, None);
    assert_eq!((local.pool_size, local.statement_timeout_ms), (256, 1000));
    assert_eq!((local.rotate_hours, local.recovery_days), (168, 1));
    assert_eq!(config.backends.max_freeze_minutes, 1440);
    for (setting, key) in [
        ("pool_size = 0", "backends.main.pool_size"),
        ("pool_size = 257", "backends.main.pool_size"),
        (
            "statement_timeout_ms = 999",
            "backends.main.statement_timeout_ms",
        ),
        (
            "statement_timeout_ms = 600001",
            "backends.main.statement_timeout_ms",
        ),
        ("port = 0", "backends.main.port"),
        ("port = 65536", "backends.main.port"),
    ] {
        invalid(&v9(&format!("{TCP}{setting}\n")), key);
    }
    for (setting, key) in [
        ("rotate_hours = 0", "backends.main.epochs.rotate_hours"),
        ("rotate_hours = 169", "backends.main.epochs.rotate_hours"),
        ("recovery_days = 0", "backends.main.epochs.recovery_days"),
        ("recovery_days = 91", "backends.main.epochs.recovery_days"),
    ] {
        invalid(
            &v9(&format!("{TCP}[backends.main.epochs]\n{setting}\n")),
            key,
        );
    }
    for minutes in ["4", "1441"] {
        invalid(
            &v9(&format!("[store]\nmax_freeze_minutes = {minutes}\n")),
            "store.max_freeze_minutes",
        );
    }
}

#[test]
fn a_backend_id_is_a_space_id_and_embedded_is_reserved() {
    let body = |id: &str| TCP.replace("[backends.main]", &format!("[backends.{id}]"));
    invalid(&v9(&body("embedded")), "backends.embedded");
    invalid(&v9(&body("\"Main\"")), "backends.Main");
    invalid(&v9(&body("\"1db\"")), "backends.1db");
    read(&v9(&body("db-2"))).unwrap();
}

#[test]
fn a_connection_names_one_endpoint_and_its_secrets_one_way() {
    // kind is postgres.
    invalid(
        &v9(&TCP.replace("\"postgres\"", "\"mysql\"")),
        "backends.main.kind",
    );
    invalid(
        &v9(&TCP.replace("kind = \"postgres\"\n", "")),
        "backends.main.kind",
    );
    // Exactly one of host and socket; port only with host.
    invalid(
        &v9(&format!("{TCP}socket = \"/run/postgresql\"\n")),
        "backends.main.socket",
    );
    invalid(
        &v9(&TCP.replace("host = \"db.internal.example\"\n", "")),
        "backends.main.host",
    );
    let socket = TCP.replace(
        "host = \"db.internal.example\"",
        "socket = \"/run/postgresql\"",
    );
    invalid(&v9(&format!("{socket}port = 5432\n")), "backends.main.port");
    invalid(
        &v9(&socket.replace("\"/run/postgresql\"", "\"run/postgresql\"")),
        "backends.main.socket",
    );
    invalid(
        &v9(&TCP.replace("db.internal.example", "db/internal")),
        "backends.main.host",
    );
    // database and user are required.
    invalid(
        &v9(&TCP.replace("database = \"umbel\"\n", "")),
        "backends.main.database",
    );
    invalid(
        &v9(&TCP.replace("user = \"umbel_runtime\"\n", "")),
        "backends.main.user",
    );
    invalid(
        &v9(&TCP.replace("\"umbel_runtime\"", "\"a b\"")),
        "backends.main.user",
    );
    // Over TCP the runtime role needs a password, from a file or a variable, never both.
    let no_password = TCP.replace("password_file = \"/run/secrets/umbel-runtime\"\n", "");
    invalid(&v9(&no_password), "backends.main.password_file");
    read(&v9(&format!(
        "{no_password}password_env = \"UMBEL_DB_PASSWORD\"\n"
    )))
    .unwrap();
    invalid(
        &v9(&format!("{TCP}password_env = \"UMBEL_DB_PASSWORD\"\n")),
        "backends.main.password_env",
    );
    invalid(
        &v9(&format!("{no_password}password_env = \"hunter2!\"\n")),
        "backends.main.password_env",
    );
    invalid(
        &v9(&TCP.replace("/run/secrets/umbel-runtime", "state/keys/db")),
        "backends.main.password_file",
    );
    invalid(
        &v9(&TCP.replace("/run/secrets/umbel-runtime", "../secrets/db")),
        "backends.main.password_file",
    );
    // A literal password does not exist.
    let error = invalid(
        &v9(&format!("{no_password}password = \"hunter2\"\n")),
        "backends.main.password",
    );
    assert!(error.message().contains("is not a known key"), "{error}");
    // The admin role: its password needs admin_user, and over TCP admin_user needs its password.
    invalid(
        &v9(&format!("{TCP}admin_password_env = \"UMBEL_ADMIN\"\n")),
        "backends.main.admin_user",
    );
    invalid(
        &v9(&format!("{TCP}admin_user = \"umbel_admin\"\n")),
        "backends.main.admin_password_file",
    );
    read(&v9(&format!(
        "{TCP}admin_user = \"umbel_admin\"\nadmin_password_env = \"UMBEL_ADMIN\"\n"
    )))
    .unwrap();
    read(&v9(&format!("{socket}admin_user = \"umbel_admin\"\n"))).unwrap();
    // ca_file follows phase 5's file-path rules.
    read(&v9(&format!("{TCP}ca_file = \"certs/db-ca.pem\"\n"))).unwrap();
    invalid(
        &v9(&format!("{TCP}ca_file = \"state/db-ca.pem\"\n")),
        "backends.main.ca_file",
    );
    // A key the tables do not hold is unknown, at every depth.
    for (extra, key) in [
        ("sslmode = \"disable\"\n", "backends.main.sslmode"),
        (
            "[backends.main.epochs]\nkeep = 1\n",
            "backends.main.epochs.keep",
        ),
    ] {
        let error = invalid(&v9(&format!("{TCP}{extra}")), key);
        assert!(error.message().contains("is not a known key"), "{error}");
    }
}

const KEY_SERVICE: &str = "[keyring.key_service]\nkind = \"pkcs11\"\nmodule = \"/usr/lib/pkcs11/vendor-pkcs11.so\"\ntoken_label = \"umbel\"\npin_file = \"/run/secrets/umbel-hsm-pin\"\ndeletion_delay_days = 0\n";

fn pg_keyring(service: &str) -> String {
    format!(
        "[keyring]\nkind = \"postgres\"\nhost = \"keys.internal.example\"\ndatabase = \"umbel_keys\"\nuser = \"umbel_keys_runtime\"\npassword_file = \"/run/secrets/umbel-keys\"\n\n{service}"
    )
}

#[test]
fn a_keyring_is_files_or_postgres_with_a_key_service_that_states_its_delay() {
    let config = read(&v9(&pg_keyring(KEY_SERVICE))).unwrap();
    let Some(KeyringConfig::Postgres { key_service, .. }) = &config.backends.keyring else {
        panic!("{:?}", config.backends.keyring);
    };
    assert_eq!(key_service.kind, KeyServiceKind::Pkcs11);
    assert_eq!(key_service.deletion_delay_days, 0);
    assert_eq!(
        read(&v9(&pg_keyring(&KEY_SERVICE.replace("= 0", "= 365"))))
            .unwrap()
            .backends
            .keyring
            .map(|keyring| match keyring {
                KeyringConfig::Postgres { key_service, .. } => key_service.deletion_delay_days,
                KeyringConfig::Files => 0,
            }),
        Some(365)
    );
    // deletion_delay_days is required, with no default, and 0 to 365.
    let error = invalid(
        &v9(&pg_keyring(
            &KEY_SERVICE.replace("deletion_delay_days = 0\n", ""),
        )),
        "keyring.key_service.deletion_delay_days",
    );
    assert!(error.message().contains("is required"), "{error}");
    invalid(
        &v9(&pg_keyring(&KEY_SERVICE.replace("= 0", "= 366"))),
        "keyring.key_service.deletion_delay_days",
    );
    invalid(
        &v9(&pg_keyring(&KEY_SERVICE.replace("= 0", "= -1"))),
        "keyring.key_service.deletion_delay_days",
    );
    // kind = "postgres" requires a key service (D149).
    invalid(&v9(&pg_keyring("")), "keyring.key_service");
    // pkcs11 needs its library, its token and its PIN, the PIN one way only.
    for (line, key) in [
        (
            "module = \"/usr/lib/pkcs11/vendor-pkcs11.so\"\n",
            "keyring.key_service.module",
        ),
        (
            "token_label = \"umbel\"\n",
            "keyring.key_service.token_label",
        ),
        (
            "pin_file = \"/run/secrets/umbel-hsm-pin\"\n",
            "keyring.key_service.pin_file",
        ),
    ] {
        invalid(&v9(&pg_keyring(&KEY_SERVICE.replace(line, ""))), key);
    }
    invalid(
        &v9(&pg_keyring(&format!(
            "{KEY_SERVICE}pin_env = \"UMBEL_PIN\"\n"
        ))),
        "keyring.key_service.pin_env",
    );
    let error = invalid(
        &v9(&pg_keyring(&format!("{KEY_SERVICE}pin = \"1234\"\n"))),
        "keyring.key_service.pin",
    );
    assert!(error.message().contains("is not a known key"), "{error}");
    invalid(
        &v9(&pg_keyring(&KEY_SERVICE.replace(
            "\"umbel\"",
            "\"a-token-label-longer-than-32-bytes\"",
        ))),
        "keyring.key_service.token_label",
    );
    // key_service.kind is pkcs11; test exists only in testkit builds.
    invalid(
        &v9(&pg_keyring(&KEY_SERVICE.replace("\"pkcs11\"", "\"kms\""))),
        "keyring.key_service.kind",
    );
    let test = v9(&pg_keyring(
        "[keyring.key_service]\nkind = \"test\"\ndeletion_delay_days = 0\n",
    ));
    if cfg!(feature = "testkit") {
        read(&test).unwrap();
    } else {
        invalid(&test, "keyring.key_service.kind");
    }
    // The keyring's kind, and a files keyring holds nothing else.
    invalid(&v9("[keyring]\nkind = \"vault\"\n"), "keyring.kind");
    invalid(&v9("[keyring]\n"), "keyring.kind");
    invalid(
        &v9("[keyring]\nkind = \"files\"\nhost = \"keys.internal.example\"\n"),
        "keyring.host",
    );
    // The keyring's connection follows the backends' rules.
    invalid(
        &v9(&pg_keyring(KEY_SERVICE).replace("password_file = \"/run/secrets/umbel-keys\"\n", "")),
        "keyring.password_file",
    );
    let error = invalid(
        &v9(&format!("{FILES_KEYRING}pool_size = 4\n")),
        "keyring.pool_size",
    );
    assert!(error.message().contains("is not a known key"), "{error}");
}

#[test]
fn a_space_names_a_declared_backend_and_a_postgres_space_needs_a_keyring() {
    invalid(
        &v9("[spaces.alpha]\nbackend = \"main\"\n"),
        "spaces.alpha.backend",
    );
    invalid(
        &v9(&format!("{TCP}\n[spaces.alpha]\nbackend = \"main\"\n")),
        "keyring",
    );
    invalid(
        &v9(&format!(
            "{TCP}{FILES_KEYRING}\n[spaces.alpha]\nbackend = 3\n"
        )),
        "spaces.alpha.backend",
    );
    // A backend nothing names needs no keyring.
    read(&v9(TCP)).unwrap();
    // deployment.state names a declared instance, and needs a keyring too.
    invalid(&v9("[deployment]\nstate = \"main\"\n"), "deployment.state");
    invalid(
        &v9(&format!("{TCP}[deployment]\nstate = \"main\"\n")),
        "keyring",
    );
    invalid(
        &v9(&format!(
            "{TCP}{FILES_KEYRING}[deployment]\nstate = \"embedded\"\n"
        )),
        "deployment.state",
    );
    invalid(
        &v9("[deployment]\ninstances = \"many\"\n"),
        "deployment.instances",
    );
    let error = invalid(&v9("[deployment]\nregion = \"eu\"\n"), "deployment.region");
    assert!(error.message().contains("is not a known key"), "{error}");
}

#[test]
fn a_collection_reads_from_files_or_from_the_store() {
    let text = |source: &str| {
        v9(&format!(
            "[spaces.alpha.collections.guides]\nroot = \"content/guides\"\nsource = \"{source}\"\n[spaces.alpha.collections.src]\nroot = \"src\"\nkind = \"code\"\nsource = \"{source}\"\n"
        ))
    };
    let store = read(&text("store")).unwrap().backends;
    for collection in ["guides", "src"] {
        assert_eq!(
            store.source_of(&space("alpha"), collection),
            CollectionSource::Store
        );
    }
    let files = read(&text("files")).unwrap().backends;
    assert_eq!(
        files.source_of(&space("alpha"), "guides"),
        CollectionSource::Files
    );
    assert_eq!(files, BackendsConfig::default());
    invalid(&text("git"), "spaces.alpha.collections.guides.source");
    // root stays required: the default folder for sources-import and sources-export.
    invalid(
        &v9("[spaces.alpha.collections.guides]\nsource = \"store\"\n"),
        "spaces.alpha.collections.guides.root",
    );
}

// A store-held collection's folder is the operator's alone, and the host gates it by collection:
// a collection of another space whose root reaches the same files is refused, either way round.
#[test]
fn no_collection_of_another_space_may_overlap_a_store_held_root() {
    let held = "default_space = \"alpha\"\n[spaces.alpha.collections.guides]\nroot = \"content/guides\"\nsource = \"store\"\n";
    for root in ["content", "content/guides", "content/guides/old"] {
        invalid(
            &v9(&format!(
                "{held}[spaces.beta.collections.all]\nroot = \"{root}\"\n"
            )),
            "spaces.beta.collections.all.root",
        );
    }
    // A sibling folder is not the same files.
    read(&v9(&format!(
        "{held}[spaces.beta.collections.other]\nroot = \"content/other\"\n"
    )))
    .unwrap();
    // Two collections read from their files may still share a folder across spaces.
    read(&v9(
        "default_space = \"alpha\"\n[spaces.alpha.collections.a]\nroot = \"content\"\n[spaces.beta.collections.b]\nroot = \"content\"\n",
    ))
    .unwrap();
}

// The same as resolved: another space's root that is a link to the folder a store-held root will
// be made in, before that root exists.
#[cfg(unix)]
#[test]
fn a_link_to_where_a_store_held_root_will_be_is_an_overlap() {
    let text = v9(
        "default_space = \"alpha\"\n[spaces.alpha.collections.guides]\nroot = \"content/guides\"\nsource = \"store\"\n[spaces.beta.collections.mirror]\nroot = \"mirror\"\n",
    );
    let (_dir, root) = workspace_root(&text);
    fs::create_dir_all(root.join("content")).unwrap();
    std::os::unix::fs::symlink("content", root.join("mirror")).unwrap();
    let error = ConfigFile::parse_retired(&text)
        .unwrap()
        .into_config(&root)
        .expect_err("the link reaches the store-held folder");
    assert_eq!(
        error.key(),
        Some("spaces.beta.collections.mirror.root"),
        "{error}"
    );
}

// Within its own space too, before the held root exists; and plugins' pack overrides; and a
// collection named as the person's own, whose file is the source, cannot be store-held.
#[cfg(unix)]
#[test]
fn a_store_held_root_is_apart_from_every_other_root_and_from_packs() {
    let held = "[spaces.alpha.collections.guides]\nroot = \"content/guides\"\nsource = \"store\"\n";
    let text = v9(&format!(
        "{held}[spaces.alpha.collections.mirror]\nroot = \"mirror\"\n"
    ));
    let (_dir, root) = workspace_root(&text);
    fs::create_dir_all(root.join("content")).unwrap();
    std::os::unix::fs::symlink("content", root.join("mirror")).unwrap();
    let error = ConfigFile::parse_retired(&text)
        .unwrap()
        .into_config(&root)
        .expect_err("the link reaches the store-held folder");
    assert_eq!(
        error.key(),
        Some("spaces.alpha.collections.mirror.root"),
        "{error}"
    );

    invalid(
        &v9(
            "[spaces.alpha.collections.guides]\nroot = \"spaces/alpha/packs/p\"\nsource = \"store\"\n",
        ),
        "spaces.alpha.collections.guides.root",
    );
    invalid(
        &v9("[spaces.alpha.collections.guides]\nroot = \"spaces\"\nsource = \"store\"\n"),
        "spaces.alpha.collections.guides.root",
    );
    invalid(
        &v9(
            "[spaces.alpha]\nperson = \"human:ada\"\n[spaces.alpha.collections.guides]\nroot = \"content/guides\"\nsource = \"store\"\nown = true\n",
        ),
        "spaces.alpha.collections.guides.own",
    );
}

#[test]
fn the_doctor_refuses_what_opening_refuses_naming_the_same_key() {
    for (text, key) in [
        (
            v9("[spaces.alpha]\nbackend = \"main\"\n"),
            "spaces.alpha.backend",
        ),
        (v9(&pg_keyring("")), "keyring.key_service"),
        (
            v9("[store]\nmax_freeze_minutes = 4\n"),
            "store.max_freeze_minutes",
        ),
    ] {
        invalid(&text, key);
        let (_dir, root) = workspace_root(&text);
        let report = umbel::doctor::run(root);
        let failed = report
            .checks
            .iter()
            .find(|check| check.status == umbel::doctor::CheckStatus::Fail)
            .unwrap_or_else(|| panic!("the doctor passes {text}"));
        assert!(failed.message.contains(key), "{failed:?}");
    }
}

// ── instances = "shared" ───────────────────────────────────────────────────────────────────────

fn shared() -> Value {
    example("workspace-config.v9.shared.json")
}

fn as_toml(instance: &Value) -> String {
    toml::to_string(&toml::Value::try_from(instance).unwrap()).unwrap()
}

fn edited(edit: impl FnOnce(&mut Value)) -> String {
    let mut value = shared();
    edit(&mut value);
    as_toml(&value)
}

#[test]
fn a_shared_deployment_is_postgres_throughout_and_hosted() {
    let config = read(&as_toml(&shared())).unwrap();
    assert_eq!(config.backends.instances, Instances::Shared);
    assert_eq!(config.backends.state.as_deref(), Some("main"));
    // shared needs state.
    invalid(
        &edited(|v| {
            v["deployment"].as_object_mut().unwrap().remove("state");
        }),
        "deployment.state",
    );
    // Every space on a postgres instance (D145), the default space included.
    invalid(
        &edited(|v| {
            v["spaces"]["beta"] = json!({});
            v["default_space"] = json!("alpha");
        }),
        "spaces.beta.backend",
    );
    invalid(
        &edited(|v| v["spaces"]["alpha"]["backend"] = json!("embedded")),
        "spaces.alpha.backend",
    );
    invalid(
        &edited(|v| {
            v.as_object_mut().unwrap().remove("spaces");
        }),
        "spaces.main.backend",
    );
    // Every collection held in the store (D146).
    invalid(
        &edited(|v| {
            v["spaces"]["alpha"]["collections"]["guides"]
                .as_object_mut()
                .unwrap()
                .remove("source");
        }),
        "spaces.alpha.collections.guides.source",
    );
    // A postgres keyring (D149).
    invalid(
        &edited(|v| v["keyring"] = json!({ "kind": "files" })),
        "keyring.kind",
    );
    invalid(
        &edited(|v| {
            v.as_object_mut().unwrap().remove("keyring");
        }),
        "keyring",
    );
    // A hosted mode: mode none's token is one machine's loopback secret.
    let error = invalid(
        &edited(|v| {
            let object = v.as_object_mut().unwrap();
            object.remove("auth");
            object.remove("http");
            object["principal"] = json!({ "on_behalf_of": "local" });
        }),
        "auth.mode",
    );
    assert!(error.message().contains("oauth"), "{error}");
    // single admits what shared refuses.
    read(&edited(|v| {
        v["deployment"]["instances"] = json!("single");
        v["keyring"] = json!({ "kind": "files" });
        v["spaces"]["beta"] = json!({});
        v["default_space"] = json!("alpha");
    }))
    .unwrap();
}

// ── Older versions ─────────────────────────────────────────────────────────────────────────────

#[test]
fn versions_1_to_8_read_as_version_9_with_every_space_embedded() {
    for version in 1..=8 {
        let config = read(&format!("config_version = {version}\n")).unwrap();
        assert_eq!(config.backends, BackendsConfig::default(), "{version}");
        assert_eq!(config.backends.backend_of(&space("main")), EMBEDDED_BACKEND);
        assert_eq!(config.backends.max_freeze_minutes, 60);
    }
}

#[test]
fn versions_3_to_8_refuse_the_keys_and_keep_backend_reserved() {
    for version in 3..=8 {
        let head = format!("config_version = {version}\n\n");
        for (body, key) in [
            (TCP.to_owned(), "backends"),
            (FILES_KEYRING.to_owned(), "keyring"),
            ("[deployment]\ninstances = \"single\"\n".to_owned(), "deployment"),
            ("[store]\nmax_freeze_minutes = 30\n".to_owned(), "store.max_freeze_minutes"),
            (
                "[spaces.alpha.collections.guides]\nroot = \"content/guides\"\nsource = \"files\"\n"
                    .to_owned(),
                "spaces.alpha.collections.guides.source",
            ),
        ] {
            let error = invalid(&format!("{head}{body}"), key);
            assert!(
                error.message().contains("needs config_version = 9"),
                "{version}: {error}"
            );
        }
        // spaces.<id>.backend stays reserved, as before version 9: read, flagged by the doctor,
        // and never checked.
        let text = format!("{head}[spaces.alpha]\nbackend = \"anything\"\n");
        let config = read(&text).unwrap();
        assert_eq!(config.backends, BackendsConfig::default());
        let scan = ConfigFile::parse_retired(&text).unwrap().scan_keys();
        assert_eq!(scan.reserved, ["spaces.alpha.backend"], "{version}");
    }
    // At version 9 it is a key like any other.
    let scan = ConfigFile::parse_retired(&v9("[spaces.alpha]\nbackend = \"embedded\"\n"))
        .unwrap()
        .scan_keys();
    assert!(
        scan.reserved.is_empty() && scan.unknown.is_empty(),
        "{scan:?}"
    );
}

#[test]
fn a_key_of_the_same_spelling_elsewhere_stays_unknown() {
    for text in [
        v9("\"store.max_freeze_minutes\" = 5\n"),
        v9("\"spaces.alpha.backend\" = \"main\"\n"),
        v9("[spaces.alpha]\n\"collections.guides.source\" = \"store\"\n"),
    ] {
        let error = read(&text).expect_err(&text);
        assert_eq!(error.code(), "WORKSPACE_CONFIG_INVALID", "{text}: {error}");
        assert!(
            error.message().contains("is not a known key"),
            "{text}: {error}"
        );
    }
    // A `source` in its place but of the wrong type is a type error, not an unknown key.
    let error = invalid(
        &v9(
            "[spaces.alpha.collections.guides]\nroot = \"g\"\n[spaces.alpha.collections.guides.source]\n",
        ),
        "spaces.alpha.collections.guides.source",
    );
    assert!(error.message().contains("must be a string"), "{error}");
}

#[test]
fn umbel_init_writes_version_10() {
    assert_eq!(umbel::CONFIG_VERSION, 10);
    assert_eq!(umbel::CONFIG_VERSIONS, [10]);
    assert_eq!(umbel::RETIRED_CONFIG_VERSIONS, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("fresh");
    Workspace::init(&target, None).unwrap();
    let written: toml::Table = fs::read_to_string(target.join("umbel.toml"))
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(
        serde_json::to_value(written).unwrap(),
        example("workspace-config.v10.json")
    );
    let opened = Workspace::open(&target).unwrap();
    assert_eq!(opened.config().backends, BackendsConfig::default());
}

// ── The schema file ────────────────────────────────────────────────────────────────────────────

fn schemas_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("schemas")
}

fn read_json(path: &Path) -> Value {
    serde_json::from_str(&fs::read_to_string(path).unwrap())
        .unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

fn example(name: &str) -> Value {
    read_json(&schemas_dir().join("examples").join(name))
}

fn validator(version: u32) -> Validator {
    let schema = read_json(&schemas_dir().join(format!("workspace-config.v{version}.json")));
    jsonschema::meta::validate(&schema).unwrap();
    jsonschema::validator_for(&schema).unwrap()
}

const EXAMPLES: [&str; 3] = [
    "workspace-config.v9.json",
    "workspace-config.v9.backends.json",
    "workspace-config.v9.shared.json",
];

#[test]
fn the_version_9_examples_validate_and_open_and_each_schema_refuses_the_other() {
    let v9 = validator(9);
    for name in EXAMPLES {
        let instance = example(name);
        if let Err(error) = v9.validate(&instance) {
            panic!("{name}: {error}");
        }
        read(&as_toml(&instance)).unwrap_or_else(|error| panic!("{name}: {error}"));
    }
    let backends = read(&as_toml(&example("workspace-config.v9.backends.json")))
        .unwrap()
        .backends;
    assert_eq!(backends.backend_of(&space("alpha")), "main");
    assert_eq!(backends.max_freeze_minutes, 30);
    // Version 8's schema refuses the new keys, and version 9's a version 8 file.
    let v8 = validator(8);
    for name in &EXAMPLES[1..] {
        let mut lifted = example(name);
        lifted["config_version"] = json!(8);
        assert!(!v8.is_valid(&lifted), "{name}");
    }
    assert!(!v9.is_valid(&example("workspace-config.v8.json")));
    // Every version 8 file lifted to version 9 is a version 9 file: nothing was taken away.
    for name in ["workspace-config.v8.json", "workspace-config.v8.quota.json"] {
        let mut lifted = example(name);
        lifted["config_version"] = json!(9);
        if let Err(error) = v9.validate(&lifted) {
            panic!("{name}: {error}");
        }
    }
}

fn main(v: &mut Value) -> &mut serde_json::Map<String, Value> {
    v["backends"]["main"].as_object_mut().unwrap()
}

#[test]
fn the_version_9_schema_refuses_what_the_host_refuses() {
    let v9 = validator(9);
    let backends = example("workspace-config.v9.backends.json");
    let refused = |base: &Value, label: &str, edit: &dyn Fn(&mut Value)| {
        let mut value = base.clone();
        edit(&mut value);
        assert!(!v9.is_valid(&value), "the schema admits {label}");
        assert!(read(&as_toml(&value)).is_err(), "the host admits {label}");
    };
    refused(&backends, "an embedded entry", &|v| {
        v["backends"]["embedded"] = v["backends"]["main"].clone();
    });
    refused(&backends, "a literal password", &|v| {
        main(v).insert("password".into(), json!("hunter2"));
    });
    refused(&backends, "host and socket", &|v| {
        main(v).insert("host".into(), json!("db.internal.example"));
    });
    refused(&backends, "neither host nor socket", &|v| {
        main(v).remove("socket");
    });
    refused(&backends, "a TCP role without a password", &|v| {
        main(v).remove("socket");
        main(v).insert("host".into(), json!("db.internal.example"));
    });
    refused(&backends, "both password keys", &|v| {
        main(v).insert("password_file".into(), json!("/run/secrets/a"));
        main(v).insert("password_env".into(), json!("UMBEL_A"));
    });
    refused(&backends, "a pool of 257", &|v| {
        main(v).insert("pool_size".into(), json!(257));
    });
    refused(&backends, "a 91-day window", &|v| {
        v["backends"]["main"]["epochs"]["recovery_days"] = json!(91);
    });
    refused(&backends, "a 4-minute freeze", &|v| {
        v["store"]["max_freeze_minutes"] = json!(4);
    });
    refused(&backends, "a files keyring with a host", &|v| {
        v["keyring"]["host"] = json!("keys.internal.example");
    });
    refused(&backends, "a collection source of git", &|v| {
        v["spaces"]["alpha"]["collections"] = json!({ "g": { "root": "g", "source": "git" } });
    });
    let shared = shared();
    refused(&shared, "a key service without its delay", &|v| {
        v["keyring"]["key_service"]
            .as_object_mut()
            .unwrap()
            .remove("deletion_delay_days");
    });
    refused(&shared, "a postgres keyring without a key service", &|v| {
        v["keyring"].as_object_mut().unwrap().remove("key_service");
    });
    refused(&shared, "a literal PIN", &|v| {
        v["keyring"]["key_service"]["pin"] = json!("1234");
    });
    refused(&shared, "shared without state", &|v| {
        v["deployment"].as_object_mut().unwrap().remove("state");
    });
    refused(&shared, "shared with a files keyring", &|v| {
        v["keyring"] = json!({ "kind": "files" });
    });
    refused(&shared, "shared in mode none", &|v| {
        v["auth"]["mode"] = json!("none");
    });
}
