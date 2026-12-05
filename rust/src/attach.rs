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
//! Instance (no state carries over), linear memory is capped, and the call is interrupted when it
//! runs past its time limit. Every failure is `E_ATTACHMENT`: the request gets the plain 500 page,
//! never the file.

use std::collections::HashSet;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use wasmtime::{ExternType, Instance, Module, ResourceLimiter, Store, Trap, UpdateDeadline, Val};

use crate::digest::sha256;
use crate::error::{ErrorCode, Result, SitefileError};
use crate::export::exporter::random_hex;
use crate::plugins::wasm::engine;

/// Linear memory an attachment may use per call, in MiB.
pub const ATTACH_MEMORY_MIB: usize = 64;
/// Wall-clock time one call may take, in milliseconds.
pub const ATTACH_TIMEOUT_MS: u64 = 50;
/// Largest result one call may return, in bytes.
pub const ATTACH_MAX_RESULT: usize = 1024 * 1024;
/// Largest module file, in bytes.
pub const ATTACH_MAX_MODULE: usize = 4 * 1024 * 1024;

/// Request headers an attachment sees only when it is declared `headers=sensitive`.
pub const SENSITIVE_HEADERS: [&str; 3] = ["authorization", "cookie", "proxy-authorization"];

/// Response headers no attachment may set or remove: the host computes them (framing, the
/// encoding of the body it sends) or needs them (`x-sitefile-server` is how `servers` knows its
/// own server).
pub const HOST_HEADERS: [&str; 11] = [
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
    "x-sitefile-server",
];

/// How often the ticker advances the engine's epoch while a call runs.
const TICK: Duration = Duration::from_millis(5);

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
    /// `timeout`, `memory`, `result`, `trap`, `abi`, `invalid` or `error`.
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
    Ok(AttachmentModule { digest, module })
}

/// Caps linear memory and remembers that the cap was hit: a module that asked for more than it
/// may have has failed, whatever it does next (the TypeScript host sees the memory it grew to).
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
        Ok(desired <= 1_000_000)
    }
    fn instances(&self) -> usize {
        1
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
    // The ticker advances the shared epoch until the call returns.
    let (stop, stopped) = mpsc::channel::<()>();
    let ticker = {
        let engine = engine.clone();
        thread::spawn(move || {
            while let Err(mpsc::RecvTimeoutError::Timeout) = stopped.recv_timeout(TICK) {
                engine.increment_epoch();
            }
        })
    };
    let result = call_abi(&mut store, &module.module, request, limits);
    drop(stop);
    let _ = ticker.join();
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
    log: Option<LogFn>,
    logged: Mutex<HashSet<String>>,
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
        a: &Attachment,
        request: &AttachedRequest,
        response: Option<(u16, &[(String, String)])>,
    ) -> std::result::Result<AttachResult, AttachmentFailure> {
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
            match self.call(a, &now, None) {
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
        for a in self.attachments.iter().take(ran) {
            if !a.declaration.response {
                continue;
            }
            match self.call(a, request, Some((status, &headers))) {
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
    /// The module file, absolute.
    pub file: std::path::PathBuf,
    pub digest: String,
    pub pinned: bool,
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
    for spec in specs {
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
            digest: module.digest.clone(),
            pinned: spec.integrity.is_some(),
        });
        attachments.push(Attachment {
            declaration: AttachmentDeclaration {
                name,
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
            },
            module,
        });
    }
    Ok((AttachmentChain::new(attachments, options.log), list))
}
