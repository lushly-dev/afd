//! Console creation flags and delivering console control events (`Ctrl+C`, `Ctrl+Break`) to a
//! child process that owns its own console.
#![allow(unsafe_code)]

use std::io;
use std::time::Duration;

use windows_sys::Win32::System::Console::{
    AttachConsole, CTRL_BREAK_EVENT, CTRL_C_EVENT, FreeConsole, GenerateConsoleCtrlEvent,
    SetConsoleCtrlHandler,
};

/// Create a console child process with a new, invisible console (does not share the caller's
/// console and shows no window).
pub const CREATE_NO_WINDOW: u32 = windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
/// Create a console child process with a new console of its own.
pub const CREATE_NEW_CONSOLE: u32 = windows_sys::Win32::System::Threading::CREATE_NEW_CONSOLE;
/// Create a child process as the root of a new process group.
pub const CREATE_NEW_PROCESS_GROUP: u32 =
    windows_sys::Win32::System::Threading::CREATE_NEW_PROCESS_GROUP;
/// Create a child process detached from any console.
pub const DETACHED_PROCESS: u32 = windows_sys::Win32::System::Threading::DETACHED_PROCESS;

/// Which Windows console interrupt to deliver.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CtrlEvent {
    /// `CTRL_C_EVENT` (`Ctrl+C`).
    CtrlC,
    /// `CTRL_BREAK_EVENT` (`Ctrl+Break`).
    CtrlBreak,
}

/// Ignore the generated console event inside the helper process itself so only the target process
/// attached to the same console handles it.
unsafe extern "system" fn ignore_ctrl_event(_ctrl_type: u32) -> i32 {
    1
}

/// Re-enable `CTRL_C_EVENT` delivery for the current process by clearing any inherited
/// `SetConsoleCtrlHandler(NULL, TRUE)` (`IGNORE_CTRL_C`) attribute.
///
/// Processes launched under `CREATE_NEW_PROCESS_GROUP` (such as CI runners and task launchers)
/// inherit `IGNORE_CTRL_C`, and registering a handler alone does not clear it.
///
/// # Errors
/// Returns the OS error if `SetConsoleCtrlHandler(NULL, FALSE)` fails.
pub fn enable_ctrl_c() -> io::Result<()> {
    // SAFETY: passing `None` with `FALSE` (0) clears only the process-local ignore-Ctrl+C flag
    // without removing any registered handler functions.
    if unsafe { SetConsoleCtrlHandler(None, 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Detach from any current console, attach to `pid`'s console, and generate `event` for the
/// processes attached to that console.
///
/// Call this only from a dedicated helper process spawned with [`DETACHED_PROCESS`]: attaching
/// replaces the calling process's console.
///
/// # Errors
/// Returns the OS error if attaching to `pid`'s console, installing the local ignore handler, or
/// generating the console control event fails.
pub fn deliver_ctrl_event_in_attached_console(pid: u32, event: CtrlEvent) -> io::Result<()> {
    // SAFETY: `FreeConsole` detaches the current process from any inherited console; ignoring a
    // failure handles a process that was already detached.
    unsafe {
        let _ = FreeConsole();
    }
    // SAFETY: `AttachConsole` attaches this process to `pid`'s console.
    if unsafe { AttachConsole(pid) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // Always detach before unregistering the local ignore handler (on both normal and error exits)
    // so this process neither lingers on the target's console nor observes a late delivery.
    struct ConsoleGuard {
        handler_installed: bool,
    }
    impl Drop for ConsoleGuard {
        fn drop(&mut self) {
            // SAFETY: balances the successful `AttachConsole` above.
            unsafe {
                let _ = FreeConsole();
            }
            if self.handler_installed {
                // SAFETY: unregisters the static handler installed below after detaching.
                unsafe {
                    let _ = SetConsoleCtrlHandler(Some(ignore_ctrl_event), 0);
                }
            }
        }
    }
    let mut guard = ConsoleGuard {
        handler_installed: false,
    };

    // SAFETY: `ignore_ctrl_event` is a static `extern "system"` function that returns `TRUE` (1)
    // and accesses no shared mutable state.
    if unsafe { SetConsoleCtrlHandler(Some(ignore_ctrl_event), 1) } == 0 {
        return Err(io::Error::last_os_error());
    }
    guard.handler_installed = true;
    let raw = match event {
        CtrlEvent::CtrlC => CTRL_C_EVENT,
        CtrlEvent::CtrlBreak => CTRL_BREAK_EVENT,
    };
    // SAFETY: process group 0 targets every process attached to the attached console (only the
    // target process and this helper, which ignores the event above).
    if unsafe { GenerateConsoleCtrlEvent(raw, 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // Give the console host a brief moment to dispatch the control event before detaching.
    std::thread::sleep(Duration::from_millis(50));
    drop(guard);
    Ok(())
}
