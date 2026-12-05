//! Test doubles shared by the integration tests.

#[cfg(feature = "test-doubles")]
#[allow(unreachable_pub, unused_imports)]
pub use loam_mail::doubles::{gmail, http, imap, smtp};

#[cfg(not(feature = "test-doubles"))]
#[allow(unreachable_pub)]
#[path = "../../src/doubles/gmail.rs"]
pub mod gmail;

#[cfg(not(feature = "test-doubles"))]
#[allow(unreachable_pub)]
#[path = "../../src/doubles/http.rs"]
pub mod http;

#[cfg(not(feature = "test-doubles"))]
#[allow(unreachable_pub)]
#[path = "../../src/doubles/imap.rs"]
pub mod imap;

#[cfg(not(feature = "test-doubles"))]
#[allow(unreachable_pub)]
#[path = "../../src/doubles/smtp.rs"]
pub mod smtp;

pub mod private;

#[allow(unreachable_pub)]
pub mod synced;

#[allow(unreachable_pub)]
pub mod batch;

#[allow(unreachable_pub)]
pub mod settle;

#[allow(unreachable_pub)]
pub mod parts;
