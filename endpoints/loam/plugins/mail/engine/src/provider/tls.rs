//! TLS for the providers' connections, checked against the operating
//! system's roots.

use std::sync::Arc;
use std::time::Duration;

use tokio::net::TcpStream;

use super::ProviderError;

/// How long a TLS handshake may take.
const CONNECT: Duration = Duration::from_secs(30);

/// Starts TLS on `tcp`, checking the server's certificate against the
/// operating system's roots.
pub(crate) async fn tls(
    host: &str,
    tcp: TcpStream,
) -> Result<tokio_rustls::client::TlsStream<TcpStream>, ProviderError> {
    tls_with(tls_config_read().await?, host, tcp).await
}

/// [`tls_config`] on a thread for blocking work: reading the roots blocks for
/// as long as the system takes (73 to 117 ms on the owner's Mac in step B7),
/// and on one of the server's threads it held up the requests that thread
/// was serving.
pub(crate) async fn tls_config_read() -> Result<Arc<rustls::ClientConfig>, ProviderError> {
    tokio::task::spawn_blocking(tls_config)
        .await
        .map_err(|_| ProviderError::Unavailable("TLS could not be set up"))?
}

/// The TLS settings with the operating system's roots. Reading the roots asks
/// the system for its trust settings, which on macOS costs tens of
/// milliseconds of the security daemon's work, so a caller that connects
/// often reads them once and passes them to [`tls_with`].
pub(crate) fn tls_config() -> Result<Arc<rustls::ClientConfig>, ProviderError> {
    let mut roots = rustls::RootCertStore::empty();
    let found = rustls_native_certs::load_native_certs();
    for certificate in found.certs {
        // A root the library cannot read is one fewer to trust.
        let _ = roots.add(certificate);
    }
    if roots.is_empty() {
        return Err(ProviderError::Unavailable(
            "the system's certificates could not be read",
        ));
    }
    let config = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_err(|_| ProviderError::Unavailable("TLS could not be set up"))?
    .with_root_certificates(roots)
    .with_no_client_auth();
    Ok(Arc::new(config))
}

/// Starts TLS on `tcp` with settings from [`tls_config`].
pub(crate) async fn tls_with(
    config: Arc<rustls::ClientConfig>,
    host: &str,
    tcp: TcpStream,
) -> Result<tokio_rustls::client::TlsStream<TcpStream>, ProviderError> {
    let name = rustls::pki_types::ServerName::try_from(host.to_string())
        .map_err(|_| ProviderError::Unavailable("the server's name is not valid"))?;
    match tokio::time::timeout(
        CONNECT,
        tokio_rustls::TlsConnector::from(config).connect(name, tcp),
    )
    .await
    {
        Ok(Ok(stream)) => Ok(stream),
        _ => Err(ProviderError::Unavailable("TLS with the server failed")),
    }
}
