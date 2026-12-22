//! The hosted deployment of the phase 5 exit (specification section 14; step 12): two real
//! `umbel-first-party serve --http` processes on one `oauth` workspace, with `[http.tls]`, behind
//! [`super::balancer::Balancer`], trusting `umbel-testkit-idp` for both issuers of the namespace
//! `idp` (its `ca_file`), with the kit's person login. Tokens come from the kit's real flows: the
//! authorization code grant with PKCE at `as` for ada and bo, and the enterprise-managed path for
//! cy (an ID token at `idp`, an ID-JAG, then an access token at `as`). The browser half (the person
//! page's link, the login at the kit, the decision form) is [`Browser`].
//!
//! The HTTP client is the host's own (`tests/support/hosted.rs`, included as [`super::net`]):
//! one connection per request, so consecutive requests through the balancer alternate processes.

use std::io::{BufRead, BufReader, Read};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use umbel_testkit_idp::{Client as KitClient, Endpoint, Issuer, Pkce, ScriptedLogin, TestIdp};

use super::balancer::Balancer;
use super::binary::BIN;
use super::net::{Client, Reply};

/// The public URL: its host is in `allowed_hosts` without a port, so the balancer's and each
/// process's ports are all admitted.
pub const PUBLIC_URL: &str = "https://127.0.0.1/mcp";
/// The origin a decision's form posts from.
pub const ORIGIN: &str = "https://127.0.0.1";
/// The person page's redirect URI, as the host derives it from the public URL.
pub const PAGE_REDIRECT: &str = "https://127.0.0.1/mcp/d/return";
/// The person page's client at the identity provider, and its secret (passed to each process
/// in `UMBEL_TEST_PERSON_SECRET`).
pub const PAGE_CLIENT: &str = "umbel-person-page";
pub const PAGE_SECRET: &str = "person-page-test-secret-exit-5c2a";
const PAGE_SECRET_ENV: &str = "UMBEL_TEST_PERSON_SECRET";
/// The MCP client every user's agent runs, registered at both roles of the kit.
pub const APP: &str = "mcp-client";
const APP_SECRET: &str = "mcp-client-secret";
const APP_REDIRECT: &str = "https://client.test/callback";
/// A second client of ada's, for "ada's decision retried by another client of hers".
pub const OTHER_APP: &str = "mcp-other-client";
/// Every scope of the two spaces.
pub const ALL_SCOPES: &str = "umbel:read umbel:write";

/// Variables a child must not inherit (as `binary.rs`'s).
const SCRUBBED: [&str; 10] = [
    "UMBEL_WORKSPACE",
    "UMBEL_LOG",
    "UMBEL_HTTP_BIND",
    "UMBEL_TASK",
    "UMBEL_TEST_HUMAN_PRESENT",
    "UMBEL_TEST_CLOCK",
    "UMBEL_BIN",
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "AI_AGENT",
];

