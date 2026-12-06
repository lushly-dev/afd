//! The site's tests: what each lane serves, under which policy, and that no path or link leaves the site or crosses a
//! frame's path (P6-D4, P5-A2, P7-A3).
use super::*;

const PAGE: &str = "<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; frame-src 'none'; object-src 'none'; base-uri 'none'\"><title>Loam</title>";

fn site() -> (tempfile::TempDir, PathBuf) {
    let data = crate::test_dir();
    let root = data.path().join("site");
    std::fs::create_dir_all(root.join("sandbox")).unwrap();
    std::fs::create_dir_all(root.join("assets")).unwrap();
    std::fs::write(root.join("index.html"), PAGE).unwrap();
    std::fs::write(root.join("assets/index-1.js"), "1").unwrap();
    std::fs::write(root.join("sandbox/proxy.html"), "<p>proxy</p>").unwrap();
    std::fs::write(
        data.path().join("mounts.json"),
        "{\"mounts\":[{\"bearer\":\"secret\"}]}",
    )
    .unwrap();
    let root = root.canonicalize().unwrap();
    (data, root)
}

fn get(site: &Site, sandbox: bool, path: &str, accept: &str) -> Response<Cow<'static, [u8]>> {
    let request = Request::builder()
        .uri(format!("loam://localhost{path}"))
        .header("accept", accept)
        .body(Vec::new())
        .unwrap();
    serve(site, sandbox, &request)
}

#[test]
fn p6_d4_no_path_reaches_mounts_json() {
    let (_data, root) = site();
    let site = Site::Directory(root);
    for path in [
        "/../mounts.json",
        "/%2e%2e/mounts.json",
        "/%2E%2E/mounts.json",
        "/%2e%2e%2fmounts.json",
        "/..%2fmounts.json",
        "/%2e%2e%5cmounts.json",
        "/..%5cmounts.json",
        "/assets/%2e%2e/%2e%2e/mounts.json",
        "/%252e%252e/mounts.json",
        "/C:%5cmounts.json",
    ] {
        let response = get(&site, false, path, "text/html");
        let body = response.body();
        assert!(
            !String::from_utf8_lossy(body).contains("secret"),
            "{path} reached mounts.json"
        );
        assert!(
            response.status() == 404 || body.as_ref() == PAGE.as_bytes(),
            "{path}"
        );
    }
}

#[cfg(unix)]
#[test]
fn p6_d4_a_symbolic_link_does_not_leave_the_site() {
    let (data, root) = site();
    std::os::unix::fs::symlink(data.path().join("mounts.json"), root.join("innocent.json"))
        .unwrap();
    std::os::unix::fs::symlink(data.path(), root.join("up")).unwrap();
    let site = Site::Directory(root);
    assert_eq!(get(&site, false, "/innocent.json", "*/*").status(), 404);
    assert_eq!(get(&site, false, "/up/mounts.json", "*/*").status(), 404);
}

#[cfg(windows)]
#[test]
fn p6_d4_a_symbolic_link_does_not_leave_the_site() {
    let (data, root) = site();
    // Creating a link needs Developer Mode or the privilege; without either the case cannot be built here.
    if std::os::windows::fs::symlink_file(
        data.path().join("mounts.json"),
        root.join("innocent.json"),
    )
    .is_err()
    {
        eprintln!("skipped: this account cannot create a symbolic link");
        return;
    }
    let site = Site::Directory(root);
    assert_eq!(get(&site, false, "/innocent.json", "*/*").status(), 404);
}

/// A renderer frame beside the proxy, for links that cross a frame's path inside the sandbox.
fn crossing_site() -> (tempfile::TempDir, PathBuf) {
    let (data, root) = site();
    std::fs::create_dir_all(root.join("sandbox/renderer")).unwrap();
    std::fs::write(root.join("sandbox/renderer/index.html"), "<p>renderer</p>").unwrap();
    (data, root)
}

