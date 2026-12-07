//! Serve-time attachments, ABI v1 (docs/design/attachments.md, johnhenry/sitefile#374): port of
//! `src/attach.ts` (what crosses into and out of an attachment, and the chain the site handler runs)
//! and of `src/attach-node.ts` (running a module under its limits), here with wasmtime.
//!
//! An attachment is an import-free WebAssembly module that exports:
//!
//! ```text
//! memory                                  its linear memory
//! sitefile_alloc(len: i32) -> i32         reserve `len` bytes, return a pointer
//! sitefile_attach(ptr: i32, len: i32) -> i64
//!                                         read the request at ptr..ptr+len and
//!                                         return (resultPtr << 32) | resultLen
//! sitefile_attach_api_version() -> i32    optional; must return 1
//! ```
//!
//! Request and result are UTF-8 JSON (docs/CLI.md, "Attachments"). Each call gets a fresh Store and
//! Instance (no state carries over), linear memory is capped (a module has one memory and at most
//! [`MAX_TABLES`] tables), and the call is interrupted when it runs past its time limit (the
//! process's one epoch ticker, [`Ticking`]). At most [`ATTACH_MAX_CALLS`] calls of one attachment
//! run at once per server. Every failure is `E_ATTACHMENT`: the request gets the plain 500 page,
//! never the file.

use std::collections::HashSet;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use wasmtime::{ExternType, Instance, Module, ResourceLimiter, Store, Trap, UpdateDeadline, Val};

use crate::digest::sha256;
use crate::error::{ErrorCode, Result, SitefileError};
use crate::export::exporter::random_hex;
use crate::plugins::wasm::{
    declared_limits_reason, engine, Ticking, MAX_TABLES, MAX_TABLE_ELEMENTS,
};

/// Linear memory an attachment may use per call, in MiB.
pub const ATTACH_MEMORY_MIB: usize = 64;
/// Wall-clock time one call may take, in milliseconds.
pub const ATTACH_TIMEOUT_MS: u64 = 50;
/// Largest result one call may return, in bytes.
pub const ATTACH_MAX_RESULT: usize = 1024 * 1024;
/// Largest module file, in bytes.
pub const ATTACH_MAX_MODULE: usize = 4 * 1024 * 1024;
/// Calls of one attachment that may run at once in one server. A call that finds them all running
/// waits for one to end, up to its time limit, and then fails (kind `busy`).
pub const ATTACH_MAX_CALLS: usize = 4;

/// Request headers an attachment sees only when it is declared `headers=sensitive`.
pub const SENSITIVE_HEADERS: [&str; 3] = ["authorization", "cookie", "proxy-authorization"];

/// Response headers no attachment may set or remove: the host computes them (framing, the
/// encoding of the body it sends) or needs them (`x-sitefile-server` is how `servers` knows its
/// own server).
pub const HOST_HEADERS: [&str; 12] = [
    "connection",
    "content-encoding",
    "content-length",
    "content-range",
    "keep-alive",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "x-sitefile-proof",
    "x-sitefile-server",
];

const TRAPPED: &str = "the module trapped";
const SIGNATURES: &str = "the module's exports do not have the signatures of the attachment ABI";

/// The limits of one attachment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AttachmentLimits {
    pub memory_mib: usize,
    pub timeout_ms: u64,
    pub max_result_bytes: usize,
}

impl Default for AttachmentLimits {
    fn default() -> Self {
        AttachmentLimits {
            memory_mib: ATTACH_MEMORY_MIB,
            timeout_ms: ATTACH_TIMEOUT_MS,
            max_result_bytes: ATTACH_MAX_RESULT,
        }
    }
}

/// What the operator declared for one attachment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttachmentDeclaration {
    /// The name it is logged and listed under.
    pub name: String,
    /// The text after the colon of `--attach module:config`; the module parses it, sitefile does not.
    pub config: String,
    /// `phases=`: which phases it is called for (default both).
    pub request: bool,
    pub response: bool,
    /// `headers=sensitive`: it sees [`SENSITIVE_HEADERS`] too.
    pub sensitive_headers: bool,
    /// `cookies=set`: it may set `set-cookie`.
    pub set_cookies: bool,
    pub limits: AttachmentLimits,
}

impl AttachmentDeclaration {
    /// Both phases, no sensitive headers, no cookies, the default limits.
    pub fn new(name: impl Into<String>, config: impl Into<String>) -> Self {
        AttachmentDeclaration {
            name: name.into(),
            config: config.into(),
            request: true,
            response: true,
            sensitive_headers: false,
            set_cookies: false,
            limits: AttachmentLimits::default(),
        }
    }
}

/// Why a call failed. The message is the same text in both implementations for every kind.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttachmentFailure {
    /// `timeout`, `memory`, `result`, `trap`, `abi`, `invalid`, `error` or `busy`.
    pub kind: &'static str,
    pub message: String,
}

fn failure(kind: &'static str, message: impl Into<String>) -> AttachmentFailure {
    AttachmentFailure {
        kind,
        message: message.into(),
    }
}

fn invalid(why: impl std::fmt::Display) -> AttachmentFailure {
    failure("invalid", format!("the result is invalid: {why}"))
}

fn refuse(name: &str, why: impl std::fmt::Display) -> SitefileError {
    SitefileError::plain(
        ErrorCode::E_ATTACHMENT,
        format!("attachment '{name}': {why}"),
    )
}

fn kind_name(t: &ExternType) -> &'static str {
    match t {
        ExternType::Func(_) => "function",
        ExternType::Global(_) => "global",
        ExternType::Table(_) => "table",
        ExternType::Memory(_) => "memory",
        // WebAssembly.Module.imports() calls an exception tag "tag" too.
        ExternType::Tag(_) => "tag",
    }
}

/// A module that passed the checks a server makes before it starts, compiled.
#[derive(Clone)]
pub struct AttachmentModule {
    /// `sha256:<hex>` of the module file.
    pub digest: String,
    module: Module,
}

impl std::fmt::Debug for AttachmentModule {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AttachmentModule")
            .field("digest", &self.digest)
            .finish()
    }
}

/// The checks a module gets before the server starts: its size ([`ATTACH_MAX_MODULE`] with
/// `max_module_bytes: None`), that it is WebAssembly, that it imports nothing, that it has the
/// ABI's exports, and its digest when one is pinned (`E_INTEGRITY`). `E_ATTACHMENT` otherwise.
pub fn check_attachment_module(
    name: &str,
    bytes: &[u8],
    integrity: Option<&str>,
    max_module_bytes: Option<usize>,
) -> Result<AttachmentModule> {
    let max = max_module_bytes.unwrap_or(ATTACH_MAX_MODULE);
    if bytes.len() > max {
        return Err(refuse(
            name,
            format!(
                "the module is {} bytes, more than the {max} allowed",
                bytes.len()
            ),
        ));
    }
    let digest = sha256(bytes);
    if let Some(pinned) = integrity.filter(|p| *p != digest) {
        return Err(SitefileError::plain(
            ErrorCode::E_INTEGRITY,
            format!("attachment '{name}': integrity mismatch: expected {pinned}, got {digest}"),
        ));
    }
    let module =
        Module::new(engine(), bytes).map_err(|_| refuse(name, "not a valid WebAssembly module"))?;
    let imports: Vec<String> = module
        .imports()
        .map(|i| format!("{}.{} ({})", i.module(), i.name(), kind_name(&i.ty())))
        .collect();
    if !imports.is_empty() {
        return Err(refuse(
            name,
            format!(
                "an attachment can't import anything, so it can't reach files, the network or the clock; this module imports {}",
                imports.join(", ")
            ),
        ));
    }
    let kind_of = |ename: &str| {
        module
            .exports()
            .find(|e| e.name() == ename)
            .map(|e| kind_name(&e.ty()))
    };
    for (ename, kind) in [
        ("memory", "memory"),
        ("sitefile_alloc", "function"),
        ("sitefile_attach", "function"),
    ] {
        if kind_of(ename) != Some(kind) {
            let plugin = if ename == "sitefile_attach"
                && kind_of("sitefile_transform") == Some("function")
            {
                " (it exports sitefile_transform: it is a build plugin, for PLUGIN and TRANSFORM)"
            } else {
                ""
            };
            return Err(refuse(
                name,
                format!("an attachment must export {kind} '{ename}'{plugin}"),
            ));
        }
    }
    if let Some(why) = declared_limits_reason("an attachment", &module) {
        return Err(refuse(name, why));
    }
    Ok(AttachmentModule { digest, module })
}

/// Caps linear memory and remembers that the cap was hit: a module that asked for more than it
/// may have has failed, whatever it does next (the TypeScript host sees the memory it grew to).
/// The cap is per memory, so the store allows one memory (the module checks refuse more before a
/// server starts) and [`MAX_TABLES`] tables of at most [`MAX_TABLE_ELEMENTS`] elements.
struct Limiter {
    max: usize,
    denied: bool,
}

impl ResourceLimiter for Limiter {
    fn memory_growing(
        &mut self,
        _current: usize,
        desired: usize,
        _maximum: Option<usize>,
    ) -> wasmtime::Result<bool> {
        if desired > self.max {
            self.denied = true;
            return Ok(false);
        }
        Ok(true)
    }
    fn table_growing(
        &mut self,
        _current: usize,
        desired: usize,
        _maximum: Option<usize>,
    ) -> wasmtime::Result<bool> {
        Ok(desired <= MAX_TABLE_ELEMENTS)
    }
    fn instances(&self) -> usize {
        1
    }
    fn memories(&self) -> usize {
        1
    }
    fn tables(&self) -> usize {
        MAX_TABLES
    }
}

/// One call: a fresh instance of `module` under `limits`. The bytes the module returned.
pub fn run_attachment(
    module: &AttachmentModule,
    request: &[u8],
    limits: &AttachmentLimits,
) -> std::result::Result<Vec<u8>, AttachmentFailure> {
    let engine = engine();
    let max_memory = limits.memory_mib.saturating_mul(1024 * 1024);
    let mut store = Store::new(
        engine,
        Limiter {
            max: max_memory,
            denied: false,
        },
    );
    store.limiter(|l| l);
    let deadline = Instant::now() + Duration::from_millis(limits.timeout_ms);
    store.set_epoch_deadline(1);
    store.epoch_deadline_callback(move |_| {
        if Instant::now() >= deadline {
            Err(Trap::Interrupt.into())
        } else {
            Ok(UpdateDeadline::Continue(1))
        }
    });
    // The shared ticker advances the epoch until the call returns.
    let ticking = Ticking::start().map_err(|why| failure("busy", why))?;
    let result = call_abi(&mut store, &module.module, request, limits);
    drop(ticking);
    result
}

