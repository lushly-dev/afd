//! Reading a line at the terminal without showing it.
#![allow(unsafe_code)]

use std::io;
use std::os::windows::io::AsRawHandle;
use std::sync::{Mutex, MutexGuard, PoisonError};

use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::System::Console::{
    ENABLE_ECHO_INPUT, ENABLE_LINE_INPUT, ENABLE_PROCESSED_INPUT, GetConsoleMode,
    SetConsoleCtrlHandler, SetConsoleMode,
};
use windows_sys::core::BOOL;

/// The console whose echo is off, and the mode it had. The mode is the
/// window's, not the process's: left as it is, the next program would not show
/// what is typed.
static QUIETED: Mutex<Option<(usize, u32)>> = Mutex::new(None);

/// Reads a line from standard input with the terminal's echo off, and puts
/// the echo back, also when Ctrl-C ends the program. The line keeps its
/// ending.
///
/// # Errors
/// [`io::ErrorKind::Unsupported`] when standard input is not a Windows
/// console, whose echo can be turned off (Git Bash's own window gives a pipe),
/// and what Windows said when it cannot be read.
pub fn read_line_hidden() -> io::Result<String> {
    let stdin = io::stdin();
    without_echo(stdin.as_raw_handle(), || {
        let mut line = String::new();
        stdin.read_line(&mut line)?;
        Ok(line)
    })
}

/// Runs `read` while the console at `input` does not show what is typed.
fn without_echo<T>(input: HANDLE, read: impl FnOnce() -> io::Result<T>) -> io::Result<T> {
    let mut before = 0;
    // SAFETY: `before` outlives the call, and a handle that is not a console's is refused.
    if unsafe { GetConsoleMode(input, &mut before) } == 0 {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "the input is not a Windows console",
        ));
    }
    // A line at a time, with Ctrl-C and the backspace key still working.
    let quiet = (before | ENABLE_LINE_INPUT | ENABLE_PROCESSED_INPUT) & !ENABLE_ECHO_INPUT;
    // Held until the echo is off, so that a stop in between waits and then finds what to put back.
    let mut quieted = quieted();
    // SAFETY: `on_stop` has the form Windows calls, and lives as long as the process.
    if unsafe { SetConsoleCtrlHandler(Some(on_stop), 1) } == 0 {
        return Err(io::Error::last_os_error());
    }
    *quieted = Some((input as usize, before));
    // SAFETY: `input` is a console's handle, as the first call found.
    let hidden = if unsafe { SetConsoleMode(input, quiet) } == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    };
    drop(quieted);
    let read = hidden.and_then(|()| read());
    let restored = restore();
    // SAFETY: as above. It takes away the handler this call added.
    unsafe { SetConsoleCtrlHandler(Some(on_stop), 0) };
    restored?;
    read
}

fn quieted() -> MutexGuard<'static, Option<(usize, u32)>> {
    QUIETED.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Gives the console back the mode it had, once. Whoever comes second waits