/// The section 14 workspace: namespace `idp` holding both issuers, its person login at `idp`
/// (`acr_values = ["phr"]`, `uv_amr = ["pin"]`; the kit's users log in with `["hwk", "pin"]`),
/// `local_id = "idp/ada"` with the legacy `human:ada` as an equivalent, the claim group `eng`
/// (ada and cy carry `groups: ["eng"]`), the approver group `kb-owners` (ada and cy), spaces
/// `alpha` (anyone's) and `beta` (bo's alone), the sources, knowledge and memory plugins, and
/// `hold` (the test build's long job). `alpha`'s collection `handbook` sets `approve_over_mcp`.
/// `extra` is appended.
pub fn config(kit: &TestIdp, extra: &str) -> String {
    format!(
        r#"config_version = 10
default_space = "alpha"

[principal]
local_id = "idp/ada"

[principal.equivalents]
"human:ada" = "human:idp/ada"

[http]
public_url = "{PUBLIC_URL}"
allowed_hosts = ["127.0.0.1"]

[http.tls]
cert = "tls/cert.pem"
key = "tls/key.pem"

[auth]
mode = "oauth"

[auth.namespaces.idp]
person = {{ issuer = "idp", client_id = "{PAGE_CLIENT}", client_secret_env = "{PAGE_SECRET_ENV}", acr_values = ["phr"], uv_amr = ["pin"] }}

[auth.issuers.idp]
issuer = "{idp}"
namespace = "idp"
access_tokens = false
ca_file = "trust/kit.pem"

[auth.issuers.as]
issuer = "{as_}"
namespace = "idp"
algorithms = ["ES256", "RS256"]
ca_file = "trust/kit.pem"

[access.groups.eng]
members = []
claim = {{ issuer = "as", name = "groups", value = "eng" }}

[access.groups.kb-owners]
members = ["human:idp/ada", "human:idp/cy"]

[spaces.alpha]
[spaces.alpha.collections.handbook]
root = "spaces/alpha/handbook"

[spaces.beta]
readers = ["human:idp/bo"]
[spaces.beta.collections.handbook]
root = "spaces/beta/handbook"

[plugins]
enabled = ["sources", "knowledge", "memory", "hold"]

[plugins.sources]
source = "compiled:sources"
[plugins.sources.grants.documents_write]
allow = ["alpha/*", "beta/*"]
[plugins.sources.grants.records_write]
allow = ["alpha", "beta"]

[plugins.knowledge]
source = "compiled:knowledge"
[plugins.knowledge.grants.index_write]
allow = ["alpha", "beta"]
[plugins.knowledge.grants.graph_write]
allow = ["alpha", "beta"]
[plugins.knowledge.grants.records_write]
allow = ["alpha", "beta"]
[plugins.knowledge.grants.documents_write]
allow = ["alpha/*", "beta/*"]
[plugins.knowledge.grants.content_write]
allow = ["alpha/*", "beta/*"]

[plugins.knowledge.config.areas.handbook]
space = "alpha"
collection = "handbook"
approvers = ["group:kb-owners"]
approve_over_mcp = true

[plugins.memory]
source = "compiled:memory"
[plugins.memory.grants.memory_write]
allow = ["alpha", "beta"]

[plugins.hold]
source = "compiled:hold"

{extra}
"#,
        idp = kit.identity_provider().issuer(),
        as_ = kit.authorization_server().issuer(),
    )
}

/// A document of `alpha`'s handbook readable by `access` (`space` when empty), whose body
/// carries `words`.
pub fn document(title: &str, access: &[&str], words: &str) -> String {
    let access = if access.is_empty() {
        String::new()
    } else {
        format!(
            "access: [{}]\n",
            access
                .iter()
                .map(|a| a.to_string())
                .collect::<Vec<_>>()
                .join(", ")
        )
    };
    format!("---\n{access}title: {title}\n---\n# {title}\n\n{words}\n")
}

/// The server certificate (for `127.0.0.1`) and the kit's CA, as `config` names them.
pub fn write_files(dir: &Path, kit: &TestIdp) {
    let tls = dir.join("tls");
    std::fs::create_dir_all(&tls).unwrap();
    let server = kit.ca().server_certificate(&["127.0.0.1"]).unwrap();
    std::fs::write(tls.join("cert.pem"), server.certificate_pem()).unwrap();
    std::fs::write(tls.join("key.pem"), server.private_key_pem()).unwrap();
    let trust = dir.join("trust");
    std::fs::create_dir_all(&trust).unwrap();
    std::fs::write(trust.join("kit.pem"), kit.ca().certificate_pem()).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for (path, mode) in [
            (dir.to_path_buf(), 0o700),
            (tls.clone(), 0o700),
            (tls.join("cert.pem"), 0o644),
            (tls.join("key.pem"), 0o600),
            (trust.clone(), 0o700),
            (trust.join("kit.pem"), 0o644),
        ] {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
        }
    }
}

/// Register the person page's client and the agents' clients at the kit.
pub fn register(kit: &TestIdp) {
    kit.identity_provider().register_client(
        KitClient::confidential(PAGE_CLIENT, PAGE_SECRET).redirect_uri(PAGE_REDIRECT),
    );
    for id in [APP, OTHER_APP] {
        kit.identity_provider()
            .register_client(KitClient::confidential(id, APP_SECRET).redirect_uri(APP_REDIRECT));
        kit.authorization_server()
            .register_client(KitClient::confidential(id, APP_SECRET).redirect_uri(APP_REDIRECT));
    }
}

