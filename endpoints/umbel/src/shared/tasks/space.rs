//! The space and reader filter a task runs under, as the shared store reads them (#3011, epic
//! #2497): the space its call names, the access check's reader filter for it, and its refusal.
//! The row's own space and recorded reader digests are read without its result by the store
//! (`TaskStore::get`'s access check).

use serde_json::Value;

use afd::CommandError;
use umbel_store::ReaderFilter;

/// The reader filter of `caller` in `space`, or `Ok(None)` for the access check's exemptions:
/// the operator and an un-narrowed caller of mode `none` are not filtered here, as the access
/// check middleware does not refuse them (`src/middleware.rs`, `access_check`).
pub(super) fn filter_for(
    config: &crate::Config,
    space: &str,
    caller: &crate::access::Caller,
) -> Result<Option<ReaderFilter>, CommandError> {
    if !caller.gets_one_answer() && caller.narrowing() == &crate::access::Narrowing::None {
        return Ok(None);
    }
    crate::access::reader_filter(config, space, caller).map(Some)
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
