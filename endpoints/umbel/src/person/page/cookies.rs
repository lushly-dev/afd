//! The hosted person page's login cookies: one per login, `__Host-umbel-person-<login id>`,
//! holding the browser's random value. The login's row, never the cookie, says what it opens.

use axum::http::{HeaderMap, HeaderValue, header};
use axum::response::Response;

use super::super::service::is_id;

/// The cookie name's prefix; the login id follows.
const PREFIX: &str = "__Host-umbel-person-";
/// The most login cookies one request is read for, newest first: each may cost a read of the
/// store.
const MAX_READ: usize = 64;

/// The value of `login`'s cookie, if the request sends exactly one.
pub(super) fn of(headers: &HeaderMap, login: &str) -> Option<String> {
    let name = format!("{PREFIX}{login}");
    let mut found: Option<String> = None;
    for value in headers.get_all(header::COOKIE) {
        let value = value.to_str().ok()?;
        for pair in value.split(';') {
            let Some((key, value)) = pair.trim().split_once('=') else {
                continue;
            };
            if key == name {
                if found.is_some() {
                    return None;
                }
                found = Some(value.to_owned());
            }
        }
    }
    found
}

/// The login cookies the request sends, as login ids and values, newest first and at most
/// [`MAX_READ`]. A browser sends cookies of one path oldest first (RFC 6265, 5.4), so the
/// newest is the last.
pub(super) fn newest(headers: &HeaderMap) -> Vec<(String, String)> {
    let mut found: Vec<(String, String)> = Vec::new();
    for value in headers.get_all(header::COOKIE).iter().rev() {
        let Ok(value) = value.to_str() else {
            continue;
        };
        for pair in value.rsplit(';') {
            let Some((key, value)) = pair.trim().split_once('=') else {
                continue;
            };
            if let Some(login) = key.strip_prefix(PREFIX)
                && is_id(login)
                && !found.iter().any(|(seen, _)| seen == login)
            {
                found.push((login.to_owned(), value.to_owned()));
                if found.len() == MAX_READ {
                    return found;
                }
            }
        }
    }
    found
}

/// Set `login`'s cookie to `browser` on `response`, for `life_ms`.
pub(super) fn set(response: &mut Response, login: &str, browser: &str, life_ms: i64) {
    let cookie = format!(
        "{PREFIX}{login}={browser}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age={}",
        life_ms.max(0) / 1000
    );
    if let Ok(cookie) = HeaderValue::from_str(&cookie) {
        response.headers_mut().insert(header::SET_COOKIE, cookie);
    }
}

/// `response`, clearing `login`'s cookie: the login is over.
pub(super) fn cleared(mut response: Response, login: &str) -> Response {
    set(&mut response, login, "", 0);
    response
}
