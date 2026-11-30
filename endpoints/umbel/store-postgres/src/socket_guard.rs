//! Wire-level authentication guard for Unix domain socket connections (phase 6 specification,
//! section 4.2).
//!
//! Over TCP, `tokio-postgres` enforces SCRAM-SHA-256-PLUS via `ChannelBinding::Require`, which
//! rejects `trust`, cleartext `password` and `md5` before sending any password bytes. Over Unix
//! sockets (`NoTls`), channel binding is unavailable (`ChannelBinding::Disable`), so
//! `tokio-postgres` alone would answer `password` and `md5` challenges and accept `trust`.
//!
//! [`SocketAuthGuard`] wraps `tokio::net::UnixStream` and inspects PostgreSQL v3 backend
//! `'R'` (`Authentication`) frames *before* `tokio-postgres` reads them:
//! - [`SocketAuthPolicy::ScramOnly`] (password configured): admits only `AuthenticationSASL` (10),
//!   `AuthenticationSASLContinue` (11), `AuthenticationSASLFinal` (12), and the final
//!   `AuthenticationOk` (0); rejects `trust` (initial 0), cleartext `password` (3), `md5` (5),
//!   and any other method before any password bytes can leave the client.
//! - [`SocketAuthPolicy::PeerOnly`] (no password configured): admits only `AuthenticationOk` (0);
//!   rejects `password` (3), `md5` (5), `SASL` (10) and any other method. Note that PostgreSQL's
//!   wire protocol sends identical `AuthenticationOk` frames for `local peer` and `local trust`
//!   and restricts `pg_hba_file_rules` to superusers, so non-superuser clients rely on the
//!   deployer's `pg_hba.conf` using `peer` for passwordless local connections.
//!
//! Once `ReadyForQuery` (`'Z'`) is approved, the guard switches to zero-copy pass-through.

#![cfg(unix)]

use std::collections::VecDeque;
use std::io;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::pin::Pin;
use std::task::{Context, Poll, ready};

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::UnixStream;
use umbel_store::StoreError;

const AUTH_OK: i32 = 0;
const AUTH_SASL: i32 = 10;
const AUTH_SASL_CONTINUE: i32 = 11;
const AUTH_SASL_FINAL: i32 = 12;
const MAX_HANDSHAKE_FRAME_LEN: usize = 64 * 1024;

/// Allowed PostgreSQL authentication flow over a Unix domain socket (section 4.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SocketAuthPolicy {
    /// Password provided: only SCRAM-SHA-256 (`AuthenticationSASL` -> `AuthenticationOk`).
    ScramOnly,
    /// Passwordless peer auth: only `AuthenticationOk` (never password/MD5/SASL).
    PeerOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GuardState {
    AwaitingInitialAuth,
    InSasl,
    Authenticated,
    PassThrough,
}

/// Verify that a Unix socket directory exists and is not world-writable without the sticky bit
/// (protecting against socket hijacking in untrusted directories).
pub(crate) fn check_socket_dir_permissions(dir: &Path) -> Result<(), StoreError> {
    let meta = std::fs::metadata(dir).map_err(|error| {
        StoreError::Unavailable { retryable: true }.tap_log(&format!(
            "cannot stat socket dir {}: {error}",
            dir.display()
        ))
    })?;
    if !meta.is_dir() {
        return Err(StoreError::Invalid(format!(
            "Unix socket path {} is not a directory",
            dir.display()
        )));
    }
    let mode = meta.permissions().mode();
    let world_writable = (mode & 0o002) != 0;
    let sticky = (mode & 0o1000) != 0;
    if world_writable && !sticky {
        return Err(StoreError::Invalid(format!(
            "Unix socket directory {} is world-writable without sticky bit (mode {:o})",
            dir.display(),
            mode & 0o7777
        )));
    }
    Ok(())
}

trait TapLog {
    fn tap_log(self, msg: &str) -> Self;
}

impl TapLog for StoreError {
    fn tap_log(self, msg: &str) -> Self {
        tracing::debug!("{msg}");
        self
    }
}

/// `UnixStream` wrapper enforcing [`SocketAuthPolicy`] during the PostgreSQL startup handshake.
pub(crate) struct SocketAuthGuard {
    inner: UnixStream,
    policy: SocketAuthPolicy,
    state: GuardState,
    raw_in: Vec<u8>,
    approved_out: VecDeque<u8>,
}

