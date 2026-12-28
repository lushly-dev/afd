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
    config_trusting(roots)
}

/// The TLS settings that trust `roots`: TLS 1.2 and 1.3, no client
/// certificate.
fn config_trusting(
    roots: rustls::RootCertStore,
) -> Result<Arc<rustls::ClientConfig>, ProviderError> {
    let config = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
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

/// The only tests that make a TLS connection, and so run the provider's C and
/// assembly, which is built apart for each system.
#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use rustls::version::{TLS12, TLS13};
    use rustls::{NamedGroup, ProtocolVersion, SupportedProtocolVersion};

    use super::*;

    /// A handshake over loopback, asking for `name`, with a server that has a
    /// fresh certificate for `mail.example` and speaks only `version`.
    /// `trusted` makes that certificate the client's root; otherwise the
    /// system's roots are.
    async fn handshake(
        version: &'static SupportedProtocolVersion,
        name: &str,
        trusted: bool,
    ) -> Result<(Option<ProtocolVersion>, Option<NamedGroup>), ProviderError> {
        let own = rcgen::generate_simple_self_signed(["mail.example".to_string()])
            .expect("a certificate is made");
        let key = rustls::pki_types::PrivateKeyDer::Pkcs8(own.signing_key.serialize_der().into());
        let server = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_protocol_versions(&[version])
        .expect("the provider speaks the version")
        .with_no_client_auth()
        .with_single_cert(vec![own.cert.der().clone()], key)
        .expect("the server takes its certificate");

        let config = if trusted {
            let mut roots = rustls::RootCertStore::empty();
            roots
                .add(own.cert.der().clone())
                .expect("the certificate is a root");
            config_trusting(roots)
        } else {
            tls_config()
        }
        .expect("TLS is set up, so an error below is the handshake's");

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("a loopback port");
        let address = listener.local_addr().expect("the port's address");
        let serving = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.expect("the client connects");
            // A refusal ends the server's side too; the client's says why.
            let _ = tokio_rustls::TlsAcceptor::from(Arc::new(server))
                .accept(tcp)
                .await;
        });
        let tcp = TcpStream::connect(address)
            .await
            .expect("the server listens");
        let stream = tls_with(config, name, tcp).await;
        serving.await.expect("the server ends");
        let stream = stream?;
        let (_, session) = stream.get_ref();
        Ok((
            session.protocol_version(),
            session
                .negotiated_key_exchange_group()
                .map(|group| group.name()),
        ))
    }

    #[tokio::test]
    async fn connects_with_post_quantum_tls_1_3_and_with_tls_1_2() {
        assert_eq!(
            handshake(&TLS13, "mail.example", true).await.ok(),
            Some((
                Some(ProtocolVersion::TLSv1_3),
                Some(NamedGroup::X25519MLKEM768)
            ))
        );
        let (version, _) = handshake(&TLS12, "mail.example", true)
            .await
            .expect("a server without TLS 1.3 is still served");
        assert_eq!(version, Some(ProtocolVersion::TLSv1_2));
    }

    #[tokio::test]
    async fn refuses_an_unknown_issuer_and_another_name() {
        for version in [&TLS13, &TLS12] {
            assert!(handshake(version, "mail.example", false).await.is_err());
            assert!(handshake(version, "other.example", true).await.is_err());
        }
    }
}