/// Everything a stream wrote, once [`LogReader::drain`] has waited for its end.
#[derive(Debug, Clone)]
pub struct DrainedLog {
    pub lines: Vec<String>,
    /// Why `lines` may lack the end of the stream; `None` when it was read to its end.
    pub gap: Option<String>,
}

/// A thread collecting a stream's lines. Bytes that are not UTF-8 are replaced, never a reason to
/// stop: a later line may be the one a failing test needs (#5413).
#[derive(Default)]
pub struct LogReader {
    lines: Arc<Mutex<Vec<String>>>,
    thread: Option<JoinHandle<std::io::Result<()>>>,
}

impl LogReader {
    /// Collect `stream`'s lines, sending each to `tx` as well.
    pub fn start(&mut self, stream: impl Read + Send + 'static, tx: mpsc::Sender<String>) {
        let kept = Arc::clone(&self.lines);
        self.thread = Some(std::thread::spawn(move || {
            let mut stream = BufReader::new(stream);
            let mut bytes = Vec::new();
            loop {
                bytes.clear();
                let read = stream.read_until(b'\n', &mut bytes);
                // Bytes read before an error are still kept.
                if !bytes.is_empty() {
                    let line = bytes.strip_suffix(b"\n").unwrap_or(&bytes);
                    let line = line.strip_suffix(b"\r").unwrap_or(line);
                    let line = String::from_utf8_lossy(line).into_owned();
                    kept.lock().unwrap().push(line.clone());
                    let _ = tx.send(line);
                }
                if read? == 0 {
                    return Ok(());
                }
            }
        }));
    }

    /// The lines so far.
    pub fn lines(&self) -> Vec<String> {
        self.lines.lock().unwrap().clone()
    }

    /// Wait up to `within` for the end of the stream, whose writer must have stopped.
    pub fn drain(&mut self, within: Duration) -> DrainedLog {
        let deadline = Instant::now() + within;
        while self.thread.as_ref().is_some_and(|t| !t.is_finished()) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        let gap = match self.thread.take_if(|t| t.is_finished()) {
            None => Some("its end was not reached".to_owned()),
            Some(thread) => match thread.join() {
                Ok(Ok(())) => None,
                Ok(Err(error)) => Some(format!("reading it failed ({:?})", error.kind())),
                Err(_) => Some("its reader panicked".to_owned()),
            },
        };
        DrainedLog {
            lines: self.lines(),
            gap,
        }
    }
}

/// One `serve --http` process, killed when dropped.
pub struct Server {
    child: Option<Child>,
    pub address: SocketAddr,
    log: LogReader,
}

impl Server {
    /// Start `umbel-first-party serve --http` on `dir`, bound to `127.0.0.1:0`, and wait for its
    /// listening line.
    pub fn spawn(dir: &Path) -> Self {
        Self::spawn_logged(dir, None)
    }

    /// [`Self::spawn`] with `--log <filter>` when `log` is given.
    pub fn spawn_logged(dir: &Path, log: Option<&str>) -> Self {
        let mut command = Command::new(BIN);
        for name in SCRUBBED {
            command.env_remove(name);
        }
        if let Some(filter) = log {
            command.args(["--log", filter]);
        }
        command
            .args(["serve", "--http", "--bind", "127.0.0.1:0"])
            .current_dir(dir)
            .env(PAGE_SECRET_ENV, PAGE_SECRET)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        let mut child = command.spawn().expect("spawning umbel-first-party");
        let stderr = child.stderr.take().unwrap();
        let (tx, rx): (_, Receiver<String>) = mpsc::channel();
        // Guarded from here on: a startup that fails below kills and reaps the child as it
        // unwinds, so no server outlives the test.
        let mut server = Self {
            child: Some(child),
            address: SocketAddr::from(([127, 0, 0, 1], 0)),
            log: LogReader::default(),
        };
        server.log.start(stderr, tx);
        // One deadline for the whole startup, however many lines come before the listening one.
        let deadline = std::time::Instant::now() + Duration::from_secs(60);
        server.address = loop {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            let line = rx
                .recv_timeout(left)
                .unwrap_or_else(|_| panic!("no listening line: {:?}", server.log()));
            if let Some(rest) = line.strip_prefix("umbel listening on https://") {
                break rest
                    .split('/')
                    .next()
                    .and_then(|address| address.parse::<SocketAddr>().ok())
                    .unwrap_or_else(|| panic!("a listening line without an address: {line}"));
            }
        };
        server
    }

