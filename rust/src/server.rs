//! A static HTTP server for an immutable Tree (port of `src/server.ts`), on
//! `std::net` with a thread per connection. GET and HEAD only; nothing outside
//! the tree is reachable because lookups are exact map keys built from
//! validated segments.

use crate::error::{ErrorCode::*, Result, SitefileError};
use crate::export::wbn::{encode_uri_component, mime_type_for};
use crate::tree::Tree;
use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

pub type LogFn = Arc<dyn Fn(&str) + Send + Sync>;

/// `serve`'s proxying (#172): `--proxy` routes and the fetch policy every proxied request follows.
#[derive(Clone, Debug)]
pub struct ServeProxy {
    /// `--proxy /prefix=https://host/path`: (prefix, target).
    pub routes: Vec<(String, String)>,
    /// https only unless `allow_http`, public addresses only unless `allow_private_network`, and a
    /// strict host list (`--allow-hosts`, plus each route's host): a `_redirects` proxy rule to any
    /// other host is refused.
    pub policy: crate::resources::types::FetchPolicy,
}

/// Response headers a proxy does not pass on (RFC 9110 section 7.6.1), and the length it recomputes.
/// A proxied upstream's response headers that are never passed on: only this server says which
/// server it is (crate::identity).
const UPSTREAM_IDENTITY_HEADERS: [&str; 2] = ["x-sitefile-server", "x-sitefile-proof"];

const HOP_BY_HOP: [&str; 10] = [
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "content-length",
];
/// Request headers passed to the upstream (no cookies or credentials: they belong to this server's origin).
const PROXY_REQUEST_HEADERS: [&str; 5] = [
    "accept",
    "accept-language",
    "if-none-match",
    "if-modified-since",
    "range",
];

/// The body of every refused or failed proxy request outside the command-line server: it never says why.
const PROXY_FAILED: &str = "502 Bad Gateway: the request could not be proxied\n";

/// `text` with URL credentials, queries and fragments removed and control characters and length bounded:
/// safe for a log. TypeScript twin: `redactText` in `src/site-core.ts`.
fn redact_text(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(at) = rest.find("://") {
        let (before, tail) = rest.split_at(at + 3);
        out.push_str(before);
        let end = tail.find(char::is_whitespace).unwrap_or(tail.len());
        let (url, after) = tail.split_at(end);
        let authority_end = url.find(['/', '?', '#']).unwrap_or(url.len());
        let (authority, path) = url.split_at(authority_end);
        out.push_str(authority.rsplit('@').next().unwrap_or(authority));
        out.push_str(path.split(['?', '#']).next().unwrap_or(path));
        rest = after;
    }
    out.push_str(rest);
    out.chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(300)
        .collect()
}

/// Answer from `target` (an http(s) URL) under the proxy policy; a refusal or a failed fetch is a 502.
/// `operator` (the command-line server's adapter): the `502` body names the cause and an upstream
/// redirect or `set-cookie` is passed on; otherwise the body is fixed, a redirect is an error and
/// `set-cookie` is dropped.
fn proxy_response(
    target: &str,
    from: &str,
    method: &str,
    request_headers: &HashMap<String, String>,
    base: &[(String, String)],
    proxy: Option<&ServeProxy>,
    operator: bool,
    log: Option<&LogFn>,
) -> Response {
    use crate::resources::https::{fetch_remote_with, redact_url, FetchRequest};
    let note = format!(" \u{2192} {} (proxy, {from})", redact_url(target));
    let headers: Vec<(String, String)> = PROXY_REQUEST_HEADERS
        .iter()
        .filter_map(|k| request_headers.get(*k).map(|v| (k.to_string(), v.clone())))
        .collect();
    let policy = match proxy {
        Some(p) => p.policy.clone(),
        None => {
            let mut p = crate::resources::types::DEFAULT_FETCH_POLICY;
            p.network.strict = true;
            p
        }
    };
    let req = FetchRequest {
        method: Some(if method == "HEAD" { "HEAD" } else { "GET" }),
        raw: true,
        headers,
        ..Default::default()
    };
    let failed = |why: String, mut note: String| -> Response {
        let text = if operator {
            note.push_str(&format!(" {why}"));
            format!("502 Bad Gateway: {why}\n")
        } else {
            let safe = redact_text(&why);
            note.push_str(&format!(" {safe}"));
            if let Some(log) = log {
                log(&format!(
                    "error: proxy {} ({from}): {safe}",
                    redact_url(target)
                ));
            }
            PROXY_FAILED.to_string()
        };
        let mut out: Vec<(String, String)> = base.to_vec();
        out.push(("content-type".into(), "text/plain; charset=utf-8".into()));
        out.push(("content-length".into(), text.len().to_string()));
        Response {
            status: 502,
            headers: out,
            body: if method == "HEAD" {
                Body::empty()
            } else {
                text.into_bytes().into()
            },
            note: Some(note),
        }
    };
    match fetch_remote_with(target, &policy, None, &req) {
        Ok(r) => {
            // A status a response cannot carry (1xx, outside 200-599), a body on 204/205/304 and (outside
            // the command-line server) a redirect are the upstream's fault: a 502, not a crash.
            if !(200..=599).contains(&r.status) {
                return failed(format!("the upstream answered {}", r.status), note);
            }
            if [204, 205, 304].contains(&r.status) && !r.bytes.is_empty() {
                return failed(
                    format!("the upstream answered {} with a body", r.status),
                    note,
                );
            }
            if !operator && (300..400).contains(&r.status) && r.status != 304 {
                return failed(format!("the upstream redirected ({})", r.status), note);
            }
            // The upstream can't speak for this server's identity: its `x-sitefile-server` and
            // `x-sitefile-proof` are dropped, and this server's own stand.
            let mut out: Vec<(String, String)> = base
                .iter()
                .filter(|(k, _)| {
                    UPSTREAM_IDENTITY_HEADERS.contains(&k.as_str())
                        || !r.headers.iter().any(|(n, _)| n == k)
                })
                .cloned()
                .collect();
            for (n, vs) in &r.headers {
                if HOP_BY_HOP.contains(&n.as_str())
                    || UPSTREAM_IDENTITY_HEADERS.contains(&n.as_str())
                    || (!operator && (n == "set-cookie" || n == "set-cookie2"))
                {
                    continue;
                }
                for v in vs {
                    out.push((n.clone(), v.clone()));
                }
            }
            let upstream_length = r
                .headers
                .iter()
                .find(|(n, _)| n == "content-length")
                .and_then(|(_, v)| v.first().cloned());
            let length = match (method, upstream_length) {
                ("HEAD", Some(l)) => l,
                _ => r.bytes.len().to_string(),
            };
            out.push(("content-length".into(), length));
            Response {
                status: r.status,
                headers: out,
                body: if method == "HEAD" {
                    Body::empty()
                } else {
                    r.bytes.into()
                },
                note: Some(note),
            }
        }
        Err(e) => failed(format!("error[{}]: {}", e.code, e.detail), note),
    }
}

#[derive(Clone, Default)]
pub struct SiteServerOptions {
    /// Proxy rules (`_redirects` status 200 to a URL) and `--proxy` routes; without this every
    /// proxy rule is refused.
    pub proxy: Option<ServeProxy>,
    /// Single-page apps: answer a page navigation ([`is_navigation`]) for a path nothing else
    /// answers with the nearest app shell ([`spa_fallback`]). Never for subresources.
    pub spa: bool,
    /// `--spa-exclude`: request paths (`*` matches any characters) that never fall back.
    pub spa_exclude: Vec<String>,
    /// `--spa-fallback`: the one file every fallback serves, instead of the nearest `200.html` or `index.html`.
    pub spa_fallback: Option<String>,
    /// One access-log line per request: `METHOD /path STATUS BYTES MSms`.
    pub log: Option<LogFn>,
    /// Sent as `x-sitefile-server` so `servers` can tell its own servers from a reused port.
    pub server_id: Option<String>,
    /// The key of identity proofs (`x-sitefile-challenge`, [`crate::identity`]): only a detached
    /// worker given `$SITEFILE_SERVER_KEY` has one.
    pub identity_key: Option<[u8; 32]>,
    /// `serve --watch`: answer [`RELOAD_PATH`] with an event stream and [`RELOAD_SCRIPT_PATH`]
    /// with the client script, and add [`RELOAD_SCRIPT`] to HTML navigations. Never set
    /// otherwise, and never written to exports.
    pub live_reload: Option<Arc<LiveReload>>,
    /// When the served files last changed (Unix seconds), read per request: sent as
    /// `Last-Modified` on file responses, and `If-Modified-Since` (without `If-None-Match`)
    /// gives `304`. `None`: neither.
    pub last_modified: Option<LastModifiedFn>,
    /// Problems a person should know about (without the `warning: ` prefix), e.g. a CSP that
    /// blocks live reload.
    pub warn: Option<LogFn>,
    /// DNS-rebinding guard: when set, a request whose `Host` is not `localhost`, a `*.localhost`
    /// name, an IP address or a name this list allows gets `403` ([`host_allowed`]). `*` allows
    /// every host; `None`: no check (the CLI always sets it).
    pub allowed_hosts: Option<Vec<String>>,
    /// `--cors`: `Access-Control-Allow-Origin: *` on every response (`_headers` still wins) and
    /// `OPTIONS` preflights answered with `204`.
    pub cors: bool,
    /// `--isolate`: cross-origin isolation on every response: `Cross-Origin-Opener-Policy:
    /// same-origin`, this `Cross-Origin-Embedder-Policy` (`require-corp` or `credentialless`) and
    /// `Cross-Origin-Resource-Policy: same-origin`. `_headers` still wins. Any other value is refused
    /// by [`check_options`] (so by [`listen`]) and never sent.
    pub isolate: Option<String>,
    /// `--max-age`, `--immutable`, `--max-age-html`: a production `Cache-Control` preview for
    /// files ([`cache_control_for`]).
    pub cache: Option<CachePreview>,
    /// `--log-format json`: access-log lines as JSON objects ([`access_log_line`]); else text.
    pub log_json: bool,
    /// `--log-ip`: add the client address to access-log lines.
    pub log_ip: bool,
    /// `--quiet`: no access-log lines (other log lines still go to `log`).
    pub quiet: bool,
    /// `--auth`, `--auth-file`: every request needs one of these credentials, else `401`.
    pub auth: Option<Arc<crate::serve_auth::BasicAuth>>,
    /// `--max-connections-per-ip`: open connections one non-loopback client may hold (0: no limit);
    /// a connection over it gets `503` with `Retry-After: 1` and is closed.
    pub max_connections_per_ip: usize,
    /// Count loopback clients against `max_connections_per_ip` too (tests only).
    pub limit_loopback: bool,
    /// `--random-route`: `base` is a secret, so `/` is a plain `404` instead of a redirect into it.
    pub hide_base: bool,
    /// `--allow-ip`, `--deny-ip`: a non-loopback client they refuse gets `403` before anything else.
    pub ip_rules: Option<IpRules>,
    /// `X-Robots-Tag: noindex` on every response (non-loopback binds).
    pub noindex: bool,
    /// Add the client address and device to access-log lines of non-loopback clients.
    pub client_info: bool,
    /// `--tls-cert`, `--tls-key`: serve HTTPS ([`tls_config`]).
    pub tls: Option<Arc<rustls::ServerConfig>>,
    /// `--compress`: gzip compressible files of at least 1024 bytes on the fly when no
    /// precompressed variant exists.
    pub compress: bool,
    /// gzip output by file digest (at most 256 files), shared by the server's connections.
    pub gzip_cache: GzipCache,
    /// `--throttle`: response bandwidth and latency ([`parse_throttle`]).
    pub throttle: Option<Throttle>,
    /// `--mime`, `--mime-file`: content types by lowercase extension, checked before the table.
    pub mime: Option<Arc<HashMap<String, String>>>,
    /// `--base /repo/`: serve the site under this path prefix (a GitHub Pages project site); `/`
    /// redirects to it, `/repo` gets its slash, everything else is 404. Read per request (a
    /// watched server takes it from the last good build); [`normalize_base`] makes the value.
    pub base: Option<BaseFn>,
    /// `--rewrite-base`: the production URL ([`normalize_production_url`]) that HTML, CSS and XML
    /// responses have replaced by this server's origin and `--base`, so absolute self-links stay local.
    pub rewrite_base: Option<BaseFn>,
    /// `--host-profile` / `--html-handling`: behave like a static host ([`host_profile`]). `None`:
    /// sitefile's own rules.
    pub profile: Option<RoutingProfile>,
    /// Foreground and `--watch` servers (never detached or shared ones): a 404 with no `404.html`
    /// to answer it lists near misses ([`near_misses`]).
    pub dev_not_found: bool,
    /// `--country`: what `_redirects` `Country=` conditions match (there is no geolocation locally).
    pub country: Option<String>,
    /// Where file contents come from when the tree holds only digests (a zip served in
    /// place, [`crate::resources::archive::open_zip_file`]).
    pub content: Option<Arc<dyn SiteContent>>,
    /// Serve-time attachments (`serve --attach`, docs/CLI.md "Attachments"): a chain of
    /// import-free WebAssembly modules ([`crate::attach`]), run in order on every request the site
    /// answers. The request phase runs after the method check and `base`, before `_redirects`,
    /// `_headers` and any file lookup; the response phase on the final status and headers. A
    /// failed call is a plain `500`, never the file.
    pub attachments: Option<Arc<crate::attach::AttachmentChain>>,
}

/// Contents read on demand ([`SiteServerOptions::content`]).
pub trait SiteContent: Send + Sync {
    /// A file's bytes (`None`: use the node's).
    fn read(&self, path: &str) -> Option<Result<Vec<u8>>>;
    /// A deflated file's raw deflate stream, sent as `content-encoding: gzip` to clients that accept it.
    fn deflated(&self, path: &str) -> Option<crate::resources::archive::Deflated>;
}

impl SiteContent for crate::resources::archive::ZipFile {
    fn read(&self, path: &str) -> Option<Result<Vec<u8>>> {
        crate::resources::archive::ZipFile::read(self, path)
    }
    fn deflated(&self, path: &str) -> Option<crate::resources::archive::Deflated> {
        crate::resources::archive::ZipFile::deflated(self, path)
    }
}

/// Whether an `accept-encoding` header accepts gzip (`gzip` or `x-gzip` with a non-zero q).
pub fn accepts_gzip(header: Option<&str>) -> bool {
    let Some(header) = header else {
        return false;
    };
    header.split(',').any(|part| {
        let mut it = part.trim().split(';');
        let name = it.next().unwrap_or("").trim().to_ascii_lowercase();
        if name != "gzip" && name != "x-gzip" {
            return false;
        }
        match it
            .map(str::trim)
            .find(|x| x.len() >= 2 && x[..2].eq_ignore_ascii_case("q="))
        {
            None => true,
            Some(q) => crate::cli::common::js_to_number(&q[2..]) > 0.0,
        }
    })
}

/// A gzip member around a raw deflate stream: fixed header (no name, mtime 0, OS unknown), CRC-32 and size.
pub fn gzip_member(deflate: &[u8], crc: u32, size: u64) -> Vec<u8> {
    let mut out = vec![0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff];
    out.extend_from_slice(deflate);
    out.extend(crc.to_le_bytes());
    out.extend(((size % (1u64 << 32)) as u32).to_le_bytes());
    out
}

pub type LastModifiedFn = Arc<dyn Fn() -> Option<i64> + Send + Sync>;

/// The tree a server answers from; `serve --watch` swaps in each good rebuild.
pub type SharedTree = Arc<RwLock<Arc<Tree>>>;

/// Reserved for the live-reload event stream while `serve --watch` runs.
pub const RELOAD_PATH: &str = "/__sitefile/reload";
/// Reserved for the live-reload client script ([`reload_client`]) while `serve --watch` runs.
pub const RELOAD_SCRIPT_PATH: &str = "/__sitefile/reload.js";
/// Added to navigated HTML (before the last `</body>`, else at the end) under `serve --watch`.
pub const RELOAD_SCRIPT: &str = "<script src=\"/__sitefile/reload.js\"></script>";

/// The TypeScript module that holds the client script; it is the single source of both servers' bytes.
const RELOAD_CLIENT_SOURCE: &str = include_str!("../../src/reload-client.ts");

/// The live-reload client script (JavaScript): the text between the `String.raw` backticks of
/// `src/reload-client.ts`.
pub fn reload_client() -> &'static str {
    static CLIENT: std::sync::OnceLock<&'static str> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        let start = RELOAD_CLIENT_SOURCE
            .find("String.raw`")
            .map(|i| i + "String.raw`".len())
            .expect("src/reload-client.ts has a String.raw literal");
        let end = RELOAD_CLIENT_SOURCE
            .rfind('`')
            .filter(|e| *e >= start)
            .expect("src/reload-client.ts closes its String.raw literal");
        &RELOAD_CLIENT_SOURCE[start..end]
    })
}

/// Whether a request is a page navigation, which gets the reload script: `Sec-Fetch-Mode:
/// navigate` when the browser sends it, else `Sec-Fetch-Dest` document/iframe/frame, else an
/// `Accept` naming `text/html`. A `fetch()` of an HTML fragment is none of these.
pub fn is_navigation(headers: &HashMap<String, String>) -> bool {
    if let Some(mode) = headers.get("sec-fetch-mode") {
        return mode.trim().eq_ignore_ascii_case("navigate");
    }
    if let Some(dest) = headers.get("sec-fetch-dest") {
        let d = dest.trim().to_ascii_lowercase();
        return d == "document" || d == "iframe" || d == "frame";
    }
    headers
        .get("accept")
        .is_some_and(|a| a.to_ascii_lowercase().contains("text/html"))
}

/// The directive of a `Content-Security-Policy` value that blocks live reload: `script-src`
/// when a same-origin script cannot run, `connect-src` when the event stream cannot connect.
/// Same rules as `cspBlocksReload` in src/server.ts.
pub fn csp_blocks_reload(value: &str) -> Option<&'static str> {
    for policy in value.split(',') {
        let mut directives: Vec<(String, Vec<String>)> = Vec::new();
        for d in policy.split(';') {
            let mut tokens = d
                .split(['\t', '\n', '\x0c', '\r', ' '])
                .filter(|t| !t.is_empty());
            let Some(name) = tokens.next() else { continue };
            let name = name.to_lowercase();
            if !directives.iter().any(|(n, _)| *n == name) {
                directives.push((name, tokens.map(|t| t.to_lowercase()).collect()));
            }
        }
        let effective = |names: &[&str]| {
            names
                .iter()
                .find_map(|n| directives.iter().find(|(d, _)| d == n).map(|(_, v)| v))
        };
        let allows = |sources: Option<&Vec<String>>, script: bool| match sources {
            None => true,
            Some(v) => {
                !(script && v.iter().any(|t| t == "'strict-dynamic'"))
                    && v.iter()
                        .any(|t| t == "'self'" || t == "*" || t == "http:" || t == "https:")
            }
        };
        if !allows(
            effective(&["script-src-elem", "script-src", "default-src"]),
            true,
        ) {
            return Some("script-src");
        }
        if !allows(effective(&["connect-src", "default-src"]), false) {
            return Some("connect-src");
        }
    }
    None
}

/// Headers of the event stream (also on HEAD): no proxy buffering (`X-Accel-Buffering`), no
/// compression or other transforms.
pub const STREAM_HEADERS: [(&str, &str); 3] = [
    ("content-type", "text/event-stream"),
    ("cache-control", "no-cache, no-transform"),
    ("x-accel-buffering", "no"),
];

/// What the client script does besides reloading (`serve --watch` flags).
#[derive(Debug, Clone)]
pub struct LiveReloadOptions {
    /// Unregister the page's service workers and empty its Cache Storage before each reload
    /// (`--keep-service-workers` turns it off).
    pub reset_service_workers: bool,
    /// Swap changed stylesheets in place instead of reloading when only CSS changed
    /// (`--no-css-inject` turns it off).
    pub css_inject: bool,
    /// Forward the page's `console.log`/`console.info` too, not only errors and warnings (`--console`).
    pub console: bool,
    /// Show a Rebuilding badge and a build-error overlay in the page (`--no-overlay` turns it off).
    pub overlay: bool,
    /// After a rebuild that changed exactly one page, go to that page (`--navigate-to-changed`).
    pub navigate_to_changed: bool,
    /// `--reload morph` (true, the default) updates a page in place when only HTML changed;
    /// `--reload full` (false) always reloads.
    pub morph: bool,
    /// `--sync`: pages report where they are ([`CLIENT_PATH`], listed at [`CLIENTS_PATH`]) and
    /// follow each other's navigation, and scrolling too with `--sync=scroll`. None: off.
    pub sync: Option<SyncMode>,
}

/// What `--sync` mirrors between open pages (`SyncMode` in src/server.ts).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncMode {
    /// `--sync`: navigation.
    Nav,
    /// `--sync=scroll`: navigation and scrolling.
    Scroll,
}

impl SyncMode {
    /// `nav` or `scroll` (as recorded and sent to the client script).
    pub fn as_str(self) -> &'static str {
        match self {
            SyncMode::Nav => "nav",
            SyncMode::Scroll => "scroll",
        }
    }

    /// `nav` or `scroll`, else None.
    pub fn parse(s: &str) -> Option<SyncMode> {
        match s {
            "nav" => Some(SyncMode::Nav),
            "scroll" => Some(SyncMode::Scroll),
            _ => None,
        }
    }
}

impl Default for LiveReloadOptions {
    fn default() -> Self {
        LiveReloadOptions {
            reset_service_workers: true,
            css_inject: true,
            console: false,
            overlay: true,
            navigate_to_changed: false,
            morph: true,
            sync: None,
        }
    }
}

/// The script served at [`RELOAD_SCRIPT_PATH`]: [`reload_client`] called with `options` (keys in
/// the same fixed order as `clientScript` in src/server.ts).
pub fn client_script(options: &LiveReloadOptions) -> String {
    format!(
        "{}({{\"resetServiceWorkers\":{},\"cssInject\":{},\"console\":{},\"overlay\":{},\"navigateToChanged\":{},\"reload\":\"{}\"{}}});\n",
        reload_client(),
        options.reset_service_workers,
        options.css_inject,
        options.console,
        options.overlay,
        options.navigate_to_changed,
        if options.morph { "morph" } else { "full" },
        options
            .sync
            .map(|m| format!(",\"sync\":\"{}\"", m.as_str()))
            .unwrap_or_default()
    )
}

/// Reserved for browser console messages (POST) while `serve --watch` runs.
pub const CONSOLE_PATH: &str = "/__sitefile/console";
/// Largest console message body accepted (bytes).
pub const MAX_CONSOLE_BODY: u64 = 16 * 1024;
/// At most this many console messages are logged per [`CONSOLE_WINDOW`].
pub const CONSOLE_LIMIT: u32 = 50;
pub const CONSOLE_WINDOW: Duration = Duration::from_secs(10);

/// `s` with each run of control characters made one space, trimmed, and cut to `max` chars (then `...`).
fn clean_text(s: &str, max: usize) -> String {
    let mut t = String::with_capacity(s.len());
    let mut in_ctl = false;
    for c in s.chars() {
        if (c as u32) < 0x20 || c == '\u{7f}' {
            if !in_ctl {
                t.push(' ');
            }
            in_ctl = true;
        } else {
            t.push(c);
            in_ctl = false;
        }
    }
    let t = js_trim(&t);
    if t.chars().count() > max {
        let cut: String = t.chars().take(max).collect();
        format!("{cut}...")
    } else {
        t.to_string()
    }
}

/// The server-log lines for one console message body; same rules as `consoleLines` in src/server.ts.
pub fn console_lines(body: &str, all: bool) -> Option<Vec<String>> {
    let v: serde_json::Value = serde_json::from_str(body).ok()?;
    let o = v.as_object()?;
    let level = o.get("level").and_then(|l| l.as_str())?;
    if !["error", "warn", "log", "info"].contains(&level) {
        return None;
    }
    if (level == "log" || level == "info") && !all {
        return Some(Vec::new());
    }
    let message = clean_text(
        o.get("message").and_then(|m| m.as_str()).unwrap_or(""),
        1000,
    );
    let num = |k: &str| -> Option<u64> {
        let f = o.get(k)?.as_f64()?;
        (f.fract() == 0.0 && f >= 0.0 && f <= 9007199254740991.0).then_some(f as u64)
    };
    let url = o
        .get("url")
        .and_then(|u| u.as_str())
        .map(|u| clean_text(u, 300))
        .unwrap_or_default();
    let line = num("line");
    let col = line.and(num("col"));
    let at = if url.is_empty() {
        String::new()
    } else {
        format!(
            " ({url}{}{})",
            line.map(|l| format!(":{l}")).unwrap_or_default(),
            col.map(|c| format!(":{c}")).unwrap_or_default()
        )
    };
    let mut out = vec![format!("browser {level}: {message}{at}")];
    if let Some(stack) = o.get("stack").and_then(|s| s.as_str()) {
        out.extend(
            stack
                .split('\n')
                .map(|l| clean_text(l, 300))
                .filter(|l| !l.is_empty() && *l != message)
                .take(5)
                .map(|l| format!("    {l}")),
        );
    }
    Some(out)
}

/// A console POST comes from a page of this server; same rules as `isSameOriginPost` in src/server.ts.
pub fn is_same_origin_post(headers: &HashMap<String, String>) -> bool {
    let (Some(origin), Some(host)) = (headers.get("origin"), headers.get("host")) else {
        return false;
    };
    if host.is_empty() {
        return false;
    }
    if let Some(site) = headers.get("sec-fetch-site") {
        if !site.trim().eq_ignore_ascii_case("same-origin") {
            return false;
        }
    }
    *origin == format!("http://{host}") || *origin == format!("https://{host}")
}

/// Reserved for location reports (POST) from pages while `serve --watch --sync` runs.
pub const CLIENT_PATH: &str = "/__sitefile/client";
/// Reserved for the list of connected pages (GET, loopback only, not from a browser) while
/// `serve --watch --sync` runs.
pub const CLIENTS_PATH: &str = "/__sitefile/clients";
/// Largest location report accepted (bytes).
pub const MAX_CLIENT_BODY: u64 = 4096;
/// At most this many reports are accepted from one page per [`CLIENT_WINDOW`] (more get `429`).
pub const CLIENT_REPORT_LIMIT: u32 = 60;
pub const CLIENT_WINDOW: Duration = Duration::from_secs(10);
/// At most this many pages are tracked (one that left is forgotten first to make room).
pub const MAX_CLIENTS: usize = 64;

/// One location report from a page's client script (`ClientReport` in src/server.ts).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientReport {
    pub id: String,
    pub url: String,
    pub title: String,
    pub nav: bool,
    pub scroll: Option<(u32, u32)>,
}

fn is_client_id(s: &str) -> bool {
    s.len() == 16 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// A location report body, or None when it is not one (`parseClientReport` in src/server.ts).
pub fn parse_client_report(body: &str) -> Option<ClientReport> {
    let v: serde_json::Value = serde_json::from_str(body).ok()?;
    let o = v.as_object()?;
    let id = o.get("id")?.as_str().filter(|s| is_client_id(s))?;
    let url = o.get("url")?.as_str()?;
    let b = url.as_bytes();
    if url.len() > 2048
        || b.first() != Some(&b'/')
        || b.get(1) == Some(&b'/')
        || !b.iter().all(|c| (0x21..=0x7e).contains(c))
    {
        return None;
    }
    let title = match o.get("title") {
        None => "",
        Some(t) => t.as_str()?,
    };
    let nav = match o.get("nav") {
        None => false,
        Some(n) => n.as_bool()?,
    };
    let part = |x: &serde_json::Value| -> Option<u32> {
        let f = x.as_f64()?;
        (f.fract() == 0.0 && (0.0..=10000.0).contains(&f)).then_some(f as u32)
    };
    let scroll = match o.get("scroll") {
        None => None,
        Some(sc) => {
            let a = sc.as_array().filter(|a| a.len() == 2)?;
            Some((part(&a[0])?, part(&a[1])?))
        }
    };
    Some(ClientReport {
        id: id.to_string(),
        url: url.to_string(),
        title: clean_text(title, 200),
        nav,
        scroll,
    })
}

/// The tab ID a page's event stream names (`?client=<id>`, the first `client`), else None
/// (`streamClientId` in src/server.ts).
pub fn stream_client_id(search: &str) -> Option<String> {
    let q = search.strip_prefix('?').unwrap_or(search);
    for pair in q.split('&') {
        let Some((k, v)) = pair.split_once('=') else {
            continue;
        };
        if k != "client" {
            continue;
        }
        return is_client_id(v).then(|| v.to_string());
    }
    None
}

/// Whether a request for [`CLIENTS_PATH`] comes from the operator, not a page: a loopback client
/// that sends no `Origin` and no `Sec-Fetch-*` header (`isOperatorRequest` in src/server.ts).
pub fn is_operator_request(remote: &str, headers: &HashMap<String, String>) -> bool {
    is_loopback_text(remote)
        && !headers.contains_key("origin")
        && !headers.contains_key("sec-fetch-site")
        && !headers.contains_key("sec-fetch-mode")
}

/// A `--sync` log line, text or JSON (`clientLogLine` in src/server.ts).
#[allow(clippy::too_many_arguments)]
pub fn client_log_line(
    json: bool,
    ts: &str,
    event: &str,
    id: &str,
    url: &str,
    title: &str,
    remote: &str,
    device: &str,
) -> String {
    if !json {
        return format!("client {event} {id} {url} {remote} {device}");
    }
    format!(
        "{{\"type\":\"client\",\"ts\":{},\"event\":{},\"id\":{},\"url\":{}{},\"remote\":{},\"device\":{}}}",
        json_str(ts),
        json_str(event),
        json_str(id),
        json_str(url),
        if title.is_empty() {
            String::new()
        } else {
            format!(",\"title\":{}", json_str(title))
        },
        json_str(remote),
        json_str(device)
    )
}

/// A page `--sync` knows about.
struct ClientEntry {
    id: String,
    remote: String,
    device: String,
    /// Empty until its first report.
    url: String,
    title: String,
    since: String,
    last_seen: String,
    /// Its open event streams; 0: it left (kept, so it keeps its `since` if it comes back).
    streams: u32,
    window: Option<(Instant, u32)>,
}

/// The event that tells every page to reload.
pub const RELOAD_EVENT: &str = "{\"type\":\"reload\"}";
/// Sent when a rebuild starts (pages show a Rebuilding badge).
pub const BUILDING_EVENT: &str = "{\"type\":\"building\"}";
/// Sent after a good rebuild that changed nothing (pages clear the badge and any error overlay).
pub const OK_EVENT: &str = "{\"type\":\"ok\"}";

/// The event for a failed rebuild; same shape as `errorEvent` in src/server.ts.
pub fn error_event(e: &SitefileError) -> String {
    let mut m = serde_json::Map::new();
    m.insert("type".into(), "error".into());
    m.insert("code".into(), e.code.to_string().into());
    m.insert("message".into(), e.detail.clone().into());
    if let Some(span) = &e.span {
        m.insert("file".into(), span.file.clone().into());
        m.insert("line".into(), span.line.into());
        m.insert("column".into(), span.column.into());
    }
    serde_json::Value::Object(m).to_string()
}

/// The URL path that serves `file` (`/dir/` for `/dir/index.html`); same as `pageUrlFor` in src/server.ts.
pub fn page_url_for(file: &str) -> String {
    let mut segs: Vec<&str> = file.split('/').skip(1).collect();
    if segs.last() == Some(&"index.html") {
        let n = segs.len() - 1;
        segs[n] = "";
    }
    let enc: Vec<String> = segs.iter().map(|s| encode_uri_component(s)).collect();
    format!("/{}", enc.join("/"))
}

/// The live-reload event for a new tree (`None` when no file changed); same rules as
/// `reloadEventFor` in src/server.ts.
pub fn reload_event_for(
    prev: &Tree,
    next: &Tree,
    css_inject: bool,
    navigate: bool,
) -> Option<String> {
    let mut changed: Vec<String> = Vec::new();
    let mut pages: Vec<&String> = Vec::new();
    let mut css_only = css_inject;
    let mut html_only = true;
    for (p, f) in next.entries() {
        let old = prev.get(p);
        if old.is_some_and(|o| o.digest == f.digest && o.mode == f.mode) {
            continue;
        }
        changed.push(p.clone());
        let html = mime_type_for(p).starts_with("text/html");
        if html {
            pages.push(p);
        }
        if old.is_none() || !html {
            html_only = false;
        }
        if old.is_none() || !mime_type_for(p).starts_with("text/css") {
            css_only = false;
        }
    }
    for (p, _) in prev.entries() {
        if !next.is_file(p) {
            changed.push(p.clone());
            css_only = false;
            html_only = false;
        }
    }
    if changed.is_empty() {
        return None;
    }
    if !css_only {
        let path = (navigate && pages.len() == 1).then(|| page_url_for(pages[0]));
        if path.is_none() && !html_only {
            return Some(RELOAD_EVENT.to_string());
        }
        let mut m = serde_json::Map::new();
        m.insert("type".into(), "reload".into());
        if let Some(p) = path {
            m.insert("path".into(), p.into());
        }
        if html_only {
            m.insert("morph".into(), true.into());
        }
        return Some(serde_json::Value::Object(m).to_string());
    }
    changed.sort();
    Some(serde_json::json!({ "type": "css", "paths": changed }).to_string())
}

/// Events sent so far: `next` is the id the next one gets; the last [`KEPT_EVENTS`] are kept for
/// streams that have not written them yet.
#[derive(Default)]
struct Events {
    next: u64,
    /// Each event, and the tab whose streams skip it (`--sync` events go to the other pages).
    recent: std::collections::VecDeque<(u64, String, Option<String>)>,
}
const KEPT_EVENTS: usize = 64;

/// Open live-reload streams; [`LiveReload::send`] gives every page an event ([`LiveReload::reload`]: reload).
#[derive(Default)]
pub struct LiveReload {
    /// The client script for this session ([`client_script`]); empty means the default options.
    script: String,
    events: Mutex<Events>,
    changed: Condvar,
    closed: AtomicBool,
    clients: AtomicUsize,
    /// CSP values already warned about (one warning per policy text).
    warned_csp: Mutex<std::collections::HashSet<String>>,
    /// `--console`: log and info messages are logged too.
    console: bool,
    /// The last error event, until a good build: sent to streams that open meanwhile.
    failure: Mutex<Option<String>>,
    /// Console rate limit: the current window's start and how many messages it has seen.
    console_window: Mutex<Option<(Instant, u32)>>,
    /// This server process's instance ID (16 hex digits, random): every stream starts with it as
    /// the event ID, so a page that reconnects after a restart sends the old one in
    /// `Last-Event-ID` and is told to reload.
    instance: String,
    /// `--sync`, else None.
    sync: Option<SyncMode>,
    /// `--sync`: the pages that reported, in the order they first connected.
    known: Mutex<Vec<ClientEntry>>,
}

impl LiveReload {
    pub fn new() -> Arc<LiveReload> {
        LiveReload::with_options(&LiveReloadOptions::default())
    }

    pub fn with_options(options: &LiveReloadOptions) -> Arc<LiveReload> {
        Arc::new(LiveReload {
            script: client_script(options),
            console: options.console,
            sync: options.sync,
            instance: crate::export::exporter::random_hex(8),
            ..LiveReload::default()
        })
    }

    /// This server process's instance ID (the stream's event ID).
    pub fn instance(&self) -> &str {
        &self.instance
    }

    /// The client script for this session.
    pub fn script(&self) -> &str {
        &self.script
    }

    /// Whether one more console message may be logged now (at most [`CONSOLE_LIMIT`] per
    /// [`CONSOLE_WINDOW`]), and the notice line the first refused one in a window prints.
    pub fn admit_console(&self, now: Instant) -> (bool, Option<String>) {
        let Ok(mut w) = self.console_window.lock() else {
            return (false, None);
        };
        let (start, count) = match *w {
            Some((start, count)) if now.duration_since(start) < CONSOLE_WINDOW => {
                (start, count + 1)
            }
            _ => (now, 1),
        };
        *w = Some((start, count));
        if count <= CONSOLE_LIMIT {
            return (true, None);
        }
        let notice = (count == CONSOLE_LIMIT + 1).then(|| {
            format!(
                "browser: more than {CONSOLE_LIMIT} console messages in 10 s; dropping the rest"
            )
        });
        (false, notice)
    }

    /// The answer to a request for [`CONSOLE_PATH`]: `body` is the POST body when it was read
    /// (same origin, a length within [`MAX_CONSOLE_BODY`]).
    fn console_response(
        &self,
        options: &SiteServerOptions,
        method: &str,
        headers: &HashMap<String, String>,
        body: Option<&[u8]>,
        body_len: u64,
        chunked: bool,
    ) -> Response {
        let h = base_headers(options);
        let res = |status: u16, mut h: Vec<(String, String)>, extra: &[(&str, &str)]| {
            h.extend(extra.iter().map(|(k, v)| (k.to_string(), v.to_string())));
            Response {
                status,
                headers: h,
                body: Body::empty(),
                note: None,
            }
        };
        if method != "POST" {
            return res(405, h, &[("allow", "POST"), ("content-length", "0")]);
        }
        if !is_same_origin_post(headers) {
            return res(403, h, &[("content-length", "0")]);
        }
        if chunked || body_len > MAX_CONSOLE_BODY {
            return res(413, h, &[("content-length", "0")]);
        }
        let text = String::from_utf8_lossy(body.unwrap_or_default());
        let Some(lines) = console_lines(&text, self.console) else {
            return res(400, h, &[("content-length", "0")]);
        };
        if !lines.is_empty() {
            let (ok, notice) = self.admit_console(Instant::now());
            if let Some(log) = &options.log {
                if let Some(n) = notice {
                    log(&n);
                }
                if ok {
                    for l in &lines {
                        log(l);
                    }
                }
            }
        }
        res(204, h, &[])
    }

    /// `--sync`, else None.
    pub fn sync(&self) -> Option<SyncMode> {
        self.sync
    }

    /// `--sync`: count a stream that opened for tab `id`; false when [`MAX_CLIENTS`] are connected
    /// (the stream is then not tracked).
    fn track(&self, id: &str, remote: &str, device: &str) -> bool {
        let Ok(mut known) = self.known.lock() else {
            return false;
        };
        let now = crate::store::now_iso();
        if !known.iter().any(|e| e.id == id) {
            if known.len() >= MAX_CLIENTS {
                let Some(gone) = known.iter().position(|e| e.streams == 0) else {
                    return false;
                };
                known.remove(gone);
            }
            known.push(ClientEntry {
                id: id.to_string(),
                remote: String::new(),
                device: String::new(),
                url: String::new(),
                title: String::new(),
                since: now.clone(),
                last_seen: String::new(),
                streams: 0,
                window: None,
            });
        }
        if let Some(e) = known.iter_mut().find(|e| e.id == id) {
            e.remote = remote.to_string();
            e.device = device.to_string();
            e.last_seen = now;
            e.streams += 1;
        }
        true
    }

    /// `--sync`: a stream of tab `id` closed.
    fn untrack(&self, id: &str) {
        if let Ok(mut known) = self.known.lock() {
            if let Some(e) = known.iter_mut().find(|e| e.id == id) {
                e.streams = e.streams.saturating_sub(1);
                e.last_seen = crate::store::now_iso();
            }
        }
    }

    /// `--sync`: take a page's location report (`LiveReload.report` in src/server.ts): the status
    /// to answer and the log line it gives.
    pub fn report(&self, r: &ClientReport, now: Instant, json: bool) -> (u16, Option<String>) {
        let Some(sync) = self.sync else {
            return (404, None);
        };
        let Ok(mut known) = self.known.lock() else {
            return (404, None);
        };
        let Some(e) = known.iter_mut().find(|e| e.id == r.id && e.streams > 0) else {
            return (404, None);
        };
        let (start, count) = match e.window {
            Some((start, count)) if now.duration_since(start) < CLIENT_WINDOW => (start, count + 1),
            _ => (now, 1),
        };
        e.window = Some((start, count));
        if count > CLIENT_REPORT_LIMIT {
            return (429, None);
        }
        let ts = crate::store::now_iso();
        let event = if e.url.is_empty() {
            Some("connect")
        } else if e.url != r.url {
            Some("navigate")
        } else {
            None
        };
        e.url = r.url.clone();
        e.title = r.title.clone();
        e.last_seen = ts.clone();
        let line = event.map(|ev| {
            client_log_line(json, &ts, ev, &r.id, &r.url, &r.title, &e.remote, &e.device)
        });
        drop(known);
        if r.nav {
            self.send_except(
                &format!("{{\"type\":\"navigate\",\"url\":{}}}", json_str(&r.url)),
                &r.id,
            );
        }
        if let (Some((x, y)), SyncMode::Scroll) = (r.scroll, sync) {
            self.send_except(
                &format!(
                    "{{\"type\":\"scroll\",\"url\":{},\"x\":{x},\"y\":{y}}}",
                    json_str(&r.url)
                ),
                &r.id,
            );
        }
        (204, line)
    }

    /// `--sync`: the connected pages as [`CLIENTS_PATH`] answers them (`clientsJson` in
    /// src/server.ts).
    pub fn clients_json(&self) -> String {
        let Ok(known) = self.known.lock() else {
            return "{\"clients\":[]}\n".into();
        };
        let mut list: Vec<&ClientEntry> = known.iter().filter(|e| e.streams > 0).collect();
        list.sort_by(|a, b| a.since.cmp(&b.since).then_with(|| a.id.cmp(&b.id)));
        let items: Vec<String> = list
            .iter()
            .map(|e| {
                format!(
                    "{{\"id\":{},\"url\":{},\"title\":{},\"remote\":{},\"device\":{},\"since\":{},\"lastSeen\":{}}}",
                    json_str(&e.id),
                    json_str(&e.url),
                    json_str(&e.title),
                    json_str(&e.remote),
                    json_str(&e.device),
                    json_str(&e.since),
                    json_str(&e.last_seen)
                )
            })
            .collect();
        format!("{{\"clients\":[{}]}}\n", items.join(","))
    }

    /// Send `event` to every open page except those of tab `id`.
    fn send_except(&self, event: &str, id: &str) {
        if let Ok(mut e) = self.events.lock() {
            let n = e.next;
            e.recent
                .push_back((n, event.to_string(), Some(id.to_string())));
            e.next += 1;
            while e.recent.len() > KEPT_EVENTS {
                e.recent.pop_front();
            }
        }
        self.changed.notify_all();
    }

    /// Send `event` (one line of JSON) to every open page.
    pub fn send(&self, event: &str) {
        if let Ok(mut f) = self.failure.lock() {
            if event.starts_with("{\"type\":\"error\"") {
                *f = Some(event.to_string());
            } else if event != BUILDING_EVENT {
                *f = None;
            }
        }
        if let Ok(mut e) = self.events.lock() {
            let id = e.next;
            e.recent.push_back((id, event.to_string(), None));
            e.next += 1;
            while e.recent.len() > KEPT_EVENTS {
                e.recent.pop_front();
            }
        }
        self.changed.notify_all();
    }

    pub fn reload(&self) {
        self.send(RELOAD_EVENT);
    }

    /// End every open stream.
    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.changed.notify_all();
    }

    /// Warn (once per policy text) when a CSP sent with an injected page blocks live reload.
    fn warn_csp(&self, warn: Option<&LogFn>, served: &str, policy: Option<&str>) {
        let (Some(warn), Some(policy)) = (warn, policy) else {
            return;
        };
        let Ok(mut seen) = self.warned_csp.lock() else {
            return;
        };
        if seen.contains(policy) {
            return;
        }
        let Some(blocked) = csp_blocks_reload(policy) else {
            return;
        };
        seen.insert(policy.to_string());
        let what = if blocked == "script-src" {
            format!("scripts from 'self' ({RELOAD_SCRIPT_PATH})")
        } else {
            format!("connections to 'self' ({RELOAD_PATH})")
        };
        warn(&format!("live reload: the Content-Security-Policy that _headers sets for {served} does not allow {what}, so open pages will not reload: {policy}"));
    }

    /// Open streams.
    pub fn clients(&self) -> usize {
        self.clients.load(Ordering::SeqCst)
    }

    /// Hold `out` open as a text/event-stream until the client goes away or [`LiveReload::close`].
    /// The headers keep proxies and tunnels from buffering or compressing it, and a comment every
    /// 15 s keeps idle connections from being cut (and finds clients that went away).
    /// A page that was connected to an earlier instance of this server (`last_event_id` differs
    /// from [`LiveReload::instance`]) is told to reload at once.
    /// With `--sync`, `client` is the tab ID the stream names, its address and device.
    fn stream(
        &self,
        out: &mut Conn,
        options: &SiteServerOptions,
        last_event_id: Option<&str>,
        client: Option<(String, String, &str)>,
    ) {
        let mut head = String::from("HTTP/1.1 200 OK\r\nx-content-type-options: nosniff\r\n");
        if let Some(id) = options
            .server_id
            .as_deref()
            .filter(|s| !s.is_empty() && is_header_text(s))
        {
            head.push_str(&format!("x-sitefile-server: {id}\r\n"));
        }
        if options.cors {
            head.push_str("access-control-allow-origin: *\r\n");
        }
        for (k, v) in isolation_headers(options) {
            head.push_str(&format!("{k}: {v}\r\n"));
        }
        for (k, v) in STREAM_HEADERS {
            head.push_str(&format!("{k}: {v}\r\n"));
        }
        head.push_str("connection: close\r\n\r\nretry: 1000\n\n");
        head.push_str(&format!("id: {}\n\n", self.instance));
        if last_event_id.is_some_and(|l| !l.is_empty() && l != self.instance) {
            head.push_str(&format!("data: {RELOAD_EVENT}\n\n"));
        }
        // A page opened while the last build is broken shows the error at once.
        if let Some(f) = self.failure.lock().ok().and_then(|f| f.clone()) {
            head.push_str(&format!("data: {f}\n\n"));
        }
        if out
            .write_all(head.as_bytes())
            .and_then(|_| out.flush())
            .is_err()
        {
            return;
        }
        self.clients.fetch_add(1, Ordering::SeqCst);
        let client = client
            .filter(|_| self.sync.is_some())
            .filter(|(id, remote, device)| self.track(id, remote, device))
            .map(|(id, _, _)| id);
        let mut seen = self.events.lock().map(|e| e.next).unwrap_or(0);
        loop {
            let Ok(e) = self.events.lock() else { break };
            let Ok((e, _)) = self
                .changed
                .wait_timeout_while(e, Duration::from_secs(15), |e| {
                    e.next == seen && !self.closed.load(Ordering::SeqCst)
                })
            else {
                break;
            };
            let mut msg = String::new();
            for (id, ev, skip) in &e.recent {
                if *id >= seen && (skip.is_none() || *skip != client) {
                    msg.push_str(&format!("data: {ev}\n\n"));
                }
            }
            seen = e.next;
            drop(e);
            if self.closed.load(Ordering::SeqCst) {
                break;
            }
            // a comment line every 15 s finds clients that went away
            if msg.is_empty() {
                msg.push_str(": ping\n\n");
            }
            if out
                .write_all(msg.as_bytes())
                .and_then(|_| out.flush())
                .is_err()
            {
                break;
            }
        }
        self.clients.fetch_sub(1, Ordering::SeqCst);
        if let Some(id) = &client {
            self.untrack(id);
        }
    }
}

