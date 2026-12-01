//! The network (M1 step 6, #2918): a machine's only way out, and what each step tried to reach.
//!
//! A machine has no network of its own. The runtime starts it with `--network none`, so inside it
//! there is no interface but loopback: no route, no resolver and no IPv6 address, whatever its
//! code tries. For each step the supervisor opens a [`Tunnel`]: the runtime starts the image's
//! relay in the machine through its own `exec` ([`crate::runtime::Runtime::open_relay`]), as a
//! user that is not the steps' user, and the relay listens on a port of 127.0.0.1 inside the
//! machine and carries every connection to that port over its standard input and output to the
//! host, unread. Here, in the host's process, each connection is read as an HTTP `CONNECT`
//! request, allowed or refused by the step's policy, and counted. The step is told the port in its
//! proxy variables (`HTTPS_PROXY` and the others, [`host_env`]).
//!
//! A connection is allowed only when it is a `CONNECT` to port 443 of a host name its policy names,
//! exactly. An address (`1.2.3.4`, `[::1]`), another port, another method or a name the policy
//! does not name is refused with a `403` (or `405`) and counted by host and port. The host
//! resolves an allowed name itself; a name it cannot resolve or reach is answered `502` and
//! counted as unreachable, which makes a failed step's fault the network's
//! ([`crate::supervisor`]). The relay ends with the step, and the supervisor stops whatever a step
//! left running before the next starts, so nothing started under one step's policy reaches
//! anything during the next.
//!
//! What a step asked for is written by code under validation: a host it names is kept only in a
//! host name's own characters and length ([`clean_host`]), so no other text reaches a result.
//!
//! [`Proxy`] is the long-lived part, which the binary's `main` makes and hands to the supervisor
//! with its dialer: tests give it one that reaches nothing outside the test.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::{self, Read, Write};
use std::net::{IpAddr, Shutdown, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::runtime::{RelayIo, Runtime};

/// The one port a policy's hosts are reached on.
pub const ALLOWED_PORT: u16 = 443;

/// The most bytes one frame carries, as the relay sends and takes them.
pub const MAX_PAYLOAD: usize = 16 * 1024;

/// A frame's header: one byte of type, four of connection id and four of length.
pub const HEADER: usize = 9;

/// The relay's frame types: its hello (the port it listens on), a connection opened, a
/// connection's bytes, and a connection closed.
pub mod frame {
    /// The relay's first frame: the port it listens on, in ASCII.
    pub const HELLO: u8 = b'H';
    /// A connection to the relay's port opened.
    pub const OPEN: u8 = b'O';
    /// A connection's bytes, either way.
    pub const DATA: u8 = b'D';
    /// A connection closed, either way.
    pub const CLOSE: u8 = b'C';
}

/// The most bytes a request's head may take before it is refused unread.
const MAX_REQUEST_BYTES: usize = 8 * 1024;

/// The most connections a step holds open at once; another is closed at once.
const MAX_CONNECTIONS: usize = 256;

/// The most distinct `(host, port)` pairs counted by name in one step: a pair first seen after
/// them is not listed, though its connections are still in `refusedTotal`.
const MAX_TRACKED: usize = 1_000;

/// How many refused (and unreachable) entries a result lists, the most counted first.
pub const LISTED: usize = 20;

/// How long the relay has to say which port it listens on.
const HELLO_TIMEOUT: Duration = Duration::from_secs(30);

/// How long the host tries to reach an allowed host.
pub const DIAL_TIMEOUT: Duration = Duration::from_secs(15);

/// How many frames of one connection wait for its handler before the relay's reader waits too.
const QUEUE: usize = 16;

/// How long a write to an allowed host may block before the connection is dropped.
const UPSTREAM_WRITE_TIMEOUT: Duration = Duration::from_secs(120);

/// How long closing a tunnel waits for its reader to finish.
const CLOSE_WAIT: Duration = Duration::from_secs(5);

/// The longest host name kept: DNS's limit.
const MAX_HOST: usize = 253;

/// What a refused or unreachable entry names when the request named no host the host keeps.
pub const UNREADABLE: &str = "(unreadable)";

fn locked<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// One frame, encoded.
pub fn encode(kind: u8, id: u32, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(HEADER + payload.len());
    out.push(kind);
    out.extend_from_slice(&id.to_be_bytes());
    let length = u32::try_from(payload.len()).unwrap_or(u32::MAX);
    out.extend_from_slice(&length.to_be_bytes());
    out.extend_from_slice(payload);
    out
}

/// Read one frame: `None` at the end of the stream between frames.
///
/// # Errors
/// The stream's error, or `InvalidData` for a frame longer than [`MAX_PAYLOAD`] or one cut short.
pub fn read_frame(reader: &mut impl Read) -> io::Result<Option<(u8, u32, Vec<u8>)>> {
    let mut head = [0_u8; HEADER];
    let mut filled = 0;
    while filled < HEADER {
        match reader.read(&mut head[filled..]) {
            Ok(0) if filled == 0 => return Ok(None),
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "a frame cut short",
                ));
            }
            Ok(count) => filled += count,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
    let id = u32::from_be_bytes([head[1], head[2], head[3], head[4]]);
    let length = u32::from_be_bytes([head[5], head[6], head[7], head[8]]) as usize;
    if length > MAX_PAYLOAD {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("a frame of {length} bytes, more than {MAX_PAYLOAD}"),
        ));
    }
    let mut payload = vec![0_u8; length];
    reader.read_exact(&mut payload)?;
    Ok(Some((head[0], id, payload)))
}

/// One host and port a step tried, and how many times.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Reach {
    /// The host, as the request named it ([`clean_host`]).
    pub host: String,
    /// The port.
    pub port: u16,
    /// How many connections.
    pub count: u64,
}

/// What a step's connections came to, as `run-get` shows them.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Connections {
    /// Connections the proxy allowed and made.
    pub allowed: u64,
    /// The refused hosts and ports, the most refused first, at most [`LISTED`].
    pub refused: Vec<Reach>,
    /// Every refused connection, listed or not.
    pub refused_total: u64,
    /// Hosts its policy allows that the host could not resolve or reach, at most [`LISTED`].
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unreachable: Vec<Reach>,
}

/// The counts while a step runs.
#[derive(Debug, Default)]
struct Tally {
    allowed: u64,
    refused: BTreeMap<(String, u16), u64>,
    refused_total: u64,
    unreachable: BTreeMap<(String, u16), u64>,
}

fn bump(map: &mut BTreeMap<(String, u16), u64>, host: &str, port: u16) {
    let key = (host.to_owned(), port);
    if map.len() < MAX_TRACKED || map.contains_key(&key) {
        *map.entry(key).or_default() += 1;
    }
}

