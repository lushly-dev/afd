//! The README gives one line per pinned file, into the cache directory the harness reads by
//! default, with the pinned URL: a download line, or, for a file made from a published one, a
//! download line for the published file and one line that makes the pinned file from it.

use std::path::Path;

use umbel_bench::models::ModelPins;
use umbel_bench::pins::Pins;

fn cache_path(dataset: &str, name: &str) -> String {
    format!("\"${{XDG_CACHE_HOME:-$HOME/.cache}}/umbel-bench/{dataset}/{name}\"")
}

#[test]
fn the_readme_has_one_line_per_pinned_file() {
    let readme =
        std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("README.md")).unwrap();
    let lines_with = |target: &str| -> Vec<&str> {
        readme
            .lines()
            .filter(|line| line.contains(target))
            .collect()
    };
    let pins = Pins::builtin().unwrap();
    for dataset in &pins.datasets {
        for file in &dataset.files {
            let target = cache_path(&dataset.id, &file.name);
            let (download, name) = match &file.from {
                None => (target.clone(), &file.name),
                Some(from) => {
                    let source = cache_path(&dataset.id, &format!("source/{}", from.name));
                    // The line that makes the file names its source and the file, and is not a
                    // download.
                    let makes: Vec<&str> = lines_with(&target);
                    assert_eq!(makes.len(), 1, "one line makes {}: {makes:?}", file.name);
                    assert!(
                        makes[0].contains(&source) && !makes[0].starts_with("curl"),
                        "{}",
                        makes[0]
                    );
                    assert!(
                        readme.contains(&from.sha256),
                        "the README gives {}'s SHA-256",
                        from.name
                    );
                    (source, &from.name)
                }
            };
            let lines: Vec<&str> = lines_with(&download)
                .into_iter()
                .filter(|line| line.starts_with("curl "))
                .collect();
            assert_eq!(lines.len(), 1, "one download line for {name}: {lines:?}");
            assert!(
                lines[0].starts_with(&format!("curl -fL --create-dirs -o {download} ")),
                "{}",
                lines[0]
            );
            assert!(
                lines[0].ends_with(&format!(" {}", file.url)),
                "{name} downloads another URL"
            );
            assert!(
                readme.contains(&file.sha256),
                "the README gives {}'s SHA-256",
                file.name
            );
        }
    }
}

#[test]
fn the_readme_has_one_download_line_per_model_file() {
    let readme =
        std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("README.md")).unwrap();
    for model in &ModelPins::builtin().unwrap().models {
        for file in &model.files {
            let target = cache_path("models", &format!("{}/{}", model.id, file.name));
            let line = format!("curl -fL --create-dirs -o {target} {}", file.url);
            assert_eq!(
                readme.lines().filter(|given| *given == line).count(),
                1,
                "{line}"
            );
            assert!(readme.contains(&file.sha256), "{}/{}", model.id, file.name);
        }
    }
}