#[cfg(unix)]
#[test]
fn p7_a3_a_symbolic_link_does_not_cross_a_frames_path() {
    let (_data, root) = crossing_site();
    std::os::unix::fs::symlink(
        root.join("sandbox/proxy.html"),
        root.join("sandbox/renderer/inside.html"),
    )
    .unwrap();
    std::os::unix::fs::symlink(
        root.join("sandbox/renderer/index.html"),
        root.join("sandbox/outside.html"),
    )
    .unwrap();
    let site = Site::Directory(root);
    assert_eq!(
        get(&site, true, "/sandbox/renderer/index.html", "*/*").status(),
        200
    );
    assert_eq!(
        get(&site, true, "/sandbox/renderer/inside.html", "*/*").status(),
        404
    );
    assert_eq!(
        get(&site, true, "/sandbox/outside.html", "*/*").status(),
        404
    );
}

#[cfg(windows)]
#[test]
fn p7_a3_a_symbolic_link_does_not_cross_a_frames_path() {
    let (_data, root) = crossing_site();
    // Creating a link needs Developer Mode or the privilege; without either the case cannot be built here.
    if std::os::windows::fs::symlink_file(
        root.join("sandbox/proxy.html"),
        root.join("sandbox/renderer/inside.html"),
    )
    .is_err()
    {
        eprintln!("skipped: this account cannot create a symbolic link");
        return;
    }
    std::os::windows::fs::symlink_file(
        root.join("sandbox/renderer/index.html"),
        root.join("sandbox/outside.html"),
    )
    .unwrap();
    let site = Site::Directory(root);
    assert_eq!(
        get(&site, true, "/sandbox/renderer/index.html", "*/*").status(),
        200
    );
    assert_eq!(
        get(&site, true, "/sandbox/renderer/inside.html", "*/*").status(),
        404
    );
    assert_eq!(
        get(&site, true, "/sandbox/outside.html", "*/*").status(),
        404
    );
}

#[test]
fn the_shell_page_carries_its_meta_policy_and_frame_ancestors_none() {
    let (_data, root) = site();
    let site = Site::Directory(root);
    let response = get(&site, false, "/", "text/html");
    assert_eq!(response.status(), 200);
    assert_eq!(
        response.headers()["content-security-policy"],
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; frame-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
    );
    // D74: a deep link is the shell; a missing file asked for as a script is not.
    assert_eq!(
        get(&site, false, "/personal/hello", "text/html")
            .body()
            .as_ref(),
        PAGE.as_bytes()
    );
    assert_eq!(get(&site, false, "/assets/missing.js", "*/*").status(), 404);
    assert_eq!(
        get(&site, false, "/assets/index-1.js", "*/*").headers()["content-security-policy"],
        INERT_POLICY
    );
}

#[test]
fn the_sandbox_serves_only_its_directory_framed_by_the_shell() {
    let (_data, root) = site();
    let site = Site::Directory(root);
    let proxy = get(&site, true, "/sandbox/proxy.html", "text/html");
    assert_eq!(proxy.status(), 200);
    assert_eq!(
        proxy.headers()["content-security-policy"],
        format!("connect-src 'none'; frame-ancestors {}", shell_origin())
    );
    for path in [
        "/",
        "/index.html",
        "/assets/index-1.js",
        "/sandbox/../index.html",
        "/sandbox/%2e%2e/index.html",
    ] {
        assert_eq!(get(&site, true, path, "text/html").status(), 404, "{path}");
    }
}

