//! The network module's own tests: the proxy against a stand-in relay and runtime.

use super::*;
use crate::runtime::{
    ContainerOwner, ContainerSpec, Copied, Disk, DiskUsage, Labelled, MachineDisk, Memory, NODE,
    OwnedContainer, Process, RELAY, RuntimeError, StepExit, StepSpec, Usage,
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
    // A relay started again on its step's port (#4464).
    assert!(is_relay_process(&format!("{NODE} {RELAY} 40100")));
    assert!(!is_relay_process(&format!("{NODE} {RELAY} 0")));
    assert!(!is_relay_process(&format!("{NODE} {RELAY} 70000")));
    assert!(!is_relay_process(&format!("{NODE} {RELAY} +40100")));
    assert!(!is_relay_process(&format!("{NODE} {RELAY} 40100 1")));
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

/// A reader wrapper that signals once the relay's reader thread starts reading and again when the
/// thread drops the reader and exits, and optionally caps each `read` call's byte count to force
/// multi-chunk reassembly deterministically.
struct InstrumentedReader<R> {
    inner: R,
    on_first_read: Option<mpsc::SyncSender<()>>,
    on_drop: Option<mpsc::SyncSender<()>>,
    max_read: Option<usize>,
}

impl<R: Read> Read for InstrumentedReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if let Some(tx) = self.on_first_read.take() {
            let _ = tx.send(());
        }
        let limit = self.max_read.map_or(buf.len(), |max| max.min(buf.len()));
        self.inner.read(&mut buf[..limit])
    }
}

impl<R> Drop for InstrumentedReader<R> {
    fn drop(&mut self) {
        if let Some(tx) = self.on_drop.take() {
            let _ = tx.send(());
        }
    }
}

#[test]
fn a_delayed_and_chunked_hello_is_received_before_the_deadline() {
    let (from_machine, mut to_host) = io::pipe().unwrap();
    let (mut from_host, to_machine) = io::pipe().unwrap();
    let (started_tx, started_rx) = mpsc::sync_channel(1);
    let reader = InstrumentedReader {
        inner: from_machine,
        on_first_read: Some(started_tx),
        on_drop: None,
        max_read: Some(3),
    };

    // Wait until the relay reader thread is actually reading, then write the hello frame. With
    // `max_read: Some(3)`, `read_frame` is forced to reassemble multiple partial reads across both
    // the 9-byte header and the payload even if the OS pipe buffers the write as one chunk.
    let feeder = std::thread::spawn(move || {
        started_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("relay reader entered read()");
        let hello = encode(frame::HELLO, 0, b"41234");
        to_host.write_all(&hello[..4]).unwrap();
        to_host.flush().unwrap();
        to_host.write_all(&hello[4..9]).unwrap();
        to_host.flush().unwrap();
        to_host.write_all(&hello[9..]).unwrap();
        to_host.flush().unwrap();
        to_host
    });

    let tunnel = Proxy::default()
        .attach_within(
            RelayIo {
                from_machine: Box::new(reader),
                to_machine: Box::new(to_machine),
                stop: Box::new(|| {}),
                ended: Box::new(|| None),
            },
            &[],
            Duration::from_secs(10),
        )
        .expect("delayed hello within deadline must attach");
    assert_eq!(tunnel.port(), 41_234);

    // Carry a refused request over the attached tunnel to verify framing stays aligned after the
    // chunked hello.
    let mut to_host = feeder.join().unwrap();
    to_host.write_all(&encode(frame::OPEN, 1, &[])).unwrap();
    to_host
        .write_all(&encode(
            frame::DATA,
            1,
            b"CONNECT collector.example.net:443 HTTP/1.1\r\n\r\n",
        ))
        .unwrap();
    to_host.flush().unwrap();
    let (kind, id, payload) = read_frame(&mut from_host).unwrap().unwrap();
    assert_eq!(kind, frame::DATA);
    assert_eq!(id, 1);
    assert!(
        String::from_utf8_lossy(&payload).starts_with("HTTP/1.1 403"),
        "{}",
        String::from_utf8_lossy(&payload)
    );
    drop(to_host);
    let closed = tunnel.close();
    assert_eq!(closed.connections.refused_total, 1);
}