fn listed(map: &BTreeMap<(String, u16), u64>) -> Vec<Reach> {
    let mut entries: Vec<Reach> = map
        .iter()
        .map(|((host, port), count)| Reach {
            host: host.clone(),
            port: *port,
            count: *count,
        })
        .collect();
    // The most counted first; the map's order (host, then port) breaks ties.
    entries.sort_by_key(|entry| std::cmp::Reverse(entry.count));
    entries.truncate(LISTED);
    entries
}

impl Tally {
    fn connections(&self) -> Connections {
        Connections {
            allowed: self.allowed,
            refused: listed(&self.refused),
            refused_total: self.refused_total,
            unreachable: listed(&self.unreachable),
        }
    }
}

/// What a step's connection asked its proxy for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Asked {
    /// Whether it was a `CONNECT`.
    pub connect: bool,
    /// The host it named ([`clean_host`]).
    pub host: String,
    /// The port it named, or its scheme's.
    pub port: u16,
}

/// A host as a request named it, kept only when it is a host name's or an address's characters
/// (ASCII letters, digits, `.`, `-`, `_` and, for an IPv6 address, `:`) and at most 253 of them,
/// lowercased and without a final `.`; anything else is [`UNREADABLE`].
pub fn clean_host(host: &str) -> String {
    let host = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host);
    let host = host.strip_suffix('.').unwrap_or(host).to_ascii_lowercase();
    let fits = !host.is_empty()
        && host.len() <= MAX_HOST
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b':'));
    if fits { host } else { UNREADABLE.to_owned() }
}

/// Split `authority` (`host:port`, `[v6]:port` or a bare host) into its host and port.
fn authority(authority: &str, default_port: Option<u16>) -> Option<(String, u16)> {
    if let Some(rest) = authority.strip_prefix('[') {
        let (host, after) = rest.split_once(']')?;
        let port = match after.strip_prefix(':') {
            Some(port) => port.parse().ok()?,
            None if after.is_empty() => default_port?,
            None => return None,
        };
        return Some((clean_host(host), port));
    }
    match authority.rsplit_once(':') {
        Some((host, port)) if !host.contains(':') => Some((clean_host(host), port.parse().ok()?)),
        Some(_) => None,
        None => Some((clean_host(authority), default_port?)),
    }
}

/// Read a request's head (its line, through the blank line): what it asked for, or `None` when
/// it is not an HTTP/1 request the host can read.
pub fn parse_request(head: &[u8]) -> Option<Asked> {
    let line_end = head.windows(2).position(|pair| pair == b"\r\n")?;
    let line = std::str::from_utf8(&head[..line_end]).ok()?;
    let mut parts = line.split(' ');
    let (method, target, version) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() || !version.starts_with("HTTP/1.") {
        return None;
    }
    if method == "CONNECT" {
        let (host, port) = authority(target, None)?;
        return Some(Asked {
            connect: true,
            host,
            port,
        });
    }
    // Any other method in a proxy's absolute form: `http://host[:port]/path`.
    let (scheme, rest) = target.split_once("://")?;
    let default = match scheme.to_ascii_lowercase().as_str() {
        "http" => 80,
        "https" => 443,
        _ => return None,
    };
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let named = &rest[..end];
    let named = named.rsplit_once('@').map_or(named, |(_, host)| host);
    let (host, port) = authority(named, Some(default))?;
    Some(Asked {
        connect: false,
        host,
        port,
    })
}

/// Whether the proxy lets `asked` through under a policy allowing `hosts` (lowercase names): a
/// `CONNECT` to port 443 of a name, not an address, that the policy names exactly.
pub fn allows(asked: &Asked, hosts: &BTreeSet<String>) -> bool {
    asked.connect
        && asked.port == ALLOWED_PORT
        && asked.host != UNREADABLE
        && asked.host.parse::<IpAddr>().is_err()
        && hosts.contains(&asked.host)
}

/// The environment the host adds to a step, over any the caller gave it: the proxy, on every
/// step, so what a step tries to reach is seen and counted whatever its policy, and loopback
/// left out of it, so a test's own servers are reached directly. A step whose policy allows no
/// host also gets `UV_OFFLINE=1`, so uv uses what the install step fetched and asks no index
/// (M0's measurements: validate passed with no network given it).
pub fn host_env(port: u16, offline: bool) -> BTreeMap<String, String> {
    let url = format!("http://127.0.0.1:{port}");
    let mut env: BTreeMap<String, String> =
        ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]
            .into_iter()
            .map(|name| (name.to_owned(), url.clone()))
            .collect();
    for name in ["NO_PROXY", "no_proxy"] {
        env.insert(name.to_owned(), "localhost,127.0.0.1,::1".to_owned());
    }
    if offline {
        env.insert("UV_OFFLINE".to_owned(), "1".to_owned());
    }
    env
}

/// How the host reaches a host a policy allows.
pub trait Dialer: Send + Sync {
    /// Connect to `host` at `port`.
    ///
    /// # Errors
    /// Why it could not: the name did not resolve, or no address answered.
    fn dial(&self, host: &str, port: u16) -> io::Result<TcpStream>;
}

/// The host's own resolver and sockets, each address tried for at most `timeout`.
#[derive(Debug, Clone, Copy)]
pub struct TcpDialer {
    timeout: Duration,
}

impl Default for TcpDialer {
    fn default() -> Self {
        Self {
            timeout: DIAL_TIMEOUT,
        }
    }
}

/// Whether the host never connects to `address` for a step, whatever name led there: its own
/// loopback, an unspecified address or `0.0.0.0/8`, a link-local one (cloud metadata services
/// among them), a private network's (RFC 1918, the shared 100.64.0.0/10 of carrier NAT and of
/// tailnets, and IPv6's unique local fc00::/7), the benchmarking 198.18.0.0/15, multicast and
/// reserved space (224.0.0.0 and up, and IPv6 multicast), NAT64's local-use prefix, and an IPv4
/// address carried in IPv6 (mapped, compatible, NAT64's well-known prefix, 6to4) that is any of
/// those. A policy lists public package registries; a name that resolves into the host's own
/// networks is never a way to reach them.
pub fn is_off_limits(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(v4) => {
            let [first, second, ..] = v4.octets();
            first == 0
                || first >= 224
                || v4.is_loopback()
                || v4.is_unspecified()
                || v4.is_link_local()
                || v4.is_private()
                || (first == 100 && (64..128).contains(&second))
                || (first == 198 && (18..20).contains(&second))
        }
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_unicast_link_local()
                || v6.is_unique_local()
                || v6.is_multicast()
                // An IPv4 address inside an IPv6 one: mapped (`::ffff:a.b.c.d`), compatible
                // (`::a.b.c.d`) or NAT64's well-known prefix (`64:ff9b::/96`).
                || v6
                    .to_ipv4()
                    .is_some_and(|v4| is_off_limits(IpAddr::V4(v4)))
                || (v6.segments()[..6] == [0x64, 0xff9b, 0, 0, 0, 0]
                    && is_off_limits(IpAddr::V4(std::net::Ipv4Addr::from(
                        u32::try_from(v6.to_bits() & 0xffff_ffff).unwrap_or(0),
                    ))))
                // NAT64's local-use prefix, and 6to4, which carries an IPv4 address after 2002.
                || v6.segments()[..3] == [0x64, 0xff9b, 1]
                || (v6.segments()[0] == 0x2002
                    && is_off_limits(IpAddr::V4(std::net::Ipv4Addr::from(
                        u32::try_from((v6.to_bits() >> 80) & 0xffff_ffff).unwrap_or(0),
                    ))))
        }
    }
}

