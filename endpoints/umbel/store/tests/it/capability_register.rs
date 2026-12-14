//! The store capability register (`store/capabilities.json`, #4547) against the trait sources:
//! every store trait method with a default body is named in it once, as a capability whose
//! answer each backend gives or as a convenience right for every backend, and everything it names
//! is such a method. A default added without an entry fails here, so a feature cannot land on one
//! backend while the other compiles and certifies on the default (the store backends review of
//! 2026-12-06, section 7, route 1). Each backend's answer is held to the register by
//! `store-postgres`'s `capability_register` test, which has both backends.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use serde_json::Value;

/// One trait method found in the sources: `Trait::method`, and whether it has a default body.
#[derive(Debug)]
struct Method {
    name: String,
    default_body: bool,
    at: String,
}

fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let mut entries: Vec<_> = std::fs::read_dir(dir)
        .unwrap_or_else(|e| panic!("read {}: {e}", dir.display()))
        .map(|e| e.unwrap().path())
        .collect();
    entries.sort();
    for path in entries {
        if path.is_dir() {
            rust_files(&path, out);
        } else if path.extension().is_some_and(|ext| ext == "rs") {
            out.push(path);
        }
    }
}

/// The name a `trait` line declares, at any indentation and with any visibility.
fn trait_name(line: &str) -> Option<&str> {
    let rest = line.trim_start();
    let rest = rest
        .strip_prefix("pub(crate) ")
        .or_else(|| rest.strip_prefix("pub(super) "))
        .or_else(|| rest.strip_prefix("pub "))
        .unwrap_or(rest);
    let rest = rest.strip_prefix("unsafe ").unwrap_or(rest);
    let rest = rest.strip_prefix("trait ")?;
    let end = rest
        .find(|c: char| !(c.is_alphanumeric() || c == '_'))
        .unwrap_or(rest.len());
    (end > 0).then(|| &rest[..end])
}

/// The method a line declares directly inside a trait body indented by `indent`.
fn method_name<'a>(line: &'a str, indent: &str) -> Option<&'a str> {
    let inner = line.strip_prefix(indent)?.strip_prefix("    ")?;
    if inner.starts_with(' ') {
        return None;
    }
    let inner = inner.strip_prefix("async ").unwrap_or(inner);
    let inner = inner.strip_prefix("unsafe ").unwrap_or(inner);
    let rest = inner.strip_prefix("fn ")?;
    let end = rest
        .find(|c: char| !(c.is_alphanumeric() || c == '_'))
        .unwrap_or(rest.len());
    (end > 0).then(|| &rest[..end])
}

/// Where the signature that starts at line `start` ends: the line of its first `;` (no body) or
/// `{` (a default body) outside parentheses and brackets, past any `//` comment, and which.
fn signature_end(lines: &[&str], start: usize) -> Option<(usize, bool)> {
    let mut depth = 0i32;
    for (at, line) in lines.iter().enumerate().skip(start) {
        let code = line.find("//").map_or(*line, |c| &line[..c]);
        for c in code.chars() {
            match c {
                '(' | '[' => depth += 1,
                ')' | ']' => depth -= 1,
                ';' if depth == 0 => return Some((at, false)),
                '{' if depth == 0 => return Some((at, true)),
                _ => {}
            }
        }
    }
    None
}

/// Every method of every trait in `src`, read from rustfmt-formatted source: a trait's body ends
/// at the `}` at its own indentation, and a method's signature ends at its [`signature_end`]. A
/// default body's own lines are indented deeper than a method, so none is read as one.
fn trait_methods(src: &Path) -> Vec<Method> {
    let mut files = Vec::new();
    rust_files(src, &mut files);
    assert!(!files.is_empty(), "no source under {}", src.display());
    let mut methods = Vec::new();
    for file in files {
        let text = std::fs::read_to_string(&file).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        // A path with `/` on every platform, as the register and the messages write it.
        let rel = file
            .strip_prefix(src)
            .unwrap()
            .display()
            .to_string()
            .replace('\\', "/");
        let mut i = 0;
        while i < lines.len() {
            let Some(name) = trait_name(lines[i]) else {
                i += 1;
                continue;
            };
            let indent = &lines[i][..lines[i].len() - lines[i].trim_start().len()];
            // A one-line `trait X {}` has no methods.
            if lines[i].trim_end().ends_with("{}") || lines[i].trim_end().ends_with(';') {
                i += 1;
                continue;
            }
            let close = format!("{indent}}}");
            i += 1;
            while i < lines.len() && lines[i] != close {
                if let Some(method) = method_name(lines[i], indent) {
                    let start = i;
                    let (end, default_body) = signature_end(&lines, start)
                        .unwrap_or_else(|| panic!("{rel}:{}: unterminated signature", start + 1));
                    i = end;
                    methods.push(Method {
                        name: format!("{name}::{method}"),
                        default_body,
                        at: format!("store/src/{rel}:{}", start + 1),
                    });
                }
                i += 1;
            }
            assert!(i < lines.len(), "{rel}: trait {name} has no closing `}}`");
            i += 1;
        }
    }
    methods
}