impl SocketAuthGuard {
    pub(crate) fn new(inner: UnixStream, policy: SocketAuthPolicy) -> Self {
        Self {
            inner,
            policy,
            state: GuardState::AwaitingInitialAuth,
            raw_in: Vec::with_capacity(256),
            approved_out: VecDeque::with_capacity(256),
        }
    }

    fn process_buffered_frames(&mut self) -> io::Result<()> {
        while self.state != GuardState::PassThrough {
            if self.raw_in.len() < 5 {
                break;
            }
            let msg_type = self.raw_in[0];
            let len = u32::from_be_bytes([
                self.raw_in[1],
                self.raw_in[2],
                self.raw_in[3],
                self.raw_in[4],
            ]) as usize;
            if !(4..=MAX_HANDSHAKE_FRAME_LEN).contains(&len) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("invalid PostgreSQL startup frame length {len}"),
                ));
            }
            let total_len = 1 + len;
            if self.raw_in.len() < total_len {
                break;
            }
            if msg_type == b'R' {
                if len < 8 {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "truncated PostgreSQL Authentication frame",
                    ));
                }
                let code = i32::from_be_bytes([
                    self.raw_in[5],
                    self.raw_in[6],
                    self.raw_in[7],
                    self.raw_in[8],
                ]);
                self.validate_auth_code(code)?;
            } else if msg_type == b'Z' && self.state == GuardState::Authenticated {
                self.state = GuardState::PassThrough;
            }
            self.approved_out.extend(self.raw_in.drain(..total_len));
            if self.state == GuardState::PassThrough {
                // Any trailing bytes already read after ReadyForQuery belong to post-handshake I/O.
                self.approved_out.extend(self.raw_in.drain(..));
                break;
            }
        }
        Ok(())
    }

    fn validate_auth_code(&mut self, code: i32) -> io::Result<()> {
        match (self.policy, self.state, code) {
            (SocketAuthPolicy::ScramOnly, GuardState::AwaitingInitialAuth, AUTH_SASL) => {
                self.state = GuardState::InSasl;
                Ok(())
            }
            (
                SocketAuthPolicy::ScramOnly,
                GuardState::InSasl,
                AUTH_SASL_CONTINUE | AUTH_SASL_FINAL,
            ) => Ok(()),
            (SocketAuthPolicy::ScramOnly, GuardState::InSasl, AUTH_OK) => {
                self.state = GuardState::Authenticated;
                Ok(())
            }
            (SocketAuthPolicy::PeerOnly, GuardState::AwaitingInitialAuth, AUTH_OK) => {
                self.state = GuardState::Authenticated;
                Ok(())
            }
            (SocketAuthPolicy::ScramOnly, _, disallowed) => Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!(
                    "Unix socket refused PostgreSQL authentication method {disallowed}; SCRAM-SHA-256 is required"
                ),
            )),
            (SocketAuthPolicy::PeerOnly, _, disallowed) => Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!(
                    "Unix socket peer mode refused PostgreSQL authentication method {disallowed}"
                ),
            )),
        }
    }

    fn drain_approved(&mut self, buf: &mut ReadBuf<'_>) -> usize {
        let mut copied = 0usize;
        while copied < buf.remaining() {
            let Some(byte) = self.approved_out.pop_front() else {
                break;
            };
            buf.put_slice(&[byte]);
            copied += 1;
        }
        copied
    }
}

impl AsyncRead for SocketAuthGuard {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if !self.approved_out.is_empty() {
            let _ = self.drain_approved(buf);
            return Poll::Ready(Ok(()));
        }
        if self.state == GuardState::PassThrough {
            return Pin::new(&mut self.inner).poll_read(cx, buf);
        }

        loop {
            let mut tmp = [0u8; 1024];
            let mut tmp_buf = ReadBuf::new(&mut tmp);
            match ready!(Pin::new(&mut self.inner).poll_read(cx, &mut tmp_buf)) {
                Ok(()) => {
                    let filled = tmp_buf.filled();
                    if filled.is_empty() {
                        // EOF from server.
                        return Poll::Ready(Ok(()));
                    }
                    self.raw_in.extend_from_slice(filled);
                    self.process_buffered_frames()?;
                    if !self.approved_out.is_empty() {
                        let _ = self.drain_approved(buf);
                        return Poll::Ready(Ok(()));
                    }
                }
                Err(err) => return Poll::Ready(Err(err)),
            }
        }
    }
}

impl AsyncWrite for SocketAuthGuard {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}