    /// Every line it wrote to stderr so far.
    pub fn log(&self) -> Vec<String> {
        self.log.lines()
    }

    /// Kill the process and return its whole stderr log, waiting up to `within` for its end.
    pub fn stop_and_drain(&mut self, within: Duration) -> DrainedLog {
        self.kill();
        self.log.drain(within)
    }

    /// Kill the process outright (SIGKILL), as a crash would, and wait for it.
    pub fn kill(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.kill();
    }
}

/// The deployment: the kit, the workspace, two processes and the balancer.
pub struct Deployment {
    pub kit: TestIdp,
    pub dir: tempfile::TempDir,
    pub servers: Vec<Server>,
    pub balancer: Balancer,
}

impl Deployment {
    /// Start the kit, write the workspace with `extra` appended to [`config`] and `files` (paths
    /// relative to the workspace), and start two processes behind the balancer.
    pub async fn start(extra: &str, files: &[(&str, String)]) -> Self {
        Self::start_with(|kit| config(kit, extra), files).await
    }

    /// Start the kit, write the workspace with `make_config(kit)` and `files`, and start two
    /// processes behind the balancer.
    pub async fn start_with(
        make_config: impl FnOnce(&TestIdp) -> String,
        files: &[(&str, String)],
    ) -> Self {
        let kit = TestIdp::start().await.unwrap();
        register(&kit);
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("umbel.toml"), make_config(&kit)).unwrap();
        write_files(dir.path(), &kit);
        for (path, text) in files {
            let path = dir.path().join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        let servers = vec![Server::spawn(dir.path()), Server::spawn(dir.path())];
        let balancer = Balancer::start(&[servers[0].address, servers[1].address]).await;
        Self {
            kit,
            dir,
            servers,
            balancer,
        }
    }

    pub fn path(&self, relative: &str) -> PathBuf {
        self.dir.path().join(relative)
    }

    /// A client of the balancer, trusting the kit's CA.
    pub fn client(&self) -> Client {
        Client::tls(self.balancer.address, self.kit.ca().certificate_pem(), None)
            .with_host("127.0.0.1")
    }

    /// A client of process `index` alone.
    pub fn direct(&self, index: usize) -> Client {
        Client::tls(
            self.servers[index].address,
            self.kit.ca().certificate_pem(),
            None,
        )
        .with_host("127.0.0.1")
    }

    /// A client of the kit itself.
    pub fn kit_client(&self) -> Client {
        Client::tls(self.kit.address(), self.kit.ca().certificate_pem(), None)
    }

    /// The access token `user` gets for `client` through the authorization code grant with PKCE
    /// at `as`, for the resource [`PUBLIC_URL`] and `scope`.
    pub async fn login_token_for(&self, user: &str, client: &str, scope: &str) -> String {
        let issuer = self.kit.authorization_server();
        let code = self.authorize(issuer, user, client, scope).await;
        let reply = self
            .post_form(
                issuer,
                client,
                &[
                    ("grant_type", "authorization_code"),
                    ("code", &code.0),
                    ("redirect_uri", APP_REDIRECT),
                    ("code_verifier", &code.1.verifier),
                    ("resource", PUBLIC_URL),
                ],
            )
            .await;
        assert_eq!(reply.status, 200, "{}", reply.text);
        reply.json()["access_token"].as_str().unwrap().to_owned()
    }

    /// [`Self::login_token_for`] with the agents' client and every scope.
    pub async fn login_token(&self, user: &str) -> String {
        self.login_token_for(user, APP, ALL_SCOPES).await
    }