#[test]
fn p5_a2_the_copilot_frame_carries_its_path_scoped_policy() {
    let (_data, root) = site();
    std::fs::create_dir_all(root.join("sandbox/copilot")).unwrap();
    std::fs::write(
        root.join("sandbox/copilot/index.html"),
        "<script src=\"bootstrap.js\"></script>",
    )
    .unwrap();
    std::fs::write(root.join("sandbox/copilot/bootstrap.js"), "0").unwrap();
    std::fs::write(root.join("sandbox/copilot-other.html"), "<p>other</p>").unwrap();
    let site = Site::Directory(root);
    let expected = format!(
        "default-src 'none'; script-src {}/sandbox/copilot/; worker-src blob:; connect-src 'none'; frame-ancestors {}",
        sandbox_origin(),
        shell_origin()
    );
    assert_eq!(copilot_policy(), expected);
    assert!(!expected.contains("'self'"));
    for (path, kind) in [
        ("/sandbox/copilot/index.html", "text/html; charset=utf-8"),
        (
            "/sandbox/copilot/bootstrap.js",
            "text/javascript; charset=utf-8",
        ),
    ] {
        let response = get(&site, true, path, "*/*");
        assert_eq!(response.status(), 200, "{path}");
        assert_eq!(
            response.headers()["content-security-policy"],
            expected,
            "{path}"
        );
        assert_eq!(response.headers()["content-type"], kind, "{path}");
        assert_eq!(response.headers()["x-content-type-options"], "nosniff");
        assert_eq!(response.headers()["referrer-policy"], "no-referrer");
    }
    // Only the copilot's own directory: a neighbour sharing its prefix keeps the proxy's policy, and the
    // shell's protocol serves no copilot policy.
    assert_eq!(
        get(&site, true, "/sandbox/copilot-other.html", "*/*").headers()["content-security-policy"],
        format!("connect-src 'none'; frame-ancestors {}", shell_origin())
    );
    assert_eq!(
        get(&site, false, "/sandbox/copilot/bootstrap.js", "*/*").headers()["content-security-policy"],
        INERT_POLICY
    );
}

#[test]
fn p7_a3_the_renderer_frame_carries_its_path_scoped_policy() {
    let (_data, root) = site();
    std::fs::create_dir_all(root.join("sandbox/renderer")).unwrap();
    std::fs::write(
        root.join("sandbox/renderer/index.html"),
        "<script src=\"bootstrap.js\"></script><script src=\"kit.js\"></script>",
    )
    .unwrap();
    std::fs::write(root.join("sandbox/renderer/bootstrap.js"), "0").unwrap();
    std::fs::write(root.join("sandbox/renderer/kit.js"), "0").unwrap();
    std::fs::write(root.join("sandbox/renderer-other.html"), "<p>other</p>").unwrap();
    let site = Site::Directory(root);
    let expected = format!(
        "default-src 'none'; script-src {}/sandbox/renderer/; worker-src blob:; connect-src 'none'; img-src data:; font-src data:; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors {}",
        sandbox_origin(),
        shell_origin()
    );
    assert_eq!(renderer_policy(), expected);
    assert!(!expected.contains("'self'"));
    assert!(!expected.contains("style-src"));
    for (path, kind) in [
        ("/sandbox/renderer/index.html", "text/html; charset=utf-8"),
        (
            "/sandbox/renderer/bootstrap.js",
            "text/javascript; charset=utf-8",
        ),
        ("/sandbox/renderer/kit.js", "text/javascript; charset=utf-8"),
    ] {
        let response = get(&site, true, path, "*/*");
        assert_eq!(response.status(), 200, "{path}");
        assert_eq!(
            response.headers()["content-security-policy"],
            expected,
            "{path}"
        );
        assert_eq!(response.headers()["content-type"], kind, "{path}");
        assert_eq!(response.headers()["x-content-type-options"], "nosniff");
        assert_eq!(response.headers()["referrer-policy"], "no-referrer");
    }
    // Only the renderer's own directory: a neighbour sharing its prefix keeps the proxy's policy, and the
    // shell's protocol serves no renderer policy.
    assert_eq!(
        get(&site, true, "/sandbox/renderer-other.html", "*/*").headers()["content-security-policy"],
        format!("connect-src 'none'; frame-ancestors {}", shell_origin())
    );
    assert_eq!(
        get(&site, false, "/sandbox/renderer/bootstrap.js", "*/*").headers()["content-security-policy"],
        INERT_POLICY
    );
}

