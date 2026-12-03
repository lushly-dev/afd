#![allow(clippy::unwrap_used)]

use super::*;

#[tokio::test]
async fn spend_enforces_validity_deadline_distinct_from_retention() {
    struct Cap(std::sync::Mutex<Option<(i64, i64)>>);
    impl NonceStore for Cap {
        fn consume(&self, _: &str, _: i64, _: i64) -> Result<bool, SharedError> {
            panic!("GatewayVerifier::spend must call consume_before");
        }
        fn consume_before(&self, _: &str, v: i64, k: i64, _: i64) -> Result<bool, SharedError> {
            *self.0.lock().unwrap() = Some((v, k));
            Ok(false)
        }
    }
    let cap = Arc::new(Cap(std::sync::Mutex::new(None)));
    let gw = GatewayVerifier {
        alias: "gw".into(),
        namespace: "corp".into(),
        issuer: "https://gw.test".into(),
        public_url: "https://u.test/mcp".into(),
        prefix: "umbel".into(),
        max_age_s: 30,
        skew_s: 5,
        ceiling: Vec::new(),
        pins: BTreeSet::new(),
        pinned_leg: false,
        keys: Arc::new(
            PinnedKeys::parse(
                br#"{"keys":[{"kty":"EC","crv":"P-256","kid":"k1","alg":"ES256","use":"sig","x":"MKBCTNIcKUSDii11ySs3526iDZ8AiTo7Tu6KPAqv7D4","y":"4Etl6SRW2YiLUrN5vfvVHuhp7x8PxltmWWlbbM4IFyM"}]}"#,
            )
            .unwrap(),
        ),
        nonces: cap.clone(),
        clock: Arc::new(afd::SYSTEM_CLOCK),
        shared_clock: None,
    };
    // `iat + max_age_s + 1` (131s) is tighter than `exp` (160s); retention extends to `exp + skew + 1` (166s).
    let age_bound = Checked {
        subject: "a".into(),
        client: "c".into(),
        jti: "j1".into(),
        iat: 100,
        exp: 160,
        scopes: vec![],
    };
    assert!(gw.spend(&age_bound, 110_000).await.is_err());
    assert_eq!(*cap.0.lock().unwrap(), Some((131_000, 166_000)));

    // `exp` (120s) is tighter than `iat + max_age_s + 1` (131s); retention extends to `iat + max_age_s + skew + 1` (136s).
    let exp_bound = Checked {
        subject: "a".into(),
        client: "c".into(),
        jti: "j2".into(),
        iat: 100,
        exp: 120,
        scopes: vec![],
    };
    assert!(gw.spend(&exp_bound, 110_000).await.is_err());
    assert_eq!(*cap.0.lock().unwrap(), Some((120_000, 136_000)));
}