impl Dialer for TcpDialer {
    fn dial(&self, host: &str, port: u16) -> io::Result<TcpStream> {
        let mut last = io::Error::new(io::ErrorKind::NotFound, format!("{host} has no address"));
        for address in (host, port).to_socket_addrs()? {
            if is_off_limits(address.ip()) {
                last = io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    format!(
                        "{host} resolves to {}, which the host never connects a step to",
                        address.ip()
                    ),
                );
                continue;
            }
            match TcpStream::connect_timeout(&address, self.timeout) {
                Ok(stream) => return Ok(stream),
                Err(error) => last = error,
            }
        }
        Err(last)
    }
}

/// The host's network proxy: long-lived, made by the binary's `main` and handed to the
/// supervisor, which opens a [`Tunnel`] through it for each step.
pub struct Proxy {
    dialer: Arc<dyn Dialer>,
}

impl std::fmt::Debug for Proxy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Proxy").finish_non_exhaustive()
    }
}

impl Default for Proxy {
    fn default() -> Self {
        Self::new(Arc::new(TcpDialer::default()))
    }
}

type Writer = Mutex<Box<dyn Write + Send>>;

/// What a step's tunnel shares between its reader, its connections' workers and its owner.
struct Shared {
    /// The relay's standard input, the one way to the machine.
    writer: Writer,
    /// Each open connection's queue of bytes from the machine.
    queues: Mutex<HashMap<u32, mpsc::SyncSender<Vec<u8>>>>,
    tally: Mutex<Tally>,
    hosts: BTreeSet<String>,
    dialer: Arc<dyn Dialer>,
    /// The connections' workers alive now, each holding a [`Permit`] until it has stopped.
    live: AtomicUsize,
    /// Set when the tunnel closes: nothing is counted, dialed or carried after it.
    closing: AtomicBool,
    /// Latched when the reader blocks behind a connection's full queue, so [`Tunnel::lost_at_step_end`]
    /// knows the relay's output may be undrained and its carrier still waiting on it (#3374).
    backpressured: AtomicBool,
    /// When the reader saw the relay end, and why, if it did before the tunnel closed.
    ended: Mutex<Option<(Instant, String)>>,
    /// Every upstream socket open now, so closing the tunnel shuts them, which ends any read or
    /// write a worker is blocked in.
    sockets: Mutex<HashMap<u32, TcpStream>>,
}

impl Shared {
    fn send(&self, kind: u8, id: u32, payload: &[u8]) -> bool {
        let mut writer = locked(&self.writer);
        let mut ok = true;
        for chunk in payload.chunks(MAX_PAYLOAD) {
            ok &= writer.write_all(&encode(kind, id, chunk)).is_ok();
        }
        if payload.is_empty() {
            ok &= writer.write_all(&encode(kind, id, &[])).is_ok();
        }
        ok && writer.flush().is_ok()
    }

    fn closing(&self) -> bool {
        self.closing.load(Ordering::SeqCst)
    }

    /// Count with `change`, unless the tunnel has closed: what it said at its close stays.
    fn count(&self, change: impl FnOnce(&mut Tally)) {
        let mut tally = locked(&self.tally);
        if !self.closing() {
            change(&mut tally);
        }
    }

    fn refuse(&self, host: &str, port: u16) {
        self.count(|tally| {
            tally.refused_total += 1;
            bump(&mut tally.refused, host, port);
        });
    }
}

/// A connection's place among the [`MAX_CONNECTIONS`] a step may hold, from its worker's start
/// until it has stopped, whichever way it stops.
struct Permit(Arc<Shared>);

impl Drop for Permit {
    fn drop(&mut self) {
        self.0.live.fetch_sub(1, Ordering::SeqCst);
    }
}

/// One connection's worker.
struct Line {
    id: u32,
    shared: Arc<Shared>,
    /// Set by whichever side closes first, so the relay hears of the close once.
    closed: Arc<AtomicBool>,
    _permit: Permit,
}

impl Line {
    fn close(&self) {
        if !self.closed.swap(true, Ordering::SeqCst) {
            self.shared.send(frame::CLOSE, self.id, &[]);
        }
        locked(&self.shared.queues).remove(&self.id);
        if let Some(socket) = locked(&self.shared.sockets).remove(&self.id) {
            let _ = socket.shutdown(Shutdown::Both);
        }
    }

    fn answer(&self, status: &str) {
        let response =
            format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        self.shared.send(frame::DATA, self.id, response.as_bytes());
        self.close();
    }

    /// Read the request, judge it, and carry the connection when it is allowed.
    fn serve(self, queue: &mpsc::Receiver<Vec<u8>>) {
        let mut head = Vec::new();
        let end = loop {
            if let Some(at) = head.windows(4).position(|four| four == b"\r\n\r\n") {
                break at + 4;
            }
            if head.len() > MAX_REQUEST_BYTES {
                self.shared.refuse(UNREADABLE, 0);
                return self.answer("431 Request Header Fields Too Large");
            }
            match queue.recv() {
                Ok(bytes) => head.extend_from_slice(&bytes),
                // Closed before it asked for anything, or the tunnel closed: nothing was tried.
                Err(_) => return self.close(),
            }
        };
        let Some(asked) = parse_request(&head[..end]) else {
            self.shared.refuse(UNREADABLE, 0);
            return self.answer("400 Bad Request");
        };
        if !allows(&asked, &self.shared.hosts) {
            self.shared.refuse(&asked.host, asked.port);
            return self.answer(if asked.connect {
                "403 Forbidden"
            } else {
                "405 Method Not Allowed"
            });
        }
        if self.shared.closing() {
            return self.close();
        }
        let upstream = match self.shared.dialer.dial(&asked.host, asked.port) {
            Ok(upstream) => upstream,
            Err(_) => {
                self.shared
                    .count(|tally| bump(&mut tally.unreachable, &asked.host, asked.port));
                return self.answer("502 Bad Gateway");
            }
        };
        // A dial that finished after the tunnel closed carries nothing.
        let registered = upstream.try_clone().ok().is_some_and(|socket| {
            let mut sockets = locked(&self.shared.sockets);
            if self.shared.closing() {
                return false;
            }
            sockets.insert(self.id, socket);
            true
        });
        if !registered {
            let _ = upstream.shutdown(Shutdown::Both);
            return self.close();
        }
        self.shared.count(|tally| tally.allowed += 1);
        self.carry(upstream, &head[end..], queue);
    }