#[test]
fn a_page_whose_policy_a_header_would_contradict_is_refused() {
    assert!(meta_policy(PAGE).is_some());
    for page in [
        "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'; frame-ancestors *\">",
        "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src &apos;self&apos;\">",
        "<p>no policy</p>",
        "<meta http-equiv=\"Content-Security-Policy\" content=\"a\"><meta http-equiv=\"Content-Security-Policy\" content=\"b\">",
    ] {
        assert!(meta_policy(page).is_none(), "{page}");
    }
}

#[test]
fn desktop_csp_ceiling_accepts_canonical_shapes_and_refuses_widening() {
    let with_sandbox = format!(
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; frame-src {}; object-src 'none'; base-uri 'none'",
        sandbox_origin()
    );
    assert_eq!(
        desktop_shell_policy(&with_sandbox),
        Some(format!("{with_sandbox}; frame-ancestors 'none'"))
    );
    // The `build.rs` no-shell placeholder stays accepted and emits `frame-ancestors 'none'`.
    assert_eq!(
        desktop_shell_policy("default-src 'none'"),
        Some("default-src 'none'; frame-ancestors 'none'".to_owned())
    );

    let wrong_platform_sandbox = if cfg!(windows) {
        "loam-sandbox://localhost"
    } else {
        "http://loam-sandbox.localhost"
    };
    let widened_cases = [
        // Widened script-src
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; frame-src 'none'; object-src 'none'; base-uri 'none'".to_owned(),
        "default-src 'self'; script-src 'self' 'unsafe-eval'; style-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; frame-src 'none'; object-src 'none'; base-uri 'none'".to_owned(),
        // Widened connect-src
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost https://evil.example; frame-src 'none'; object-src 'none'; base-uri 'none'".to_owned(),
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src *; frame-src 'none'; object-src 'none'; base-uri 'none'".to_owned(),
        // Widened frame-src or wrong platform sandbox origin
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; frame-src https://evil.example; object-src 'none'; base-uri 'none'".to_owned(),
        format!(
            "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; frame-src {wrong_platform_sandbox}; object-src 'none'; base-uri 'none'"
        ),
        // Missing required directive (`object-src` or `base-uri` or `script-src`)
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; frame-src 'none'; base-uri 'none'".to_owned(),
        "default-src 'self'; connect-src 'self' ipc: http://ipc.localhost".to_owned(),
        // Unknown extra directive, duplicate directive, or comma-separated multi-policy injection
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; frame-src 'none'; object-src 'none'; base-uri 'none'; worker-src *".to_owned(),
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; frame-src 'none'; frame-src *; object-src 'none'; base-uri 'none'".to_owned(),
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; frame-src 'none'; object-src 'none'; base-uri 'none', script-src 'unsafe-inline'".to_owned(),
    ];
    for meta in &widened_cases {
        assert_eq!(desktop_shell_policy(meta), None, "{meta}");
    }

    // End-to-end through `serve`: tampered, commented-out, or attribute-spoofed pages are refused with 404.
    let valid_csp = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; frame-src 'none'; object-src 'none'; base-uri 'none'";
    let tampered_pages = [
        // Widened real `<meta>`
        "<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; frame-src 'none'; object-src 'none'; base-uri 'none'\"><title>Loam</title>".to_owned(),
        // Commented-out `<meta>` only (no active CSP element)
        format!(
            "<!doctype html><!-- <meta http-equiv=\"Content-Security-Policy\" content=\"{valid_csp}\"> --><title>Loam</title>"
        ),
        // Commented-out valid `<meta>` paired with widened active `<meta>`
        format!(
            "<!doctype html><!-- <meta http-equiv=\"Content-Security-Policy\" content=\"{valid_csp}\"> --><meta http-equiv=\"Content-Security-Policy\" content=\"default-src *\"><title>Loam</title>"
        ),
        // `data-content` spoofing before a widened `content` attribute
        format!(
            "<!doctype html><meta http-equiv=\"Content-Security-Policy\" data-content=\"{valid_csp}\" content=\"default-src *\"><title>Loam</title>"
        ),
        // `data-content` with no real `content` attribute
        format!(
            "<!doctype html><meta http-equiv=\"Content-Security-Policy\" data-content=\"{valid_csp}\"><title>Loam</title>"
        ),
        // `<meta>` smuggled inside `<script>` text only
        format!(
            "<!doctype html><script>const x = '<meta http-equiv=\"Content-Security-Policy\" content=\"{valid_csp}\">';</script><title>Loam</title>"
        ),
        // `<meta>` smuggled inside `<title>` RCDATA
        format!(
            "<!doctype html><title><meta http-equiv=\"Content-Security-Policy\" content=\"{valid_csp}\"></title>"
        ),
        // `<meta>` smuggled inside another element's quoted attribute (including hyphenated custom elements)
        format!(
            "<!doctype html><html data-x='<meta http-equiv=\"Content-Security-Policy\" content=\"{valid_csp}\">'><head></head><body></body></html>"
        ),
        format!(
            "<!doctype html><x-custom data-x='<meta http-equiv=\"Content-Security-Policy\" content=\"{valid_csp}\">'></x-custom>"
        ),
        // `<meta>` placed after `</head>` / inside `<body>`, or after an element/text that implicitly closes `<head>`
        format!(
            "<!doctype html><html><head><title>Loam</title></head><body><meta http-equiv=\"Content-Security-Policy\" content=\"{valid_csp}\"></body></html>"
        ),
        format!(
            "<!doctype html><p>body</p><meta http-equiv=\"Content-Security-Policy\" content=\"{valid_csp}\">"
        ),
        format!(
            "<!doctype html>text<meta http-equiv=\"Content-Security-Policy\" content=\"{valid_csp}\">"
        ),
        // `<meta>` inside single or nested `<template>` in `<head>` (inert in browsers, refused fail-closed)
        format!(
            "<!doctype html><html><head><template><meta http-equiv=\"Content-Security-Policy\" content=\"{valid_csp}\"></template></head></html>"
        ),
        format!(
            "<!doctype html><html><head><template><template></template><meta http-equiv=\"Content-Security-Policy\" content=\"{valid_csp}\"></template></head></html>"
        ),
        // Comma-separated multi-policy injection through `serve`
        format!(
            "<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"{valid_csp}, script-src 'unsafe-inline'\"><title>Loam</title>"
        ),
    ];
    for html in &tampered_pages {
        let (_data, root) = site();
        std::fs::write(root.join("index.html"), html).unwrap();
        let tampered = Site::Directory(root);
        let response = get(&tampered, false, "/", "text/html");
        assert_eq!(response.status(), 404, "{html}");
        assert_eq!(
            response.headers()["content-security-policy"],
            INERT_POLICY,
            "{html}"
        );
    }
}

