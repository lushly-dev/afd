//! Process teardown helpers on Windows: cancelling pending synchronous stdin reads so Tokio's
//! blocking pool can join cleanly, and terminating with an exact exit code if unjoined threads
//! remain after the shutdown budget elapses (#4696).
#![allow(unsafe_code)]

use windows_sys::Win32::Foundation::{HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Console::{GetStdHandle, STD_INPUT_HANDLE};
use windows_sys::Win32::System::IO::CancelIoEx;
use windows_sys::Win32::System::Threading::{GetCurrentProcess, TerminateProcess};

/// Cancel any pending synchronous or asynchronous I/O on this process's standard input handle.
///
/// Unblocks a Tokio blocking thread stuck in `ReadFile` on an open stdin pipe (such as an
/// interrupted `serve --stdio` or Ctrl+C'd CLI prompt) so `Runtime::shutdown_timeout` can join
/// every worker thread cleanly before exit. Safe to call when stdin is closed, redirected, or
/// idle: invalid handles and `ERROR_NOT_FOUND` are ignored.
pub fn cancel_stdin_io() {
    // SAFETY: `GetStdHandle` reads the process's current standard-input handle without
    // transferring ownership or mutating state.
    let handle = unsafe { GetStdHandle(STD_INPUT_HANDLE) };
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        return;
    }
    cancel_handle_io(handle);
}

fn cancel_handle_io(handle: HANDLE) {
    // SAFETY: `handle` is an open OS handle for the duration of the call; passing a null
    // `OVERLAPPED` pointer requests cancellation of all pending I/O operations on `handle`
    // across every thread in this process.
    unsafe {
        let _ = CancelIoEx(handle, std::ptr::null());
    }
}

/// Terminate the current process immediately with `code`, bypassing `ExitProcess` /
/// `LdrShutdownProcess` TLS destructors.
///
/// Use only as a fallback when a background thread could not be joined within the runtime
/// shutdown budget: calling `std::process::exit` on Windows hard-terminates sibling threads and
/// then runs main-thread TLS destructors (such as `tracing-subscriber`'s `sharded_slab` and
/// `thread_local` mutexes), which permanently deadlocks if a terminated thread held one (#4696).
/// Flush stdout and stderr before calling this function.
pub fn terminate_current_process(code: i32) -> ! {
    let status = u32::from_ne_bytes(code.to_ne_bytes());
    // SAFETY: `GetCurrentProcess()` returns the current process pseudo-handle, and
    // `TerminateProcess` terminates the process immediately with `status`.
    unsafe {
        let _ = TerminateProcess(GetCurrentProcess(), status);
    }
    std::process::abort();
}

#[cfg(test)]
mod tests {
    use std::io::Read;
    use std::os::windows::io::AsRawHandle;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    use windows_sys::Win32::Foundation::HANDLE;

    use super::{cancel_handle_io, cancel_stdin_io};

    const ERROR_OPERATION_ABORTED: i32 = 995;

    #[test]
    fn cancel_stdin_io_is_safe_when_idle() {
        cancel_stdin_io();
    }

    #[test]
    fn cancel_handle_io_unblocks_pending_pipe_read() {
        let (mut reader, _writer) = std::io::pipe().expect("create anonymous pipe");
        let raw_handle = reader.as_raw_handle() as usize;
        let (started_tx, started_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();

        let join = std::thread::spawn(move || {
            let mut buf = [0u8; 16];
            let _ = started_tx.send(());
            let result = reader.read(&mut buf);
            // Return `reader` alongside `result` so the handle stays open until after the
            // caller leaves its `cancel_handle_io` retry loop (no recycled-handle race).
            let _ = done_tx.send((result, reader));
        });

        started_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("reader thread started");
        // Retry briefly in case the reader thread has not yet entered `ReadFile` when the first
        // `CancelIoEx` call runs.
        let deadline = Instant::now() + Duration::from_secs(2);
        let (result, _reader) = loop {
            cancel_handle_io(raw_handle as HANDLE);
            match done_rx.recv_timeout(Duration::from_millis(25)) {
                Ok(pair) => break pair,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    assert!(
                        Instant::now() < deadline,
                        "cancel_handle_io did not unblock pending pipe read within 2s"
                    );
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    panic!("reader thread exited without reporting a read result");
                }
            }
        };

        join.join().expect("reader thread joined");
        let err = result.expect_err("cancelled pipe read must return an error, not EOF");
        assert_eq!(
            err.raw_os_error(),
            Some(ERROR_OPERATION_ABORTED),
            "expected ERROR_OPERATION_ABORTED (995), got {err:?}"
        );
    }
}