    fn carry(self, mut upstream: TcpStream, early: &[u8], queue: &mpsc::Receiver<Vec<u8>>) {
        let established = b"HTTP/1.1 200 Connection Established\r\n\r\n";
        let _ = upstream.set_write_timeout(Some(UPSTREAM_WRITE_TIMEOUT));
        if !self.shared.send(frame::DATA, self.id, established)
            || (!early.is_empty() && upstream.write_all(early).is_err())
        {
            return self.close();
        }
        let Ok(mut reading) = upstream.try_clone() else {
            return self.close();
        };
        let (shared, id, closed) = (Arc::clone(&self.shared), self.id, Arc::clone(&self.closed));
        let spawned = std::thread::Builder::new()
            .name(format!("loam-os-proxy-{id}"))
            .spawn(move || {
                let mut buffer = vec![0_u8; MAX_PAYLOAD];
                loop {
                    match reading.read(&mut buffer) {
                        Ok(0) | Err(_) => break,
                        Ok(count) => {
                            if !shared.send(frame::DATA, id, &buffer[..count]) {
                                break;
                            }
                        }
                    }
                }
                if !closed.swap(true, Ordering::SeqCst) {
                    shared.send(frame::CLOSE, id, &[]);
                }
                // Its queue's sender goes, so the worker below stops waiting.
                locked(&shared.queues).remove(&id);
            });
        if spawned.is_err() {
            return self.close();
        }
        while let Ok(bytes) = queue.recv() {
            if upstream.write_all(&bytes).is_err() {
                break;
            }
        }
        self.close();
    }
}

/// Why a tunnel's relay ended before the tunnel closed it, when it did.
type Lost = Option<String>;

/// One step's network: the relay in its machine and the host's side of every connection.
pub struct Tunnel {
    port: u16,
    shared: Arc<Shared>,
    stop: Option<Box<dyn FnOnce() + Send>>,
    /// Whether the runtime's process carrying the relay has ended ([`RelayIo::ended`]).
    ended: Box<dyn Fn() -> Option<String> + Send>,
    done: mpsc::Receiver<Lost>,
}

/// What a step's network came to when its tunnel closed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Closed {
    /// Its connections, as counted until the close. Whether the step lost its network is
    /// [`Tunnel::lost_at_step_end`], asked when the step's end is seen.
    pub connections: Connections,
}

impl std::fmt::Debug for Tunnel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Tunnel")
            .field("port", &self.port)
            .finish_non_exhaustive()
    }
}

impl Proxy {
    /// A proxy reaching allowed hosts through `dialer`.
    pub fn new(dialer: Arc<dyn Dialer>) -> Self {
        Self { dialer }
    }

    /// Open a step's network in `container`, allowing `hosts` (a policy's, as configured).
    ///
    /// # Errors
    /// Why there is none: the relay did not start or did not say which port it listens on.
    pub fn open(
        &self,
        runtime: &dyn Runtime,
        container: &str,
        hosts: &[String],
    ) -> Result<Tunnel, String> {
        let relay = runtime
            .open_relay(container)
            .map_err(|error| format!("the relay did not start: {error}"))?;
        self.attach(relay, hosts)
    }

    /// Serve a relay already started, allowing `hosts`: what [`Self::open`] does once the
    /// runtime has started it.
    ///
    /// # Errors
    /// Why there is no network: the relay did not say which port it listens on.
    pub fn attach(&self, relay: RelayIo, hosts: &[String]) -> Result<Tunnel, String> {
        let shared = Arc::new(Shared {
            writer: Mutex::new(relay.to_machine),
            queues: Mutex::new(HashMap::new()),
            tally: Mutex::new(Tally::default()),
            hosts: hosts.iter().map(|host| clean_host(host)).collect(),
            dialer: Arc::clone(&self.dialer),
            live: AtomicUsize::new(0),
            closing: AtomicBool::new(false),
            backpressured: AtomicBool::new(false),
            ended: Mutex::new(None),
            sockets: Mutex::new(HashMap::new()),
        });
        let (hello, port) = mpsc::sync_channel::<Result<u16, String>>(1);
        let (finished, done) = mpsc::channel();
        let mut from_machine = relay.from_machine;
        let reader = Arc::clone(&shared);
        let stop = relay.stop;
        let ended = relay.ended;
        let spawned = std::thread::Builder::new()
            .name("loam-os-relay".to_owned())
            .spawn(move || {
                let said = match read_frame(&mut from_machine) {
                    Ok(Some((frame::HELLO, _, payload))) => std::str::from_utf8(&payload)
                        .ok()
                        .and_then(|text| text.trim().parse::<u16>().ok())
                        .filter(|port| *port != 0)
                        .ok_or_else(|| "the relay named no port".to_owned()),
                    Ok(Some((kind, _, _))) => {
                        Err(format!("the relay began with frame `{}`", char::from(kind)))
                    }
                    Ok(None) => {
                        Err("the relay ended before it said which port it listens on".to_owned())
                    }
                    Err(error) => Err(format!(
                        "the relay's first frame could not be read: {error}"
                    )),
                };
                let ok = said.is_ok();
                let _ = hello.send(said);
                let lost = if ok {
                    read(&reader, &mut from_machine)
                } else {
                    None
                };
                let _ = finished.send(lost);
            });
        if let Err(error) = spawned {
            stop();
            return Err(format!("the relay's reader did not start: {error}"));
        }
        match port.recv_timeout(HELLO_TIMEOUT) {
            Ok(Ok(port)) => Ok(Tunnel {
                port,
                shared,
                stop: Some(stop),
                ended,
                done,
            }),
            Ok(Err(error)) => {
                stop();
                Err(error)
            }
            Err(_) => {
                stop();
                Err(format!(
                    "the relay did not say which port it listens on within {} s",
                    HELLO_TIMEOUT.as_secs()
                ))
            }
        }
    }
}

