//! Portable, pure-`std` fake stdio MCP server compiled on the fly by `tests/it/loaders.rs`.
//!
//! Isolates mounted stdio startup, tool calls, teardown, and stdout/stderr pipe drains from
//! `umbel-first-party serve --stdio` (#5134) without requiring a shell, Python, or a second
//! Cargo build of `libumbel`. Kept separate from `endpoints/umbel/tests/support/mount_fixture.rs`
//! (`umbel-mount-fixture`) because that binary belongs to the `umbel` package — `umbel-first-party`
//! tests have no `CARGO_BIN_EXE_umbel-mount-fixture`, and building it via nested `cargo build -p
//! umbel --features testkit` recompiles `wasmtime` and `libumbel` inside the Windows plugins slice.
//!
//! Environment variables (passed via `[plugins.<id>.env]`):
//! - `FAKE_STDIO_PID_FILE`: write the child PID to this path on startup.
//! - `FAKE_STDIO_STDERR_ON_START`: write at least this many bytes to stderr on startup, ending
//!   with `FAKE_STDIO_START_STDERR_END`.
//! - `FAKE_STDIO_EXIT_ON_START`: exit with this code before reading stdin.
//! - `FAKE_STDIO_DELAY_LIST_MS`: sleep this many ms before answering `tools/list`.
//! - `FAKE_STDIO_EXIT_ON_LIST`: exit with this code when `tools/list` arrives.
//! - `FAKE_STDIO_STDERR_ON_CALL`: write at least this many bytes to stderr on each `tools/call`.
//! - `FAKE_STDIO_HOLD_AFTER_EOF_MS`: sleep this many ms after stdin hits EOF before exiting.

use std::env;
use std::fs;
use std::io::{self, BufRead, Write};
use std::process;
use std::thread;
use std::time::Duration;

fn env_u64(name: &str) -> Option<u64> {
    env::var(name).ok()?.trim().parse::<u64>().ok()
}

fn env_i32(name: &str) -> Option<i32> {
    env::var(name).ok()?.trim().parse::<i32>().ok()
}

fn emit_stderr_burst(bytes: usize, end_marker: &str) {
    let mut stderr = io::stderr();
    let line = b"fake-stdio stderr drain line 0123456789abcdef\n";
    let mut written = 0usize;
    while written < bytes {
        let _ = stderr.write_all(line);
        written += line.len();
    }
    let _ = writeln!(stderr, "{end_marker}");
    let _ = stderr.flush();
}

/// Extract a JSON string literal starting at `bytes[pos] == b'"'`, returning `(value, next_pos)`.
fn parse_json_string(bytes: &[u8], start: usize) -> Option<(String, usize)> {
    if bytes.get(start) != Some(&b'"') {
        return None;
    }
    let mut out = String::new();
    let mut i = start + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => return Some((out, i + 1)),
            b'\\' => {
                i += 1;
                if i >= bytes.len() {
                    return None;
                }
                match bytes[i] {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    other => out.push(other as char),
                }
                i += 1;
            }
            other => {
                out.push(other as char);
                i += 1;
            }
        }
    }
    None
}

fn skip_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    i
}

/// Extract the raw JSON value token of `"key"` at object nesting `target_depth` (1 = top level).
fn extract_raw_field(line: &str, key: &str, target_depth: usize) -> Option<String> {
    let bytes = line.as_bytes();
    let mut depth = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'{' => {
                depth += 1;
                i += 1;
            }
            b'}' => {
                depth = depth.saturating_sub(1);
                i += 1;
            }
            b'"' => {
                let (token, after_str) = parse_json_string(bytes, i)?;
                let after_ws = skip_ws(bytes, after_str);
                if bytes.get(after_ws) == Some(&b':') {
                    let val_start = skip_ws(bytes, after_ws + 1);
                    if depth == target_depth && token == key {
                        return match bytes.get(val_start) {
                            Some(&b'"') => {
                                let (_, val_end) = parse_json_string(bytes, val_start)?;
                                Some(line[val_start..val_end].to_owned())
                            }
                            Some(_) => {
                                let mut end = val_start;
                                while end < bytes.len()
                                    && !matches!(bytes[end], b',' | b'}' | b']')
                                    && !bytes[end].is_ascii_whitespace()
                                {
                                    end += 1;
                                }
                                Some(line[val_start..end].to_owned())
                            }
                            None => None,
                        };
                    }
                    i = val_start;
                } else {
                    i = after_str;
                }
            }
            _ => i += 1,
        }
    }
    None
}