fn call_abi(
    store: &mut Store<Limiter>,
    module: &Module,
    request: &[u8],
    limits: &AttachmentLimits,
) -> std::result::Result<Vec<u8>, AttachmentFailure> {
    let memory_failure = || {
        failure(
            "memory",
            format!("used more than {} MiB of memory", limits.memory_mib),
        )
    };
    // What a failed call into the module was: the memory cap, the time limit, or a trap.
    let trapped = |store: &Store<Limiter>, e: &wasmtime::Error| {
        if store.data().denied {
            memory_failure()
        } else if e.downcast_ref::<Trap>() == Some(&Trap::Interrupt) {
            failure(
                "timeout",
                format!("timed out after {} ms", limits.timeout_ms),
            )
        } else {
            failure("trap", TRAPPED)
        }
    };
    let instance = Instance::new(&mut *store, module, &[]).map_err(|e| trapped(store, &e))?;
    if store.data().denied {
        return Err(memory_failure());
    }
    let signatures = || failure("abi", SIGNATURES);
    let version = match instance.get_export(&mut *store, "sitefile_attach_api_version") {
        None => None,
        Some(wasmtime::Extern::Func(f)) if f.ty(&*store).params().len() == 0 => Some(f),
        Some(_) => return Err(signatures()),
    };
    let alloc = instance
        .get_typed_func::<i32, i32>(&mut *store, "sitefile_alloc")
        .map_err(|_| signatures())?;
    let attach = instance
        .get_typed_func::<(i32, i32), i64>(&mut *store, "sitefile_attach")
        .map_err(|_| signatures())?;
    if let Some(f) = version {
        let mut out = vec![Val::I32(0); f.ty(&*store).results().len()];
        f.call(&mut *store, &[], &mut out)
            .map_err(|e| trapped(store, &e))?;
        if store.data().denied {
            return Err(memory_failure());
        }
        let one = match out.as_slice() {
            [Val::I32(1)] => true,
            [Val::F32(bits)] => f32::from_bits(*bits) == 1.0,
            [Val::F64(bits)] => f64::from_bits(*bits) == 1.0,
            _ => false,
        };
        if !one {
            return Err(failure(
                "abi",
                "sitefile_attach_api_version() must return 1",
            ));
        }
    }
    let memory = instance
        .get_memory(&mut *store, "memory")
        .ok_or_else(signatures)?;
    let len =
        i32::try_from(request.len()).map_err(|_| failure("abi", "the request is too large"))?;
    let ptr = alloc
        .call(&mut *store, len)
        .map_err(|e| trapped(store, &e))? as u32 as usize;
    if store.data().denied {
        return Err(memory_failure());
    }
    if ptr + request.len() > memory.data_size(&*store) {
        return Err(failure(
            "abi",
            "sitefile_alloc returned a pointer outside memory",
        ));
    }
    memory.data_mut(&mut *store)[ptr..ptr + request.len()].copy_from_slice(request);
    let packed = attach
        .call(&mut *store, (ptr as i32, len))
        .map_err(|e| trapped(store, &e))? as u64;
    if store.data().denied {
        return Err(memory_failure());
    }
    let out_ptr = (packed >> 32) as usize;
    let out_len = (packed & 0xffff_ffff) as usize;
    if out_ptr + out_len > memory.data_size(&*store) {
        return Err(failure(
            "abi",
            "sitefile_attach returned a result outside memory",
        ));
    }
    if out_len > limits.max_result_bytes {
        return Err(failure(
            "result",
            format!(
                "the result is larger than {} bytes",
                limits.max_result_bytes
            ),
        ));
    }
    Ok(memory.data(&*store)[out_ptr..out_ptr + out_len].to_vec())
}

/// The request as the site handler hands it to the chain.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttachedRequest {
    pub method: String,
    /// The request path after `--base` is removed, decoded: what `_redirects` and `_headers` match.
    pub path: String,
    /// The path as received (percent-encoded, with the `--base` prefix).
    pub raw_path: String,
    /// The query string without its `?` (empty when there is none).
    pub query: String,
    /// Lower-case names, sorted by name; a repeated header is one entry, its values joined with `, `.
    pub headers: Vec<(String, String)>,
    /// The client's address, when the listener knows it.
    pub remote_address: Option<String>,
}

/// A response an attachment gave with `respond`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttachedResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

/// Header edits of one result: `remove` first, then `set` (a name set twice has two values).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct HeaderEdit {
    pub set: Vec<(String, String)>,
    pub remove: Vec<String>,
}

impl HeaderEdit {
    fn is_empty(&self) -> bool {
        self.set.is_empty() && self.remove.is_empty()
    }
}

/// How the request phase ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RequestPhase {
    Continue {
        /// The path to answer: the request's, or the last `rewrite`.
        path: String,
        /// How many attachments of the chain took part (all of them).
        ran: usize,
        /// `"before": true` edits: defaults under everything the handler sets itself, `_headers` included.
        before: Vec<HeaderEdit>,
        /// The other edits: applied to the final response, over `_headers`.
        after: Vec<HeaderEdit>,
    },
    Respond {
        response: AttachedResponse,
        /// How many attachments ran before the one that answered: their response phase still runs.
        ran: usize,
        before: Vec<HeaderEdit>,
        after: Vec<HeaderEdit>,
    },
    /// `E_ATTACHMENT` (already logged): the request gets the plain 500 page, never the file.
    Failed,
}

/// How the response phase ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResponsePhase {
    Done {
        status: u16,
        headers: Vec<(String, String)>,
        /// Set when an attachment replaced the response: the new body.
        body: Option<Vec<u8>>,
    },
    Failed,
}

/// What a result may be, after every field was checked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AttachResult {
    Pass {
        edit: HeaderEdit,
        before: bool,
    },
    Rewrite {
        path: String,
        edit: HeaderEdit,
        before: bool,
    },
    Respond(AttachedResponse),
}

/// A module's own words (an `error` result, a field name), made safe for a log line.
fn quoted(text: &str) -> String {
    let clean: String = text
        .chars()
        .map(|c| if (' '..='~').contains(&c) { c } else { '?' })
        .collect();
    if clean.len() > 200 {
        format!("{}...", &clean[..200])
    } else {
        clean
    }
}

/// RFC 9110 `token`, lower-case.
fn is_header_name(n: &str) -> bool {
    !n.is_empty()
        && n.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || b"!#$%&'*+.^_`|~-".contains(&b)
        })
}

fn header_name(
    v: &Value,
    d: &AttachmentDeclaration,
    what: &str,
) -> std::result::Result<String, AttachmentFailure> {
    let Some(raw) = v.as_str() else {
        return Err(invalid(format!("{what} must be a header name")));
    };
    let name = raw.to_ascii_lowercase();
    if !is_header_name(&name) {
        return Err(invalid(format!("{what} is not a header name")));
    }
    if HOST_HEADERS.contains(&name.as_str()) {
        return Err(invalid(format!("the header '{name}' is the server's own")));
    }
    if name == "set-cookie" && !d.set_cookies {
        return Err(invalid(
            "'set-cookie' needs the attachment to be declared with cookies=set",
        ));
    }
    Ok(name)
}

fn header_pairs(
    v: Option<&Value>,
    d: &AttachmentDeclaration,
    what: &str,
) -> std::result::Result<Vec<(String, String)>, AttachmentFailure> {
    let Some(v) = v else {
        return Ok(Vec::new());
    };
    let shape = || invalid(format!("\"{what}\" must be a list of [name, value] pairs"));
    let list = v.as_array().ok_or_else(shape)?;
    let mut out = Vec::with_capacity(list.len());
    for pair in list {
        let pair = pair.as_array().filter(|p| p.len() == 2).ok_or_else(shape)?;
        let name = header_name(&pair[0], d, &format!("a name in \"{what}\""))?;
        let value = pair[1]
            .as_str()
            .filter(|s| s.bytes().all(|b| (0x20..=0x7e).contains(&b)))
            .ok_or_else(|| invalid(format!("the value of '{name}' must be printable ASCII")))?;
        out.push((name, value.trim_matches(' ').to_string()));
    }
    Ok(out)
}