#[test]
fn only_get_and_head_are_served() {
    let (_data, root) = site();
    let site = Site::Directory(root);
    let request = Request::builder()
        .method("POST")
        .uri("loam://localhost/")
        .body(Vec::new())
        .unwrap();
    assert_eq!(serve(&site, false, &request).status(), 404);
}

fn bundled_lookup() -> Lookup {
    Box::new(|path| match path {
        "index.html" => Some(PAGE.as_bytes().to_vec()),
        "404.html" => Some(
            PAGE.replace("<title>Loam</title>", "<title>Loam 404</title>")
                .into_bytes(),
        ),
        "assets/app.js" => Some(b"console.log('signed-shell');".to_vec()),
        "sandbox/proxy.html" => Some(b"<p>signed-proxy</p>".to_vec()),
        "sandbox/copilot/index.html" => Some(b"<script src=\"boot.js\"></script>".to_vec()),
        // The bundled empty dist holds an empty deployment.json; managed mode must NEVER serve it.
        "deployment.json" => Some(b"{\"apps\":[],\"from\":\"bundled\"}".to_vec()),
        _ => None,
    })
}

#[test]
fn p5_s9_6_managed_mode_ignores_planted_shell_files_and_serves_deployment_and_apps_from_disk() {
    let data = crate::test_dir();
    let site_dir = data.path().join("site");
    std::fs::create_dir_all(site_dir.join("assets")).unwrap();
    std::fs::create_dir_all(site_dir.join("sandbox/copilot")).unwrap();
    std::fs::create_dir_all(site_dir.join("apps/mail/dist")).unwrap();
    // Plant tampered shell files on disk in `<app data>/site/`.
    std::fs::write(site_dir.join("index.html"), b"<!doctype html>PLANTED-INDEX").unwrap();
    std::fs::write(site_dir.join("404.html"), b"<!doctype html>PLANTED-404").unwrap();
    std::fs::write(site_dir.join("assets/app.js"), b"alert('planted')").unwrap();
    std::fs::write(site_dir.join("assets/planted-only.js"), b"alert('extra')").unwrap();
    std::fs::write(site_dir.join("sandbox/proxy.html"), b"<p>planted-proxy</p>").unwrap();
    std::fs::write(
        site_dir.join("sandbox/copilot/index.html"),
        b"<script>planted()</script>",
    )
    .unwrap();
    std::fs::write(site_dir.join(".loam-shell-build"), b"sha256-test\n").unwrap();
    std::fs::write(site_dir.join(".loam-generation"), b"sha256-gen\n").unwrap();
    // Real managed artifacts on disk.
    std::fs::write(
        site_dir.join("deployment.json"),
        b"{\"apps\":[{\"instance\":\"mail\"}],\"from\":\"disk\"}",
    )
    .unwrap();
    std::fs::write(
        site_dir.join("apps/mail/dist/native.js"),
        b"export const app = 'mail';",
    )
    .unwrap();
    std::fs::write(data.path().join("mounts.json"), b"{\"secret\":true}").unwrap();

    let managed = Site::managed(&site_dir, bundled_lookup(), "'none'").unwrap();

    // Signed shell files come strictly from EmbeddedAssets, never from disk.
    let index = get(&managed, false, "/", "text/html");
    assert_eq!(index.status(), 200);
    assert_eq!(index.body().as_ref(), PAGE.as_bytes());
    assert!(!String::from_utf8_lossy(index.body()).contains("PLANTED"));

    let deep = get(&managed, false, "/personal/mail", "text/html");
    assert_eq!(deep.status(), 200);
    assert_eq!(deep.body().as_ref(), PAGE.as_bytes());

    let page_404 = get(&managed, false, "/404.html", "text/html");
    assert_eq!(page_404.status(), 200);
    assert!(String::from_utf8_lossy(page_404.body()).contains("Loam 404"));
    assert!(!String::from_utf8_lossy(page_404.body()).contains("PLANTED"));

    let asset = get(&managed, false, "/assets/app.js", "*/*");
    assert_eq!(asset.status(), 200);
    assert_eq!(asset.body().as_ref(), b"console.log('signed-shell');");
    assert_eq!(asset.headers()["content-security-policy"], INERT_POLICY);
    assert_eq!(
        get(&managed, false, "/assets/planted-only.js", "*/*").status(),
        404
    );

    let proxy = get(&managed, true, "/sandbox/proxy.html", "text/html");
    assert_eq!(proxy.status(), 200);
    assert_eq!(proxy.body().as_ref(), b"<p>signed-proxy</p>");

    let copilot = get(&managed, true, "/sandbox/copilot/index.html", "text/html");
    assert_eq!(copilot.status(), 200);
    assert_eq!(
        copilot.body().as_ref(),
        b"<script src=\"boot.js\"></script>"
    );
    assert_eq!(
        copilot.headers()["content-security-policy"],
        copilot_policy()
    );

    // `deployment.json` and `apps/*` come strictly from disk (never bundled's empty deployment.json).
    let deployment = get(&managed, false, "/deployment.json", "application/json");
    assert_eq!(deployment.status(), 200);
    assert_eq!(
        deployment.body().as_ref(),
        b"{\"apps\":[{\"instance\":\"mail\"}],\"from\":\"disk\"}"
    );
    assert_eq!(
        deployment.headers()["content-security-policy"],
        INERT_POLICY
    );

    let app_js = get(&managed, false, "/apps/mail/dist/native.js", "*/*");
    assert_eq!(app_js.status(), 200);
    assert_eq!(app_js.body().as_ref(), b"export const app = 'mail';");
    assert_eq!(app_js.headers()["content-security-policy"], INERT_POLICY);

    // Metadata markers and traversal paths are refused.
    assert_eq!(
        get(&managed, false, "/.loam-shell-build", "*/*").status(),
        404
    );
    assert_eq!(
        get(&managed, false, "/.loam-generation", "*/*").status(),
        404
    );
    assert_eq!(
        get(&managed, false, "/apps/mail/../../mounts.json", "*/*").status(),
        404
    );

    // Symlinks inside `apps/` cannot escape to `mounts.json` or `deployment.json`.
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(
            data.path().join("mounts.json"),
            site_dir.join("apps/mail/escape.json"),
        )
        .unwrap();
        std::os::unix::fs::symlink(
            site_dir.join("deployment.json"),
            site_dir.join("apps/mail/deploy-link.json"),
        )
        .unwrap();
        assert_eq!(
            get(&managed, false, "/apps/mail/escape.json", "*/*").status(),
            404
        );
        assert_eq!(
            get(&managed, false, "/apps/mail/deploy-link.json", "*/*").status(),
            404
        );
    }
}