/// A response with no body: `status`, the base headers and `extra`.
fn empty_response(options: &SiteServerOptions, status: u16, extra: &[(&str, &str)]) -> Response {
    let mut headers = base_headers(options);
    for (k, v) in extra {
        match headers.iter_mut().find(|(h, _)| h == k) {
            Some(h) => h.1 = v.to_string(),
            None => headers.push((k.to_string(), v.to_string())),
        }
    }
    Response {
        status,
        headers,
        body: Body::empty(),
        note: None,
    }
}

/// `--sync`: the answer to a request for [`CLIENT_PATH`]; `body` is the POST body when it was
/// read (same origin, at most [`MAX_CLIENT_BODY`]).
fn client_post_response(
    live: Option<&LiveReload>,
    options: &SiteServerOptions,
    req: &Request,
    body: Option<&[u8]>,
) -> Response {
    let Some(live) = live else {
        return empty_response(options, 404, &[("content-length", "0")]);
    };
    if req.method != "POST" {
        return empty_response(options, 405, &[("allow", "POST"), ("content-length", "0")]);
    }
    if !is_same_origin_post(&req.headers) {
        return empty_response(options, 403, &[("content-length", "0")]);
    }
    if req.chunked || req.body_len > MAX_CLIENT_BODY {
        return empty_response(options, 413, &[("content-length", "0")]);
    }
    let text = String::from_utf8_lossy(body.unwrap_or_default());
    let Some(r) = parse_client_report(&text) else {
        return empty_response(options, 400, &[("content-length", "0")]);
    };
    let (status, line) = live.report(&r, Instant::now(), options.log_json);
    if let (Some(line), Some(log)) = (line, &options.log) {
        log(&line);
    }
    if status == 204 {
        empty_response(options, 204, &[])
    } else {
        empty_response(options, status, &[("content-length", "0")])
    }
}

/// `--sync`: the answer to a request for [`CLIENTS_PATH`] (loopback only, not from a page).
fn clients_response(
    live: Option<&LiveReload>,
    options: &SiteServerOptions,
    req: &Request,
    peer: Option<&str>,
) -> Response {
    let Some(live) = live else {
        return empty_response(options, 404, &[("content-length", "0")]);
    };
    if req.method != "GET" && req.method != "HEAD" {
        return empty_response(
            options,
            405,
            &[("allow", "GET, HEAD"), ("content-length", "0")],
        );
    }
    if !is_operator_request(peer.unwrap_or(""), &req.headers) {
        return empty_response(options, 403, &[("content-length", "0")]);
    }
    let json = live.clients_json();
    let mut r = empty_response(
        options,
        200,
        &[
            ("content-type", "application/json"),
            ("cache-control", "no-store"),
            ("content-length", &json.len().to_string()),
        ],
    );
    if req.method == "GET" {
        r.body = json.into_bytes().into();
    }
    r
}

/// `html` with [`RELOAD_SCRIPT`] inserted before the last `</body` (ASCII case-insensitive), else appended.
pub fn inject_reload_script(html: &[u8]) -> Vec<u8> {
    let needle = b"</body";
    let at = (0..html.len().saturating_sub(needle.len() - 1))
        .rev()
        .find(|&i| html[i..i + needle.len()].eq_ignore_ascii_case(needle));
    let mut out = Vec::with_capacity(html.len() + RELOAD_SCRIPT.len());
    match at {
        Some(i) => {
            out.extend_from_slice(&html[..i]);
            out.extend_from_slice(RELOAD_SCRIPT.as_bytes());
            out.extend_from_slice(&html[i..]);
        }
        None => {
            out.extend_from_slice(html);
            out.extend_from_slice(RELOAD_SCRIPT.as_bytes());
        }
    }
    out
}

/// The origin form of a request target: an absolute-form target (`http://host/path?q`, RFC 9112
/// section 3.2.2) loses its scheme and authority (`/path?q`, or `/` for an empty path); any other
/// target is returned as it is. The authority is not checked.
/// Whether `s` is a dotted-decimal IPv4 address.
fn is_ipv4(s: &str) -> bool {
    let parts: Vec<&str> = s.split('.').collect();
    parts.len() == 4
        && parts.iter().all(|p| {
            !p.is_empty()
                && p.len() <= 3
                && p.bytes().all(|b| b.is_ascii_digit())
                && p.parse::<u32>().is_ok_and(|n| n <= 255)
        })
}

/// The DNS-rebinding guard of [`SiteServerOptions::allowed_hosts`] (`hostAllowed` in
/// src/server.ts): whether a `Host` header value may be answered.
pub fn host_allowed(allowed: Option<&[String]>, host: Option<&str>) -> bool {
    let (Some(allowed), Some(host)) = (allowed, host) else {
        return true;
    };
    if allowed.iter().any(|e| e == "*") {
        return true;
    }
    // Node keeps the first of repeated Host headers; ours are joined with ", ".
    let h = host.split(',').next().unwrap_or("").trim();
    if h.is_empty() {
        return true;
    }
    let port_ok = |p: &str| {
        p.is_empty() || (p.starts_with(':') && p[1..].bytes().all(|b| b.is_ascii_digit()))
    };
    if let Some(rest) = h.strip_prefix('[') {
        return match rest.find(']') {
            Some(close) => {
                close > 0
                    && rest[..close]
                        .bytes()
                        .all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.')
                    && port_ok(&rest[close + 1..])
            }
            None => false,
        };
    }
    // `^(.*?)(:[0-9]*)?$`: the port is the shortest `:digits` suffix that leaves the rest.
    let name = h
        .match_indices(':')
        .map(|(i, _)| i)
        .find(|&i| port_ok(&h[i..]))
        .map_or(h, |i| &h[..i]);
    let mut name = name.to_ascii_lowercase();
    if name.ends_with('.') {
        name.pop();
    }
    if is_ipv4(&name) || name == "localhost" || name.ends_with(".localhost") {
        return true;
    }
    allowed.iter().any(|e| match e.strip_prefix('.') {
        Some(base) => name == base || name.ends_with(e.as_str()),
        None => name == *e,
    })
}

/// An `--allowed-host` value, lowercased: `*`, or a host name (letters, digits, `-`, `.`; a
/// leading `.` for subdomains). `None` when invalid.
pub fn parse_allowed_host(value: &str) -> Option<String> {
    let v = value.trim().to_ascii_lowercase();
    if v == "*" {
        return Some(v);
    }
    let body = v.strip_prefix('.').unwrap_or(&v);
    let body = body.strip_suffix('.').unwrap_or(body);
    let ok = !body.is_empty()
        && body.split('.').all(|label| {
            !label.is_empty()
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        });
    ok.then(|| v.strip_suffix('.').unwrap_or(&v).to_string())
}

pub fn origin_form(target: &str) -> std::borrow::Cow<'_, str> {
    let b = target.as_bytes();
    let scheme = if b.len() >= 7 && b[..7].eq_ignore_ascii_case(b"http://") {
        7
    } else if b.len() >= 8 && b[..8].eq_ignore_ascii_case(b"https://") {
        8
    } else {
        return std::borrow::Cow::Borrowed(target);
    };
    let after = &target[scheme..];
    let rest = &after[after.find(['/', '?', '#']).unwrap_or(after.len())..];
    if rest.starts_with('/') {
        std::borrow::Cow::Borrowed(rest)
    } else {
        std::borrow::Cow::Owned(format!("/{rest}"))
    }
}

/// The request path: `url` up to `?` or `#`.
fn raw_path_of(url: &str) -> &str {
    let end = url.find(['?', '#']).unwrap_or(url.len());
    &url[..end]
}

const NOT_FOUND_PAGE: &str =
    "<!doctype html><meta charset=\"utf-8\"><title>404 Not Found</title><h1>404 Not Found</h1>\n";
const BAD_REQUEST_PAGE: &str = "<!doctype html><meta charset=\"utf-8\"><title>400 Bad Request</title><h1>400 Bad Request</h1>\n";
/// A served connection: plain TCP, or a TLS session over it (`--tls-cert`). Clones share the
/// socket and the session; the connection loop reads and writes from one thread.
pub struct Conn {
    tcp: TcpStream,
    tls: Option<Arc<Mutex<rustls::ServerConnection>>>,
}

impl Conn {
    fn try_clone(&self) -> io::Result<Conn> {
        Ok(Conn {
            tcp: self.tcp.try_clone()?,
            tls: self.tls.clone(),
        })
    }
    fn peer_addr(&self) -> io::Result<SocketAddr> {
        self.tcp.peer_addr()
    }
    fn local_addr(&self) -> io::Result<SocketAddr> {
        self.tcp.local_addr()
    }
    fn set_read_timeout(&self, d: Option<Duration>) -> io::Result<()> {
        self.tcp.set_read_timeout(d)
    }
    fn set_nodelay(&self, on: bool) -> io::Result<()> {
        self.tcp.set_nodelay(on)
    }
    fn shutdown(&mut self, how: Shutdown) -> io::Result<()> {
        if let Some(t) = &self.tls {
            if let Ok(mut c) = t.lock() {
                c.send_close_notify();
                let _ = c.complete_io(&mut self.tcp);
            }
        }
        self.tcp.shutdown(how)
    }
}

impl Read for Conn {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match &self.tls {
            None => self.tcp.read(buf),
            Some(t) => {
                let mut c = t.lock().map_err(|_| io::Error::other("tls session"))?;
                rustls::Stream::new(&mut *c, &mut self.tcp).read(buf)
            }
        }
    }
}

impl Write for Conn {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match &self.tls {
            None => self.tcp.write(buf),
            Some(t) => {
                let mut c = t.lock().map_err(|_| io::Error::other("tls session"))?;
                rustls::Stream::new(&mut *c, &mut self.tcp).write(buf)
            }
        }
    }
    fn flush(&mut self) -> io::Result<()> {
        match &self.tls {
            None => self.tcp.flush(),
            Some(t) => {
                let mut c = t.lock().map_err(|_| io::Error::other("tls session"))?;
                rustls::Stream::new(&mut *c, &mut self.tcp).flush()
            }
        }
    }
}

/// The TLS configuration of `--tls-cert`/`--tls-key`: a PEM certificate chain and private key.
pub fn tls_config(cert_pem: &[u8], key_pem: &[u8]) -> Result<Arc<rustls::ServerConfig>> {
    use rustls::pki_types::pem::PemObject;
    use rustls::pki_types::{CertificateDer, PrivateKeyDer};
    let bad = |m: String| SitefileError::plain(E_USAGE, m);
    let certs: Vec<CertificateDer<'static>> = CertificateDer::pem_slice_iter(cert_pem)
        .collect::<std::result::Result<_, _>>()
        .map_err(|e| bad(format!("--tls-cert: not a PEM certificate: {e}")))?;
    if certs.is_empty() {
        return Err(bad("--tls-cert: no certificate in the file".into()));
    }
    let key = PrivateKeyDer::from_pem_slice(key_pem)
        .map_err(|e| bad(format!("--tls-key: not a PEM private key: {e}")))?;
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| bad(format!("TLS: {e}")))?
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .map_err(|e| bad(format!("--tls-key does not match --tls-cert: {e}")))?;
    Ok(Arc::new(config))
}

/// A parsed CIDR block: 4 or 16 address bytes and a prefix length.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cidr {
    pub bytes: Vec<u8>,
    pub prefix: u32,
}

/// `--allow-ip` / `--deny-ip` blocks.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct IpRules {
    pub allow: Vec<Cidr>,
    pub deny: Vec<Cidr>,
}

/// Address bytes of an IPv4 or IPv6 literal (`::ffff:a.b.c.d` becomes IPv4; `ipBytes` in
/// src/server.ts).
pub fn ip_bytes(text: &str) -> Option<Vec<u8>> {
    let t = match text.get(..7) {
        Some(p) if p.eq_ignore_ascii_case("::ffff:") && text[7..].contains('.') => &text[7..],
        _ => text,
    };
    if is_ipv4(t) {
        return Some(t.split('.').map(|p| p.parse::<u8>().unwrap_or(0)).collect());
    }
    if t.is_empty() || !t.contains(':') || !t.bytes().all(|b| b.is_ascii_hexdigit() || b == b':') {
        return None;
    }
    let halves: Vec<&str> = t.split("::").collect();
    if halves.len() > 2 {
        return None;
    }
    let words = |h: &str| -> Option<Vec<u16>> {
        if h.is_empty() {
            return Some(Vec::new());
        }
        h.split(':')
            .map(|w| {
                if (1..=4).contains(&w.len()) {
                    u16::from_str_radix(w, 16).ok()
                } else {
                    None
                }
            })
            .collect()
    };
    let a = words(halves[0])?;
    let b = if halves.len() == 2 {
        words(halves[1])?
    } else {
        Vec::new()
    };
    let used = a.len() + b.len();
    let fill = if halves.len() == 2 {
        if used >= 8 {
            return None;
        }
        8 - used
    } else {
        0
    };
    if used + fill != 8 {
        return None;
    }
    let mut all = a;
    all.extend(std::iter::repeat_n(0u16, fill));
    all.extend(b);
    Some(all.iter().flat_map(|w| w.to_be_bytes()).collect())
}

/// `a.b.c.d/n`, `x::y/n` or a bare address (`parseCidr` in src/server.ts).
pub fn parse_cidr(text: &str) -> Option<Cidr> {
    let parts: Vec<&str> = text.trim().split('/').collect();
    if parts.len() > 2 {
        return None;
    }
    let bytes = ip_bytes(parts[0])?;
    let max = (bytes.len() * 8) as u32;
    let prefix = match parts.get(1) {
        None => max,
        Some(l) if (1..=3).contains(&l.len()) && l.bytes().all(|b| b.is_ascii_digit()) => {
            l.parse().ok()?
        }
        Some(_) => return None,
    };
    (prefix <= max).then_some(Cidr { bytes, prefix })
}

fn cidr_contains(c: &Cidr, ip: &[u8]) -> bool {
    c.bytes.len() == ip.len()
        && (0..c.prefix as usize).all(|bit| {
            let mask = 0x80u8 >> (bit % 8);
            c.bytes[bit / 8] & mask == ip[bit / 8] & mask
        })
}

/// Whether `--allow-ip`/`--deny-ip` let a client in (`ipAllowed` in src/server.ts).
pub fn ip_allowed(rules: Option<&IpRules>, remote: &str) -> bool {
    let Some(r) = rules else { return true };
    if is_loopback_text(remote) {
        return true;
    }
    let Some(ip) = ip_bytes(remote) else {
        return false;
    };
    if r.deny.iter().any(|c| cidr_contains(c, &ip)) {
        return false;
    }
    r.allow.is_empty() || r.allow.iter().any(|c| cidr_contains(c, &ip))
}

/// `isLoopbackAddress` in src/server.ts.
fn is_loopback_text(ip: &str) -> bool {
    let t = match ip.get(..7) {
        Some(p) if p.eq_ignore_ascii_case("::ffff:") => &ip[7..],
        _ => ip,
    };
    ip == "::1" || t.starts_with("127.")
}

/// A short device name from a `User-Agent` (`deviceOf` in src/server.ts).
pub fn device_of(user_agent: Option<&str>) -> &'static str {
    let ua = user_agent.unwrap_or("");
    for (needle, name) in [
        ("iPhone", "iPhone"),
        ("iPad", "iPad"),
        ("Android", "Android"),
        ("Windows", "Windows"),
        ("Macintosh", "Mac"),
        ("Linux", "Linux"),
    ] {
        if ua.contains(needle) {
            return name;
        }
    }
    "other"
}

/// Loopback, also as an IPv4-mapped IPv6 address (`::ffff:127.0.0.1`).
fn is_loopback_ip(ip: &std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(a) => a.is_loopback(),
        std::net::IpAddr::V6(a) => {
            a.is_loopback() || a.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
        }
    }
}

/// The first of repeated header values (ours are joined with `, `; Node keeps the first
/// `Authorization`).
fn first_value(v: Option<&String>) -> Option<&str> {
    v.map(|s| s.split(',').next().unwrap_or("").trim())
}

/// The headers every response starts with (`base` in src/server.ts).
fn base_headers(options: &SiteServerOptions) -> Vec<(String, String)> {
    let mut base: Vec<(String, String)> = vec![
        ("x-content-type-options".into(), "nosniff".into()),
        ("cache-control".into(), "no-cache".into()),
    ];
    if let Some(id) = options
        .server_id
        .as_deref()
        .filter(|s| !s.is_empty() && is_header_text(s))
    {
        base.push(("x-sitefile-server".into(), id.to_string()));
    }
    if options.cors {
        base.push(("access-control-allow-origin".into(), "*".into()));
    }
    if options.noindex {
        base.push(("x-robots-tag".into(), "noindex".into()));
    }
    base.extend(isolation_headers(options));
    base
}

/// One access-log request, as [`access_log_line`] writes it.
pub struct AccessLogEntry<'a> {
    pub ts: &'a str,
    pub method: &'a str,
    /// The request target as received (made printable).
    pub target: &'a str,
    pub status: u16,
    pub bytes: usize,
    pub ms: f64,
    /// `Content-Range` of a `206`/`416`.
    pub range: Option<&'a str>,
    /// The client address (`--log-ip`, or a non-loopback client with client info).
    /// What answered, as the `_redirects` log note (` → /new (_redirects:3)`).
    pub note: Option<&'a str>,
    /// The client address (`--log-ip`).
    pub remote: Option<&'a str>,
    /// The client's device ([`device_of`]).
    pub device: Option<&'a str>,
}

fn json_str(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
}

/// An access-log line, text or JSON (`accessLogLine` in src/server.ts; the JSON form is a stable
/// contract, docs/CLI.md).
pub fn access_log_line(json: bool, e: &AccessLogEntry) -> String {
    let target = printable(e.target);
    if !json {
        return format!(
            "{} {target} {} {} {:.1}ms{}{}{}",
            e.method,
            e.status,
            e.bytes,
            e.ms,
            e.note.unwrap_or(""),
            e.remote.map(|r| format!(" {r}")).unwrap_or_default(),
            e.device.map(|d| format!(" {d}")).unwrap_or_default()
        );
    }
    let (path, query) = match target.find('?') {
        Some(q) => (&target[..q], &target[q + 1..]),
        None => (target.as_str(), ""),
    };
    format!(
        "{{\"type\":\"request\",\"ts\":{},\"method\":{},\"path\":{},\"query\":{},\"status\":{},\"bytes\":{},\"ms\":{:.1},\"encoding\":\"identity\",\"range\":{}{}{}{}}}",
        json_str(e.ts),
        json_str(e.method),
        json_str(path),
        json_str(query),
        e.status,
        e.bytes,
        e.ms,
        e.range.map(json_str).unwrap_or_else(|| "null".into()),
        e.note
            .map(|n| format!(",\"note\":{}", json_str(n.strip_prefix(" \u{2192} ").unwrap_or(n))))
            .unwrap_or_default(),
        e.remote
            .map(|r| format!(",\"remote\":{}", json_str(r)))
            .unwrap_or_default(),
        e.device
            .map(|d| format!(",\"device\":{}", json_str(d)))
            .unwrap_or_default()
    )
}

/// A log line that is not a request, as a JSON object (`jsonLogLine` in src/server.ts).
pub fn json_log_line(ts: &str, line: &str) -> String {
    let (kind, message) = if let Some(m) = line.strip_prefix("warning: ") {
        ("warning", m)
    } else if line.starts_with("error") {
        ("error", line)
    } else {
        ("message", line)
    };
    format!(
        "{{\"type\":{},\"ts\":{},\"message\":{}}}",
        json_str(kind),
        json_str(ts),
        json_str(message)
    )
}

/// `{"type":"started","ts","site","files","url"}` (`startedLogLine` in src/server.ts).
pub fn started_log_line(ts: &str, site: &str, files: usize, url: &str) -> String {
    format!(
        "{{\"type\":\"started\",\"ts\":{},\"site\":{},\"files\":{files},\"url\":{}}}",
        json_str(ts),
        json_str(site),
        json_str(url)
    )
}

/// `{"type":"stopped","ts","signal"}` (`stoppedLogLine` in src/server.ts).
pub fn stopped_log_line(ts: &str, signal: &str) -> String {
    format!(
        "{{\"type\":\"stopped\",\"ts\":{},\"signal\":{}}}",
        json_str(ts),
        json_str(signal)
    )
}

/// A detached server's log line as JSON (`logLineAsJson` in src/server.ts).
pub fn log_line_as_json(line: &str) -> String {
    if line.starts_with('{') {
        return line.to_string();
    }
    let is_ts = |t: &str| {
        let b = t.as_bytes();
        b.len() > 11
            && b[..4].iter().all(u8::is_ascii_digit)
            && b[4] == b'-'
            && b[5..7].iter().all(u8::is_ascii_digit)
            && b[7] == b'-'
            && b[8..10].iter().all(u8::is_ascii_digit)
            && b[10] == b'T'
            && b.ends_with(b"Z")
            && b.len() > 12
            && b[11..b.len() - 1]
                .iter()
                .all(|c| c.is_ascii_digit() || *c == b':' || *c == b'.')
    };
    let Some((ts, rest)) = line.split_once(' ').filter(|(t, _)| is_ts(t)) else {
        return json_log_line("", line);
    };
    if let Some(r) = parse_text_request(rest) {
        return access_log_line(
            true,
            &AccessLogEntry {
                ts,
                method: r.0,
                target: r.1,
                status: r.2,
                bytes: r.3,
                ms: r.4,
                range: None,
                note: None,
                remote: r.5,
                device: None,
            },
        );
    }
    if let Some(body) = rest.strip_prefix("serving ") {
        if let Some((site, tail)) = body.rsplit_once(" (") {
            if let Some((n, url)) = tail.split_once(" files) at ") {
                if !n.is_empty()
                    && n.bytes().all(|b| b.is_ascii_digit())
                    && !url.is_empty()
                    && !url.contains(char::is_whitespace)
                    && !site.is_empty()
                {
                    if let Ok(files) = n.parse() {
                        return started_log_line(ts, site, files, url);
                    }
                }
            }
        }
    }
    if let Some(sig) = rest
        .strip_prefix("received ")
        .and_then(|r| r.strip_suffix(", shutting down"))
        .filter(|s| {
            s.len() > 3 && s.starts_with("SIG") && s[3..].bytes().all(|b| b.is_ascii_uppercase())
        })
    {
        return stopped_log_line(ts, sig);
    }
    json_log_line(ts, rest)
}

/// `METHOD target STATUS BYTES MS.Dms[ remote]`, a text access-log line.
#[allow(clippy::type_complexity)]
fn parse_text_request(rest: &str) -> Option<(&str, &str, u16, usize, f64, Option<&str>)> {
    let parts: Vec<&str> = rest.split(' ').collect();
    if !(5..=6).contains(&parts.len()) || parts.iter().any(|p| p.is_empty()) {
        return None;
    }
    let method = parts[0];
    let mb = method.as_bytes();
    if !mb[0].is_ascii_uppercase() || !mb.iter().all(|b| b.is_ascii_uppercase() || *b == b'-') {
        return None;
    }
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if parts[2].len() != 3 || !digits(parts[2]) || !digits(parts[3]) {
        return None;
    }
    let ms = parts[4].strip_suffix("ms")?;
    let (whole, frac) = ms.split_once('.')?;
    if !digits(whole) || frac.len() != 1 || !digits(frac) {
        return None;
    }
    if parts[1].contains(char::is_whitespace) {
        return None;
    }
    Some((
        method,
        parts[1],
        parts[2].parse().ok()?,
        parts[3].parse().ok()?,
        ms.parse().ok()?,
        parts.get(5).copied(),
    ))
}

/// [`SiteServerOptions::gzip_cache`].
pub type GzipCache = Arc<Mutex<HashMap<String, Arc<Vec<u8>>>>>;

/// Whether an `Accept-Encoding` value accepts `coding` (`acceptsEncoding` in src/server.ts).
pub fn accepts_encoding(header: Option<&str>, coding: &str) -> bool {
    let Some(h) = header else { return false };
    let mut star: Option<bool> = None;
    for part in h.split(',') {
        let mut it = part.split(';').map(js_trim);
        let name = it.next().unwrap_or("").to_ascii_lowercase();
        let mut q = 1.0f64;
        for p in it {
            let b = p.as_bytes();
            if b.first().is_some_and(|c| *c == b'q' || *c == b'Q') {
                let rest = p[1..].trim_start_matches([' ', '\t']);
                if let Some(v) = rest.strip_prefix('=') {
                    let v = v.trim_start_matches([' ', '\t']);
                    if !v.is_empty() && v.bytes().all(|c| c.is_ascii_digit() || c == b'.') {
                        q = v.parse().unwrap_or(f64::NAN);
                    }
                }
            }
        }
        let ok = q.is_finite() && q > 0.0;
        if name == coding {
            return ok;
        }
        if name == "*" {
            star = Some(ok);
        }
    }
    star.unwrap_or(false)
}

/// Media types worth compressing (`isCompressible` in src/server.ts).
pub fn is_compressible(mime: &str) -> bool {
    let t = mime.split(';').next().unwrap_or("").trim();
    t.starts_with("text/")
        || t.ends_with("+json")
        || t.ends_with("+xml")
        || [
            "application/json",
            "application/xml",
            "application/javascript",
            "application/wasm",
            "image/svg+xml",
        ]
        .contains(&t)
}

/// `--throttle` limits (`Throttle` in src/server.ts).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Throttle {
    pub bytes_per_second: u64,
    pub latency_ms: u64,
}

/// `3g`, `slow-3g` (Chrome DevTools' presets) or `<kbit/s>[/<latency ms>]`.
pub fn parse_throttle(value: &str) -> Option<Throttle> {
    match value {
        "3g" => {
            return Some(Throttle {
                bytes_per_second: 200_000,
                latency_ms: 150,
            })
        }
        "slow-3g" => {
            return Some(Throttle {
                bytes_per_second: 50_000,
                latency_ms: 400,
            })
        }
        _ => {}
    }
    let (rate, latency) = match value.split_once('/') {
        Some((r, l)) => (r, Some(l)),
        None => (value, None),
    };
    let digits =
        |s: &str, max: usize| (1..=max).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit());
    if !digits(rate, 7) || latency.is_some_and(|l| !digits(l, 5)) {
        return None;
    }
    let kbps: u64 = rate.parse().ok()?;
    if kbps == 0 {
        return None;
    }
    Some(Throttle {
        bytes_per_second: kbps * 125,
        latency_ms: latency.map(|l| l.parse().unwrap_or(0)).unwrap_or(0),
    })
}

/// A content type `--mime` accepts (`MIME_VALUE` in src/server.ts).
fn is_mime_value(t: &str) -> bool {
    let tok = |s: &str| {
        let b = s.as_bytes();
        !b.is_empty()
            && b[0].is_ascii_alphanumeric()
            && b.iter()
                .all(|c| c.is_ascii_alphanumeric() || b"!#$&^_.+-".contains(c))
    };
    let (main, params) = match t.find(';') {
        Some(i) => (&t[..i], Some(&t[i..])),
        None => (t, None),
    };
    let main = if params.is_some() {
        main.trim_end_matches(' ')
    } else {
        main
    };
    let Some((a, b)) = main.split_once('/') else {
        return false;
    };
    tok(a) && tok(b) && params.is_none_or(|p| p.bytes().all(|c| (0x20..=0x7e).contains(&c)))
}

fn mime_ext(e: &str) -> Option<String> {
    let ext = e.strip_prefix('.').unwrap_or(e).to_ascii_lowercase();
    (!ext.is_empty()
        && ext
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"_+-".contains(&c)))
    .then_some(ext)
}

/// `--mime ext=type` (`parseMimeFlag` in src/server.ts).
pub fn parse_mime_flag(value: &str) -> Option<(String, String)> {
    let i = value.find('=').filter(|i| *i > 0)?;
    let ext = mime_ext(&value[..i])?;
    let t = value[i + 1..].trim();
    is_mime_value(t).then(|| (ext, t.to_string()))
}

/// A `mime.types` file (`parseMimeTypes` in src/server.ts), in file order.
pub fn parse_mime_types(text: &str, origin: &str) -> Result<Vec<(String, String)>> {
    let mut out: Vec<(String, String)> = Vec::new();
    for (n, raw) in text.split('\n').enumerate() {
        let mut line = raw.split('#').next().unwrap_or("").to_string();
        let lead = line.trim_start_matches([' ', '\t']);
        if let Some(rest) = lead.strip_prefix("types") {
            if !rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_') {
                line = format!(" {rest}");
            }
        }
        let line: String = line
            .chars()
            .map(|c| if matches!(c, '{' | '}' | ';') { ' ' } else { c })
            .collect();
        let line = js_trim(&line);
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split([' ', '\t']).filter(|p| !p.is_empty());
        let t = parts.next().unwrap_or("");
        if !is_mime_value(t) {
            return Err(SitefileError::plain(
                E_USAGE,
                format!("{origin}:{}: not a content type: {t}", n + 1),
            ));
        }
        for e in parts {
            let Some(ext) = mime_ext(e) else {
                return Err(SitefileError::plain(
                    E_USAGE,
                    format!("{origin}:{}: not an extension: {e}", n + 1),
                ));
            };
            match out.iter_mut().find(|(k, _)| *k == ext) {
                Some(slot) => slot.1 = t.to_string(),
                None => out.push((ext, t.to_string())),
            }
        }
    }
    Ok(out)
}

/// Production cache headers to preview instead of `no-cache` (`serve --max-age`).
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachePreview {
    /// Seconds for files other than HTML: `public, max-age=N`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_age: Option<u64>,
    /// Adds `immutable` to the non-HTML value (needs `max_age`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub immutable: bool,
    /// Seconds for HTML pages (`None`: they keep `no-cache`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_age_html: Option<u64>,
}

/// The `Cache-Control` a file of media type `mime` gets under `cache` (`cacheControlFor` in
/// src/server.ts), or `None` to keep `no-cache`.
pub fn cache_control_for(mime: &str, cache: Option<&CachePreview>) -> Option<String> {
    let c = cache?;
    if mime.starts_with("text/html") {
        return c.max_age_html.map(|n| format!("public, max-age={n}"));
    }
    c.max_age.map(|n| {
        format!(
            "public, max-age={n}{}",
            if c.immutable { ", immutable" } else { "" }
        )
    })
}

