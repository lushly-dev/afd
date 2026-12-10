//! Section 14's point 8: a second workspace in mode `gateway`, served by two real `serve --http`
//! processes behind the balancer, whose channel pins the kit gateway's client certificate.
use serde_json::{Value, json};
use umbel_testkit_idp::TestIdp;

use crate::support::balancer::Balancer;
use crate::support::hosted::{self, PUBLIC_URL, Server};
use crate::support::net::{Client, Reply};

const ASSERTION: &str = "umbel-gateway-assertion";
const CHALLENGE: &str = "Umbel-Gateway realm=\"umbel\"";

/// The gateway workspace: namespace `idp`, the kit's gateway as `edge` with its key set and its
/// certificate pinned, `client_auth = "ca"` against the kit's CA, and `alpha`'s handbook with the
/// sources and knowledge plugins.
fn config(kit: &TestIdp) -> String {
    format!(
        r#"config_version = 10
default_space = "alpha"

[principal]
local_id = "idp/ada"

[http]
public_url = "{PUBLIC_URL}"
allowed_hosts = ["127.0.0.1"]

[http.tls]
cert = "tls/cert.pem"
key = "tls/key.pem"
client_auth = "ca"
client_ca = "trust/kit.pem"

[auth]
mode = "gateway"

[auth.namespaces.idp]

[auth.gateway]
alias = "edge"
namespace = "idp"
issuer = "{issuer}"
keys = "gateway/jwks.json"
max_scopes = ["umbel:read", "umbel:write"]
client_cert_sha256 = ["{pin}"]

[spaces.alpha]
[spaces.alpha.collections.handbook]
root = "spaces/alpha/handbook"

[plugins]
enabled = ["sources", "knowledge", "hold"]

[plugins.sources]
source = "compiled:sources"
[plugins.sources.grants.documents_write]
allow = ["alpha/*"]
[plugins.sources.grants.records_write]
allow = ["alpha"]

[plugins.knowledge]
source = "compiled:knowledge"
[plugins.knowledge.grants.index_write]
allow = ["alpha"]
[plugins.knowledge.grants.graph_write]
allow = ["alpha"]
[plugins.knowledge.grants.records_write]
allow = ["alpha"]
"#,
        issuer = kit.gateway().issuer(),
        pin = kit.gateway().certificate().sha256_hex(),
    )
}

/// The kit gateway's key set as a deployer pins it: every key with the `alg` it signs with.
fn pinned_jwks(kit: &TestIdp) -> Value {
    let mut jwks = kit.gateway().jwks();
    for key in jwks["keys"].as_array_mut().unwrap() {
        let alg = match (key["kty"].as_str(), key["crv"].as_str()) {
            (Some("RSA"), _) => "RS256",
            (Some("EC"), Some("P-256")) => "ES256",
            (Some("EC"), Some("P-384")) => "ES384",
            (Some("OKP"), _) => "EdDSA",
            other => panic!("an unexpected kit key {other:?}"),
        };
        key["alg"] = json!(alg);
    }
    jwks
}

/// An assertion for a POST to the public URL by the gateway, for `user`, now, for 60 seconds.
fn assertion(kit: &TestIdp, user: &str) -> umbel_testkit_idp::TokenBuilder {
    kit.gateway()
        .assertion(PUBLIC_URL, "POST")
        .subject(user)
        .lifetime(60)
        .scopes(["umbel:read", "umbel:write"])
}

/// `tools/call` of `tool` with `arguments`, sending `assertion` when given and `headers`.
async fn call(
    client: &Client,
    assertion: Option<&str>,
    headers: &[(&str, &str)],
    tool: &str,
    arguments: Value,
) -> Result<Reply, String> {
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {
        "name": tool, "arguments": arguments, "_meta": hosted::meta(false),
    } });
    let mut all = vec![
        ("content-type", "application/json"),
        ("accept", "application/json, text/event-stream"),
        ("mcp-protocol-version", "2026-07-28"),
        ("mcp-method", "tools/call"),
        ("mcp-name", tool),
    ];
    all.extend_from_slice(headers);
    if let Some(assertion) = assertion {
        all.push((ASSERTION, assertion));
    }
    client
        .try_send(client.request("POST", "/mcp", &all, body.to_string()))
        .await
}

