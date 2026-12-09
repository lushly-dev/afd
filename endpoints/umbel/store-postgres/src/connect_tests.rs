use super::*;

#[test]
fn civil_date_conversion_matches_known_dates() {
    assert_eq!(days_to_ymd(0), (1970, 1, 1));
    // 2026-11-30 is 20787 days since 1970-01-01.
    assert_eq!(days_to_ymd(20_787), (2026, 11, 30));
}

#[test]
fn server_support_checks_supported_majors_and_eol_dates() {
    let make = |major| ServerInfo {
        product: "PostgreSQL".to_owned(),
        major,
        version: format!("{major}.0"),
        system_identifier: "1234567890".to_owned(),
    };
    assert!(check_server_support(&make(15), (2026, 11, 30)).is_err());
    assert!(check_server_support(&make(16), (2026, 11, 30)).is_ok());
    assert!(check_server_support(&make(16), (2028, 11, 9)).is_ok());
    assert!(check_server_support(&make(16), (2028, 11, 10)).is_err());
    assert!(check_server_support(&make(17), (2029, 11, 8)).is_ok());
    assert!(check_server_support(&make(17), (2029, 11, 9)).is_err());
    assert!(check_server_support(&make(18), (2030, 11, 14)).is_ok());
    assert!(check_server_support(&make(18), (2030, 11, 15)).is_err());
    assert!(check_server_support(&make(19), (2031, 11, 19)).is_ok());
    assert!(check_server_support(&make(19), (2031, 11, 20)).is_err());
    // Unlisted future major is refused until certified and added to the table.
    assert!(check_server_support(&make(20), (2026, 11, 30)).is_err());
}

fn random_test_pw() -> String {
    let mut buf = [0u8; 8];
    crate::fill_random(&mut buf).expect("rng");
    crate::encode_hex(&buf)
}

#[test]
fn credentials_debug_redacts_password() {
    let secret = random_test_pw();
    let creds = PgRoleCredentials::with_password("umbel_runtime", secret.clone());
    let rendered = format!("{creds:?}");
    assert!(rendered.contains("umbel_runtime"));
    assert!(!rendered.contains(&secret));
}

#[test]
fn tcp_config_requires_password_and_valid_bounds() {
    let tcp = |h: &str| PgEndpoint::Tcp {
        host: h.to_owned(),
        port: 5432,
    };
    let sock = |d: &str| PgEndpoint::Socket {
        dir: PathBuf::from(d),
        port: None,
    };
    let peer = || PgRoleCredentials::peer("umbel_runtime");
    let pw = || PgRoleCredentials::with_password("umbel_runtime", random_test_pw());
    for cfg in [
        PgConnectConfig::runtime(tcp("127.0.0.1"), "umbel", peer()),
        PgConnectConfig::runtime(tcp("/run/postgresql"), "umbel", pw()),
        PgConnectConfig::runtime(sock("relative/socket"), "umbel", peer()),
        PgConnectConfig::runtime(sock("/run/postgresql"), "umbel", peer()).with_pool_size(0),
    ] {
        assert!(cfg.validate().is_err());
    }
}

#[test]
fn handshake_timeout_is_floored_above_short_lock_timeout() {
    let tcp = PgEndpoint::Tcp {
        host: "127.0.0.1".to_owned(),
        port: 5432,
    };
    let pw = PgRoleCredentials::with_password("umbel_runtime", random_test_pw());
    let short =
        PgConnectConfig::runtime(tcp.clone(), "umbel", pw.clone()).with_lock_timeout_ms(200);
    assert_eq!(
        short.handshake_timeout(),
        Duration::from_millis(MIN_HANDSHAKE_TIMEOUT_MS)
    );
    assert_eq!(short.lock_timeout_ms(), 200);

    let longer = PgConnectConfig::runtime(tcp, "umbel", pw).with_lock_timeout_ms(5_000);
    assert_eq!(longer.handshake_timeout(), Duration::from_secs(5));
}