/// Whether `v` is a `Cross-Origin-Embedder-Policy` that [`SiteServerOptions::isolate`] may hold.
fn is_coep(v: &str) -> bool {
    v == "require-corp" || v == "credentialless"
}

/// Whether `v` may be sent as the `x-sitefile-server` header: printable ASCII, no space at either end.
fn is_header_text(v: &str) -> bool {
    v.bytes().all(|b| (0x20..=0x7e).contains(&b)) && !v.starts_with(' ') && !v.ends_with(' ')
}

/// Why the options that are written into a header as they are cannot be: an `isolate` that is not a policy
/// (a browser ignores it, so the page is silently not isolated) or a `server_id` with characters a header
/// cannot carry (a line break would start another header). TypeScript twins: `coepOf` and `siteBaseHeaders`
/// in `src/site-core.ts`; there `isolate` also takes a boolean, which this typed option has no use for.
fn header_options_problem(options: &SiteServerOptions) -> Option<String> {
    if let Some(v) = options.isolate.as_deref().filter(|v| !is_coep(v)) {
        return Some(format!(
            "isolate expects 'require-corp' or 'credentialless', got '{v}'"
        ));
    }
    if options
        .server_id
        .as_deref()
        .is_some_and(|id| !is_header_text(id))
    {
        return Some(
            "serverId expects printable ASCII characters (it is sent as the x-sitefile-server header)"
                .to_string(),
        );
    }
    None
}

/// The `--isolate` headers ([`SiteServerOptions::isolate`]); none for a value that is not a policy
/// ([`check_options`] refuses it, and a handler used anyway answers `500`).
fn isolation_headers(options: &SiteServerOptions) -> Vec<(String, String)> {
    match options.isolate.as_deref().filter(|v| is_coep(v)) {
        Some(coep) => vec![
            ("cross-origin-opener-policy".into(), "same-origin".into()),
            ("cross-origin-embedder-policy".into(), coep.to_string()),
            ("cross-origin-resource-policy".into(), "same-origin".into()),
        ],
        None => Vec::new(),
    }
}

/// `Access-Control-Request-Headers` echoed in a preflight answer, when it is a plain list of
/// header names (`preflightHeaders` in src/server.ts).
fn preflight_headers(value: Option<&str>) -> Option<String> {
    let v = value?.trim();
    let ok = !v.is_empty()
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b" \t,!#$%&'*+-.^_`|~".contains(&b));
    ok.then(|| v.to_string())
}

const FORBIDDEN_PAGE: &str =
    "<!doctype html><meta charset=\"utf-8\"><title>403 Forbidden</title><h1>403 Forbidden</h1>\n";
const UNAUTHORIZED_PAGE: &str = "<!doctype html><meta charset=\"utf-8\"><title>401 Unauthorized</title><h1>401 Unauthorized</h1>\n";
const FORBIDDEN_HOST_PAGE: &str = "<!doctype html><meta charset=\"utf-8\"><title>403 Forbidden</title><h1>403 Forbidden</h1><p>This server answers requests for localhost and IP addresses only. To allow another host name, restart it with <code>--allowed-host &lt;name&gt;</code>.</p>\n";
pub(crate) const ERROR_PAGE: &str = "<!doctype html><meta charset=\"utf-8\"><title>500 Internal Server Error</title><h1>500 Internal Server Error</h1>\n";
const METHOD_PAGE: &str = "<!doctype html><meta charset=\"utf-8\"><title>405 Method Not Allowed</title><h1>405 Method Not Allowed</h1>\n";

/// `decodeURIComponent`, or `None` where it would throw.
fn decode_uri_component(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = |c: u8| (c as char).to_digit(16);
            let (h, l) = (
                b.get(i + 1).copied().and_then(hex)?,
                b.get(i + 2).copied().and_then(hex)?,
            );
            out.push((h * 16 + l) as u8);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Decode a request path into safe segments, or `None` when it is malformed or unsafe.
pub fn safe_segments(raw_path: &str) -> Option<Vec<String>> {
    if !raw_path.starts_with('/') || raw_path.contains('\\') || raw_path.contains('\0') {
        return None;
    }
    let mut out = Vec::new();
    for raw in raw_path.split('/') {
        if raw.is_empty() {
            continue;
        }
        let seg = decode_uri_component(raw)?;
        // A decoded '/', '\', NUL, control character, '.' or '..' could change what is read.
        if seg == "."
            || seg == ".."
            || seg
                .chars()
                .any(|c| c == '\\' || c == '/' || (c as u32) < 0x20 || c == '\u{7f}')
        {
            return None;
        }
        // Tree paths are NFC; a request for an NFD spelling finds the same file.
        out.push(crate::paths::nfc(&seg).into_owned());
    }
    Some(out)
}

const DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/// Days since 1970-01-01 of a proleptic Gregorian date (month 1..=12).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// An IMF-fixdate (`Sun, 06 Nov 1994 08:49:37 GMT`, RFC 9110 section 5.6.7) for Unix seconds.
pub fn http_date(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // civil_from_days (Howard Hinnant)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{}, {d:02} {} {y:04} {:02}:{:02}:{:02} GMT",
        DAYS[(days + 4).rem_euclid(7) as usize],
        MONTHS[(m - 1) as usize],
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

/// Unix seconds of an IMF-fixdate, or `None` for anything else (the obsolete formats too).
pub fn parse_http_date(value: &str) -> Option<i64> {
    let v = value.trim();
    let b = v.as_bytes();
    if b.len() != 29 || &v[3..5] != ", " || &v[25..] != " GMT" {
        return None;
    }
    let num = |r: std::ops::Range<usize>| -> Option<i64> {
        let t = v.get(r)?;
        if !t.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        t.parse().ok()
    };
    if b[7] != b' ' || b[11] != b' ' || b[16] != b' ' || b[19] != b':' || b[22] != b':' {
        return None;
    }
    let wd = DAYS.iter().position(|d| *d == &v[0..3])?;
    let month = MONTHS.iter().position(|m| *m == &v[8..11])? as i64 + 1;
    let (day, year) = (num(5..7)?, num(12..16)?);
    let (h, mi, se) = (num(17..19)?, num(20..22)?, num(23..25)?);
    if day < 1 || h > 23 || mi > 59 || se > 59 {
        return None;
    }
    let days = days_from_civil(year, month, day);
    // The day must exist in that month and fall on the weekday given.
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let month_len = [
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    if day > month_len[(month - 1) as usize] || (days + 4).rem_euclid(7) as usize != wd {
        return None;
    }
    Some(days * 86_400 + h * 3600 + mi * 60 + se)
}

/// One link-value as Node's `writeEarlyHints` accepts it (`LINK_VALUE` in src/server.ts):
/// `<uri>` then `; param[=value]` pairs, a quoted value without whitespace, `;` or `"`.
fn is_link_value(p: &str) -> bool {
    let ws =
        |c: char| c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\x0b' || c == '\x0c';
    let Some(rest) = p.strip_prefix('<') else {
        return false;
    };
    let Some(close) = rest.find('>') else {
        return false;
    };
    if rest[..close].contains(['\r', '\n']) {
        return false;
    }
    let mut it = rest[close + 1..].chars().peekable();
    loop {
        while it.peek().is_some_and(|c| ws(*c)) {
            it.next();
        }
        match it.next() {
            None => return true,
            Some(';') => {}
            Some(_) => return false,
        }
        while it.peek().is_some_and(|c| ws(*c)) {
            it.next();
        }
        let mut token = String::new();
        while let Some(&c) = it.peek() {
            if c == ';' || c == '"' || ws(c) {
                break;
            }
            token.push(c);
            it.next();
        }
        if token.is_empty() {
            return false;
        }
        if it.peek() == Some(&'"') {
            // `name="value"`: the quote must follow `=` after a non-empty name.
            if !(token.len() >= 2 && token.ends_with('=')) {
                return false;
            }
            it.next();
            loop {
                match it.next() {
                    Some('"') => break,
                    Some(c) if c == ';' || ws(c) => return false,
                    Some(_) => {}
                    None => return false,
                }
            }
            if it.peek().is_some_and(|c| !(ws(*c) || *c == ';')) {
                return false;
            }
        }
    }
}

/// The link-values of a `Link` header that become `103 Early Hints`: split at commas outside
/// `<…>` and quotes, kept when well formed and `rel=preload` or `rel=preconnect`.
pub fn early_hints(link: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut cur = String::new();
    let (mut angle, mut quote) = (false, false);
    for c in link.chars() {
        if c == '<' && !quote {
            angle = true;
        } else if c == '>' && !quote {
            angle = false;
        } else if c == '"' && !angle {
            quote = !quote;
        }
        if c == ',' && !angle && !quote {
            parts.push(std::mem::take(&mut cur));
        } else {
            cur.push(c);
        }
    }
    parts.push(cur);
    parts
        .iter()
        .map(|p| p.trim())
        .filter(|p| {
            if !is_link_value(p) {
                return false;
            }
            let v: String = p
                .to_ascii_lowercase()
                .chars()
                .filter(|c| *c != ' ' && *c != '\t')
                .collect();
            [
                "rel=preload",
                "rel=\"preload\"",
                "rel=preconnect",
                "rel=\"preconnect\"",
            ]
            .iter()
            .any(|t| v.contains(t))
        })
        .map(str::to_string)
        .collect()
}

/// What a `Range` header asks of a body (see [`byte_range`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ByteRange {
    /// First and last byte, inclusive.
    Bytes(usize, usize),
    /// `416 Range Not Satisfiable`.
    Unsatisfiable,
}

/// A `bytes=` value's number: digits only; more than 15 digits counts as larger than any file.
fn range_number(s: &str) -> Option<u64> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(if s.len() > 15 {
        u64::MAX
    } else {
        s.parse().ok()?
    })
}

/// The byte range a `Range` header asks of a body of `size` bytes, or `None` when the header is
/// absent, malformed, not in bytes, or asks for several ranges (those are ignored: the whole body
/// is sent, as RFC 9110 allows). Same rules as `byteRange` in src/server.ts.
pub fn byte_range(header: Option<&str>, size: usize) -> Option<ByteRange> {
    let v = header?.trim();
    if v.len() < 6 || !v.as_bytes()[..6].eq_ignore_ascii_case(b"bytes=") {
        return None;
    }
    let spec = v[6..].trim();
    if spec.contains(',') {
        return None;
    }
    let (first, last) = spec.split_once('-')?;
    let (first, last) = (first.trim(), last.trim());
    let size64 = size as u64;
    if first.is_empty() {
        let n = range_number(last)?;
        if n == 0 || size == 0 {
            return Some(ByteRange::Unsatisfiable);
        }
        return Some(ByteRange::Bytes(
            size64.saturating_sub(n) as usize,
            size - 1,
        ));
    }
    let start = range_number(first)?;
    let end = if last.is_empty() {
        u64::MAX
    } else {
        range_number(last)?
    };
    if end < start {
        return None;
    }
    if start >= size64 {
        return Some(ByteRange::Unsatisfiable);
    }
    Some(ByteRange::Bytes(
        start as usize,
        end.min(size64 - 1) as usize,
    ))
}

fn etag_matches(header: Option<&str>, etag: &str) -> bool {
    let Some(h) = header else { return false };
    if h.trim() == "*" {
        return true;
    }
    h.split(',').any(|t| {
        let t = t.trim();
        t.strip_prefix("W/").unwrap_or(t) == etag
    })
}

/// The app shell a `--spa` navigation to a missing path gets: `fallback` when given
/// (`--spa-fallback`), else the `200.html` (Surge) or `index.html` of the request's directory or
/// the closest parent that has one, so `/admin/users/5` gets `/admin/index.html` before
/// `/index.html` (port of `spaFallback`).
pub fn spa_fallback(
    segs: &[String],
    trailing: bool,
    is_file: &dyn Fn(&str) -> bool,
    fallback: Option<&str>,
) -> Option<String> {
    if let Some(f) = fallback {
        return is_file(f).then(|| f.to_string());
    }
    let dirs = if trailing {
        segs
    } else {
        &segs[..segs.len().saturating_sub(1)]
    };
    for n in (0..=dirs.len()).rev() {
        let dir: String = dirs[..n].iter().map(|d| format!("{d}/")).collect();
        for name in ["200.html", "index.html"] {
            let p = format!("/{dir}{name}");
            if is_file(&p) {
                return Some(p);
            }
        }
    }
    None
}

/// `--html-handling` (Cloudflare's names).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HtmlHandling {
    Auto,
    ForceSlash,
    DropSlash,
    None,
}

impl HtmlHandling {
    pub const NAMES: [&'static str; 4] = ["auto", "force-slash", "drop-slash", "none"];
    pub fn parse(s: &str) -> Option<HtmlHandling> {
        match s {
            "auto" => Some(HtmlHandling::Auto),
            "force-slash" => Some(HtmlHandling::ForceSlash),
            "drop-slash" => Some(HtmlHandling::DropSlash),
            "none" => Some(HtmlHandling::None),
            _ => None,
        }
    }
}

pub const HOST_PROFILES: [&str; 5] = [
    "netlify",
    "cloudflare",
    "vercel",
    "github-pages",
    "firebase",
];

/// Which 404.html answers a miss: the nearest, only the root one, or (no 404.html) `/index.html` with 200.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotFound {
    Nearest,
    Root,
    Index,
}

/// Sitefile's own rules only: `/about/` with only `about.html` redirects to `/about`, or is 404.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SlashHtml {
    Redirect,
    NotFound,
}

/// How a server routes like a static host (port of `RoutingProfile`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RoutingProfile {
    /// Canonical page URLs; `None` keeps sitefile's own rules.
    pub html_handling: Option<HtmlHandling>,
    pub redirect_status: u16,
    /// Whether `/_redirects` and `/_headers` are read (and hidden).
    pub site_files: bool,
    pub not_found: NotFound,
    pub slash_html: SlashHtml,
}

/// The routing of a host profile, with `--html-handling` replacing its HTML handling (port of
/// `hostProfile`, which has the table).
pub fn host_profile(name: Option<&str>, html_handling: Option<HtmlHandling>) -> RoutingProfile {
    use HtmlHandling as H;
    let p = |h, status, site_files, not_found, slash_html| RoutingProfile {
        html_handling: h,
        redirect_status: status,
        site_files,
        not_found,
        slash_html,
    };
    let base = match name {
        Some("netlify") => p(
            Some(H::Auto),
            301,
            true,
            NotFound::Nearest,
            SlashHtml::Redirect,
        ),
        Some("cloudflare") => p(
            Some(H::Auto),
            307,
            true,
            NotFound::Index,
            SlashHtml::Redirect,
        ),
        Some("vercel") => p(
            Some(H::None),
            308,
            false,
            NotFound::Root,
            SlashHtml::Redirect,
        ),
        Some("github-pages") => p(None, 301, false, NotFound::Root, SlashHtml::NotFound),
        Some("firebase") => p(
            Some(H::None),
            301,
            false,
            NotFound::Root,
            SlashHtml::Redirect,
        ),
        _ => p(None, 307, true, NotFound::Nearest, SlashHtml::Redirect),
    };
    match html_handling {
        Some(h) => RoutingProfile {
            html_handling: Some(h),
            ..base
        },
        None => base,
    }
}

/// The server's routing profile for the flags (`None`: sitefile's own rules).
pub fn routing_for(
    host_profile_name: Option<&str>,
    html_handling: Option<&str>,
) -> Option<RoutingProfile> {
    if host_profile_name.is_none() && html_handling.is_none() {
        return None;
    }
    Some(host_profile(
        host_profile_name,
        html_handling.and_then(HtmlHandling::parse),
    ))
}

/// A near miss for a 404: a file (`path`) or a `_redirects` rule (`line`), and why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NearMiss {
    pub path: Option<String>,
    pub line: Option<usize>,
    pub why: String,
}

/// What a missing path almost matched (port of `nearMisses`, which documents it).
pub fn near_misses(
    tree: &Tree,
    is_file: &dyn Fn(&str) -> bool,
    vpath: &str,
    redirects: &[ServeRedirect],
    req: &RedirectRequest,
) -> Vec<NearMiss> {
    let stem = if vpath == "/" { "" } else { vpath };
    let wanted: Vec<String> = [
        vpath.to_string(),
        format!("{stem}.html"),
        format!("{stem}/index.html"),
    ]
    .iter()
    .map(|w| w.to_ascii_lowercase())
    .collect();
    let mut files: Vec<String> = tree
        .entries()
        .map(|(p, _)| p.clone())
        .filter(|p| is_file(p) && wanted.contains(&p.to_ascii_lowercase()))
        .collect();
    files.sort();
    let mut out: Vec<NearMiss> = files
        .into_iter()
        .map(|p| NearMiss {
            path: Some(p),
            line: None,
            why: "the letter case differs (a case-insensitive disk finds it, a host does not)"
                .into(),
        })
        .collect();
    for r in redirects {
        if match_redirect(r, vpath).is_some() && match_rule(r, vpath, req).is_none() {
            let what = if r.query.is_empty() {
                "conditions"
            } else if r.conditions.is_empty() {
                "query parameters"
            } else {
                "query parameters or conditions"
            };
            out.push(NearMiss {
                path: None,
                line: Some(r.line),
                why: format!("matches the path but not its {what}"),
            });
        }
    }
    out.truncate(20);
    out
}

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// The development 404 page listing near misses (port of `nearMissPage`).
pub fn near_miss_page(vpath: &str, misses: &[NearMiss], mount: &str) -> String {
    let mut out = format!(
        "<!doctype html><meta charset=\"utf-8\"><title>404 Not Found</title><h1>404 Not Found</h1>\n<p>Nothing is served at <code>{}</code>. Near misses:</p>\n<ul>\n",
        escape_html(vpath)
    );
    for m in misses {
        let what = match (&m.path, m.line) {
            (Some(p), _) => format!(
                "<a href=\"{}\">{}</a>",
                escape_html(&format!("{mount}{}", encode_path(p))),
                escape_html(p)
            ),
            (None, line) => format!("<code>_redirects:{}</code>", line.unwrap_or(0)),
        };
        out.push_str(&format!("<li>{what}: {}</li>\n", escape_html(&m.why)));
    }
    out + "</ul>\n"
}

/// A `Host` header safe to write into a page: a name, IPv4 or bracketed IPv6 address, and a port.
fn is_safe_host(h: &str) -> bool {
    let (name, port) = if let Some(rest) = h.strip_prefix('[') {
        let Some(end) = rest.find(']') else {
            return false;
        };
        let inner = &rest[..end];
        if inner.is_empty()
            || !inner
                .bytes()
                .all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.')
        {
            return false;
        }
        ("x", &rest[end + 1..])
    } else {
        match h.find(':') {
            Some(i) => (&h[..i], &h[i..]),
            None => (h, ""),
        }
    };
    let name_ok = !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-');
    let port_ok = port.is_empty()
        || port
            .strip_prefix(':')
            .is_some_and(|p| (1..=5).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_digit()));
    name_ok && port_ok
}

/// Types `--rewrite-base` rewrites: HTML, CSS and any XML (feeds, sitemaps, SVG).
pub fn is_rebased_type(mime: &str) -> bool {
    mime.starts_with("text/html")
        || mime.starts_with("text/css")
        || mime.split(';').next().unwrap_or("").contains("xml")
}

/// A production URL for `--rewrite-base`: `scheme://host[/path]` without a trailing slash, query
/// or fragment, or `None` when it is not an http(s) URL with a host (port of `normalizeProductionUrl`).
pub fn normalize_production_url(raw: &str) -> Option<String> {
    let raw = &raw[..raw.find(['?', '#']).unwrap_or(raw.len())];
    let n = http_prefix(raw);
    if n == 0 || raw.chars().any(char::is_whitespace) {
        return None;
    }
    let rest = &raw[n..];
    let host_end = rest.find('/').unwrap_or(rest.len());
    if host_end == 0 {
        return None;
    }
    let path = rest[host_end..].trim_end_matches('/');
    Some(format!("{}{}{path}", &raw[..n], &rest[..host_end]))
}

/// `body` with every `from` (a production URL) replaced by `to` (the local origin and base), where
/// the next byte cannot continue a host or path segment (port of `rewriteBaseUrls`).
pub fn rewrite_base_urls(body: &[u8], from: &str, to: &str) -> Vec<u8> {
    let f = from.as_bytes();
    if f.is_empty() {
        return body.to_vec();
    }
    let mut out = Vec::with_capacity(body.len());
    let mut i = 0;
    while i < body.len() {
        if body[i..].starts_with(f) {
            let next = body.get(i + f.len()).copied();
            let continues = next.is_some_and(|b| {
                b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b':' | b'%' | b'-')
            });
            out.extend_from_slice(if continues { f } else { to.as_bytes() });
            i += f.len();
        } else {
            out.push(body[i]);
            i += 1;
        }
    }
    out
}

/// The `--base` of a server, read per request.
pub type BaseFn = Arc<dyn Fn() -> Option<String> + Send + Sync>;

/// `--base` as segments, normalized like the CLI does ([`normalize_base`]): none is empty; a value it cannot
/// normalize is an error. TypeScript twin: `baseSegmentsOf` in `src/site-core.ts`.
fn base_segments(base: Option<&BaseFn>) -> Result<Vec<String>> {
    let Some(raw) = base.and_then(|f| f()) else {
        return Ok(Vec::new());
    };
    let Some(n) = normalize_base(&raw) else {
        return Err(SitefileError::plain(
            E_USAGE,
            format!("base expects a path such as /repo/, got '{raw}'"),
        ));
    };
    Ok(safe_segments(&n).unwrap_or_default())
}

/// `--rewrite-base` as the normalized production URL; a value that is not an http(s) URL is an error.
fn rewrite_base_of(rewrite: Option<&BaseFn>) -> Result<Option<String>> {
    let Some(raw) = rewrite.and_then(|f| f()) else {
        return Ok(None);
    };
    match normalize_production_url(&raw) {
        Some(n) => Ok(Some(n)),
        None => Err(SitefileError::plain(
            E_USAGE,
            format!(
                "rewriteBase expects the production URL such as https://example.com/, got '{raw}'"
            ),
        )),
    }
}

/// What a server or handler refuses at construction: a `base` or `rewrite_base` that cannot be normalized
/// (it would otherwise serve the whole site at `/`), and the values that would be written into a header as
/// they are: an `isolate` that is not `require-corp` or `credentialless`, a `server_id` that is not printable
/// ASCII, a `mime` entry that is not a content type. Called by [`listen_shared`] and `serve --respond-stdin`;
/// a handler that is used without it answers `500` instead (to every request, or for a `mime` entry to the
/// files it names) and never sends the value.
pub fn check_options(options: &SiteServerOptions) -> Result<()> {
    base_segments(options.base.as_ref())?;
    rewrite_base_of(options.rewrite_base.as_ref())?;
    if let Some(why) = header_options_problem(options) {
        return Err(SitefileError::plain(E_USAGE, why));
    }
    if let Some(mime) = &options.mime {
        let mut bad: Vec<(&String, &String)> =
            mime.iter().filter(|(_, t)| !is_mime_value(t)).collect();
        bad.sort();
        if let Some((ext, t)) = bad.first() {
            return Err(SitefileError::plain(
                E_USAGE,
                format!("mime expects a content type such as text/plain for '{ext}', got '{t}'"),
            ));
        }
    }
    Ok(())
}

/// The origin `--rewrite-base` writes: `scheme://host`. The `Host` header when `use_host` (an allow-list is set,
/// or this is the operator's adapter), else the absolute-form target's authority. The scheme is the target's,
/// `http` when it has none; the operator's adapter always writes `http`. TypeScript twin: `originOf`.
fn origin_of(target: &str, host: Option<&str>, use_host: bool, operator: bool) -> Option<String> {
    let n = if operator { 0 } else { http_prefix(target) };
    let authority = if use_host && host.is_some() {
        host
    } else if n > 0 {
        let rest = &target[n..];
        Some(&rest[..rest.find(['/', '?', '#']).unwrap_or(rest.len())])
    } else {
        None
    }?;
    if !is_safe_host(authority) {
        return None;
    }
    let scheme = if n > 0 {
        target[..n].trim_end_matches("://").to_ascii_lowercase()
    } else {
        "http".to_string()
    };
    Some(format!("{scheme}://{authority}"))
}

/// A `--base` value as `/a/b/` (segments percent-encoded like encodeURIComponent, NFC), `/` for
/// none, or `None` when it is not a safe absolute path. The path of a URL
/// (`https://user.github.io/repo/`) is taken as well (port of `normalizeBase`).
pub fn normalize_base(raw: &str) -> Option<String> {
    let n = http_prefix(raw);
    let p = if n > 0 {
        let rest = &raw[n..];
        let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        let after = &rest[auth_end..];
        if after.starts_with('/') {
            &after[..after.find(['?', '#']).unwrap_or(after.len())]
        } else {
            "/"
        }
    } else {
        raw
    };
    let segs = if p.starts_with('/') {
        safe_segments(p)
    } else {
        safe_segments(&format!("/{p}"))
    }?;
    if segs.is_empty() {
        return Some("/".into());
    }
    let enc: Vec<String> = segs.iter().map(|s| encode_uri_component(s)).collect();
    Some(format!("/{}/", enc.join("/")))
}

/// A tree path with each segment percent-encoded like encodeURIComponent.
fn encode_path(p: &str) -> String {
    let enc: Vec<String> = p.split('/').map(encode_uri_component).collect();
    enc.join("/")
}

fn printable(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars() {
        let n = c as u32;
        if (0x21..=0x7e).contains(&n) {
            out.push(c);
        } else {
            out.push_str(&format!("%{n:02x}"));
        }
    }
    out.chars().take(512).collect()
}

/// A response body: owned bytes, or a window onto a file's bytes that the tree already holds. A
/// whole file and a byte range are the second kind, so serving them copies nothing (the connection
/// writes the window straight to the socket); only bodies the server builds (a rebased page, an
/// injected page, gzip on the fly) are owned.
#[derive(Debug, Clone)]
pub enum Body {
    Owned(Vec<u8>),
    /// `bytes[start..end]`.
    Shared {
        bytes: Arc<[u8]>,
        start: usize,
        end: usize,
    },
}

impl Body {
    pub fn empty() -> Body {
        Body::Owned(Vec::new())
    }
    /// The whole of `bytes`, shared.
    pub fn shared(bytes: Arc<[u8]>) -> Body {
        let end = bytes.len();
        Body::Shared {
            bytes,
            start: 0,
            end,
        }
    }
    pub fn as_slice(&self) -> &[u8] {
        match self {
            Body::Owned(v) => v,
            Body::Shared { bytes, start, end } => &bytes[*start..*end],
        }
    }
    /// Bytes `start..=end` of this body (a byte range), sharing instead of copying when it can.
    pub fn range(&self, start: usize, end: usize) -> Body {
        match self {
            Body::Owned(v) => Body::Owned(v[start..=end].to_vec()),
            Body::Shared {
                bytes, start: s, ..
            } => Body::Shared {
                bytes: bytes.clone(),
                start: s + start,
                end: s + end + 1,
            },
        }
    }
    /// Whether the bytes belong to the tree (shared) rather than to this response.
    pub fn is_shared(&self) -> bool {
        matches!(self, Body::Shared { .. })
    }
}

impl std::ops::Deref for Body {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        self.as_slice()
    }
}

impl PartialEq for Body {
    fn eq(&self, other: &Body) -> bool {
        self.as_slice() == other.as_slice()
    }
}

impl Eq for Body {}

impl PartialEq<Vec<u8>> for Body {
    fn eq(&self, other: &Vec<u8>) -> bool {
        self.as_slice() == other.as_slice()
    }
}

impl PartialEq<&[u8]> for Body {
    fn eq(&self, other: &&[u8]) -> bool {
        self.as_slice() == *other
    }
}

impl<const N: usize> PartialEq<&[u8; N]> for Body {
    fn eq(&self, other: &&[u8; N]) -> bool {
        self.as_slice() == other.as_slice()
    }
}

impl From<Vec<u8>> for Body {
    fn from(v: Vec<u8>) -> Body {
        Body::Owned(v)
    }
}

/// A response before it is written. `body` is empty for HEAD and 304.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Response {
    pub status: u16,
    /// Lowercase header names, in order.
    pub headers: Vec<(String, String)>,
    pub body: Body,
    /// What answered, for the access log (` → /new (_redirects:3)`), when a rule did.
    pub note: Option<String>,
}

impl Response {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }
}

/// The reason phrase Node's `http.STATUS_CODES` gives (the TypeScript server's), so both send the
/// same status line also for whatever status a proxied upstream answers with.
fn reason(status: u16) -> &'static str {
    match status {
        100 => "Continue",
        101 => "Switching Protocols",
        102 => "Processing",
        103 => "Early Hints",
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        203 => "Non-Authoritative Information",
        204 => "No Content",
        205 => "Reset Content",
        206 => "Partial Content",
        207 => "Multi-Status",
        208 => "Already Reported",
        226 => "IM Used",
        300 => "Multiple Choices",
        301 => "Moved Permanently",
        302 => "Found",
        303 => "See Other",
        304 => "Not Modified",
        305 => "Use Proxy",
        307 => "Temporary Redirect",
        308 => "Permanent Redirect",
        400 => "Bad Request",
        401 => "Unauthorized",
        402 => "Payment Required",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        406 => "Not Acceptable",
        407 => "Proxy Authentication Required",
        408 => "Request Timeout",
        409 => "Conflict",
        410 => "Gone",
        411 => "Length Required",
        412 => "Precondition Failed",
        413 => "Payload Too Large",
        414 => "URI Too Long",
        415 => "Unsupported Media Type",
        416 => "Range Not Satisfiable",
        417 => "Expectation Failed",
        418 => "I'm a Teapot",
        421 => "Misdirected Request",
        422 => "Unprocessable Entity",
        423 => "Locked",
        424 => "Failed Dependency",
        425 => "Too Early",
        426 => "Upgrade Required",
        428 => "Precondition Required",
        429 => "Too Many Requests",
        431 => "Request Header Fields Too Large",
        451 => "Unavailable For Legal Reasons",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        505 => "HTTP Version Not Supported",
        506 => "Variant Also Negotiates",
        507 => "Insufficient Storage",
        508 => "Loop Detected",
        509 => "Bandwidth Limit Exceeded",
        510 => "Not Extended",
        511 => "Network Authentication Required",

        _ => "",
    }
}

// ---------------------------------------------------------------- _redirects and _headers
// (src/serve-rules.ts)

/// A segment of a `_redirects` source: a literal (decoded) or a `:placeholder`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RedirectSegment {
    Lit(String),
    Param(String),
}

/// A `_redirects` condition: `language`, `country` or `cookie` and its values (ASCII-lowercased
/// for language and country; cookie names as written).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RedirectCondition {
    pub key: &'static str,
    pub values: Vec<String>,
}

/// A `_redirects` rule `serve` understands (docs/CLI.md, "serve").
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServeRedirect {
    /// 1-based line in `_redirects` (for the access log).
    pub line: usize,
    /// Decoded path without a trailing slash (`/` for the root), placeholders written `:name`; for a
    /// splat rule, the prefix before `/*` (`""` for `/*`).
    pub from: String,
    pub segments: Vec<RedirectSegment>,
    pub splat: bool,
    /// Query parameters the request must have: `(name, value)` (decoded); a value `:name` captures it.
    pub query: Vec<(String, String)>,
    pub to: String,
    pub status: u16,
    /// `301!`: applies even when a file exists at the path.
    pub force: bool,
    pub conditions: Vec<RedirectCondition>,
}

impl ServeRedirect {
    /// A rule that depends on nothing but the path: no placeholders, query parameters or conditions.
    pub fn is_plain(&self) -> bool {
        self.query.is_empty()
            && self.conditions.is_empty()
            && self
                .segments
                .iter()
                .all(|s| matches!(s, RedirectSegment::Lit(_)))
    }
}

/// A line of `_redirects` or `_headers` that `serve` ignores, and why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IgnoredLine {
    pub line: usize,
    pub reason: String,
}

/// What a request offers a rule's query parameters and conditions.
#[derive(Debug, Clone, Default)]
pub struct RedirectRequest<'a> {
    /// The query string with its `?` (`""` when none).
    pub search: &'a str,
    pub accept_language: Option<&'a str>,
    pub cookie: Option<&'a str>,
    /// `serve --country`.
    pub country: Option<&'a str>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServeHeaders {
    pub pattern: String,
    /// Lowercase names.
    pub headers: Vec<(String, String)>,
}

/// Headers the server owns; `_headers` cannot set them.
const PROTECTED_HEADERS: [&str; 13] = [
    "content-length",
    "transfer-encoding",
    "connection",
    "keep-alive",
    "etag",
    "location",
    "accept-ranges",
    "content-range",
    "last-modified",
    "www-authenticate",
    "content-encoding",
    // The server's own identity (`servers` and identity proofs, crate::identity).
    "x-sitefile-server",
    "x-sitefile-proof",
];
pub const SERVE_STATUSES: [u16; 9] = [200, 301, 302, 303, 307, 308, 404, 410, 451];

/// Statuses that serve the target path's file with that status instead of redirecting.
pub fn is_rewrite_status(s: u16) -> bool {
    matches!(s, 200 | 404 | 410 | 451)
}

/// `^[A-Za-z_][A-Za-z0-9_]*$`
fn is_placeholder(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && (b[0].is_ascii_alphabetic() || b[0] == b'_')
        && b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_')
}

/// `^https?://[^/]` (case-insensitive).
fn is_http_url(s: &str) -> bool {
    let n = http_prefix(s);
    n > 0 && s.as_bytes().get(n).is_some_and(|b| *b != b'/')
}

/// The length of a leading `http://` or `https://` (any case), else 0.
fn http_prefix(s: &str) -> usize {
    let lower = s.get(..8).unwrap_or(s).to_ascii_lowercase();
    if lower.starts_with("https://") {
        8
    } else if lower.starts_with("http://") {
        7
    } else {
        0
    }
}

/// JavaScript's `String.prototype.trim` whitespace (the characters that matter in these files).
pub(crate) fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// `decodeURIComponent` after `+` becomes a space (form encoding), or `None` when malformed.
fn decode_query_part(s: &str) -> Option<String> {
    decode_uri_component(&s.replace('+', " "))
}

/// The decoded `name=value` pairs of a query string (without its `?`); malformed pairs are skipped.
pub fn parse_query(q: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for part in q.split('&').filter(|p| !p.is_empty()) {
        let (n, v) = part.split_once('=').unwrap_or((part, ""));
        if let (Some(n), Some(v)) = (decode_query_part(n), decode_query_part(v)) {
            out.push((n, v));
        }
    }
    out
}

fn is_target_field(f: &str) -> bool {
    f.starts_with('/') || http_prefix(f) > 0
}

/// `^[0-9]{3}!?$`
fn is_status_field(f: &str) -> bool {
    let d = f.strip_suffix('!').unwrap_or(f);
    d.len() == 3 && d.bytes().all(|b| b.is_ascii_digit())
}

/// Parse `_redirects` (Netlify / Cloudflare Pages): `from [name=value…] to [status[!]] [Key=values…]`
/// per line, `#` comments. Supported: literal segments, `:placeholders` (one segment each) and a
/// trailing `/*` (`:splat`); query parameters, literal or `:placeholder`; statuses 301, 302, 303,
/// 307, 308 (redirect), 200 (rewrite), 404, 410 and 451 (the target's file with that status);
/// conditions `Language=`, `Country=` and `Cookie=`. Every other line is in the second list, with why.
pub fn parse_redirects(text: &str) -> (Vec<ServeRedirect>, Vec<IgnoredLine>) {
    let mut rules = Vec::new();
    let mut ignored = Vec::new();
    for (index, raw) in text.split('\n').enumerate() {
        let t = js_trim(raw);
        if t.is_empty() || t.starts_with('#') {
            continue;
        }
        match parse_redirect_line(t, index + 1) {
            Ok(r) => rules.push(r),
            Err(reason) => ignored.push(IgnoredLine {
                line: index + 1,
                reason,
            }),
        }
    }
    (rules, ignored)
}

/// One non-comment line: its rule, or why it is ignored.
fn parse_redirect_line(t: &str, line: usize) -> std::result::Result<ServeRedirect, String> {
    let fields: Vec<&str> = t.split([' ', '\t']).filter(|f| !f.is_empty()).collect();
    let from = fields[0];
    let mut k = 1;
    let mut query = Vec::new();
    while k < fields.len() && !is_target_field(fields[k]) {
        let f = fields[k];
        let Some(i) = f.find('=').filter(|i| *i > 0) else {
            break;
        };
        let (name, value) = (decode_query_part(&f[..i]), decode_query_part(&f[i + 1..]));
        match (name, value) {
            (Some(n), Some(v)) if !v.starts_with(':') || is_placeholder(&v[1..]) => {
                query.push((n, v))
            }
            _ => {
                return Err("bad query parameter (expected name=value or name=:placeholder)".into())
            }
        }
        k += 1;
    }
    if k >= fields.len() {
        return Err("expected 'from [name=value...] to [status] [conditions]'".into());
    }
    let to = fields[k];
    k += 1;
    let mut st = "301";
    if k < fields.len() && is_status_field(fields[k]) {
        st = fields[k];
        k += 1;
    }
    let mut conditions = Vec::new();
    for f in &fields[k..] {
        let Some(i) = f.find('=').filter(|i| *i > 0) else {
            return Err("unexpected field (expected a status, then Key=value conditions)".into());
        };
        let key = f[..i].to_ascii_lowercase();
        let values: Vec<&str> = f[i + 1..].split(',').filter(|x| !x.is_empty()).collect();
        let key: &'static str = match key.as_str() {
            "role" => {
                return Err("Role= conditions need Netlify Identity and are not supported".into())
            }
            "language" => "language",
            "country" => "country",
            "cookie" => "cookie",
            _ => {
                return Err(
                    "unsupported condition (supported: Language=, Country=, Cookie=)".into(),
                )
            }
        };
        if values.is_empty() {
            return Err("a condition needs at least one value".into());
        }
        conditions.push(RedirectCondition {
            key,
            values: values
                .iter()
                .map(|v| {
                    if key == "cookie" {
                        v.to_string()
                    } else {
                        v.to_ascii_lowercase()
                    }
                })
                .collect(),
        });
    }
    let force = st.ends_with('!');
    let status: u16 = st.trim_end_matches('!').parse().unwrap_or(0);
    if !SERVE_STATUSES.contains(&status) {
        let list: Vec<String> = SERVE_STATUSES.iter().map(|s| s.to_string()).collect();
        return Err(format!(
            "unsupported status (supported: {})",
            list.join(", ")
        ));
    }
    if !to.bytes().all(|b| (0x21..=0x7e).contains(&b)) || !(to.starts_with('/') || is_http_url(to))
    {
        return Err(
            "the target must be an absolute path or an http(s) URL, in printable ASCII".into(),
        );
    }
    if is_rewrite_status(status) && status != 200 && !to.starts_with('/') {
        return Err(format!("status {status} needs a path target"));
    }
    if !from.starts_with('/') {
        return Err("the source must be a path starting with '/'".into());
    }
    let splat = from == "/*" || from.ends_with("/*");
    let prefix = if splat { &from[..from.len() - 2] } else { from };
    let mut segments = Vec::new();
    let mut names: Vec<&str> = Vec::new();
    for raw in prefix.split('/').filter(|s| !s.is_empty()) {
        if raw.contains('*') {
            return Err("'*' is only supported as the last segment of the source".into());
        }
        if let Some(name) = raw.strip_prefix(':') {
            if !is_placeholder(name) {
                return Err("bad placeholder (expected :name of letters, digits and _)".into());
            }
            if name == "splat" {
                return Err(":splat is the value of a trailing '*', not a placeholder".into());
            }
            if names.contains(&name) {
                return Err("a placeholder is used twice in the source".into());
            }
            names.push(name);
            segments.push(RedirectSegment::Param(name.to_string()));
            continue;
        }
        let Some(mut seg) = safe_segments(&format!("/{raw}")) else {
            return Err("the source is not a valid path".into());
        };
        segments.push(RedirectSegment::Lit(seg.remove(0)));
    }
    let shown: Vec<String> = segments
        .iter()
        .map(|s| match s {
            RedirectSegment::Lit(l) => l.clone(),
            RedirectSegment::Param(p) => format!(":{p}"),
        })
        .collect();
    let shown = format!("/{}", shown.join("/"));
    Ok(ServeRedirect {
        line,
        from: if splat && shown == "/" {
            String::new()
        } else {
            shown
        },
        segments,
        splat,
        query,
        to: to.to_string(),
        status,
        force,
        conditions,
    })
}