/// A refusal on the pinned channel: exactly the 401 with the gateway's challenge.
fn assert_refused(reply: &Result<Reply, String>, label: &str) {
    let reply = reply
        .as_ref()
        .unwrap_or_else(|error| panic!("{label}: no answer ({error})"));
    assert_eq!(reply.status, 401, "{label}: {}", reply.text);
    assert_eq!(
        reply.headers["www-authenticate"].to_str().unwrap(),
        CHALLENGE,
        "{label}"
    );
}

fn hits(result: &Value) -> Vec<String> {
    let mut ids: Vec<String> = result["data"]["hits"]
        .as_array()
        .unwrap_or_else(|| panic!("{result}"))
        .iter()
        .map(|hit| hit["doc"].as_str().unwrap().to_owned())
        .collect();
    ids.sort();
    ids
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn gateway_mode_on_a_pinned_channel() {
    let kit = TestIdp::start().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("umbel.toml"), config(&kit)).unwrap();
    hosted::write_files(dir.path(), &kit);
    let gateway_dir = dir.path().join("gateway");
    let keys = gateway_dir.join("jwks.json");
    std::fs::create_dir_all(&gateway_dir).unwrap();
    std::fs::write(&keys, pinned_jwks(&kit).to_string()).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&gateway_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::set_permissions(&keys, std::fs::Permissions::from_mode(0o644)).unwrap();
    }
    for (path, text) in super::documents()
        .into_iter()
        .filter(|(path, _)| path.starts_with("spaces/alpha"))
    {
        let path = dir.path().join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
    let servers = [Server::spawn(dir.path()), Server::spawn(dir.path())];
    let balancer = Balancer::start(&[servers[0].address, servers[1].address]).await;
    let gateway = Client::tls(
        balancer.address,
        kit.ca().certificate_pem(),
        Some(kit.gateway().certificate()),
    )
    .with_host("127.0.0.1");

    // Accepted: a valid assertion, on the pinned channel, through both processes.
    let refreshed = call(
        &gateway,
        Some(&assertion(&kit, "ada").sign()),
        &[],
        "knowledge-refresh",
        json!({ "space": "alpha" }),
    )
    .await
    .unwrap();
    assert_eq!(refreshed.status, 200, "{}", refreshed.text);
    // Results filtered as in point 2 (a gateway's caller has no claim group: 4.4).
    for (user, expected) in [
        ("ada", vec!["handbook/ada", "handbook/everyone"]),
        ("bo", vec!["handbook/bo", "handbook/everyone"]),
        ("cy", vec!["handbook/everyone"]),
    ] {
        for _ in 0..2 {
            let reply = call(
                &gateway,
                Some(&assertion(&kit, user).sign()),
                &[],
                "knowledge-search",
                json!({ "space": "alpha", "query": "rollout" }),
            )
            .await
            .unwrap();
            assert_eq!(reply.status, 200, "{}", reply.text);
            let result = hosted::result(&reply.json());
            assert_eq!(hits(&result), expected, "{user}: {result}");
        }
    }

    // Refused: no certificate.
    // The listener requires a client certificate (`client_auth = "ca"`). Each process is asked
    // directly: without one, the TLS handshake itself is refused with `certificate_required`, so
    // no request is ever read. A completed handshake, or any other failure, fails the test.
    for server in &servers {
        let uncertified =
            Client::tls(server.address, kit.ca().certificate_pem(), None).with_host("127.0.0.1");
        let refused = uncertified
            .handshake()
            .await
            .expect_err("no certificate: the handshake completed");
        assert!(
            refused.contains("CertificateRequired"),
            "no certificate: not the certificate's refusal: {refused}"
        );
    }
    // The pinned client's own handshake succeeds, so the refusal above is the certificate's.
    gateway.handshake().await.unwrap();
    // No assertion.
    assert_refused(
        &call(
            &gateway,
            None,
            &[],
            "knowledge-search",
            json!({ "query": "rollout" }),
        )
        .await,
        "no assertion",
    );
    // A replayed `jti`: spent on one process, refused on the other.
    let once = assertion(&kit, "ada").sign();
    let first = call(
        &gateway,
        Some(&once),
        &[],
        "knowledge-search",
        json!({ "query": "rollout" }),
    )
    .await
    .unwrap();
    assert_eq!(first.status, 200, "{}", first.text);
    assert_refused(
        &call(
            &gateway,
            Some(&once),
            &[],
            "knowledge-search",
            json!({ "query": "rollout" }),
        )
        .await,
        "a replayed jti",
    );
    // A wrong `htu`.
    // The valid assertion with its `htu` alone changed (`aud` stays the public URL).
    let elsewhere = assertion(&kit, "ada")
        .claim("htu", json!("https://127.0.0.1/other"))
        .sign();
    assert_refused(
        &call(
            &gateway,
            Some(&elsewhere),
            &[],
            "knowledge-search",
            json!({ "query": "rollout" }),
        )
        .await,
        "a wrong htu",
    );
    // An `X-User` header: alone it is no identity, and beside ada's assertion it changes nothing.
    assert_refused(
        &call(
            &gateway,
            None,
            &[("x-user", "bo")],
            "knowledge-search",
            json!({ "query": "rollout" }),
        )
        .await,
        "an X-User header",
    );
    let beside = call(
        &gateway,
        Some(&assertion(&kit, "ada").sign()),
        &[("x-user", "bo")],
        "knowledge-search",
        json!({ "space": "alpha", "query": "rollout" }),
    )
    .await
    .unwrap();
    assert_eq!(
        hits(&hosted::result(&beside.json())),
        ["handbook/ada", "handbook/everyone"]
    );

    // An assertion claiming presence gives no person: what the host tells a plugin of its caller
    // (`hold-whoami`: the actor, whether it counts as a person, any person decision) and what the
    // caller may call are the same as without the claims.
    let whoami = |builder: umbel_testkit_idp::TokenBuilder| {
        let gateway = gateway.clone();
        async move {
            let reply = call(
                &gateway,
                Some(&builder.sign()),
                &[],
                "hold-whoami",
                json!({ "space": "alpha" }),
            )
            .await
            .unwrap();
            let result = hosted::result(&reply.json());
            assert_eq!(result["success"], json!(true), "{result}");
            result["data"].clone()
        }
    };
    let claiming = || {
        assertion(&kit, "ada")
            .claim("humanPresent", json!(true))
            .claim("acr", json!("phr"))
            .claim("amr", json!(["hwk", "pin"]))
            .claim("auth_time", json!(0))
    };
    let plain = whoami(assertion(&kit, "ada")).await;
    assert_eq!(plain["person"], json!(false), "{plain}");
    assert_eq!(plain["personDecision"], json!(false), "{plain}");
    assert_eq!(plain["onBehalfOf"], json!("idp/ada"), "{plain}");
    assert_eq!(whoami(claiming()).await, plain);
    let tools = |token: String| {
        let gateway = gateway.clone();
        async move {
            let reply = rpc_with(&gateway, &token).await;
            assert_eq!(reply.status, 200, "{}", reply.text);
            reply.json()["result"]["tools"].clone()
        }
    };
    assert_eq!(
        tools(claiming().sign()).await,
        tools(assertion(&kit, "ada").sign()).await
    );
}

/// `tools/list` with `assertion`.
async fn rpc_with(client: &Client, assertion: &str) -> Reply {
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": { "_meta": hosted::meta(false) } });
    client
        .send(client.request(
            "POST",
            "/mcp",
            &[
                ("content-type", "application/json"),
                ("accept", "application/json, text/event-stream"),
                ("mcp-protocol-version", "2026-07-28"),
                ("mcp-method", "tools/list"),
                (ASSERTION, assertion),
            ],
            body.to_string(),
        ))
        .await
}
