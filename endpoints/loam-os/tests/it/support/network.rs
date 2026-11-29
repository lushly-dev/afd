//! The network's fakes: the machine's side of a relay, which speaks the relay's frames as
//! `image/relay.mjs` does and plays a step's connection attempts through the host's own proxy,
//! and a dialer that reaches nothing outside the test.

use std::collections::BTreeSet;
use std::io::{self, PipeReader, PipeWriter, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::{Arc, Mutex};

use loam_os_host::network::{Dialer, encode, frame, read_frame};
use loam_os_host::runtime::{RelayIo, RuntimeError};

fn locked<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// The port every fake relay says it listens on.
pub(crate) const RELAY_PORT: u16 = 41_234;

/// The machine's ends of a relay, while it runs.
#[derive(Debug)]
pub(crate) struct MachineEnd {
    to_host: PipeWriter,
    from_host: PipeReader,
    next: u32,
}

/// A relay the fake runtime started, until the host stops it.
pub(crate) type Relay = Arc<Mutex<Option<MachineEnd>>>;

/// Start a relay: the host's ends, which have had its hello, and the machine's.
pub(crate) fn open() -> Result<(RelayIo, Relay), RuntimeError> {
    let fail = |error: io::Error| RuntimeError::new(error.to_string());
    let (from_machine, mut to_host) = io::pipe().map_err(fail)?;
    let (from_host, to_machine) = io::pipe().map_err(fail)?;
    to_host
        .write_all(&encode(frame::HELLO, 0, RELAY_PORT.to_string().as_bytes()))
        .map_err(fail)?;
    let relay: Relay = Arc::new(Mutex::new(Some(MachineEnd {
        to_host,
        from_host,
        next: 1,
    })));
    let stopping = Arc::clone(&relay);
    let asked = Arc::clone(&relay);
    Ok((
        RelayIo {
            from_machine: Box::new(from_machine),
            to_machine: Box::new(to_machine),
            // The relay ends: the host's reader sees its stream end, and writes to it fail.
            stop: Box::new(move || drop(locked(&stopping).take())),
            // Ended once it is gone, by a stop or by a step that ends it ([`StepScript`]).
            ended: Box::new(move || {
                locked(&asked)
                    .is_none()
                    .then(|| "the relay ended".to_owned())
            }),
        },
        relay,
    ))
}

/// A `CONNECT` request's head for `host` at `port`.
pub(crate) fn connect(host: &str, port: u16) -> String {
    format!("CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n\r\n")
}

/// Open a connection to the relay's port, send `request`, read the proxy's status and close:
/// the status, or `None` when the relay has ended or the host closed it unanswered.
pub(crate) fn attempt(relay: &Relay, request: &str) -> Option<u16> {
    let mut guard = locked(relay);
    let end = guard.as_mut()?;
    let id = end.next;
    end.next += 1;
    end.to_host.write_all(&encode(frame::OPEN, id, &[])).ok()?;
    end.to_host
        .write_all(&encode(frame::DATA, id, request.as_bytes()))
        .ok()?;
    let status = loop {
        match read_frame(&mut end.from_host) {
            Ok(Some((frame::DATA, got, payload))) if got == id => {
                let text = String::from_utf8_lossy(&payload);
                break text
                    .split(' ')
                    .nth(1)
                    .and_then(|code| code.parse::<u16>().ok());
            }
            Ok(Some((frame::CLOSE, got, _))) if got == id => break None,
            // An earlier connection's close, or the host's frames for one still open.
            Ok(Some(_)) => {}
            Ok(None) | Err(_) => break None,
        }
    };
    let _ = end.to_host.write_all(&encode(frame::CLOSE, id, &[]));
    status
}

/// A dialer that reaches a listener of its own on loopback for every host, except those it is
/// told cannot be reached, and remembers what it was asked for.
#[derive(Debug)]
pub(crate) struct FakeDialer {
    address: SocketAddr,
    unreachable: Mutex<BTreeSet<String>>,
    dialed: Mutex<Vec<(String, u16)>>,
}

impl FakeDialer {
    /// A dialer whose listener accepts every connection and reads it until it closes.
    pub(crate) fn new() -> Arc<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                std::thread::spawn(move || {
                    let _ = io::copy(&mut &stream, &mut io::sink());
                });
            }
        });
        Arc::new(Self {
            address,
            unreachable: Mutex::new(BTreeSet::new()),
            dialed: Mutex::new(Vec::new()),
        })
    }

    /// Make `host` one the host cannot reach.
    pub(crate) fn cannot_reach(&self, host: &str) {
        locked(&self.unreachable).insert(host.to_owned());
    }

    /// Every host and port the proxy dialed, in order.
    pub(crate) fn dialed(&self) -> Vec<(String, u16)> {
        locked(&self.dialed).clone()
    }
}

impl Dialer for FakeDialer {
    fn dial(&self, host: &str, port: u16) -> io::Result<TcpStream> {
        locked(&self.dialed).push((host.to_owned(), port));
        if locked(&self.unreachable).contains(host) {
            return Err(io::Error::new(
                io::ErrorKind::ConnectionRefused,
                format!("{host} cannot be reached"),
            ));
        }
        TcpStream::connect(self.address)
    }
}
