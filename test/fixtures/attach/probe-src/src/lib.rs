//! A test attachment (ABI v1): what it does is written in its config, so one module covers the
//! cases of test/attach.test.ts, rust/src/attach.rs and conformance/cases/attach-*.
//!
//! The config is a list of directives separated by `;;`. A directive may start with selectors:
//! `request@` or `response@` (that phase only) and `at=<path>@` (only when the request's `path` is
//! that one). The first directive whose selectors match is the one that runs; when none does, the
//! call passes. Directives:
//!
//!   raw=<json>     return this text as the result, as it is (any result, valid or not)
//!   saw=<header>   pass, and set <header> to a line saying what the module was given (the request
//!                  header `connection` is left out of it: a listener's client sends it, a handler
//!                  called directly does not)
//!   client=<header>  pass, and set <header> to the client address it was given (`-` when none)
//!   trap           execute `unreachable`
//!   loop           never return
//!   grow=<MiB>     grow linear memory by that much, then pass
//!   big=<bytes>    return a result of that many bytes
//!   outside        return a result pointer outside memory
//!
//! It imports nothing.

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

fn leak(out: Vec<u8>) -> i64 {
    let bytes = out.into_boxed_slice();
    let len = bytes.len() as i64;
    let ptr = Box::into_raw(bytes) as *mut u8 as i64;
    (ptr << 32) | len
}

#[no_mangle]
pub extern "C" fn sitefile_attach(ptr: i32, len: i32) -> i64 {
    let request = unsafe { std::slice::from_raw_parts(ptr as *const u8, len as usize) };
    let text = match std::str::from_utf8(request) {
        Ok(t) => t,
        Err(_) => return leak(b"{\"error\":\"the request is not UTF-8\"}".to_vec()),
    };
    let req = match json::parse(text) {
        Ok(r) => r,
        Err(e) => return leak(format!("{{\"error\":{}}}", json::quote(&e)).into_bytes()),
    };
    let s = |k: &str| req.get(k).and_then(Json::as_str).unwrap_or("");
    let phase = s("phase");
    let config = s("config");
    let path = s("path");
    // Strip a directive's selectors; None when one of them does not match this call.
    fn selected<'a>(mut d: &'a str, phase: &str, path: &str) -> Option<&'a str> {
        loop {
            if let Some(rest) = d.strip_prefix("request@") {
                if phase != "request" {
                    return None;
                }
                d = rest;
            } else if let Some(rest) = d.strip_prefix("response@") {
                if phase != "response" {
                    return None;
                }
                d = rest;
            } else if let Some((at, rest)) = d.strip_prefix("at=").and_then(|r| r.split_once('@')) {
                if at != path {
                    return None;
                }
                d = rest;
            } else {
                return Some(d);
            }
        }
    }
    let directive = config.split(";;").find_map(|d| selected(d, phase, path)).unwrap_or("");
    let (name, arg) = directive.split_once('=').unwrap_or((directive, ""));
    match name {
        "raw" => leak(arg.as_bytes().to_vec()),
        "saw" => {
            let names = |k: &str| match req.get(k) {
                Some(Json::Arr(items)) => items
                    .iter()
                    .filter_map(|p| match p {
                        Json::Arr(pair) => pair.first().and_then(Json::as_str),
                        _ => None,
                    })
                    .filter(|n| k != "headers" || *n != "connection")
                    .collect::<Vec<_>>()
                    .join(","),
                _ => String::new(),
            };
            let status = match req.get("status") {
                Some(Json::Num(n)) => format!(" status={n}"),
                _ => String::new(),
            };
            let random_ok = s("random").len() == 32 && s("random").bytes().all(|b| b.is_ascii_hexdigit());
            let now_ok = matches!(req.get("now"), Some(Json::Num(n)) if *n > 1_600_000_000.0);
            let line = format!(
                "{phase} {} path={} raw={} query={} headers={} random={random_ok} now={now_ok}{status}{}",
                s("method"),
                s("path"),
                s("rawPath"),
                s("query"),
                names("headers"),
                if phase == "response" { format!(" response={}", names("responseHeaders")) } else { String::new() },
            );
            leak(format!("{{\"pass\":true,\"set\":[[{},{}]]}}", json::quote(arg), json::quote(&line)).into_bytes())
        }
        "client" => {
            let address = req.get("client").and_then(|c| c.get("address")).and_then(Json::as_str).unwrap_or("-");
            leak(format!("{{\"pass\":true,\"set\":[[{},{}]]}}", json::quote(arg), json::quote(address)).into_bytes())
        }
        "trap" => std::process::abort(),
        "loop" => {
            let mut n: u64 = 0;
            loop {
                n = std::hint::black_box(n.wrapping_add(1));
            }
        }
        "grow" => {
            let mib: usize = arg.parse().unwrap_or(1);
            let grown = core::arch::wasm32::memory_grow(0, mib * 16);
            // A refused grow is not this module's problem to hide: say so in a header.
            leak(format!("{{\"pass\":true,\"set\":[[\"x-grew\",\"{}\"]]}}", grown != usize::MAX).into_bytes())
        }
        "big" => {
            let n: usize = arg.parse().unwrap_or(0);
            let mut out = b"{\"pass\":true,\"set\":[[\"x-big\",\"".to_vec();
            out.resize(n.saturating_sub(4).max(out.len()), b'a');
            out.extend_from_slice(b"\"]]}");
            leak(out)
        }
        "outside" => (0x7fff_0000_i64 << 32) | 16,
        _ => leak(b"{\"pass\":true}".to_vec()),
    }
}
