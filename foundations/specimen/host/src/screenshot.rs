//! Full-page screenshots over CDP, as Playwright takes them.

use crate::page::{Page, Viewport};
use anyhow::{Result, anyhow};
use base64::Engine;
use serde_json::{Value, json};

/// A full-page screenshot as Playwright takes one: the format from the path's extension, the
/// page size from the document's largest scroll, offset and client extents. `fast` asks Chromium
/// to encode for speed over size: the same pixels in a larger file, for a frame that is decoded
/// and thrown away rather than kept.
pub async fn screenshot(
    page: &Page<'_>,
    path: &str,
    viewport: &Viewport,
    fast: bool,
) -> Result<String> {
    let extension = std::path::Path::new(path)
        .extension()
        .and_then(|extension| extension.to_str())
        .map(str::to_ascii_lowercase);
    let (format, quality) = match extension.as_deref() {
        Some("png") => ("png", None),
        Some("jpg" | "jpeg") => ("jpeg", Some(80)),
        Some("webp") => ("webp", Some(100)),
        other => {
            let mime = match other {
                Some("gif") => "image/gif",
                Some("bmp") => "image/bmp",
                Some("svg") => "image/svg+xml",
                Some("avif") => "image/avif",
                Some("pdf") => "application/pdf",
                _ => "null",
            };
            return Err(anyhow!("path: unsupported mime type \"{mime}\""));
        }
    };
    let size = page
        .evaluate("(() => { const body = document.body, root = document.documentElement; return { width: Math.max(body.scrollWidth, root.scrollWidth, body.offsetWidth, root.offsetWidth, body.clientWidth, root.clientWidth), height: Math.max(body.scrollHeight, root.scrollHeight, body.offsetHeight, root.offsetHeight, body.clientHeight, root.clientHeight) }; })()")
        .await?;
    let dimension = |key: &str| size.get(key).and_then(Value::as_f64).unwrap_or(0.0);
    let (width, height) = (dimension("width"), dimension("height"));
    let fits = width <= viewport.width as f64 && height <= viewport.height as f64;
    let mut params = json!({
        "format": format,
        "clip": { "x": 0, "y": 0, "width": width, "height": height, "scale": 1 },
        "captureBeyondViewport": !fits,
    });
    if fast {
        params["optimizeForSpeed"] = json!(true);
    }
    if let Some(quality) = quality {
        params["quality"] = json!(quality);
    }
    let shot = page.send("Page.captureScreenshot", params).await?;
    let data = shot.get("data").and_then(Value::as_str).unwrap_or("");
    let target = std::path::Path::new(path);
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(
        target,
        base64::engine::general_purpose::STANDARD.decode(data)?,
    )?;
    Ok(path.to_string())
}