#[test]
fn a_missing_hello_times_out_stops_the_relay_and_ignores_a_late_announcement() {
    // Guard #5122's requirement that `Proxy::attach` keeps its 30 s production timeout.
    assert_eq!(HELLO_TIMEOUT, Duration::from_secs(30));

    struct CountingDialer(Arc<AtomicUsize>);
    impl Dialer for CountingDialer {
        fn dial(&self, _host: &str, _port: u16) -> io::Result<TcpStream> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Err(io::Error::new(
                io::ErrorKind::ConnectionRefused,
                "unexpected dial after timeout",
            ))
        }
    }

    let (from_machine, to_host) = io::pipe().unwrap();
    let (mut from_host, to_machine) = io::pipe().unwrap();
    let (dropped_tx, dropped_rx) = mpsc::sync_channel(1);
    let stopped = Arc::new(AtomicBool::new(false));
    let stopped_flag = Arc::clone(&stopped);
    let exited_during_stop = Arc::new(AtomicBool::new(false));
    let exited_flag = Arc::clone(&exited_during_stop);
    let dialed = Arc::new(AtomicUsize::new(0));
    let proxy = Proxy::new(Arc::new(CountingDialer(Arc::clone(&dialed))));
    // Hold `to_host` open across timeout and write a late HELLO + OPEN + DATA from inside
    // `stop()` (before `attach_within` returns). With a rendezvous channel dropped before `fail`,
    // `hello.send` fails even while `stop()` is running, so the reader drops its reader and exits
    // immediately instead of buffering into a 1-slot channel and entering `read()`.
    let to_host = Arc::new(Mutex::new(Some(to_host)));
    let late_writer = Arc::clone(&to_host);

    let error = proxy
        .attach_within(
            RelayIo {
                from_machine: Box::new(InstrumentedReader {
                    inner: from_machine,
                    on_first_read: None,
                    on_drop: Some(dropped_tx),
                    max_read: None,
                }),
                to_machine: Box::new(to_machine),
                stop: Box::new(move || {
                    stopped_flag.store(true, Ordering::SeqCst);
                    let mut late = encode(frame::HELLO, 0, b"40000");
                    late.extend(encode(frame::OPEN, 1, &[]));
                    late.extend(encode(
                        frame::DATA,
                        1,
                        b"CONNECT registry.npmjs.org:443 HTTP/1.1\r\n\r\n",
                    ));
                    if let Some(writer) = locked(&late_writer).as_mut() {
                        let _ = writer.write_all(&late);
                        let _ = writer.flush();
                    }
                    if dropped_rx.recv_timeout(Duration::from_secs(5)).is_ok() {
                        exited_flag.store(true, Ordering::SeqCst);
                    }
                }),
                ended: Box::new(|| None),
            },
            &["registry.npmjs.org".to_owned()],
            Duration::from_millis(50),
        )
        .unwrap_err();
    assert_eq!(
        error,
        "the relay did not say which port it listens on within 50 ms"
    );
    assert!(stopped.load(Ordering::SeqCst), "stop() must run on timeout");
    assert!(
        exited_during_stop.load(Ordering::SeqCst),
        "reader thread must exit on late hello arriving during timeout stop"
    );

    // Closing the host's writer on timeout gives the relay EOF on its stdin even if stop() did not
    // kill it. Read on a helper thread with a deadline so a regression fails instead of hanging.
    let (eof_tx, eof_rx) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut buf = [0_u8; 1];
        let _ = eof_tx.send(from_host.read(&mut buf));
    });
    let read_result = eof_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("relay stdin must reach EOF on attach timeout")
        .unwrap();
    assert_eq!(read_result, 0);
    assert_eq!(dialed.load(Ordering::SeqCst), 0);
    drop(locked(&to_host).take());
}
