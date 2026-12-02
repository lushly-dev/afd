//! The README gives one download line per pinned file, into the cache directory the harness
//! reads by default, with the pinned URL.

use std::path::Path;

use umbel_bench::pins::Pins;

#[test]
fn the_readme_has_one_download_line_per_pinned_file() {
    let readme =
        std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("README.md")).unwrap();
    let pins = Pins::builtin().unwrap();
    for dataset in &pins.datasets {
        for file in &dataset.files {
            let target = format!(
                "\"${{XDG_CACHE_HOME:-$HOME/.cache}}/umbel-bench/{}/{}\"",
                dataset.id, file.name
            );
            let lines: Vec<&str> = readme
                .lines()
                .filter(|line| line.contains(&target))
                .collect();
            assert_eq!(
                lines.len(),
                1,
                "one download line for {}: {lines:?}",
                file.name
            );
            assert!(
                lines[0].starts_with("curl -fL --create-dirs -o "),
                "{}",
                lines[0]
            );
            assert!(
                lines[0].ends_with(&format!(" {}", file.url)),
                "{} downloads another URL",
                file.name
            );
            assert!(
                readme.contains(&file.sha256),
                "the README gives {}'s SHA-256",
                file.name
            );
        }
    }
}