/// Strict base64 (the standard alphabet, padded to a multiple of four).
fn from_base64(s: &str) -> Option<Vec<u8>> {
    let b = s.as_bytes();
    if b.len() % 4 != 0 {
        return None;
    }
    let pad = b.iter().rev().take_while(|c| **c == b'=').count();
    if pad > 2 {
        return None;
    }
    let mut out = Vec::with_capacity(b.len() / 4 * 3);
    let mut acc: u32 = 0;
    let mut bits = 0;
    for &c in &b[..b.len() - pad] {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        acc = (acc << 6) | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    Some(out)
}

/// A whole number from 200 to 599, as JavaScript's `Number.isInteger` sees a JSON number.
fn status_of(v: Option<&Value>) -> Option<u16> {
    let n = v?.as_f64()?;
    (n.fract() == 0.0 && (200.0..=599.0).contains(&n)).then_some(n as u16)
}

/// Check a path an attachment rewrote to with the server's own rules; the decoded path, with its
/// trailing slash, or `None`.
pub fn safe_rewrite(path: &str) -> Option<String> {
    if !path.starts_with('/') || path.contains(['?', '#']) {
        return None;
    }
    let segs = crate::server::safe_segments(path)?;
    let slash = if path.ends_with('/') && !segs.is_empty() {
        "/"
    } else {
        ""
    };
    Some(format!("/{}{slash}", segs.join("/")))
}

/// Parse and check one result: `result` (too large), `invalid` (not UTF-8 JSON, an unknown or wrong
/// field) or `error` (the module's own `{"error": …}`).
pub fn parse_attach_result(
    d: &AttachmentDeclaration,
    response_phase: bool,
    out: &[u8],
) -> std::result::Result<AttachResult, AttachmentFailure> {
    if out.len() > d.limits.max_result_bytes {
        return Err(failure(
            "result",
            format!(
                "the result is larger than {} bytes",
                d.limits.max_result_bytes
            ),
        ));
    }
    let not_json = || failure("invalid", "the result is not UTF-8 JSON");
    let text = std::str::from_utf8(out).map_err(|_| not_json())?;
    // TextDecoder drops a leading BOM before JSON.parse sees the text.
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let msg: Value = serde_json::from_str(text).map_err(|_| not_json())?;
    let Some(r) = msg.as_object() else {
        return Err(invalid("it must be a JSON object"));
    };
    if let Some(e) = r.get("error") {
        let Some(e) = e.as_str() else {
            return Err(invalid("\"error\" must be a string"));
        };
        return Err(failure(
            "error",
            format!("the module reported: {}", quoted(e)),
        ));
    }
    let kinds: Vec<&str> = ["pass", "rewrite", "respond"]
        .into_iter()
        .filter(|k| r.contains_key(*k))
        .collect();
    if kinds.len() != 1 {
        return Err(invalid(
            "it must have exactly one of \"pass\", \"rewrite\", \"respond\" or \"error\"",
        ));
    }
    let kind = kinds[0];
    let allowed: &[&str] = match kind {
        "respond" => &["respond"],
        "pass" => &["pass", "set", "remove", "before"],
        _ => &["rewrite", "set", "remove", "before"],
    };
    let mut keys: Vec<&String> = r.keys().collect();
    keys.sort();
    if let Some(k) = keys.iter().find(|k| !allowed.contains(&k.as_str())) {
        return Err(invalid(format!(
            "\"{}\" is not a field of a \"{kind}\" result",
            quoted(k)
        )));
    }
    if kind == "respond" {
        let Some(o) = r["respond"].as_object() else {
            return Err(invalid("\"respond\" must be an object"));
        };
        let mut keys: Vec<&String> = o.keys().collect();
        keys.sort();
        if let Some(k) = keys
            .iter()
            .find(|k| !["status", "headers", "text", "bytes"].contains(&k.as_str()))
        {
            return Err(invalid(format!(
                "\"{}\" is not a field of \"respond\"",
                quoted(k)
            )));
        }
        let Some(status) = status_of(o.get("status")) else {
            return Err(invalid("\"status\" must be a whole number from 200 to 599"));
        };
        if o.contains_key("text") && o.contains_key("bytes") {
            return Err(invalid("\"respond\" takes \"text\" or \"bytes\", not both"));
        }
        let mut body = Vec::new();
        if let Some(t) = o.get("text") {
            body = t
                .as_str()
                .ok_or_else(|| invalid("\"text\" must be a string"))?
                .as_bytes()
                .to_vec();
        } else if let Some(b) = o.get("bytes") {
            body = b
                .as_str()
                .and_then(from_base64)
                .ok_or_else(|| invalid("\"bytes\" must be a base64 string"))?;
        }
        if [204, 205, 304].contains(&status) && !body.is_empty() {
            return Err(invalid(format!("a {status} response has no body")));
        }
        let mut headers = header_pairs(o.get("headers"), d, "headers")?;
        if !headers.iter().any(|(n, _)| n == "content-type") && !body.is_empty() {
            let ty = if o.contains_key("bytes") {
                "application/octet-stream"
            } else {
                "text/plain; charset=utf-8"
            };
            headers.insert(0, ("content-type".into(), ty.into()));
        }
        return Ok(AttachResult::Respond(AttachedResponse {
            status,
            headers,
            body,
        }));
    }
    let before = match r.get("before") {
        None => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err(invalid("\"before\" must be true or false")),
    };
    if before && response_phase {
        return Err(invalid("\"before\" has no meaning in the response phase"));
    }
    let remove = match r.get("remove") {
        None => &[][..],
        Some(Value::Array(a)) => a.as_slice(),
        Some(_) => return Err(invalid("\"remove\" must be a list of header names")),
    };
    // The same order as the TypeScript twin: the pairs of `set`, then the names of `remove`.
    let set = header_pairs(r.get("set"), d, "set")?;
    let remove = remove
        .iter()
        .map(|n| header_name(n, d, "a name in \"remove\""))
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let edit = HeaderEdit { set, remove };
    if kind == "pass" {
        if r["pass"] != Value::Bool(true) {
            return Err(invalid("\"pass\" must be true"));
        }
        return Ok(AttachResult::Pass { edit, before });
    }
    if response_phase {
        return Err(invalid("\"rewrite\" is for the request phase"));
    }
    let Some(raw) = r["rewrite"].as_str() else {
        return Err(invalid("\"rewrite\" must be a path"));
    };
    let Some(path) = safe_rewrite(raw) else {
        return Err(invalid(
            "\"rewrite\" must be a path inside the site, starting with \"/\"",
        ));
    };
    Ok(AttachResult::Rewrite { path, edit, before })
}

/// Apply header edits to a list of lower-case headers, in order.
pub fn apply_header_edits(headers: &mut Vec<(String, String)>, edits: &[HeaderEdit]) {
    for e in edits {
        headers.retain(|(n, _)| !e.remove.contains(n) && !e.set.iter().any(|(s, _)| s == n));
        headers.extend(e.set.iter().cloned());
    }
}

/// The JSON one call gets.
pub fn attach_request_json(
    d: &AttachmentDeclaration,
    request: &AttachedRequest,
    random: &str,
    now: u64,
    response: Option<(u16, &[(String, String)])>,
) -> String {
    let pairs = |h: &[(String, String)], all: bool| -> Value {
        Value::Array(
            h.iter()
                .filter(|(n, _)| all || !SENSITIVE_HEADERS.contains(&n.as_str()))
                .map(|(n, v)| json!([n, v]))
                .collect(),
        )
    };
    let mut m = serde_json::Map::new();
    m.insert(
        "phase".into(),
        json!(if response.is_some() {
            "response"
        } else {
            "request"
        }),
    );
    m.insert("method".into(), json!(request.method));
    m.insert("path".into(), json!(request.path));
    m.insert("rawPath".into(), json!(request.raw_path));
    m.insert("query".into(), json!(request.query));
    m.insert(
        "headers".into(),
        pairs(&request.headers, d.sensitive_headers),
    );
    m.insert(
        "client".into(),
        match &request.remote_address {
            Some(a) => json!({ "address": a }),
            None => json!({}),
        },
    );
    m.insert("config".into(), json!(d.config));
    m.insert("random".into(), json!(random));
    m.insert("now".into(), json!(now));
    if let Some((status, headers)) = response {
        m.insert("status".into(), json!(status));
        m.insert("responseHeaders".into(), pairs(headers, true));
    }
    Value::Object(m).to_string()
}

/// One attachment of a chain: what was declared and its checked module.
#[derive(Debug, Clone)]
pub struct Attachment {
    pub declaration: AttachmentDeclaration,
    pub module: AttachmentModule,
}

type LogFn = Arc<dyn Fn(&str) + Send + Sync>;

/// The attachment chain the site handler runs ([`crate::server::SiteServerOptions::attachments`]),
/// in application order. Every failure is logged once per attachment and kind and ends the phase
/// as `Failed`: nothing of a failed call is used.
pub struct AttachmentChain {
    attachments: Vec<Attachment>,
    /// One per attachment: how many of its calls run now (at most [`ATTACH_MAX_CALLS`]).
    gates: Vec<CallGate>,
    log: Option<LogFn>,
    logged: Mutex<HashSet<String>>,
}

/// Counts the calls of one attachment that run at once.
#[derive(Default)]
struct CallGate {
    running: Mutex<usize>,
    freed: Condvar,
}

/// A running call's place in its [`CallGate`]; dropping it frees the place.
struct CallSlot<'a>(&'a CallGate);

impl CallGate {
    /// A place among [`ATTACH_MAX_CALLS`], waiting up to `wait` for one; `None` when none freed.
    fn enter(&self, wait: Duration) -> Option<CallSlot<'_>> {
        let deadline = Instant::now() + wait;
        let mut n = self.running.lock().unwrap_or_else(|p| p.into_inner());
        while *n >= ATTACH_MAX_CALLS {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return None;
            }
            n = self
                .freed
                .wait_timeout(n, left)
                .unwrap_or_else(|p| p.into_inner())
                .0;
        }
        *n += 1;
        Some(CallSlot(self))
    }
}

impl Drop for CallSlot<'_> {
    fn drop(&mut self) {
        let mut n = self.0.running.lock().unwrap_or_else(|p| p.into_inner());
        *n = n.saturating_sub(1);
        self.0.freed.notify_one();
    }
}

/// Logged when every place of an attachment stayed taken for a call's whole time limit.
fn busy() -> AttachmentFailure {
    failure(
        "busy",
        format!("{ATTACH_MAX_CALLS} calls were already running"),
    )
}

impl std::fmt::Debug for AttachmentChain {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AttachmentChain")
            .field("attachments", &self.attachments)
            .finish()
    }
}

fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

impl AttachmentChain {
    /// `log` is told `error[E_ATTACHMENT]: …` once per attachment and kind of failure.
    pub fn new(attachments: Vec<Attachment>, log: Option<LogFn>) -> Self {
        AttachmentChain {
            gates: attachments.iter().map(|_| CallGate::default()).collect(),
            attachments,
            log,
            logged: Mutex::new(HashSet::new()),
        }
    }

    pub fn len(&self) -> usize {
        self.attachments.len()
    }

    pub fn is_empty(&self) -> bool {
        self.attachments.is_empty()
    }

    pub fn attachments(&self) -> &[Attachment] {
        &self.attachments
    }

    fn fail(&self, d: &AttachmentDeclaration, f: &AttachmentFailure) {
        let first = self
            .logged
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(format!("{}\0{}", d.name, f.kind));
        if first {
            if let Some(log) = &self.log {
                log(&format!(
                    "error[E_ATTACHMENT]: attachment '{}': {}",
                    d.name, f.message
                ));
            }
        }
    }

    fn call(
        &self,
        i: usize,
        request: &AttachedRequest,
        response: Option<(u16, &[(String, String)])>,
    ) -> std::result::Result<AttachResult, AttachmentFailure> {
        let a = &self.attachments[i];
        // Each running call holds its memory; the number of them is bounded, not the connections.
        let _slot = self.gates[i]
            .enter(Duration::from_millis(a.declaration.limits.timeout_ms))
            .ok_or_else(busy)?;
        let json = attach_request_json(
            &a.declaration,
            request,
            &random_hex(16),
            unix_now(),
            response,
        );
        let out = run_attachment(&a.module, json.as_bytes(), &a.declaration.limits)?;
        parse_attach_result(&a.declaration, response.is_some(), &out)
    }

    /// The request phase, in order: each attachment sees the previous one's rewrite.
    pub fn request(&self, request: &AttachedRequest) -> RequestPhase {
        let mut now = request.clone();
        let (mut before, mut after) = (Vec::new(), Vec::new());
        for (i, a) in self.attachments.iter().enumerate() {
            if !a.declaration.request {
                continue;
            }
            match self.call(i, &now, None) {
                Err(f) => {
                    self.fail(&a.declaration, &f);
                    return RequestPhase::Failed;
                }
                Ok(AttachResult::Respond(response)) => {
                    return RequestPhase::Respond {
                        response,
                        ran: i,
                        before,
                        after,
                    }
                }
                Ok(AttachResult::Pass { edit, before: b }) => {
                    if !edit.is_empty() {
                        if b { &mut before } else { &mut after }.push(edit);
                    }
                }
                Ok(AttachResult::Rewrite {
                    path,
                    edit,
                    before: b,
                }) => {
                    if !edit.is_empty() {
                        if b { &mut before } else { &mut after }.push(edit);
                    }
                    now.path = path;
                }
            }
        }
        RequestPhase::Continue {
            path: now.path,
            ran: self.attachments.len(),
            before,
            after,
        }
    }

    /// The response phase for the first `ran` attachments, in order, on the final status and
    /// headers (lower-case names): each sees the previous one's edits. `request.path` is the path
    /// that was answered. A `respond` replaces the response: its headers go over `base` (the
    /// headers every response of the server carries) and the body is the returned one.
    pub fn response(
        &self,
        request: &AttachedRequest,
        ran: usize,
        status: u16,
        headers: Vec<(String, String)>,
        base: &[(String, String)],
    ) -> ResponsePhase {
        let (mut status, mut headers, mut body) = (status, headers, None);
        for (i, a) in self.attachments.iter().enumerate().take(ran) {
            if !a.declaration.response {
                continue;
            }
            match self.call(i, request, Some((status, &headers))) {
                Err(f) => {
                    self.fail(&a.declaration, &f);
                    return ResponsePhase::Failed;
                }
                Ok(AttachResult::Respond(r)) => {
                    status = r.status;
                    headers = base.to_vec();
                    apply_header_edits(
                        &mut headers,
                        &[HeaderEdit {
                            set: r.headers,
                            remove: Vec::new(),
                        }],
                    );
                    body = Some(r.body);
                }
                Ok(AttachResult::Pass { edit, .. }) => apply_header_edits(&mut headers, &[edit]),
                // parse_attach_result refuses a rewrite in the response phase
                Ok(AttachResult::Rewrite { .. }) => {}
            }
        }
        ResponsePhase::Done {
            status,
            headers,
            body,
        }
    }
}

/// One `--attach` value (or one `attach:` entry of a servers file), parsed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttachSpec {
    /// The module file, as written.
    pub module: String,
    /// `@sha256:<hex>`: the digest the file must have.
    pub integrity: Option<String>,
    /// The text after the colon; handed to the module as it is.
    pub config: String,
    /// `phases=`: default both.
    pub request: bool,
    pub response: bool,
    /// `headers=sensitive`.
    pub sensitive_headers: bool,
    /// `cookies=set`.
    pub set_cookies: bool,
    /// `memory=<MiB>`, `timeout=<ms>`, `max-result=<bytes>`, `max-module=<bytes>` (None: the server's default).
    pub memory_mib: Option<usize>,
    pub timeout_ms: Option<u64>,
    pub max_result_bytes: Option<usize>,
    pub max_module_bytes: Option<usize>,
}

