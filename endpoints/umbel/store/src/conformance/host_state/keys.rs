//! Group `state_keys` (phase 6 sections 3.1 and 5.5): a key and a token are created once, under a
//! race among handles and processes, every caller receiving the same; a key is read without
//! being created; a name that is not one is refused.

use super::{StateCtx, StateEnv, StateStores, children};
use crate::conformance::v4::say;
use crate::conformance::{CaseResult, ensure, ensure_eq, pass, skip};
use crate::state::{KEY_BYTES, StateError, TOKEN_CHARS};

pub(super) const CASES: &[(&str, super::StateCaseFn)] = &[
    ("a_key_is_created_once_and_read_back", once),
    ("handles_racing_receive_one_key", handles),
    ("processes_racing_receive_one_key", processes),
    ("a_name_that_is_not_one_is_refused", refused),
];

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn once(env: &StateEnv<'_>) -> CaseResult {
    let (dir, s) = env.fresh()?;
    let k = &*s.keys;
    ensure_eq(
        k.read_key("attest").sctx("read_key")?,
        None,
        "absent before it is made",
    )?;
    let key = k.ensure_key("attest").sctx("ensure_key")?;
    ensure(key.len() >= KEY_BYTES, "at least the key length")?;
    ensure_eq(
        k.ensure_key("attest").sctx("ensure_key")?,
        key.clone(),
        "made once",
    )?;
    ensure_eq(
        k.read_key("attest").sctx("read_key")?,
        Some(key.clone()),
        "read back",
    )?;
    ensure(
        k.ensure_key("other").sctx("ensure_key")? != key,
        "another name, another key",
    )?;
    let token = k.ensure_token("http").sctx("ensure_token")?;
    ensure(
        token.len() == TOKEN_CHARS
            && token
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
        &format!("a token of {TOKEN_CHARS} lowercase hex characters: {token}"),
    )?;
    let other = env.open(dir.path())?;
    ensure_eq(
        other.keys.ensure_token("http").sctx("ensure_token")?,
        token,
        "another handle's token",
    )?;
    ensure_eq(
        other.keys.ensure_key("attest").sctx("ensure_key")?,
        key,
        "another handle's key",
    )?;
    pass()
}

fn handles(env: &StateEnv<'_>) -> CaseResult {
    let (dir, _s) = env.fresh()?;
    let handles: Vec<_> = (0..6)
        .map(|_| env.open(dir.path()))
        .collect::<Result<_, _>>()?;
    let keys = std::thread::scope(|scope| -> Result<Vec<String>, String> {
        let threads: Vec<_> = handles
            .iter()
            .map(|h| {
                scope.spawn(move || {
                    h.keys
                        .ensure_key("race")
                        .sctx("ensure_key")
                        .map(|k| hex(&k))
                })
            })
            .collect();
        threads
            .into_iter()
            .map(|t| t.join().map_err(|_| "a thread panicked".to_owned())?)
            .collect()
    })?;
    ensure(
        keys.windows(2).all(|w| w[0] == w[1]),
        "every racing handle receives one key",
    )?;
    pass()
}

/// The `key` child: ensure the key `race` and say it.
pub(super) fn key_child(stores: &StateStores) -> Result<(), String> {
    let key = stores.keys.ensure_key("race").sctx("ensure_key")?;
    say(&format!("UMBEL-KEY {}", hex(&key)))
}

fn processes(env: &StateEnv<'_>) -> CaseResult {
    let (dir, s) = env.fresh()?;
    let Some(outputs) = children(env, dir.path(), "key", 4, &[])? else {
        return skip("the backend supplied no spawn_writer");
    };
    let keys: Vec<&String> = outputs
        .iter()
        .flatten()
        .filter(|l| l.starts_with("UMBEL-KEY "))
        .collect();
    ensure_eq(keys.len(), 4, "every process answered")?;
    ensure(
        keys.windows(2).all(|w| w[0] == w[1]),
        "every racing process receives one key",
    )?;
    let mine = format!(
        "UMBEL-KEY {}",
        hex(&s.keys.ensure_key("race").sctx("ensure_key")?)
    );
    ensure_eq(keys[0].as_str(), mine.as_str(), "the parent reads the same")?;
    pass()
}

fn refused(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    for name in ["", "../http", "a/b", "a\\b", "a\0b", ".."] {
        let made = s.keys.ensure_key(name);
        ensure(
            matches!(made, Err(StateError::Invalid(_))),
            &format!("the name `{name}`: {made:?}"),
        )?;
        ensure(
            matches!(s.keys.ensure_token(name), Err(StateError::Invalid(_))),
            &format!("a token named `{name}`"),
        )?;
    }
    pass()
}
