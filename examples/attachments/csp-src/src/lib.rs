//! A Sitefile attachment (ABI v1): a Content-Security-Policy for HTML responses only.
//!
//! `_headers` sets a header by path. This sets one by what the response is: every response whose
//! content type is `text/html` gets the policy in the config, whatever path served it (a clean URL,
//! the SPA fallback, the 404 page), and nothing else does. It runs in the response phase, after
//! `_headers`, so it replaces a policy `_headers` set for the same response.
//!
//! Config: the policy, as it is sent (`default-src 'self'; frame-ancestors 'none'`). A config that
//! starts with `report-only;` sends the rest as `content-security-policy-report-only` instead. An
//! empty policy is an error (every request is then a 500: a server meant to send a policy never
//! serves a page without one).
//!
//! The module imports nothing and keeps no state.

mod json;

use json::Json;
use std::alloc::{alloc, Layout};

#[no_mangle]
pub extern "C" fn sitefile_alloc(len: i32) -> i32 {
    let layout = Layout::from_size_align(len.max(1) as usize, 1).unwrap();
    unsafe { alloc(layout) as i32 }
}

#[no_mangle]
pub extern "C" fn sitefile_attach_api_version() -> i32 {
    1
}

#[no_mangle]
pub extern "C" fn sitefile_attach(ptr: i32, len: i32) -> i64 {
    let request = unsafe { std::slice::from_raw_parts(ptr as *const u8, len as usize) };
    let out = match run(request) {
        Ok(json) => json,
        Err(e) => format!("{{\"error\":{}}}", json::quote(&e)),
    };
    // Leak the result: the instance is thrown away after this call.
    let bytes = out.into_bytes().into_boxed_slice();
    let len = bytes.len() as i64;
    let ptr = Box::into_raw(bytes) as *mut u8 as i64;
    (ptr << 32) | len
}

fn run(request: &[u8]) -> Result<String, String> {
    let text = std::str::from_utf8(request).map_err(|_| "request is not UTF-8".to_string())?;
    let req = json::parse(text)?;
    let config = req.get("config").and_then(Json::as_str).unwrap_or("").trim();
    let (name, policy) = match config.strip_prefix("report-only;") {
        Some(rest) => ("content-security-policy-report-only", rest.trim()),
        None => ("content-security-policy", config),
    };
    if policy.is_empty() {
        return Err("config: no policy (for example: default-src 'self')".into());
    }
    if !policy.bytes().all(|b| (0x20..=0x7e).contains(&b)) {
        return Err("config: a policy is printable ASCII".into());
    }
    if req.get("phase").and_then(Json::as_str) != Some("response") {
        return Ok("{\"pass\":true}".into());
    }
    let html = match req.get("responseHeaders") {
        Some(Json::Arr(pairs)) => pairs.iter().any(|p| match p {
            Json::Arr(pair) => {
                pair.first().and_then(Json::as_str) == Some("content-type")
                    && pair.get(1).and_then(Json::as_str).is_some_and(|t| t.trim_start().to_ascii_lowercase().starts_with("text/html"))
            }
            _ => false,
        }),
        _ => false,
    };
    if !html {
        return Ok("{\"pass\":true}".into());
    }
    Ok(format!("{{\"pass\":true,\"set\":[[{},{}]]}}", json::quote(name), json::quote(policy)))
}
