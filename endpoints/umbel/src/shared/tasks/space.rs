//! The space a task runs in, as the shared store reads it (#3011): the one its call names, the
//! access check's refusal of it, and the row's own, read without its result.

use rusqlite::{Connection, OptionalExtension, params};
use serde_json::Value;

use afd::CommandError;
use afd::server::tasks::TaskStoreError;

use super::sql_error;

/// The access check's refusal of `caller` in `space`, if it refuses it, with its exemptions:
/// the operator and an un-narrowed caller of mode `none` are not refused here, as the access
/// check middleware does not refuse them (`src/middleware.rs`, `access_check`).
pub(super) fn refused_for(
    config: &crate::Config,
    space: &str,
    caller: &crate::access::Caller,
) -> Option<CommandError> {
    if !caller.gets_one_answer() && caller.narrowing() == &crate::access::Narrowing::None {
        return None;
    }
    crate::access::reader_filter(config, space, caller).err()
}

/// `TASK_SPACES_UNSUPPORTED` (phase 5 section 10.5): a call naming `spaces` (one or more) cannot
/// run as a task, since a task records one space and its readers are checked against that one.
pub(crate) fn spaces_not_a_task() -> CommandError {
    CommandError::new(
        TASK_SPACES_UNSUPPORTED,
        "A call that names its spaces as `spaces` cannot run as a task: a task records one space",
    )
    .with_suggestion("Call it without the tasks extension, or once per space with `space`.")
    .with_retryable(false)
}

/// The code of [`spaces_not_a_task`].
pub(crate) const TASK_SPACES_UNSUPPORTED: &str = "TASK_SPACES_UNSUPPORTED";

/// The space a call names: its `space` input when it is a well-formed space id, else the default
/// space. AFD validated the input first, so this is the space the command runs in; `create_for`
/// refuses a space the caller may not read with the access check's own answer, and `get_for`
/// checks the same space on every poll.
pub(super) fn space_of(input: &Value, default_space: &str) -> String {
    input
        .get("space")
        .and_then(Value::as_str)
        .filter(|space| is_space_id(space))
        .unwrap_or(default_space)
        .to_owned()
}

fn is_space_id(text: &str) -> bool {
    let mut bytes = text.bytes();
    matches!(bytes.next(), Some(b'a'..=b'z'))
        && text.len() <= 63
        && bytes.all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-'))
}

/// The space of the task `id` of `owner_key`, read without its result, if there is one.
pub(super) fn space_of_row(
    connection: &Connection,
    id: &str,
    owner_key: &str,
) -> Result<Option<String>, TaskStoreError> {
    connection
        .query_row(
            "SELECT space FROM tasks2 WHERE id = ?1 AND owner_key = ?2",
            params![id, owner_key],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| sql_error(&error))
}