/// until it is back.
fn restore() -> io::Result<()> {
    let mut quieted = quieted();
    if let Some((input, before)) = quieted.take() {
        // SAFETY: `input` is the console's handle that `without_echo` was given, open while it runs.
        if unsafe { SetConsoleMode(input as HANDLE, before) } == 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

/// What Windows calls, on a thread of its own, when Ctrl-C is pressed or the
/// window closes. It says the event is not handled, so the program still ends.
unsafe extern "system" fn on_stop(_event: u32) -> BOOL {
    let _ = restore();
    0
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use std::fs::{File, OpenOptions};
    use std::io::Read;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Output};

    use windows_sys::Win32::System::Console::{
        COORD, CTRL_C_EVENT, GenerateConsoleCtrlEvent, INPUT_RECORD, INPUT_RECORD_0, KEY_EVENT,
        KEY_EVENT_RECORD, KEY_EVENT_RECORD_0, ReadConsoleOutputCharacterW, SetConsoleCtrlHandler,
        WriteConsoleInputW,
    };
    use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
    use windows_sys::core::BOOL;

    use super::*;

    /// Set for the copy of this test that has a console of its own.
    const CHILD: &str = "LOAM_MAIL_TEST_CONSOLE";

    fn console(name: &str) -> File {
        OpenOptions::new()
            .read(true)
            .write(true)
            .open(name)
            .unwrap()
    }

    /// Types `text` at the console, as its keys would.
    fn type_at(input: &File, text: &str) {
        let keys: Vec<INPUT_RECORD> = text
            .encode_utf16()
            .flat_map(|unit| [(unit, 1), (unit, 0)])
            .map(|(unit, down)| INPUT_RECORD {
                EventType: KEY_EVENT as u16,
                Event: INPUT_RECORD_0 {
                    KeyEvent: KEY_EVENT_RECORD {
                        bKeyDown: down,
                        wRepeatCount: 1,
                        uChar: KEY_EVENT_RECORD_0 { UnicodeChar: unit },
                        ..Default::default()
                    },
                },
            })
            .collect();
        let mut written = 0;
        // SAFETY: `keys` holds that many records and outlives the call, as `written` does.
        let typed = unsafe {
            WriteConsoleInputW(
                input.as_raw_handle(),
                keys.as_ptr(),
                keys.len() as u32,
                &mut written,
            )
        };
        assert_ne!(typed, 0, "{}", io::Error::last_os_error());
        assert_eq!(written as usize, keys.len());
    }

    /// What the console's first rows show.
    fn screen(output: &File) -> String {
        let mut shown = vec![0_u16; 2000];
        let mut read = 0;
        // SAFETY: `shown` has room for that many units and outlives the call, as `read` does.
        let done = unsafe {
            ReadConsoleOutputCharacterW(
                output.as_raw_handle(),
                shown.as_mut_ptr(),
                shown.len() as u32,
                COORD { X: 0, Y: 0 },
                &mut read,
            )
        };
        assert_ne!(done, 0, "{}", io::Error::last_os_error());
        String::from_utf16_lossy(&shown[..read as usize])
    }

    fn mode(input: &File) -> u32 {
        let mut mode = 0;
        // SAFETY: `mode` outlives the call.
        let found = unsafe { GetConsoleMode(input.as_raw_handle(), &mut mode) };
        assert_ne!(found, 0, "{}", io::Error::last_os_error());
        mode
    }

    fn line(mut input: &File) -> io::Result<String> {
        let mut bytes = [0; 64];
        let read = input.read(&mut bytes)?;
        Ok(String::from_utf8_lossy(&bytes[..read]).into_owned())
    }

    /// Runs the test `name` again in a process with a console that nobody sees,
    /// since a test's own standard input may be anything. `None` in that process.
    fn in_a_console(name: &str) -> Option<Output> {
        if std::env::var_os(CHILD).is_some() {
            return None;
        }
        let ran = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "--nocapture", &format!("console::tests::{name}")])
            .env(CHILD, "1")
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .unwrap();
        Some(ran)
    }

    #[test]
    fn what_is_typed_is_read_and_not_shown() {
        if let Some(ran) = in_a_console("what_is_typed_is_read_and_not_shown") {
            let said = String::from_utf8_lossy(&ran.stdout);
            assert!(
                ran.status.success() && said.contains("1 passed"),
                "{said}{}",
                String::from_utf8_lossy(&ran.stderr)
            );
            return;
        }
        let (input, output) = (console("CONIN$"), console("CONOUT$"));
        let before = mode(&input);
        assert_ne!(before & ENABLE_ECHO_INPUT, 0, "the console echoes at first");

        // The control: what is typed with the echo on is on the screen.
        type_at(&input, "shown\r");
        assert_eq!(line(&input).unwrap(), "shown\r\n");
        assert!(screen(&output).contains("shown"));

        type_at(&input, "hidden\r");
        let read = without_echo(input.as_raw_handle(), || line(&input)).unwrap();
        assert_eq!(read, "hidden\r\n");
        assert!(!screen(&output).contains("hidden"));
        assert_eq!(mode(&input), before, "the echo is back");

        let failed = without_echo(input.as_raw_handle(), || {
            Err::<(), _>(io::Error::other("no line"))
        });
        assert!(failed.is_err());
        assert_eq!(mode(&input), before, "and after a read that fails");
    }

    /// How the process says that the echo was back when Ctrl-C reached what
    /// would have ended it.
    const ECHO_WAS_BACK: i32 = 77;

    /// Stands where Windows ends the program: called after the handlers added
    /// later, `on_stop` among them.
    unsafe extern "system" fn ends(_event: u32) -> BOOL {
        let echoes = mode(&console("CONIN$")) & ENABLE_ECHO_INPUT != 0;
        std::process::exit(if echoes { ECHO_WAS_BACK } else { 1 });
    }

    #[test]
    fn the_echo_is_back_when_ctrl_c_ends_the_program() {
        if let Some(ran) = in_a_console("the_echo_is_back_when_ctrl_c_ends_the_program") {
            assert_eq!(
                ran.status.code(),
                Some(ECHO_WAS_BACK),
                "{}{}",
                String::from_utf8_lossy(&ran.stdout),
                String::from_utf8_lossy(&ran.stderr)
            );
            return;
        }
        // SAFETY: `ends` has the form Windows calls. With no handler named, the second call lets
        // Ctrl-C through, which a process may have been started without.
        unsafe {
            assert_ne!(SetConsoleCtrlHandler(Some(ends), 1), 0);
            assert_ne!(SetConsoleCtrlHandler(None, 0), 0);
        }
        let input = console("CONIN$");
        let read = without_echo(input.as_raw_handle(), || {
            assert_eq!(mode(&input) & ENABLE_ECHO_INPUT, 0, "the echo is off");
            // SAFETY: it takes two numbers: Ctrl-C, for every process of this console.
            assert_ne!(unsafe { GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0) }, 0);
            std::thread::sleep(std::time::Duration::from_secs(20));
            Ok(())
        });
        panic!("Ctrl-C did not end the program: {read:?}");
    }

    #[test]
    fn input_that_is_not_a_console_is_refused_unread() {
        let file = tempfile::tempfile().unwrap();
        let read = without_echo(file.as_raw_handle(), || -> io::Result<()> {
            panic!("nothing may be read with the echo on")
        });
        assert_eq!(read.unwrap_err().kind(), io::ErrorKind::Unsupported);
    }
}
