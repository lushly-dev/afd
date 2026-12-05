//! A TCP round-robin balancer for the hosted exit (phase 5 specification, section 14): one
//! listener on `127.0.0.1:0` in front of several `serve --http` processes, each accepted
//! connection piped to the next live backend in turn. It never reads the bytes it carries, so TLS
//! runs end to end between the client and the process, as behind a layer-4 load balancer. The
//! test's client opens one connection per request, so consecutive requests alternate processes;
//! [`Balancer::next_to`] sends the next connection to a named one, and [`Balancer::drop_backend`]
//! takes a dead one out of the rotation.

use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;

#[derive(Default)]
struct Rotation {
    backends: Vec<Option<SocketAddr>>,
    next: usize,
    /// Where the next connection goes, once, before the rotation resumes.
    pinned: Option<usize>,
}

impl Rotation {
    fn pick(&mut self) -> Option<(usize, SocketAddr)> {
        if let Some(index) = self.pinned.take()
            && let Some(Some(address)) = self.backends.get(index)
        {
            return Some((index, *address));
        }
        for _ in 0..self.backends.len() {
            let index = self.next % self.backends.len();
            self.next = self.next.wrapping_add(1);
            if let Some(address) = self.backends[index] {
                return Some((index, address));
            }
        }
        None
    }
}

/// The balancer; it stops accepting when dropped.
pub struct Balancer {
    pub address: SocketAddr,
    rotation: Arc<Mutex<Rotation>>,
    /// How many connections each backend was given, by index.
    served: Arc<Vec<AtomicUsize>>,
    task: JoinHandle<()>,
}

impl Balancer {
    /// Listen on `127.0.0.1:0` in front of `backends`.
    pub async fn start(backends: &[SocketAddr]) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let rotation = Arc::new(Mutex::new(Rotation {
            backends: backends.iter().copied().map(Some).collect(),
            ..Rotation::default()
        }));
        let served: Arc<Vec<AtomicUsize>> =
            Arc::new(backends.iter().map(|_| AtomicUsize::new(0)).collect());
        let task = {
            let (rotation, served) = (Arc::clone(&rotation), Arc::clone(&served));
            tokio::spawn(async move {
                while let Ok((mut inbound, _)) = listener.accept().await {
                    let picked = rotation.lock().unwrap().pick();
                    let Some((index, backend)) = picked else {
                        continue;
                    };
                    served[index].fetch_add(1, Ordering::SeqCst);
                    tokio::spawn(async move {
                        let _ = inbound.set_nodelay(true);
                        if let Ok(mut outbound) = TcpStream::connect(backend).await {
                            let _ = outbound.set_nodelay(true);
                            let _ =
                                tokio::io::copy_bidirectional(&mut inbound, &mut outbound).await;
                        }
                    });
                }
            })
        };
        Self {
            address,
            rotation,
            served,
            task,
        }
    }

    /// Send the next connection to backend `index`, then resume the rotation.
    pub fn next_to(&self, index: usize) {
        self.rotation.lock().unwrap().pinned = Some(index);
    }

    /// Take backend `index` out of the rotation (its process is gone).
    pub fn drop_backend(&self, index: usize) {
        let mut rotation = self.rotation.lock().unwrap();
        if let Some(slot) = rotation.backends.get_mut(index) {
            *slot = None;
        }
    }

    /// How many connections backend `index` was given.
    pub fn served(&self, index: usize) -> usize {
        self.served[index].load(Ordering::SeqCst)
    }
}

impl Drop for Balancer {
    fn drop(&mut self) {
        self.task.abort();
    }
}