fn register() -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities.json");
    serde_json::from_str(&std::fs::read_to_string(&path).unwrap())
        .unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

/// Every problem with the register's own shape, and the trait methods it names, each with
/// whether it is a capability's or a convenience.
fn read_register(register: &Value) -> (Vec<String>, BTreeMap<String, &'static str>) {
    let mut problems = Vec::new();
    let mut named = BTreeMap::new();
    let backends: Vec<&str> = register["backends"]
        .as_array()
        .map(|b| b.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    if backends.is_empty() {
        problems.push("`backends` names no backend".to_owned());
    }
    let mut name = |method: &str, kind: &'static str, problems: &mut Vec<String>| {
        if named.insert(method.to_owned(), kind).is_some() {
            problems.push(format!("{method} is named twice"));
        }
    };
    let mut ids = BTreeSet::new();
    for capability in register["capabilities"].as_array().into_iter().flatten() {
        let id = capability["id"].as_str().unwrap_or("");
        if id.is_empty() || !ids.insert(id.to_owned()) {
            problems.push(format!("a capability's id is empty or repeated: {id:?}"));
        }
        if capability["summary"].as_str().unwrap_or("").is_empty() {
            problems.push(format!("{id} has no summary"));
        }
        let Some(methods) = capability["methods"].as_array() else {
            problems.push(format!("{id} has no `methods` list"));
            continue;
        };
        if !methods.is_empty() {
            problems.push(format!(
                "{id} lists default-body methods {methods:?}: D245 forbids default trait bodies \
                 that mean \"not supported\"; remove the default body so each backend writes its \
                 answer explicitly"
            ));
        }
        for method in methods {
            match method.as_str() {
                Some(method) => name(method, "capability", &mut problems),
                None => problems.push(format!("{id} names a method that is not a string")),
            }
        }
        let answers = capability["answers"].as_object();
        let keys: BTreeSet<&str> = answers
            .map(|a| a.keys().map(String::as_str).collect())
            .unwrap_or_default();
        if keys != backends.iter().copied().collect() {
            problems.push(format!(
                "{id} answers for {keys:?}, not for each of {backends:?}"
            ));
        }
        for (backend, answer) in answers.into_iter().flatten() {
            let fields: BTreeSet<&str> = answer
                .as_object()
                .map(|a| a.keys().map(String::as_str).collect())
                .unwrap_or_default();
            match answer["supports"].as_bool() {
                Some(true) if fields == BTreeSet::from(["supports"]) => {}
                Some(false)
                    if fields == BTreeSet::from(["supports", "decision"])
                        && answer["decision"].as_str().is_some_and(|d| !d.is_empty()) => {}
                Some(false)
                    if fields == BTreeSet::from(["supports", "issue"])
                        && answer["issue"].as_u64().is_some_and(|n| n > 0) => {}
                _ => problems.push(format!(
                    "{id}'s {backend} answer must be {{supports: true}}, or {{supports: false}} with \
                     exactly one of a decision or an open issue number: {answer}"
                )),
            }
        }
    }
    for convenience in register["conveniences"].as_array().into_iter().flatten() {
        let method = convenience["method"].as_str().unwrap_or("");
        if method.is_empty() || convenience["reason"].as_str().unwrap_or("").is_empty() {
            problems.push(format!(
                "a convenience needs a method and a reason: {convenience}"
            ));
        } else {
            name(method, "convenience", &mut problems);
        }
    }
    (problems, named)
}

/// What is wrong between the register and the trait sources under `src`.
fn reconcile(register: &Value, src: &Path) -> Vec<String> {
    let methods = trait_methods(src);
    let (mut problems, named) = read_register(register);
    let defaults: BTreeMap<&str, &Method> = methods
        .iter()
        .filter(|m| m.default_body)
        .map(|m| (m.name.as_str(), m))
        .collect();
    for (name, method) in &defaults {
        if !named.contains_key(*name) {
            problems.push(format!(
                "{name} ({}) has a default body the register does not name: add it to \
                 store/capabilities.json as a capability, with each backend's answer, or as a \
                 convenience right for every backend",
                method.at
            ));
        }
    }
    let all: BTreeSet<&str> = methods.iter().map(|m| m.name.as_str()).collect();
    for name in named.keys() {
        if !defaults.contains_key(name.as_str()) {
            let why = if all.contains(name.as_str()) {
                "has no default body any more"
            } else {
                "is not a store trait method"
            };
            problems.push(format!("the register names {name}, which {why}: remove it"));
        }
    }
    problems
}

fn src_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("src")
}

#[test]
fn every_default_trait_body_is_in_the_capability_register() {
    let methods = trait_methods(&src_dir());
    // A scan that found nothing would pass everything: the traits hold well over a hundred
    // methods, some with default bodies.
    assert!(
        methods.len() >= 100,
        "only {} trait methods found",
        methods.len()
    );
    assert!(methods.iter().any(|m| m.default_body));
    let problems = reconcile(&register(), &src_dir());
    assert!(problems.is_empty(), "{}", problems.join("\n"));
}

