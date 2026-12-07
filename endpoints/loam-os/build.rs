//! Embed the plugin's schemas, so the compiled plugin carries them, and give the `loam-os`
//! binary's main thread on Windows the 8 MiB stack it has on Linux and macOS.

fn main() {
    if let Err(error) = umbel_sdk::build::embed_assets(&["schemas"]) {
        panic!("cannot embed the plugin's files: {error}");
    }
    // An MSVC-linked Windows program reserves 1 MiB for its main thread, where Linux and macOS
    // give 8 MiB, and a debug build's command line runs past it: `loam-os call` ended in
    // STATUS_STACK_OVERFLOW before it printed anything (#4130). The linker sets it; nothing
    // changes elsewhere.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        match std::env::var("CARGO_CFG_TARGET_ENV").as_deref() {
            Ok("msvc") => println!("cargo:rustc-link-arg-bin=loam-os=/STACK:8388608"),
            Ok("gnu") => println!("cargo:rustc-link-arg-bin=loam-os=-Wl,--stack,8388608"),
            _ => {}
        }
    }
}
