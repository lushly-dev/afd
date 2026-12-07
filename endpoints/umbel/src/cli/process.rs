//! The process around the command line: the runtime every Umbel binary runs it on, and the
//! bounded teardown before `std::process::exit` runs C and C++ `atexit` destructors (SoftHSM,
//! OpenSSL). Every binary of the Umbel workspace goes through [`run_main`], so none can skip that
//! teardown again: #3810 fixed it in `umbel` alone, and `umbel-first-party` kept aborting with a
//! double free (#3767, #3846, #4616). `loam-os`, which serves and forwards on its own, does not
//! use it yet.

use std::io::Write;
use std::time::Duration;

use super::{Environment, is_serve, run_with};
use crate::HostBuilder;

/// Run the command line in this process and exit with its code: what a binary's `main` calls.
///
/// `binary` is the name and version `--version` and the usage text report (`None` for `umbel`'s
/// own); `configure` adds the binary's compiled plugins, as [`super::run`] takes it. Builds the
/// runtime itself, so call it from a plain `fn main`, never inside `#[tokio::main]`.
pub fn run_main(
    binary: Option<(&'static str, &'static str)>,
    configure: impl FnOnce(HostBuilder) -> HostBuilder,
) -> ! {
    let environment = Environment::from_process();
    let serve = is_serve(std::env::args_os());
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("failed to start runtime: {error}");
            std::process::exit(1);
        }
    };
    // Not `.lock()`: `umbel serve --stdio` writes JSON-RPC through the same stdout from another
    // thread, which a lock held here for the whole run would block for good.
    let mut stdout = std::io::stdout();
    let (code, interrupted) = runtime.block_on(async {
        let mut work = Box::pin(run_with(
            binary,
            std::env::args_os(),
            &environment,
            &mut stdout,
            configure,
            None,
        ));
        if serve {
            // `serve` handles SIGINT and SIGTERM itself and exits 0.
            (work.await, false)
        } else {
            tokio::select! {
                code = &mut work => (code, false),
                // A one-shot command interrupted with Ctrl+C.
                _ = tokio::signal::ctrl_c() => (130, true),
            }
        }
    });
    let _ = stdout.flush();
    if serve || interrupted {
        // Do not wait for a blocking read of stdin that nothing can cancel (a stdio server stopped
        // by a signal, a prompt interrupted by Ctrl+C).
        runtime.shutdown_background();
    } else {
        // Give Tokio worker threads a bounded window to wind down before `std::process::exit` runs
        // C/C++ atexit destructors (for `store-certify`, the child and parent OS worker threads are
        // joined synchronously before `run` returns).
        runtime.shutdown_timeout(Duration::from_secs(2));
    }
    #[cfg(feature = "store-postgres")]
    {
        // Confirm every handed-off `PgRuntime` has joined its `umbel-pg` worker threads before
        // `std::process::exit` runs C/C++ atexit destructors (SoftHSM/OpenSSL TLS teardown, #3767,
        // #3846). On graceful `serve` exit this never waits on stdin; if workers fail to exit
        // within the budget (or a fallback left unjoined workers), abort instead of racing atexit.
        let pg_timeout = if interrupted {
            Duration::from_secs(2)
        } else {
            Duration::from_secs(10)
        };
        if !umbel_store_postgres::wait_for_pg_runtimes_exit(pg_timeout) {
            eprintln!(
                "umbel: postgres runtime teardown did not finish within {}s; aborting to avoid teardown race",
                pg_timeout.as_secs()
            );
            std::process::abort();
        }
        // Explicitly call `C_Finalize` on idle pinned PKCS#11 modules before `std::process::exit`
        // runs glibc `__cxa_finalize` / `OPENSSL_cleanup()`, avoiding SoftHSMv2 C++ destructor
        // heap corruption against OpenSSL 3 (#3767, #3846).
        umbel_store_postgres::finalize_pkcs11_modules();
    }
    std::process::exit(code);
}