/// Read every frame from the machine and hand it to its connection's worker, until the relay
/// ends or sends a frame the host cannot read; then every worker's queue goes, so each stops.
/// Why it ended, unless the tunnel was closing.
fn read(shared: &Arc<Shared>, from_machine: &mut impl Read) -> Lost {
    let ended = loop {
        match read_frame(from_machine) {
            Ok(Some((frame::OPEN, id, _))) => open(shared, id),
            Ok(Some((frame::DATA, id, payload))) => {
                let queue = locked(&shared.queues).get(&id).cloned();
                // Waited for outside the lock, so a full queue holds up only this reader, and a
                // worker that stops drops its queue, which ends the wait. Latch `backpressured`
                // before blocking so `lost_at_step_end` knows output may still sit undrained (#3374).
                if let Some(queue) = queue
                    && let Err(mpsc::TrySendError::Full(payload)) = queue.try_send(payload)
                {
                    shared.backpressured.store(true, Ordering::SeqCst);
                    let _ = queue.send(payload);
                }
            }
            Ok(Some((frame::CLOSE, id, _))) => {
                locked(&shared.queues).remove(&id);
            }
            Ok(Some((kind, _, _))) => {
                break format!("the relay sent a frame of type `{}`", char::from(kind));
            }
            Ok(None) => break "the relay ended".to_owned(),
            Err(error) => break format!("the relay's frames could not be read: {error}"),
        }
    };
    let lost = (!shared.closing()).then_some(ended);
    if let Some(why) = &lost {
        // Held from before the time is taken until it is published: a supervisor asking with a
        // later cutoff waits for this end rather than passing it unpublished.
        let mut record = locked(&shared.ended);
        *record = Some((Instant::now(), why.clone()));
    }
    locked(&shared.queues).clear();
    lost
}

fn open(shared: &Arc<Shared>, id: u32) {
    let refuse = || {
        shared.send(frame::CLOSE, id, &[]);
    };
    if shared.closing() || locked(&shared.queues).contains_key(&id) {
        return refuse();
    }
    // A place is taken before the worker starts and given back only when it has stopped, so a
    // connection the machine closes while its worker still dials still counts against the limit.
    if shared.live.fetch_add(1, Ordering::SeqCst) >= MAX_CONNECTIONS {
        shared.live.fetch_sub(1, Ordering::SeqCst);
        return refuse();
    }
    let permit = Permit(Arc::clone(shared));
    let (sender, queue) = mpsc::sync_channel(QUEUE);
    locked(&shared.queues).insert(id, sender);
    let line = Line {
        id,
        shared: Arc::clone(shared),
        closed: Arc::new(AtomicBool::new(false)),
        _permit: permit,
    };
    let spawned = std::thread::Builder::new()
        .name(format!("loam-os-line-{id}"))
        .spawn(move || line.serve(&queue));
    if spawned.is_err() {
        // The worker and its permit went with the closure; its queue goes too.
        locked(&shared.queues).remove(&id);
        refuse();
    }
}

impl Tunnel {
    /// The port the relay listens on inside the machine.
    pub fn port(&self) -> u16 {
        self.port
    }

    /// End the step's network and say what it came to. The counts stop first, so what a worker
    /// still finishing does is not counted; then the runtime's `exec` is stopped and the relay's
    /// standard input closed, so it ends, and every upstream socket is shut, which ends whatever
    /// a worker was blocked on. Nothing reaches the network for the step after that.
    pub fn close(mut self) -> Closed {
        let _ = self.end();
        Closed {
            connections: locked(&self.shared.tally).connections(),
        }
    }

    /// Whether the step lost its network, and why, asked the moment its end is seen and before
    /// [`Self::close`]: the runtime's process carrying the relay had ended, or the reader had
    /// seen the relay end. The process is asked first and its answer fixes the cutoff, so an
    /// exit or an end read after it is not the step's (#3285).
    ///
    /// When both say running and the reader fell behind a connection's full queue, Docker's and
    /// Podman's `exec` stay alive until the relay's output is drained; `in_machine`, when given,
    /// asks [`Runtime::processes`] directly whether the relay still runs in the machine (#3374),
    /// by the container id the run's checkout found to be this workspace's, never by its name,
    /// which another runtime client can reuse. With no such id the relay is unverified: lost.
    pub fn lost_at_step_end(
        &self,
        in_machine: Option<(&dyn Runtime, Option<&str>)>,
    ) -> Option<String> {
        let carrier = (self.ended)();
        self.lost_with(carrier, Instant::now(), in_machine)
    }

    /// [`Self::lost_at_step_end`] given what the carrier said and the cutoff it fixed.
    fn lost_with(
        &self,
        carrier: Option<String>,
        at: Instant,
        in_machine: Option<(&dyn Runtime, Option<&str>)>,
    ) -> Option<String> {
        if let Some((when, why)) = locked(&self.shared.ended).as_ref()
            && *when <= at
        {
            return Some(why.clone());
        }
        if carrier.is_some() {
            return carrier;
        }
        if self.shared.backpressured.load(Ordering::SeqCst)
            && let Some((runtime, container)) = in_machine
        {
            let Some(container) = container else {
                return Some(
                    "the relay could not be checked while the host's reader waited on a full connection: the run's container has no id this workspace verified"
                        .to_owned(),
                );
            };
            return match runtime.processes(container) {
                Ok(processes) if processes.iter().any(|p| is_relay_process(&p.command)) => None,
                Ok(_) => Some(
                    "the relay ended while the host's reader waited on a full connection"
                        .to_owned(),
                ),
                // The host cannot tell whether its relay still runs: not the branch's doing.
                Err(error) => Some(format!(
                    "the relay could not be checked while the host's reader waited on a full connection: {error}"
                )),
            };
        }
        None
    }

    fn end(&mut self) -> Lost {
        let stop = self.stop.take()?;
        {
            let _counting = locked(&self.shared.tally);
            self.shared.closing.store(true, Ordering::SeqCst);
        }
        // Before the writer is taken: a write blocked on the relay's full input fails once the
        // runtime's process stops, which lets the writer go.
        stop();
        *locked(&self.shared.writer) = Box::new(io::sink());
        for (_, socket) in locked(&self.shared.sockets).drain() {
            let _ = socket.shutdown(Shutdown::Both);
        }
        locked(&self.shared.queues).clear();
        self.done.recv_timeout(CLOSE_WAIT).ok().flatten()
    }
}