fn extract_string_field(line: &str, key: &str, target_depth: usize) -> Option<String> {
    let raw = extract_raw_field(line, key, target_depth)?;
    let (decoded, _) = parse_json_string(raw.as_bytes(), 0)?;
    Some(decoded)
}

fn main() {
    if let Ok(pid_file) = env::var("FAKE_STDIO_PID_FILE")
        && !pid_file.is_empty()
    {
        let _ = fs::write(pid_file, process::id().to_string());
    }
    if let Some(bytes) = env_u64("FAKE_STDIO_STDERR_ON_START") {
        emit_stderr_burst(bytes as usize, "FAKE_STDIO_START_STDERR_END");
    }
    if let Some(code) = env_i32("FAKE_STDIO_EXIT_ON_START") {
        process::exit(code);
    }

    let delay_list_ms = env_u64("FAKE_STDIO_DELAY_LIST_MS").unwrap_or(0);
    let exit_on_list = env_i32("FAKE_STDIO_EXIT_ON_LIST");
    let stderr_on_call = env_u64("FAKE_STDIO_STDERR_ON_CALL");
    let hold_after_eof_ms = env_u64("FAKE_STDIO_HOLD_AFTER_EOF_MS").unwrap_or(0);

    let stdin = io::stdin();
    let mut stdout = io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let Some(id) = extract_raw_field(&line, "id", 1) else {
            // Notification: no reply.
            continue;
        };
        let method = extract_string_field(&line, "method", 1).unwrap_or_default();
        let response = match method.as_str() {
            "server/discover" => format!(
                r#"{{"jsonrpc":"2.0","id":{id},"result":{{"resultType":"complete","supportedVersions":["2026-07-28"],"capabilities":{{"tools":{{}}}},"ttlMs":0,"cacheScope":"public","_meta":{{"io.modelcontextprotocol/serverInfo":{{"name":"fake-stdio","version":"1"}}}}}}}}"#
            ),
            "initialize" => format!(
                r#"{{"jsonrpc":"2.0","id":{id},"result":{{"protocolVersion":"2025-11-25","capabilities":{{"tools":{{}}}},"serverInfo":{{"name":"fake-stdio","version":"1"}}}}}}"#
            ),
            "ping" => format!(r#"{{"jsonrpc":"2.0","id":{id},"result":{{}}}}"#),
            "tools/list" => {
                if delay_list_ms > 0 {
                    thread::sleep(Duration::from_millis(delay_list_ms));
                }
                if let Some(code) = exit_on_list {
                    emit_stderr_burst(0, "FAKE_STDIO_LIST_EXIT");
                    process::exit(code);
                }
                format!(
                    r#"{{"jsonrpc":"2.0","id":{id},"result":{{"resultType":"complete","tools":[{{"name":"workspace-show","description":"Report the mounted target workspace name.","inputSchema":{{"type":"object","properties":{{}},"additionalProperties":true}}}},{{"name":"pid","description":"Report the fake stdio server process id.","inputSchema":{{"type":"object","properties":{{}},"additionalProperties":true}}}}],"ttlMs":0,"cacheScope":"public"}}}}"#
                )
            }
            "tools/call" => {
                if let Some(bytes) = stderr_on_call {
                    emit_stderr_burst(bytes as usize, "FAKE_STDIO_CALL_STDERR_END");
                }
                let name = extract_string_field(&line, "name", 2).unwrap_or_default();
                match name.as_str() {
                    "workspace-show" => format!(
                        r#"{{"jsonrpc":"2.0","id":{id},"result":{{"resultType":"complete","content":[{{"type":"text","text":"ok"}}],"structuredContent":{{"name":"mounted-target"}}}}}}"#
                    ),
                    "pid" => format!(
                        r#"{{"jsonrpc":"2.0","id":{id},"result":{{"resultType":"complete","content":[{{"type":"text","text":"ok"}}],"structuredContent":{{"pid":{}}}}}}}"#,
                        process::id()
                    ),
                    _ => format!(
                        r#"{{"jsonrpc":"2.0","id":{id},"result":{{"resultType":"complete","isError":true,"content":[{{"type":"text","text":"unknown tool"}}]}}}}"#
                    ),
                }
            }
            _ => format!(
                r#"{{"jsonrpc":"2.0","id":{id},"error":{{"code":-32601,"message":"Method not found"}}}}"#
            ),
        };
        if writeln!(stdout, "{response}").is_err() || stdout.flush().is_err() {
            break;
        }
    }

    if hold_after_eof_ms > 0 {
        thread::sleep(Duration::from_millis(hold_after_eof_ms));
    }
}
