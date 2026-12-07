//! The one bound on SQLite busy waits (#4504).

use std::time::Duration;

use rusqlite::Connection;

/// The longest wait SQLite can take: it holds a busy timeout as an `i32` of milliseconds.
const MAX_BUSY_TIMEOUT: Duration = Duration::from_millis(i32::MAX as u64);

/// Set `conn`'s busy timeout, bounded to what SQLite can hold. rusqlite panics on a longer one,
/// and `StoreOptions::lock_timeout_ms` reaches here unbounded from direct Rust callers (#4504).
/// Every busy timeout in this crate goes through here, which
/// `tests::busy_timeouts_go_through_one_bound` checks.
pub(crate) fn set_busy_timeout(conn: &Connection, timeout: Duration) -> rusqlite::Result<()> {
    conn.busy_timeout(timeout.min(MAX_BUSY_TIMEOUT))
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    /// Every busy timeout in the crate is bounded by `set_busy_timeout` (#4504): no other source
    /// line may call rusqlite's `busy_timeout`, which panics past SQLite's `i32` milliseconds.
    #[test]
    fn busy_timeouts_go_through_one_bound() {
        // Spelled in pieces so this test's own source does not match.
        const CALL: &str = concat!(".busy", "_timeout(");
        const BOUNDED: &str = concat!("conn.busy", "_timeout(timeout.min(MAX_BUSY_TIMEOUT))");
        fn visit(dir: &Path, out: &mut Vec<String>) {
            for entry in std::fs::read_dir(dir).expect("read src dir") {
                let path = entry.expect("dir entry").path();
                if path.is_dir() {
                    visit(&path, out);
                } else if path.extension().and_then(|e| e.to_str()) == Some("rs") {
                    let text = std::fs::read_to_string(&path).expect("read source");
                    for (n, line) in text.lines().enumerate() {
                        let calls = line.matches(CALL).count();
                        let bounded = line.contains(BOUNDED);
                        if calls > usize::from(bounded) {
                            out.push(format!("{}:{}: {}", path.display(), n + 1, line.trim()));
                        }
                    }
                }
            }
        }
        let mut unbounded = Vec::new();
        visit(
            &Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
            &mut unbounded,
        );
        assert!(
            unbounded.is_empty(),
            "call crate::busy::set_busy_timeout instead:\n{}",
            unbounded.join("\n")
        );
    }
}