fn usage_error(message: String) -> SitefileError {
    SitefileError::plain(ErrorCode::E_USAGE, message)
}

const OPTIONS: &str = "headers=sensitive, cookies=set, phases=request|response|request+response, memory=<MiB>, timeout=<ms>, max-result=<bytes>, max-module=<bytes>";

/// A whole number from 1 to `max`, written in digits.
pub fn attach_number(flag: &str, what: &str, max: u64, value: &str) -> Result<u64> {
    let n = if !value.is_empty() && value.len() <= 10 && value.bytes().all(|b| b.is_ascii_digit()) {
        value.parse::<u64>().unwrap_or(0)
    } else {
        0
    };
    if n < 1 || n > max {
        return Err(usage_error(format!(
            "{flag} expects {what} from 1 to {max}, got '{value}'"
        )));
    }
    Ok(n)
}

/// Whether `s` is `sha256:` and 64 lower-case hex digits (an `--attach` or `integrity:` digest).
pub fn is_attach_digest(s: &str) -> bool {
    is_digest(s)
}

fn is_digest(s: &str) -> bool {
    s.strip_prefix("sha256:").is_some_and(|h| {
        h.len() == 64
            && h.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

/// Parse `<module>[@sha256:<digest>][,<option>=<value>]...[:<config>]`. The config starts at the
/// first `:` that is not the one of `@sha256:` (or of a Windows drive, `C:\`), and is taken as it
/// is, colons and commas included; so a module path with a `,` or a `:` cannot be written here
/// (the servers file can name any path).
pub fn parse_attach_spec(spec: &str) -> Result<AttachSpec> {
    let b = spec.as_bytes();
    let mut from = if b.len() >= 3
        && b[0].is_ascii_alphabetic()
        && b[1] == b':'
        && matches!(b[2], b'\\' | b'/')
    {
        2
    } else {
        0
    };
    let colon = loop {
        match spec[from..].find(':').map(|i| i + from) {
            Some(i) if spec[..i].ends_with("@sha256") => from = i + 1,
            other => break other,
        }
    };
    let (head, config) = match colon {
        Some(i) => (&spec[..i], &spec[i + 1..]),
        None => (spec, ""),
    };
    let mut parts = head.split(',');
    let first = parts.next().unwrap_or("");
    let (module, integrity) = match first.rfind("@sha256:") {
        Some(at) => (&first[..at], Some(&first[at + 1..])),
        None => (first, None),
    };
    if module.is_empty() {
        return Err(usage_error(format!(
            "--attach expects <module.wasm>[@sha256:<digest>][,option=value...][:<config>], got '{spec}'"
        )));
    }
    if let Some(d) = integrity.filter(|d| !is_digest(d)) {
        return Err(usage_error(format!(
            "--attach {module}: a digest is sha256: and 64 hex digits, got '{d}'"
        )));
    }
    let mut out = AttachSpec {
        module: module.to_string(),
        integrity: integrity.map(str::to_string),
        config: config.to_string(),
        request: true,
        response: true,
        sensitive_headers: false,
        set_cookies: false,
        memory_mib: None,
        timeout_ms: None,
        max_result_bytes: None,
        max_module_bytes: None,
    };
    for option in parts {
        let (key, value) = option.split_once('=').unwrap_or((option, ""));
        let flag = format!("--attach {module}: {key}");
        match (key, value) {
            ("headers", "sensitive") => out.sensitive_headers = true,
            ("cookies", "set") => out.set_cookies = true,
            ("phases", "request" | "response" | "request+response") => {
                out.request = value != "response";
                out.response = value != "request";
            }
            ("memory", v) => {
                out.memory_mib = Some(attach_number(&flag, "a number of MiB", 4096, v)? as usize)
            }
            ("timeout", v) => {
                out.timeout_ms = Some(attach_number(&flag, "a number of milliseconds", 600000, v)?)
            }
            ("max-result", v) => {
                out.max_result_bytes =
                    Some(attach_number(&flag, "a number of bytes", 67108864, v)? as usize)
            }
            ("max-module", v) => {
                out.max_module_bytes =
                    Some(attach_number(&flag, "a number of bytes", 67108864, v)? as usize)
            }
            _ => {
                return Err(usage_error(format!(
                    "--attach {module}: unknown option '{option}' ({OPTIONS})"
                )))
            }
        }
    }
    Ok(out)
}

/// One attachment as a server record keeps it (`attach` in `$SITEFILE_HOME/servers/<id>.json`,
/// #374): `module` (an absolute path, or the name of an attachment the image suggests), then only
/// what differs from the defaults: `integrity`, `config`, `phases` (`request` or `response`),
/// `headers` (`sensitive`), `cookies` (`set`), `memory`, `timeout`, `maxResult`, `maxModule`.
/// `with_config` false leaves `config` out: what `servers --json` shows, since a config may hold
/// keys (the record itself is a private file).
pub fn attach_record(spec: &AttachSpec, with_config: bool) -> Value {
    let mut m = serde_json::Map::new();
    m.insert("module".into(), Value::String(spec.module.clone()));
    if let Some(i) = &spec.integrity {
        m.insert("integrity".into(), Value::String(i.clone()));
    }
    if with_config && !spec.config.is_empty() {
        m.insert("config".into(), Value::String(spec.config.clone()));
    }
    if spec.request != spec.response {
        m.insert(
            "phases".into(),
            Value::String(if spec.request { "request" } else { "response" }.into()),
        );
    }
    if spec.sensitive_headers {
        m.insert("headers".into(), Value::String("sensitive".into()));
    }
    if spec.set_cookies {
        m.insert("cookies".into(), Value::String("set".into()));
    }
    let mut num = |k: &str, n: Option<u64>| {
        if let Some(n) = n {
            m.insert(k.into(), Value::from(n));
        }
    };
    num("memory", spec.memory_mib.map(|n| n as u64));
    num("timeout", spec.timeout_ms);
    num("maxResult", spec.max_result_bytes.map(|n| n as u64));
    num("maxModule", spec.max_module_bytes.map(|n| n as u64));
    Value::Object(m)
}

/// An attachment of a server record ([`attach_record`]) as a spec; `None` for an entry that is not
/// one (a record written by hand).
pub fn attach_of_record(v: &Value) -> Option<AttachSpec> {
    let m = v.as_object()?;
    let text = |k: &str| m.get(k).and_then(Value::as_str);
    let num = |k: &str| m.get(k).and_then(Value::as_u64);
    let phases = text("phases");
    Some(AttachSpec {
        module: text("module")?.to_string(),
        integrity: text("integrity").map(str::to_string),
        config: text("config").unwrap_or("").to_string(),
        request: phases != Some("response"),
        response: phases != Some("request"),
        sensitive_headers: text("headers") == Some("sensitive"),
        set_cookies: text("cookies") == Some("set"),
        memory_mib: num("memory").map(|n| n as usize),
        timeout_ms: num("timeout"),
        max_result_bytes: num("maxResult").map(|n| n as usize),
        max_module_bytes: num("maxModule").map(|n| n as usize),
    })
}

/// `#[serde(with = "crate::attach::attach_records")]`: a list of specs as the record's
/// [`attach_record`] objects.
pub mod attach_records {
    use super::{attach_of_record, attach_record, AttachSpec};
    use serde::{Deserialize, Deserializer, Serialize, Serializer};
    use serde_json::Value;

    pub fn serialize<S: Serializer>(specs: &[AttachSpec], s: S) -> Result<S::Ok, S::Error> {
        specs
            .iter()
            .map(|a| attach_record(a, true))
            .collect::<Vec<Value>>()
            .serialize(s)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<AttachSpec>, D::Error> {
        let list = Vec::<Value>::deserialize(d)?;
        list.iter()
            .map(|v| {
                attach_of_record(v)
                    .ok_or_else(|| serde::de::Error::custom("an attach entry needs a module"))
            })
            .collect()
    }
}

/// A spec whose module path is made absolute against `dir` (a name the image suggests is left as
/// it is): what a detached server records, since its worker runs elsewhere.
pub fn attach_resolved(spec: &AttachSpec, dir: &std::path::Path) -> AttachSpec {
    let mut out = spec.clone();
    if is_module_path(&spec.module) {
        out.module = crate::export::exporter::resolve_path(&dir.join(&spec.module))
            .display()
            .to_string();
    }
    out
}

/// Whether a module spec names a file (a path, or a name ending in `.wasm`) rather than an
/// attachment an image suggests.
pub fn is_module_path(module: &str) -> bool {
    module.contains(['/', '\\']) || module.to_ascii_lowercase().ends_with(".wasm")
}

/// The name an attachment is logged and listed under: its file name without `.wasm`.
pub fn attachment_name(module: &str) -> String {
    let base = module.rsplit(['/', '\\']).next().unwrap_or(module);
    let stem = if base.to_ascii_lowercase().ends_with(".wasm") {
        &base[..base.len() - 5]
    } else {
        base
    };
    // Per UTF-16 code unit, as the TypeScript twin's regular expression replaces.
    let name: String = stem
        .chars()
        .flat_map(|c| {
            let ok = c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-');
            std::iter::repeat_n(if ok { c } else { '_' }, if ok { 1 } else { c.len_utf16() })
        })
        .collect();
    if name.is_empty() {
        "attachment".into()
    } else {
        name
    }
}

/// One attachment of a running server: what `servers --json` and the server record say about it
/// (never its config).
#[derive(Debug, Clone)]
pub struct LoadedAttachment {
    pub name: String,
    /// The module file, absolute; for an attachment the served image suggests, its path inside
    /// the image (`/_attach/x.wasm`).
    pub file: std::path::PathBuf,
    /// It came from the served image, by name.
    pub suggested: bool,
    pub digest: String,
    pub pinned: bool,
}

/// What an image says about attachments: its labels, and its files.
#[derive(Clone, Copy)]
pub struct ImageSuggestions<'a> {
    pub labels: &'a std::collections::BTreeMap<String, String>,
    pub tree: &'a crate::tree::Tree,
}

/// An attachment an image suggests with `dev.sitefile.attach.<name>.*` labels. A suggestion is
/// never applied by itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttachSuggestion {
    pub name: String,
    /// `dev.sitefile.attach.<name>.digest`: `sha256:<hex>` of the module.
    pub digest: String,
    /// `dev.sitefile.attach.<name>.file`: a path under `/_attach/` inside the image.
    pub file: String,
    /// `dev.sitefile.attach.<name>.about`, made printable (at most 120 characters).
    pub about: Option<String>,
}

const LABEL_PREFIX: &str = "dev.sitefile.attach.";

/// `^[a-z0-9][a-z0-9_-]{0,62}$`
fn is_suggestion_name(n: &str) -> bool {
    let b = n.as_bytes();
    let alnum = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    !b.is_empty()
        && b.len() <= 63
        && alnum(b[0])
        && b.iter().all(|&c| alnum(c) || matches!(c, b'_' | b'-'))
}

/// The attachments `labels` suggest, by name. A suggestion needs a name of lower-case letters,
/// digits, `_` and `-`, a `digest` that is a sha256 and a `file` under `/_attach/`; anything else
/// is not one (an image's labels are not trusted to be well formed, and nothing of a malformed
/// one is printed).
pub fn attach_suggestions(
    labels: &std::collections::BTreeMap<String, String>,
) -> Vec<AttachSuggestion> {
    let mut names = std::collections::BTreeSet::new();
    for key in labels.keys() {
        if let Some((name, _)) = key
            .strip_prefix(LABEL_PREFIX)
            .and_then(|rest| rest.rsplit_once('.'))
        {
            if is_suggestion_name(name) {
                names.insert(name.to_string());
            }
        }
    }
    let mut out = Vec::new();
    for name in names {
        let (Some(digest), Some(file)) = (
            labels.get(&format!("{LABEL_PREFIX}{name}.digest")),
            labels.get(&format!("{LABEL_PREFIX}{name}.file")),
        ) else {
            continue;
        };
        if !is_digest(digest) || !file.starts_with("/_attach/") || file.contains(['?', '#', '%']) {
            continue;
        }
        let Some(segs) = crate::server::safe_segments(file) else {
            continue;
        };
        if segs.len() < 2 || segs[0] != "_attach" {
            continue;
        }
        let about = labels
            .get(&format!("{LABEL_PREFIX}{name}.about"))
            .map(|a| {
                a.chars()
                    .map(|c| if (' '..='~').contains(&c) { c } else { '?' })
                    .take(120)
                    .collect::<String>()
            })
            .filter(|a| !a.is_empty());
        out.push(AttachSuggestion {
            name,
            digest: digest.clone(),
            file: format!("/{}", segs.join("/")),
            about,
        });
    }
    out
}

/// The line `serve` prints for a suggestion it does not apply.
pub fn suggestion_note(s: &AttachSuggestion) -> String {
    format!(
        "this image suggests the attachment '{}' ({}){}; it runs only with --attach {}",
        s.name,
        s.digest,
        s.about
            .as_ref()
            .map(|a| format!(": {a}"))
            .unwrap_or_default(),
        s.name
    )
}

/// What [`load_attachments`] is told besides the specs.
#[derive(Default)]
pub struct LoadAttachmentsOptions<'a> {
    /// `--attach-memory`, `--attach-timeout`: the defaults of attachments that do not set their own.
    pub memory_mib: Option<usize>,
    pub timeout_ms: Option<u64>,
    /// Where relative module paths start (None: the current directory).
    pub cwd: Option<&'a std::path::Path>,
    pub warn: Option<&'a dyn Fn(&str)>,
    /// `error[E_ATTACHMENT]: …` lines, once per attachment and kind of failure.
    pub log: Option<LogFn>,
    /// The served image, when the source is one: what `--attach <name>` (no path) is looked up in.
    pub image: Option<ImageSuggestions<'a>>,
}

/// Read, check and compile the modules of `specs` (application order) and return the chain a
/// server runs, with what to list about each. Fails closed: a module that is missing, too large,
/// not WebAssembly, importing anything, without the ABI's exports or not the pinned digest is an
/// error, and no server starts. A module without a digest is a warning that names it.
pub fn load_attachments(
    specs: &[AttachSpec],
    options: LoadAttachmentsOptions,
) -> Result<(AttachmentChain, Vec<LoadedAttachment>)> {
    let mut list = Vec::new();
    let mut attachments = Vec::new();
    let declare = |name: &str, spec: &AttachSpec| AttachmentDeclaration {
        name: name.to_string(),
        config: spec.config.clone(),
        request: spec.request,
        response: spec.response,
        sensitive_headers: spec.sensitive_headers,
        set_cookies: spec.set_cookies,
        limits: AttachmentLimits {
            memory_mib: spec
                .memory_mib
                .or(options.memory_mib)
                .unwrap_or(ATTACH_MEMORY_MIB),
            timeout_ms: spec
                .timeout_ms
                .or(options.timeout_ms)
                .unwrap_or(ATTACH_TIMEOUT_MS),
            max_result_bytes: spec.max_result_bytes.unwrap_or(ATTACH_MAX_RESULT),
        },
    };
    for spec in specs {
        if !is_module_path(&spec.module) {
            // A bare name: an attachment the served image suggests. Its labels pin it; the
            // operator still names it.
            let name = spec.module.as_str();
            let suggested = options
                .image
                .map(|i| attach_suggestions(i.labels))
                .unwrap_or_default();
            let Some(s) = suggested.iter().find(|x| x.name == name) else {
                let shown = attachment_name(name);
                return Err(SitefileError::plain(
                    ErrorCode::E_NOT_FOUND,
                    if options.image.is_none() {
                        format!("attachment '{shown}': '{name}' is not a module file, and only an image suggests attachments by name; to attach a file, write its path (./{name}.wasm)")
                    } else {
                        let others = if suggested.is_empty() {
                            String::new()
                        } else {
                            format!(
                                " (it suggests: {})",
                                suggested
                                    .iter()
                                    .map(|x| x.name.as_str())
                                    .collect::<Vec<_>>()
                                    .join(", ")
                            )
                        };
                        format!("attachment '{shown}': the image suggests no attachment '{name}'{others}; to attach a file, write its path (./{name}.wasm)")
                    },
                ));
            };
            let Some(node) = options.image.and_then(|i| i.tree.get(&s.file)) else {
                return Err(refuse(
                    name,
                    format!(
                        "the image's label names {}, which is not a file of the image",
                        s.file
                    ),
                ));
            };
            let max = spec.max_module_bytes.unwrap_or(ATTACH_MAX_MODULE);
            let actual = sha256(&node.bytes);
            if actual != s.digest {
                return Err(SitefileError::plain(
                    ErrorCode::E_INTEGRITY,
                    format!(
                        "attachment '{name}': integrity mismatch: the image's label says {}, its file {} is {actual}",
                        s.digest, s.file
                    ),
                ));
            }
            let module =
                check_attachment_module(name, &node.bytes, spec.integrity.as_deref(), Some(max))?;
            list.push(LoadedAttachment {
                name: name.to_string(),
                file: std::path::PathBuf::from(&s.file),
                suggested: true,
                digest: module.digest.clone(),
                pinned: true,
            });
            attachments.push(Attachment {
                declaration: declare(name, spec),
                module,
            });
            continue;
        }
        let name = attachment_name(&spec.module);
        let file = {
            let p = std::path::Path::new(&spec.module);
            if p.is_absolute() {
                p.to_path_buf()
            } else {
                match options.cwd {
                    Some(c) => c.join(p),
                    None => std::env::current_dir().unwrap_or_default().join(p),
                }
            }
        };
        let max = spec.max_module_bytes.unwrap_or(ATTACH_MAX_MODULE);
        let Ok(meta) = std::fs::metadata(&file) else {
            return Err(SitefileError::plain(
                ErrorCode::E_NOT_FOUND,
                format!("attachment '{name}': '{}' does not exist", spec.module),
            ));
        };
        if !meta.is_file() {
            return Err(refuse(&name, format!("'{}' is not a file", spec.module)));
        }
        if meta.len() > max as u64 {
            return Err(refuse(
                &name,
                format!(
                    "the module is {} bytes, more than the {max} allowed",
                    meta.len()
                ),
            ));
        }
        let bytes = std::fs::read(&file).map_err(|_| {
            SitefileError::plain(
                ErrorCode::E_NOT_FOUND,
                format!("attachment '{name}': '{}' does not exist", spec.module),
            )
        })?;
        let module = check_attachment_module(&name, &bytes, spec.integrity.as_deref(), Some(max))?;
        if spec.integrity.is_none() {
            if let Some(warn) = options.warn {
                warn(&format!(
                    "attachment '{name}' has no digest, so {} is trusted as it is (pin it as {}@{})",
                    spec.module, spec.module, module.digest
                ));
            }
        }
        list.push(LoadedAttachment {
            name: name.clone(),
            file,
            suggested: false,
            digest: module.digest.clone(),
            pinned: spec.integrity.is_some(),
        });
        attachments.push(Attachment {
            declaration: declare(&name, spec),
            module,
        });
    }
    Ok((AttachmentChain::new(attachments, options.log), list))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::{
        handle_site_request, listen_handler, respond_site_request, site_handler, Response,
        SiteHandler, SiteRequest, SiteRules, SiteServerOptions, ERROR_PAGE,
    };
    use crate::tree::{make_file, Tree};
    use std::collections::HashMap;
    use std::io::{Read, Write};
    use std::path::{Path, PathBuf};

    fn root() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .to_path_buf()
    }
    fn probe_path() -> String {
        root()
            .join("test/fixtures/attach/probe.wasm")
            .display()
            .to_string()
    }
    fn plugin_fixture(name: &str) -> Vec<u8> {
        std::fs::read(
            root()
                .join("test/fixtures/wasm")
                .join(format!("{name}.wasm")),
        )
        .unwrap()
    }
    fn site() -> Tree {
        let files = [
            ("/index.html", "<h1>home</h1>"),
            ("/secret.txt", "the file\n"),
            ("/fr/index.html", "<h1>accueil</h1>"),
            ("/new.html", "<h1>new</h1>"),
            ("/404.html", "<h1>not here</h1>"),
            ("/_redirects", "/old /new 301\n/moved/* /fr/:splat 200\n"),
            ("/_headers", "/*\n  x-from: site\n  x-keep: site\n"),
        ];
        Tree::from_files(
            files
                .iter()
                .map(|(p, c)| (p.to_string(), make_file(c.as_bytes().to_vec(), "t", 0o644))),
        )
        .unwrap()
    }
    type Log = Arc<Mutex<Vec<String>>>;

    /// A long time limit unless a test is about the limit: this machine may be busy.
    const SLOW: u64 = 20_000;

    fn spec(config: &str) -> AttachSpec {
        AttachSpec {
            module: probe_path(),
            integrity: None,
            config: config.to_string(),
            request: true,
            response: true,
            sensitive_headers: false,
            set_cookies: false,
            memory_mib: None,
            timeout_ms: Some(SLOW),
            max_result_bytes: None,
            max_module_bytes: None,
        }
    }

    /// Options with one probe attachment per spec, in order, and what they logged.
    fn probes(specs: Vec<AttachSpec>, mut options: SiteServerOptions) -> (SiteServerOptions, Log) {
        let log: Log = Arc::new(Mutex::new(Vec::new()));
        let l2 = log.clone();
        let (chain, _) = load_attachments(
            &specs,
            LoadAttachmentsOptions {
                log: Some(Arc::new(move |l: &str| {
                    l2.lock().unwrap().push(l.to_string())
                })),
                ..Default::default()
            },
        )
        .unwrap();
        options.attachments = Some(Arc::new(chain));
        (options, log)
    }
    fn get(options: &SiteServerOptions, target: &str) -> Response {
        handle_site_request(&site(), options, "GET", target, &HashMap::new())
    }
    fn body(r: &Response) -> String {
        String::from_utf8_lossy(&r.body[..]).into_owned()
    }
    fn raw(json: &str) -> String {
        format!("raw={json}")
    }

    #[test]
    fn attach_specs() {
        let d = format!("sha256:{}", "ab".repeat(32));
        let s = parse_attach_spec("./gate.wasm").unwrap();
        assert_eq!(
            (s.module.as_str(), s.config.as_str(), s.request, s.response),
            ("./gate.wasm", "", true, true)
        );
        assert!(s.integrity.is_none() && !s.sensitive_headers && !s.set_cookies);
        let s = parse_attach_spec(&format!(
            "./gate.wasm@{d},headers=sensitive,cookies=set,phases=request,memory=8,timeout=200,max-result=4096,max-module=100000:keys=a:b,c;;x=1"
        ))
        .unwrap();
        assert_eq!(
            s,
            AttachSpec {
                module: "./gate.wasm".into(),
                integrity: Some(d.clone()),
                config: "keys=a:b,c;;x=1".into(),
                request: true,
                response: false,
                sensitive_headers: true,
                set_cookies: true,
                memory_mib: Some(8),
                timeout_ms: Some(200),
                max_result_bytes: Some(4096),
                max_module_bytes: Some(100000),
            }
        );
        assert!(!parse_attach_spec("a.wasm,phases=response").unwrap().request);
        assert_eq!(
            parse_attach_spec("a.wasm,phases=request+response:")
                .unwrap()
                .config,
            ""
        );
        assert_eq!(
            parse_attach_spec("C:\\mods\\a.wasm:cfg").unwrap().module,
            "C:\\mods\\a.wasm"
        );
        assert_eq!(
            parse_attach_spec(&format!("a.wasm@{d}:x")).unwrap().config,
            "x"
        );
        for (spec, message) in [
            (":config", "--attach expects <module.wasm>[@sha256:<digest>][,option=value...][:<config>], got ':config'"),
            ("a.wasm@sha256:abc", "--attach a.wasm: a digest is sha256: and 64 hex digits, got 'sha256:abc'"),
            ("a.wasm,headers=all", "--attach a.wasm: unknown option 'headers=all' (headers=sensitive, cookies=set, phases=request|response|request+response, memory=<MiB>, timeout=<ms>, max-result=<bytes>, max-module=<bytes>)"),
            ("a.wasm,memory=0", "--attach a.wasm: memory expects a number of MiB from 1 to 4096, got '0'"),
            ("a.wasm,timeout=1e3", "--attach a.wasm: timeout expects a number of milliseconds from 1 to 600000, got '1e3'"),
        ] {
            let e = parse_attach_spec(spec).unwrap_err();
            assert_eq!(e.code, ErrorCode::E_USAGE, "{spec}");
            assert_eq!(e.message(), message, "{spec}");
        }
        assert_eq!(attachment_name("./mods/My Gate.WASM"), "My_Gate");
        assert!(!is_module_path("gate") && is_module_path("gate.wasm") && is_module_path("./gate"));
        assert_eq!(safe_rewrite("/a/%62/").as_deref(), Some("/a/b/"));
        assert_eq!(safe_rewrite("/a/../b"), None);
    }

    #[test]
    fn module_checks() {
        let probe = std::fs::read(probe_path()).unwrap();
        let digest = sha256(&probe);
        assert_eq!(
            check_attachment_module("probe", &probe, Some(&digest), None)
                .unwrap()
                .digest,
            digest
        );
        let refused = |r: Result<AttachmentModule>, code: ErrorCode, message: &str| {
            let e = r.unwrap_err();
            assert_eq!(e.code, code, "{}", e.message());
            assert_eq!(e.message(), message);
        };
        let other = sha256(b"other");
        refused(
            check_attachment_module("probe", &probe, Some(&other), None),
            ErrorCode::E_INTEGRITY,
            &format!("attachment 'probe': integrity mismatch: expected {other}, got {digest}"),
        );
        refused(
            check_attachment_module("probe", &probe, None, Some(1000)),
            ErrorCode::E_ATTACHMENT,
            &format!(
                "attachment 'probe': the module is {} bytes, more than the 1000 allowed",
                probe.len()
            ),
        );
        refused(
            check_attachment_module("x", b"not wasm", None, None),
            ErrorCode::E_ATTACHMENT,
            "attachment 'x': not a valid WebAssembly module",
        );
        refused(
            check_attachment_module("x", &[0, 97, 115, 109, 1, 0, 0, 0], None, None),
            ErrorCode::E_ATTACHMENT,
            "attachment 'x': an attachment must export memory 'memory'",
        );
        // A module that imports anything cannot be attached, whatever it exports.
        refused(
            check_attachment_module("x", &plugin_fixture("imports"), None, None),
            ErrorCode::E_ATTACHMENT,
            "attachment 'x': an attachment can't import anything, so it can't reach files, the network or the clock; this module imports env.now (function)",
        );
        // The memory limit is per memory: a module may have one (this one asks for 128 MiB more).
        refused(
            check_attachment_module("x", &plugin_fixture("attach-memories"), None, None),
            ErrorCode::E_ATTACHMENT,
            "attachment 'x': an attachment may have one memory; this module has 3",
        );
        // A build plugin is not an attachment.
        refused(
            check_attachment_module("x", &plugin_fixture("const"), None, None),
            ErrorCode::E_ATTACHMENT,
            "attachment 'x': an attachment must export function 'sitefile_attach' (it exports sitefile_transform: it is a build plugin, for PLUGIN and TRANSFORM)",
        );
        let e = load_attachments(
            &[parse_attach_spec("./no-such.wasm").unwrap()],
            LoadAttachmentsOptions::default(),
        )
        .unwrap_err();
        assert_eq!(e.code, ErrorCode::E_NOT_FOUND);
        assert_eq!(
            e.message(),
            "attachment 'no-such': './no-such.wasm' does not exist"
        );
        // No digest: the server starts, and says which digest would pin the file.
        let warnings = Mutex::new(Vec::new());
        let warn = |m: &str| warnings.lock().unwrap().push(m.to_string());
        let (chain, list) = load_attachments(
            &[parse_attach_spec(&probe_path()).unwrap()],
            LoadAttachmentsOptions {
                warn: Some(&warn),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(chain.len(), 1);
        assert_eq!(
            *warnings.lock().unwrap(),
            [format!(
                "attachment 'probe' has no digest, so {p} is trusted as it is (pin it as {p}@{digest})",
                p = probe_path()
            )]
        );
        assert_eq!(
            (
                list[0].name.as_str(),
                list[0].digest.as_str(),
                list[0].pinned
            ),
            ("probe", digest.as_str(), false)
        );
    }

    #[test]
    fn what_an_attachment_is_given() {
        let mut sensitive = spec("request@saw=x-saw-all");
        sensitive.sensitive_headers = true;
        let (options, log) = probes(
            vec![
                spec("saw=x-saw"),
                sensitive,
                spec("request@client=x-client"),
            ],
            SiteServerOptions {
                base: Some(Arc::new(|| Some("/docs/".to_string()))),
                ..Default::default()
            },
        );
        let headers: HashMap<String, String> = [
            ("accept-language", "fr"),
            ("authorization", "Basic eDp5"),
            ("cookie", "k=v"),
            ("proxy-authorization", "x"),
            ("x-api-key", "k1"),
        ]
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        let tree = site();
        let rules = SiteRules::from_tree(&tree);
        let r = respond_site_request(
            &tree,
            &rules,
            &options,
            false,
            &SiteRequest {
                method: "GET",
                target: "/docs/fr/?a=1&b=2",
                headers: &headers,
                remote_address: Some("203.0.113.9"),
            },
        );
        assert_eq!(r.status, 200);
        // The same line as test/attach.test.ts: the response phase ran last.
        assert_eq!(
            r.header("x-saw"),
            Some("response GET path=/fr/ raw=/docs/fr/ query=a=1&b=2 headers=accept-language,x-api-key random=true now=true status=200 response=accept-ranges,cache-control,content-length,content-type,etag,x-content-type-options,x-from,x-keep,x-saw,x-saw-all,x-client")
        );
        assert_eq!(
            r.header("x-saw-all"),
            Some("request GET path=/fr/ raw=/docs/fr/ query=a=1&b=2 headers=accept-language,authorization,cookie,proxy-authorization,x-api-key random=true now=true")
        );
        assert_eq!(r.header("x-client"), Some("203.0.113.9"));
        assert_eq!(get(&options, "/docs/fr/").header("x-client"), Some("-"));
        assert!(log.lock().unwrap().is_empty());
    }

    #[test]
    fn pass_rewrite_and_respond() {
        // set and remove win over _headers and built-in headers; "before" puts a default under them
        let (options, _) = probes(
            vec![
                spec(&raw(
                    r#"{"pass":true,"set":[["X-From"," attachment "],["x-new","a"],["x-new","b"]],"remove":["x-keep","Access-Control-Allow-Origin"]}"#,
                )),
                spec(&format!(
                    "request@{}",
                    raw(
                        r#"{"pass":true,"before":true,"set":[["x-keep","default"],["x-only","default"]]}"#
                    )
                )),
            ],
            SiteServerOptions {
                cors: true,
                ..Default::default()
            },
        );
        let r = get(&options, "/secret.txt");
        assert_eq!(body(&r), "the file\n");
        assert_eq!(r.header("x-from"), Some("attachment"));
        assert_eq!(r.header("x-new"), Some("a, b"));
        assert_eq!(r.header("x-keep"), None, "removed after _headers set it");
        assert_eq!(r.header("x-only"), Some("default"));
        assert_eq!(r.header("access-control-allow-origin"), None);

        // the root path keeps its meaning with a chain in the way (`/index.html`, not a redirect)
        let r = get(&options, "/");
        assert_eq!((r.status, body(&r).as_str()), (200, "<h1>home</h1>"));

        // a rewrite is what the next attachment, _redirects, _headers and the lookup see
        let (options, _) = probes(
            vec![
                spec(&format!(
                    "at=/a@request@{};;at=/b@request@{};;at=/c@request@{}",
                    raw(r#"{"rewrite":"/fr/"}"#),
                    raw(r#"{"rewrite":"/old"}"#),
                    raw(r#"{"rewrite":"/moved/index.html"}"#)
                )),
                spec("request@saw=x-saw"),
            ],
            SiteServerOptions::default(),
        );
        let r = get(&options, "/a?x=1");
        assert_eq!(body(&r), "<h1>accueil</h1>");
        assert_eq!(
            r.header("x-saw"),
            Some("request GET path=/fr/ raw=/a query=x=1 headers= random=true now=true")
        );
        assert_eq!(r.header("x-from"), Some("site"));
        let r = get(&options, "/b");
        assert_eq!((r.status, r.header("location")), (301, Some("/new")));
        assert_eq!(body(&get(&options, "/c")), "<h1>accueil</h1>");

        // respond stops the chain; the earlier attachment still gets its response phase
        let (options, _) = probes(
            vec![
                spec("response@saw=x-first"),
                spec(&format!(
                    "request@{};;response@saw=x-self",
                    raw(r#"{"respond":{"status":403,"headers":[["x-why","gate"]],"text":"no\n"}}"#)
                )),
                spec("saw=x-later"),
            ],
            SiteServerOptions::default(),
        );
        let r = get(&options, "/secret.txt");
        assert_eq!((r.status, body(&r).as_str()), (403, "no\n"));
        assert_eq!(r.header("content-type"), Some("text/plain; charset=utf-8"));
        assert_eq!(r.header("content-length"), Some("3"));
        assert_eq!(r.header("x-why"), Some("gate"));
        assert!(r
            .header("x-first")
            .is_some_and(|l| l.contains(" status=403 ")));
        assert_eq!((r.header("x-self"), r.header("x-later")), (None, None));
        assert_eq!(r.header("x-from"), None, "_headers is not consulted");
    }

    #[test]
    fn fail_closed() {
        let cases: Vec<(String, &str, u64, usize)> = vec![
            ("trap".into(), "the module trapped", SLOW, 64),
            ("loop".into(), "timed out after 150 ms", 150, 64),
            ("grow=8".into(), "used more than 4 MiB of memory", SLOW, 4),
            ("big=1048577".into(), "the result is larger than 1048576 bytes", SLOW, 64),
            ("outside".into(), "sitefile_attach returned a result outside memory", SLOW, 64),
            ("raw=nope".into(), "the result is not UTF-8 JSON", SLOW, 64),
            ("raw=[]".into(), "the result is invalid: it must be a JSON object", SLOW, 64),
            (raw(r#"{"error":"config: missing key\u0007"}"#), "the module reported: config: missing key?", SLOW, 64),
            (raw(r#"{"pass":true,"rewrite":"/x"}"#), "the result is invalid: it must have exactly one of \"pass\", \"rewrite\", \"respond\" or \"error\"", SLOW, 64),
            (raw(r#"{"pass":false}"#), "the result is invalid: \"pass\" must be true", SLOW, 64),
            (raw(r#"{"pass":true,"extra":1}"#), "the result is invalid: \"extra\" is not a field of a \"pass\" result", SLOW, 64),
            (raw(r#"{"pass":true,"set":[["content-length","0"]]}"#), "the result is invalid: the header 'content-length' is the server's own", SLOW, 64),
            (raw(r#"{"pass":true,"remove":["X-Sitefile-Server"]}"#), "the result is invalid: the header 'x-sitefile-server' is the server's own", SLOW, 64),
            (raw(r#"{"pass":true,"set":[["x-sitefile-proof","00"]]}"#), "the result is invalid: the header 'x-sitefile-proof' is the server's own", SLOW, 64),
            (raw(r#"{"pass":true,"set":[["set-cookie","a=b"]]}"#), "the result is invalid: 'set-cookie' needs the attachment to be declared with cookies=set", SLOW, 64),
            (raw(r#"{"pass":true,"set":[["x-a","b\r\nx-injected: 1"]]}"#), "the result is invalid: the value of 'x-a' must be printable ASCII", SLOW, 64),
            (raw(r#"{"pass":true,"set":[["x a","b"]]}"#), "the result is invalid: a name in \"set\" is not a header name", SLOW, 64),
            (raw(r#"{"pass":true,"set":{"x-a":"b"}}"#), "the result is invalid: \"set\" must be a list of [name, value] pairs", SLOW, 64),
            (raw(r#"{"rewrite":"/../secret.txt"}"#), "the result is invalid: \"rewrite\" must be a path inside the site, starting with \"/\"", SLOW, 64),
            (raw(r#"{"rewrite":"/%2e%2e/secret.txt"}"#), "the result is invalid: \"rewrite\" must be a path inside the site, starting with \"/\"", SLOW, 64),
            (raw(r#"{"rewrite":"secret.txt"}"#), "the result is invalid: \"rewrite\" must be a path inside the site, starting with \"/\"", SLOW, 64),
            (raw(r#"{"rewrite":7}"#), "the result is invalid: \"rewrite\" must be a path", SLOW, 64),
            (raw(r#"{"respond":{"status":99}}"#), "the result is invalid: \"status\" must be a whole number from 200 to 599", SLOW, 64),
            (raw(r#"{"respond":{"status":200,"text":"a","bytes":"YQ=="}}"#), "the result is invalid: \"respond\" takes \"text\" or \"bytes\", not both", SLOW, 64),
            (raw(r#"{"respond":{"status":200,"bytes":"not base64!"}}"#), "the result is invalid: \"bytes\" must be a base64 string", SLOW, 64),
            (raw(r#"{"respond":{"status":304,"text":"body"}}"#), "the result is invalid: a 304 response has no body", SLOW, 64),
            (raw(r#"{"respond":{"status":200,"body":"x"}}"#), "the result is invalid: \"body\" is not a field of \"respond\"", SLOW, 64),
            (format!("response@{}", raw(r#"{"pass":true,"before":true}"#)), "the result is invalid: \"before\" has no meaning in the response phase", SLOW, 64),
            (format!("response@{}", raw(r#"{"rewrite":"/x"}"#)), "the result is invalid: \"rewrite\" is for the request phase", SLOW, 64),
        ];
        for (config, message, timeout, memory) in cases {
            let mut s = spec(&config);
            s.timeout_ms = Some(timeout);
            s.memory_mib = Some(memory);
            let (options, log) = probes(vec![s], SiteServerOptions::default());
            for _ in 0..2 {
                let r = get(&options, "/secret.txt");
                assert_eq!(r.status, 500, "{config}");
                assert_eq!(body(&r), ERROR_PAGE, "{config}");
                assert_eq!(r.header("etag"), None, "{config}");
            }
            assert_eq!(
                *log.lock().unwrap(),
                [format!(
                    "error[E_ATTACHMENT]: attachment 'probe': {message}"
                )],
                "{config}"
            );
        }
        // Within its limits the same module passes.
        let mut s = spec("grow=2");
        s.memory_mib = Some(8);
        let (options, _) = probes(vec![s], SiteServerOptions::default());
        let r = get(&options, "/secret.txt");
        assert_eq!((r.status, r.header("x-grew")), (200, Some("true")));
        // cookies=set is what lets a module set a cookie.
        let mut s = spec(&format!(
            "request@{}",
            raw(r#"{"pass":true,"set":[["set-cookie","a=b"],["set-cookie","c=d"]]}"#)
        ));
        s.set_cookies = true;
        let (options, _) = probes(vec![s], SiteServerOptions::default());
        let cookies: Vec<String> = get(&options, "/secret.txt")
            .headers
            .into_iter()
            .filter(|(n, _)| n == "set-cookie")
            .map(|(_, v)| v)
            .collect();
        assert_eq!(cookies, ["a=b", "c=d"]);
    }

    #[test]
    fn the_store_allows_one_memory_whatever_the_checks_let_through() {
        // The checks refuse a module with several memories before a server starts; were one to get
        // past them, the store's limits still refuse to create more than one memory.
        let bytes = plugin_fixture("attach-memories");
        let module = AttachmentModule {
            digest: sha256(&bytes),
            module: Module::new(engine(), &bytes).unwrap(),
        };
        let f = run_attachment(&module, b"{}", &AttachmentLimits::default()).unwrap_err();
        assert_eq!((f.kind, f.message.as_str()), ("trap", TRAPPED), "{f:?}");
        // One memory under the limit runs.
        let probe =
            check_attachment_module("probe", &std::fs::read(probe_path()).unwrap(), None, None)
                .unwrap();
        let request = attach_request_json(
            &AttachmentDeclaration::new("probe", ""),
            &AttachedRequest {
                method: "GET".into(),
                path: "/".into(),
                raw_path: "/".into(),
                query: String::new(),
                headers: Vec::new(),
                remote_address: None,
            },
            "00",
            0,
            None,
        );
        run_attachment(&probe, request.as_bytes(), &AttachmentLimits::default()).unwrap();
    }

    #[test]
    fn calls_at_once_are_capped_per_attachment() {
        // Every place of the attachment is taken: the next call waits its time limit, then fails
        // closed (the plain 500 page), logged once.
        let mut s = spec("");
        s.timeout_ms = Some(100);
        let (options, log) = probes(vec![s], SiteServerOptions::default());
        let chain = options.attachments.clone().unwrap();
        let held: Vec<_> = (0..ATTACH_MAX_CALLS)
            .map(|_| chain.gates[0].enter(Duration::ZERO).unwrap())
            .collect();
        assert!(chain.gates[0].enter(Duration::ZERO).is_none());
        let t0 = Instant::now();
        for _ in 0..2 {
            let r = get(&options, "/secret.txt");
            assert_eq!((r.status, body(&r).as_str()), (500, ERROR_PAGE));
        }
        assert!(t0.elapsed() >= Duration::from_millis(200), "it waited");
        assert_eq!(
            *log.lock().unwrap(),
            [format!(
                "error[E_ATTACHMENT]: attachment 'probe': {ATTACH_MAX_CALLS} calls were already running"
            )]
        );
        // A place that frees while a call waits is the waiting call's.
        let mut held = held;
        let one = held.pop();
        let r = std::thread::scope(|s| {
            s.spawn(move || {
                std::thread::sleep(Duration::from_millis(20));
                drop(one);
            });
            get(&options, "/secret.txt")
        });
        assert_eq!((r.status, body(&r).as_str()), (200, "the file\n"));
        drop(held);
        assert_eq!(*chain.gates[0].running.lock().unwrap(), 0);
        // Many calls at once: each one runs or waits, none fails, and every place is free after.
        let mut s = spec("");
        s.timeout_ms = Some(SLOW);
        let (options, log) = probes(vec![s], SiteServerOptions::default());
        let options = Arc::new(options);
        let threads: Vec<_> = (0..ATTACH_MAX_CALLS * 3)
            .map(|_| {
                let options = options.clone();
                std::thread::spawn(move || get(&options, "/secret.txt").status)
            })
            .collect();
        for t in threads {
            assert_eq!(t.join().unwrap(), 200);
        }
        assert!(log.lock().unwrap().is_empty());
        let chain = options.attachments.clone().unwrap();
        assert_eq!(*chain.gates[0].running.lock().unwrap(), 0);
    }

    #[test]
    fn never_reaches_an_attachment() {
        let (options, log) = probes(
            vec![spec("trap")],
            SiteServerOptions {
                base: Some(Arc::new(|| Some("/docs/".to_string()))),
                ..Default::default()
            },
        );
        let h = HashMap::new();
        let tree = site();
        assert_eq!(get(&options, "/docs/../secret.txt").status, 400);
        assert_eq!(
            handle_site_request(&tree, &options, "POST", "/docs/x", &h).status,
            405
        );
        assert_eq!(get(&options, "/elsewhere").status, 404);
        assert_eq!(get(&options, "/").status, 302);
        assert_eq!(get(&options, "/docs/__sitefile/anything").status, 404);
        assert!(log.lock().unwrap().is_empty());
        assert_eq!(get(&options, "/docs/secret.txt").status, 500);
    }

    fn example(name: &str) -> String {
        root()
            .join("examples/attachments")
            .join(name)
            .display()
            .to_string()
    }
    fn example_spec(module: String, config: &str) -> AttachSpec {
        AttachSpec {
            module,
            config: config.to_string(),
            ..spec("")
        }
    }
    fn with(options: &SiteServerOptions, target: &str, headers: &[(&str, &str)]) -> Response {
        let h: HashMap<String, String> = headers
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        handle_site_request(&site(), options, "GET", target, &h)
    }

    /// examples/attachments: the gate and the HTML-only policy, as test/attach-examples.test.ts has them.
    #[test]
    fn example_attachments() {
        let (options, log) = probes(
            vec![example_spec(example("gate.wasm"), "keys=k1,k2")],
            SiteServerOptions::default(),
        );
        let r = with(&options, "/", &[]);
        assert_eq!((r.status, body(&r).as_str()), (403, "403 Forbidden\n"));
        assert_eq!(r.header("cache-control"), Some("no-store"));
        assert_eq!(with(&options, "/", &[("x-api-key", "k")]).status, 403);
        assert_eq!(with(&options, "/old", &[]).status, 403, "before _redirects");
        let r = with(&options, "/", &[("x-api-key", "k2")]);
        assert_eq!((r.status, body(&r).as_str()), (200, "<h1>home</h1>"));
        assert_eq!(r.header("cache-control"), Some("private, no-store"));
        assert!(log.lock().unwrap().is_empty());
        let (options, log) = probes(
            vec![example_spec(example("gate.wasm"), "")],
            SiteServerOptions::default(),
        );
        assert_eq!(with(&options, "/", &[("x-api-key", "k1")]).status, 500);
        assert_eq!(
            *log.lock().unwrap(),
            ["error[E_ATTACHMENT]: attachment 'gate': the module reported: config: no keys (keys=<key>,<key>,...)"]
        );

        let policy = "default-src 'self'; frame-ancestors 'none'";
        let (options, _) = probes(
            vec![example_spec(example("csp.wasm"), policy)],
            SiteServerOptions::default(),
        );
        assert_eq!(
            get(&options, "/").header("content-security-policy"),
            Some(policy)
        );
        assert_eq!(
            get(&options, "/secret.txt").header("content-security-policy"),
            None
        );
        let r = get(&options, "/missing");
        assert_eq!(
            (r.status, r.header("content-security-policy")),
            (404, Some(policy))
        );
    }

    /// Labels suggest, `--attach <name>` applies, and the module must be the file the image's own
    /// digest label describes; files under `/_attach/` are never served.
    #[test]
    fn image_suggestions() {
        use std::collections::BTreeMap;
        let d = format!("sha256:{}", "a".repeat(64));
        let labels: BTreeMap<String, String> = [
            (
                "dev.sitefile.attach.csp.file",
                "/_attach/csp.wasm".to_string(),
            ),
            ("dev.sitefile.attach.csp.digest", d.clone()),
            (
                "dev.sitefile.attach.csp.about",
                format!("Adds a policy\u{1b}[31m {}", "x".repeat(200)),
            ),
            (
                "dev.sitefile.attach.gate.file",
                "/_attach/sub/gate.wasm".to_string(),
            ),
            ("dev.sitefile.attach.gate.digest", d.clone()),
            (
                "dev.sitefile.attach.nodigest.file",
                "/_attach/a.wasm".to_string(),
            ),
            (
                "dev.sitefile.attach.baddigest.file",
                "/_attach/a.wasm".to_string(),
            ),
            (
                "dev.sitefile.attach.baddigest.digest",
                "sha256:abc".to_string(),
            ),
            (
                "dev.sitefile.attach.outside.file",
                "/assets/a.wasm".to_string(),
            ),
            ("dev.sitefile.attach.outside.digest", d.clone()),
            (
                "dev.sitefile.attach.up.file",
                "/_attach/../a.wasm".to_string(),
            ),
            ("dev.sitefile.attach.up.digest", d.clone()),
            (
                "dev.sitefile.attach.encoded.file",
                "/_attach/%2e%2e/a.wasm".to_string(),
            ),
            ("dev.sitefile.attach.encoded.digest", d.clone()),
            (
                "dev.sitefile.attach.Bad Name.file",
                "/_attach/a.wasm".to_string(),
            ),
            ("dev.sitefile.attach.Bad Name.digest", d.clone()),
            ("dev.sitefile.attach.file", "/_attach/a.wasm".to_string()),
            ("org.opencontainers.image.title", "site".to_string()),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v))
        .collect();
        let got = attach_suggestions(&labels);
        assert_eq!(
            got,
            [
                AttachSuggestion {
                    name: "csp".into(),
                    digest: d.clone(),
                    file: "/_attach/csp.wasm".into(),
                    about: Some(format!("Adds a policy?[31m {}", "x".repeat(101))),
                },
                AttachSuggestion {
                    name: "gate".into(),
                    digest: d.clone(),
                    file: "/_attach/sub/gate.wasm".into(),
                    about: None,
                },
            ]
        );
        assert_eq!(
            suggestion_note(&got[1]),
            format!(
                "this image suggests the attachment 'gate' ({d}); it runs only with --attach gate"
            )
        );

        let csp = std::fs::read(example("csp.wasm")).unwrap();
        let digest = sha256(&csp);
        let tree = Tree::from_files(
            [
                ("/index.html", b"<h1>home</h1>".to_vec()),
                ("/_attach/csp.wasm", csp.clone()),
                ("/_attach/notes/index.html", b"notes".to_vec()),
                ("/_attachments/a.txt", b"fine".to_vec()),
            ]
            .into_iter()
            .map(|(p, c)| (p.to_string(), make_file(c, "t", 0o644))),
        )
        .unwrap();
        let labelled = |digest: &str| -> BTreeMap<String, String> {
            [
                ("dev.sitefile.attach.csp.file", "/_attach/csp.wasm"),
                ("dev.sitefile.attach.csp.digest", digest),
            ]
            .into_iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
        };
        let load = |module: &str, labels: Option<&BTreeMap<String, String>>, tree: &Tree| {
            load_attachments(
                &[example_spec(module.to_string(), "default-src 'self'")],
                LoadAttachmentsOptions {
                    image: labels.map(|labels| ImageSuggestions { labels, tree }),
                    ..Default::default()
                },
            )
        };
        let good = labelled(&digest);
        let (chain, list) = load("csp", Some(&good), &tree).unwrap();
        assert_eq!(
            (
                list[0].name.as_str(),
                list[0].file.to_str(),
                list[0].suggested,
                list[0].pinned
            ),
            ("csp", Some("/_attach/csp.wasm"), true, true)
        );
        let options = SiteServerOptions {
            attachments: Some(Arc::new(chain)),
            ..Default::default()
        };
        let h = HashMap::new();
        let ask = |target: &str| handle_site_request(&tree, &options, "GET", target, &h);
        assert_eq!(
            ask("/").header("content-security-policy"),
            Some("default-src 'self'")
        );
        // The module is a file of the image and is never served; neither is anything else under /_attach/.
        assert_eq!(ask("/_attach/csp.wasm").status, 404);
        assert_eq!(ask("/_attach/notes/").status, 404);
        assert_eq!(ask("/_attach/notes/index.html").status, 404);
        assert_eq!(ask("/_attachments/a.txt").status, 200);

        let refused = |r: Result<(AttachmentChain, Vec<LoadedAttachment>)>,
                       code: ErrorCode,
                       message: &str| {
            let e = r.err().expect("refused");
            assert_eq!(e.code, code, "{}", e.message());
            assert_eq!(e.message(), message);
        };
        let other = format!("sha256:{}", "0".repeat(64));
        refused(
            load("csp", Some(&labelled(&other)), &tree),
            ErrorCode::E_INTEGRITY,
            &format!("attachment 'csp': integrity mismatch: the image's label says {other}, its file /_attach/csp.wasm is {digest}"),
        );
        refused(
            load("csp", Some(&good), &site()),
            ErrorCode::E_ATTACHMENT,
            "attachment 'csp': the image's label names /_attach/csp.wasm, which is not a file of the image",
        );
        refused(
            load("gate", Some(&good), &tree),
            ErrorCode::E_NOT_FOUND,
            "attachment 'gate': the image suggests no attachment 'gate' (it suggests: csp); to attach a file, write its path (./gate.wasm)",
        );
        refused(
            load("csp", Some(&BTreeMap::new()), &tree),
            ErrorCode::E_NOT_FOUND,
            "attachment 'csp': the image suggests no attachment 'csp'; to attach a file, write its path (./csp.wasm)",
        );
        // A directory, an archive or a bucket suggests nothing, whatever it holds under /_attach/.
        refused(
            load("csp", None, &tree),
            ErrorCode::E_NOT_FOUND,
            "attachment 'csp': 'csp' is not a module file, and only an image suggests attachments by name; to attach a file, write its path (./csp.wasm)",
        );
    }

    fn http(port: u16, path: &str, extra: &[(&str, &str)]) -> (u16, String) {
        let mut s = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        let mut r = format!("GET {path} HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: close\r\n");
        for (k, v) in extra {
            r.push_str(&format!("{k}: {v}\r\n"));
        }
        r.push_str("\r\n");
        s.write_all(r.as_bytes()).unwrap();
        let mut buf = Vec::new();
        s.read_to_end(&mut buf).unwrap();
        let text = String::from_utf8_lossy(&buf).into_owned();
        let status = text.split(' ').nth(1).unwrap().parse().unwrap();
        (status, text)
    }

    /// The seam: a listener answers with any handler, after its own gates; the site handler (with
    /// its attachment chain) is one such handler.
    #[test]
    fn a_listener_takes_a_handler() {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let c2 = calls.clone();
        let handler: SiteHandler = Arc::new(move |r: &SiteRequest| {
            c2.lock().unwrap().push(format!(
                "{} {} {}",
                r.method,
                r.target,
                r.remote_address.unwrap_or("-")
            ));
            Response {
                status: 200,
                headers: vec![("content-length".into(), "5".into())],
                body: b"hello".to_vec().into(),
                note: None,
            }
        });
        let auth = crate::serve_auth::BasicAuth::new(vec![crate::serve_auth::AuthEntry {
            user: "alice".into(),
            verifier: crate::serve_auth::make_verifier(
                "s3cret",
                None,
                crate::serve_auth::AUTH_ITERATIONS,
            ),
        }]);
        let options = SiteServerOptions {
            auth: Some(Arc::new(auth)),
            allowed_hosts: Some(Vec::new()),
            ..Default::default()
        };
        let server = listen_handler(handler, options.clone(), "127.0.0.1", 0).unwrap();
        assert_eq!(http(server.port, "/x", &[]).0, 401);
        assert!(
            calls.lock().unwrap().is_empty(),
            "the gates run before the handler"
        );
        let (status, text) = http(
            server.port,
            "/x?y",
            &[("authorization", "Basic YWxpY2U6czNjcmV0")],
        );
        assert_eq!(status, 200);
        assert!(text.ends_with("\r\n\r\nhello"), "{text}");
        assert_eq!(*calls.lock().unwrap(), ["GET /x?y 127.0.0.1"]);
        server.close();

        // The site handler as that handler, with an attachment that reports the client's address.
        let (site_options, _) = probes(vec![spec("request@client=x-client")], options);
        let shared = Arc::new(std::sync::RwLock::new(Arc::new(site())));
        let server = listen_handler(
            site_handler(shared, site_options.clone()),
            site_options,
            "127.0.0.1",
            0,
        )
        .unwrap();
        let (status, text) = http(server.port, "/secret.txt", &[]);
        assert_eq!(status, 401);
        assert!(!text.contains("x-client"), "refused before any attachment");
        let (status, text) = http(
            server.port,
            "/secret.txt",
            &[("authorization", "Basic YWxpY2U6czNjcmV0")],
        );
        assert_eq!(status, 200);
        assert!(text.contains("\r\nx-client: 127.0.0.1\r\n"), "{text}");
        assert!(text.ends_with("the file\n"));
        server.close();
    }

    #[test]
    fn a_record_entry_keeps_what_differs_and_reads_back() {
        let digest = format!("sha256:{}", "a".repeat(64));
        let spec = parse_attach_spec(&format!(
            "./g.wasm@{digest},phases=request,headers=sensitive,cookies=set,memory=8,timeout=9,max-result=10,max-module=11:k=v"
        ))
        .unwrap();
        let resolved = attach_resolved(&spec, Path::new("/srv"));
        let rec = attach_record(&resolved, true);
        // Absolute as the platform makes it (`D:\srv\g.wasm` on Windows).
        let module = crate::export::exporter::resolve_path(&Path::new("/srv").join("./g.wasm"))
            .display()
            .to_string();
        assert_eq!(resolved.module, module);
        let mut shown = rec.clone();
        shown["module"] = Value::String("/srv/g.wasm".into());
        assert_eq!(
            serde_json::to_string(&shown).unwrap(),
            format!(
                r#"{{"module":"/srv/g.wasm","integrity":"{digest}","config":"k=v","phases":"request","headers":"sensitive","cookies":"set","memory":8,"timeout":9,"maxResult":10,"maxModule":11}}"#
            )
        );
        assert!(attach_record(&spec, false).get("config").is_none());
        assert_eq!(attach_of_record(&rec), Some(resolved));
        let name = parse_attach_spec("gate").unwrap();
        assert_eq!(
            serde_json::to_string(&attach_record(&name, true)).unwrap(),
            r#"{"module":"gate"}"#
        );
        assert_eq!(attach_resolved(&name, Path::new("/srv")).module, "gate");
        assert_eq!(attach_of_record(&serde_json::json!({"config": "x"})), None);
    }
}
