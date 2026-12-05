//! A Sitefile attachment (ABI v1): an access gate keyed on a request header.
//!
//! Config: `header=<name>;keys=<key>,<key>,...` (the header defaults to `x-api-key`). A request
//! whose header equals one of the keys passes; any other request is answered `403` at once, before
//! `_redirects`, `_headers` and the file lookup. A config without keys is an error, so a gate that
//! was started wrongly refuses every request with a 500 instead of letting them through.
//!
//! The module imports nothing and keeps no state. It runs after the server's own gates
//! (`--allow-ip`, the `Host` check, `--auth`): it can only add a lock.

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

/// Compare without stopping at the first difference, so the time taken does not say how much of a key matched.
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn run(request: &[u8]) -> Result<String, String> {
    let text = std::str::from_utf8(request).map_err(|_| "request is not UTF-8".to_string())?;
    let req = json::parse(text)?;
    if req.get("phase").and_then(Json::as_str) != Some("request") {
        return Ok("{\"pass\":true}".into());
    }
    let config = req.get("config").and_then(Json::as_str).unwrap_or("");
    let mut header = "x-api-key".to_string();
    let mut keys: Vec<&str> = Vec::new();
    for part in config.split(';').filter(|p| !p.is_empty()) {
        match part.split_once('=') {
            Some(("header", v)) if !v.is_empty() => header = v.to_ascii_lowercase(),
            Some(("keys", v)) => keys = v.split(',').filter(|k| !k.is_empty()).collect(),
            _ => return Err(format!("config: expected header=<name>;keys=<key>,<key>, got '{part}'")),
        }
    }
    if keys.is_empty() {
        return Err("config: no keys (keys=<key>,<key>,...)".into());
    }
    let given = match req.get("headers") {
        Some(Json::Arr(pairs)) => pairs.iter().find_map(|p| match p {
            Json::Arr(pair) if pair.first().and_then(Json::as_str) == Some(header.as_str()) => pair.get(1).and_then(Json::as_str),
            _ => None,
        }),
        _ => None,
    };
    let allowed = given.is_some_and(|g| keys.iter().fold(false, |ok, k| ok | same(g.as_bytes(), k.as_bytes())));
    if allowed {
        // The key must not end up in a shared cache's copy of the page.
        return Ok("{\"pass\":true,\"set\":[[\"cache-control\",\"private, no-store\"]]}".into());
    }
    Ok("{\"respond\":{\"status\":403,\"headers\":[[\"cache-control\",\"no-store\"]],\"text\":\"403 Forbidden\\n\"}}".into())
}