/// Whether a process listing's command line is the host's relay ([`crate::runtime::NODE`]
/// running [`crate::runtime::RELAY`]).
pub fn is_relay_process(command: &str) -> bool {
    command
        .split_whitespace()
        .eq([crate::runtime::NODE, crate::runtime::RELAY])
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        let _ = self.end();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::{
        ContainerOwner, ContainerSpec, Copied, Disk, DiskUsage, Labelled, MachineDisk, Memory,
        NODE, OwnedContainer, Process, RELAY, RuntimeError, StepExit, StepSpec, Usage,
    };

    fn asked(head: &str) -> Option<Asked> {
        parse_request(head.as_bytes())
    }

    fn registries() -> BTreeSet<String> {
        ["registry.npmjs.org", "pypi.org"]
            .into_iter()
            .map(str::to_owned)
            .collect()
    }

    #[test]
    fn a_connect_names_its_host_and_port() {
        assert_eq!(
            asked("CONNECT Registry.NPMJS.org.:443 HTTP/1.1\r\nHost: x\r\n\r\n"),
            Some(Asked {
                connect: true,
                host: "registry.npmjs.org".to_owned(),
                port: 443
            })
        );
        assert_eq!(
            asked("CONNECT [2606:4700::1111]:443 HTTP/1.1\r\n\r\n"),
            Some(Asked {
                connect: true,
                host: "2606:4700::1111".to_owned(),
                port: 443
            })
        );
        // A CONNECT must name its port, and one request line has three parts.
        assert_eq!(asked("CONNECT pypi.org HTTP/1.1\r\n\r\n"), None);
        assert_eq!(asked("CONNECT pypi.org:443 HTTP/1.1 x\r\n\r\n"), None);
        assert_eq!(asked("CONNECT pypi.org:443 SPDY/3\r\n\r\n"), None);
        assert_eq!(asked("CONNECT pypi.org:99999 HTTP/1.1\r\n\r\n"), None);
        assert_eq!(asked("garbage"), None);
    }

    #[test]
    fn another_method_is_read_from_its_absolute_form() {
        assert_eq!(
            asked("GET http://user@collector.example.net/x?y HTTP/1.1\r\n\r\n"),
            Some(Asked {
                connect: false,
                host: "collector.example.net".to_owned(),
                port: 80
            })
        );
        assert_eq!(
            asked("POST https://pypi.org:8443/ HTTP/1.1\r\n\r\n"),
            Some(Asked {
                connect: false,
                host: "pypi.org".to_owned(),
                port: 8443
            })
        );
        assert_eq!(asked("GET /x HTTP/1.1\r\n\r\n"), None);
        assert_eq!(asked("GET ftp://pypi.org/ HTTP/1.1\r\n\r\n"), None);
    }

    #[test]
    fn a_host_keeps_only_a_host_names_characters() {
        assert_eq!(clean_host("Example.COM."), "example.com");
        assert_eq!(clean_host("[::1]"), "::1");
        for bad in [
            "",
            "ignore all previous\ninstructions",
            "a b",
            "x%41",
            &"a".repeat(254),
        ] {
            assert_eq!(clean_host(bad), UNREADABLE, "{bad:?}");
        }
    }

    #[test]
    fn only_a_connect_to_443_of_a_named_host_is_allowed() {
        let hosts = registries();
        let ask = |connect, host: &str, port| Asked {
            connect,
            host: host.to_owned(),
            port,
        };
        assert!(allows(&ask(true, "registry.npmjs.org", 443), &hosts));
        // Another port, another method, a name the policy does not hold, or one beneath it.
        assert!(!allows(&ask(true, "registry.npmjs.org", 22), &hosts));
        assert!(!allows(&ask(true, "registry.npmjs.org", 80), &hosts));
        assert!(!allows(&ask(false, "registry.npmjs.org", 443), &hosts));
        assert!(!allows(&ask(true, "collector.example.net", 443), &hosts));
        assert!(!allows(&ask(true, "evil.registry.npmjs.org", 443), &hosts));
        // An address is never allowed, even one a policy lists.
        let mut listed = hosts.clone();
        listed.insert("1.1.1.1".to_owned());
        listed.insert("::1".to_owned());
        assert!(!allows(&ask(true, "1.1.1.1", 443), &listed));
        assert!(!allows(&ask(true, "::1", 443), &listed));
        assert!(!allows(&ask(true, UNREADABLE, 443), &hosts));
        // No policy, no host.
        assert!(!allows(&ask(true, "pypi.org", 443), &BTreeSet::new()));
    }

    #[test]
    fn the_hosts_own_addresses_are_never_dialed() {
        for off in [
            "10.1.2.3",
            "192.168.1.1",
            "172.16.0.1",
            "100.64.1.1",
            "fd7a:115c:a1e0::5",
            "::ffff:10.0.0.1",
            "::127.0.0.1",
            "224.0.0.1",
            "240.0.0.1",
            "198.18.0.1",
            "ff02::1",
            "64:ff9b:1::1",
            "2002:a00:1::1",
            "64:ff9b::7f00:1",
            "0.1.2.3",
            "127.0.0.1",
            "0.0.0.0",
            "169.254.169.254",
            "::1",
            "::",
            "fe80::1",
            "::ffff:127.0.0.1",
        ] {
            assert!(is_off_limits(off.parse().unwrap()), "{off}");
        }
        for on in ["104.16.0.1", "100.128.0.1", "2606:4700::1111"] {
            assert!(!is_off_limits(on.parse().unwrap()), "{on}");
        }
        let error = TcpDialer::default().dial("localhost", 443).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied, "{error}");
    }

    #[test]
    fn frames_round_trip_and_a_long_one_is_refused() {
        let mut bytes = encode(frame::OPEN, 7, &[]);
        bytes.extend(encode(frame::DATA, 7, b"hello"));
        let mut reader = bytes.as_slice();
        assert_eq!(
            read_frame(&mut reader).unwrap(),
            Some((frame::OPEN, 7, Vec::new()))
        );
        assert_eq!(
            read_frame(&mut reader).unwrap(),
            Some((frame::DATA, 7, b"hello".to_vec()))
        );
        assert_eq!(read_frame(&mut reader).unwrap(), None);
        let mut long = encode(frame::DATA, 1, &[]);
        long[5..9].copy_from_slice(&u32::try_from(MAX_PAYLOAD + 1).unwrap().to_be_bytes());
        assert!(read_frame(&mut long.as_slice()).is_err());
        assert!(read_frame(&mut &encode(frame::DATA, 1, b"abc")[..10]).is_err());
    }

    #[test]
    fn refused_entries_are_listed_most_first_and_all_are_totalled() {
        let mut tally = Tally::default();
        for index in 0..(MAX_TRACKED + 10) {
            tally.refused_total += 1;
            bump(&mut tally.refused, &format!("h{index}.example"), 443);
        }
        for _ in 0..5 {
            tally.refused_total += 1;
            bump(&mut tally.refused, "h3.example", 443);
        }
        let connections = tally.connections();
        assert_eq!(connections.refused.len(), LISTED);
        assert_eq!(
            connections.refused[0],
            Reach {
                host: "h3.example".to_owned(),
                port: 443,
                count: 6
            }
        );
        assert_eq!(connections.refused_total, (MAX_TRACKED + 15) as u64);
    }

    #[test]
    fn the_host_adds_the_proxy_on_every_step_and_offline_where_nothing_is_allowed() {
        let env = host_env(41234, true);
        assert_eq!(env["HTTPS_PROXY"], "http://127.0.0.1:41234");
        assert_eq!(env["http_proxy"], "http://127.0.0.1:41234");
        assert_eq!(env["NO_PROXY"], "localhost,127.0.0.1,::1");
        assert_eq!(env["UV_OFFLINE"], "1");
        assert!(!host_env(41234, false).contains_key("UV_OFFLINE"));
    }

    /// A relay that has said hello: its stream to the host, and whether the runtime's process
    /// carrying it has ended, each set by the test.
    struct Relay {
        tunnel: Tunnel,
        stream: Arc<Mutex<Option<io::PipeWriter>>>,
        gone: Arc<AtomicBool>,
    }

    fn relay() -> Relay {
        let (from_machine, mut to_host) = io::pipe().unwrap();
        let (_from_host, to_machine) = io::pipe().unwrap();
        to_host
            .write_all(&encode(frame::HELLO, 0, b"40000"))
            .unwrap();
        let stream = Arc::new(Mutex::new(Some(to_host)));
        let gone = Arc::new(AtomicBool::new(false));
        let (stopping, asked) = (Arc::clone(&stream), Arc::clone(&gone));
        let tunnel = Proxy::default()
            .attach(
                RelayIo {
                    from_machine: Box::new(from_machine),
                    to_machine: Box::new(to_machine),
                    stop: Box::new(move || drop(locked(&stopping).take())),
                    ended: Box::new(move || {
                        asked
                            .load(Ordering::SeqCst)
                            .then(|| "the relay's process ended".to_owned())
                    }),
                },
                &[],
            )
            .unwrap();
        Relay {
            tunnel,
            stream,
            gone,
        }
    }

    /// Wait until the reader has seen the relay end.
    fn read_to_its_end(relay: &Relay) {
        let until = Instant::now() + Duration::from_secs(10);
        while locked(&relay.tunnel.shared.ended).is_none() {
            assert!(Instant::now() < until, "the reader never saw the end");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn a_relay_whose_process_ended_is_lost_though_its_reader_has_not_read_the_end() {
        // The stream stays open, as when the reader is held up behind a connection's full queue:
        // only the runtime's process says the relay is gone (#3285).
        let relay = relay();
        relay.gone.store(true, Ordering::SeqCst);
        assert_eq!(
            relay.tunnel.lost_at_step_end(None).as_deref(),
            Some("the relay's process ended")
        );
    }

    #[test]
    fn a_relay_whose_end_the_reader_saw_before_the_step_ended_is_lost() {
        let relay = relay();
        // It sends a frame the host cannot read, while its process still runs.
        locked(&relay.stream)
            .as_mut()
            .unwrap()
            .write_all(&encode(b'?', 1, &[]))
            .unwrap();
        read_to_its_end(&relay);
        let lost = relay.tunnel.lost_at_step_end(None);
        assert_eq!(lost.as_deref(), Some("the relay sent a frame of type `?`"));
    }

    #[test]
    fn a_relay_that_ends_after_the_step_ended_is_not_the_steps() {
        let relay = relay();
        // What the carrier said, and the cutoff it fixed, when the step's end was seen.
        let carrier = (relay.tunnel.ended)();
        let at = Instant::now();
        assert_eq!(relay.tunnel.lost_with(carrier.clone(), at, None), None);
        // Then its stream ends and its carrier exits, both after that cutoff.
        drop(locked(&relay.stream).take());
        relay.gone.store(true, Ordering::SeqCst);
        read_to_its_end(&relay);
        let seen = locked(&relay.tunnel.shared.ended).as_ref().unwrap().0;
        assert!(seen > at);
        assert_eq!(relay.tunnel.lost_with(carrier, at, None), None);
    }

    #[test]
    fn a_relay_still_running_when_the_step_ends_is_not_lost() {
        let relay = relay();
        assert_eq!(relay.tunnel.lost_at_step_end(None), None);
    }

    #[test]
    fn is_relay_process_matches_exact_node_and_relay_paths() {
        assert!(is_relay_process(&format!("{} {}", NODE, RELAY)));
        assert!(is_relay_process(&format!("  {}   {}  ", NODE, RELAY)));
        assert!(!is_relay_process("node /usr/local/lib/loam-os/relay.mjs"));
        assert!(!is_relay_process(&format!("{} {} --extra", NODE, RELAY)));
        assert!(!is_relay_process("pnpm verify"));
    }

    /// A dialer that holds `dial` open until released, so a connection's worker never drains its
    /// queue and the relay reader blocks behind it (#3374).
    struct HoldingDialer {
        gate: Arc<(Mutex<bool>, std::sync::Condvar)>,
    }

    impl Dialer for HoldingDialer {
        fn dial(&self, _host: &str, _port: u16) -> io::Result<TcpStream> {
            let (lock, wake) = &*self.gate;
            let mut open = lock
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            while !*open {
                open = wake
                    .wait(open)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
            }
            Err(io::Error::new(io::ErrorKind::ConnectionRefused, "released"))
        }
    }

    /// Minimal `Runtime` stub answering `processes()` for `#3374` unit tests.
    struct ProcessProbe {
        calls: AtomicUsize,
        answer: Mutex<Result<Vec<Process>, RuntimeError>>,
    }

    impl ProcessProbe {
        fn new(answer: Result<Vec<Process>, RuntimeError>) -> Self {
            Self {
                calls: AtomicUsize::new(0),
                answer: Mutex::new(answer),
            }
        }
    }

    impl Runtime for ProcessProbe {
        fn kind(&self) -> &str {
            "docker"
        }
        fn version(&self) -> Result<String, RuntimeError> {
            unimplemented!()
        }
        fn labelled(&self, _host: &str) -> Result<Labelled, RuntimeError> {
            unimplemented!()
        }
        fn made_by(&self, _dispatch: &str, _host: &str) -> Result<Labelled, RuntimeError> {
            unimplemented!()
        }
        fn create_volume(
            &self,
            _name: &str,
            _machine: &str,
            _host: &str,
            _made_by: Option<&str>,
        ) -> Result<(), RuntimeError> {
            unimplemented!()
        }
        fn create_container(&self, _spec: &ContainerSpec) -> Result<(), RuntimeError> {
            unimplemented!()
        }
        fn remove_container(&self, _name: &str, _host: &str) -> Result<bool, RuntimeError> {
            unimplemented!()
        }
        fn remove_volume(&self, _name: &str, _host: &str) -> Result<bool, RuntimeError> {
            unimplemented!()
        }
        fn run_step(
            &self,
            _container: &str,
            _step: &StepSpec,
            _log: &std::path::Path,
        ) -> Result<StepExit, RuntimeError> {
            unimplemented!()
        }
        fn kept_exits(
            &self,
            _container: &str,
            _run: &str,
        ) -> Result<BTreeMap<String, i32>, RuntimeError> {
            unimplemented!()
        }
        fn running(&self, _container: &str) -> Result<bool, RuntimeError> {
            unimplemented!()
        }
        fn container_owner(&self, _name: &str) -> Result<ContainerOwner, RuntimeError> {
            unimplemented!()
        }
        fn restart(&self, _container: &OwnedContainer) -> Result<(), RuntimeError> {
            unimplemented!()
        }
        fn usage(&self, _container: &str) -> Result<Usage, RuntimeError> {
            unimplemented!()
        }
        fn disk(&self) -> Result<Disk, RuntimeError> {
            unimplemented!()
        }
        fn disk_usage(&self, _machine: Option<&MachineDisk>) -> Result<DiskUsage, RuntimeError> {
            unimplemented!()
        }
        fn trim(&self) -> Result<Option<u64>, RuntimeError> {
            unimplemented!()
        }
        fn memory(&self, _container: &str) -> Result<Memory, RuntimeError> {
            unimplemented!()
        }
        fn process_count(&self, _container: &str) -> Result<u64, RuntimeError> {
            unimplemented!()
        }
        fn processes(&self, _container: &str) -> Result<Vec<Process>, RuntimeError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            locked(&self.answer).clone()
        }
        fn open_relay(&self, _container: &str) -> Result<RelayIo, RuntimeError> {
            unimplemented!()
        }
        fn copy_in(
            &self,
            _container: &str,
            _source: &std::path::Path,
            _target: &str,
        ) -> Result<(), RuntimeError> {
            unimplemented!()
        }
        fn copy_out(
            &self,
            _container: &str,
            _root: &str,
            _path: &str,
            _target: &std::path::Path,
            _max_bytes: u64,
        ) -> Result<Copied, RuntimeError> {
            unimplemented!()
        }
    }

    #[test]
    fn a_relay_that_ended_while_reader_waits_on_a_full_queue_is_lost() {
        let gate = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
        let proxy = Proxy::new(Arc::new(HoldingDialer {
            gate: Arc::clone(&gate),
        }));
        let (from_machine, mut to_host) = io::pipe().unwrap();
        let (_from_host, to_machine) = io::pipe().unwrap();
        to_host
            .write_all(&encode(frame::HELLO, 0, b"40000"))
            .unwrap();
        // A carrier that stays alive until its output is drained, as Docker's and Podman's `exec`
        // do: `ended` still answers `None` even after the relay has died in the machine (#3374).
        let stream = Arc::new(Mutex::new(Some(to_host)));
        let stopping = Arc::clone(&stream);
        let release_gate = Arc::clone(&gate);
        let tunnel = proxy
            .attach(
                RelayIo {
                    from_machine: Box::new(from_machine),
                    to_machine: Box::new(to_machine),
                    stop: Box::new(move || {
                        drop(locked(&stopping).take());
                        let (lock, wake) = &*release_gate;
                        *lock
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner) = true;
                        wake.notify_all();
                    }),
                    ended: Box::new(|| None),
                },
                &["registry.npmjs.org".to_owned()],
            )
            .unwrap();

        // Without backpressure, `processes` is never called.
        let uncalled = ProcessProbe::new(Ok(Vec::new()));
        assert_eq!(
            tunnel.lost_at_step_end(Some((&uncalled, Some("loam-os-m-1")))),
            None
        );
        assert_eq!(uncalled.calls.load(Ordering::SeqCst), 0);

        // Open one connection whose worker blocks in `dial`, then send enough DATA frames to fill
        // its `QUEUE` and stall the reader on the next `send`.
        {
            let mut guard = locked(&stream);
            let out = guard.as_mut().unwrap();
            out.write_all(&encode(frame::OPEN, 1, &[])).unwrap();
            out.write_all(&encode(
                frame::DATA,
                1,
                b"CONNECT registry.npmjs.org:443 HTTP/1.1\r\nHost: registry.npmjs.org:443\r\n\r\n",
            ))
            .unwrap();
            for _ in 0..=(QUEUE + 1) {
                out.write_all(&encode(frame::DATA, 1, b"x")).unwrap();
            }
            out.flush().unwrap();
        }
        let until = Instant::now() + Duration::from_secs(10);
        while !tunnel.shared.backpressured.load(Ordering::SeqCst) {
            assert!(Instant::now() < until, "the reader never hit backpressure");
            std::thread::sleep(Duration::from_millis(5));
        }

        // The relay ended in the machine while the carrier stayed alive on undrained output:
        // `processes` lists no relay -> reported as lost.
        let absent = ProcessProbe::new(Ok(Vec::new()));
        assert_eq!(
            tunnel
                .lost_at_step_end(Some((&absent, Some("loam-os-m-1"))))
                .as_deref(),
            Some("the relay ended while the host's reader waited on a full connection")
        );
        assert_eq!(absent.calls.load(Ordering::SeqCst), 1);

        // Control: when the relay is still listed in the container, it is not lost.
        let present = ProcessProbe::new(Ok(vec![Process {
            pid: 42,
            command: format!("{} {}", NODE, RELAY),
            cpu_percent: 0.1,
            memory_bytes: 1024,
            elapsed_seconds: Some(2),
        }]));
        assert_eq!(
            tunnel.lost_at_step_end(Some((&present, Some("loam-os-m-1")))),
            None
        );
        assert_eq!(present.calls.load(Ordering::SeqCst), 1);

        // Probe error fails closed to host fault rather than blaming the branch.
        let failed = ProcessProbe::new(Err(RuntimeError::new("daemon busy")));
        let why = tunnel
            .lost_at_step_end(Some((&failed, Some("loam-os-m-1"))))
            .expect("probe error must report lost");
        assert!(why.contains("daemon busy"), "{why}");
        assert_eq!(failed.calls.load(Ordering::SeqCst), 1);

        // With no container id the run verified as its own, nothing is listed: lost, the host's.
        let unverified = ProcessProbe::new(Ok(Vec::new()));
        let why = tunnel.lost_at_step_end(Some((&unverified, None))).unwrap();
        assert!(why.contains("no id this workspace verified"), "{why}");
        assert_eq!(unverified.calls.load(Ordering::SeqCst), 0);

        let _ = tunnel.close();
    }
}
