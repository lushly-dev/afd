//! Cross-platform dedicated TCP+TLS connector recording the actual peer IP address
//! (`TcpStream::peer_addr()`) of Umbel's own TCP socket on every dedicated connection, so endpoint
//! locality classification distinguishes direct loopback aliases from remote session poolers whose
//! upstream connects to PostgreSQL over loopback without any pool-wide mutable peer-IP slot
//! (Class 2 / Astra B4 + #6).

use std::net::IpAddr;

use rustls::ClientConfig;
use tokio::net::TcpStream;
use tokio_postgres::Client;
use tokio_postgres::tls::MakeTlsConnect;
use tokio_postgres_rustls::MakeRustlsConnect;

use crate::error::map_pg_error;
use umbel_store::StoreError;

fn strip_ipv6_brackets(host: &str) -> &str {
    host.trim().trim_start_matches('[').trim_end_matches(']')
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
