//! Cross-platform dedicated TCP+TLS connector recording the actual peer IP address
//! (`TcpStream::peer_addr()`) of Umbel's own TCP socket on every dedicated connection, so endpoint
//! locality classification distinguishes direct loopback aliases from remote session poolers whose
//! upstream connects to PostgreSQL over loopback without any pool-wide mutable peer-IP slot
//! (Class 2 / Astra B4 + #6).

use std::net::IpAddr;
#[cfg(unix)]
use std::pin::Pin;

use rustls::ClientConfig;
use tokio::net::TcpStream;
#[cfg(unix)]
use tokio::task::JoinHandle;
use tokio_postgres::Client;
#[cfg(unix)]
use tokio_postgres::NoTls;
use tokio_postgres::tls::MakeTlsConnect;
use tokio_postgres_rustls::MakeRustlsConnect;

use crate::error::map_pg_error;
use umbel_store::StoreError;

/// Minimal failing AsyncRead/AsyncWrite adapter used on Unix to surface pre-handshake socket
/// errors through `deadpool_postgres::Connect`'s `tokio_postgres::Error` return type.
#[cfg(unix)]
struct FailingIo {
    err: Option<std::io::Error>,
}

#[cfg(unix)]
impl FailingIo {
    fn take_err(&mut self) -> std::io::Error {
        self.err
            .take()
            .unwrap_or_else(|| std::io::Error::new(std::io::ErrorKind::BrokenPipe, "tcp failed"))
    }
}

#[cfg(unix)]
impl tokio::io::AsyncRead for FailingIo {
    fn poll_read(
        mut self: Pin<&mut Self>,
        _cx: &mut std::task::Context<'_>,
        _buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::task::Poll::Ready(Err(self.take_err()))
    }
}

#[cfg(unix)]
impl tokio::io::AsyncWrite for FailingIo {
    fn poll_write(
        mut self: Pin<&mut Self>,
        _cx: &mut std::task::Context<'_>,
        _buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::task::Poll::Ready(Err(self.take_err()))
    }

    fn poll_flush(
        mut self: Pin<&mut Self>,
        _cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::task::Poll::Ready(Err(self.take_err()))
    }

    fn poll_shutdown(
        mut self: Pin<&mut Self>,
        _cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::task::Poll::Ready(Err(self.take_err()))
    }
}

fn strip_ipv6_brackets(host: &str) -> &str {
    host.trim().trim_start_matches('[').trim_end_matches(']')
}

#[cfg(unix)]
pub(crate) async fn fail_as_pg_error(
    pg_config: &tokio_postgres::Config,
    io_err: std::io::Error,
) -> Result<(Client, JoinHandle<()>), tokio_postgres::Error> {
    let (client, connection) = pg_config
        .connect_raw(FailingIo { err: Some(io_err) }, NoTls)
        .await?;
    let handle = tokio::spawn(async move {
        let _ = connection.await;
    });
    Ok((client, handle))
}

/// Connect one raw dedicated TCP+TLS PostgreSQL client, returning both the `Client` and the actual
/// remote peer IP reported by `TcpStream::peer_addr()` on that specific socket.
pub(crate) async fn connect_tcp_raw(
    host: &str,
    port: u16,
    rustls_config: ClientConfig,
    pg_config: &tokio_postgres::Config,
) -> Result<(Client, IpAddr), StoreError> {
    let clean_host = strip_ipv6_brackets(host);
    let stream = TcpStream::connect((clean_host, port))
        .await
        .map_err(|_| StoreError::Unavailable { retryable: true })?;
    let _ = stream.set_nodelay(true);
    let peer_ip = stream
        .peer_addr()
        .map(|a| a.ip())
        .map_err(|_| StoreError::Unavailable { retryable: true })?;
    let mut make_tls = MakeRustlsConnect::new(rustls_config);
    let Ok(tls) = MakeTlsConnect::<TcpStream>::make_tls_connect(&mut make_tls, clean_host);
    let (client, connection) = pg_config
        .connect_raw(stream, tls)
        .await
        .map_err(|e| map_pg_error(&e))?;
    tokio::spawn(async move {
        if let Err(error) = connection.await {
            tracing::debug!(%error, "postgresql TCP connection closed");
        }
    });
    Ok((client, peer_ip))
}