    /// The enterprise-managed path (section 3.4): `user` logs in at `idp` for an ID token, which
    /// `idp` exchanges for an ID-JAG naming `as` and [`PUBLIC_URL`], which `as` redeems for the
    /// access token.
    pub async fn enterprise_token(&self, user: &str, scope: &str) -> String {
        let idp = self.kit.identity_provider();
        let code = self.authorize(idp, user, APP, "openid").await;
        let reply = self
            .post_form(
                idp,
                APP,
                &[
                    ("grant_type", "authorization_code"),
                    ("code", &code.0),
                    ("redirect_uri", APP_REDIRECT),
                    ("code_verifier", &code.1.verifier),
                ],
            )
            .await;
        assert_eq!(reply.status, 200, "{}", reply.text);
        let id_token = reply.json()["id_token"].as_str().unwrap().to_owned();
        let reply = self
            .post_form(
                idp,
                APP,
                &[
                    ("grant_type", umbel_testkit_idp::TOKEN_EXCHANGE_GRANT),
                    ("requested_token_type", umbel_testkit_idp::ID_JAG_TOKEN_TYPE),
                    ("audience", self.kit.authorization_server().issuer()),
                    ("resource", PUBLIC_URL),
                    ("scope", scope),
                    ("subject_token", &id_token),
                    ("subject_token_type", umbel_testkit_idp::ID_TOKEN_TOKEN_TYPE),
                ],
            )
            .await;
        assert_eq!(reply.status, 200, "{}", reply.text);
        let assertion = reply.json()["access_token"].as_str().unwrap().to_owned();
        let reply = self
            .post_form(
                self.kit.authorization_server(),
                APP,
                &[
                    ("grant_type", umbel_testkit_idp::JWT_BEARER_GRANT),
                    ("assertion", &assertion),
                ],
            )
            .await;
        assert_eq!(reply.status, 200, "{}", reply.text);
        reply.json()["access_token"].as_str().unwrap().to_owned()
    }

    /// Log `user` in at `issuer`'s authorization endpoint (a scripted login) for `client`: the
    /// code and its PKCE pair.
    async fn authorize(
        &self,
        issuer: &Issuer,
        user: &str,
        client: &str,
        scope: &str,
    ) -> (String, Pkce) {
        let pkce = Pkce::new();
        issuer.script_login(ScriptedLogin::user(user));
        let query = form(&[
            ("response_type", "code"),
            ("client_id", client),
            ("redirect_uri", APP_REDIRECT),
            ("scope", scope),
            ("state", "state-exit"),
            ("nonce", "nonce-exit"),
            ("code_challenge", &pkce.challenge),
            ("code_challenge_method", "S256"),
            ("resource", PUBLIC_URL),
        ]);
        let url = format!("{}?{query}", issuer.url(Endpoint::Authorization));
        let path = url.strip_prefix(self.kit.base_url()).unwrap().to_owned();
        let reply = self.kit_client().get(&path, &[]).await;
        assert!(
            reply.status == 302 || reply.status == 303,
            "{} {}",
            reply.status,
            reply.text
        );
        let location = reply.headers["location"].to_str().unwrap().to_owned();
        let code = query_value(&location, "code").unwrap_or_else(|| panic!("{location}"));
        (code, pkce)
    }

    async fn post_form(&self, issuer: &Issuer, client: &str, pairs: &[(&str, &str)]) -> Reply {
        let mut pairs = pairs.to_vec();
        pairs.push(("client_id", client));
        pairs.push(("client_secret", APP_SECRET));
        let url = issuer.url(Endpoint::Token);
        let path = url.strip_prefix(self.kit.base_url()).unwrap().to_owned();
        let client = self.kit_client();
        client
            .send(client.request(
                "POST",
                &path,
                &[("content-type", "application/x-www-form-urlencoded")],
                form(&pairs),
            ))
            .await
    }
}

/// `pairs` as `application/x-www-form-urlencoded`.
pub fn form(pairs: &[(&str, &str)]) -> String {
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    for (name, value) in pairs {
        serializer.append_pair(name, value);
    }
    serializer.finish()
}

/// The value of `name` in `url`'s query.
pub fn query_value(url: &str, name: &str) -> Option<String> {
    let query = url.split_once('?')?.1;
    url::form_urlencoded::parse(query.as_bytes())
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.into_owned())
}