/// [`parse_redirects`]' rules.
pub fn parse_redirect_rules(text: &str) -> Vec<ServeRedirect> {
    parse_redirects(text).0
}

/// Parse `_headers`: a path pattern line (`*` matches anything), then indented `Name: value` lines.
/// Every other line is in the second list, with why.
pub fn parse_headers(text: &str) -> (Vec<ServeHeaders>, Vec<IgnoredLine>) {
    let mut out: Vec<ServeHeaders> = Vec::new();
    let mut ignored = Vec::new();
    let mut cur = false;
    for (index, raw) in text.split('\n').enumerate() {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        let t = js_trim(line);
        if t.is_empty() || t.starts_with('#') {
            continue;
        }
        let mut skip = |reason: &str| {
            ignored.push(IgnoredLine {
                line: index + 1,
                reason: reason.to_string(),
            })
        };
        if line.starts_with([' ', '\t']) {
            if !cur {
                skip("a header line without a path line above it");
                continue;
            }
            if t.starts_with('!') {
                skip("'! Name' detach lines are not supported");
                continue;
            }
            let Some(i) = t.find(':').filter(|i| *i > 0) else {
                skip("expected 'Name: value'");
                continue;
            };
            let name = js_trim(&t[..i]).to_ascii_lowercase();
            let value = js_trim(&t[i + 1..]);
            if !crate::site::is_token(&name) {
                skip("invalid header name");
            } else if !value
                .bytes()
                .all(|b| b == b'\t' || (0x20..=0x7e).contains(&b))
            {
                skip("the value must be printable ASCII");
            } else if PROTECTED_HEADERS.contains(&name.as_str()) {
                skip("the server sets this header itself");
            } else if let Some(last) = out.last_mut() {
                last.headers.push((name, value.to_string()));
            }
            continue;
        }
        cur = t.starts_with('/');
        if cur {
            out.push(ServeHeaders {
                pattern: t.to_string(),
                headers: Vec::new(),
            });
        } else {
            skip("a path pattern must start with '/' (indent header lines)");
        }
    }
    (out, ignored)
}

/// [`parse_headers`]' rules.
pub fn parse_header_rules(text: &str) -> Vec<ServeHeaders> {
    parse_headers(text).0
}

/// The warnings for a tree's `/_redirects` and `/_headers` lines `serve` ignores, one per line:
/// `_redirects:3: ignored: <reason>`.
/// `content` reads files a zip served in place holds only as digests.
pub fn site_file_warnings(tree: &Tree, content: Option<&dyn SiteContent>) -> Vec<String> {
    let mut out = Vec::new();
    let text = |p: &str| {
        tree.get(p).map(|f| match content.and_then(|c| c.read(p)) {
            Some(Ok(b)) => String::from_utf8_lossy(&b).into_owned(),
            Some(Err(_)) => String::new(),
            None => String::from_utf8_lossy(&f.bytes).into_owned(),
        })
    };
    if let Some(t) = text("/_redirects") {
        for i in parse_redirects(&t).1 {
            out.push(format!("_redirects:{}: ignored: {}", i.line, i.reason));
        }
    }
    if let Some(t) = text("/_headers") {
        for i in parse_headers(&t).1 {
            out.push(format!("_headers:{}: ignored: {}", i.line, i.reason));
        }
    }
    out
}

