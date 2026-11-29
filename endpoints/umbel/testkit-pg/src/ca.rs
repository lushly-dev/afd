//! Per-cluster test certificate authority built in memory with `rcgen`, issuing PostgreSQL server
//! certificates (for `127.0.0.1` and `localhost`) and a wrong-host certificate fixture
//! (`wrong-host.invalid`) for `verify-full` negative tests.

use std::fmt;

use rcgen::{
    BasicConstraints, CertificateParams, DistinguishedName, DnType, ExtendedKeyUsagePurpose, IsCa,
    Issuer, KeyPair, KeyUsagePurpose, SerialNumber,
};
use time::{Duration, OffsetDateTime};

use crate::{Error, now_unix, random_bytes, random_hex};

/// Hostname on the wrong-host certificate fixture issued alongside every cluster's valid server
/// certificate (phase 6 specification, section 8.2, `connect.rs`).
pub const WRONG_HOST_NAME: &str = "wrong-host.invalid";

/// A certificate issued by a [`TestCa`], with its ECDSA P-256 private key (PKCS #8).
#[derive(Clone)]
pub struct IssuedCertificate {
    der: Vec<u8>,
    pem: String,
    key_pem: String,
}

impl fmt::Debug for IssuedCertificate {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("IssuedCertificate")
            .field("der_len", &self.der.len())
            .finish_non_exhaustive()
    }
}

impl IssuedCertificate {
    /// The certificate in DER form.
    pub fn certificate_der(&self) -> &[u8] {
        &self.der
    }

    /// The certificate in PEM form.
    pub fn certificate_pem(&self) -> &str {
        &self.pem
    }

    /// The private key in PKCS #8 PEM form.
    pub fn private_key_pem(&self) -> &str {
        &self.key_pem
    }
}

/// A self-signed test certificate authority made in memory. Each CA gets a unique common name and
/// random serial numbers, valid from one hour ago for seven days.
pub struct TestCa {
    params: CertificateParams,
    key: KeyPair,
    der: Vec<u8>,
    pem: String,
    window: (OffsetDateTime, OffsetDateTime),
}

impl fmt::Debug for TestCa {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TestCa").finish_non_exhaustive()
    }
}

fn cert_err(error: rcgen::Error) -> Error {
    Error::new(format!("cannot build certificate: {error}"))
}

fn apply_validity(
    params: &mut CertificateParams,
    (not_before, not_after): (OffsetDateTime, OffsetDateTime),
) -> Result<(), Error> {
    params.not_before = not_before;
    params.not_after = not_after;
    let mut serial = random_bytes(16)?;
    // Positive ASN.1 INTEGER of at most 20 octets (RFC 5280, section 4.1.2.2).
    serial[0] &= 0x7f;
    serial[0] |= 0x01;
    params.serial_number = Some(SerialNumber::from_slice(&serial));
    Ok(())
}

impl TestCa {
    /// Create a fresh CA valid from one hour ago for seven days.
    ///
    /// # Errors
    /// Returns an error if the system clock is out of range or `rcgen` fails.
    pub fn new() -> Result<Self, Error> {
        let now = OffsetDateTime::from_unix_timestamp(now_unix())
            .map_err(|_| Error::new("system clock is out of range"))?;
        Self::window(now - Duration::hours(1), now + Duration::days(7))
    }

    fn window(not_before: OffsetDateTime, not_after: OffsetDateTime) -> Result<Self, Error> {
        let window = (not_before, not_after);
        let key = KeyPair::generate().map_err(cert_err)?;
        let mut params = CertificateParams::default();
        let mut dn = DistinguishedName::new();
        dn.push(
            DnType::CommonName,
            format!("umbel-testkit-pg test CA {}", random_hex(6)?),
        );
        params.distinguished_name = dn;
        params.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
        params.key_usages = vec![
            KeyUsagePurpose::KeyCertSign,
            KeyUsagePurpose::CrlSign,
            KeyUsagePurpose::DigitalSignature,
        ];
        apply_validity(&mut params, window)?;
        let cert = params.self_signed(&key).map_err(cert_err)?;
        Ok(Self {
            der: cert.der().to_vec(),
            pem: cert.pem(),
            params,
            key,
            window,
        })
    }

    /// The CA certificate in DER form.
    pub fn certificate_der(&self) -> &[u8] {
        &self.der
    }

    /// The CA certificate in PEM form.
    pub fn certificate_pem(&self) -> &str {
        &self.pem
    }

    /// Issue a `serverAuth` certificate for `names` (DNS names or IP addresses).
    ///
    /// # Errors
    /// Returns an error if any SAN is invalid or `rcgen` fails.
    pub fn server_certificate(&self, names: &[&str]) -> Result<IssuedCertificate, Error> {
        let san_list: Vec<String> = names.iter().map(|name| (*name).to_owned()).collect();
        let cn = san_list.first().cloned().unwrap_or_default();
        let mut params = CertificateParams::new(san_list).map_err(cert_err)?;
        let key = KeyPair::generate().map_err(cert_err)?;
        let mut dn = DistinguishedName::new();
        dn.push(DnType::CommonName, cn);
        params.distinguished_name = dn;
        params.is_ca = IsCa::ExplicitNoCa;
        params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
        params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
        params.use_authority_key_identifier_extension = true;
        apply_validity(&mut params, self.window)?;
        let issuer = Issuer::from_params(&self.params, &self.key);
        let cert = params.signed_by(&key, &issuer).map_err(cert_err)?;
        Ok(IssuedCertificate {
            der: cert.der().to_vec(),
            pem: cert.pem(),
            key_pem: key.serialize_pem(),
        })
    }

    /// Issue the wrong-host fixture certificate (`wrong-host.invalid`) signed by this CA.
    ///
    /// # Errors
    /// Returns an error if `rcgen` fails.
    pub fn wrong_host_certificate(&self) -> Result<IssuedCertificate, Error> {
        self.server_certificate(&[WRONG_HOST_NAME])
    }
}
