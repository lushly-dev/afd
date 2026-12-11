//! The event log: a projection of the journal, one stream and one cursor set per space
//! (specification section 6).
//!
//! The journal is the source of truth; an event stream can always be rebuilt from it. The files
//! are the workspace's event log (`umbel-store-embedded`'s `FileEventLog`): journal writes under
//! the workspace lock, each stream's under its own, reads under none (D230).

mod cursor;
mod error;
mod event;
mod projection;
mod projector;
mod store;

pub use cursor::Cursor;
pub use error::INVALID_CURSOR;
pub use event::{Changes, ChangesStore, EVENT_VERSION, Event, RECORD_KEY, RecordRef};
pub use projector::{RepairReport, RepairedSpace};

pub(crate) use error::{EventsError, invalid_cursor, retired_cursor};
pub(crate) use event::{CHANGES_KEY, candidate_space};
#[cfg(feature = "store-postgres")]
pub(crate) use projection::event_of;
pub(crate) use projection::{HostProjection, access_of, entry_of};
pub(crate) use projector::{ProjectingSink, Projector};
pub(crate) use store::{read_as_in as read_cursor_as, valid_consumer, write_in as write_cursor};