/// `url`'s path and query: what follows its origin.
pub fn path_of(url: &str) -> String {
    match url.split_once("://") {
        Some((_, rest)) => rest
            .find('/')
            .map_or("/".to_owned(), |at| rest[at..].to_owned()),
        None => url.to_owned(),
    }
}

// ─── MCP over HTTP ───────────────────────────────────────────────────────────────────────────

/// The `_meta` of a 2026-07-28 client that declared URL-mode elicitation (and form mode, so a
/// form the server must never send could be sent) and, when `tasks`, the tasks extension.
pub fn meta(tasks: bool) -> Value {
    let mut meta = umbel::testkit::mcp::modern_meta();
    meta["io.modelcontextprotocol/clientCapabilities"] =
        json!({ "elicitation": { "url": {}, "form": {} } });
    if tasks {
        meta["io.modelcontextprotocol/clientCapabilities"]["extensions"] =
            json!({ "io.modelcontextprotocol/tasks": {} });
    }
    meta
}

/// A JSON-RPC request `method` with `params`, sending `token` when given, and `name` as the
/// `Mcp-Name` header.
pub async fn rpc(
    client: &Client,
    token: Option<&str>,
    method: &str,
    name: Option<&str>,
    params: Value,
) -> Reply {
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    let bearer = token.map(|token| format!("Bearer {token}"));
    let mut headers = vec![
        ("content-type", "application/json"),
        ("accept", "application/json, text/event-stream"),
        ("mcp-protocol-version", "2026-07-28"),
        ("mcp-method", method),
    ];
    if let Some(name) = name {
        headers.push(("mcp-name", name));
    }
    if let Some(bearer) = &bearer {
        headers.push(("authorization", bearer));
    }
    client
        .send(client.request("POST", "/mcp", &headers, body.to_string()))
        .await
}

/// `tools/call` of `tool` with `arguments` and `extra` params (`inputResponses`,
/// `requestState`, `task`), from the client of [`meta`].
pub async fn call_raw(
    client: &Client,
    token: &str,
    tool: &str,
    arguments: Value,
    extra: Value,
) -> Reply {
    let tasks = extra.get("task").is_some();
    let mut params = json!({ "name": tool, "arguments": arguments, "_meta": meta(tasks) });
    if let Value::Object(extra) = extra {
        for (key, value) in extra {
            params[key] = value;
        }
    }
    rpc(client, Some(token), "tools/call", Some(tool), params).await
}

/// [`call_raw`], which must answer 200: its JSON-RPC body.
pub async fn call(client: &Client, token: &str, tool: &str, arguments: Value) -> Value {
    call_with(client, token, tool, arguments, json!({})).await
}

/// [`call_raw`] with `extra`, which must answer 200.
pub async fn call_with(
    client: &Client,
    token: &str,
    tool: &str,
    arguments: Value,
    extra: Value,
) -> Value {
    let reply = call_raw(client, token, tool, arguments, extra).await;
    assert_eq!(reply.status, 200, "{tool}: {}", reply.text);
    reply.json()
}

/// The `CommandResult` of a call's answer.
pub fn result(answer: &Value) -> Value {
    answer["result"]["structuredContent"].clone()
}

/// The data of a successful call.
pub async fn data(client: &Client, token: &str, tool: &str, arguments: Value) -> Value {
    let answer = call(client, token, tool, arguments).await;
    let result = result(&answer);
    assert_eq!(result["success"], json!(true), "{tool}: {answer}");
    result["data"].clone()
}

// ─── The person page ─────────────────────────────────────────────────────────────────────────

/// An `input_required` answer's URL-mode relay prompt.
#[derive(Debug, Clone)]
pub struct Asked {
    pub url: String,
    pub state: String,
}

impl Asked {
    pub fn path(&self) -> String {
        path_of(&self.url)
    }
}