/// The check's own fixtures: a default body planted one module deeper, in a nested trait, is
/// found; a register entry for a method that lost its default is stale; a malformed answer is
/// refused; and a clean tree passes.
#[test]
fn the_register_check_finds_what_it_exists_to_find() {
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("src");
    std::fs::create_dir_all(src.join("deep")).unwrap();
    std::fs::write(
        src.join("lib.rs"),
        "pub trait Store: Send {\n    fn get(&self) -> u8;\n\n    fn tidy(&self) {\n        \
         let _ = 1;\n    }\n}\n",
    )
    .unwrap();
    let clean = serde_json::json!({
        "backends": ["a", "b"],
        "capabilities": [],
        "conveniences": [{ "method": "Store::tidy", "reason": "does nothing" }],
    });
    assert_eq!(reconcile(&clean, &src), Vec::<String>::new());

    // A default body one level deeper, inside a module's trait.
    std::fs::write(
        src.join("deep/mod.rs"),
        "mod inner {\n    pub trait Lane {\n        fn ready(\n            &self,\n        ) -> \
         bool {\n            false\n        }\n    }\n}\n",
    )
    .unwrap();
    let problems = reconcile(&clean, &src);
    assert_eq!(problems.len(), 1, "{problems:?}");
    assert!(problems[0].starts_with("Lane::ready (store/src/deep/mod.rs:3)"));

    // Naming a default-body method under `capabilities` is refused under D245 (#4543).
    let named_with_default = serde_json::json!({
        "backends": ["a", "b"],
        "capabilities": [{
            "id": "lane.ready",
            "summary": "a lane says it is ready",
            "methods": ["Lane::ready"],
            "answers": { "a": { "supports": true }, "b": { "supports": false, "issue": 1 } },
        }],
        "conveniences": [{ "method": "Store::tidy", "reason": "does nothing" }],
    });
    let problems = reconcile(&named_with_default, &src);
    assert_eq!(problems.len(), 1, "{problems:?}");
    assert!(problems[0].contains("D245 forbids default trait bodies"));

    // Once the default body is removed and the capability carries no default method, it passes.
    std::fs::write(
        src.join("deep/mod.rs"),
        "mod inner {\n    pub trait Lane {\n        fn ready(&self) -> bool;\n    }\n}\n",
    )
    .unwrap();
    let named = serde_json::json!({
        "backends": ["a", "b"],
        "capabilities": [{
            "id": "lane.ready",
            "summary": "a lane says it is ready",
            "methods": [],
            "answers": { "a": { "supports": true }, "b": { "supports": false, "issue": 1 } },
        }],
        "conveniences": [{ "method": "Store::tidy", "reason": "does nothing" }],
    });
    assert_eq!(reconcile(&named, &src), Vec::<String>::new());

    // A "no" with neither a decision nor an issue, and a backend left out.
    let mut bad = named.clone();
    bad["capabilities"][0]["answers"] = serde_json::json!({ "a": { "supports": false } });
    let problems = reconcile(&bad, &src);
    assert_eq!(problems.len(), 2, "{problems:?}");

    // Shapes rustfmt keeps on one line, and a signature with a comment: each default is found,
    // and the method after it is still read.
    std::fs::write(
        src.join("deep/more.rs"),
        "pub trait Hooks {\n    fn noop(&self) {}\n\n    fn one(&self) -> bool { false }\n\n    \
         fn commented(&self) -> u8 { // the usual answer\n        1\n    }\n\n    fn \
         slice(&self, at: [u8; 2]) -> u8;\n\n    fn after(&self) {}\n}\n",
    )
    .unwrap();
    let methods = trait_methods(&src);
    let read = |name: &str| {
        methods
            .iter()
            .find(|m| m.name == name)
            .map(|m| m.default_body)
    };
    assert_eq!(read("Hooks::noop"), Some(true));
    assert_eq!(read("Hooks::one"), Some(true));
    assert_eq!(read("Hooks::commented"), Some(true));
    assert_eq!(read("Hooks::slice"), Some(false));
    assert_eq!(read("Hooks::after"), Some(true));
    let problems = reconcile(&named, &src);
    assert_eq!(problems.len(), 4, "{problems:?}");
    std::fs::remove_file(src.join("deep/more.rs")).unwrap();

    // A convenience whose default body was removed: the entry is stale.
    std::fs::write(
        src.join("lib.rs"),
        "pub trait Store: Send {\n    fn get(&self) -> u8;\n\n    fn tidy(&self);\n}\n",
    )
    .unwrap();
    let problems = reconcile(&named, &src);
    assert_eq!(problems.len(), 1, "{problems:?}");
    assert!(problems[0].contains("Store::tidy, which has no default body any more"));
}