/// Glob match where `*` matches any run of characters (including `/`).
pub fn glob_match(pattern: &str, s: &str) -> bool {
    let (p, s): (Vec<char>, Vec<char>) = (pattern.chars().collect(), s.chars().collect());
    let (mut pi, mut si, mut star, mut mark) = (0usize, 0usize, None::<usize>, 0usize);
    while si < s.len() {
        if pi < p.len() && p[pi] != '*' && p[pi] == s[si] {
            pi += 1;
            si += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            pi += 1;
            mark = si;
        } else if let Some(st) = star {
            pi = st + 1;
            mark += 1;
            si = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// Every matching block's headers; a name set by several blocks gets its values joined with `, `.
pub fn headers_for(rules: &[ServeHeaders], path: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for r in rules.iter().filter(|r| glob_match(&r.pattern, path)) {
        for (k, v) in &r.headers {
            match out.iter_mut().find(|(n, _)| n == k) {
                Some((_, existing)) => *existing = format!("{existing}, {v}"),
                None => out.push((k.clone(), v.clone())),
            }
        }
    }
    out
}

/// Set `name` in captured values (replacing an earlier value).
fn set_capture(caps: &mut Vec<(String, String)>, name: &str, value: String) {
    match caps.iter_mut().find(|(n, _)| n == name) {
        Some(c) => c.1 = value,
        None => caps.push((name.to_string(), value)),
    }
}

/// The values a rule's source captures from `path` (decoded, no trailing slash): each placeholder,
/// and `splat` (the remainder, `""` for the prefix itself) for a splat rule; `None` when it does
/// not match.
pub fn match_redirect(r: &ServeRedirect, path: &str) -> Option<Vec<(String, String)>> {
    let segs: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    let n = r.segments.len();
    if if r.splat {
        segs.len() < n
    } else {
        segs.len() != n
    } {
        return None;
    }
    let mut caps = Vec::new();
    for (s, got) in r.segments.iter().zip(&segs) {
        match s {
            RedirectSegment::Param(p) => set_capture(&mut caps, p, got.to_string()),
            RedirectSegment::Lit(l) if l == got => {}
            RedirectSegment::Lit(_) => return None,
        }
    }
    if r.splat {
        set_capture(&mut caps, "splat", segs[n..].join("/"));
    }
    Some(caps)
}

/// Whether `Accept-Language` names a language a `Language=` value matches (`en` matches `en-GB`).
fn language_matches(values: &[String], header: &str) -> bool {
    for part in header.split(',') {
        let mut it = part.split(';');
        let tag = it.next().unwrap_or("");
        let q = it
            .map(js_trim)
            .find(|p| p.starts_with("q=") || p.starts_with("Q="));
        if let Some(q) = q {
            let v = &q[2..];
            let zero = v == "0"
                || v.strip_prefix("0.")
                    .is_some_and(|z| z.len() <= 3 && z.bytes().all(|b| b == b'0'));
            if zero {
                continue;
            }
        }
        let t = js_trim(tag).to_ascii_lowercase();
        if !t.is_empty()
            && values
                .iter()
                .any(|v| t == *v || t.starts_with(&format!("{v}-")))
        {
            return true;
        }
    }
    false
}

/// Whether a `Cookie` header has a cookie with one of these names.
fn cookie_matches(names: &[String], header: &str) -> bool {
    header.split(';').any(|c| {
        c.find('=')
            .filter(|i| *i > 0)
            .is_some_and(|i| names.iter().any(|n| n == js_trim(&c[..i])))
    })
}

/// [`match_redirect`], then the rule's query parameters (adding their captures) and conditions.
pub fn match_rule(
    r: &ServeRedirect,
    path: &str,
    req: &RedirectRequest,
) -> Option<Vec<(String, String)>> {
    let mut caps = match_redirect(r, path)?;
    if !r.query.is_empty() {
        let pairs = parse_query(req.search.get(1..).unwrap_or(""));
        for (name, value) in &r.query {
            let hit = pairs.iter().find(|(n, _)| n == name)?;
            if let Some(cap) = value.strip_prefix(':') {
                set_capture(&mut caps, cap, hit.1.clone());
            } else if hit.1 != *value {
                return None;
            }
        }
    }
    for c in &r.conditions {
        let ok = match c.key {
            "language" => language_matches(&c.values, req.accept_language.unwrap_or("")),
            "country" => req
                .country
                .is_some_and(|k| c.values.contains(&k.to_ascii_lowercase())),
            _ => cookie_matches(&c.values, req.cookie.unwrap_or("")),
        };
        if !ok {
            return None;
        }
    }
    Some(caps)
}

/// A rule's target with `:name` (letters, digits and `_`, the longest run) replaced by the captured
/// value, percent-encoded like encodeURIComponent; `:splat` keeps its slashes. Other names stay.
pub fn substitute_target(to: &str, caps: &[(String, String)]) -> String {
    let b = to.as_bytes();
    let mut out = String::with_capacity(to.len());
    let mut i = 0;
    while i < b.len() {
        let start_ok = b
            .get(i + 1)
            .is_some_and(|c| c.is_ascii_alphabetic() || *c == b'_');
        if b[i] != b':' || !start_ok {
            let ch = to[i..].chars().next().unwrap_or(' ');
            out.push(ch);
            i += ch.len_utf8();
            continue;
        }
        let mut j = i + 1;
        while j < b.len() && (b[j].is_ascii_alphanumeric() || b[j] == b'_') {
            j += 1;
        }
        let name = &to[i + 1..j];
        match caps.iter().find(|(n, _)| n == name) {
            Some((_, v)) if name == "splat" => {
                let enc: Vec<String> = v.split('/').map(encode_uri_component).collect();
                out.push_str(&enc.join("/"));
            }
            Some((_, v)) => out.push_str(&encode_uri_component(v)),
            None => out.push_str(&to[i..j]),
        }
        i = j;
    }
    out
}

/// The rules a tree's `/_redirects` and `/_headers` define (parsed once per server).
#[derive(Debug, Clone, Default)]
pub struct SiteRules {
    pub redirects: Vec<ServeRedirect>,
    pub headers: Vec<ServeHeaders>,
}

impl SiteRules {
    pub fn from_tree(tree: &Tree) -> SiteRules {
        SiteRules::from_tree_with(tree, None)
    }
    /// The rules, reading `/_redirects` and `/_headers` through `content` when given.
    pub fn from_tree_with(tree: &Tree, content: Option<&dyn SiteContent>) -> SiteRules {
        let text = |p: &str| {
            tree.get(p)
                .map(|f| match content.and_then(|c| c.read(p)) {
                    Some(Ok(b)) => String::from_utf8_lossy(&b).into_owned(),
                    Some(Err(_)) => String::new(),
                    None => String::from_utf8_lossy(&f.bytes).into_owned(),
                })
                .unwrap_or_default()
        };
        SiteRules {
            redirects: parse_redirect_rules(&text("/_redirects")),
            headers: parse_header_rules(&text("/_headers")),
        }
    }
}

/// The parsed rules of the tree a server last served (a watched server swaps trees).
type RulesCache = Arc<Mutex<Option<(Arc<Tree>, Arc<SiteRules>)>>>;

fn rules_for(
    cache: &RulesCache,
    tree: &Arc<Tree>,
    content: Option<&dyn SiteContent>,
) -> Arc<SiteRules> {
    let mut slot = match cache.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    if let Some((t, r)) = slot.as_ref() {
        if Arc::ptr_eq(t, tree) {
            return r.clone();
        }
    }
    let r = Arc::new(SiteRules::from_tree_with(tree, content));
    *slot = Some((tree.clone(), r.clone()));
    r
}

/// [`handle_site_request`] with the `Host` allow-list and authentication applied first, as the
/// listener does (no I/O). `headers` are lowercase names; repeated ones joined with `, `.
pub fn handle_request(
    tree: &Tree,
    options: &SiteServerOptions,
    method: &str,
    url: &str,
    headers: &HashMap<String, String>,
) -> Response {
    respond(
        tree,
        &SiteRules::from_tree_with(tree, options.content.as_deref()),
        options,
        method,
        url,
        headers,
    )
}

/// Answer one request with the site handler alone ([`respond_site`]; no I/O), reading the tree's rules.
pub fn handle_site_request(
    tree: &Tree,
    options: &SiteServerOptions,
    method: &str,
    url: &str,
    headers: &HashMap<String, String>,
) -> Response {
    respond_site(
        tree,
        &SiteRules::from_tree_with(tree, options.content.as_deref()),
        options,
        method,
        url,
        headers,
    )
}

/// [`handle_request`] with the tree's rules already parsed: [`check_request`], then [`respond_site`].
pub fn respond(
    tree: &Tree,
    rules: &SiteRules,
    options: &SiteServerOptions,
    method: &str,
    url: &str,
    headers: &HashMap<String, String>,
) -> Response {
    if let Some(refusal) = check_request(options, method, headers) {
        return refusal;
    }
    if let Some(endpoint) = reload_endpoint(options, method, url) {
        return endpoint;
    }
    respond_site_as(tree, rules, options, true, method, url, headers, None)
}

/// The live-reload endpoints the adapter answers itself, as a response (the GET event stream is streamed by
/// the connection loop, so only its HEAD is answered here): [`RELOAD_PATH` (HEAD)] and [`RELOAD_SCRIPT_PATH`].
/// The site handler knows neither (TypeScript twin: the adapter in `src/server.ts`).
fn reload_endpoint(options: &SiteServerOptions, method: &str, url: &str) -> Option<Response> {
    let live = options.live_reload.as_ref()?;
    if method != "GET" && method != "HEAD" {
        return None;
    }
    let url = origin_form(url);
    let raw_path = raw_path_of(url.as_ref());
    let (extra, body): (Vec<(String, String)>, Vec<u8>) = if raw_path == RELOAD_PATH {
        (
            STREAM_HEADERS
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
            Vec::new(),
        )
    } else if raw_path == RELOAD_SCRIPT_PATH {
        let js = live.script();
        (
            vec![
                (
                    "content-type".into(),
                    "text/javascript; charset=utf-8".into(),
                ),
                ("content-length".into(), js.len().to_string()),
            ],
            js.as_bytes().to_vec(),
        )
    } else {
        return None;
    };
    let mut headers = base_headers(options);
    for (k, v) in extra {
        headers.retain(|(h, _)| *h != k);
        headers.push((k, v));
    }
    Some(Response {
        status: 200,
        headers,
        body: if method == "HEAD" {
            Body::empty()
        } else {
            body.into()
        },
        note: None,
    })
}

/// A page the server answers itself (a refusal), with the base headers.
fn refusal_page(
    options: &SiteServerOptions,
    method: &str,
    status: u16,
    html: &str,
    extra: &[(&str, &str)],
) -> Response {
    let mut headers = base_headers(options);
    headers.push(("content-type".into(), "text/html; charset=utf-8".into()));
    headers.push(("content-length".into(), html.len().to_string()));
    for (k, v) in extra {
        headers.retain(|(h, _)| h != k);
        headers.push((k.to_string(), v.to_string()));
    }
    Response {
        status,
        headers,
        body: if method == "HEAD" {
            Body::empty()
        } else {
            html.as_bytes().to_vec().into()
        },
        note: None,
    }
}

/// What the adapter refuses before the site is asked: a `Host` outside the allow-list (DNS
/// rebinding; `403`) and missing or wrong basic-auth credentials (`401`). The site handler
/// ([`respond_site`]) knows neither; the listener ([`serve_connection`]) and [`handle_request`]
/// apply them first. `None`: carry on.
pub fn check_request(
    options: &SiteServerOptions,
    method: &str,
    headers: &HashMap<String, String>,
) -> Option<Response> {
    // DNS rebinding: a page on another name must not read this server (before anything else).
    if !host_allowed(
        options.allowed_hosts.as_deref(),
        headers.get("host").map(String::as_str),
    ) {
        return Some(refusal_page(options, method, 403, FORBIDDEN_HOST_PAGE, &[]));
    }
    // Basic authentication covers everything, the live-reload endpoints too.
    if let Some(a) = &options.auth {
        if !a.allows(first_value(headers.get("authorization"))) {
            return Some(refusal_page(
                options,
                method,
                401,
                UNAUTHORIZED_PAGE,
                &[(
                    "www-authenticate",
                    "Basic realm=\"sitefile\", charset=\"UTF-8\"",
                )],
            ));
        }
    }
    None
}

/// The site handler: what the serve rules answer for a request, with no listener, no `Host`
/// check and no authentication (clean URLs, `404.html`, `_redirects`/`_headers`, ETags and ranges,
/// precompressed sidecars, `--spa`, `--base`, profiles, CORS, isolation headers, proxy routes).
/// TypeScript twin: `createSiteResponder` in `src/site-handler.ts`. `headers` are lowercase names,
/// repeated ones joined with `, `. A whole file or a byte range is a [`Body::Shared`] window onto
/// the tree's bytes, not a copy.
pub fn respond_site(
    tree: &Tree,
    rules: &SiteRules,
    options: &SiteServerOptions,
    method: &str,
    url: &str,
    headers: &HashMap<String, String>,
) -> Response {
    respond_site_as(tree, rules, options, false, method, url, headers, None)
}

/// [`respond_site`] for the command-line server (`operator`: what its adapter passes, and `serve
/// --respond-stdin`): a failed proxy request's `502` body names the cause, an upstream redirect and
/// `set-cookie` are passed on, and the `Host` header (with `http`) is always the origin that
/// `--rewrite-base` writes, as the allow-list has been applied before. TypeScript twin: the `operator`
/// option of `createSiteResponder` in `src/site-core.ts`.
pub fn respond_site_operator(
    tree: &Tree,
    rules: &SiteRules,
    options: &SiteServerOptions,
    method: &str,
    url: &str,
    headers: &HashMap<String, String>,
) -> Response {
    respond_site_as(tree, rules, options, true, method, url, headers, None)
}

/// A request as a listener hands it to a handler ([`SiteHandler`]), and as the site handler takes
/// it ([`respond_site_request`]). TypeScript twin: `SiteRequest` in `src/site-core.ts`.
#[derive(Debug, Clone, Copy)]
pub struct SiteRequest<'a> {
    /// `GET`, `HEAD` or `OPTIONS` (CORS) are answered; any other method gets `405`.
    pub method: &'a str,
    /// The request target as received: `/path?query`, or an absolute-form `http://host/path?query`.
    pub target: &'a str,
    /// Lower-case names; a repeated header is one entry, its values joined with `, `.
    pub headers: &'a HashMap<String, String>,
    /// The client's address, when the caller knows it: attachments are told it (`client.address`).
    /// Nothing else reads it.
    pub remote_address: Option<&'a str>,
}

/// [`respond_site`] (or, with `operator`, [`respond_site_operator`]) on a [`SiteRequest`]: the
/// one that knows the client's address, which the attachment chain passes on.
pub fn respond_site_request(
    tree: &Tree,
    rules: &SiteRules,
    options: &SiteServerOptions,
    operator: bool,
    request: &SiteRequest,
) -> Response {
    respond_site_as(
        tree,
        rules,
        options,
        operator,
        request.method,
        request.target,
        request.headers,
        request.remote_address,
    )
}

/// What the request phase of the attachments left for the response phase.
struct Attached {
    request: crate::attach::AttachedRequest,
    ran: usize,
    after: Vec<crate::attach::HeaderEdit>,
    /// The headers every response carries, with the `"before": true` edits.
    base: Vec<(String, String)>,
}

/// Headers as the TypeScript handler's `Headers` object lists them: lower-case names, sorted by
/// name, the values of a repeated name joined with `, ` (`set-cookie` stays one entry per value).
fn header_list(headers: Vec<(String, String)>) -> Vec<(String, String)> {
    let mut sorted: Vec<(String, String)> = headers
        .into_iter()
        .map(|(n, v)| (n.to_ascii_lowercase(), v))
        .collect();
    sorted.sort_by(|a, b| a.0.cmp(&b.0));
    let mut out: Vec<(String, String)> = Vec::with_capacity(sorted.len());
    for (n, v) in sorted {
        match out.last_mut() {
            Some((last, joined)) if *last == n && n != "set-cookie" => {
                joined.push_str(", ");
                joined.push_str(&v);
            }
            _ => out.push((n, v)),
        }
    }
    out
}

/// The response phase of the attachments, on the final response: the header edits of the request
/// phase (over `_headers`), then each attachment that ran, in order. A failure is the plain 500
/// page, never the response.
fn attached_response(
    options: &SiteServerOptions,
    method: &str,
    res: Response,
    a: Attached,
) -> Response {
    use crate::attach::{apply_header_edits, ResponsePhase};
    let Some(chain) = options.attachments.as_ref() else {
        return res;
    };
    let mut headers = header_list(res.headers);
    apply_header_edits(&mut headers, &a.after);
    let mut base = a.base;
    base.sort_by(|x, y| x.0.cmp(&y.0));
    match chain.response(&a.request, a.ran, res.status, headers, &base) {
        ResponsePhase::Failed => refusal_page(options, method, 500, ERROR_PAGE, &[]),
        ResponsePhase::Done {
            status,
            headers,
            body: None,
        } => Response {
            status,
            headers: header_list(headers),
            body: res.body,
            note: res.note,
        },
        // An attachment replaced the response: the length is the host's to say.
        ResponsePhase::Done {
            status,
            mut headers,
            body: Some(body),
        } => {
            headers.retain(|(n, _)| n != "content-length");
            // A 204 and a 304 say nothing about a length.
            if status != 204 && status != 304 {
                headers.push(("content-length".into(), body.len().to_string()));
            }
            Response {
                status,
                headers: header_list(headers),
                body: if method == "HEAD" {
                    Body::empty()
                } else {
                    body.into()
                },
                note: res.note,
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn respond_site_as(
    tree: &Tree,
    rules: &SiteRules,
    options: &SiteServerOptions,
    operator: bool,
    method: &str,
    url: &str,
    headers: &HashMap<String, String>,
    remote: Option<&str>,
) -> Response {
    let mut attached = None;
    let res = answer_site(
        tree,
        rules,
        options,
        operator,
        method,
        url,
        headers,
        remote,
        &mut attached,
    );
    match attached {
        Some(a) => attached_response(options, method, res, a),
        None => res,
    }
}

#[allow(clippy::too_many_arguments)]
fn answer_site(
    tree: &Tree,
    rules: &SiteRules,
    options: &SiteServerOptions,
    operator: bool,
    method: &str,
    url: &str,
    headers: &HashMap<String, String>,
    remote: Option<&str>,
    attached: &mut Option<Attached>,
) -> Response {
    // A profile whose host has no `_redirects`/`_headers` neither reads nor hides them.
    let site_files = options.profile.is_none_or(|p| p.site_files);
    let no_rules = SiteRules::default();
    let rules = if site_files { rules } else { &no_rules };
    // The headers every response carries; attachments may put defaults under them (`"before": true`).
    let base = std::cell::RefCell::new(base_headers(options));
    let finish = |status: u16, extra: Vec<(String, String)>, body: Option<Body>| -> Response {
        let mut headers = base.borrow().clone();
        for (k, v) in extra {
            headers.retain(|(h, _)| *h != k);
            headers.push((k, v));
        }
        let body = if method != "HEAD" && status != 304 {
            body.unwrap_or_else(Body::empty)
        } else {
            Body::empty()
        };
        Response {
            status,
            headers,
            body,
            note: None,
        }
    };
    let owned = |v: Vec<(&str, String)>| -> Vec<(String, String)> {
        v.into_iter().map(|(k, v)| (k.to_string(), v)).collect()
    };
    let page = |status: u16, html: &str, extra: Vec<(String, String)>| -> Response {
        let mut h = owned(vec![
            ("content-type", "text/html; charset=utf-8".to_string()),
            ("content-length", html.len().to_string()),
        ]);
        h.extend(extra);
        finish(status, h, Some(html.as_bytes().to_vec().into()))
    };

    // An `isolate` or `server_id` that `check_options` refuses is never sent (`base_headers` leaves it out):
    // a handler used anyway answers 500 to everything.
    if let Some(why) = header_options_problem(options) {
        if let Some(log) = &options.log {
            log(&format!("error: {why}"));
        }
        return page(500, ERROR_PAGE, vec![]);
    }
    // DNS rebinding: a page on another name must not read this server (before anything else). Only a
    // handler that reads the `Host` header (`allowed_hosts`, or the operator's adapter) has anything to check.
    if !host_allowed(
        options.allowed_hosts.as_deref(),
        headers.get("host").map(String::as_str),
    ) {
        return page(403, FORBIDDEN_HOST_PAGE, vec![]);
    }
    if options.cors && method == "OPTIONS" {
        // A CORS preflight: any path, nothing is looked up.
        let mut h = owned(vec![("access-control-allow-methods", "GET, HEAD".into())]);
        if let Some(v) = preflight_headers(
            headers
                .get("access-control-request-headers")
                .map(String::as_str),
        ) {
            h.push(("access-control-allow-headers".into(), v));
        }
        h.push(("access-control-max-age".into(), "600".into()));
        return finish(204, h, None);
    }
    if method != "GET" && method != "HEAD" {
        let allow = if options.cors {
            "GET, HEAD, OPTIONS"
        } else {
            "GET, HEAD"
        };
        return page(405, METHOD_PAGE, owned(vec![("allow", allow.into())]));
    }
    let target_as_received = url;
    let url = origin_form(url);
    let url = url.as_ref();
    let q = url.find('?');
    let hash = url.find('#');
    let end = q.unwrap_or(url.len()).min(hash.unwrap_or(url.len()));
    let raw_path = &url[..end];
    let search = match (q, hash) {
        (None, _) => "",
        (Some(q), Some(h)) if h > q => &url[q..h],
        (Some(q), _) => &url[q..],
    };
    // The origin `--rewrite-base` writes: the `Host` header's (with an allow-list, or for the operator's adapter, which
    // has applied it; the scheme is the target's, `http` when it has none), else the absolute-form target's.
    let origin = origin_of(
        target_as_received,
        headers.get("host").map(String::as_str),
        options.allowed_hosts.is_some() || operator,
        operator,
    );
    let Some(all_segs) = safe_segments(raw_path) else {
        return page(400, BAD_REQUEST_PAGE, vec![]);
    };
    let mut trailing = raw_path.ends_with('/');
    // `--base`: the site lives under `mount`; requests outside it are 404 (or redirected into it).
    let base_segs = match base_segments(options.base.as_ref()) {
        Ok(b) => b,
        Err(e) => {
            // A prefix the handler cannot normalize is never "serve everything at /".
            if let Some(log) = &options.log {
                log(&format!("error: {}", e.message()));
            }
            return page(500, ERROR_PAGE, vec![]);
        }
    };
    // The `--base` prefix of generated `Location`s (`""` without one), percent-encoded.
    let mount = if base_segs.is_empty() {
        String::new()
    } else {
        let enc: Vec<String> = base_segs.iter().map(|s| encode_uri_component(s)).collect();
        format!("/{}", enc.join("/"))
    };
    let mut segs = all_segs.clone();
    if !base_segs.is_empty() {
        let inside = all_segs.len() >= base_segs.len()
            && base_segs.iter().zip(&all_segs).all(|(b, a)| a == b);
        let to_mount = |status: u16| {
            finish(
                status,
                owned(vec![
                    ("location", format!("{mount}/{search}")),
                    ("content-length", "0".into()),
                ]),
                None,
            )
        };
        if inside && all_segs.len() == base_segs.len() && !trailing {
            return to_mount(301);
        }
        if !inside && all_segs.is_empty() && !options.hide_base {
            return to_mount(302);
        }
        if !inside {
            return page(404, NOT_FOUND_PAGE, vec![]);
        }
        segs = all_segs[base_segs.len()..].to_vec();
    }
    // Attachments, request phase: after the method check and `--base`, before `--proxy` routes,
    // `_redirects`, `_headers` and any lookup, so a rewrite is what the rules match and no rule can
    // skip an attachment. The server's own paths (`/__sitefile/...`) are never an attachment's.
    if let Some(chain) = options
        .attachments
        .as_ref()
        .filter(|c| !c.is_empty() && segs.first().map(String::as_str) != Some("__sitefile"))
    {
        use crate::attach::{apply_header_edits, AttachedRequest, HeaderEdit, RequestPhase};
        let mut seen: Vec<(String, String)> = headers
            .iter()
            .map(|(k, v)| (k.to_ascii_lowercase(), v.clone()))
            .collect();
        seen.sort();
        let asked = AttachedRequest {
            method: method.to_string(),
            path: format!(
                "/{}{}",
                segs.join("/"),
                if trailing && !segs.is_empty() {
                    "/"
                } else {
                    ""
                }
            ),
            raw_path: raw_path.to_string(),
            query: search.strip_prefix('?').unwrap_or("").to_string(),
            headers: seen,
            remote_address: remote.map(str::to_string),
        };
        match chain.request(&asked) {
            RequestPhase::Failed => return page(500, ERROR_PAGE, vec![]),
            RequestPhase::Respond {
                response,
                ran,
                before,
                after,
            } => {
                apply_header_edits(&mut base.borrow_mut(), &before);
                let mut out = base.borrow().clone();
                let mut set = response.headers;
                // A 204 and a 304 say nothing about a length.
                if response.status != 204 && response.status != 304 {
                    set.push(("content-length".into(), response.body.len().to_string()));
                }
                apply_header_edits(
                    &mut out,
                    &[HeaderEdit {
                        set,
                        remove: Vec::new(),
                    }],
                );
                *attached = Some(Attached {
                    request: asked,
                    ran,
                    after,
                    base: base.borrow().clone(),
                });
                return Response {
                    status: response.status,
                    headers: out,
                    body: if method == "HEAD" {
                        Body::empty()
                    } else {
                        response.body.into()
                    },
                    note: None,
                };
            }
            RequestPhase::Continue {
                path,
                ran,
                before,
                after,
            } => {
                apply_header_edits(&mut base.borrow_mut(), &before);
                segs = path
                    .split('/')
                    .filter(|x| !x.is_empty())
                    .map(str::to_string)
                    .collect();
                // `/` ends with a slash too, as it did when it was the request's own path.
                trailing = path.ends_with('/');
                *attached = Some(Attached {
                    request: AttachedRequest { path, ..asked },
                    ran,
                    after,
                    base: base.borrow().clone(),
                });
            }
        }
    }
    let vpath = format!("/{}", segs.join("/"));
    // `_headers` patterns match the request path (with its trailing slash).
    let custom = headers_for(
        &rules.headers,
        &format!(
            "{vpath}{}",
            if trailing && !segs.is_empty() {
                "/"
            } else {
                ""
            }
        ),
    );
    // `/_attach/` holds the attachment modules an image suggests (docs/CLI.md, "Attachments"): never served.
    let is_file = |p: &str| {
        tree.is_file(p)
            && !(site_files && (p == "/_redirects" || p == "/_headers"))
            && !p.starts_with("/_attach/")
    };

    let send_file = |status: u16, served: &str| -> Response {
        let file = tree.get(served).cloned().expect("resolved file");
        let ext = served
            .rsplit('/')
            .next()
            .unwrap_or("")
            .split('.')
            .skip(1)
            .last()
            .map(str::to_ascii_lowercase);
        let custom_type = ext.and_then(|e| options.mime.as_ref().and_then(|m| m.get(&e).cloned()));
        if let Some(t) = custom_type.as_deref().filter(|t| !is_mime_value(t)) {
            // A `mime` entry `check_options` refuses is never sent as a content type.
            if let Some(log) = &options.log {
                log(&format!(
                    "error: mime expects a content type such as text/plain, got '{t}'"
                ));
            }
            return page(500, ERROR_PAGE, vec![]);
        }
        let mime: &str = match &custom_type {
            Some(t) => t.as_str(),
            None => mime_type_for(served),
        };
        let live = options.live_reload.is_some()
            && mime.starts_with("text/html")
            && is_navigation(headers);
        if let Some(lr) = options.live_reload.as_ref().filter(|_| live) {
            let csp = custom
                .iter()
                .find(|(k, _)| k == "content-security-policy")
                .map(|(_, v)| v.as_str());
            lr.warn_csp(options.warn.as_ref(), served, csp);
        }
        let prod_now = match rewrite_base_of(options.rewrite_base.as_ref()) {
            Ok(p) => p,
            Err(e) => {
                if let Some(log) = &options.log {
                    log(&format!("error: {}", e.message()));
                }
                return page(500, ERROR_PAGE, vec![]);
            }
        };
        let rebase = match (prod_now, origin.as_deref()) {
            (Some(from), Some(origin)) if is_rebased_type(mime) => {
                Some((from, format!("{origin}{mount}")))
            }
            _ => None,
        };
        // A `.dcz` sidecar (build --experimental-dictionary): sent when the request offers its dictionary.
        let delta = if live || rebase.is_some() {
            None
        } else {
            crate::dictionary::delta_for(
                tree,
                served,
                headers.get("available-dictionary").map(String::as_str),
                headers.get("accept-encoding").map(String::as_str),
            )
        };
        let dictionary_vary = tree.is_file(&format!("{served}.dcz"));
        // A deflated zip entry goes to a gzip client as is, wrapped in a gzip header and trailer (not for a
        // range request: ranges are served from the identity body).
        let deflated = if !live
            && delta.is_none()
            && rebase.is_none()
            && !headers.contains_key("range")
            && accepts_gzip(headers.get("accept-encoding").map(String::as_str))
        {
            options.content.as_ref().and_then(|c| c.deflated(served))
        } else {
            None
        };
        let read: Result<Body> = match &deflated {
            Some(d) => Ok(Body::Owned(gzip_member(&d.deflate, d.crc, d.size))),
            None => match options.content.as_ref().and_then(|c| c.read(served)) {
                Some(r) => r.map(Body::Owned),
                None => Ok(Body::shared(file.bytes.clone())),
            },
        };
        let body = match read {
            Ok(b) => b,
            Err(e) => {
                if let Some(log) = &options.log {
                    log(&format!("error: {}", e.message()));
                }
                return page(500, ERROR_PAGE, vec![]);
            }
        };
        let body = match &rebase {
            Some((from, to)) => Body::Owned(rewrite_base_urls(&body, from, to)),
            None => body,
        };
        let body = if live {
            Body::Owned(inject_reload_script(&body))
        } else {
            body
        };
        // Otherwise: a precompressed `<path>.br` / `<path>.gz` the client accepts (br first), else gzip on
        // the fly under --compress. Range requests, live pages, rebased pages and deltas are never compressed here.
        let plain = deflated.is_none() && delta.is_none() && rebase.is_none() && status == 200;
        let ae = headers.get("accept-encoding").map(String::as_str);
        let (br_path, gz_path) = (format!("{served}.br"), format!("{served}.gz"));
        let (has_br, has_gz) = (plain && is_file(&br_path), plain && is_file(&gz_path));
        let on_the_fly = plain && options.compress && is_compressible(mime) && body.len() >= 1024;
        let negotiated = !live && (has_br || has_gz || on_the_fly);
        let mut coding: Option<&str> = None;
        let mut body = body;
        if negotiated && !headers.contains_key("range") {
            if has_br && accepts_encoding(ae, "br") {
                coding = Some("br");
                body = tree
                    .get(&br_path)
                    .map(|f| Body::shared(f.bytes.clone()))
                    .unwrap_or_else(Body::empty);
            } else if has_gz && accepts_encoding(ae, "gzip") {
                coding = Some("gzip");
                body = tree
                    .get(&gz_path)
                    .map(|f| Body::shared(f.bytes.clone()))
                    .unwrap_or_else(Body::empty);
            } else if on_the_fly && accepts_encoding(ae, "gzip") {
                coding = Some("gzip");
                let mut cache = options.gzip_cache.lock().unwrap_or_else(|p| p.into_inner());
                let z = match cache.get(&file.digest) {
                    Some(z) => z.clone(),
                    None => {
                        if cache.len() >= 256 {
                            cache.clear();
                        }
                        let z = Arc::new(crate::deflate::gzip(&body));
                        cache.insert(file.digest.clone(), z.clone());
                        z
                    }
                };
                body = Body::Owned(z.to_vec());
            }
        }
        let vary_on = if dictionary_vary {
            "accept-encoding, available-dictionary"
        } else {
            "accept-encoding"
        };
        let vary: Vec<(String, String)> = if deflated.is_some() || negotiated || dictionary_vary {
            owned(vec![("vary", vary_on.into())])
        } else {
            vec![]
        };
        let mut encoding: Vec<(String, String)> = match (&deflated, coding) {
            (Some(_), _) => owned(vec![("content-encoding", "gzip".into())]),
            (None, Some(c)) => owned(vec![("content-encoding", c.into())]),
            (None, None) => vec![],
        };
        encoding.extend(vary.iter().cloned());
        let cc: Vec<(String, String)> = if status == 200 {
            cache_control_for(mime, options.cache.as_ref())
                .map(|v| vec![("cache-control".to_string(), v)])
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let mut h = owned(vec![
            ("content-type", mime.into()),
            ("content-length", body.len().to_string()),
        ]);
        h.extend(cc.iter().cloned());
        h.extend(encoding.iter().cloned());
        h.extend(custom.iter().cloned());
        if status != 200 {
            return finish(status, h, Some(body));
        }
        // An injected page, a rebased page, a compressed response and a delta are other representations of
        // the file: they get their own ETags.
        let etag = format!(
            "\"{}{}{}{}{}\"",
            file.digest.strip_prefix("sha256:").unwrap_or(&file.digest),
            if rebase.is_some() { "-rebased" } else { "" },
            if live { "-live" } else { "" },
            if deflated.is_some() {
                "-gzip".to_string()
            } else {
                coding.map(|c| format!("-{c}")).unwrap_or_default()
            },
            if delta.is_some() { "-dcz" } else { "" }
        );
        let modified = options.last_modified.as_ref().and_then(|f| f());
        let lm: Vec<(String, String)> = modified
            .map(|m| vec![("last-modified".to_string(), http_date(m))])
            .unwrap_or_default();
        let not_modified = || {
            let mut h: Vec<(String, String)> = encoding.clone();
            h.extend(cc.iter().cloned());
            h.extend(custom.iter().cloned());
            h.push(("etag".into(), etag.clone()));
            h.extend(lm.iter().cloned());
            finish(304, h, None)
        };
        if etag_matches(headers.get("if-none-match").map(String::as_str), &etag) {
            return not_modified();
        }
        // If-Modified-Since only counts without If-None-Match (RFC 9110 section 13.2.2).
        let since = if headers.contains_key("if-none-match") {
            None
        } else {
            headers
                .get("if-modified-since")
                .and_then(|v| parse_http_date(v))
        };
        if let (Some(m), Some(since)) = (modified, since) {
            if m <= since {
                return not_modified();
            }
        }
        // The delta is sent whole (no byte ranges of an encoded body).
        if let Some(d) = delta {
            let mut h = owned(vec![
                ("content-type", mime.into()),
                ("content-length", d.len().to_string()),
            ]);
            h.extend(cc.iter().cloned());
            h.extend(custom.iter().cloned());
            h.extend(vary.iter().cloned());
            h.push(("content-encoding".into(), "dcz".into()));
            h.push(("etag".into(), etag.clone()));
            h.extend(lm.iter().cloned());
            return finish(200, h, Some(d.to_vec().into()));
        }
        h.push(("etag".into(), etag.clone()));
        h.extend(lm.iter().cloned());
        // A single byte range of a GET (`If-Range` must name this ETag); anything else gets the whole file.
        let if_range_ok = headers
            .get("if-range")
            .is_none_or(|v| v.trim() == etag.as_str());
        let range = if method == "GET" && if_range_ok {
            byte_range(headers.get("range").map(String::as_str), body.len())
        } else {
            None
        };
        h.push(("accept-ranges".into(), "bytes".into()));
        match range {
            Some(ByteRange::Unsatisfiable) => {
                let mut h: Vec<(String, String)> = custom.clone();
                h.extend(vary.iter().cloned());
                h.push(("accept-ranges".into(), "bytes".into()));
                h.push(("content-range".into(), format!("bytes */{}", body.len())));
                h.push(("content-length".into(), "0".into()));
                finish(416, h, None)
            }
            Some(ByteRange::Bytes(start, end)) => {
                let part = body.range(start, end);
                h[1] = ("content-length".into(), part.len().to_string());
                h.push((
                    "content-range".into(),
                    format!("bytes {start}-{end}/{}", body.len()),
                ));
                finish(206, h, Some(part))
            }
            None => finish(200, h, Some(body)),
        }
    };
    // The file for a path: exact, `<path>.html` (clean URLs), or `<dir>/index.html` with a trailing slash.
    let resolve = |p: &str, slash: bool| -> Option<String> {
        if is_file(p) && !(slash && p != "/") {
            return Some(p.to_string());
        }
        if !slash && p != "/" && is_file(&format!("{p}.html")) {
            return Some(format!("{p}.html"));
        }
        if slash && tree.is_directory(p) {
            let index = if p == "/" {
                "/index.html".to_string()
            } else {
                format!("{p}/index.html")
            };
            if is_file(&index) {
                return Some(index);
            }
        }
        None
    };
    // `--proxy` routes come first: they are what this server is asked to front.
    if let Some(p) = &options.proxy {
        for (prefix, target) in &p.routes {
            let inside =
                prefix == "/" || vpath == *prefix || vpath.starts_with(&format!("{prefix}/"));
            if !inside {
                continue;
            }
            let mut rest = if prefix == "/" {
                vpath.clone()
            } else {
                vpath[prefix.len()..].to_string()
            };
            if trailing && !segs.is_empty() {
                rest.push('/');
            }
            let encoded: Vec<String> = rest.split('/').map(encode_uri_component).collect();
            let url = format!(
                "{}{}{search}",
                target.strip_suffix('/').unwrap_or(target),
                encoded.join("/")
            );
            return proxy_response(
                &url,
                &format!("--proxy {prefix}"),
                method,
                headers,
                &base.borrow(),
                Some(p),
                operator,
                options.log.as_ref(),
            );
        }
    }
    let rule_request = RedirectRequest {
        search,
        accept_language: headers.get("accept-language").map(String::as_str),
        cookie: headers.get("cookie").map(String::as_str),
        country: options.country.as_deref(),
    };
    // Apply the first matching `_redirects` rule (forced ones, or the others).
    let redirect = |forced: bool| -> Option<Response> {
        for r in rules.redirects.iter().filter(|r| r.force == forced) {
            let Some(caps) = match_rule(r, &vpath, &rule_request) else {
                continue;
            };
            let target = substitute_target(&r.to, &caps);
            if r.status == 200 && is_http_url(&target) {
                // A proxy rule (#172): the request's query string goes along unless the target has one.
                let url = if target.contains('?') || !r.query.is_empty() {
                    target
                } else {
                    format!("{target}{search}")
                };
                return Some(proxy_response(
                    &url,
                    &format!("_redirects:{}", r.line),
                    method,
                    headers,
                    &base.borrow(),
                    options.proxy.as_ref(),
                    operator,
                    options.log.as_ref(),
                ));
            }
            if !is_rewrite_status(r.status) {
                // A rule that matches query parameters passes on only what its target names.
                let target = if target.starts_with('/') {
                    format!("{mount}{target}")
                } else {
                    target
                };
                let location = if target.contains('?') || !r.query.is_empty() {
                    target
                } else {
                    format!("{target}{search}")
                };
                let note = format!(" \u{2192} {location} (_redirects:{})", r.line);
                let mut res = finish(
                    r.status,
                    owned(vec![("location", location), ("content-length", "0".into())]),
                    None,
                );
                res.note = Some(note);
                return Some(res);
            }
            // 200 (rewrite), 404, 410 and 451: serve the target path's file with that status.
            let tpath = target.split('?').next().unwrap_or("");
            let served = safe_segments(tpath)
                .and_then(|t| resolve(&format!("/{}", t.join("/")), tpath.ends_with('/')));
            if let Some(served) = served {
                let mut res = send_file(r.status, &served);
                res.note = Some(format!(
                    " \u{2192} {} (_redirects:{})",
                    encode_path(&served),
                    r.line
                ));
                return Some(res);
            }
        }
        None
    };

    if let Some(res) = redirect(true) {
        return res;
    }
    let handling = options.profile.as_ref().and_then(|p| p.html_handling);
    let mut served: Option<String> = None;
    if let (Some(handling), Some(profile)) = (handling, options.profile.as_ref()) {
        // `--html-handling` (Cloudflare's modes): one canonical spelling per page, the others redirect to it.
        let go = |to: &[String], slash: bool| -> Response {
            let path = if to.is_empty() {
                "/".to_string()
            } else {
                let enc: Vec<String> = to.iter().map(|s| encode_uri_component(s)).collect();
                format!("/{}{}", enc.join("/"), if slash { "/" } else { "" })
            };
            finish(
                profile.redirect_status,
                owned(vec![
                    ("location", format!("{mount}{path}{search}")),
                    ("content-length", "0".into()),
                ]),
                None,
            )
        };
        let last = segs.last().map(String::as_str);
        let index = if vpath == "/" {
            "/index.html".to_string()
        } else {
            format!("{vpath}/index.html")
        };
        let has_index = is_file(&index);
        let html = format!("{vpath}.html");
        let has_html = !segs.is_empty() && is_file(&html);
        if let Some(last) = last.filter(|l| {
            !trailing && l.ends_with(".html") && is_file(&vpath) && handling != HtmlHandling::None
        }) {
            // `/x.html` and `/x/index.html` are spelled out: send them to the clean form.
            let dir = &segs[..segs.len() - 1];
            if last == "index.html" {
                return go(dir, !dir.is_empty() && handling != HtmlHandling::DropSlash);
            }
            let mut to = dir.to_vec();
            to.push(last[..last.len() - ".html".len()].to_string());
            return go(&to, handling == HtmlHandling::ForceSlash);
        }
        if !trailing && is_file(&vpath) {
            served = Some(vpath.clone());
        } else if handling == HtmlHandling::None {
            served = (trailing && has_index).then(|| index.clone());
        } else if segs.is_empty() {
            served = has_index.then(|| index.clone());
        } else if handling == HtmlHandling::Auto {
            if has_index {
                if !trailing {
                    return go(&segs, true);
                }
                served = Some(index.clone());
            } else if has_html {
                if trailing {
                    return go(&segs, false);
                }
                served = Some(html.clone());
            }
        } else if has_index || has_html {
            let slash = handling == HtmlHandling::ForceSlash;
            if trailing != slash {
                return go(&segs, slash);
            }
            served = Some(if slash {
                if has_index {
                    index.clone()
                } else {
                    html.clone()
                }
            } else if has_html {
                html.clone()
            } else {
                index.clone()
            });
        }
    } else {
        served = resolve(&vpath, trailing);
    }
    if handling.is_none() && served.is_none() && !trailing && tree.is_directory(&vpath) {
        let enc: Vec<String> = segs.iter().map(|s| encode_uri_component(s)).collect();
        let location = format!("{mount}/{}/{search}", enc.join("/"));
        return finish(
            301,
            owned(vec![("location", location), ("content-length", "0".into())]),
            None,
        );
    }
    if served.is_none() {
        if let Some(res) = redirect(false) {
            return res;
        }
    }
    // `/about/` when only `/about.html` answers: redirect to the clean URL `/about` (relative links in
    // the page then resolve as they do at `/about`). `_redirects` rules for the path come first.
    let slash_html_redirects = options
        .profile
        .as_ref()
        .is_none_or(|p| p.slash_html == SlashHtml::Redirect);
    if handling.is_none()
        && slash_html_redirects
        && served.is_none()
        && trailing
        && !segs.is_empty()
        && is_file(&format!("{vpath}.html"))
    {
        let enc: Vec<String> = segs.iter().map(|s| encode_uri_component(s)).collect();
        let location = format!("{mount}/{}{search}", enc.join("/"));
        return finish(
            301,
            owned(vec![("location", location), ("content-length", "0".into())]),
            None,
        );
    }
    if served.is_none() && options.spa && is_navigation(headers) {
        let req_path = format!(
            "{vpath}{}",
            if trailing && !segs.is_empty() {
                "/"
            } else {
                ""
            }
        );
        if !options.spa_exclude.iter().any(|g| glob_match(g, &req_path)) {
            served = spa_fallback(&segs, trailing, &is_file, options.spa_fallback.as_deref());
            if let Some(f) = &served {
                let mut res = send_file(200, f);
                res.note = Some(format!(" \u{2192} {} (spa fallback)", encode_path(f)));
                return res;
            }
        }
    }
    if let Some(served) = served {
        let mut res = send_file(200, &served);
        if served == format!("{vpath}.html") {
            res.note = Some(format!(" \u{2192} {} (clean URL)", encode_path(&served)));
        }
        return res;
    }
    // The nearest 404.html: in the request's directory, then each parent up to the root (only the
    // root one for a profile whose host does not look further).
    let dirs = if trailing {
        &segs[..]
    } else {
        &segs[..segs.len().saturating_sub(1)]
    };
    let not_found_mode = options.profile.as_ref().map(|p| p.not_found);
    let deepest = if not_found_mode == Some(NotFound::Root) {
        0
    } else {
        dirs.len()
    };
    for n in (0..=deepest).rev() {
        let not_found: String = dirs[..n].iter().map(|d| format!("/{d}")).collect();
        let not_found = format!("{not_found}/404.html");
        if is_file(&not_found) {
            let mut res = send_file(404, &not_found);
            res.note = Some(format!(" \u{2192} {}", encode_path(&not_found)));
            return res;
        }
    }
    // Cloudflare Pages: a site without a 404.html is taken for a single-page app.
    if not_found_mode == Some(NotFound::Index) && is_file("/index.html") {
        let mut res = send_file(200, "/index.html");
        res.note = Some(" \u{2192} /index.html (no 404.html)".into());
        return res;
    }
    let misses = if options.dev_not_found {
        near_misses(tree, &is_file, &vpath, &rules.redirects, &rule_request)
    } else {
        Vec::new()
    };
    if misses.is_empty() {
        page(404, NOT_FOUND_PAGE, custom.clone())
    } else {
        page(
            404,
            &near_miss_page(&vpath, &misses, &mount),
            custom.clone(),
        )
    }
}

const MAX_HEAD: usize = 64 * 1024;
const MAX_DISCARD_BODY: u64 = 1 << 20;

struct Request {
    method: String,
    /// HTTP/1.1 or later (`103 Early Hints` is only sent then).
    http11: bool,
    url: String,
    headers: HashMap<String, String>,
    keep_alive: bool,
    body_len: u64,
    chunked: bool,
}

/// Read one request head. `Ok(None)` on a clean EOF before any byte.
fn read_request(r: &mut BufReader<Conn>) -> io::Result<Option<std::result::Result<Request, ()>>> {
    let mut head: Vec<u8> = Vec::new();
    loop {
        let mut line = Vec::new();
        let n = r
            .by_ref()
            .take((MAX_HEAD - head.len() + 1) as u64)
            .read_until(b'\n', &mut line)?;
        if n == 0 {
            return Ok(if head.is_empty() { None } else { Some(Err(())) });
        }
        if head.is_empty() && (line == b"\r\n" || line == b"\n") {
            continue; // tolerate leading blank lines
        }
        head.extend_from_slice(&line);
        if head.len() > MAX_HEAD || !line.ends_with(b"\n") {
            return Ok(Some(Err(())));
        }
        if line == b"\r\n" || line == b"\n" {
            break;
        }
    }
    // latin1, like Node's parser
    let text: String = head.iter().map(|&b| b as char).collect();
    let mut lines = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l));
    let first = lines.next().unwrap_or("");
    let mut parts = first.split(' ');
    let (Some(method), Some(url), Some(version), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Ok(Some(Err(())));
    };
    if method.is_empty()
        || !method.bytes().all(|c| c.is_ascii_uppercase() || c == b'-')
        || url.is_empty()
        || !version.starts_with("HTTP/1.")
    {
        return Ok(Some(Err(())));
    }
    let mut headers: HashMap<String, String> = HashMap::new();
    for l in lines {
        if l.is_empty() {
            continue;
        }
        let Some((k, v)) = l.split_once(':') else {
            return Ok(Some(Err(())));
        };
        let k = k.trim().to_ascii_lowercase();
        if k.is_empty() || k.contains(' ') {
            return Ok(Some(Err(())));
        }
        let v = v.trim().to_string();
        headers
            .entry(k)
            .and_modify(|e| *e = format!("{e}, {v}"))
            .or_insert(v);
    }
    let conn = headers
        .get("connection")
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let keep_alive = if version == "HTTP/1.0" {
        conn.contains("keep-alive")
    } else {
        !conn.contains("close")
    };
    let chunked = headers
        .get("transfer-encoding")
        .is_some_and(|t| t.to_ascii_lowercase().contains("chunked"));
    let body_len = match headers.get("content-length") {
        Some(v) => match v.parse::<u64>() {
            Ok(n) => n,
            Err(_) => return Ok(Some(Err(()))),
        },
        None => 0,
    };
    Ok(Some(Ok(Request {
        method: method.into(),
        http11: version != "HTTP/1.0",
        url: url.into(),
        headers,
        keep_alive,
        body_len,
        chunked,
    })))
}

fn serve_connection(stream: Conn, handler: &SiteHandler, options: &SiteServerOptions, busy: bool) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_nodelay(true);
    let Ok(mut out) = stream.try_clone() else {
        return;
    };
    let peer = stream.peer_addr().ok().map(|a| a.ip().to_string());
    // The connection's two ends, which an identity proof is bound to.
    let ends = stream.local_addr().ok().zip(stream.peer_addr().ok());
    let mut reader = BufReader::new(stream);
    loop {
        let req = match read_request(&mut reader) {
            Ok(Some(Ok(r))) => r,
            Ok(Some(Err(()))) => {
                let _ = out.write_all(
                    b"HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n",
                );
                break;
            }
            _ => break,
        };
        let started = Instant::now();
        let mut keep = !busy && req.keep_alive && !req.chunked && req.body_len <= MAX_DISCARD_BODY;
        let ip_ok = ip_allowed(options.ip_rules.as_ref(), peer.as_deref().unwrap_or(""));
        let host_ok = ip_ok
            && !busy
            && host_allowed(
                options.allowed_hosts.as_deref(),
                req.headers.get("host").map(String::as_str),
            )
            && options
                .auth
                .as_ref()
                .is_none_or(|a| a.allows(first_value(req.headers.get("authorization"))));
        let console = options
            .live_reload
            .as_ref()
            .filter(|_| host_ok && raw_path_of(&req.url) == CONSOLE_PATH);
        // --sync: a page's location report, and the list of connected pages.
        let synced = options
            .live_reload
            .as_ref()
            .filter(|l| host_ok && l.sync().is_some());
        let client_post = synced.filter(|_| raw_path_of(&req.url) == CLIENT_PATH);
        let clients_get = synced.filter(|_| raw_path_of(&req.url) == CLIENTS_PATH);
        let max_body = if client_post.is_some() {
            MAX_CLIENT_BODY
        } else {
            MAX_CONSOLE_BODY
        };
        let mut body: Option<Vec<u8>> = None;
        if (console.is_some() || client_post.is_some())
            && req.method == "POST"
            && is_same_origin_post(&req.headers)
            && !req.chunked
            && req.body_len <= max_body
        {
            let mut buf = vec![0u8; req.body_len as usize];
            if reader.read_exact(&mut buf).is_err() {
                break;
            }
            body = Some(buf);
        } else if req.body_len > 0
            && keep
            && io::copy(&mut reader.by_ref().take(req.body_len), &mut io::sink()).is_err()
        {
            keep = false;
        }
        if (console.is_some() || client_post.is_some()) && (req.chunked || req.body_len > max_body)
        {
            keep = false;
        }
        // An identity proof (crate::identity): answered here, before IP rules, authentication or
        // routing, and never logged.
        if let (Some(key), Some(challenge), Some((server_addr, client_addr))) = (
            options.identity_key.as_ref(),
            req.headers
                .get(crate::identity::CHALLENGE_HEADER)
                .filter(|c| crate::identity::is_challenge(c)),
            ends,
        ) {
            let id = options.server_id.as_deref().unwrap_or("");
            let proof = crate::identity::proof(key, id, challenge, &server_addr, &client_addr);
            let mut head = String::from("HTTP/1.1 204 No Content\r\ncache-control: no-store\r\n");
            if !id.is_empty() && is_header_text(id) {
                head.push_str(&format!("x-sitefile-server: {id}\r\n"));
            }
            head.push_str(&format!("{}: {proof}\r\n", crate::identity::PROOF_HEADER));
            if !keep {
                head.push_str("connection: close\r\n");
            }
            head.push_str("\r\n");
            if out
                .write_all(head.as_bytes())
                .and_then(|_| out.flush())
                .is_err()
                || !keep
            {
                break;
            }
            continue;
        }
        if let Some(live) = options.live_reload.as_ref().filter(|_| {
            host_ok && req.method == "GET" && raw_path_of(&origin_form(&req.url)) == RELOAD_PATH
        }) {
            let target = origin_form(&req.url);
            let search = &target[raw_path_of(&target).len()..];
            let search = &search[..search.find('#').unwrap_or(search.len())];
            let client = live
                .sync()
                .and_then(|_| stream_client_id(search))
                .map(|id| {
                    (
                        id,
                        peer.clone().unwrap_or_default(),
                        device_of(req.headers.get("user-agent").map(String::as_str)),
                    )
                });
            live.stream(
                &mut out,
                options,
                req.headers.get("last-event-id").map(String::as_str),
                client,
            ); // not access-logged: one long request per open page
            break;
        }
        let res = match console {
            // --allow-ip / --deny-ip refuse this client (checked first).
            _ if !ip_ok => {
                let mut headers = base_headers(options);
                headers.push(("content-type".into(), "text/html; charset=utf-8".into()));
                headers.push(("content-length".into(), FORBIDDEN_PAGE.len().to_string()));
                Response {
                    status: 403,
                    headers,
                    body: if req.method == "HEAD" {
                        Body::empty()
                    } else {
                        FORBIDDEN_PAGE.as_bytes().to_vec().into()
                    },
                    note: None,
                }
            }
            // Over --max-connections-per-ip: one 503, then the connection closes.
            _ if busy => {
                let mut headers = base_headers(options);
                headers.push(("retry-after".into(), "1".into()));
                headers.push(("content-length".into(), "0".into()));
                Response {
                    status: 503,
                    headers,
                    body: Body::empty(),
                    note: None,
                }
            }
            Some(live) => live.console_response(
                options,
                &req.method,
                &req.headers,
                body.as_deref(),
                req.body_len,
                req.chunked,
            ),
            None if client_post.is_some() => {
                client_post_response(client_post.map(Arc::as_ref), options, &req, body.as_deref())
            }
            None if clients_get.is_some() => {
                clients_response(clients_get.map(Arc::as_ref), options, &req, peer.as_deref())
            }
            // The listener's own refusals and endpoints, then the handler.
            None => check_request(options, &req.method, &req.headers)
                .or_else(|| reload_endpoint(options, &req.method, &req.url))
                .unwrap_or_else(|| {
                    handler(&SiteRequest {
                        method: &req.method,
                        target: &req.url,
                        headers: &req.headers,
                        remote_address: peer.as_deref(),
                    })
                }),
        };
        // 103 Early Hints before an HTML page whose `Link` (from `_headers`) preloads or preconnects.
        let hints = match res.header("link") {
            Some(l)
                if res.status == 200
                    && req.method == "GET"
                    && req.http11
                    && res
                        .header("content-type")
                        .is_some_and(|t| t.starts_with("text/html")) =>
            {
                early_hints(l)
            }
            _ => Vec::new(),
        };
        if !hints.is_empty() {
            let _ = out.write_all(
                format!(
                    "HTTP/1.1 103 Early Hints\r\nlink: {}\r\n\r\n",
                    hints.join(", ")
                )
                .as_bytes(),
            );
        }
        let mut head = format!("HTTP/1.1 {} {}\r\n", res.status, reason(res.status));
        for (k, v) in &res.headers {
            head.push_str(&format!("{k}: {v}\r\n"));
        }
        head.push_str(if keep {
            "connection: keep-alive\r\n\r\n"
        } else {
            "connection: close\r\n\r\n"
        });
        let ok = match options.throttle {
            None => out
                .write_all(head.as_bytes())
                .and_then(|_| out.write_all(&res.body))
                .and_then(|_| out.flush())
                .is_ok(),
            // --throttle: wait the latency, then send the body in 100 ms slices of the bandwidth.
            Some(t) => {
                std::thread::sleep(Duration::from_millis(t.latency_ms));
                let slice = (t.bytes_per_second / 10).max(1) as usize;
                let mut ok = out
                    .write_all(head.as_bytes())
                    .and_then(|_| out.flush())
                    .is_ok();
                let mut chunks = res.body.chunks(slice).peekable();
                while ok {
                    let Some(c) = chunks.next() else { break };
                    ok = out.write_all(c).and_then(|_| out.flush()).is_ok();
                    if ok && chunks.peek().is_some() {
                        std::thread::sleep(Duration::from_millis(100));
                    }
                }
                ok
            }
        };
        let ms = started.elapsed().as_secs_f64() * 1000.0;
        // `servers` probes carry the server's own id; they would only clutter the access log.
        let probe = options.server_id.is_some()
            && req.headers.get("x-sitefile-probe") == options.server_id.as_ref();
        // every page load fetches the reload script; it would only clutter the access log
        // nor do console messages (they are logged as `browser ...` lines)
        let quiet = (options.live_reload.is_some()
            && [RELOAD_SCRIPT_PATH, CONSOLE_PATH].contains(&raw_path_of(&req.url)))
            || client_post.is_some()
            || clients_get.is_some();
        if !probe && !quiet && !options.quiet {
            if let Some(log) = &options.log {
                let shared = options.client_info && !peer.as_deref().is_some_and(is_loopback_text);
                let remote = if options.log_ip || shared {
                    peer.clone()
                } else {
                    None
                };
                log(&access_log_line(
                    options.log_json,
                    &AccessLogEntry {
                        ts: &crate::store::now_iso(),
                        method: &req.method,
                        target: &req.url,
                        status: res.status,
                        bytes: res.body.len(),
                        ms,
                        range: res.header("content-range"),
                        note: res.note.as_deref(),
                        remote: remote.as_deref(),
                        device: shared
                            .then(|| device_of(req.headers.get("user-agent").map(String::as_str))),
                    },
                ));
            }
        }
        if !ok || !keep {
            break;
        }
    }
    let _ = out.shutdown(Shutdown::Both);
}

/// A listening server; [`ListeningServer::close`] stops it.
pub struct ListeningServer {
    pub host: String,
    pub port: u16,
    addr: SocketAddr,
    stop: Arc<AtomicBool>,
    conns: Arc<Mutex<HashMap<u64, TcpStream>>>,
    accept: Option<JoinHandle<()>>,
}

/// Listen on host:port (port 0 = any free port) and serve `tree`.
/// Address in use and permission errors become E_SERVER.
pub fn listen(
    tree: Arc<Tree>,
    options: SiteServerOptions,
    host: &str,
    port: u16,
) -> Result<ListeningServer> {
    listen_shared(Arc::new(RwLock::new(tree)), options, host, port)
}

/// [`listen`] on a tree that can be replaced while the server runs (each request reads it once):
/// [`listen_handler`] with [`site_handler`].
pub fn listen_shared(
    tree: SharedTree,
    options: SiteServerOptions,
    host: &str,
    port: u16,
) -> Result<ListeningServer> {
    check_options(&options)?;
    listen_handler(site_handler(tree, options.clone()), options, host, port)
}

/// What a listener hands requests to ([`listen_handler`]): any function from a [`SiteRequest`] to
/// a [`Response`]. [`site_handler`] is the one `serve` uses.
pub type SiteHandler = Arc<dyn Fn(&SiteRequest) -> Response + Send + Sync>;

/// The site handler of the command-line server as a [`SiteHandler`]: each request reads the
/// current tree once (its `_redirects` and `_headers` are parsed once per tree) and is answered by
/// [`respond_site_request`] as the operator's server answers, with the attachment chain of
/// `options.attachments` inside it. No `Host` check and no authentication: those are the listener's.
pub fn site_handler(tree: SharedTree, options: SiteServerOptions) -> SiteHandler {
    let rules: RulesCache = Arc::new(Mutex::new(None));
    Arc::new(move |request: &SiteRequest| {
        let Ok(current) = tree.read().map(|t| t.clone()) else {
            return refusal_page(&options, request.method, 500, ERROR_PAGE, &[]);
        };
        let site_rules = rules_for(&rules, &current, options.content.as_deref());
        respond_site_request(&current, &site_rules, &options, true, request)
    })
}

/// The listener, for any handler: listen on host:port (port 0 = any free port) and answer with
/// `handler`. It owns what needs a socket, in this order, before the handler is asked: the IP
/// rules, the connection cap, the `Host` allow-list, basic authentication ([`check_request`]) and
/// the live-reload endpoints; and around it throttling, `103 Early Hints` and the access log. Of
/// `options` it reads only what is its own (`ip_rules`, `max_connections_per_ip`, `allowed_hosts`,
/// `auth`, `live_reload`, `throttle`, `tls`, the logging options) and the options behind the
/// headers of its own answers (`server_id`, `cors`, `noindex`, `isolate`). TypeScript twin:
/// `createHandlerServer` in `src/server.ts`. Address in use and permission errors become E_SERVER.
pub fn listen_handler(
    handler: SiteHandler,
    options: SiteServerOptions,
    host: &str,
    port: u16,
) -> Result<ListeningServer> {
    check_options(&options)?;
    let fail = |e: &io::Error| {
        let why = match e.kind() {
            io::ErrorKind::AddrInUse => format!("port {port} on {host} is already in use"),
            io::ErrorKind::PermissionDenied => format!("permission denied binding {host}:{port}"),
            _ => format!("cannot listen on {host}:{port}: {e}"),
        };
        SitefileError::plain(E_SERVER, why)
    };
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    let addrs: Vec<SocketAddr> = (bare, port)
        .to_socket_addrs()
        .map_err(|e| fail(&e))?
        .collect();
    let mut last = io::Error::new(io::ErrorKind::AddrNotAvailable, "no address");
    let mut bound = None;
    for a in addrs {
        match TcpListener::bind(a) {
            Ok(l) => {
                bound = Some(l);
                break;
            }
            Err(e) => last = e,
        }
    }
    let listener = bound.ok_or_else(|| fail(&last))?;
    let addr = listener.local_addr().map_err(|e| fail(&e))?;
    let stop = Arc::new(AtomicBool::new(false));
    let conns: Arc<Mutex<HashMap<u64, TcpStream>>> = Arc::new(Mutex::new(HashMap::new()));
    let (s2, c2) = (stop.clone(), conns.clone());
    let per_ip: Arc<Mutex<HashMap<std::net::IpAddr, usize>>> = Arc::new(Mutex::new(HashMap::new()));
    let accept = std::thread::spawn(move || {
        let next = AtomicU64::new(0);
        for stream in listener.incoming() {
            if s2.load(Ordering::SeqCst) {
                break;
            }
            let Ok(stream) = stream else { continue };
            let id = next.fetch_add(1, Ordering::Relaxed);
            if let Ok(c) = stream.try_clone() {
                if let Ok(mut m) = c2.lock() {
                    m.insert(id, c);
                }
            }
            // --max-connections-per-ip: count this client's open connections.
            let ip = stream.peer_addr().ok().map(|a| a.ip());
            let limited = ip.filter(|ip| {
                options.max_connections_per_ip > 0
                    && (options.limit_loopback || !is_loopback_ip(ip))
            });
            let busy = match limited {
                Some(ip) => {
                    let mut m = per_ip.lock().unwrap_or_else(|p| p.into_inner());
                    let n = m.entry(ip).or_insert(0);
                    *n += 1;
                    *n > options.max_connections_per_ip
                }
                None => false,
            };
            let (handler, options, conns, per_ip) =
                (handler.clone(), options.clone(), c2.clone(), per_ip.clone());
            std::thread::spawn(move || {
                let conn = Conn {
                    tls: options.tls.as_ref().and_then(|cfg| {
                        rustls::ServerConnection::new(cfg.clone())
                            .ok()
                            .map(|c| Arc::new(Mutex::new(c)))
                    }),
                    tcp: stream,
                };
                if options.tls.is_some() && conn.tls.is_none() {
                    return;
                }
                serve_connection(conn, &handler, &options, busy);
                if let Ok(mut m) = conns.lock() {
                    m.remove(&id);
                }
                if let Some(ip) = limited {
                    let mut m = per_ip.lock().unwrap_or_else(|p| p.into_inner());
                    if let Some(n) = m.get_mut(&ip) {
                        *n -= 1;
                        if *n == 0 {
                            m.remove(&ip);
                        }
                    }
                }
            });
        }
    });
    Ok(ListeningServer {
        host: host.to_string(),
        port: addr.port(),
        addr,
        stop,
        conns,
        accept: Some(accept),
    })
}

impl ListeningServer {
    pub fn url(&self) -> String {
        format_url(&self.host, self.port)
    }

    /// Block until the server is closed (foreground `serve`).
    pub fn wait(mut self) {
        if let Some(h) = self.accept.take() {
            let _ = h.join();
        }
    }

    /// Stop accepting, close every open connection and wait for the accept loop.
    pub fn close(mut self) {
        self.shutdown();
    }

    fn shutdown(&mut self) {
        if self.stop.swap(true, Ordering::SeqCst) {
            return;
        }
        let mut wake = self.addr;
        if wake.ip().is_unspecified() {
            wake.set_ip(if wake.is_ipv6() {
                "::1".parse().unwrap_or(wake.ip())
            } else {
                [127, 0, 0, 1].into()
            });
        }
        let _ = TcpStream::connect_timeout(&wake, Duration::from_secs(1));
        if let Ok(mut m) = self.conns.lock() {
            for (_, c) in m.drain() {
                let _ = c.shutdown(Shutdown::Both);
            }
        }
        if let Some(h) = self.accept.take() {
            let _ = h.join();
        }
    }

    /// A handle that can close the server from another thread (signal handlers, tests).
    pub fn stopper(&self) -> impl Fn() + Send + Sync + 'static {
        let (stop, conns, addr) = (self.stop.clone(), self.conns.clone(), self.addr);
        move || {
            if stop.swap(true, Ordering::SeqCst) {
                return;
            }
            let mut wake = addr;
            if wake.ip().is_unspecified() {
                wake.set_ip(if wake.is_ipv6() {
                    "::1".parse().unwrap_or(wake.ip())
                } else {
                    [127, 0, 0, 1].into()
                });
            }
            let _ = TcpStream::connect_timeout(&wake, Duration::from_secs(1));
            if let Ok(mut m) = conns.lock() {
                for (_, c) in m.drain() {
                    let _ = c.shutdown(Shutdown::Both);
                }
            }
        }
    }
}

impl Drop for ListeningServer {
    fn drop(&mut self) {
        if self.accept.is_some() {
            self.shutdown();
        }
    }
}

#[cfg(unix)]
#[repr(C)]
struct IfAddrs {
    ifa_next: *mut IfAddrs,
    ifa_name: *mut std::ffi::c_char,
    ifa_flags: std::ffi::c_uint,
    ifa_addr: *mut u8,
}

#[cfg(unix)]
extern "C" {
    fn getifaddrs(ifap: *mut *mut IfAddrs) -> std::ffi::c_int;
    fn freeifaddrs(ifa: *mut IfAddrs);
}

#[cfg(unix)]
const IFF_UP: std::ffi::c_uint = 0x1;
#[cfg(unix)]
const IFF_LOOPBACK: std::ffi::c_uint = 0x8;
#[cfg(unix)]
const IFF_RUNNING: std::ffi::c_uint = 0x40;
#[cfg(any(target_os = "macos", target_os = "ios", target_os = "freebsd"))]
const AF_INET6: u16 = if cfg!(target_os = "freebsd") { 28 } else { 30 };
#[cfg(all(
    unix,
    not(any(target_os = "macos", target_os = "ios", target_os = "freebsd"))
))]
const AF_INET6: u16 = 10;

/// The family of a `struct sockaddr` (BSDs: a length byte, then the family byte).
///
/// # Safety
/// `sa` points to a readable `struct sockaddr`.
#[cfg(unix)]
unsafe fn sa_family(sa: *const u8) -> u16 {
    if cfg!(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd"
    )) {
        u16::from(*sa.add(1))
    } else {
        u16::from_ne_bytes([*sa, *sa.add(1)])
    }
}

/// Windows: always empty (listing interfaces needs `GetAdaptersAddresses`,
/// which std does not wrap), so `serve` shows no network URLs there (#318).
#[cfg(windows)]
pub fn network_addresses(_bind_host: &str) -> Vec<String> {
    Vec::new()
}

/// The addresses other machines can reach a server bound to all interfaces at
/// (`networkAddresses` in src/server.ts: up, non-loopback interfaces; IPv4 for `0.0.0.0`, IPv4
/// then IPv6 for `::`, no IPv6 link-local; each family sorted as text, without duplicates).
#[cfg(unix)]
pub fn network_addresses(bind_host: &str) -> Vec<String> {
    if bind_host != "0.0.0.0" && bind_host != "::" {
        return Vec::new();
    }
    let mut v4: Vec<String> = Vec::new();
    let mut v6: Vec<String> = Vec::new();
    let mut head: *mut IfAddrs = std::ptr::null_mut();
    // SAFETY: getifaddrs fills `head` with a list that freeifaddrs releases; every node and
    // address is read only while the list is alive, and only through the fields of the common
    // prefix of `struct ifaddrs` (identical on Linux and the BSDs).
    unsafe {
        if getifaddrs(&mut head) != 0 {
            return Vec::new();
        }
        let mut cur = head;
        while !cur.is_null() {
            let ifa = &*cur;
            let up = ifa.ifa_flags & (IFF_UP | IFF_RUNNING) == (IFF_UP | IFF_RUNNING);
            if up && ifa.ifa_flags & IFF_LOOPBACK == 0 && !ifa.ifa_addr.is_null() {
                let sa = ifa.ifa_addr as *const u8;
                let family = sa_family(sa);
                if family == 2 {
                    let b = std::slice::from_raw_parts(sa.add(4), 4);
                    v4.push(std::net::Ipv4Addr::new(b[0], b[1], b[2], b[3]).to_string());
                } else if family == AF_INET6 && bind_host == "::" {
                    let mut b = [0u8; 16];
                    b.copy_from_slice(std::slice::from_raw_parts(sa.add(8), 16));
                    let a = std::net::Ipv6Addr::from(b);
                    if a.segments()[0] & 0xffc0 != 0xfe80 && !a.is_loopback() {
                        v6.push(a.to_string());
                    }
                }
            }
            cur = ifa.ifa_next;
        }
        freeifaddrs(head);
    }
    v4.sort();
    v4.dedup();
    v6.sort();
    v6.dedup();
    v4.extend(v6);
    v4
}

/// [`network_addresses`] as URLs.
pub fn network_urls(bind_host: &str, port: u16) -> Vec<String> {
    network_addresses(bind_host)
        .iter()
        .map(|a| format_url(a, port))
        .collect()
}

/// `http://` URL made `https://` for a TLS server.
pub fn with_scheme(url: String, tls: bool) -> String {
    match url.strip_prefix("http://").filter(|_| tls) {
        Some(rest) => format!("https://{rest}"),
        None => url,
    }
}