/// The relay prompt of an answer, which must be `input_required` with exactly one request, in
/// URL mode.
pub fn asked(answer: &Value) -> Asked {
    let result = &answer["result"];
    assert_eq!(result["resultType"], "input_required", "{answer}");
    let requests = result["inputRequests"].as_object().unwrap();
    assert_eq!(requests.len(), 1, "{answer}");
    let params = &requests["relay"]["params"];
    assert_eq!(params["mode"], "url", "no form, only URL mode: {answer}");
    Asked {
        url: params["url"].as_str().unwrap().to_owned(),
        state: result["requestState"].as_str().unwrap().to_owned(),
    }
}

/// The retry carrying the relay's `accept` and `state`.
pub fn accepted(state: &str) -> Value {
    json!({ "inputResponses": { "relay": { "action": "accept" } }, "requestState": state })
}

/// A browser: a client of the balancer, logging in at the kit.
pub struct Browser<'a> {
    pub deployment: &'a Deployment,
    pub client: Client,
}

/// What a completed login shows: the cookie, the page, and its form's `login` and `csrf`.
pub struct LoggedIn {
    pub cookie: String,
    pub page: Reply,
    pub form: Option<(String, String)>,
}

impl<'a> Browser<'a> {
    pub fn new(deployment: &'a Deployment) -> Self {
        Self {
            deployment,
            client: deployment.client(),
        }
    }

    /// Open the page at `path` with no cookie, log in at the kit with `login`, and come back.
    pub async fn login(&self, path: &str, login: ScriptedLogin) -> LoggedIn {
        let opened = self.client.get(path, &[]).await;
        assert_eq!(opened.status, 302, "{}", opened.text);
        let location = opened.headers["location"].to_str().unwrap().to_owned();
        let set_cookie = opened.headers["set-cookie"].to_str().unwrap().to_owned();
        let cookie = set_cookie.split(';').next().unwrap().to_owned();
        let kit = &self.deployment.kit;
        kit.identity_provider().script_login(login);
        let at_kit = location
            .strip_prefix(kit.base_url())
            .unwrap_or(&location)
            .to_owned();
        let reply = self.deployment.kit_client().get(&at_kit, &[]).await;
        assert!(reply.status == 302 || reply.status == 303, "{}", reply.text);
        let back = reply.headers["location"].to_str().unwrap().to_owned();
        assert!(back.starts_with(&format!("{ORIGIN}/")), "{back}");
        let page = self
            .client
            .get(&path_of(&back), &[("cookie", cookie.as_str())])
            .await;
        let form = form_fields(&page.text);
        LoggedIn { cookie, page, form }
    }

    /// Post `decision` (`approve` or `decline`) on the page at `path` after `logged`.
    pub async fn decide(&self, path: &str, logged: &LoggedIn, decision: &str) -> Reply {
        let (login, csrf) = logged.form.clone().expect("a decision form");
        let fields = format!("login={login}&csrf={csrf}&decision={decision}");
        self.client
            .send(self.client.request(
                "POST",
                path,
                &[
                    ("content-type", "application/x-www-form-urlencoded"),
                    ("cookie", logged.cookie.as_str()),
                    ("origin", ORIGIN),
                ],
                fields,
            ))
            .await
    }

    /// Log in as `user` (with the kit's default `acr` and `amr`) and decide.
    pub async fn decide_as(&self, path: &str, user: &str, decision: &str) -> Reply {
        let logged = self.login(path, ScriptedLogin::user(user)).await;
        assert_eq!(logged.page.status, 200, "{}", logged.page.text);
        self.decide(path, &logged, decision).await
    }
}

/// The decision form's hidden `login` and `csrf` values in a rendered page.
pub fn form_fields(page: &str) -> Option<(String, String)> {
    let value = |name: &str| {
        let marker = format!("name=\"{name}\" value=\"");
        let start = page.find(&marker)? + marker.len();
        let end = page[start..].find('"')? + start;
        Some(page[start..end].to_owned())
    };
    Some((value("login")?, value("csrf")?))
}

/// Wait up to `seconds` for `condition`, checking every 50 milliseconds.
pub async fn eventually(seconds: u64, mut condition: impl AsyncFnMut() -> bool) -> bool {
    let deadline = std::time::Instant::now() + Duration::from_secs(seconds);
    while std::time::Instant::now() < deadline {
        if condition().await {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    false
}