#[test]
fn p5_s9_6_managed_mode_rewrites_frame_src_in_memory_and_enforces_csp_ceiling() {
    let data = crate::test_dir();
    let site_dir = data.path().join("site");
    std::fs::create_dir_all(&site_dir).unwrap();

    // Invalid frame-src values are refused at construction and rewrite time.
    for bad in [
        "https://evil.example",
        "*",
        "'self'",
        "loam://localhost",
        if cfg!(windows) {
            "loam-sandbox://localhost"
        } else {
            "http://loam-sandbox.localhost"
        },
    ] {
        assert!(
            Site::managed(&site_dir, bundled_lookup(), bad).is_none(),
            "{bad}"
        );
        assert!(rewrite_frame_src(PAGE, bad).is_none(), "{bad}");
    }

    // Rewriting to `sandbox_origin()` updates BOTH the `<meta>` tag in memory and the HTTP header.
    let managed = Site::managed(&site_dir, bundled_lookup(), sandbox_origin()).unwrap();
    let expected_meta = format!(
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; frame-src {}; object-src 'none'; base-uri 'none'",
        sandbox_origin()
    );
    let expected_header = format!("{expected_meta}; frame-ancestors 'none'");

    for path in ["/", "/index.html", "/404.html", "/personal/deep-route"] {
        let response = get(&managed, false, path, "text/html");
        assert_eq!(response.status(), 200, "{path}");
        assert_eq!(
            response.headers()["content-security-policy"],
            expected_header,
            "{path}"
        );
        let html = std::str::from_utf8(response.body()).unwrap();
        assert_eq!(meta_policy(html), Some(expected_meta.as_str()), "{path}");
    }

    // HEAD returns the same rewritten CSP header with an empty body.
    let head_req = Request::builder()
        .method("HEAD")
        .uri("loam://localhost/")
        .header("accept", "text/html")
        .body(Vec::new())
        .unwrap();
    let head_resp = serve(&managed, false, &head_req);
    assert_eq!(head_resp.status(), 200);
    assert_eq!(
        head_resp.headers()["content-security-policy"],
        expected_header
    );
    assert!(head_resp.body().is_empty());

    // Switching back to `'none'` narrows `frame-src` even if the source HTML held `sandbox_origin()`.
    let with_sandbox_html = PAGE.replace(
        "frame-src 'none'",
        &format!("frame-src {}", sandbox_origin()),
    );
    let narrowed = rewrite_frame_src(&with_sandbox_html, "'none'").unwrap();
    assert!(narrowed.contains("frame-src 'none';"));

    // The `build.rs` no-shell placeholder (`default-src 'none'`) is preserved untouched rather than widened.
    let placeholder = "<!doctype html><head><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'\"></head>";
    assert_eq!(
        rewrite_frame_src(placeholder, sandbox_origin()).as_deref(),
        Some(placeholder)
    );
}