pub fn format_url(host: &str, port: u16) -> String {
    let shown = if host == "0.0.0.0" || host == "::" {
        "127.0.0.1"
    } else {
        host
    };
    if shown.contains(':') && !shown.starts_with('[') {
        format!("http://[{shown}]:{port}/")
    } else {
        format!("http://{shown}:{port}/")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tree::make_file;

    fn site() -> Arc<Tree> {
        let files = [
            ("/index.html", "<h1>home</h1>"),
            ("/about/index.html", "<h1>about</h1>"),
            ("/app.js", "console.log(1)"),
            ("/style.css", "a{}"),
            ("/data.json", "{}"),
            ("/logo.png", "PNG"),
            ("/blob.xyz", "bin"),
            ("/page.html", "page"),
        ];
        Arc::new(
            Tree::from_files(
                files
                    .iter()
                    .map(|(p, c)| (p.to_string(), make_file(c.as_bytes().to_vec(), "t", 0o644))),
            )
            .unwrap(),
        )
    }

    struct Res {
        status: u16,
        headers: HashMap<String, String>,
        body: String,
    }

    /// Raw HTTP/1.1 client: the path is sent verbatim, so traversal attempts are not normalized away.
    fn req(port: u16, path: &str, method: &str, extra: &[(&str, &str)]) -> Res {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let mut r = format!("{method} {path} HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: close\r\n");
        for (k, v) in extra {
            r.push_str(&format!("{k}: {v}\r\n"));
        }
        r.push_str("\r\n");
        s.write_all(r.as_bytes()).unwrap();
        let mut buf = Vec::new();
        s.read_to_end(&mut buf).unwrap();
        let text = String::from_utf8_lossy(&buf).into_owned();
        let (head, body) = text.split_once("\r\n\r\n").unwrap();
        let mut lines = head.split("\r\n");
        let status: u16 = lines
            .next()
            .unwrap()
            .split(' ')
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        let headers = lines
            .filter_map(|l| l.split_once(": "))
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        Res {
            status,
            headers,
            body: body.to_string(),
        }
    }
    fn get(port: u16, path: &str) -> Res {
        req(port, path, "GET", &[])
    }

    fn with_server(spa: bool, f: impl FnOnce(u16, &Arc<Mutex<Vec<String>>>)) {
        let log = Arc::new(Mutex::new(Vec::new()));
        let l2 = log.clone();
        let opts = SiteServerOptions {
            spa,
            log: Some(Arc::new(move |line: &str| {
                l2.lock().unwrap().push(line.to_string())
            })),
            server_id: None,
            live_reload: None,
            last_modified: None,
            warn: None,
            ..Default::default()
        };
        let s = listen(site(), opts, "127.0.0.1", 0).unwrap();
        f(s.port, &log);
        s.close();
    }

    #[test]
    fn serves_indexes_and_files_with_headers() {
        with_server(false, |port, _| {
            let r = get(port, "/");
            assert_eq!(r.status, 200);
            assert_eq!(r.body, "<h1>home</h1>");
            assert_eq!(r.headers["content-type"], "text/html; charset=utf-8");
            assert_eq!(r.headers["cache-control"], "no-cache");
            assert_eq!(r.headers["x-content-type-options"], "nosniff");
            let e = &r.headers["etag"];
            assert!(e.len() == 66 && e.starts_with('"') && e.ends_with('"'));
            assert_eq!(get(port, "/about/").body, "<h1>about</h1>");
            assert_eq!(get(port, "/?x=1#frag").status, 200);
            assert_eq!(get(port, "/index.html").body, "<h1>home</h1>");
        });
    }

    #[test]
    fn directory_redirects_keep_query_no_open_redirect() {
        with_server(false, |port, _| {
            let r = get(port, "/about?x=1");
            assert_eq!(r.status, 301);
            assert_eq!(r.headers["location"], "/about/?x=1");
            let evil = get(port, "//about");
            assert_eq!(evil.status, 301);
            assert_eq!(evil.headers["location"], "/about/");
            assert_eq!(get(port, "/about/index.html/").status, 404);
        });
    }

    #[test]
    fn not_found_and_no_listings() {
        with_server(false, |port, _| {
            let r = get(port, "/missing");
            assert_eq!(r.status, 404);
            assert!(r.body.contains("404 Not Found"));
            assert_eq!(r.headers["content-type"], "text/html; charset=utf-8");
        });
        let t = Arc::new(
            Tree::from_files([(
                "/d/file.txt".to_string(),
                make_file(b"x".to_vec(), "t", 0o644),
            )])
            .unwrap(),
        );
        let s = listen(t, SiteServerOptions::default(), "127.0.0.1", 0).unwrap();
        assert_eq!(get(s.port, "/d/").status, 404);
        assert_eq!(get(s.port, "/").status, 404);
        s.close();
    }

    #[test]
    fn spa_fallback_by_navigation() {
        let doc = [
            ("sec-fetch-mode", "navigate"),
            ("sec-fetch-dest", "document"),
        ];
        with_server(true, |port, _| {
            let r = req(port, "/some/client/route", "GET", &doc);
            assert_eq!((r.status, r.body.as_str()), (200, "<h1>home</h1>"));
            assert_eq!(
                req(port, "/users/jane.doe", "GET", &doc).body,
                "<h1>home</h1>"
            );
            assert_eq!(
                req(
                    port,
                    "/users/jane.doe",
                    "GET",
                    &[("accept", "text/html,*/*")]
                )
                .status,
                200
            );
            let script = [
                ("sec-fetch-mode", "no-cors"),
                ("sec-fetch-dest", "script"),
                ("accept", "*/*"),
            ];
            assert_eq!(req(port, "/assets/app.js", "GET", &script).status, 404);
            assert_eq!(get(port, "/some/route").status, 404);
            assert_eq!(req(port, "/about/team", "GET", &doc).body, "<h1>about</h1>");
            assert_eq!(get(port, "/app.js").body, "console.log(1)");
        });
        // (johnhenry/sitefile#194) 200.html, nested app roots, exclusions and --spa-fallback.
        let t = Tree::from_files(
            [
                ("/index.html", "root"),
                ("/200.html", "surge shell"),
                ("/admin/index.html", "admin"),
                ("/api/x.json", "{}"),
                ("/app.html", "app"),
            ]
            .map(|(p, c)| (p.to_string(), make_file(c.as_bytes().to_vec(), "t", 0o644))),
        )
        .unwrap();
        let h: HashMap<String, String> = doc
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        let opts = SiteServerOptions {
            spa: true,
            spa_exclude: vec!["/api/*".into(), "/admin/raw".into()],
            ..Default::default()
        };
        let nav = |o: &SiteServerOptions, u: &str| handle_request(&t, o, "GET", u, &h);
        assert_eq!(body(&nav(&opts, "/route")), "surge shell");
        assert_eq!(body(&nav(&opts, "/admin/users/5")), "admin");
        assert_eq!(nav(&opts, "/api/missing").status, 404);
        assert_eq!(nav(&opts, "/admin/raw").status, 404);
        let one = SiteServerOptions {
            spa: true,
            spa_fallback: Some("/app.html".into()),
            ..Default::default()
        };
        assert_eq!(body(&nav(&one, "/admin/users/5")), "app");
    }

    #[test]
    fn head_and_405() {
        with_server(false, |port, _| {
            let g = get(port, "/app.js");
            let h = req(port, "/app.js", "HEAD", &[]);
            assert_eq!(h.status, 200);
            assert_eq!(h.body, "");
            assert_eq!(h.headers["content-length"], g.headers["content-length"]);
            assert_eq!(h.headers["etag"], g.headers["etag"]);
            for m in ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"] {
                let r = req(port, "/", m, &[("content-length", "0")]);
                assert_eq!(r.status, 405, "{m}");
                assert_eq!(r.headers["allow"], "GET, HEAD");
            }
        });
    }

    #[test]
    fn etag_304() {
        with_server(false, |port, _| {
            let etag = get(port, "/style.css").headers["etag"].clone();
            for inm in [
                etag.clone(),
                format!("W/{etag}"),
                format!("\"nope\", {etag}"),
                "*".to_string(),
            ] {
                let r = req(port, "/style.css", "GET", &[("if-none-match", &inm)]);
                assert_eq!(r.status, 304, "{inm}");
                assert_eq!(r.body, "");
                assert_eq!(r.headers["etag"], etag);
            }
            assert_eq!(
                req(port, "/style.css", "GET", &[("if-none-match", "\"other\"")]).status,
                200
            );
        });
    }

    #[test]
    fn content_types() {
        with_server(false, |port, _| {
            assert!(get(port, "/app.js").headers["content-type"].starts_with("text/javascript"));
            assert!(get(port, "/style.css").headers["content-type"].starts_with("text/css"));
            assert!(get(port, "/data.json").headers["content-type"].starts_with("application/json"));
            assert_eq!(get(port, "/logo.png").headers["content-type"], "image/png");
            assert_eq!(
                get(port, "/blob.xyz").headers["content-type"],
                "application/octet-stream"
            );
        });
    }

    #[test]
    fn http_dates_and_early_hints() {
        assert_eq!(http_date(0), "Thu, 01 Jan 1970 00:00:00 GMT");
        assert_eq!(http_date(1_700_000_000), "Tue, 14 Nov 2023 22:13:20 GMT");
        assert_eq!(http_date(951_782_400), "Tue, 29 Feb 2000 00:00:00 GMT");
        assert_eq!(
            parse_http_date("Sun, 06 Nov 1994 08:49:37 GMT"),
            Some(784_111_777)
        );
        assert_eq!(parse_http_date(&http_date(951_782_400)), Some(951_782_400));
        for bad in [
            "Mon, 06 Nov 1994 08:49:37 GMT",
            "Sunday, 06-Nov-94 08:49:37 GMT",
            "Sun Nov  6 08:49:37 1994",
            "Sun, 31 Nov 1994 08:49:37 GMT",
            "Sun, 06 Nov 1994 24:00:00 GMT",
        ] {
            assert_eq!(parse_http_date(bad), None, "{bad}");
        }
        assert_eq!(
            early_hints("</a.css>; rel=preload; as=style, </b.js>; rel=stylesheet, <https://c.example>; REL=\"preconnect\""),
            vec!["</a.css>; rel=preload; as=style", "<https://c.example>; REL=\"preconnect\""]
        );
        assert_eq!(
            early_hints("</a,b.css>; rel=preload"),
            vec!["</a,b.css>; rel=preload"]
        );
        assert!(early_hints("garbage rel=preload").is_empty());
        assert!(early_hints("</a>; title=\"a b\"; rel=preload").is_empty());

        let t = Tree::from_files([("/a.css".to_string(), make_file(b"a{}".to_vec(), "t", 0o644))])
            .unwrap();
        let opts = SiteServerOptions {
            last_modified: Some(Arc::new(|| Some(1_700_000_000))),
            ..Default::default()
        };
        let ask = |extra: &[(&str, &str)]| {
            let h: HashMap<String, String> = extra
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect();
            handle_request(&t, &opts, "GET", "/a.css", &h)
        };
        assert_eq!(
            ask(&[]).header("last-modified"),
            Some("Tue, 14 Nov 2023 22:13:20 GMT")
        );
        let ims = ("if-modified-since", "Tue, 14 Nov 2023 22:13:20 GMT");
        assert_eq!(ask(&[ims]).status, 304);
        assert_eq!(
            ask(&[("if-modified-since", "Tue, 14 Nov 2023 22:13:19 GMT")]).status,
            200
        );
        assert_eq!(ask(&[ims, ("if-none-match", "\"x\"")]).status, 200);
    }

    #[test]
    fn network_addresses_of_wildcard_binds() {
        assert!(network_addresses("127.0.0.1").is_empty());
        assert!(network_addresses("::1").is_empty());
        let v4 = network_addresses("0.0.0.0");
        assert!(v4.iter().all(|a| a
            .parse::<std::net::Ipv4Addr>()
            .is_ok_and(|ip| !ip.is_loopback())));
        let mut sorted = v4.clone();
        sorted.sort();
        assert_eq!(v4, sorted);
        let all = network_addresses("::");
        assert_eq!(&all[..v4.len()], &v4[..], "IPv4 first");
        assert!(all[v4.len()..]
            .iter()
            .all(|a| a.contains(':') && !a.starts_with("fe8") && a != "::1"));
        assert_eq!(
            network_urls("0.0.0.0", 8080),
            v4.iter()
                .map(|a| format!("http://{a}:8080/"))
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn max_connections_per_ip() {
        let opts = SiteServerOptions {
            max_connections_per_ip: 2,
            limit_loopback: true,
            ..Default::default()
        };
        let srv = listen(site(), opts, "127.0.0.1", 0).unwrap();
        let port = srv.port;
        let open = || TcpStream::connect(("127.0.0.1", port)).unwrap();
        let ask = |c: &mut TcpStream| {
            c.write_all(b"GET /app.js HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n")
                .unwrap();
            let mut buf = [0u8; 4096];
            let n = c.read(&mut buf).unwrap();
            String::from_utf8_lossy(&buf[..n]).into_owned()
        };
        let mut a = open();
        let b = open();
        let mut c = open();
        std::thread::sleep(Duration::from_millis(50));
        assert!(ask(&mut a).starts_with("HTTP/1.1 200"));
        let busy = ask(&mut c);
        assert!(busy.starts_with("HTTP/1.1 503"), "{busy}");
        assert!(busy.contains("retry-after: 1"));
        drop(b);
        drop(c);
        std::thread::sleep(Duration::from_millis(100));
        let mut d = open();
        assert!(ask(&mut d).starts_with("HTTP/1.1 200"));
        srv.close();
    }

    /// crate::identity: over the connection cap a challenge is answered and the connection
    /// closed (the TypeScript listener does the same).
    #[test]
    fn over_the_connection_cap_a_challenge_is_answered_and_the_connection_closed() {
        let opts = SiteServerOptions {
            max_connections_per_ip: 1,
            limit_loopback: true,
            server_id: Some("abcdef012345".into()),
            identity_key: Some([3u8; 32]),
            ..Default::default()
        };
        let srv = listen(site(), opts, "127.0.0.1", 0).unwrap();
        let hold = TcpStream::connect(("127.0.0.1", srv.port)).unwrap();
        std::thread::sleep(Duration::from_millis(50));
        let mut c = TcpStream::connect(("127.0.0.1", srv.port)).unwrap();
        let challenge = "7e".repeat(16);
        c.write_all(format!("HEAD / HTTP/1.1\r\nhost: x\r\nx-sitefile-challenge: {challenge}\r\n\r\nGET /app.js HTTP/1.1\r\nhost: x\r\n\r\n").as_bytes()).unwrap();
        let mut buf = String::new();
        c.read_to_string(&mut buf).unwrap();
        assert!(buf.starts_with("HTTP/1.1 204 No Content\r\n"), "{buf}");
        assert!(buf.contains("connection: close\r\n"), "{buf}");
        assert!(!buf.contains("200 OK"), "{buf}");
        drop(hold);
        srv.close();
    }

    #[test]
    fn sharing_safety() {
        let opts = SiteServerOptions {
            base: Some(Arc::new(|| Some("/s3cr3t/".to_string()))),
            hide_base: true,
            noindex: true,
            ..Default::default()
        };
        let t = site();
        let h = HashMap::new();
        let get = |u: &str| handle_request(&t, &opts, "GET", u, &h);
        assert_eq!(get("/app.js").status, 404);
        assert_eq!(
            get("/").status,
            404,
            "the secret is not given away by a redirect"
        );
        assert_eq!(get("/s3cr3t/app.js").status, 200);
        let r = get("/s3cr3t?x=1");
        assert_eq!(
            (r.status, r.header("location")),
            (301, Some("/s3cr3t/?x=1"))
        );
        assert_eq!(
            get("/s3cr3t/about").header("location"),
            Some("/s3cr3t/about/")
        );
        assert_eq!(get("/s3cr3tx/app.js").status, 404);
        assert_eq!(r.header("x-robots-tag"), Some("noindex"));
        assert_eq!(ip_bytes("10.1.2.3"), Some(vec![10, 1, 2, 3]));
        assert_eq!(ip_bytes("::ffff:10.1.2.3"), Some(vec![10, 1, 2, 3]));
        let mut one = vec![0u8; 15];
        one.push(1);
        assert_eq!(ip_bytes("::1"), Some(one));
        for bad in ["1.2.3", "::1::2", "1:2:3:4:5:6:7:8:9", "g::1", ""] {
            assert_eq!(ip_bytes(bad), None, "{bad}");
        }
        let rules = IpRules {
            allow: vec![
                parse_cidr("192.168.0.0/16").unwrap(),
                parse_cidr("fd00::/8").unwrap(),
            ],
            deny: vec![parse_cidr("192.168.9.0/24").unwrap()],
        };
        assert!(ip_allowed(Some(&rules), "192.168.1.5"));
        assert!(ip_allowed(Some(&rules), "::ffff:192.168.1.5"));
        assert!(!ip_allowed(Some(&rules), "192.168.9.5"));
        assert!(!ip_allowed(Some(&rules), "10.0.0.1"));
        assert!(ip_allowed(Some(&rules), "fd12::1"));
        assert!(ip_allowed(Some(&rules), "127.0.0.1"));
        for bad in ["10.0.0.0/33", "10/8", "x", "1.2.3.4/a", "::/129"] {
            assert_eq!(parse_cidr(bad), None, "{bad}");
        }
        assert_eq!(
            device_of(Some(
                "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)"
            )),
            "iPhone"
        );
        assert_eq!(
            device_of(Some("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)")),
            "Mac"
        );
        assert_eq!(device_of(None), "other");
    }

    #[test]
    fn tls_config_errors() {
        let e = tls_config(b"not pem", b"").err().unwrap();
        assert!(e.message().contains("--tls-cert"), "{}", e.message());
        let cert = b"-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
        assert!(tls_config(cert, b"no key").is_err());
        assert_eq!(
            with_scheme("http://127.0.0.1:1/".into(), true),
            "https://127.0.0.1:1/"
        );
        assert_eq!(with_scheme("http://a/".into(), false), "http://a/");
    }

    #[test]
    fn compression_negotiation() {
        assert!(!accepts_encoding(Some("gzip;q=0, *"), "gzip"));
        assert!(accepts_encoding(Some("*"), "br"));
        assert!(accepts_encoding(Some("BR;Q=0.1"), "br"));
        assert!(!accepts_encoding(None, "br"));
        assert!(is_compressible("image/svg+xml; charset=utf-8"));
        assert!(!is_compressible("image/png"));
        let t = Tree::from_files(
            [
                ("/a.css", "a{}".to_string()),
                ("/a.css.br", "BR".into()),
                ("/big.txt", "x".repeat(2000)),
            ]
            .map(|(p, c)| (p.to_string(), make_file(c.into_bytes(), "t", 0o644))),
        )
        .unwrap();
        let opts = SiteServerOptions {
            compress: true,
            ..Default::default()
        };
        let ask = |p: &str, ae: &str| {
            let mut h = HashMap::new();
            h.insert("accept-encoding".to_string(), ae.to_string());
            handle_request(&t, &opts, "GET", p, &h)
        };
        let r = ask("/a.css", "br");
        assert_eq!(r.header("content-encoding"), Some("br"));
        assert_eq!(r.body, b"BR");
        assert!(r.header("etag").unwrap().ends_with("-br\""));
        let z = ask("/big.txt", "gzip");
        assert_eq!(z.header("content-encoding"), Some("gzip"));
        assert_eq!(z.body, crate::deflate::gzip("x".repeat(2000).as_bytes()));
    }

    #[test]
    fn throttle_bandwidth_and_latency() {
        assert_eq!(
            parse_throttle("80/100"),
            Some(Throttle {
                bytes_per_second: 10000,
                latency_ms: 100
            })
        );
        assert_eq!(parse_throttle("slow-3g").map(|t| t.latency_ms), Some(400));
        for bad in ["0", "fast", "80/", "/100", "-1"] {
            assert_eq!(parse_throttle(bad), None, "{bad}");
        }
        let t = Tree::from_files([(
            "/big.bin".to_string(),
            make_file(vec![0u8; 15000], "t", 0o644),
        )])
        .unwrap();
        let opts = SiteServerOptions {
            throttle: Some(Throttle {
                bytes_per_second: 10000,
                latency_ms: 200,
            }),
            ..Default::default()
        };
        let srv = listen(Arc::new(t), opts, "127.0.0.1", 0).unwrap();
        let start = std::time::Instant::now();
        let mut c = TcpStream::connect(("127.0.0.1", srv.port)).unwrap();
        c.write_all(b"GET /big.bin HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: close\r\n\r\n")
            .unwrap();
        let mut buf = Vec::new();
        c.read_to_end(&mut buf).unwrap();
        let ms = start.elapsed().as_millis();
        assert!(buf.len() > 15000);
        assert!((1500..4000).contains(&ms), "took {ms} ms");
        srv.close();
    }

    #[test]
    fn mime_flags() {
        assert_eq!(
            parse_mime_flag(".TS=video/mp2t"),
            Some(("ts".into(), "video/mp2t".into()))
        );
        assert_eq!(
            parse_mime_flag("bin=application/x-a; charset=binary").map(|p| p.1),
            Some("application/x-a; charset=binary".into())
        );
        for bad in [
            "ts",
            "=video/mp2t",
            "ts=video",
            "ts=/x",
            "a.b=x/y",
            "ts=vid eo/x",
        ] {
            assert_eq!(parse_mime_flag(bad), None, "{bad}");
        }
        let m = parse_mime_types(
            "types {\n  model/vnd.usdz+zip usdz;\n  application/x-types a b; # c\n}\ntext/x-apache  .ap\n",
            "f",
        )
        .unwrap();
        let keys: Vec<&str> = m.iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(keys, ["usdz", "a", "b", "ap"]);
        assert_eq!(m[1].1, "application/x-types");
        assert!(parse_mime_types("notatype ext", "f").is_err());
    }

    #[test]
    fn json_access_log() {
        let e = AccessLogEntry {
            ts: "2026-01-01T00:00:00.000Z",
            method: "GET",
            target: "/a?b",
            status: 206,
            bytes: 2,
            ms: 1.24,
            range: Some("bytes 0-1/10"),
            note: None,
            remote: None,
            device: None,
        };
        assert_eq!(
            access_log_line(true, &e),
            "{\"type\":\"request\",\"ts\":\"2026-01-01T00:00:00.000Z\",\"method\":\"GET\",\"path\":\"/a\",\"query\":\"b\",\"status\":206,\"bytes\":2,\"ms\":1.2,\"encoding\":\"identity\",\"range\":\"bytes 0-1/10\"}"
        );
        let with_ip = AccessLogEntry {
            remote: Some("::1"),
            ..e
        };
        assert!(access_log_line(false, &with_ip).ends_with("ms ::1"));
        assert_eq!(
            log_line_as_json("2026-01-01T00:00:00.000Z GET /a?b 200 5 0.4ms"),
            "{\"type\":\"request\",\"ts\":\"2026-01-01T00:00:00.000Z\",\"method\":\"GET\",\"path\":\"/a\",\"query\":\"b\",\"status\":200,\"bytes\":5,\"ms\":0.4,\"encoding\":\"identity\",\"range\":null}"
        );
        assert_eq!(
            log_line_as_json("2026-01-01T00:00:00.000Z serving ./site (3 files) at http://127.0.0.1:8080/"),
            "{\"type\":\"started\",\"ts\":\"2026-01-01T00:00:00.000Z\",\"site\":\"./site\",\"files\":3,\"url\":\"http://127.0.0.1:8080/\"}"
        );
        assert_eq!(
            log_line_as_json("2026-01-01T00:00:00.000Z received SIGTERM, shutting down"),
            "{\"type\":\"stopped\",\"ts\":\"2026-01-01T00:00:00.000Z\",\"signal\":\"SIGTERM\"}"
        );
        assert_eq!(
            log_line_as_json("2026-01-01T00:00:00.000Z warning: x \"y\""),
            "{\"type\":\"warning\",\"ts\":\"2026-01-01T00:00:00.000Z\",\"message\":\"x \\\"y\\\"\"}"
        );
        assert_eq!(
            log_line_as_json("    at stack"),
            "{\"type\":\"message\",\"ts\":\"\",\"message\":\"    at stack\"}"
        );
    }

    #[test]
    fn cache_preview() {
        let c = |max_age, immutable, max_age_html| CachePreview {
            max_age,
            immutable,
            max_age_html,
        };
        let html = "text/html; charset=utf-8";
        assert_eq!(
            cache_control_for(html, Some(&c(None, false, Some(0)))).as_deref(),
            Some("public, max-age=0")
        );
        assert_eq!(
            cache_control_for("text/css", Some(&c(None, false, Some(5)))),
            None
        );
        assert_eq!(
            cache_control_for("image/png", Some(&c(Some(5), true, None))).as_deref(),
            Some("public, max-age=5, immutable")
        );
        assert_eq!(cache_control_for(html, Some(&c(Some(5), true, None))), None);
        assert_eq!(cache_control_for("image/png", None), None);
        let t = Tree::from_files(
            [("/a.css", "a{}"), ("/index.html", "x")]
                .map(|(p, c)| (p.to_string(), make_file(c.as_bytes().to_vec(), "t", 0o644))),
        )
        .unwrap();
        let opts = SiteServerOptions {
            cache: Some(c(Some(600), false, None)),
            ..Default::default()
        };
        let h = HashMap::new();
        let r = handle_request(&t, &opts, "GET", "/a.css", &h);
        assert_eq!(r.header("cache-control"), Some("public, max-age=600"));
        let r = handle_request(&t, &opts, "GET", "/", &h);
        assert_eq!(r.header("cache-control"), Some("no-cache"));
    }

    #[test]
    fn isolate_flag() {
        let t = site();
        let h = HashMap::new();
        for coep in ["require-corp", "credentialless"] {
            let opts = SiteServerOptions {
                isolate: Some(coep.into()),
                ..Default::default()
            };
            for p in ["/", "/missing"] {
                let r = handle_request(&t, &opts, "GET", p, &h);
                assert_eq!(r.header("cross-origin-opener-policy"), Some("same-origin"));
                assert_eq!(r.header("cross-origin-embedder-policy"), Some(coep));
                assert_eq!(
                    r.header("cross-origin-resource-policy"),
                    Some("same-origin")
                );
            }
        }
        let r = handle_request(&t, &SiteServerOptions::default(), "GET", "/", &h);
        assert_eq!(r.header("cross-origin-embedder-policy"), None);
    }

    /// johnhenry/sitefile#366: a value that would be written into a header as it is, is refused when the
    /// server is made; a handler used anyway answers 500 and never sends it.
    #[test]
    fn header_options_are_checked() {
        let t = site();
        let h = HashMap::new();
        for bad in ["true", "bogus", "", "require-corp\r\nx-evil: 1"] {
            let o = SiteServerOptions {
                isolate: Some(bad.into()),
                ..Default::default()
            };
            let e = check_options(&o).unwrap_err();
            assert_eq!(e.code, E_USAGE, "{bad:?}");
            assert_eq!(
                e.message(),
                format!("isolate expects 'require-corp' or 'credentialless', got '{bad}'")
            );
            assert!(listen(site(), o.clone(), "127.0.0.1", 0).is_err());
            for p in ["/", "/missing"] {
                let r = handle_site_request(&t, &o, "GET", p, &h);
                assert_eq!(r.status, 500, "{bad:?} {p}");
                assert_eq!(r.header("cross-origin-embedder-policy"), None);
                assert_eq!(r.header("x-evil"), None);
            }
        }
        for bad in ["a\r\nx-evil: 1", "caf\u{e9}", " padded "] {
            let o = SiteServerOptions {
                server_id: Some(bad.into()),
                ..Default::default()
            };
            assert_eq!(
                check_options(&o).unwrap_err().message(),
                "serverId expects printable ASCII characters (it is sent as the x-sitefile-server header)"
            );
            let r = handle_site_request(&t, &o, "GET", "/", &h);
            assert_eq!((r.status, r.header("x-sitefile-server")), (500, None));
        }
        let o = SiteServerOptions {
            mime: Some(Arc::new(HashMap::from([
                ("css".to_string(), "text/css\r\nx-evil: 1".to_string()),
                ("html".to_string(), "text/html".to_string()),
            ]))),
            ..Default::default()
        };
        assert_eq!(
            check_options(&o).unwrap_err().message(),
            "mime expects a content type such as text/plain for 'css', got 'text/css\r\nx-evil: 1'"
        );
        assert_eq!(
            handle_site_request(&t, &o, "GET", "/style.css", &h).status,
            500
        );
        assert_eq!(handle_site_request(&t, &o, "GET", "/", &h).status, 200);
        let ok = SiteServerOptions {
            isolate: Some("credentialless".into()),
            server_id: Some("0123456789ab".into()),
            mime: Some(Arc::new(HashMap::from([(
                "css".to_string(),
                "text/css; charset=utf-8".to_string(),
            )]))),
            ..Default::default()
        };
        assert!(check_options(&ok).is_ok());
    }

    #[test]
    fn cors_flag() {
        let t = site();
        let opts = SiteServerOptions {
            cors: true,
            ..Default::default()
        };
        let mut h = HashMap::new();
        let r = handle_request(&t, &opts, "GET", "/", &h);
        assert_eq!(r.header("access-control-allow-origin"), Some("*"));
        h.insert(
            "access-control-request-headers".to_string(),
            "x-a, x-b".to_string(),
        );
        let p = handle_request(&t, &opts, "OPTIONS", "/x", &h);
        assert_eq!(p.status, 204);
        assert_eq!(p.header("access-control-allow-headers"), Some("x-a, x-b"));
        assert_eq!(p.header("content-length"), None);
        assert_eq!(
            handle_request(&t, &opts, "POST", "/", &h).header("allow"),
            Some("GET, HEAD, OPTIONS")
        );
        let plain = SiteServerOptions::default();
        assert_eq!(handle_request(&t, &plain, "OPTIONS", "/", &h).status, 405);
        assert_eq!(
            preflight_headers(Some(" x-a,x-b ")).as_deref(),
            Some("x-a,x-b")
        );
        assert_eq!(preflight_headers(Some("a\"b")), None);
    }

    #[test]
    fn host_allow_list() {
        let allowed: Vec<String> = vec!["example.com".into(), ".dev.test".into()];
        let a = Some(allowed.as_slice());
        for h in [
            None,
            Some(""),
            Some("localhost"),
            Some("LocalHost:80"),
            Some("x.localhost"),
            Some("localhost."),
            Some("127.0.0.1:8080"),
            Some("10.0.0.7"),
            Some("[::1]:8080"),
            Some("example.com"),
            Some("EXAMPLE.com.:1"),
            Some("dev.test"),
            Some("a.dev.test"),
            Some("localhost, evil.example"),
        ] {
            assert!(host_allowed(a, h), "{h:?}");
        }
        for h in [
            "evil.example",
            "www.example.com",
            "notdev.test",
            "localhost.evil",
            "1.2.3.4.evil",
            "999.1.1.1",
            "[::1",
            "[fe80::1%25en0]",
            "a:b:80",
        ] {
            assert!(!host_allowed(a, Some(h)), "{h}");
        }
        assert!(host_allowed(None, Some("evil.example")));
        assert!(host_allowed(Some(&["*".to_string()]), Some("evil.example")));
        assert_eq!(
            parse_allowed_host("Example.COM.").as_deref(),
            Some("example.com")
        );
        assert_eq!(
            parse_allowed_host(".dev.test").as_deref(),
            Some(".dev.test")
        );
        assert_eq!(parse_allowed_host("*").as_deref(), Some("*"));
        for bad in ["", ".", "a..b", "a b", "a:80", "http://a", "*.a"] {
            assert_eq!(parse_allowed_host(bad), None, "{bad}");
        }
        let t = site();
        let opts = SiteServerOptions {
            allowed_hosts: Some(allowed.clone()),
            ..Default::default()
        };
        let mut h = HashMap::new();
        h.insert("host".to_string(), "evil.example".to_string());
        let r = handle_request(&t, &opts, "GET", "/", &h);
        assert_eq!(r.status, 403);
        assert!(body(&r).contains("--allowed-host"));
        h.insert("host".to_string(), "www.dev.test".to_string());
        assert_eq!(handle_request(&t, &opts, "GET", "/", &h).status, 200);
    }

    #[test]
    fn byte_ranges() {
        use ByteRange::*;
        assert_eq!(byte_range(Some("bytes=0-"), 5), Some(Bytes(0, 4)));
        assert_eq!(byte_range(Some(" BYTES= 1 - 2 "), 5), Some(Bytes(1, 2)));
        assert_eq!(
            byte_range(Some("bytes=0-99999999999999999999"), 5),
            Some(Bytes(0, 4))
        );
        assert_eq!(
            byte_range(Some("bytes=99999999999999999999-"), 5),
            Some(Unsatisfiable)
        );
        assert_eq!(byte_range(Some("bytes=-30"), 10), Some(Bytes(0, 9)));
        assert_eq!(byte_range(Some("bytes=-0"), 10), Some(Unsatisfiable));
        assert_eq!(byte_range(Some("bytes=0-"), 0), Some(Unsatisfiable));
        for ignored in [
            "bytes=0-1,4-5",
            "bytes=5-2",
            "items=0-1",
            "bytes=a-b",
            "bytes=1",
        ] {
            assert_eq!(byte_range(Some(ignored), 10), None, "{ignored}");
        }
        assert_eq!(byte_range(None, 5), None);
        let t = Tree::from_files([(
            "/v.txt".to_string(),
            make_file(b"0123456789".to_vec(), "t", 0o644),
        )])
        .unwrap();
        let opts = SiteServerOptions::default();
        let ask = |method: &str, extra: &[(&str, &str)]| {
            let h: HashMap<String, String> = extra
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect();
            handle_request(&t, &opts, method, "/v.txt", &h)
        };
        let full = ask("GET", &[]);
        assert_eq!(full.header("accept-ranges"), Some("bytes"));
        let etag = full.header("etag").unwrap().to_string();
        let r = ask("GET", &[("range", "bytes=2-4")]);
        assert_eq!(r.status, 206);
        assert_eq!(r.body, b"234");
        assert_eq!(r.header("content-range"), Some("bytes 2-4/10"));
        assert_eq!(r.header("content-length"), Some("3"));
        let r = ask("GET", &[("range", "bytes=10-")]);
        assert_eq!(
            (r.status, r.header("content-range")),
            (416, Some("bytes */10"))
        );
        assert!(r.body.is_empty());
        let r = ask("GET", &[("range", "bytes=0-0"), ("if-range", &etag)]);
        assert_eq!(r.status, 206);
        assert_eq!(
            ask("GET", &[("range", "bytes=0-0"), ("if-range", "\"x\"")]).status,
            200
        );
        assert_eq!(
            ask("GET", &[("range", "bytes=0-0"), ("if-none-match", &etag)]).status,
            304
        );
        let h = ask("HEAD", &[("range", "bytes=0-1")]);
        assert_eq!((h.status, h.header("content-length")), (200, Some("10")));
    }

    #[test]
    fn absolute_form_targets() {
        with_server(false, |port, log| {
            let home = get(port, "http://example.com/index.html");
            assert_eq!(home.status, 200);
            assert_eq!(home.body, "<h1>home</h1>");
            assert_eq!(get(port, "http://example.com").body, "<h1>home</h1>");
            assert_eq!(
                get(port, "HTTPS://Example.COM:8443?x=1").body,
                "<h1>home</h1>"
            );
            assert_eq!(
                get(port, "http://example.com/about/").body,
                "<h1>about</h1>"
            );
            let dir = get(port, "http://example.com/about?x=1");
            assert_eq!(dir.status, 301);
            assert_eq!(dir.headers["location"], "/about/?x=1");
            assert_eq!(get(port, "http://example.com/..%2f").status, 400);
            assert_eq!(get(port, "ftp://example.com/index.html").status, 400);
            assert!(log.lock().unwrap()[0].starts_with("GET http://example.com/index.html 200 "));
        });
        assert_eq!(origin_form("http://h/a?b"), "/a?b");
        assert_eq!(origin_form("http://h?b"), "/?b");
        assert_eq!(origin_form("http://h"), "/");
        assert_eq!(origin_form("/a"), "/a");
        assert_eq!(origin_form("*"), "*");
    }

    #[test]
    fn traversal_and_encoded_separators_rejected() {
        with_server(false, |port, _| {
            for p in [
                "/..%2f",
                "/..%2F..%2Fetc/passwd",
                "/%2e%2e/secret",
                "/../etc/passwd",
                "/a/../index.html",
                "/%00",
                "/index.html%00.png",
                "/..\\x",
                "/%5cwindows",
                "/a%2fb",
                "/%",
                "/%zz",
                "/.%2e/x",
                "/%c0%af",
            ] {
                let r = get(port, p);
                assert!(r.status == 400 || r.status == 404, "{p} -> {}", r.status);
                assert!(!r.body.contains("root:"), "{p}");
            }
            for p in [
                "/..%2f",
                "/%2e%2e/secret",
                "/../etc/passwd",
                "/%00",
                "/..\\x",
                "/a%2fb",
                "/%zz",
            ] {
                assert_eq!(get(port, p).status, 400, "{p}");
            }
        });
        assert_eq!(safe_segments("/a/b"), Some(vec!["a".into(), "b".into()]));
        assert_eq!(
            safe_segments("/a%20b/c"),
            Some(vec!["a b".into(), "c".into()])
        );
        assert_eq!(safe_segments("relative"), None);
    }

    #[test]
    fn access_log_lines() {
        with_server(false, |port, log| {
            get(port, "/app.js");
            get(port, "/nope");
            req(port, "/", "POST", &[("content-length", "0")]);
            let l = log.lock().unwrap().clone();
            let shape = |s: &str, prefix: &str| {
                s.starts_with(prefix)
                    && s.ends_with("ms")
                    && s.rsplit(' ')
                        .next()
                        .unwrap()
                        .trim_end_matches("ms")
                        .contains('.')
            };
            assert!(shape(&l[0], "GET /app.js 200 14 "), "{}", l[0]);
            assert!(shape(&l[1], "GET /nope 404 "), "{}", l[1]);
            assert!(l[2].starts_with("POST / 405 "), "{}", l[2]);
        });
        assert_eq!(printable("/a b\u{e9}"), "/a%20b%e9");
    }

    /// crate::identity, version 2: a proof names both ends' addresses, not just their ports. A
    /// relay that reaches the server from another address with the very ports the client used
    /// (here `::1` against a client on `127.0.0.1`) gets a proof the client rejects.
    #[test]
    fn a_relayed_challenge_from_another_address_proves_nothing() {
        let key = [9u8; 32];
        let opts = SiteServerOptions {
            server_id: Some("abcdef012345".into()),
            identity_key: Some(key),
            ..Default::default()
        };
        let Ok(s) = listen(site(), opts, "::1", 0) else {
            eprintln!("no IPv6 loopback: skipped");
            return;
        };
        let challenge = "5c".repeat(16);
        let relay = TcpStream::connect(("::1", s.port)).unwrap();
        let relay_port = relay.local_addr().unwrap().port();
        let mut relay = relay;
        relay
            .write_all(format!("HEAD / HTTP/1.1\r\nhost: x\r\nx-sitefile-challenge: {challenge}\r\nconnection: close\r\n\r\n").as_bytes())
            .unwrap();
        let mut buf = String::new();
        relay.read_to_string(&mut buf).unwrap();
        let got = buf
            .lines()
            .find_map(|l| l.strip_prefix("x-sitefile-proof: "))
            .expect("a proof")
            .to_string();
        // What the client, which dialled 127.0.0.1:<port> from 127.0.0.1:<relay's port>, checks.
        let v4 = |p: u16| std::net::SocketAddr::from(([127, 0, 0, 1], p));
        let client_view = crate::identity::proof(
            &key,
            "abcdef012345",
            &challenge,
            &v4(s.port),
            &v4(relay_port),
        );
        assert_ne!(
            got, client_view,
            "the relayed proof passed for another address"
        );
        let v6 = |p: u16| std::net::SocketAddr::from((std::net::Ipv6Addr::LOCALHOST, p));
        assert_eq!(
            got,
            crate::identity::proof(
                &key,
                "abcdef012345",
                &challenge,
                &v6(s.port),
                &v6(relay_port)
            )
        );
        s.close();
    }

    /// crate::identity: the listener answers a challenge with a proof bound to the connection's
    /// ends, unlogged, then serves the next request on the same connection; without a key the
    /// header is just a header.
    #[test]
    fn identity_challenges_are_answered_on_the_connection_they_come_on() {
        let log = Arc::new(Mutex::new(Vec::new()));
        let l2 = log.clone();
        let key = [7u8; 32];
        let opts = SiteServerOptions {
            log: Some(Arc::new(move |l: &str| {
                l2.lock().unwrap().push(l.to_string())
            })),
            server_id: Some("abcdef012345".into()),
            identity_key: Some(key),
            ..Default::default()
        };
        let s = listen(site(), opts, "127.0.0.1", 0).unwrap();
        let challenge = "0a".repeat(16);
        let mut c = TcpStream::connect(("127.0.0.1", s.port)).unwrap();
        let (server_addr, client_addr) = (c.peer_addr().unwrap(), c.local_addr().unwrap());
        c.write_all(format!("HEAD / HTTP/1.1\r\nhost: x\r\nx-sitefile-challenge: {challenge}\r\n\r\nGET /app.js HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n").as_bytes()).unwrap();
        let mut buf = String::new();
        c.read_to_string(&mut buf).unwrap();
        let want =
            crate::identity::proof(&key, "abcdef012345", &challenge, &server_addr, &client_addr);
        assert!(buf.starts_with("HTTP/1.1 204 No Content\r\n"), "{buf}");
        assert!(
            buf.contains(&format!("x-sitefile-proof: {want}\r\n")),
            "{buf}"
        );
        assert!(buf.contains("HTTP/1.1 200 OK"), "{buf}");
        // A proof asked for on another connection is another connection's.
        assert_ne!(
            want,
            crate::identity::proof(
                &key,
                "abcdef012345",
                &challenge,
                &server_addr,
                &std::net::SocketAddr::new(client_addr.ip(), client_addr.port().wrapping_add(1))
            )
        );
        assert_eq!(log.lock().unwrap().len(), 1, "only GET /app.js is logged");
        // A malformed challenge is not one.
        let mut c = TcpStream::connect(("127.0.0.1", s.port)).unwrap();
        c.write_all(b"HEAD / HTTP/1.1\r\nhost: x\r\nx-sitefile-challenge: nothex\r\nconnection: close\r\n\r\n").unwrap();
        let mut buf = String::new();
        c.read_to_string(&mut buf).unwrap();
        assert!(
            buf.starts_with("HTTP/1.1 200 OK") && !buf.contains("x-sitefile-proof"),
            "{buf}"
        );
        s.close();
        // No key: no proof.
        let s = listen(
            site(),
            SiteServerOptions {
                server_id: Some("abcdef012345".into()),
                ..Default::default()
            },
            "127.0.0.1",
            0,
        )
        .unwrap();
        let mut c = TcpStream::connect(("127.0.0.1", s.port)).unwrap();
        c.write_all(format!("HEAD / HTTP/1.1\r\nhost: x\r\nx-sitefile-challenge: {challenge}\r\nconnection: close\r\n\r\n").as_bytes()).unwrap();
        let mut buf = String::new();
        c.read_to_string(&mut buf).unwrap();
        assert!(
            buf.starts_with("HTTP/1.1 200 OK") && !buf.contains("x-sitefile-proof"),
            "{buf}"
        );
        s.close();
    }

    /// `_headers` can't claim to be another server (`x-sitefile-server`) or forge a proof.
    #[test]
    fn site_files_cannot_set_the_server_identity_headers() {
        let (rules, ignored) = parse_headers(
            "/*\n  X-Sitefile-Server: abcdef012345\n  x-sitefile-proof: 00\n  x-other: ok\n",
        );
        assert_eq!(rules.len(), 1);
        assert_eq!(
            rules[0].headers,
            vec![("x-other".to_string(), "ok".to_string())]
        );
        assert_eq!(ignored.len(), 2);
        assert!(ignored
            .iter()
            .all(|i| i.reason == "the server sets this header itself"));
    }

    #[test]
    fn keep_alive_serves_several_requests_and_probes_are_not_logged() {
        let log = Arc::new(Mutex::new(Vec::new()));
        let l2 = log.clone();
        let opts = SiteServerOptions {
            spa: false,
            log: Some(Arc::new(move |l: &str| {
                l2.lock().unwrap().push(l.to_string())
            })),
            server_id: Some("abcdef012345".into()),
            live_reload: None,
            last_modified: None,
            warn: None,
            ..Default::default()
        };
        let s = listen(site(), opts, "127.0.0.1", 0).unwrap();
        let mut c = TcpStream::connect(("127.0.0.1", s.port)).unwrap();
        c.write_all(b"GET /app.js HTTP/1.1\r\nhost: x\r\n\r\nHEAD / HTTP/1.1\r\nhost: x\r\nx-sitefile-probe: abcdef012345\r\nconnection: close\r\n\r\n").unwrap();
        let mut buf = String::new();
        c.read_to_string(&mut buf).unwrap();
        assert_eq!(buf.matches("HTTP/1.1 200 OK").count(), 2);
        assert!(buf.contains("x-sitefile-server: abcdef012345"));
        assert_eq!(log.lock().unwrap().len(), 1);
        let mut bad = TcpStream::connect(("127.0.0.1", s.port)).unwrap();
        bad.write_all(b"garbage\r\n\r\n").unwrap();
        let mut b2 = String::new();
        bad.read_to_string(&mut b2).unwrap();
        assert!(b2.starts_with("HTTP/1.1 400"));
        s.close();
    }

    #[test]
    fn port_in_use_is_e_server() {
        let blocker = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = blocker.local_addr().unwrap().port();
        let e = listen(site(), SiteServerOptions::default(), "127.0.0.1", port)
            .err()
            .unwrap();
        assert_eq!(e.code, E_SERVER);
        assert!(e.detail.contains("already in use"), "{}", e.detail);
        assert_eq!(format_url("0.0.0.0", 8080), "http://127.0.0.1:8080/");
        assert_eq!(format_url("::1", 1), "http://[::1]:1/");
    }

    // ---- 404.html, clean URLs, _redirects, _headers (test/server.test.ts)

    fn rules_site() -> Tree {
        let redirects = [
            "# comments and blank lines are skipped",
            "",
            "/old /new 301",
            "/temp /new 302",
            "/blog/* https://blog.example/:splat",
            "/app/* /app/index.html 200",
            "/gone /404.html 404",
            "/about /elsewhere 301",
            "/docs /forced 308!",
            "/users/:id /u/:id 301",
            "/x /y 301 Country=nz",
            "/bad /bad\u{1} 301",
        ]
        .join("\n");
        let headers = [
            "/assets/*",
            "  Cache-Control: public, max-age=60",
            "  Content-Length: 1",
            "/*",
            "  X-Frame-Options: DENY",
            "  X-Bad: a\u{1}b",
            "  Cache-Control: immutable",
            "https://other/*",
            "  X-Other: 1",
        ]
        .join("\n");
        let files: Vec<(&str, String)> = vec![
            ("/index.html", "home".into()),
            ("/404.html", "custom 404".into()),
            ("/about.html", "about page".into()),
            ("/docs/index.html", "docs".into()),
            ("/new.html", "new".into()),
            ("/app/index.html", "app shell".into()),
            ("/assets/a.css", "a{}".into()),
            ("/_redirects", redirects),
            ("/_headers", headers),
        ];
        Tree::from_files(
            files
                .into_iter()
                .map(|(p, c)| (p.to_string(), make_file(c.into_bytes(), "t", 0o644))),
        )
        .unwrap()
    }

    fn at(tree: &Tree, url: &str) -> Response {
        handle_request(
            tree,
            &SiteServerOptions::default(),
            "GET",
            url,
            &HashMap::new(),
        )
    }

    fn body(r: &Response) -> &str {
        std::str::from_utf8(&r.body).unwrap()
    }

    #[test]
    fn not_found_page_is_404_html() {
        let t = rules_site();
        let r = at(&t, "/nope");
        assert_eq!((r.status, body(&r)), (404, "custom 404"));
        assert_eq!(r.header("content-type"), Some("text/html; charset=utf-8"));
        assert_eq!(r.header("etag"), None);
        let plain = Tree::from_files([(
            "/index.html".to_string(),
            make_file(b"x".to_vec(), "t", 0o644),
        )])
        .unwrap();
        assert!(body(&at(&plain, "/nope")).contains("404 Not Found"));
    }

    #[test]
    fn clean_urls_and_directory_redirects() {
        let t = rules_site();
        let r = at(&t, "/about");
        assert_eq!((r.status, body(&r)), (200, "about page"));
        assert_eq!(r.header("content-type"), Some("text/html; charset=utf-8"));
        assert_eq!(body(&at(&t, "/about.html")), "about page");
        assert_eq!(
            at(&t, "/about/").header("location"),
            Some("/elsewhere"),
            "no file at /about/, so the rule applies"
        );
        assert_eq!(
            at(&t, "/docs?q=1").status,
            308,
            "a forced rule wins over the directory"
        );
        let d = Tree::from_files([(
            "/docs/index.html".to_string(),
            make_file(b"docs".to_vec(), "t", 0o644),
        )])
        .unwrap();
        let r = at(&d, "/docs");
        assert_eq!((r.status, r.header("location")), (301, Some("/docs/")));
        // johnhenry/sitefile#188: `/about/` with only `/about.html` redirects to the clean URL.
        let c = Tree::from_files(
            [
                ("/about.html", "about page"),
                ("/a b.html", "space"),
                ("/x/index.html", "x"),
                ("/x.html", "x file"),
            ]
            .map(|(p, c)| (p.to_string(), make_file(c.as_bytes().to_vec(), "t", 0o644))),
        )
        .unwrap();
        let spa = SiteServerOptions {
            spa: true,
            ..Default::default()
        };
        let get = |u: &str| handle_request(&c, &spa, "GET", u, &HashMap::new());
        let r = get("/about/?q=1");
        assert_eq!((r.status, r.header("location")), (301, Some("/about?q=1")));
        assert!(r.body.is_empty());
        assert_eq!(get("/a%20b/").header("location"), Some("/a%20b"));
        assert_eq!(body(&get("/about")), "about page");
        assert_eq!(body(&get("/about.html")), "about page");
        assert_eq!(body(&get("/x/")), "x");
        assert_eq!(body(&get("/x")), "x file");
        assert_eq!(get("/about.html/").status, 404);
    }

    #[test]
    fn redirects_file_rules() {
        let t = rules_site();
        let r = at(&t, "/old?a=1");
        assert_eq!((r.status, r.header("location")), (301, Some("/new?a=1")));
        assert_eq!(
            at(&t, "/old/").header("location"),
            Some("/new"),
            "a trailing slash matches too"
        );
        assert_eq!(at(&t, "/temp").status, 302);
        let r = at(&t, "/blog/2024/a%20b");
        assert_eq!(
            (r.status, r.header("location")),
            (301, Some("https://blog.example/2024/a%20b"))
        );
        assert_eq!(
            at(&t, "/blog").header("location"),
            Some("https://blog.example/")
        );
        let r = at(&t, "/app/settings/profile");
        assert_eq!((r.status, body(&r)), (200, "app shell"));
        let r = at(&t, "/gone");
        assert_eq!((r.status, body(&r)), (404, "custom 404"));
        assert_eq!(
            body(&at(&t, "/about")),
            "about page",
            "a file shadows a rule without !"
        );
        assert_eq!(
            at(&t, "/users/a%20b").header("location"),
            Some("/u/a%20b"),
            "a placeholder matches one segment"
        );
        for path in ["/users/1/2", "/x", "/bad", "/_redirects", "/_headers"] {
            assert_eq!(at(&t, path).status, 404, "{path}");
        }
        assert_eq!(reason(308), "Permanent Redirect");
    }

    // johnhenry/sitefile#201 (test/server.test.ts)
    #[test]
    fn dev_404_near_misses_and_log_notes() {
        let t = Tree::from_files(
            [
                ("/index.html", "home"),
                ("/About.html", "about"),
                ("/app/index.html", "app"),
                ("/sub/404.html", "sub 404"),
                ("/a.html", "a"),
                (
                    "/_redirects",
                    "/promo /sale 302 Country=nz\n/item id=:id /items/:id\n",
                ),
            ]
            .map(|(p, c)| (p.to_string(), make_file(c.as_bytes().to_vec(), "t", 0o644))),
        )
        .unwrap();
        let opts = SiteServerOptions {
            spa: true,
            dev_not_found: true,
            ..Default::default()
        };
        let get = |u: &str| handle_request(&t, &opts, "GET", u, &HashMap::new());
        assert!(body(&get("/about"))
            .contains("<li><a href=\"/About.html\">/About.html</a>: the letter case differs"));
        assert!(body(&get("/promo"))
            .contains("<code>_redirects:1</code>: matches the path but not its conditions"));
        assert!(body(&get("/item")).contains("matches the path but not its query parameters"));
        assert_eq!(body(&get("/zzz")), NOT_FOUND_PAGE);
        assert_eq!(
            get("/sub/x").note.as_deref(),
            Some(" \u{2192} /sub/404.html")
        );
        assert_eq!(
            get("/a").note.as_deref(),
            Some(" \u{2192} /a.html (clean URL)")
        );
        let nav: HashMap<String, String> =
            [("sec-fetch-mode".to_string(), "navigate".to_string())].into();
        assert_eq!(
            handle_request(&t, &opts, "GET", "/app/route", &nav)
                .note
                .as_deref(),
            Some(" \u{2192} /app/index.html (spa fallback)")
        );
        assert!(!body(&at(&t, "/about")).contains("Near misses"));
    }

    // johnhenry/sitefile#192 (test/server.test.ts)
    #[test]
    fn host_profiles_and_html_handling() {
        let t = Tree::from_files(
            [
                ("/index.html", "home"),
                ("/about.html", "about"),
                ("/docs/index.html", "docs"),
                ("/_redirects", "/old /about 301\n"),
            ]
            .map(|(p, c)| (p.to_string(), make_file(c.as_bytes().to_vec(), "t", 0o644))),
        )
        .unwrap();
        let with = |profile: RoutingProfile| SiteServerOptions {
            profile: Some(profile),
            ..Default::default()
        };
        let loc = |o: &SiteServerOptions, u: &str| {
            let r = handle_request(&t, o, "GET", u, &HashMap::new());
            match r.header("location") {
                Some(l) => format!("{} {l}", r.status),
                None => r.status.to_string(),
            }
        };
        let cf = with(host_profile(Some("cloudflare"), None));
        assert_eq!(loc(&cf, "/about.html"), "307 /about");
        assert_eq!(loc(&cf, "/about/"), "307 /about");
        assert_eq!(loc(&cf, "/docs"), "307 /docs/");
        assert_eq!(loc(&cf, "/docs/index.html"), "307 /docs/");
        assert_eq!(loc(&cf, "/old"), "301 /about");
        assert_eq!(
            body(&handle_request(&t, &cf, "GET", "/nope", &HashMap::new())),
            "home"
        );
        let gh = with(host_profile(Some("github-pages"), None));
        assert_eq!(loc(&gh, "/about"), "200");
        assert_eq!(loc(&gh, "/about/"), "404");
        assert_eq!(loc(&gh, "/old"), "404");
        assert_eq!(loc(&gh, "/_redirects"), "200");
        let drop = with(host_profile(None, Some(HtmlHandling::DropSlash)));
        assert_eq!(loc(&drop, "/docs"), "200");
        assert_eq!(loc(&drop, "/docs/"), "307 /docs");
        assert_eq!(loc(&drop, "/about.html"), "307 /about");
        let v = with(host_profile(Some("vercel"), Some(HtmlHandling::ForceSlash)));
        assert_eq!(loc(&v, "/about"), "308 /about/");
        assert_eq!(loc(&v, "/about/"), "200");
    }

    // johnhenry/sitefile#196 (test/server.test.ts)
    #[test]
    fn rewrite_base_urls_in_text_responses() {
        assert_eq!(
            normalize_production_url("https://example.com/blog/?x#y").as_deref(),
            Some("https://example.com/blog")
        );
        assert_eq!(
            normalize_production_url("https://example.com").as_deref(),
            Some("https://example.com")
        );
        assert_eq!(normalize_production_url("/blog"), None);
        let r = rewrite_base_urls(
            b"https://e.x/b/a https://e.x/bc https://e.x/b https://e.x/b.x https://e.x/b?q",
            "https://e.x/b",
            "http://h:1",
        );
        assert_eq!(
            String::from_utf8(r).unwrap(),
            "http://h:1/a https://e.x/bc http://h:1 https://e.x/b.x http://h:1?q"
        );
        assert!(is_safe_host("localhost:8000") && is_safe_host("[::1]:80"));
        assert!(!is_safe_host("evil\"><script>") && !is_safe_host("a:b"));
        let t = Tree::from_files(
            [
                ("/index.html", "<a href=\"https://e.x/b/about\">x</a>"),
                ("/a.css", "url(https://e.x/b/i.png)"),
                ("/t.txt", "https://e.x/b/"),
            ]
            .map(|(p, c)| (p.to_string(), make_file(c.as_bytes().to_vec(), "t", 0o644))),
        )
        .unwrap();
        let opts = SiteServerOptions {
            rewrite_base: Some(Arc::new(|| Some("https://e.x/b".to_string()))),
            ..Default::default()
        };
        let get = |u: &str, host: &str| {
            let h: HashMap<String, String> = [("host".to_string(), host.to_string())].into();
            handle_request(&t, &opts, "GET", u, &h)
        };
        let r = get("/", "h:1");
        assert_eq!(body(&r), "<a href=\"http://h:1/about\">x</a>");
        assert!(r.header("etag").unwrap().ends_with("-rebased\""));
        assert_eq!(body(&get("/a.css", "h:1")), "url(http://h:1/i.png)");
        assert_eq!(body(&get("/t.txt", "h:1")), "https://e.x/b/");
        assert_eq!(
            body(&get("/", "evil\"><script>")),
            "<a href=\"https://e.x/b/about\">x</a>"
        );
    }

    // johnhenry/sitefile#195 (test/server.test.ts)
    #[test]
    fn base_path_mount() {
        assert_eq!(normalize_base("repo").as_deref(), Some("/repo/"));
        assert_eq!(normalize_base("/a b//c/").as_deref(), Some("/a%20b/c/"));
        assert_eq!(
            normalize_base("https://user.github.io/repo/?x").as_deref(),
            Some("/repo/")
        );
        assert_eq!(normalize_base("https://example.com").as_deref(), Some("/"));
        assert_eq!(normalize_base("/../x"), None);
        let t = Tree::from_files(
            [
                ("/index.html", "home"),
                ("/docs/index.html", "docs"),
                ("/about.html", "about"),
                ("/404.html", "site 404"),
                ("/_redirects", "/old /about 301\n/ext https://e.x/ 302\n"),
            ]
            .map(|(p, c)| (p.to_string(), make_file(c.as_bytes().to_vec(), "t", 0o644))),
        )
        .unwrap();
        let opts = SiteServerOptions {
            base: Some(Arc::new(|| Some("/repo/".to_string()))),
            ..Default::default()
        };
        let get = |u: &str| handle_request(&t, &opts, "GET", u, &HashMap::new());
        let r = get("/?q=1");
        assert_eq!((r.status, r.header("location")), (302, Some("/repo/?q=1")));
        let r = get("/repo");
        assert_eq!((r.status, r.header("location")), (301, Some("/repo/")));
        assert_eq!(body(&get("/repo/")), "home");
        assert_eq!(body(&get("/repo/about")), "about");
        assert_eq!(get("/repo/docs").header("location"), Some("/repo/docs/"));
        assert_eq!(get("/repo/about/").header("location"), Some("/repo/about"));
        assert_eq!(get("/repo/old").header("location"), Some("/repo/about"));
        assert_eq!(get("/repo/ext").header("location"), Some("https://e.x/"));
        let r = get("/repo/missing");
        assert_eq!((r.status, body(&r)), (404, "site 404"));
        let r = get("/about");
        assert_eq!(r.status, 404);
        assert!(body(&r).contains("404 Not Found"));
        assert_eq!(get("/repository/").status, 404);
    }

    // johnhenry/sitefile#193 (the same site as test/server.test.ts)
    #[test]
    fn redirects_placeholders_queries_conditions_and_warnings() {
        let redirects = [
            "/blog/:year/:slug /posts/:year/:slug 301",
            "/store id=:id /items/:id 302",
            "/search q=cats /cats 302",
            "/old-store id=:id /new?item=:id 301",
            "/lang / 302 Language=es,pt-BR",
            "/ab /b-variant 302 Cookie=ab_test",
            "/geo /nz 302! Country=nz,au",
            "/removed /gone.html 410",
            "/legal /gone.html 451",
            "/files/* /f/:splat/:nope 301",
            "/a/*/b /c",
            "/x /y 999",
            "/admin /secret 200! Role=admin",
            "/q bad=%zz /y",
            "/z /y 301 Planet=mars",
        ]
        .join("\n");
        let headers =
            "  X-Orphan: 1\n/*\n  ! X-Detach\n  Content-Length: 1\n  Bad Name: x\nnot-a-path\n";
        let files: Vec<(&str, String)> = vec![
            ("/index.html", "home".into()),
            ("/gone.html", "gone".into()),
            ("/es/index.html", "hola".into()),
            ("/docs/404.html", "docs 404".into()),
            ("/docs/a/index.html", "a".into()),
            ("/_redirects", redirects),
            ("/_headers", headers.into()),
        ];
        let t = Tree::from_files(
            files
                .into_iter()
                .map(|(p, c)| (p.to_string(), make_file(c.into_bytes(), "t", 0o644))),
        )
        .unwrap();
        assert_eq!(
            site_file_warnings(&t, None),
            [
                "_redirects:11: ignored: '*' is only supported as the last segment of the source",
                "_redirects:12: ignored: unsupported status (supported: 200, 301, 302, 303, 307, 308, 404, 410, 451)",
                "_redirects:13: ignored: Role= conditions need Netlify Identity and are not supported",
                "_redirects:14: ignored: bad query parameter (expected name=value or name=:placeholder)",
                "_redirects:15: ignored: unsupported condition (supported: Language=, Country=, Cookie=)",
                "_headers:1: ignored: a header line without a path line above it",
                "_headers:3: ignored: '! Name' detach lines are not supported",
                "_headers:4: ignored: the server sets this header itself",
                "_headers:5: ignored: invalid header name",
                "_headers:6: ignored: a path pattern must start with '/' (indent header lines)",
            ]
        );
        let opts = SiteServerOptions {
            country: Some("NZ".into()),
            ..Default::default()
        };
        let get = |u: &str, h: &[(&str, &str)]| {
            let h: HashMap<String, String> = h
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect();
            handle_request(&t, &opts, "GET", u, &h)
        };
        let loc = |u: &str| get(u, &[]).header("location").map(str::to_string);
        let r = get("/blog/2024/hello", &[]);
        assert_eq!(r.header("location"), Some("/posts/2024/hello"));
        assert_eq!(
            r.note.as_deref(),
            Some(" \u{2192} /posts/2024/hello (_redirects:1)")
        );
        assert_eq!(loc("/store?id=7&x=1").as_deref(), Some("/items/7"));
        assert_eq!(get("/store", &[]).status, 404);
        assert_eq!(get("/store", &[]).note, None);
        assert_eq!(loc("/search?q=cats").as_deref(), Some("/cats"));
        assert_eq!(get("/search?q=dogs", &[]).status, 404);
        assert_eq!(
            loc("/old-store?id=a%20b").as_deref(),
            Some("/new?item=a%20b")
        );
        let al = |v: &str| get("/lang", &[("accept-language", v)]).status;
        assert_eq!(al("fr;q=1, es-MX;q=0.8"), 302);
        assert_eq!(al("pt-br"), 302);
        assert_eq!(al("es;q=0, pt"), 404);
        assert_eq!(get("/ab", &[("cookie", "x=1; ab_test=b")]).status, 302);
        assert_eq!(get("/ab", &[("cookie", "ab_test_2=1")]).status, 404);
        assert_eq!(loc("/geo").as_deref(), Some("/nz"));
        let r = get("/removed", &[]);
        assert_eq!((r.status, body(&r)), (410, "gone"));
        assert_eq!(
            r.note.as_deref(),
            Some(" \u{2192} /gone.html (_redirects:8)")
        );
        assert_eq!(get("/legal", &[]).status, 451);
        assert_eq!(loc("/files/a/b%20c").as_deref(), Some("/f/a/b%20c/:nope"));
        let r = get("/docs/a/missing", &[]);
        assert_eq!((r.status, body(&r)), (404, "docs 404"));
        assert_eq!(body(&get("/docs/missing/", &[])), "docs 404");
        assert!(body(&get("/elsewhere", &[])).contains("404 Not Found"));
        assert_eq!(at(&t, "/geo").status, 404, "Country= needs --country");
    }

    #[test]
    fn headers_file_rules() {
        let t = rules_site();
        let r = at(&t, "/assets/a.css");
        assert_eq!(r.status, 200);
        assert_eq!(
            r.header("cache-control"),
            Some("public, max-age=60, immutable")
        );
        assert_eq!(r.header("x-frame-options"), Some("DENY"));
        assert_eq!(r.header("content-length"), Some("3"));
        assert_eq!((r.header("x-bad"), r.header("x-other")), (None, None));
        assert_eq!(
            r.headers
                .iter()
                .filter(|(k, _)| k == "cache-control")
                .count(),
            1
        );
        assert_eq!(at(&t, "/").header("cache-control"), Some("immutable"));
        assert_eq!(
            at(&t, "/nope").header("x-frame-options"),
            Some("DENY"),
            "the 404 page gets headers too"
        );
        assert_eq!(
            at(&t, "/old").header("x-frame-options"),
            None,
            "redirects do not"
        );
        let etag = r.header("etag").unwrap().to_string();
        let h: HashMap<String, String> =
            [("if-none-match".to_string(), etag)].into_iter().collect();
        let r = handle_request(
            &t,
            &SiteServerOptions::default(),
            "GET",
            "/assets/a.css",
            &h,
        );
        assert_eq!(
            (r.status, r.header("cache-control")),
            (304, Some("public, max-age=60, immutable"))
        );
    }

    #[test]
    fn rule_parsers_and_glob() {
        assert!(
            glob_match("/*.css", "/a/b.css")
                && glob_match("/*", "/")
                && glob_match("/a*b*c", "/aXbYc")
        );
        assert!(!glob_match("/*.css", "/a.js") && !glob_match("/a", "/ab"));
        let r = parse_redirect_rules("/a /b\n/c/* /d/:splat 302!\n/e\n/f /g 418\n/h ftp://x\n");
        assert_eq!(r.len(), 2);
        assert_eq!(
            (r[1].from.as_str(), r[1].splat, r[1].status, r[1].force),
            ("/c", true, 302, true)
        );
        let h = parse_header_rules("  X-Orphan: 1\n/a\r\n  X-A: 1\r\n  bad name: 2\n");
        assert_eq!(
            h,
            vec![ServeHeaders {
                pattern: "/a".into(),
                headers: vec![("x-a".into(), "1".into())]
            }]
        );
    }

    #[test]
    fn inject_reload_script_before_last_body() {
        let inj = |s: &str| String::from_utf8(inject_reload_script(s.as_bytes())).unwrap();
        assert_eq!(
            inj("<p>a</p></BODY></html>"),
            format!("<p>a</p>{RELOAD_SCRIPT}</BODY></html>")
        );
        assert_eq!(
            inj("<body></body><!-- </body> --></body>"),
            format!("<body></body><!-- </body> -->{RELOAD_SCRIPT}</body>")
        );
        assert_eq!(inj("<h1>x</h1>"), format!("<h1>x</h1>{RELOAD_SCRIPT}"));
        assert_eq!(inj(""), RELOAD_SCRIPT);
        assert_eq!(
            RELOAD_SCRIPT,
            format!("<script src=\"{RELOAD_SCRIPT_PATH}\"></script>")
        );
    }

    fn headers(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    /// What a browser sends for a page navigation (only those get the reload script).
    fn nav() -> HashMap<String, String> {
        headers(&[
            ("sec-fetch-mode", "navigate"),
            ("sec-fetch-dest", "document"),
        ])
    }

    #[test]
    fn reload_client_is_the_typescript_literal() {
        let js = reload_client();
        assert!(js.starts_with("(function (options) {"), "{js}");
        assert!(js.ends_with("})"), "{js}");
        assert!(!js.contains('`'));
        assert_eq!(
            client_script(&LiveReloadOptions::default()),
            format!("{js}({{\"resetServiceWorkers\":true,\"cssInject\":true,\"console\":false,\"overlay\":true,\"navigateToChanged\":false,\"reload\":\"morph\"}});\n")
        );
        let keep = LiveReload::with_options(&LiveReloadOptions {
            reset_service_workers: false,
            css_inject: false,
            console: true,
            overlay: false,
            navigate_to_changed: true,
            morph: false,
            sync: None,
        });
        assert_eq!(
            keep.script(),
            format!(
                "{js}({{\"resetServiceWorkers\":false,\"cssInject\":false,\"console\":true,\"overlay\":false,\"navigateToChanged\":true,\"reload\":\"full\"}});\n"
            )
        );
        assert!(js.contains("attachShadow"));
        assert!(js.contains("getRegistrations()") && js.contains("caches.delete(k)"));
    }

    #[test]
    fn reload_event_for_nothing_css_or_reload() {
        let t = |files: &[(&str, &str)]| {
            Tree::from_files(
                files
                    .iter()
                    .map(|(p, c)| (p.to_string(), make_file(c.as_bytes().to_vec(), "t", 0o644))),
            )
            .unwrap()
        };
        let a = t(&[("/index.html", "i"), ("/a.css", "a"), ("/z/b.css", "b")]);
        let e = |next: &Tree, css: bool| reload_event_for(&a, next, css, false);
        assert_eq!(
            e(
                &t(&[("/index.html", "i"), ("/a.css", "a"), ("/z/b.css", "b")]),
                true
            ),
            None
        );
        assert_eq!(
            e(
                &t(&[("/index.html", "i"), ("/a.css", "A"), ("/z/b.css", "B")]),
                true
            )
            .as_deref(),
            Some("{\"type\":\"css\",\"paths\":[\"/a.css\",\"/z/b.css\"]}")
        );
        let reload = Some(RELOAD_EVENT);
        assert_eq!(
            e(
                &t(&[("/index.html", "i"), ("/a.css", "A"), ("/z/b.css", "b")]),
                false
            )
            .as_deref(),
            reload
        );
        assert_eq!(
            e(
                &t(&[("/index.html", "I"), ("/a.css", "A"), ("/z/b.css", "b")]),
                true
            )
            .as_deref(),
            reload
        );
        assert_eq!(
            e(
                &t(&[
                    ("/index.html", "i"),
                    ("/a.css", "a"),
                    ("/z/b.css", "b"),
                    ("/c.css", "c")
                ]),
                true
            )
            .as_deref(),
            reload
        );
        assert_eq!(
            e(&t(&[("/index.html", "i"), ("/a.css", "a")]), true).as_deref(),
            reload
        );
        assert_eq!(RELOAD_EVENT, "{\"type\":\"reload\"}");
    }

    #[test]
    fn console_lines_levels_cleaning_location_stack() {
        let l = |b: &str, all: bool| console_lines(b, all);
        assert_eq!(
            l("{\"level\":\"error\",\"message\":\"Uncaught TypeError: x\\nis undefined\",\"url\":\"http://h/app.js\",\"line\":3,\"col\":5}", false),
            Some(vec!["browser error: Uncaught TypeError: x is undefined (http://h/app.js:3:5)".to_string()])
        );
        assert_eq!(
            l(
                "{\"level\":\"warn\",\"message\":\"w\",\"url\":\"http://h/\",\"line\":2}",
                false
            ),
            Some(vec!["browser warn: w (http://h/:2)".to_string()])
        );
        assert_eq!(
            l(
                "{\"level\":\"warn\",\"message\":\"w\",\"url\":\"http://h/\",\"col\":2}",
                false
            ),
            Some(vec!["browser warn: w (http://h/)".to_string()])
        );
        assert_eq!(
            l(
                "{\"level\":\"error\",\"message\":\"m\",\"line\":1.5,\"url\":\"u\"}",
                false
            ),
            Some(vec!["browser error: m (u)".to_string()])
        );
        assert_eq!(
            l("{\"level\":\"log\",\"message\":\"hi\"}", false),
            Some(vec![])
        );
        assert_eq!(
            l("{\"level\":\"info\",\"message\":\"hi\"}", true),
            Some(vec!["browser info: hi".to_string()])
        );
        assert_eq!(
            l("{\"level\":\"error\",\"message\":\"E: m\",\"stack\":\"E: m\\n    at f (a.js:1:2)\\n\\n    at g (b.js:3:4)\"}", false),
            Some(vec![
                "browser error: E: m".to_string(),
                "    at f (a.js:1:2)".to_string(),
                "    at g (b.js:3:4)".to_string()
            ])
        );
        let long =
            serde_json::json!({"level": "error", "message": "\u{1F600}".repeat(1200)}).to_string();
        assert_eq!(
            l(&long, false).unwrap()[0],
            format!("browser error: {}...", "\u{1F600}".repeat(1000))
        );
        let stack: Vec<String> = (0..9).map(|i| format!("at f{i}")).collect();
        let frames =
            serde_json::json!({"level": "error", "message": "m", "stack": stack.join("\n")})
                .to_string();
        assert_eq!(l(&frames, false).unwrap().len(), 6);
        for bad in [
            "",
            "x",
            "[]",
            "null",
            "{\"level\":\"debug\",\"message\":\"m\"}",
            "{\"message\":\"m\"}",
        ] {
            assert_eq!(l(bad, true), None, "{bad}");
        }
    }

    #[test]
    fn sync_reports_stream_ids_operator_and_log_lines() {
        let o = |sync| {
            client_script(&LiveReloadOptions {
                sync,
                ..Default::default()
            })
        };
        assert!(o(Some(SyncMode::Nav)).ends_with("\"reload\":\"morph\",\"sync\":\"nav\"});\n"));
        assert!(o(Some(SyncMode::Scroll)).ends_with(",\"sync\":\"scroll\"});\n"));
        assert!(o(None).ends_with("\"reload\":\"morph\"});\n"));
        let id = "0123456789abcdef";
        assert_eq!(
            parse_client_report(&format!(
                r#"{{"id":"{id}","url":"/docs/#a","title":" Docs\n  page ","nav":true}}"#
            )),
            Some(ClientReport {
                id: id.into(),
                url: "/docs/#a".into(),
                title: "Docs   page".into(),
                nav: true,
                scroll: None
            })
        );
        assert_eq!(
            parse_client_report(&format!(
                r#"{{"id":"{id}","url":"/","scroll":[0,10000.0]}}"#
            ))
            .and_then(|r| r.scroll),
            Some((0, 10000))
        );
        for bad in [
            String::new(),
            "x".into(),
            "[]".into(),
            r#"{"url":"/"}"#.into(),
            r#"{"id":"0123456789ABCDEF","url":"/"}"#.into(),
            format!(r#"{{"id":"{id}"}}"#),
            format!(r#"{{"id":"{id}","url":"//evil.example/"}}"#),
            format!(r#"{{"id":"{id}","url":"https://x/"}}"#),
            format!(r#"{{"id":"{id}","url":"/a b"}}"#),
            format!(r#"{{"id":"{id}","url":"/{}"}}"#, "a".repeat(2048)),
            format!(r#"{{"id":"{id}","url":"/","nav":1}}"#),
            format!(r#"{{"id":"{id}","url":"/","title":5}}"#),
            format!(r#"{{"id":"{id}","url":"/","scroll":[1]}}"#),
            format!(r#"{{"id":"{id}","url":"/","scroll":[0.5,1]}}"#),
            format!(r#"{{"id":"{id}","url":"/","scroll":[0,10001]}}"#),
        ] {
            assert_eq!(parse_client_report(&bad), None, "{bad}");
        }
        assert_eq!(stream_client_id(&format!("?client={id}")), Some(id.into()));
        assert_eq!(
            stream_client_id(&format!("?x=1&client={id}&client=fedcba9876543210")),
            Some(id.into())
        );
        assert_eq!(stream_client_id("?client=nothex"), None);
        assert_eq!(stream_client_id(""), None);
        assert!(is_operator_request("127.0.0.1", &headers(&[])));
        assert!(is_operator_request(
            "::ffff:127.0.0.1",
            &headers(&[("user-agent", "curl")])
        ));
        assert!(!is_operator_request("192.168.1.2", &headers(&[])));
        assert!(!is_operator_request(
            "127.0.0.1",
            &headers(&[("origin", "http://127.0.0.1:1")])
        ));
        assert!(!is_operator_request(
            "127.0.0.1",
            &headers(&[("sec-fetch-mode", "navigate")])
        ));
        let ts = "2026-01-02T03:04:05.006Z";
        assert_eq!(
            client_log_line(
                false,
                ts,
                "navigate",
                id,
                "/a/",
                "A \"page\"",
                "127.0.0.1",
                "Mac"
            ),
            format!("client navigate {id} /a/ 127.0.0.1 Mac")
        );
        assert_eq!(
            client_log_line(
                true,
                ts,
                "navigate",
                id,
                "/a/",
                "A \"page\"",
                "127.0.0.1",
                "Mac"
            ),
            format!(
                r#"{{"type":"client","ts":"{ts}","event":"navigate","id":"{id}","url":"/a/","title":"A \"page\"","remote":"127.0.0.1","device":"Mac"}}"#
            )
        );
        assert_eq!(
            client_log_line(true, ts, "connect", id, "/", "", "::1", "other"),
            format!(
                r#"{{"type":"client","ts":"{ts}","event":"connect","id":"{id}","url":"/","remote":"::1","device":"other"}}"#
            )
        );
    }

    #[test]
    fn sync_report_tracks_pages_broadcasts_and_rate_limits() {
        let live = LiveReload::with_options(&LiveReloadOptions {
            sync: Some(SyncMode::Scroll),
            ..Default::default()
        });
        let (a, b) = ("aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb");
        let report = |id: &str, url: &str, nav: bool, scroll: Option<(u32, u32)>| ClientReport {
            id: id.into(),
            url: url.into(),
            title: String::new(),
            nav,
            scroll,
        };
        let now = Instant::now();
        assert_eq!(live.report(&report(a, "/", false, None), now, false).0, 404);
        assert!(live.track(a, "127.0.0.1", "Mac"));
        assert!(live.track(b, "127.0.0.1", "other"));
        assert_eq!(
            live.report(&report(a, "/", false, None), now, false),
            (204, Some(format!("client connect {a} / 127.0.0.1 Mac")))
        );
        assert_eq!(
            live.report(&report(a, "/", false, None), now, false),
            (204, None)
        );
        assert_eq!(
            live.report(&report(a, "/x/", true, None), now, false),
            (204, Some(format!("client navigate {a} /x/ 127.0.0.1 Mac")))
        );
        live.report(&report(b, "/x/", false, Some((0, 5000))), now, false);
        let e = live.events.lock().unwrap();
        let sent: Vec<(String, Option<String>)> = e
            .recent
            .iter()
            .map(|(_, ev, skip)| (ev.clone(), skip.clone()))
            .collect();
        drop(e);
        assert_eq!(
            sent,
            vec![
                (r#"{"type":"navigate","url":"/x/"}"#.into(), Some(a.into())),
                (
                    r#"{"type":"scroll","url":"/x/","x":0,"y":5000}"#.into(),
                    Some(b.into())
                ),
            ]
        );
        let json = live.clients_json();
        assert!(json.starts_with(&format!(
            r#"{{"clients":[{{"id":"{a}","url":"/x/","title":"","remote":"127.0.0.1","device":"Mac","since":""#
        )));
        live.untrack(a);
        assert!(
            !live.clients_json().contains(a),
            "a page that left is not listed"
        );
        assert_eq!(live.report(&report(a, "/", false, None), now, false).0, 404);
        let mut limited = 0;
        for _ in 0..CLIENT_REPORT_LIMIT + 5 {
            if live.report(&report(b, "/x/", false, None), now, false).0 == 429 {
                limited += 1;
            }
        }
        assert!(limited >= 5);
        let off = LiveReload::new();
        assert!(off.sync().is_none());
    }

    #[test]
    fn is_same_origin_post_rules() {
        let o = |p: &[(&str, &str)]| is_same_origin_post(&headers(p));
        assert!(o(&[
            ("host", "127.0.0.1:8080"),
            ("origin", "http://127.0.0.1:8080")
        ]));
        assert!(o(&[
            ("host", "x.example"),
            ("origin", "https://x.example"),
            ("sec-fetch-site", "same-origin")
        ]));
        assert!(!o(&[
            ("host", "127.0.0.1:8080"),
            ("origin", "http://evil.example")
        ]));
        assert!(!o(&[("host", "127.0.0.1:8080")]));
        assert!(!o(&[
            ("host", "127.0.0.1:8080"),
            ("origin", "http://127.0.0.1:8080"),
            ("sec-fetch-site", "cross-site")
        ]));
        assert!(!o(&[("host", "127.0.0.1:8080"), ("origin", "null")]));
    }

    #[test]
    fn console_endpoint_over_a_socket() {
        let log = Arc::new(Mutex::new(Vec::<String>::new()));
        let l2 = log.clone();
        let opts = SiteServerOptions {
            live_reload: Some(LiveReload::new()),
            log: Some(Arc::new(move |m: &str| {
                l2.lock().unwrap().push(m.to_string())
            })),
            ..Default::default()
        };
        let srv = listen(site(), opts, "127.0.0.1", 0).unwrap();
        let plain = listen(site(), SiteServerOptions::default(), "127.0.0.1", 0).unwrap();
        let post = |port: u16, body: &str, origin: Option<&str>| -> u16 {
            let mut c = TcpStream::connect(("127.0.0.1", port)).unwrap();
            let host = format!("127.0.0.1:{port}");
            let o = origin
                .map(|o| {
                    format!(
                        "origin: {}\r\n",
                        o.replace("SELF", &format!("http://{host}"))
                    )
                })
                .unwrap_or_default();
            write!(
                c,
                "POST /__sitefile/console HTTP/1.1\r\nhost: {host}\r\n{o}content-type: text/plain\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
            let mut buf = String::new();
            let _ = c.read_to_string(&mut buf);
            buf.split(' ').nth(1).unwrap_or("0").parse().unwrap_or(0)
        };
        let me = Some("SELF");
        assert_eq!(
            post(srv.port, "{\"level\":\"error\",\"message\":\"Uncaught Error: boom\",\"url\":\"http://127.0.0.1/app.js\",\"line\":1,\"col\":7}", me),
            204
        );
        assert_eq!(
            *log.lock().unwrap(),
            vec!["browser error: Uncaught Error: boom (http://127.0.0.1/app.js:1:7)".to_string()]
        );
        assert_eq!(
            post(
                srv.port,
                "{\"level\":\"error\",\"message\":\"x\"}",
                Some("http://evil.example")
            ),
            403
        );
        assert_eq!(
            post(srv.port, "{\"level\":\"error\",\"message\":\"x\"}", None),
            403
        );
        assert_eq!(post(srv.port, "not json", me), 400);
        let big = serde_json::json!({"level": "error", "message": "x".repeat(20000)}).to_string();
        assert_eq!(post(srv.port, &big, me), 413);
        assert_eq!(get(srv.port, "/__sitefile/console").status, 405);
        assert_eq!(
            post(plain.port, "{\"level\":\"error\",\"message\":\"x\"}", me),
            405
        );
        log.lock().unwrap().clear();
        for i in 0..CONSOLE_LIMIT + 5 {
            post(
                srv.port,
                &format!("{{\"level\":\"warn\",\"message\":\"w{i}\"}}"),
                me,
            );
        }
        let got = log.lock().unwrap().clone();
        assert_eq!(got.len(), CONSOLE_LIMIT as usize);
        assert_eq!(
            got.last().unwrap(),
            "browser: more than 50 console messages in 10 s; dropping the rest"
        );
        srv.close();
        plain.close();
    }

    #[test]
    fn error_event_shape() {
        let e = SitefileError::new(
            E_SYNTAX,
            "unknown instruction \"X\"",
            Some(crate::error::SourceSpan::new("/c/Sitefile", 3, 1)),
        );
        assert_eq!(
            error_event(&e),
            "{\"type\":\"error\",\"code\":\"E_SYNTAX\",\"message\":\"unknown instruction \\\"X\\\"\",\"file\":\"/c/Sitefile\",\"line\":3,\"column\":1}"
        );
        assert_eq!(
            error_event(&SitefileError::plain(E_NOT_FOUND, "no such file")),
            "{\"type\":\"error\",\"code\":\"E_NOT_FOUND\",\"message\":\"no such file\"}"
        );
        assert_eq!(BUILDING_EVENT, "{\"type\":\"building\"}");
        assert_eq!(OK_EVENT, "{\"type\":\"ok\"}");
    }

    #[test]
    fn navigate_to_changed_names_the_one_changed_page() {
        let t = |files: &[(&str, &str)]| {
            Tree::from_files(
                files
                    .iter()
                    .map(|(p, c)| (p.to_string(), make_file(c.as_bytes().to_vec(), "t", 0o644))),
            )
            .unwrap()
        };
        let base: Vec<(&str, &str)> = vec![
            ("/index.html", "i"),
            ("/posts/a/index.html", "a"),
            ("/posts/b/index.html", "b"),
            ("/x.html", "x"),
            ("/s.css", "s"),
            ("/app.js", "1"),
        ];
        let a = t(&base);
        let with = |edits: &[(&'static str, &'static str)]| {
            let mut v = base.clone();
            for (p, c) in edits {
                match v.iter_mut().find(|(q, _)| q == p) {
                    Some(e) => e.1 = c,
                    None => v.push((p, c)),
                }
            }
            t(&v)
        };
        let e = |next: &Tree, nav: bool| reload_event_for(&a, next, true, nav);
        assert_eq!(
            e(&with(&[("/posts/a/index.html", "A")]), true).as_deref(),
            Some("{\"type\":\"reload\",\"path\":\"/posts/a/\",\"morph\":true}")
        );
        assert_eq!(
            e(&with(&[("/posts/a/index.html", "A")]), false).as_deref(),
            Some("{\"type\":\"reload\",\"morph\":true}")
        );
        assert_eq!(
            e(&with(&[("/x.html", "X"), ("/app.js", "2")]), true).as_deref(),
            Some("{\"type\":\"reload\",\"path\":\"/x.html\"}")
        );
        assert_eq!(
            e(
                &with(&[("/index.html", "I"), ("/posts/a/index.html", "A")]),
                true
            )
            .as_deref(),
            Some("{\"type\":\"reload\",\"morph\":true}")
        );
        assert_eq!(
            e(&with(&[("/app.js", "2")]), true).as_deref(),
            Some(RELOAD_EVENT)
        );
        assert_eq!(
            e(&with(&[("/s.css", "S")]), true).as_deref(),
            Some("{\"type\":\"css\",\"paths\":[\"/s.css\"]}")
        );
        assert_eq!(
            e(&with(&[("/new/index.html", "n")]), true).as_deref(),
            Some("{\"type\":\"reload\",\"path\":\"/new/\"}")
        );
        assert_eq!(page_url_for("/index.html"), "/");
        assert_eq!(page_url_for("/a b/index.html"), "/a%20b/");
        assert_eq!(page_url_for("/caf\u{e9}.html"), "/caf%C3%A9.html");
    }

    #[test]
    fn morph_marks_reloads_where_only_existing_html_changed() {
        let t = |files: &[(&str, &str)]| {
            Tree::from_files(
                files
                    .iter()
                    .map(|(p, c)| (p.to_string(), make_file(c.as_bytes().to_vec(), "t", 0o644))),
            )
            .unwrap()
        };
        let base = [
            ("/index.html", "i"),
            ("/b.html", "b"),
            ("/app.js", "1"),
            ("/s.css", "s"),
        ];
        let a = t(&base);
        let m = |edits: &[(&'static str, &'static str)]| {
            let mut v: Vec<(&str, &str)> = base.to_vec();
            for (p, c) in edits {
                match v.iter_mut().find(|(q, _)| q == p) {
                    Some(e) => e.1 = c,
                    None => v.push((p, c)),
                }
            }
            reload_event_for(&a, &t(&v), true, false)
        };
        let morph = Some("{\"type\":\"reload\",\"morph\":true}");
        assert_eq!(m(&[("/index.html", "I")]).as_deref(), morph);
        assert_eq!(
            m(&[("/index.html", "I"), ("/b.html", "B")]).as_deref(),
            morph
        );
        assert_eq!(
            m(&[("/index.html", "I"), ("/app.js", "2")]).as_deref(),
            Some(RELOAD_EVENT)
        );
        assert_eq!(
            m(&[("/index.html", "I"), ("/s.css", "S")]).as_deref(),
            Some(RELOAD_EVENT)
        );
        assert_eq!(m(&[("/c.html", "c")]).as_deref(), Some(RELOAD_EVENT));
        let removed = t(&[("/index.html", "I"), ("/app.js", "1"), ("/s.css", "s")]);
        assert_eq!(
            reload_event_for(&a, &removed, true, false).as_deref(),
            Some(RELOAD_EVENT)
        );
        let js = reload_client();
        for needle in [
            "scriptsOf(doc) !== scriptsOf(document)",
            "document.activeElement",
            "sessionStorage.setItem(scrollKey",
            "options.reload !== \"morph\"",
        ] {
            assert!(js.contains(needle), "{needle}");
        }
    }

    #[test]
    fn is_navigation_mode_then_dest_then_accept() {
        let n = |p: &[(&str, &str)]| is_navigation(&headers(p));
        assert!(n(&[("sec-fetch-mode", "navigate")]));
        assert!(!n(&[
            ("sec-fetch-mode", "cors"),
            ("sec-fetch-dest", "document"),
            ("accept", "text/html")
        ]));
        assert!(!n(&[
            ("sec-fetch-mode", "same-origin"),
            ("accept", "text/html")
        ]));
        assert!(n(&[("sec-fetch-dest", "document")]));
        assert!(n(&[("sec-fetch-dest", "iframe")]));
        assert!(!n(&[("sec-fetch-dest", "empty"), ("accept", "text/html")]));
        assert!(n(&[("accept", "Text/HTML,application/xhtml+xml")]));
        assert!(!n(&[("accept", "*/*")]));
        assert!(!n(&[]));
    }

    #[test]
    fn csp_blocks_reload_directives() {
        let c = csp_blocks_reload;
        assert_eq!(c("script-src 'self'"), None);
        assert_eq!(c("default-src 'self'"), None);
        assert_eq!(
            c("default-src 'none'; script-src 'self'"),
            Some("connect-src")
        );
        assert_eq!(
            c("default-src 'none'; script-src 'self'; connect-src 'self'"),
            None
        );
        assert_eq!(c("script-src 'nonce-abc'"), Some("script-src"));
        assert_eq!(c("script-src 'self' 'strict-dynamic'"), Some("script-src"));
        assert_eq!(
            c("script-src-elem 'none'; script-src 'self'"),
            Some("script-src")
        );
        assert_eq!(c("SCRIPT-SRC 'SELF'; script-src 'none'"), None);
        assert_eq!(c("script-src https:; connect-src *"), None);
        assert_eq!(c("img-src 'none'"), None);
        assert_eq!(
            c("script-src 'self', script-src 'none'"),
            Some("script-src")
        );
    }

    #[test]
    fn live_reload_serves_the_script_and_warns_about_a_blocking_csp() {
        let warnings = Arc::new(Mutex::new(Vec::<String>::new()));
        let w2 = warnings.clone();
        let opts = SiteServerOptions {
            live_reload: Some(LiveReload::new()),
            warn: Some(Arc::new(move |m: &str| {
                w2.lock().unwrap().push(m.to_string())
            })),
            ..Default::default()
        };
        let tree = Tree::from_files(
            [
                ("/index.html", "home"),
                ("/a.html", "a"),
                (
                    "/_headers",
                    "/*\n  Content-Security-Policy: script-src 'nonce-x'\n",
                ),
            ]
            .iter()
            .map(|(p, c)| (p.to_string(), make_file(c.as_bytes().to_vec(), "t", 0o644))),
        )
        .unwrap();
        let none = HashMap::new();
        let js = handle_request(&tree, &opts, "GET", RELOAD_SCRIPT_PATH, &none);
        assert_eq!(js.status, 200);
        assert_eq!(
            js.body,
            client_script(&LiveReloadOptions::default()).as_bytes()
        );
        assert_eq!(
            js.header("content-type"),
            Some("text/javascript; charset=utf-8")
        );
        assert_eq!(js.header("cache-control"), Some("no-cache"));
        assert_eq!(
            handle_request(
                &tree,
                &SiteServerOptions::default(),
                "GET",
                RELOAD_SCRIPT_PATH,
                &none
            )
            .status,
            404
        );
        let cors = headers(&[("sec-fetch-mode", "cors")]);
        let r = handle_request(&tree, &opts, "GET", "/", &cors);
        assert_eq!(r.body, b"home", "a fetch() of HTML is untouched");
        assert!(
            warnings.lock().unwrap().is_empty(),
            "only navigations are checked"
        );
        handle_request(&tree, &opts, "GET", "/", &nav());
        handle_request(&tree, &opts, "GET", "/a", &nav());
        assert_eq!(*warnings.lock().unwrap(), vec![
            "live reload: the Content-Security-Policy that _headers sets for /index.html does not allow scripts from 'self' (/__sitefile/reload.js), so open pages will not reload: script-src 'nonce-x'".to_string()
        ]);
    }

    #[test]
    fn live_reload_injects_html_only_and_swaps_trees() {
        let live = LiveReload::new();
        let opts = SiteServerOptions {
            live_reload: Some(live.clone()),
            ..Default::default()
        };
        let h = nav();
        let tree = site();
        let r = handle_request(&tree, &opts, "GET", "/", &h);
        assert_eq!(
            String::from_utf8(r.body.to_vec()).unwrap(),
            format!("<h1>home</h1>{RELOAD_SCRIPT}")
        );
        assert_eq!(
            r.header("content-length"),
            Some(r.body.len().to_string().as_str())
        );
        let etag = r.header("etag").unwrap().to_string();
        assert!(etag.ends_with("-live\""));
        let mut inm = nav();
        inm.insert("if-none-match".to_string(), etag);
        assert_eq!(handle_request(&tree, &opts, "GET", "/", &inm).status, 304);
        assert_eq!(
            handle_request(&tree, &opts, "GET", "/style.css", &h).body,
            b"a{}"
        );
        assert_eq!(
            handle_request(&tree, &opts, "HEAD", RELOAD_PATH, &h).header("content-type"),
            Some("text/event-stream")
        );
        let head = handle_request(&tree, &opts, "HEAD", RELOAD_PATH, &h);
        assert_eq!(
            (
                head.header("cache-control"),
                head.header("x-accel-buffering")
            ),
            (Some("no-cache, no-transform"), Some("no"))
        );
        // without --watch: no script, and the path is an ordinary (missing) file
        let plain = SiteServerOptions::default();
        assert_eq!(
            handle_request(&tree, &plain, "GET", "/", &h).body,
            b"<h1>home</h1>"
        );
        assert_eq!(
            handle_request(&tree, &plain, "GET", RELOAD_PATH, &h).status,
            404
        );

        // over a socket: the stream gets `data: reload`, and a swapped tree is served
        let shared: SharedTree = Arc::new(RwLock::new(tree));
        let srv = listen_shared(shared.clone(), opts, "127.0.0.1", 0).unwrap();
        let mut c = TcpStream::connect(("127.0.0.1", srv.port)).unwrap();
        c.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        c.write_all(format!("GET {RELOAD_PATH} HTTP/1.1\r\nhost: x\r\n\r\n").as_bytes())
            .unwrap();
        let mut got = String::new();
        let read_until = |c: &mut TcpStream, got: &mut String, want: &str| {
            while !got.contains(want) {
                let mut b = [0u8; 512];
                let n = c.read(&mut b).unwrap();
                assert!(n > 0);
                got.push_str(&String::from_utf8_lossy(&b[..n]));
            }
        };
        read_until(&mut c, &mut got, "retry: 1000\n\n");
        assert!(got.contains("content-type: text/event-stream"));
        assert!(
            got.contains("cache-control: no-cache, no-transform\r\n"),
            "{got}"
        );
        assert!(got.contains("x-accel-buffering: no\r\n"), "{got}");
        for _ in 0..200 {
            if live.clients() == 1 {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        *shared.write().unwrap() = Arc::new(
            Tree::from_files([(
                "/index.html".to_string(),
                make_file(b"<h1>v2</h1>".to_vec(), "t", 0o644),
            )])
            .unwrap(),
        );
        live.reload();
        read_until(&mut c, &mut got, "data: {\"type\":\"reload\"}\n\n");
        // events sent back to back all arrive, in order
        live.send("{\"type\":\"css\",\"paths\":[\"/a.css\"]}");
        live.reload();
        read_until(
            &mut c,
            &mut got,
            "data: {\"type\":\"css\",\"paths\":[\"/a.css\"]}\n\ndata: {\"type\":\"reload\"}\n\n",
        );
        assert_eq!(
            req(
                srv.port,
                "/",
                "GET",
                &[
                    ("sec-fetch-mode", "navigate"),
                    ("sec-fetch-dest", "document")
                ]
            )
            .body,
            format!("<h1>v2</h1>{RELOAD_SCRIPT}")
        );
        live.close();
        srv.close();
    }

    #[test]
    fn live_reload_stream_names_the_instance_and_reloads_pages_of_an_earlier_one() {
        let live = LiveReload::new();
        let other = LiveReload::new();
        assert_eq!(live.instance().len(), 16);
        assert!(live.instance().bytes().all(|b| b.is_ascii_hexdigit()));
        assert_ne!(
            live.instance(),
            other.instance(),
            "random per server process"
        );
        let tree = Arc::new(Tree::empty());
        let opts = SiteServerOptions {
            live_reload: Some(live.clone()),
            ..Default::default()
        };
        let srv = listen(tree, opts, "127.0.0.1", 0).unwrap();
        // the first frames of a stream opened with `Last-Event-ID` (None: without the header)
        let open = |last: Option<&str>| -> String {
            let mut c = TcpStream::connect(("127.0.0.1", srv.port)).unwrap();
            c.set_read_timeout(Some(Duration::from_millis(500)))
                .unwrap();
            let extra = last
                .map(|l| format!("last-event-id: {l}\r\n"))
                .unwrap_or_default();
            c.write_all(format!("GET {RELOAD_PATH} HTTP/1.1\r\nhost: x\r\n{extra}\r\n").as_bytes())
                .unwrap();
            let mut got = String::new();
            let mut b = [0u8; 512];
            while let Ok(n) = c.read(&mut b) {
                if n == 0 {
                    break;
                }
                got.push_str(&String::from_utf8_lossy(&b[..n]));
            }
            got.split_once("\r\n\r\n")
                .map(|x| x.1.to_string())
                .unwrap_or(got)
        };
        let fresh = format!("retry: 1000\n\nid: {}\n\n", live.instance());
        assert_eq!(open(None), fresh);
        assert_eq!(
            open(Some(live.instance())),
            fresh,
            "same instance: no reload"
        );
        assert_eq!(
            open(Some(other.instance())),
            format!("{fresh}data: {RELOAD_EVENT}\n\n"),
            "a page of an earlier instance reloads"
        );
        live.close();
        srv.close();
    }

    #[test]
    fn live_reload_injects_404_html_and_rules_follow_swapped_trees() {
        let mk =
            |files: &[(&str, &str)]| {
                Arc::new(
                    Tree::from_files(files.iter().map(|(p, c)| {
                        (p.to_string(), make_file(c.as_bytes().to_vec(), "t", 0o644))
                    }))
                    .unwrap(),
                )
            };
        let opts = SiteServerOptions {
            live_reload: Some(LiveReload::new()),
            ..Default::default()
        };
        let h = nav();
        let cache: RulesCache = Arc::new(Mutex::new(None));
        let one = mk(&[
            ("/index.html", "home"),
            ("/404.html", "<p>gone</p></body>"),
            ("/_redirects", "/a /b 302\n"),
        ]);
        let r = respond(
            &one,
            &rules_for(&cache, &one, None),
            &opts,
            "GET",
            "/missing",
            &h,
        );
        assert_eq!(r.status, 404);
        assert_eq!(
            String::from_utf8(r.body.to_vec()).unwrap(),
            format!("<p>gone</p>{RELOAD_SCRIPT}</body>")
        );
        assert_eq!(
            r.header("content-length"),
            Some(r.body.len().to_string().as_str())
        );
        assert_eq!(
            respond(&one, &rules_for(&cache, &one, None), &opts, "GET", "/a", &h)
                .header("location"),
            Some("/b")
        );
        let two = mk(&[("/index.html", "v2"), ("/_redirects", "/a /c 301\n")]);
        let r = respond(&two, &rules_for(&cache, &two, None), &opts, "GET", "/a", &h);
        assert_eq!((r.status, r.header("location")), (301, Some("/c")));
    }
    // ---- the site handler alone (respond_site), apart from the listener (#339)

    fn handler_site() -> Arc<Tree> {
        let big: Vec<u8> = (0..3_000_000u32).map(|i| (i % 251) as u8).collect();
        let files: Vec<(String, Vec<u8>)> = vec![
            ("/index.html".into(), b"<h1>home</h1>".to_vec()),
            ("/about.html".into(), b"<h1>about</h1>".to_vec()),
            ("/docs/index.html".into(), b"<h1>docs</h1>".to_vec()),
            ("/404.html".into(), b"<h1>gone</h1>".to_vec()),
            ("/v.txt".into(), b"0123456789".to_vec()),
            ("/big.bin".into(), big),
            ("/p.js".into(), vec![b'x'; 2000]),
            ("/p.js.br".into(), b"BR".to_vec()),
            ("/_redirects".into(), b"/old /new 301\n".to_vec()),
            ("/_headers".into(), b"/v.txt\n  X-Custom: yes\n".to_vec()),
        ];
        Arc::new(
            Tree::from_files(
                files
                    .into_iter()
                    .map(|(p, c)| (p, make_file(c, "t", 0o644))),
            )
            .unwrap(),
        )
    }

    #[test]
    fn the_site_handler_checks_host_only_with_an_allow_list_and_never_authenticates() {
        let t = handler_site();
        let opts = SiteServerOptions {
            allowed_hosts: Some(Vec::new()),
            auth: Some(Arc::new(crate::serve_auth::BasicAuth::new(vec![
                crate::serve_auth::AuthEntry {
                    user: "u".into(),
                    verifier: crate::serve_auth::make_verifier("pw", None, 1000),
                },
            ]))),
            ..Default::default()
        };
        let mut h = HashMap::new();
        h.insert("host".to_string(), "evil.example".to_string());
        // The listener's request path refuses both ...
        assert_eq!(handle_request(&t, &opts, "GET", "/", &h).status, 403);
        h.insert("host".to_string(), "127.0.0.1".to_string());
        assert_eq!(handle_request(&t, &opts, "GET", "/", &h).status, 401);
        // ... the site handler refuses the Host itself (it is the one that reads it), and has no authentication.
        h.insert("host".to_string(), "evil.example".to_string());
        let r = handle_site_request(&t, &opts, "GET", "/", &h);
        assert_eq!(r.status, 403);
        assert!(String::from_utf8_lossy(&r.body)
            .contains("answers requests for localhost and IP addresses only"));
        h.insert("host".to_string(), "127.0.0.1".to_string());
        let r = handle_site_request(&t, &opts, "GET", "/", &h);
        assert_eq!(
            (r.status, r.body.to_vec()),
            (200, b"<h1>home</h1>".to_vec())
        );
        // Without an allow-list the handler does not read the Host header at all.
        h.insert("host".to_string(), "evil.example".to_string());
        let open = SiteServerOptions::default();
        assert_eq!(handle_site_request(&t, &open, "GET", "/", &h).status, 200);
        assert_eq!(check_request(&opts, "GET", &h).map(|r| r.status), Some(403));
    }

    fn rewrite_site() -> Arc<Tree> {
        Arc::new(
            Tree::from_files(
                [
                    ("/index.html", "<a href=\"https://prod.test/x\">x</a>"),
                    ("/style.css", "a{background:url(https://prod.test/i.png)}"),
                ]
                .into_iter()
                .map(|(p, c)| (p.to_string(), make_file(c.as_bytes().to_vec(), "t", 0o644))),
            )
            .unwrap(),
        )
    }

    fn fixed(v: &str) -> BaseFn {
        let v = v.to_string();
        Arc::new(move || Some(v.clone()))
    }

    fn host_header(h: &str) -> HashMap<String, String> {
        HashMap::from([("host".to_string(), h.to_string())])
    }

    #[test]
    fn the_site_handler_writes_the_target_origin_and_reads_host_only_with_an_allow_list() {
        let t = rewrite_site();
        let library = SiteServerOptions {
            rewrite_base: Some(fixed("https://prod.test")),
            ..Default::default()
        };
        // no allow-list: the Host header is neither checked nor reflected; the origin is the target's
        for host in ["evil.test", "evil.test:8080", "victim.test\"><script>"] {
            let r = handle_site_request(
                &t,
                &library,
                "GET",
                "https://good.test:8443/",
                &host_header(host),
            );
            assert_eq!(
                String::from_utf8_lossy(&r.body),
                "<a href=\"https://good.test:8443/x\">x</a>",
                "{host}"
            );
        }
        // a target with no origin leaves pages as they are
        let r = handle_site_request(&t, &library, "GET", "/", &host_header("evil.test"));
        assert_eq!(
            String::from_utf8_lossy(&r.body),
            "<a href=\"https://prod.test/x\">x</a>"
        );
        // with an allow-list: checked, then written; the scheme is the target's, `http` without one
        let listed = SiteServerOptions {
            rewrite_base: Some(fixed("https://prod.test")),
            allowed_hosts: Some(vec!["good.test".into(), ".dev.test".into()]),
            ..Default::default()
        };
        let ok = handle_site_request(&t, &listed, "GET", "/", &host_header("good.test:9000"));
        assert_eq!(
            String::from_utf8_lossy(&ok.body),
            "<a href=\"http://good.test:9000/x\">x</a>"
        );
        let tls = handle_site_request(
            &t,
            &listed,
            "GET",
            "https://good.test/",
            &host_header("a.b.dev.test"),
        );
        assert_eq!(
            String::from_utf8_lossy(&tls.body),
            "<a href=\"https://a.b.dev.test/x\">x</a>"
        );
        for host in ["evil.test", "good.test.evil.test", "notdev.test"] {
            let r = handle_site_request(&t, &listed, "GET", "/", &host_header(host));
            assert_eq!(r.status, 403, "{host}");
        }
        let preflight = SiteServerOptions {
            cors: true,
            allowed_hosts: Some(vec![]),
            ..Default::default()
        };
        assert_eq!(
            handle_site_request(&t, &preflight, "OPTIONS", "/", &host_header("evil.test")).status,
            403
        );
        // the command-line server's adapter always writes the Host header, with http
        let via_adapter = handle_request(&t, &library, "GET", "/", &host_header("127.0.0.1:3000"));
        assert_eq!(
            String::from_utf8_lossy(&via_adapter.body),
            "<a href=\"http://127.0.0.1:3000/x\">x</a>"
        );
    }

    #[test]
    fn base_and_rewrite_base_are_normalized_by_the_handler_and_refused_when_they_cannot_be() {
        let t = rewrite_site();
        let get =
            |o: &SiteServerOptions, u: &str| handle_site_request(&t, o, "GET", u, &HashMap::new());
        for base in [
            "secret",
            "/secret",
            "/secret/",
            "secret/",
            "https://user.github.io/secret/",
        ] {
            let o = SiteServerOptions {
                base: Some(fixed(base)),
                hide_base: true,
                ..Default::default()
            };
            assert!(check_options(&o).is_ok(), "{base}");
            assert_eq!(get(&o, "/").status, 404, "{base}: / is hidden");
            assert_eq!(get(&o, "/style.css").status, 404, "{base}");
            assert_eq!(get(&o, "/secret/style.css").status, 200, "{base}");
            let slash = get(&o, "/secret");
            assert_eq!(
                (slash.status, slash.header("location")),
                (301, Some("/secret/")),
                "{base}"
            );
        }
        for base in ["/a/../b", "/a\\b", "/a/%2e%2e/b", "/%2F", "a\0b", "/%zz"] {
            let o = SiteServerOptions {
                base: Some(fixed(base)),
                ..Default::default()
            };
            assert!(check_options(&o).is_err(), "{base:?}");
            // used anyway, the handler answers 500 to everything, never the whole site
            assert_eq!(get(&o, "/").status, 500, "{base:?}");
            assert_eq!(get(&o, "/style.css").status, 500, "{base:?}");
        }
        for rewrite in [
            "example.com",
            "ftp://example.com/",
            "//example.com",
            "https://",
            "/blog",
        ] {
            let o = SiteServerOptions {
                rewrite_base: Some(fixed(rewrite)),
                ..Default::default()
            };
            assert!(check_options(&o).is_err(), "{rewrite}");
        }
        assert!(check_options(&SiteServerOptions {
            base: Some(fixed("")),
            rewrite_base: Some(fixed("https://example.com/blog/")),
            ..Default::default()
        })
        .is_ok());
        // listening refuses them too
        let o = SiteServerOptions {
            base: Some(fixed("/a/../b")),
            ..Default::default()
        };
        assert!(listen(t.clone(), o, "127.0.0.1", 0).is_err());
    }

    #[test]
    fn the_live_reload_endpoints_are_the_adapters_not_the_handlers() {
        let t = handler_site();
        let opts = SiteServerOptions {
            live_reload: Some(LiveReload::new()),
            ..Default::default()
        };
        let none = HashMap::new();
        for (method, path) in [
            ("GET", RELOAD_SCRIPT_PATH),
            ("HEAD", RELOAD_SCRIPT_PATH),
            ("HEAD", RELOAD_PATH),
            ("GET", RELOAD_PATH),
        ] {
            // the handler alone knows neither (as in the TypeScript handler) ...
            assert_eq!(
                handle_site_request(&t, &opts, method, path, &none).status,
                404,
                "{method} {path}"
            );
            // ... the adapter answers them
            let r = handle_request(&t, &opts, method, path, &none);
            assert_eq!(r.status, 200, "{method} {path}");
        }
        let script = handle_request(&t, &opts, "GET", RELOAD_SCRIPT_PATH, &none);
        assert_eq!(
            script.header("content-type"),
            Some("text/javascript; charset=utf-8")
        );
        assert!(!script.body.is_empty());
        // and a refusal (here a Host outside the allow-list) comes before them
        let guarded = SiteServerOptions {
            allowed_hosts: Some(vec![]),
            ..opts.clone()
        };
        let r = handle_request(
            &t,
            &guarded,
            "GET",
            RELOAD_SCRIPT_PATH,
            &host_header("evil.test"),
        );
        assert_eq!(r.status, 403);
    }

    #[test]
    fn with_no_proxy_a_proxy_rule_is_a_fixed_502_for_the_handler_and_names_the_cause_for_the_adapter(
    ) {
        let t = Arc::new(
            Tree::from_files(
                [
                    ("/index.html", "home"),
                    ("/_redirects", "/p https://169.254.169.254/latest 200\n"),
                ]
                .into_iter()
                .map(|(p, c)| (p.to_string(), make_file(c.as_bytes().to_vec(), "t", 0o644))),
            )
            .unwrap(),
        );
        let opts = SiteServerOptions::default();
        let lib = handle_site_request(&t, &opts, "GET", "/p", &HashMap::new());
        assert_eq!(lib.status, 502);
        assert_eq!(
            String::from_utf8_lossy(&lib.body),
            "502 Bad Gateway: the request could not be proxied\n"
        );
        let op = handle_request(&t, &opts, "GET", "/p", &HashMap::new());
        assert_eq!(op.status, 502);
        assert!(String::from_utf8_lossy(&op.body).starts_with("502 Bad Gateway: error["));
    }

    #[test]
    fn redact_text_drops_credentials_queries_and_control_characters() {
        let r = redact_text(
            "connect https://admin:hunter2@db.example.com/x?token=abc#f failed\nat 10.0.0.9",
        );
        assert_eq!(r, "connect https://db.example.com/x failed at 10.0.0.9");
        assert_eq!(redact_text("no url here"), "no url here");
        assert_eq!(redact_text(&"x".repeat(500)).len(), 300);
    }

    #[test]
    fn whole_files_and_byte_ranges_are_windows_onto_the_trees_bytes() {
        let t = handler_site();
        let file = t.get("/big.bin").unwrap().clone();
        let none = HashMap::new();
        let opts = SiteServerOptions::default();
        let whole = handle_site_request(&t, &opts, "GET", "/big.bin", &none);
        assert_eq!(whole.status, 200);
        let Body::Shared { bytes, start, end } = &whole.body else {
            panic!("a whole file is shared, not copied");
        };
        assert!(Arc::ptr_eq(bytes, &file.bytes));
        assert_eq!((*start, *end), (0, 3_000_000));
        let mut h = HashMap::new();
        h.insert("range".to_string(), "bytes=1000000-2999999".to_string());
        let part = handle_site_request(&t, &opts, "GET", "/big.bin", &h);
        assert_eq!(part.status, 206);
        assert_eq!(part.header("content-length"), Some("2000000"));
        assert_eq!(
            part.header("content-range"),
            Some("bytes 1000000-2999999/3000000")
        );
        let Body::Shared { bytes, start, end } = &part.body else {
            panic!("a range is shared, not copied");
        };
        assert!(Arc::ptr_eq(bytes, &file.bytes));
        assert_eq!((*start, *end), (1_000_000, 3_000_000));
        assert_eq!(&part.body[..300], &file.bytes[1_000_000..1_000_300]);
        // A precompressed sidecar is shared too; a HEAD carries no body at all.
        let mut br = HashMap::new();
        br.insert("accept-encoding".to_string(), "br".to_string());
        let r = handle_site_request(&t, &opts, "GET", "/p.js", &br);
        assert_eq!(r.header("content-encoding"), Some("br"));
        assert!(r.body.is_shared());
        let head = handle_site_request(&t, &opts, "HEAD", "/big.bin", &none);
        assert_eq!(head.header("content-length"), Some("3000000"));
        assert!(head.body.is_empty());
    }

    #[test]
    fn the_site_handler_and_the_listener_answer_the_same_bytes() {
        let t = handler_site();
        let opts = SiteServerOptions {
            spa: true,
            cors: true,
            compress: true,
            server_id: Some("same".into()),
            cache: Some(CachePreview {
                max_age: Some(60),
                ..Default::default()
            }),
            ..Default::default()
        };
        let srv = listen(t.clone(), opts.clone(), "127.0.0.1", 0).unwrap();
        let cases: Vec<(&str, &str, Vec<(&str, &str)>)> = vec![
            ("GET", "/", vec![]),
            ("GET", "/about", vec![]),
            ("GET", "/docs", vec![]),
            ("GET", "/nope", vec![]),
            ("GET", "/old", vec![]),
            ("GET", "/v.txt", vec![("range", "bytes=3-5")]),
            ("GET", "/v.txt", vec![("range", "bytes=99-")]),
            ("HEAD", "/v.txt", vec![]),
            ("GET", "/p.js", vec![("accept-encoding", "br")]),
            ("GET", "/some/route", vec![("sec-fetch-mode", "navigate")]),
            ("GET", "/%2e%2e/v.txt", vec![]),
            ("GET", "/a\\b", vec![]),
            ("GET", "http://x.test/about", vec![]),
            (
                "OPTIONS",
                "/anything",
                vec![("access-control-request-headers", "x-a")],
            ),
            ("DELETE", "/", vec![]),
        ];
        for (method, target, extra) in cases {
            let over = req(srv.port, target, method, &extra);
            let mut h = HashMap::new();
            h.insert("host".to_string(), "127.0.0.1".to_string());
            for (k, v) in &extra {
                h.insert(k.to_string(), v.to_string());
            }
            let direct = handle_site_request(&t, &opts, method, target, &h);
            let label = format!("{method} {target}");
            assert_eq!(over.status, direct.status, "{label}");
            let mut want: HashMap<String, String> = direct.headers.iter().cloned().collect();
            let mut got = over.headers.clone();
            for ignored in ["date", "connection", "keep-alive"] {
                got.remove(ignored);
                want.remove(ignored);
            }
            assert_eq!(got, want, "{label}");
            assert_eq!(over.body.as_bytes(), &direct.body[..], "{label}");
        }
        srv.close();
    }
}
