//! What the engine needs of Windows, behind safe functions (the engine's
//! specification, section 3.1): files and directories that only their owner
//! can use, what modes `0600` and `0700` are on Unix; accounts' sign-ins in
//! Windows Credential Manager; and a line read at the terminal unseen.
//!
//! The owner is the user this process runs as. Owner-only means that user
//! owns it and its access list grants nobody else anything, SYSTEM and
//! Administrators included, though an administrator can always take it, as
//! root can on Unix. It is the rule Loam's desktop host holds a `bearer_file`
//! to.
//!
//! Empty on every other platform.

#[cfg(windows)]
mod console;
#[cfg(windows)]
mod credential;
#[cfg(windows)]
mod owner;

#[cfg(windows)]
pub use console::read_line_hidden;
#[cfg(windows)]
pub use credential::{delete_credential, read_credential, write_credential};
#[cfg(windows)]
pub use owner::{create_dir, create_file, is_owner_only, restrict};
