//! The `umbel` binary: the command line of [`umbel::cli`].

use std::io::Write;
use std::time::Duration;
use umbel::cli::{Environment, is_serve, run};

fn main() {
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
        let mut work = Box::pin(run(
            std::env::args_os(),
            &environment,
            &mut stdout,
            |builder| builder,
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
        // C/C++ atexit destructors (for `store-certify`, the child thread itself is joined
        // synchronously before `run` returns).
        runtime.shutdown_timeout(Duration::from_secs(2));
    }
    std::process::exit(code);
}
