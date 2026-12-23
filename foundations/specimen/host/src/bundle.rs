//! Rolldown bundling of a bench: the browser runtime plus a lazy chunk per specimen module.
//! Each generation is held in memory; before a render the generation's source files are checked,
//! and any change rebuilds it. A module that fails to bundle fails only the specimens that use
//! it, as under Vite's development server.

use anyhow::{Result, anyhow};
use rolldown::{
    BundlerOptions, InputItem, ModuleType, OutputFormat, Platform, ResolveOptions, TsConfig,
};
use rolldown_common::{InnerOptions, ModuleSideEffects, TreeshakeOptions};
use rolldown_plugin::{
    HookLoadArgs, HookLoadOutput, HookLoadReturn, HookResolveIdArgs, HookResolveIdOutput,
    HookResolveIdReturn, HookUsage, Plugin, PluginContext, PluginContextResolveOptions,
    SharedLoadPluginContext,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

#[derive(Debug, Clone)]
pub struct ServedFile {
    pub body: Arc<Vec<u8>>,
    pub content_type: &'static str,
    pub digest: String,
}

#[derive(Debug)]
pub struct Generation {
    pub files: HashMap<String, ServedFile>,
    /// Project source file paths contributing to each served JS chunk, used for per-file staleness.
    pub chunk_sources: HashMap<String, Vec<PathBuf>>,
    watched: Vec<(PathBuf, Option<SystemTime>, u64)>,
    /// A source changed while this generation was being built.
    changed_while_building: bool,
}

/// What a bench bundles: the configured specimen modules, the runtime and its defaults.
#[derive(Debug, Clone)]
pub struct BenchSource {
    pub root: PathBuf,
    pub runtime: String,
    pub modules: Vec<(String, String)>,
    pub entries: Value,
    pub defaults: Value,
    pub work: PathBuf,
}

/// Whether a `throw`'s argument awaits at module level, outside any nested function.
#[derive(Default)]
struct Awaits(bool);

impl<'a> oxc::ast_visit::Visit<'a> for Awaits {
    fn visit_await_expression(&mut self, _: &oxc::ast::ast::AwaitExpression<'a>) {
        self.0 = true;
    }
    fn visit_function(
        &mut self,
        _: &oxc::ast::ast::Function<'a>,
        _: oxc::syntax::scope::ScopeFlags,
    ) {
    }
    fn visit_arrow_function_expression(&mut self, _: &oxc::ast::ast::ArrowFunctionExpression<'a>) {}
}

/// Oxc's dead-code pass removes a declaration that follows an unconditional top-level
/// `throw` but keeps its export, so the module fails to link instead of throwing its own
/// error. Each such `throw` runs in a function called in its place: the same error at the
/// same point, without making the code after it statically unreachable. A leading `;` keeps
/// the call from joining the previous line, and a `throw` that awaits runs in an awaited
/// async function.
fn guard_top_level_throws(path: &str, source: &str) -> Option<String> {
    use oxc::ast_visit::Visit;
    if !source.contains("throw") {
        return None;
    }
    let allocator = oxc::allocator::Allocator::default();
    let source_type = oxc::span::SourceType::from_path(path).ok()?;
    // A source that does not parse has no statements here; the bundler reports its error.
    let parsed = oxc::parser::Parser::new(&allocator, source, source_type).parse();
    let throws: Vec<_> = parsed
        .program
        .body
        .iter()
        .filter_map(|statement| match statement {
            oxc::ast::ast::Statement::ThrowStatement(throw) => {
                let mut awaits = Awaits::default();
                awaits.visit_expression(&throw.argument);
                Some((throw.span, awaits.0))
            }
            _ => None,
        })
        .collect();
    if throws.is_empty() {
        return None;
    }
    let mut guarded = String::with_capacity(source.len() + throws.len() * 24);
    let mut last = 0;
    for (span, awaits) in throws {
        let (start, end) = (span.start as usize, span.end as usize);
        guarded.push_str(&source[last..start]);
        guarded.push_str(if awaits {
            ";await (async () => { "
        } else {
            ";(() => { "
        });
        guarded.push_str(&source[start..end]);
        guarded.push_str(" })();");
        last = end;
    }
    guarded.push_str(&source[last..]);
    Some(guarded)
}

/// The `vitest/browser` stand-in, beside the browser runtime and in the same form.
fn vitest_browser(runtime: &str) -> String {
    let runtime = Path::new(runtime);
    let extension = runtime
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or("js");
    runtime
        .with_file_name(format!("vitest-browser.{extension}"))
        .display()
        .to_string()
}

/// Walk `start` and its ancestors for `node_modules/<relative>`.
fn find_in_node_modules(start: &Path, relative: &str) -> Option<PathBuf> {
    for ancestor in start.ancestors() {
        let candidate = ancestor.join("node_modules").join(relative);
        if candidate.exists() {
            return Some(canonical(&candidate).unwrap_or(candidate));
        }
    }
    None
}

fn parse_semver(version: &str) -> Option<(u64, u64, u64)> {
    // Reject prerelease suffixes (`-alpha.1`) by splitting only on build metadata (`+`).
    let core = version.trim().trim_start_matches('v').split('+').next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

fn read_package_json(package_dir: &Path) -> Option<Value> {
    let text = std::fs::read_to_string(package_dir.join("package.json")).ok()?;
    serde_json::from_str(&text).ok()
}

fn package_version(package_dir: &Path) -> Option<(u64, u64, u64)> {
    let manifest = read_package_json(package_dir)?;
    parse_semver(manifest.get("version")?.as_str()?)
}

/// Conservative semver-range check for simple `^X.Y.Z`, `~X.Y.Z`, or exact `X.Y.Z` ranges on
/// `major >= 1`. Any unrecognized range returns `false` (fail closed, no redirect).
fn satisfies_dependency_range(version: (u64, u64, u64), range: &str) -> bool {
    let trimmed = range.trim();
    if version.0 == 0 {
        return false;
    }
    if let Some(floor) = trimmed.strip_prefix('^') {
        let Some(min) = parse_semver(floor) else {
            return false;
        };
        return min.0 > 0 && version.0 == min.0 && version >= min;
    }
    if let Some(floor) = trimmed.strip_prefix('~') {
        let Some(min) = parse_semver(floor) else {
            return false;
        };
        return min.0 > 0 && version.0 == min.0 && version.1 == min.1 && version.2 >= min.2;
    }
    parse_semver(trimmed).is_some_and(|exact| exact.0 > 0 && version == exact)
}

/// If `resolved_id` points at `axe.js` with a sibling `axe.min.js`, return that minified path so
/// unminified suite builds parse less than half as much JS per story while preserving whichever
/// `axe-core` version the importer resolved.
fn sibling_axe_min(resolved_id: &str) -> Option<String> {
    let clean = resolved_id.split(['?', '#']).next().unwrap_or(resolved_id);
    let path = Path::new(clean);
    if path.file_name().and_then(|name| name.to_str()) != Some("axe.js") {
        return None;
    }
    let minified = path.with_file_name("axe.min.js");
    minified.is_file().then(|| {
        canonical(&minified)
            .unwrap_or(minified)
            .display()
            .to_string()
    })
}

#[derive(Debug, Clone)]
struct AriaQueryRedirect {
    jest_dom_root: PathBuf,
    jest_dom_aria_query: PathBuf,
    dom_aria_query: PathBuf,
}

/// `@testing-library/dom` pins an exact `aria-query` patch while `@testing-library/jest-dom`
/// resolves a newer patch within the same major, bundling two copies (~104 kB extra) in pnpm
/// checkouts. Scope the deduplication strictly to imports originating inside `jest-dom` that
/// resolve to `jest-dom`'s copy, and only when `dom`'s copy is `>= 1.0.0`, shares the same major,
/// and satisfies `jest-dom`'s declared `aria-query` range. Consumer stories and third-party
/// packages keep their own resolved `aria-query`.
fn aria_query_redirect(runtime: &str, root: &Path) -> Option<AriaQueryRedirect> {
    let runtime_dir = Path::new(runtime).parent();
    let dom_pkg = find_in_node_modules(root, "@testing-library/dom").or_else(|| {
        runtime_dir.and_then(|dir| find_in_node_modules(dir, "@testing-library/dom"))
    })?;
    let jest_dom_pkg = find_in_node_modules(root, "@testing-library/jest-dom").or_else(|| {
        runtime_dir.and_then(|dir| find_in_node_modules(dir, "@testing-library/jest-dom"))
    })?;
    let dom_aria = find_in_node_modules(&dom_pkg, "aria-query")?;
    let jest_aria = find_in_node_modules(&jest_dom_pkg, "aria-query")?;
    if dom_aria == jest_aria {
        return None;
    }
    let dom_version = package_version(&dom_aria)?;
    let jest_version = package_version(&jest_aria)?;
    if dom_version.0 == 0 || dom_version.0 != jest_version.0 {
        return None;
    }
    let jest_manifest = read_package_json(&jest_dom_pkg)?;
    let declared_range = jest_manifest
        .get("dependencies")?
        .get("aria-query")?
        .as_str()?;
    if !satisfies_dependency_range(dom_version, declared_range) {
        return None;
    }
    Some(AriaQueryRedirect {
        jest_dom_root: jest_dom_pkg,
        jest_dom_aria_query: jest_aria,
        dom_aria_query: dom_aria,
    })
}

/// Files the load hook emits, such as `?url` imports and assets a stylesheet references,
/// served as `assets/<name>-<hash>.<extension>`.
type Assets = Arc<Mutex<BTreeMap<String, Vec<u8>>>>;

fn emit(assets: &Assets, path: &Path) -> Result<String> {
    let body = std::fs::read(path)?;
    let hash = format!("{:x}", Sha256::digest(&body));
    let stem = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("asset");
    let name = match path.extension().and_then(|extension| extension.to_str()) {
        Some(extension) => format!("assets/{stem}-{}.{extension}", &hash[..8]),
        None => format!("assets/{stem}-{}", &hash[..8]),
    };
    // Browsers leave literal percent signs in URLs. Keep them out of the
    // generated key so they cannot be mistaken for escapes during lookup.
    let name = name.replace('%', "_");
    assets.lock().unwrap().insert(name.clone(), body);
    Ok(name)
}

/// A reference a stylesheet resolves against its own file, not a URL or an absolute path.
fn relative_reference(reference: &str) -> bool {
    !reference.is_empty() && !reference.starts_with(['/', '#']) && !reference.contains(':')
}

/// The stylesheet's text, with relative `@import`s inlined and relative `url()`s pointing at
/// emitted assets, as Vite's CSS handling resolves them. Text a reference cannot be resolved
/// for is kept as written.
fn stylesheet(path: &Path, assets: &Assets, seen: &mut Vec<PathBuf>) -> Result<String> {
    let css = std::fs::read_to_string(path)?;
    seen.push(path.to_path_buf());
    let directory = path.parent().unwrap_or(Path::new("/"));
    let mut out = String::with_capacity(css.len());
    let mut rest = css.as_str();
    while !rest.is_empty() {
        let next = [rest.find("@import"), rest.find("url(")]
            .into_iter()
            .flatten()
            .min();
        let Some(at) = next else {
            out.push_str(rest);
            break;
        };
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        if rest.starts_with("@import") {
            // `@import "x.css";` or `@import url(x.css);`, without media or layer conditions.
            let end = rest.find(';').map_or(rest.len(), |end| end + 1);
            let statement = &rest[..end];
            let argument = statement["@import".len()..]
                .trim()
                .trim_end_matches(';')
                .trim();
            let argument = argument
                .strip_prefix("url(")
                .and_then(|inner| inner.strip_suffix(')'))
                .unwrap_or(argument)
                .trim()
                .trim_matches(['"', '\'']);
            let target = directory.join(argument);
            let simple = !argument.contains([' ', ')']) && relative_reference(argument);
            if simple && target.is_file() && !seen.contains(&target) {
                out.push_str(&stylesheet(&target, assets, seen)?);
            } else {
                out.push_str(statement);
            }
            rest = &rest[end..];
            continue;
        }
        let Some(close) = rest.find(')') else {
            out.push_str(rest);
            break;
        };
        let reference = rest["url(".len()..close].trim();
        let unquoted = reference.trim_matches(['"', '\'']);
        let target = directory.join(unquoted.split(['?', '#']).next().unwrap_or(unquoted));
        if relative_reference(unquoted) && target.is_file() {
            seen.push(target.clone());
            out.push_str(&format!("url(\"./{}\")", emit(assets, &target)?));
        } else {
            out.push_str(&rest[..=close]);
        }
        rest = &rest[close + 1..];
    }
    Ok(out)
}

/// Vite's import forms for non-script files: `.css` imports inject a style element, as Vite's
/// development server does, `?inline` CSS and `?raw` files become strings, and `?url` imports
/// emit the file and resolve to its served path. Project modules have their `import.meta.glob`
/// calls expanded (`glob.rs`) and their top-level `throw`s guarded (`guard_top_level_throws`).
type ExtraSources = Arc<Mutex<HashMap<PathBuf, Vec<PathBuf>>>>;

#[derive(Debug)]
struct SpecimenLoad {
    assets: Assets,
    /// Additional local files inlined while loading a module (e.g., CSS `@import` and `url()`).
    extra_sources: ExtraSources,
    /// The bench root, which a `/` glob pattern starts from.
    root: PathBuf,
    /// Scoped `aria-query` deduplication for `@testing-library/jest-dom` imports only.
    aria_query: Option<AriaQueryRedirect>,
}

impl SpecimenLoad {
    fn module(code: String) -> HookLoadReturn {
        Ok(Some(HookLoadOutput {
            code: code.into(),
            module_type: Some(ModuleType::Js),
            ..Default::default()
        }))
    }
}

impl Plugin for SpecimenLoad {
    fn name(&self) -> Cow<'static, str> {
        Cow::Borrowed("specimen:load")
    }

    async fn resolve_id(
        &self,
        ctx: &PluginContext,
        args: &HookResolveIdArgs<'_>,
    ) -> HookResolveIdReturn {
        if args.is_entry {
            return Ok(None);
        }
        if args.specifier == "axe-core" {
            let options = PluginContextResolveOptions {
                import_kind: args.kind,
                is_entry: false,
                skip_self: true,
                ..Default::default()
            };
            if let Ok(resolved) = ctx
                .resolve(args.specifier, args.importer, Some(options))
                .await?
                && let Some(minified) = sibling_axe_min(resolved.id.as_str())
            {
                return Ok(Some(HookResolveIdOutput::from_id(minified)));
            }
            return Ok(None);
        }
        if args.specifier == "aria-query"
            && let Some(redirect) = &self.aria_query
            && let Some(importer) = args.importer
        {
            let clean_importer = importer.split(['?', '#']).next().unwrap_or(importer);
            let importer_path = canonical(Path::new(clean_importer))
                .unwrap_or_else(|| PathBuf::from(clean_importer));
            if importer_path.starts_with(&redirect.jest_dom_root) {
                let first_options = PluginContextResolveOptions {
                    import_kind: args.kind,
                    is_entry: false,
                    skip_self: true,
                    ..Default::default()
                };
                if let Ok(resolved) = ctx
                    .resolve(args.specifier, Some(importer), Some(first_options))
                    .await?
                {
                    let clean_resolved = resolved
                        .id
                        .as_str()
                        .split(['?', '#'])
                        .next()
                        .unwrap_or(resolved.id.as_str());
                    let resolved_path = canonical(Path::new(clean_resolved))
                        .unwrap_or_else(|| PathBuf::from(clean_resolved));
                    if resolved_path.starts_with(&redirect.jest_dom_aria_query) {
                        let target = redirect.dom_aria_query.display().to_string();
                        let second_options = PluginContextResolveOptions {
                            import_kind: args.kind,
                            is_entry: false,
                            skip_self: true,
                            ..Default::default()
                        };
                        if let Ok(dom_resolved) = ctx
                            .resolve(&target, Some(importer), Some(second_options))
                            .await?
                        {
                            return Ok(Some(HookResolveIdOutput::from_resolved_id(dom_resolved)));
                        }
                    }
                }
            }
        }
        Ok(None)
    }

    async fn load(&self, _ctx: SharedLoadPluginContext, args: &HookLoadArgs<'_>) -> HookLoadReturn {
        let (path, query) = args.id.split_once('?').unwrap_or((args.id, ""));
        let path = path.split('#').next().unwrap_or(path);
        let flags: Vec<&str> = query
            .split(['&', '#'])
            .map(|flag| flag.split('=').next().unwrap_or(flag))
            .filter(|flag| !flag.is_empty())
            .collect();
        if flags.contains(&"raw") {
            let text = std::fs::read_to_string(path)?;
            return Self::module(format!(
                "export default {};\n",
                serde_json::to_string(&text)?
            ));
        }
        if flags.contains(&"url") {
            let name = emit(&self.assets, Path::new(path))?;
            return Self::module(format!(
                "export default {};\n",
                serde_json::to_string(&format!("./{name}"))?
            ));
        }
        if let Some(flag) = flags
            .iter()
            .find(|flag| !matches!(**flag, "inline" | "direct" | "used"))
        {
            return Err(anyhow!("Unsupported import query \"?{flag}\" in {path}"));
        }
        if path.ends_with(".css") {
            let mut seen = Vec::new();
            let css = stylesheet(Path::new(path), &self.assets, &mut seen)?;
            let key = canonical(Path::new(path)).unwrap_or_else(|| PathBuf::from(path));
            let extras: Vec<PathBuf> = seen
                .into_iter()
                .map(|item| canonical(&item).unwrap_or(item))
                .collect();
            self.extra_sources
                .lock()
                .unwrap()
                .entry(key)
                .or_default()
                .extend(extras);
            if flags.contains(&"inline") {
                return Self::module(format!(
                    "export default {};\n",
                    serde_json::to_string(&css)?
                ));
            }
            return Self::module(format!(
                "const css = {};\nif (typeof document !== 'undefined') {{ const style = document.createElement('style'); style.dataset.specimenCss = {}; style.textContent = css; document.head.append(style); }}\nexport default css;\n",
                serde_json::to_string(&css)?,
                serde_json::to_string(path)?
            ));
        }
        let script = [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"]
            .iter()
            .any(|extension| path.ends_with(extension));
        if !script || in_node_modules(path) {
            return Ok(None);
        }
        let Ok(source) = std::fs::read_to_string(path) else {
            return Ok(None);
        };
        let globbed = crate::glob::import_globs(path, &source, &self.root)?;
        let expanded = globbed.is_some();
        let source = globbed.unwrap_or(source);
        let code = guard_top_level_throws(path, &source).or(expanded.then_some(source));
        Ok(code.map(|code| HookLoadOutput {
            code: code.into(),
            ..Default::default()
        }))
    }

    fn register_hook_usage(&self) -> HookUsage {
        HookUsage::ResolveId | HookUsage::Load
    }
}

const PAGE: &str = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Specimens</title></head><body><main id=\"specimen-root\"></main><script type=\"module\" src=\"./specimen.js\"></script></body></html>";

fn content_type(file: &str) -> &'static str {
    match Path::new(file)
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("html") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json",
        Some("txt") => "text/plain; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("avif") => "image/avif",
        Some("ico") => "image/x-icon",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("wasm") => "application/wasm",
        _ => "application/octet-stream",
    }
}

pub fn served(body: Vec<u8>, file: &str) -> ServedFile {
    let digest = format!("{:x}", Sha256::digest(&body));
    ServedFile {
        body: Arc::new(body),
        content_type: content_type(file),
        digest,
    }
}

/// The page entry: every module's loader, or, for a module that failed to bundle, a loader
/// that rejects with its bundling error.
fn entry_source(source: &BenchSource, failed: &BTreeMap<String, String>) -> Result<String> {
    let loaders: Vec<String> = source
        .modules
        .iter()
        .map(|(id, file)| {
            let loader = match failed.get(file) {
                Some(message) => format!(
                    "() => Promise.reject(new Error({}))",
                    serde_json::to_string(message)?
                ),
                None => format!("() => import({})", serde_json::to_string(file)?),
            };
            Ok(format!("{}: {loader}", serde_json::to_string(id)?))
        })
        .collect::<Result<_>>()?;
    Ok(format!(
        "import {{ installRuntime, installPage }} from {};\nconst entries = {};\ninstallRuntime({{{}}});\nawait installPage(entries, {});\n",
        serde_json::to_string(&source.runtime)?,
        source.entries,
        loaders.join(","),
        source.defaults
    ))
}

fn file_state(path: &Path) -> (Option<SystemTime>, u64) {
    match std::fs::metadata(path) {
        Ok(metadata) => (metadata.modified().ok(), metadata.len()),
        Err(_) => (None, 0),
    }
}

struct Output {
    files: HashMap<String, ServedFile>,
    chunk_sources: HashMap<String, Vec<PathBuf>>,
    sources: Vec<PathBuf>,
}

/// Whether a module id lies in a dependency. Windows module ids separate with `\`.
fn in_node_modules(id: &str) -> bool {
    id.contains("/node_modules/") || (cfg!(windows) && id.contains("\\node_modules\\"))
}

/// A canonical path as module ids spell it. Windows canonicalizes to a verbatim `\\?\C:\` path,
/// which no module id starts with, so a local drive's prefix is dropped.
#[cfg(unix)]
fn canonical(path: &Path) -> Option<PathBuf> {
    path.canonicalize().ok()
}

#[cfg(windows)]
fn canonical(path: &Path) -> Option<PathBuf> {
    let canonical = path.canonicalize().ok()?;
    let text = canonical.to_str()?;
    match text.strip_prefix(r"\\?\") {
        Some(local) if !local.starts_with(r"UNC\") => Some(PathBuf::from(local)),
        _ => Some(canonical),
    }
}

/// Every imported source module runs, as under Vite's development server, even inside a
/// package that declares `"sideEffects": false`: a story's `import './element.js'` that only
/// registers a custom element must not be shaken away. Dependencies keep their own rules.
fn source_side_effects() -> TreeshakeOptions {
    TreeshakeOptions::Option(InnerOptions {
        module_side_effects: ModuleSideEffects::Function(Arc::new(|id: &str, external: bool| {
            let source = !external && !in_node_modules(id);
            Box::pin(async move { Ok(source.then_some(true)) })
        })),
        ..Default::default()
    })
}

/// One Rolldown build of the page with the given modules, the rest rejected with their errors.
async fn bundle(
    source: &BenchSource,
    modules: &BenchSource,
    failed: &BTreeMap<String, String>,
) -> Result<Output> {
    std::fs::create_dir_all(&source.work)?;
    let entry = source.work.join(format!(
        "__specimen_entry_{}__.js",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::write(&entry, entry_source(modules, failed)?)?;
    let tsconfig = source.root.join("tsconfig.json");
    // Vite's development build environment, which the dev server and earlier builds gave cases.
    let define = [
        ("import.meta.env.DEV", "true"),
        ("import.meta.env.PROD", "false"),
        ("import.meta.env.SSR", "false"),
        ("import.meta.env.MODE", "\"development\""),
        ("import.meta.env.BASE_URL", "\"./\""),
        ("process.env.NODE_ENV", "\"development\""),
    ]
    .into_iter()
    .map(|(key, value)| (key.to_string(), value.to_string()))
    .collect();
    let options = BundlerOptions {
        input: Some(vec![InputItem {
            name: Some("specimen".into()),
            import: entry.display().to_string(),
        }]),
        cwd: Some(source.root.clone()),
        platform: Some(Platform::Browser),
        format: Some(OutputFormat::Esm),
        tsconfig: Some(if tsconfig.exists() {
            TsConfig::Manual(tsconfig)
        } else {
            TsConfig::Auto(true)
        }),
        define: Some(define),
        resolve: Some(ResolveOptions {
            // A retained play may reach for Vitest's real keyboard; the stand-in provides it.
            alias: Some(vec![(
                "vitest/browser".to_string(),
                vec![Some(vitest_browser(&source.runtime))],
            )]),
            condition_names: Some(
                ["development", "module", "browser", "import", "default"]
                    .map(String::from)
                    .to_vec(),
            ),
            ..Default::default()
        }),
        treeshake: source_side_effects(),
        ..Default::default()
    };
    let assets: Assets = Arc::default();
    let extra_sources: ExtraSources = Arc::default();
    let plugin = SpecimenLoad {
        assets: assets.clone(),
        extra_sources: extra_sources.clone(),
        root: source.root.clone(),
        aria_query: aria_query_redirect(&source.runtime, &source.root),
    };
    let built = async {
        let mut bundler =
            rolldown::Bundler::with_plugins(options, vec![SpecimenLoad::new_shared(plugin)])
                .map_err(|errors| anyhow!("{errors:?}"))?;
        bundler.generate().await.map_err(|errors| {
            anyhow!(
                "Bundling failed: {}",
                errors
                    .iter()
                    .map(ToString::to_string)
                    .collect::<Vec<_>>()
                    .join("; ")
            )
        })
    }
    .await;
    let _ = std::fs::remove_file(&entry);
    let output = built?;
    let mut files = HashMap::new();
    let mut chunk_sources = HashMap::new();
    let mut sources = Vec::new();
    // Module ids are resolved paths, and a temporary directory can sit behind a symlink, as
    // macOS's `/var` does. Without this the bundle's own generated entry counts as a source
    // written during the build, and every render rebuilds.
    let extra_sources = std::mem::take(&mut *extra_sources.lock().unwrap());
    let work = canonical(&source.work).unwrap_or_else(|| source.work.clone());
    let root = canonical(&source.root).unwrap_or_else(|| source.root.clone());
    for asset in &output.assets {
        let name = asset.filename().to_string();
        if let rolldown_common::Output::Chunk(chunk) = asset {
            let mut per_chunk = Vec::new();
            for id in &chunk.module_ids {
                let raw = id.as_str().split(['?', '#']).next().unwrap_or("");
                let path = PathBuf::from(raw);
                if path.is_absolute() && !path.starts_with(&work) {
                    sources.push(path.clone());
                    let resolved = canonical(&path).unwrap_or(path);
                    if !in_node_modules(raw) && resolved.starts_with(&root) {
                        per_chunk.push(resolved.clone());
                    }
                    if let Some(extras) = extra_sources.get(&resolved) {
                        for extra in extras {
                            sources.push(extra.clone());
                            if !in_node_modules(&extra.to_string_lossy())
                                && extra.starts_with(&root)
                            {
                                per_chunk.push(extra.clone());
                            }
                        }
                    }
                }
            }
            per_chunk.sort();
            per_chunk.dedup();
            if !per_chunk.is_empty() {
                chunk_sources.insert(name.clone(), per_chunk);
            }
        }
        files.insert(
            name.clone(),
            served(asset.content_as_bytes().to_vec(), &name),
        );
    }
    for (name, body) in std::mem::take(&mut *assets.lock().unwrap()) {
        files.insert(name.clone(), served(body, &name));
    }
    Ok(Output {
        files,
        chunk_sources,
        sources,
    })
}

pub async fn build(source: &BenchSource) -> Result<Generation> {
    let started = SystemTime::now();
    let mut failed = BTreeMap::new();
    let output = match bundle(source, source, &failed).await {
        Ok(output) => output,
        Err(error) => {
            // Find the modules that fail on their own, then bundle the rest.
            let mut files: Vec<&String> = source.modules.iter().map(|(_, file)| file).collect();
            files.sort();
            files.dedup();
            for file in files {
                let alone = BenchSource {
                    modules: source
                        .modules
                        .iter()
                        .filter(|(_, module)| module == file)
                        .cloned()
                        .collect(),
                    ..source.clone()
                };
                if let Err(module_error) = bundle(source, &alone, &BTreeMap::new()).await {
                    failed.insert(file.clone(), format!("{module_error:#}"));
                }
            }
            if failed.is_empty() {
                return Err(error);
            }
            let mut output = bundle(source, source, &failed).await?;
            // A failed module's own file is watched, so fixing it rebuilds the bench.
            output.sources.extend(failed.keys().map(PathBuf::from));
            output
        }
    };
    let Output {
        mut files,
        chunk_sources,
        mut sources,
    } = output;
    files.insert(
        "specimen.html".into(),
        served(PAGE.as_bytes().to_vec(), "specimen.html"),
    );
    sources.sort();
    sources.dedup();
    // A generation that isolated failed modules must rebuild on the next non-reused render so
    // fixing a transitive dependency or creating a missing imported file recovers the warm bench.
    let mut changed_while_building = !failed.is_empty();
    let watched = sources
        .into_iter()
        .map(|path| {
            let (modified, size) = file_state(&path);
            changed_while_building |= modified.is_none_or(|modified| modified >= started);
            (path, modified, size)
        })
        .collect();
    Ok(Generation {
        files,
        chunk_sources,
        watched,
        changed_while_building,
    })
}

impl Generation {
    /// One digest of everything the bundle serves: the same sources give the same digest, so a
    /// caller can tell whether what it learned from an earlier run still describes this one.
    pub fn digest(&self) -> String {
        let mut files: Vec<_> = self.files.iter().collect();
        files.sort_by(|a, b| a.0.cmp(b.0));
        let mut listing = String::new();
        for (path, file) in files {
            listing.push_str(path);
            listing.push(' ');
            listing.push_str(&file.digest);
            listing.push('\n');
        }
        format!("sha256:{:x}", Sha256::digest(listing.as_bytes()))
    }

    /// Whether any bundled source changed since this generation's build began.
    pub fn stale(&self) -> bool {
        self.changed_while_building
            || self
                .watched
                .iter()
                .any(|(path, modified, size)| file_state(path) != (*modified, *size))
    }
}

#[cfg(test)]
mod tests {
    use super::{Assets, BenchSource, bundle, guard_top_level_throws, stylesheet};
    use serde_json::json;
    use std::collections::BTreeMap;

    #[test]
    fn guards_only_top_level_throws() {
        let source = "throw new Error('marker');\nexport const Kept = 1;\nfunction inner() { throw new Error('inner'); }\n";
        assert_eq!(
            guard_top_level_throws("module.ts", source).as_deref(),
            Some(
                ";(() => { throw new Error('marker'); })();\nexport const Kept = 1;\nfunction inner() { throw new Error('inner'); }\n"
            )
        );
        assert_eq!(
            guard_top_level_throws("module.ts", "export function f() { throw 1; }"),
            None
        );
        assert_eq!(
            guard_top_level_throws("module.ts", "export const value = 1;"),
            None
        );
    }

    #[test]
    fn keeps_line_breaks_and_awaits_meaningful() {
        let source = "const f = () => 1\nthrow await Promise.reject(new Error('x'))\nexport const g = () => { throw await 1; };\n";
        assert_eq!(
            guard_top_level_throws("module.ts", source).as_deref(),
            Some(
                "const f = () => 1\n;await (async () => { throw await Promise.reject(new Error('x')) })();\nexport const g = () => { throw await 1; };\n"
            )
        );
    }

    #[test]
    fn emits_percent_assets_without_url_escapes() {
        let root = std::env::temp_dir().join(format!("specimen-asset-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let assets = Assets::default();
        for file in ["100%.svg", "icon%20a.png"] {
            let path = root.join(file);
            std::fs::write(&path, b"asset").unwrap();
            let key = super::emit(&assets, &path).unwrap();
            assert!(!key.contains('%'), "{key}");
            assert!(assets.lock().unwrap().contains_key(&key));
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn inlines_imports_and_emits_referenced_assets() {
        let directory = std::env::temp_dir().join(format!("specimen-css-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(directory.join("nested")).unwrap();
        std::fs::write(
            directory.join("nested/base.css"),
            "a { background: url('dot.png'); }",
        )
        .unwrap();
        std::fs::write(directory.join("nested/dot.png"), b"png").unwrap();
        std::fs::write(
            directory.join("main.css"),
            "@import \"./nested/base.css\";\n@import url(https://fonts.example/x.css);\nb { mask: url(#m); }",
        )
        .unwrap();
        let assets: Assets = Assets::default();
        let mut seen = Vec::new();
        let css = stylesheet(&directory.join("main.css"), &assets, &mut seen).unwrap();
        assert!(seen.iter().any(|p| p.ends_with("main.css")));
        assert!(seen.iter().any(|p| p.ends_with("base.css")));
        assert!(seen.iter().any(|p| p.ends_with("dot.png")));
        let emitted: Vec<String> = assets.lock().unwrap().keys().cloned().collect();
        assert_eq!(emitted.len(), 1);
        assert!(emitted[0].starts_with("assets/dot-") && emitted[0].ends_with(".png"));
        assert_eq!(
            css,
            format!(
                "a {{ background: url(\"./{}\"); }}\n@import url(https://fonts.example/x.css);\nb {{ mask: url(#m); }}",
                emitted[0]
            )
        );
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn resolve_id_scopes_axe_min_per_importer_and_aria_query_to_jest_dom() {
        let base = std::env::temp_dir().join(format!("specimen-resolve-{}", uuid::Uuid::new_v4()));
        let specimen_dir = base.join("specimen");
        let runtime = specimen_dir.join("dist/browser/runtime.js");
        let consumer_dir = base.join("consumer");
        let work_dir = base.join("work");
        std::fs::create_dir_all(runtime.parent().unwrap()).unwrap();
        std::fs::create_dir_all(consumer_dir.join("src")).unwrap();

        // Specimen's own axe-core 4.14.0
        let spec_axe = specimen_dir.join("node_modules/axe-core");
        std::fs::create_dir_all(&spec_axe).unwrap();
        std::fs::write(
            spec_axe.join("package.json"),
            r#"{"name":"axe-core","main":"axe.js"}"#,
        )
        .unwrap();
        std::fs::write(
            spec_axe.join("axe.js"),
            "export default 'SPECIMEN_AXE_FULL';",
        )
        .unwrap();
        std::fs::write(
            spec_axe.join("axe.min.js"),
            "export default 'SPECIMEN_AXE_MIN';",
        )
        .unwrap();

        // Consumer's own axe-core 4.9.0 (plus a subpath that must not be rewritten)
        let cons_axe = consumer_dir.join("node_modules/axe-core");
        std::fs::create_dir_all(cons_axe.join("locales")).unwrap();
        std::fs::write(
            cons_axe.join("package.json"),
            r#"{"name":"axe-core","main":"axe.js"}"#,
        )
        .unwrap();
        std::fs::write(
            cons_axe.join("axe.js"),
            "export default 'CONSUMER_AXE_FULL';",
        )
        .unwrap();
        std::fs::write(
            cons_axe.join("axe.min.js"),
            "export default 'CONSUMER_AXE_MIN';",
        )
        .unwrap();
        std::fs::write(
            cons_axe.join("locales/fr.js"),
            "export default 'CONSUMER_AXE_SUBPATH';",
        )
        .unwrap();

        // Consumer's own aria-query 5.3.2 (with doc-pageheader)
        let cons_aria = consumer_dir.join("node_modules/aria-query");
        std::fs::create_dir_all(&cons_aria).unwrap();
        std::fs::write(
            cons_aria.join("package.json"),
            r#"{"name":"aria-query","version":"5.3.2","main":"index.js"}"#,
        )
        .unwrap();
        std::fs::write(
            cons_aria.join("index.js"),
            "export const tag = 'CONSUMER_ARIA_532';",
        )
        .unwrap();

        // Testing Library dom (5.3.0) and jest-dom (5.3.2 -> should redirect to dom's 5.3.0)
        let dom_pkg = consumer_dir.join("node_modules/@testing-library/dom");
        let dom_aria = dom_pkg.join("node_modules/aria-query");
        std::fs::create_dir_all(&dom_aria).unwrap();
        std::fs::write(
            dom_pkg.join("package.json"),
            r#"{"name":"@testing-library/dom","main":"index.js"}"#,
        )
        .unwrap();
        std::fs::write(
            dom_pkg.join("index.js"),
            "import { tag } from 'aria-query'; export const domTag = tag;",
        )
        .unwrap();
        std::fs::write(
            dom_aria.join("package.json"),
            r#"{"name":"aria-query","version":"5.3.0","main":"index.js"}"#,
        )
        .unwrap();
        std::fs::write(
            dom_aria.join("index.js"),
            "export const tag = 'DOM_ARIA_530';",
        )
        .unwrap();

        let jest_pkg = consumer_dir.join("node_modules/@testing-library/jest-dom");
        let jest_aria = jest_pkg.join("node_modules/aria-query");
        std::fs::create_dir_all(&jest_aria).unwrap();
        std::fs::write(
            jest_pkg.join("package.json"),
            r#"{"name":"@testing-library/jest-dom","main":"index.js","dependencies":{"aria-query":"^5.0.0"}}"#,
        )
        .unwrap();
        std::fs::write(
            jest_pkg.join("index.js"),
            "import { tag } from 'aria-query'; export const jestTag = tag;",
        )
        .unwrap();
        std::fs::write(
            jest_aria.join("package.json"),
            r#"{"name":"aria-query","version":"5.3.2","main":"index.js"}"#,
        )
        .unwrap();
        std::fs::write(
            jest_aria.join("index.js"),
            "export const tag = 'JEST_ARIA_532_DUP';",
        )
        .unwrap();

        std::fs::write(
            &runtime,
            "import axe from 'axe-core';\nexport function installRuntime() { globalThis.__specAxe = axe; }\nexport async function installPage() {}\n",
        )
        .unwrap();
        let story = consumer_dir.join("src/example.stories.js");
        std::fs::write(
            &story,
            "import consAxe from 'axe-core';\nimport axeFr from 'axe-core/locales/fr.js';\nimport { tag as consAria } from 'aria-query';\nimport { domTag } from '@testing-library/dom';\nimport { jestTag } from '@testing-library/jest-dom';\nexport const report = [consAxe, axeFr, consAria, domTag, jestTag];\n",
        )
        .unwrap();

        let source = BenchSource {
            root: consumer_dir.clone(),
            runtime: runtime.display().to_string(),
            modules: vec![("s".into(), story.display().to_string())],
            entries: json!([]),
            defaults: json!({}),
            work: work_dir.clone(),
        };
        let collect_js = |output: &super::Output| -> String {
            output
                .files
                .iter()
                .filter(|(name, _)| name.ends_with(".js"))
                .map(|(_, file)| String::from_utf8_lossy(&file.body))
                .collect::<Vec<_>>()
                .join("\n")
        };

        let all_js = collect_js(&bundle(&source, &source, &BTreeMap::new()).await.unwrap());
        // Specimen runtime got its own axe.min.js; consumer story kept its own axe.min.js and subpath.
        assert!(
            all_js.contains("SPECIMEN_AXE_MIN"),
            "missing specimen axe.min.js"
        );
        assert!(
            all_js.contains("CONSUMER_AXE_MIN"),
            "consumer axe-core was hijacked by specimen"
        );
        assert!(
            all_js.contains("CONSUMER_AXE_SUBPATH"),
            "axe-core subpath was rewritten"
        );
        assert!(!all_js.contains("SPECIMEN_AXE_FULL"));
        assert!(!all_js.contains("CONSUMER_AXE_FULL"));
        // jest-dom's duplicate aria-query was redirected to dom's 5.3.0, while consumer kept 5.3.2.
        assert!(
            all_js.contains("DOM_ARIA_530"),
            "missing dom aria-query 5.3.0"
        );
        assert!(
            all_js.contains("CONSUMER_ARIA_532"),
            "consumer aria-query 5.3.2 was overridden"
        );
        assert!(
            !all_js.contains("JEST_ARIA_532_DUP"),
            "jest-dom duplicate aria-query was still bundled"
        );

        // When jest-dom requires a higher minimum (^5.3.2), do not downgrade it to dom's 5.3.0.
        std::fs::write(
            jest_pkg.join("package.json"),
            r#"{"name":"@testing-library/jest-dom","main":"index.js","dependencies":{"aria-query":"^5.3.2"}}"#,
        )
        .unwrap();
        let raised_js = collect_js(&bundle(&source, &source, &BTreeMap::new()).await.unwrap());
        assert!(
            raised_js.contains("JEST_ARIA_532_DUP"),
            "jest-dom should keep its 5.3.2 copy when its declared minimum exceeds dom's 5.3.0"
        );

        // 0.x versions must never be deduplicated across minors/patches.
        std::fs::write(
            dom_aria.join("package.json"),
            r#"{"name":"aria-query","version":"0.5.0","main":"index.js"}"#,
        )
        .unwrap();
        std::fs::write(
            jest_aria.join("package.json"),
            r#"{"name":"aria-query","version":"0.5.2","main":"index.js"}"#,
        )
        .unwrap();
        std::fs::write(
            jest_pkg.join("package.json"),
            r#"{"name":"@testing-library/jest-dom","main":"index.js","dependencies":{"aria-query":"^0.5.0"}}"#,
        )
        .unwrap();
        let zero_js = collect_js(&bundle(&source, &source, &BTreeMap::new()).await.unwrap());
        assert!(
            zero_js.contains("JEST_ARIA_532_DUP"),
            "0.x aria-query copies must not be deduplicated"
        );

        std::fs::remove_dir_all(base).unwrap();
    }

    #[tokio::test]
    async fn prerelease_aria_query_is_not_deduplicated() {
        let base = std::env::temp_dir().join(format!("specimen-pre-{}", uuid::Uuid::new_v4()));
        let specimen_dir = base.join("specimen");
        let runtime = specimen_dir.join("dist/browser/runtime.js");
        let consumer_dir = base.join("consumer");
        let work_dir = base.join("work");
        std::fs::create_dir_all(runtime.parent().unwrap()).unwrap();
        std::fs::create_dir_all(consumer_dir.join("src")).unwrap();

        let dom_pkg = consumer_dir.join("node_modules/@testing-library/dom");
        let dom_aria = dom_pkg.join("node_modules/aria-query");
        std::fs::create_dir_all(&dom_aria).unwrap();
        std::fs::write(
            dom_pkg.join("package.json"),
            r#"{"name":"@testing-library/dom","main":"index.js"}"#,
        )
        .unwrap();
        std::fs::write(
            dom_pkg.join("index.js"),
            "import { tag } from 'aria-query'; export const domTag = tag;",
        )
        .unwrap();
        std::fs::write(
            dom_aria.join("package.json"),
            r#"{"name":"aria-query","version":"5.3.0-alpha.1","main":"index.js"}"#,
        )
        .unwrap();
        std::fs::write(
            dom_aria.join("index.js"),
            "export const tag = 'DOM_PRERELEASE';",
        )
        .unwrap();

        let jest_pkg = consumer_dir.join("node_modules/@testing-library/jest-dom");
        let jest_aria = jest_pkg.join("node_modules/aria-query");
        std::fs::create_dir_all(&jest_aria).unwrap();
        std::fs::write(
            jest_pkg.join("package.json"),
            r#"{"name":"@testing-library/jest-dom","main":"index.js","dependencies":{"aria-query":"^5.0.0"}}"#,
        )
        .unwrap();
        std::fs::write(
            jest_pkg.join("index.js"),
            "import { tag } from 'aria-query'; export const jestTag = tag;",
        )
        .unwrap();
        std::fs::write(
            jest_aria.join("package.json"),
            r#"{"name":"aria-query","version":"5.3.2","main":"index.js"}"#,
        )
        .unwrap();
        std::fs::write(
            jest_aria.join("index.js"),
            "export const tag = 'JEST_STABLE_532';",
        )
        .unwrap();

        std::fs::write(
            &runtime,
            "export function installRuntime(loaders) { globalThis.__loaders = loaders; }\nexport async function installPage() {}\n",
        )
        .unwrap();
        let story = consumer_dir.join("src/example.stories.js");
        std::fs::write(
            &story,
            "import { domTag } from '@testing-library/dom';\nimport { jestTag } from '@testing-library/jest-dom';\nexport const report = [domTag, jestTag];\n",
        )
        .unwrap();

        let source = BenchSource {
            root: consumer_dir.clone(),
            runtime: runtime.display().to_string(),
            modules: vec![("s".into(), story.display().to_string())],
            entries: json!([]),
            defaults: json!({}),
            work: work_dir,
        };
        let all_js: String = bundle(&source, &source, &BTreeMap::new())
            .await
            .unwrap()
            .files
            .iter()
            .filter(|(name, _)| name.ends_with(".js"))
            .map(|(_, file)| String::from_utf8_lossy(&file.body))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            all_js.contains("JEST_STABLE_532"),
            "prerelease dom aria-query must not replace jest-dom's stable copy"
        );
        std::fs::remove_dir_all(base).unwrap();
    }
}
