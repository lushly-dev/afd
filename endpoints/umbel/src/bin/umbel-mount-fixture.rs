//! A scriptable stdio MCP server for the mounted-loader tests (built only with the `testkit`
//! feature, which `cargo test` enables through the crate's own dev-dependency). On Windows it also
//! hosts the `--send-console-ctrl <pid> <ctrl-c|ctrl-break>` test helper so integration tests can
//! deliver a real console interrupt from a detached process without disturbing the test runner's
//! own console.
#![allow(missing_docs, unreachable_pub)]

#[path = "../../tests/support/mount_fixture.rs"]
mod fixture;

fn main() {
    #[cfg(windows)]
    {
        let args: Vec<String> = std::env::args().skip(1).collect();
        if args.first().map(String::as_str) == Some("--send-console-ctrl") {
            let pid: u32 = match args.get(1).and_then(|s| s.parse().ok()) {
                Some(pid) => pid,
                None => {
                    eprintln!("usage: --send-console-ctrl <pid> <ctrl-c|ctrl-break>");
                    std::process::exit(2);
                }
            };
            let event = match args.get(2).map(String::as_str) {
                Some("ctrl-c") => umbel_windows::console::CtrlEvent::CtrlC,
                Some("ctrl-break") => umbel_windows::console::CtrlEvent::CtrlBreak,
                _ => {
                    eprintln!("unknown console event; expected ctrl-c or ctrl-break");
                    std::process::exit(2);
                }
            };
            if let Err(error) =
                umbel_windows::console::deliver_ctrl_event_in_attached_console(pid, event)
            {
                eprintln!("deliver_ctrl_event_in_attached_console failed: {error}");
                std::process::exit(1);
            }
            return;
        }
    }
    fixture::serve_stdio(&fixture::Fixture::from_env());
}
