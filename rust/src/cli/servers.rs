//! `serve`, `servers`, `server stop|rm|logs|restart` and the hidden detached
//! worker (port of `src/cli/servers.ts` and `src/cli/serve-worker.ts`).
//!
//! `serve -d` re-runs this executable as `sitefile __serve-worker <id>`; the
//! worker shares the TypeScript version's state files in `$SITEFILE_HOME/servers`.

use super::args::{flag, flag_s, string, string_s, strings, OptSpec, Parsed};
use super::common::{err, js_to_number, out, pretty_json, require_args, table, usage, Command};
use crate::build_args::collect_build_args;
use crate::error::{ErrorCode::*, Result, SitefileError};
use crate::executor::{build, BuildOptions, Callback, LockfileSetting};
use crate::server::{format_url, listen_shared, LiveReload, SiteServerOptions};
use crate::servers::{
    check_site_files, is_running, load_served_site, load_served_site_cached, resolve_source,
    restart_detached, serve_detached_with, served_last_modified, DetachedServe, ServedTreeOptions,
    ServerRegistry, ServerState,
};
pub use crate::servers::{parse_publish, stop_server};
use crate::store::{now_iso, Store};
use crate::tree::Tree;
use crate::watch::{watch_loop, BuildOutcome, WatchOptions};
use serde_json::{Map, Value};
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;

// ------------------------------------------------------------ signals

const SIGINT: i32 = 2;
const SIGTERM: i32 = 15;

extern "C" {
    fn signal(signum: i32, handler: extern "C" fn(i32)) -> usize;
}

static RECEIVED: AtomicI32 = AtomicI32::new(0);

extern "C" fn on_signal(sig: i32) {
    RECEIVED.store(sig, Ordering::SeqCst);
}

/// Catch SIGINT and SIGTERM; [`received`] then returns the signal's name.
pub(crate) fn catch_signals() {
    // SAFETY: the handler only stores into an atomic, which is async-signal-safe.
    unsafe {
        signal(SIGINT, on_signal);
        signal(SIGTERM, on_signal);
    }
}

pub(crate) fn received() -> Option<&'static str> {
    match RECEIVED.load(Ordering::SeqCst) {
        SIGINT => Some("SIGINT"),
        SIGTERM => Some("SIGTERM"),
        _ => None,
    }
}

/// [`wait_for_signal`], or `None` once `deadline` passes.
fn wait_for_signal_until(deadline: Option<std::time::Instant>) -> Option<&'static str> {
    loop {
        if let Some(s) = received() {
            return Some(s);
        }
        if deadline.is_some_and(|d| std::time::Instant::now() >= d) {
            return None;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

// ------------------------------------------------------------ helpers

fn is_wildcard(h: &str) -> bool {
    h == "0.0.0.0" || h == "::"
}

/// `--spa`, `--spa-exclude` and `--spa-fallback` (which implies `--spa`): (spa, exclude, fallback).
fn spa_options(v: &Parsed) -> Result<(bool, Vec<String>, Option<String>)> {
    let exclude = v.strs("spa-exclude");
    if let Some(g) = exclude.iter().find(|g| !g.starts_with('/')) {
        return usage(format!(
            "--spa-exclude expects a path pattern starting with '/', got '{g}'"
        ));
    }
    let fallback = match v.str("spa-fallback") {
        None => None,
        Some(raw) => {
            match crate::server::safe_segments(&format!("/{}", raw.trim_start_matches('/')))
                .filter(|s| !s.is_empty())
            {
                Some(segs) => Some(format!("/{}", segs.join("/"))),
                None => {
                    return usage(format!(
                        "--spa-fallback expects a file of the site such as /200.html, got '{raw}'"
                    ))
                }
            }
        }
    };
    let spa = v.flag("spa") || fallback.is_some();
    if !spa && !exclude.is_empty() {
        return usage("--spa-exclude needs --spa");
    }
    Ok((spa, exclude, fallback))
}

/// A warning when `--spa-fallback` names a file the site does not have.
fn warn_spa_fallback(tree: &Tree, fallback: Option<&str>, warn: &dyn Fn(&str)) {
    if let Some(f) = fallback.filter(|f| !tree.is_file(f)) {
        warn(&format!(
            "--spa-fallback {f} is not a file of the site, so navigations to missing paths get 404"
        ));
    }
}

/// `--base`: the path prefix to serve under (`/repo/`), or `None` for `/`.
fn parse_base(v: Option<&str>) -> Result<Option<String>> {
    let Some(raw) = v else { return Ok(None) };
    match crate::server::normalize_base(raw) {
        None => usage(format!("--base expects a path such as /repo/, got '{raw}'")),
        Some(b) if b == "/" => Ok(None),
        Some(b) => Ok(Some(b)),
    }
}

/// The path of an EXPORT BASE that is an http(s) URL (`https://user.github.io/repo/` → `/repo/`).
pub fn export_base_path(export_base: Option<&str>) -> Option<String> {
    let b = export_base?;
    let lower = b.get(..8).unwrap_or(b).to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return None;
    }
    crate::server::normalize_base(b).filter(|p| p != "/")
}

/// `--rewrite-base <url>`: the production URL, normalized.
fn parse_rewrite_base(v: Option<&str>) -> Result<Option<String>> {
    let Some(raw) = v else { return Ok(None) };
    match crate::server::normalize_production_url(raw) {
        Some(u) => Ok(Some(u)),
        None => usage(format!(
            "--rewrite-base expects the production URL such as https://example.com/, got '{raw}'"
        )),
    }
}

/// A build's production URL (`serve --watch`): its EXPORT BASE when that is an http(s) URL, else
/// the first SITEMAP or FEED BASE (port of `productionUrl`).
pub fn production_url(plan: &crate::planner::Plan) -> Option<String> {
    if let Some(b) = plan.export_base.as_deref() {
        let lower = b.get(..8).unwrap_or(b).to_ascii_lowercase();
        if lower.starts_with("http://") || lower.starts_with("https://") {
            return crate::server::normalize_production_url(b);
        }
    }
    for st in &plan.stages {
        for op in &st.operations {
            match op {
                crate::planner::Operation::Sitemap { base, .. }
                | crate::planner::Operation::Feed { base, .. } => {
                    return crate::server::normalize_production_url(base)
                }
                _ => {}
            }
        }
    }
    None
}

/// The URL a server answers at: its origin and `--base`.
fn site_url(host: &str, port: u16, base: Option<&str>, tls: bool) -> String {
    format!(
        "{}{}",
        crate::server::with_scheme(format_url(host, port), tls),
        &base.unwrap_or("/")[1..]
    )
}

/// `--host-profile` and `--html-handling`, checked: (profile, handling).
fn profile_options(v: &Parsed) -> Result<(Option<String>, Option<String>)> {
    let p = v.str("host-profile");
    let h = v.str("html-handling");
    if let Some(p) = p.filter(|p| !crate::server::HOST_PROFILES.contains(p)) {
        return usage(format!(
            "--host-profile expects one of {}, got '{p}'",
            crate::server::HOST_PROFILES.join(", ")
        ));
    }
    if let Some(h) = h.filter(|h| crate::server::HtmlHandling::parse(h).is_none()) {
        return usage(format!(
            "--html-handling expects one of {}, got '{h}'",
            crate::server::HtmlHandling::NAMES.join(", ")
        ));
    }
    Ok((p.map(str::to_string), h.map(str::to_string)))
}

/// `--country`: an ISO 3166-1 alpha-2 code (any case).
fn parse_country(v: Option<&str>) -> Result<Option<String>> {
    match v {
        None => Ok(None),
        Some(c) if c.len() == 2 && c.bytes().all(|b| b.is_ascii_alphabetic()) => {
            Ok(Some(c.to_string()))
        }
        Some(c) => usage(format!(
            "--country expects a two-letter country code such as nz, got '{c}'"
        )),
    }
}

// ------------------------------------------------------------ serve

/// `--allowed-host` values, validated and lowercased (the server always adds localhost names and
/// IP addresses).
/// serve flags for proxying (#172); a detached server has none, so its proxy rules are all refused.
const PROXY_FLAGS: [&str; 7] = [
    "proxy",
    "allow-hosts",
    "deny-hosts",
    "allow-http",
    "allow-private-network",
    "connect-timeout",
    "read-timeout",
];

/// `--proxy /prefix=url`: a path prefix (no trailing slash, except `/`) and an http(s) URL.
pub fn parse_proxy_route(raw: &str) -> Result<(String, String)> {
    let bad = || {
        usage(format!(
            "--proxy expects /prefix=http(s)://host[/path], got '{raw}'"
        ))
    };
    let Some(eq) = raw.find('=').filter(|i| *i > 0) else {
        return bad();
    };
    let (prefix, target) = (&raw[..eq], &raw[eq + 1..]);
    let lower = target.to_ascii_lowercase();
    let after = if lower.starts_with("http://") {
        &target[7..]
    } else if lower.starts_with("https://") {
        &target[8..]
    } else {
        return bad();
    };
    let host_end = after.find(['/', '?', '#']).unwrap_or(after.len());
    let host = &after[..host_end];
    let rest = &after[host_end..];
    if !prefix.starts_with('/')
        || prefix
            .chars()
            .any(|c| c.is_whitespace() || "?#*:".contains(c))
        || host.is_empty()
        || host.chars().any(char::is_whitespace)
        || !(rest.is_empty() || rest.starts_with('/'))
        || rest.chars().any(|c| c.is_whitespace() || c == '#')
    {
        return bad();
    }
    let prefix = if prefix.len() > 1 {
        prefix.trim_end_matches('/').to_string()
    } else {
        prefix.to_string()
    };
    Ok((prefix, target.to_string()))
}

/// The proxy settings of a foreground `serve` (see the TypeScript `proxyOption`).
fn proxy_option(v: &Parsed) -> Result<crate::server::ServeProxy> {
    let routes = v
        .strs("proxy")
        .iter()
        .map(|r| parse_proxy_route(r))
        .collect::<Result<Vec<_>>>()?;
    let mut network = super::network::network_option_with(v, false)?;
    for (_, target) in &routes {
        if let Some((host, port)) = crate::resources::https::host_port(target) {
            let default = if target.to_ascii_lowercase().starts_with("https:") {
                443
            } else {
                80
            };
            let shown = if host.contains(':') {
                format!("[{host}]")
            } else {
                host.clone()
            };
            network.allow_hosts.push(if port == default {
                shown
            } else {
                format!("{shown}:{port}")
            });
        }
    }
    network.strict = true;
    let mut policy = crate::resources::types::DEFAULT_FETCH_POLICY;
    policy.allow_http = v.flag("allow-http");
    policy.allow_private_network = v.flag("allow-private-network");
    policy.network = network;
    Ok(crate::server::ServeProxy { routes, policy })
}

fn isolate_of(v: &Parsed) -> Result<Option<String>> {
    let coep = v.str("coep");
    if coep.is_some() && !v.flag("isolate") {
        return usage("--coep needs --isolate");
    }
    if let Some(c) = coep.filter(|c| *c != "require-corp" && *c != "credentialless") {
        return usage(format!(
            "--coep must be require-corp or credentialless, not '{c}'"
        ));
    }
    Ok(v.flag("isolate")
        .then(|| coep.unwrap_or("require-corp").to_string()))
}

/// `--max-age`, `--immutable`, `--max-age-html`, or `None` when none is given.
fn cache_of(v: &Parsed) -> Result<Option<crate::server::CachePreview>> {
    let secs = |flag: &str| -> Result<Option<u64>> {
        let Some(raw) = v.str(flag) else {
            return Ok(None);
        };
        match raw.parse::<u64>() {
            Ok(n)
                if (1..=10).contains(&raw.len())
                    && raw.bytes().all(|b| b.is_ascii_digit())
                    && n <= 2_147_483_647 =>
            {
                Ok(Some(n))
            }
            _ => usage(format!(
                "--{flag} must be a number of seconds (0 to 2147483647), not '{raw}'"
            )),
        }
    };
    let max_age = secs("max-age")?;
    let max_age_html = secs("max-age-html")?;
    if v.flag("immutable") && max_age.is_none() {
        return usage("--immutable needs --max-age");
    }
    if max_age.is_none() && max_age_html.is_none() {
        return Ok(None);
    }
    Ok(Some(crate::server::CachePreview {
        max_age,
        immutable: v.flag("immutable"),
        max_age_html,
    }))
}

/// What `--auth`, `--auth-file` and `SITEFILE_SERVE_AUTH` give: the server's checker, the verifiers
/// and the absolute htpasswd path the record keeps (never a password).
type AuthSetup = (
    Option<Arc<crate::serve_auth::BasicAuth>>,
    Vec<crate::serve_auth::AuthEntry>,
    Option<String>,
);

fn auth_of(v: &Parsed, bind_host: &str) -> Result<AuthSetup> {
    use crate::serve_auth::{
        make_verifier, parse_auth_pair, parse_htpasswd, AuthEntry, BasicAuth, AUTH_ITERATIONS,
    };
    let mut pairs = Vec::new();
    for a in v.strs("auth") {
        pairs.push(parse_auth_pair(&a, "--auth")?);
    }
    if let Ok(env) = std::env::var("SITEFILE_SERVE_AUTH") {
        if !env.is_empty() {
            pairs.push(parse_auth_pair(&env, "SITEFILE_SERVE_AUTH")?);
        }
    }
    let entries: Vec<AuthEntry> = pairs
        .into_iter()
        .map(|(user, pw)| AuthEntry {
            user,
            verifier: make_verifier(&pw, None, AUTH_ITERATIONS),
        })
        .collect();
    let auth_file = v.str("auth-file").map(str::to_string);
    let from_file = match &auth_file {
        Some(f) => {
            let Ok(text) = std::fs::read_to_string(f) else {
                return usage(format!("--auth-file: cannot read {f}"));
            };
            parse_htpasswd(&text, f)?
        }
        None => Vec::new(),
    };
    if entries.is_empty() && auth_file.is_none() {
        return Ok((None, Vec::new(), None));
    }
    let loopback = bind_host == "localhost" || bind_host == "::1" || bind_host.starts_with("127.");
    if !loopback {
        err(&format!("warning: basic authentication over plain HTTP on {bind_host}: the password crosses the network in the clear\n"));
    }
    let abs = auth_file.map(|f| {
        std::path::absolute(&f)
            .map(|p| p.display().to_string())
            .unwrap_or(f)
    });
    let mut all = entries.clone();
    all.extend(from_file);
    Ok((Some(Arc::new(BasicAuth::new(all))), entries, abs))
}

/// `--max-connections-per-ip <n>` (0 when absent: no limit).
fn per_ip_of(v: &Parsed) -> Result<usize> {
    let Some(raw) = v.str("max-connections-per-ip") else {
        return Ok(0);
    };
    if !(1..=6).contains(&raw.len()) || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return usage(format!(
            "--max-connections-per-ip must be a number (0 to 999999), not '{raw}'"
        ));
    }
    Ok(raw.parse().unwrap_or(0))
}

/// `  Network: <url>` lines for a server bound to all interfaces (none otherwise).
fn network_lines(host: &str, port: u16, base: Option<&str>, tls: bool) -> String {
    crate::server::network_urls(host, port)
        .into_iter()
        .map(|u| {
            format!(
                "  Network: {}{}\n",
                crate::server::with_scheme(u, tls),
                &base.unwrap_or("/")[1..]
            )
        })
        .collect()
}

/// `--tls-cert`, `--tls-key` (or `SITEFILE_TLS_CERT`, `SITEFILE_TLS_KEY`): the server's TLS
/// configuration and the absolute paths the record keeps (`tlsOf` in src/cli/servers.ts).
#[allow(clippy::type_complexity)]
fn tls_of(v: &Parsed) -> Result<(Option<Arc<rustls::ServerConfig>>, Option<(String, String)>)> {
    let env = |k: &str| std::env::var(k).ok().filter(|s| !s.is_empty());
    let cert = v
        .str("tls-cert")
        .map(str::to_string)
        .or_else(|| env("SITEFILE_TLS_CERT"));
    let key = v
        .str("tls-key")
        .map(str::to_string)
        .or_else(|| env("SITEFILE_TLS_KEY"));
    let (cert, key) = match (cert, key) {
        (None, None) => return Ok((None, None)),
        (Some(c), Some(k)) => (c, k),
        _ => return usage("--tls-cert and --tls-key go together"),
    };
    let read = |f: &str, flag: &str| -> Result<Vec<u8>> {
        std::fs::read(f)
            .map_err(|_| SitefileError::plain(E_USAGE, format!("--{flag}: cannot read {f}")))
    };
    let config = crate::server::tls_config(&read(&cert, "tls-cert")?, &read(&key, "tls-key")?)?;
    let abs = |f: String| {
        std::path::absolute(&f)
            .map(|p| p.display().to_string())
            .unwrap_or(f)
    };
    Ok((Some(config), Some((abs(cert), abs(key)))))
}

/// `--random-route`, `--allow-ip`, `--deny-ip`, `--stop-after` (`sharingOf` in src/cli/servers.ts).
struct Sharing {
    /// `--random-route`: a secret `--base` (`/<24 hex>/`).
    random_base: Option<String>,
    ip_rules: Option<crate::server::IpRules>,
    noindex: bool,
    allow_text: Vec<String>,
    deny_text: Vec<String>,
    stop_after: Option<(u64, String)>,
}

/// `--throttle`: the spec as given and its limits.
fn throttle_of(v: &Parsed) -> Result<Option<(String, crate::server::Throttle)>> {
    let Some(spec) = v.str("throttle") else {
        return Ok(None);
    };
    match crate::server::parse_throttle(spec) {
        Some(t) => Ok(Some((spec.to_string(), t))),
        None => usage(format!(
            "--throttle expects 3g, slow-3g or <kbit/s>[/<latency ms>], not '{spec}'"
        )),
    }
}

/// `--mime-file` entries, then `--mime` values, in order (`mimeOf` in src/cli/servers.ts).
fn mime_of(v: &Parsed) -> Result<Option<Vec<(String, String)>>> {
    let file = v.str("mime-file");
    let flags = v.strs("mime");
    if file.is_none() && flags.is_empty() {
        return Ok(None);
    }
    let mut out = match file {
        Some(f) => {
            let Ok(text) = std::fs::read_to_string(f) else {
                return usage(format!("--mime-file: cannot read {f}"));
            };
            crate::server::parse_mime_types(&text, f)?
        }
        None => Vec::new(),
    };
    for f in flags {
        let Some((ext, t)) = crate::server::parse_mime_flag(&f) else {
            return usage(format!("--mime expects ext=type/subtype, not '{f}'"));
        };
        match out.iter_mut().find(|(k, _)| *k == ext) {
            Some(slot) => slot.1 = t,
            None => out.push((ext, t)),
        }
    }
    Ok(Some(out))
}

fn mime_map(pairs: &[(String, String)]) -> Arc<std::collections::HashMap<String, String>> {
    Arc::new(pairs.iter().cloned().collect())
}

/// The start message's `  Throttle: …` line (none without --throttle).
fn throttle_line(spec: Option<&str>) -> String {
    match spec.and_then(crate::server::parse_throttle) {
        Some(t) => format!(
            "  Throttle: {} ({} kbit/s, {} ms latency)\n",
            spec.unwrap_or(""),
            t.bytes_per_second / 125,
            t.latency_ms
        ),
        None => String::new(),
    }
}

fn sharing_of(v: &Parsed, bind_host: &str) -> Result<Sharing> {
    let cidrs = |flag: &str| -> Result<(Vec<String>, Vec<crate::server::Cidr>)> {
        let text = v.strs(flag);
        let mut parsed = Vec::new();
        for t in &text {
            match crate::server::parse_cidr(t) {
                Some(c) => parsed.push(c),
                None => return usage(format!("--{flag}: invalid address or CIDR block '{t}'")),
            }
        }
        Ok((text, parsed))
    };
    let (allow_text, allow) = cidrs("allow-ip")?;
    let (deny_text, deny) = cidrs("deny-ip")?;
    if v.flag("random-route") && v.has("base") {
        return usage("--random-route and --base both set the path prefix; use one");
    }
    let random_base = v
        .flag("random-route")
        .then(|| format!("/{}/", crate::export::exporter::random_hex(12)));
    let stop_after = match v.str("stop-after") {
        None => None,
        Some(raw) => {
            let (num, unit) = raw.split_at(raw.len().saturating_sub(1));
            let mult = match unit {
                "s" => 1,
                "m" => 60,
                "h" => 3600,
                "d" => 86400,
                _ => 0,
            };
            let n: u64 = if (1..=6).contains(&num.len()) && num.bytes().all(|b| b.is_ascii_digit())
            {
                num.parse().unwrap_or(0)
            } else {
                0
            };
            if mult == 0 || n == 0 {
                return usage(format!(
                    "--stop-after expects a duration like 90s, 30m, 2h or 1d, not '{raw}'"
                ));
            }
            Some((n * mult, raw.to_string()))
        }
    };
    let loopback = bind_host == "localhost" || bind_host == "::1" || bind_host.starts_with("127.");
    let ip_rules =
        (!allow.is_empty() || !deny.is_empty()).then_some(crate::server::IpRules { allow, deny });
    Ok(Sharing {
        random_base,
        ip_rules,
        noindex: !loopback,
        allow_text,
        deny_text,
        stop_after,
    })
}

/// `--log-format`, `--log-ip`, `--quiet`: (json, log_ip, quiet).
fn logging_of(v: &Parsed) -> Result<(bool, bool, bool)> {
    let format = v.str("log-format");
    if let Some(f) = format.filter(|f| *f != "text" && *f != "json") {
        return usage(format!("--log-format must be text or json, not '{f}'"));
    }
    Ok((format == Some("json"), v.flag("log-ip"), v.flag("quiet")))
}

/// Where a foreground server's log lines go: stdout, other lines wrapped as JSON objects under
/// `--log-format json`.
fn log_writer(json: bool) -> crate::server::LogFn {
    Arc::new(move |l: &str| {
        if json && !l.starts_with('{') {
            out(&format!(
                "{}\n",
                crate::server::json_log_line(&now_iso(), l)
            ));
        } else {
            out(&format!("{l}\n"));
        }
    })
}

/// `--attach`, `--attach-memory`, `--attach-timeout`, parsed: the specs as written and the two
/// defaults. The TypeScript twin is `attachOptions` in src/cli/servers.ts.
fn attach_options(
    v: &Parsed,
) -> Result<(Vec<crate::attach::AttachSpec>, Option<usize>, Option<u64>)> {
    use crate::attach::{attach_number, parse_attach_spec};
    let memory = v.str("attach-memory");
    let timeout = v.str("attach-timeout");
    let memory_mib = match memory {
        Some(m) => Some(attach_number("--attach-memory", "a number of MiB", 4096, m)? as usize),
        None => None,
    };
    let timeout_ms = match timeout {
        Some(t) => Some(attach_number(
            "--attach-timeout",
            "a number of milliseconds",
            600000,
            t,
        )?),
        None => None,
    };
    let given = v.strs("attach");
    if given.is_empty() && (memory.is_some() || timeout.is_some()) {
        return usage(format!(
            "--attach-{} needs --attach",
            if memory.is_some() {
                "memory"
            } else {
                "timeout"
            }
        ));
    }
    let mut specs = Vec::new();
    for g in given {
        specs.push(parse_attach_spec(&g)?);
    }
    Ok((specs, memory_mib, timeout_ms))
}

/// `--attach`, `--attach-memory`, `--attach-timeout`: the attachments of a foreground server,
/// loaded and checked (a module that is refused stops the server from starting); `None` without
/// `--attach`. The TypeScript twin is `attachmentsOf` in src/cli/servers.ts.
fn attachments_of(
    v: &Parsed,
    warn: &dyn Fn(&str),
    log: crate::server::LogFn,
    image: Option<crate::attach::ImageSuggestions>,
) -> Result<Option<Arc<crate::attach::AttachmentChain>>> {
    let (specs, memory_mib, timeout_ms) = attach_options(v)?;
    attachments_from(
        &specs,
        memory_mib,
        timeout_ms,
        warn,
        &|m| err(&format!("note: {m}\n")),
        log,
        image,
    )
}

/// The attachments of `specs`, loaded and checked, and a `note:` for each suggestion of the image
/// that was not asked for (the foreground server and the detached worker).
fn attachments_from(
    specs: &[crate::attach::AttachSpec],
    memory_mib: Option<usize>,
    timeout_ms: Option<u64>,
    warn: &dyn Fn(&str),
    note: &dyn Fn(&str),
    log: crate::server::LogFn,
    image: Option<crate::attach::ImageSuggestions>,
) -> Result<Option<Arc<crate::attach::AttachmentChain>>> {
    use crate::attach::{attach_suggestions, load_attachments, suggestion_note};
    let loaded = if specs.is_empty() {
        None
    } else {
        Some(load_attachments(
            specs,
            crate::attach::LoadAttachmentsOptions {
                memory_mib,
                timeout_ms,
                cwd: None,
                warn: Some(warn),
                log: Some(log),
                image,
            },
        )?)
    };
    // What the image suggests and was not asked for: said, never applied.
    for s in image
        .map(|i| attach_suggestions(i.labels))
        .unwrap_or_default()
    {
        let attached = loaded
            .as_ref()
            .is_some_and(|(_, list)| list.iter().any(|a| a.suggested && a.name == s.name));
        if !attached {
            note(&suggestion_note(&s));
        }
    }
    Ok(loaded.map(|(chain, _)| Arc::new(chain)))
}

fn allowed_hosts_of(v: &Parsed) -> Result<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for raw in v.strs("allowed-host") {
        let Some(h) = crate::server::parse_allowed_host(&raw) else {
            return usage(format!("--allowed-host: invalid host name '{raw}'"));
        };
        if !out.contains(&h) {
            out.push(h);
        }
    }
    Ok(out)
}

const SERVE_OPTS: &[OptSpec] = &[
    string("name"),
    string_s("publish", 'p'),
    flag_s("detach", 'd'),
    flag("spa"),
    strings("spa-exclude"),
    string("spa-fallback"),
    string("base"),
    string("host-profile"),
    string("html-handling"),
    string("rewrite-base"),
    flag("no-rewrite-base"),
    string("country"),
    flag("strict-site-files"),
    strings("attach"),
    string("attach-memory"),
    string("attach-timeout"),
    flag("keep-os-metadata"),
    string("max-bytes"),
    strings("allowed-host"),
    strings("proxy"),
    strings("allow-hosts"),
    strings("deny-hosts"),
    flag("allow-http"),
    flag("allow-private-network"),
    string("connect-timeout"),
    string("read-timeout"),
    flag("cors"),
    string("open"),
    flag("qr"),
    flag("isolate"),
    string("coep"),
    string("max-age"),
    flag("immutable"),
    string("max-age-html"),
    string("log-format"),
    flag("log-ip"),
    flag("quiet"),
    strings("auth"),
    string("auth-file"),
    string("max-connections-per-ip"),
    flag("random-route"),
    strings("allow-ip"),
    strings("deny-ip"),
    string("stop-after"),
    string("tls-cert"),
    flag("compress"),
    string("throttle"),
    strings("mime"),
    string("mime-file"),
    string("tls-key"),
    flag("watch"),
    string_s("file", 'f'),
    string("target"),
    strings("build-arg"),
    strings("build-arg-file"),
    flag("no-cache"),
    flag("no-lockfile"),
    flag("keep-service-workers"),
    flag("poll"),
    string("poll-interval"),
    flag("no-css-inject"),
    flag("console"),
    flag("no-overlay"),
    flag("navigate-to-changed"),
    string("reload"),
    string("sync"),
    // Hidden (conformance): answer the requests on stdin with the site handler and exit.
    flag("respond-stdin"),
];
/// serve flags that only mean something with --watch.
const WATCH_ONLY: &[&str] = &[
    "file",
    "target",
    "build-arg",
    "build-arg-file",
    "no-cache",
    "no-lockfile",
    "keep-service-workers",
    "poll",
    "poll-interval",
    "no-css-inject",
    "console",
    "no-overlay",
    "navigate-to-changed",
    "no-rewrite-base",
    "sync",
];
pub const SERVE: Command = Command {
    name: "serve",
    summary: "serve an image, directory, archive file or bucket over HTTP",
    usage: "serve [--name n] [-p [host:]port] [-d] [--spa] <ref|id|./dir|file|bucket:name[/prefix]>  |  serve [-d] --watch [options] [context]",
    description: "Serve an image from the local store, a directory (paths starting with ./, ../ or /), or an archive file over HTTP:\nzip, tar, tar.gz, wbn, or an OCI archive as build -o x.oci.tar and save write it (the format is read from the\nbytes). A directory or archive is a snapshot read at start. A bucket (bucket:<name>[/prefix], see \"sitefile bucket --help\") is followed: a request made after its files change sees the new ones. GET and HEAD only; no directory listings.\nBinds 127.0.0.1 on a free port unless -p is given;\n0.0.0.0 is bound only when you pass it explicitly. Foreground by default (Ctrl-C stops it); -d detaches and\nrecords the server for servers, server stop, rm, logs and restart.\n\nWith --watch the argument is a build context (default .): its Sitefile is built in memory and served, rebuilt\nwhen the context, the Sitefile or a --build-arg-file changes, and open pages reload after each good rebuild\n(page loads get a small script, /__sitefile/reload.js). A failed rebuild keeps serving the last\ngood build. Nothing is written to the context except Sitefile.lock. A directory with no Sitefile (and no -f,\n--target or --build-arg*) is served as it is and re-read on change. When only stylesheets changed, pages\nswap them in place. With -d the detached server does the same (a build context or a plain directory) and keeps\nthe build and page options in its record; pages left open across server restart reload once it is back.",
    flags: &[
        "--name <n>        name for the server (-d only; default site-<6 hex>)",
        "-p, --publish <[host:]port>  address to bind (default 127.0.0.1, a free port)",
        "-d, --detach      run in the background and print the server ID",
        "--cors            Access-Control-Allow-Origin: * on every response and OPTIONS preflights (204)",
        "--isolate         cross-origin isolation headers (COOP same-origin, COEP, CORP same-origin) on every response",
        "--coep <require-corp|credentialless>  the Cross-Origin-Embedder-Policy of --isolate (default require-corp)",
        "--max-age <secs>  preview production caching: Cache-Control: public, max-age=<secs> on files other than HTML",
        "--immutable       add immutable to the --max-age value (fingerprinted assets)",
        "--max-age-html <secs>        Cache-Control: public, max-age=<secs> on HTML pages too (default: they keep no-cache)",
        "--log-format <text|json>     access-log lines as text (default) or one JSON object per line (a stable format; docs/CLI.md)",
        "--log-ip          add the client address to access-log lines",
        "--quiet           no access-log lines",
        "--auth <user:password>       require HTTP basic authentication (repeatable; or SITEFILE_SERVE_AUTH); only a hash is stored",
        "--auth-file <htpasswd>       users from an htpasswd file ({SHA} or bcrypt: htpasswd -s or -B)",
        "--max-connections-per-ip <n> open connections one non-loopback client may hold (default 0: no limit; 503 over it)",
        "--random-route    serve the site only under a random secret path (printed in the URL)",
        "--allow-ip <cidr>            only answer clients in this block (repeatable; loopback is always allowed)",
        "--deny-ip <cidr>             refuse clients in this block (repeatable; checked first)",
        "--stop-after <n>[s|m|h|d]    stop the server after this long (not with --watch)",
        "--tls-cert <pem>  serve HTTPS with this certificate chain (with --tls-key; or SITEFILE_TLS_CERT)",
        "--tls-key <pem>   the private key of --tls-cert (or SITEFILE_TLS_KEY); read at start, never copied",
        "--compress        gzip text, JSON, SVG, wasm ... files (1 KiB or more) on the fly (precompressed .br/.gz are always used)",
        "--throttle <3g|slow-3g|kbit[/ms]>  limit response bandwidth and add latency (e.g. 400/400)",
        "--mime <ext=type>            serve files with this extension as this content type (repeatable; before the built-in table)",
        "--mime-file <mime.types>     content types from an nginx or Apache mime.types file (--mime wins)",
        "--allowed-host <name>        also answer requests for this Host (repeatable; .example.com: and subdomains; *: any)",
        "--proxy </prefix=url>        forward GET/HEAD under /prefix to url + the rest of the path (repeatable; its host is allowed)",
        "--allow-hosts <hosts>        hosts _redirects proxy rules (200 to a URL) may reach (repeatable; also $SITEFILE_ALLOW_HOSTS)",
        "--deny-hosts <hosts>         hosts never proxied to; beats --allow-hosts and --proxy (also $SITEFILE_DENY_HOSTS)",
        "--allow-http                 proxy to plain http:// URLs",
        "--allow-private-network      proxy to loopback/private addresses (localhost:3000 needs it)",
        "--connect-timeout <ms>       proxy connect time limit; --read-timeout <ms>: longest wait for data",
        "--read-timeout <ms>          (see --connect-timeout)",
        "--spa             answer page navigations to missing paths with the nearest 200.html or index.html",
        "--spa-exclude <glob>         paths that never fall back to the app shell (* matches anything; repeatable)",
        "--spa-fallback <path>        the file every --spa fallback serves, e.g. /app.html (implies --spa)",
        "--base <path>     serve the site under this path, e.g. /repo/ for a GitHub Pages project site (--watch: default the EXPORT BASE URL's path)",
        "--rewrite-base <url>         replace this production URL with the local one in served HTML, CSS and XML (--watch: on by default, from EXPORT/SITEMAP/FEED BASE)",
        "--no-rewrite-base            --watch: leave production URLs as they are",
        "--host-profile <host>        route like netlify, cloudflare, vercel, github-pages or firebase (clean URLs, site files, 404s)",
        "--html-handling <mode>       auto, force-slash, drop-slash or none: canonical page URLs (Cloudflare's modes)",
        "--country <code>  the country _redirects Country= conditions match (there is no geolocation locally)",
        "--strict-site-files  refuse to serve when a _redirects or _headers line would be ignored",
        "--attach <module.wasm>[@sha256:<digest>][,option=value...][:<config>]  run this attachment on every request (repeatable, in order; docs/CLI.md \"Attachments\")",
        "--attach-memory <MiB>        linear memory an attachment may use per call (default 64)",
        "--attach-timeout <ms>        time one call of an attachment may take (default 50)",
        "--max-bytes <n>  a bucket: most bytes it may hold in memory (default 2147483648; a larger bucket is an error)",
        "--keep-os-metadata  serve __MACOSX, ._*, Thumbs.db and desktop.ini of a directory or archive (default: skipped)",
        "--open[=<path>]   open the site (at <path>) in the browser once it is served ($BROWSER, else the system default)",
        "--qr              print a QR code of the network URL (with -p 0.0.0.0:...), else of the local URL",
        "--watch           build the context, serve it, rebuild on change and live-reload pages (also with -d)",
        "-f, --file <path>            Sitefile path (--watch; default <context>/Sitefile)",
        "--target <stage>             build up to this stage and serve its whole tree (--watch)",
        "--build-arg <NAME=value>     set an ARG (--watch; repeatable)",
        "--build-arg-file <path>      read ARGs from a .json, .yaml/.yml or .env file (--watch; repeatable)",
        "--no-cache        do not use the TRANSFORM result cache (--watch)",
        "--no-lockfile     do not read or write Sitefile.lock (--watch)",
        "--keep-service-workers       do not unregister service workers and clear caches before a reload (--watch)",
        "--poll            poll for changes (every 1000 ms) instead of file system events (--watch, -d --watch)",
        "--poll-interval <ms>         poll every <ms> milliseconds (--watch, -d --watch; implies --poll)",
        "--no-css-inject   reload the page when only stylesheets changed, instead of swapping them (--watch)",
        "--console         also forward console.log/info from pages to the log, not only errors and warnings (--watch)",
        "--no-overlay      no Rebuilding badge or build-error overlay in pages (--watch)",
        "--navigate-to-changed        after a rebuild that changed one page, open pages go to it (--watch)",
        "--reload [full|morph]        morph (default): update a page in place when only HTML changed; full: always reload (--watch); without --watch (also -d): pages left open reload after a restart",
        "--sync[=scroll]   open pages report where they are and follow each other's navigation (=scroll: and scrolling) (--watch, -d --watch)",
    ],
    options: SERVE_OPTS,
    run: run_serve,
};

/// `--reload [full|morph]` (a bare `--reload` arrives as `--reload=`): Some(true) for morph (the
/// default), Some(false) for full, None without it. Without --watch it turns on the live-reload
/// script, so open pages reload after a restart (`reloadOf` in src/cli/servers.ts).
fn reload_of(v: &Parsed) -> Result<Option<bool>> {
    match v.str("reload") {
        None => Ok(None),
        Some("") | Some("morph") => Ok(Some(true)),
        Some("full") => Ok(Some(false)),
        Some(other) => usage(format!("--reload expects full or morph, got '{other}'")),
    }
}

/// `--sync` (a bare `--sync` arrives as `--sync=`): `nav`, or `scroll` for `--sync=scroll`;
/// None without it (`syncOf` in src/cli/servers.ts).
fn sync_of(v: &Parsed) -> Result<Option<crate::server::SyncMode>> {
    match v.str("sync") {
        None => Ok(None),
        Some("") => Ok(Some(crate::server::SyncMode::Nav)),
        Some("scroll") => Ok(Some(crate::server::SyncMode::Scroll)),
        Some(s) => usage(format!("--sync takes no value or =scroll, got '{s}'")),
    }
}

/// `serve -d --watch`: what the record keeps besides `watch`, `pollMs`, `sync` and `reload`: the
/// page-script flags, and for a build context (a Sitefile, or -f, --target, --build-arg*, as in the
/// foreground) the build inputs (johnhenry/sitefile#306). Build args are checked here, so a bad
/// one is a usage error now; a bare `--build-arg NAME` is recorded with the value it has now
/// (`detachedWatchOf` in src/cli/servers.ts).
fn detached_watch_of(
    v: &Parsed,
    source: &crate::servers::ServerSource,
) -> Result<(
    Option<crate::servers::WatchBuild>,
    crate::servers::WatchPage,
)> {
    let page = crate::servers::WatchPage {
        no_css_inject: v.flag("no-css-inject"),
        console: v.flag("console"),
        no_overlay: v.flag("no-overlay"),
        navigate_to_changed: v.flag("navigate-to-changed"),
        keep_service_workers: v.flag("keep-service-workers"),
    };
    let dir = match source {
        crate::servers::ServerSource::Dir { path } => std::path::PathBuf::from(path),
        _ => std::path::PathBuf::from("."),
    };
    let file = v.str("file").map(str::to_string);
    let target = v.str("target").map(str::to_string);
    let arg_files: Vec<String> = v
        .strs("build-arg-file")
        .iter()
        .map(|f| {
            crate::export::exporter::resolve_path(std::path::Path::new(f))
                .display()
                .to_string()
        })
        .collect();
    let arg_flags = v.strs("build-arg");
    let build_flags =
        file.is_some() || target.is_some() || !arg_files.is_empty() || !arg_flags.is_empty();
    if !build_flags && crate::recipe::find_recipe_name(&dir, None).is_none() {
        return Ok((None, page));
    }
    if v.flag("no-rewrite-base") && v.has("rewrite-base") {
        return usage("--rewrite-base and --no-rewrite-base cannot be combined");
    }
    collect_build_args(&arg_files, &arg_flags)?;
    let build = crate::servers::WatchBuild {
        sitefile: file.map(|f| {
            crate::export::exporter::resolve_path(std::path::Path::new(&f))
                .display()
                .to_string()
        }),
        target,
        build_args: arg_flags
            .iter()
            .map(|kv| {
                if kv.contains('=') {
                    kv.clone()
                } else {
                    format!("{kv}={}", std::env::var(kv).unwrap_or_default())
                }
            })
            .collect(),
        build_arg_files: arg_files,
        no_cache: v.flag("no-cache"),
        no_lockfile: v.flag("no-lockfile"),
        no_rewrite_base: v.flag("no-rewrite-base"),
    };
    Ok((Some(build), page))
}

/// `serve -d --watch [dir]`: the directory (default .) as a source, absolute and real.
fn watched_directory(arg: &str) -> Result<(String, crate::servers::ServerSource)> {
    let dir = crate::export::exporter::resolve_path(std::path::Path::new(arg));
    if !std::fs::metadata(&dir).map(|m| m.is_dir()).unwrap_or(false) {
        return Err(SitefileError::plain(
            E_NOT_FOUND,
            format!("'{arg}' is not a directory"),
        ));
    }
    let real = crate::platform::canonicalize(&dir).unwrap_or(dir.clone());
    Ok((
        dir.display().to_string(),
        crate::servers::ServerSource::Dir {
            path: real.display().to_string(),
        },
    ))
}

/// The hidden `serve --respond-stdin` (conformance, see conformance/servers.mjs): read a JSON array of
/// requests (`{ method, target, headers }`) from stdin, answer each with the site handler alone (no
/// listener, no `Host` check, no authentication) and print a JSON array of
/// `{ status, headers: [[name, value]...], body: <base64> }`. The TypeScript twin is
/// `respondStdin` in src/cli/servers.ts.
fn respond_stdin(shared: &crate::server::SharedTree, options: &SiteServerOptions) -> Result<i32> {
    use base64::Engine;
    use std::io::Read;
    let mut text = String::new();
    std::io::stdin()
        .read_to_string(&mut text)
        .map_err(|e| SitefileError::plain(E_SERVER, format!("cannot read stdin: {e}")))?;
    crate::server::check_options(options)?;
    let bad = || {
        SitefileError::plain(
            E_USAGE,
            "--respond-stdin expects a JSON array of requests ({ method, target, headers }) on stdin",
        )
    };
    let requests: serde_json::Value = serde_json::from_str(&text).map_err(|_| bad())?;
    let requests = match requests {
        serde_json::Value::Array(a) if a.iter().all(serde_json::Value::is_object) => a,
        _ => return Err(bad()),
    };
    let tree = shared
        .read()
        .map_err(|_| SitefileError::plain(E_SERVER, "the tree lock is poisoned"))?
        .clone();
    let rules = crate::server::SiteRules::from_tree_with(&tree, options.content.as_deref());
    let mut answers = Vec::new();
    for r in &requests {
        let method = r["method"].as_str().unwrap_or("GET");
        let target = r["target"].as_str().unwrap_or("/");
        let mut headers = std::collections::HashMap::new();
        for (k, val) in r["headers"].as_object().into_iter().flatten() {
            headers.insert(
                k.to_ascii_lowercase(),
                val.as_str().unwrap_or("").to_string(),
            );
        }
        let res =
            crate::server::respond_site_operator(&tree, &rules, options, method, target, &headers);
        answers.push(serde_json::json!({
            "status": res.status,
            "headers": res.headers,
            "body": base64::engine::general_purpose::STANDARD.encode(&res.body[..]),
        }));
    }
    out(&format!("{}\n", serde_json::Value::Array(answers)));
    Ok(0)
}

/// `--respond-stdin` has no listener, so what belongs to one is a usage error, not something silently ignored (or,
/// for `-d`, a real server): detaching, watching, a bind address, TLS and authentication. The same refusal as
/// the TypeScript CLI's (`refuseWithRespondStdin` in src/cli/servers.ts).
fn refuse_with_respond_stdin(v: &Parsed) -> Result<()> {
    for (flag, shown) in [
        ("detach", "-d"),
        ("watch", "--watch"),
        ("publish", "-p"),
        ("tls-cert", "--tls-cert"),
        ("tls-key", "--tls-key"),
        ("auth", "--auth"),
        ("auth-file", "--auth-file"),
    ] {
        if v.has(flag) {
            return usage(format!(
                "--respond-stdin answers without a listener: it takes no {shown}"
            ));
        }
    }
    Ok(())
}

fn run_serve(v: &Parsed) -> Result<i32> {
    if v.flag("respond-stdin") {
        refuse_with_respond_stdin(v)?;
    }
    // A bucket is followed on its own; `--watch` on one only adds live reload, as `--reload` does.
    let bucket_watch = v.flag("watch")
        && v.positionals
            .first()
            .is_some_and(|a| a.starts_with("bucket:"));
    if bucket_watch {
        if let Some(f) = WATCH_ONLY.iter().find(|f| v.has(f)) {
            return usage(format!("--{f} does not apply to a bucket: the server follows it on its own (--watch only turns on live reload, like --reload)"));
        }
    }
    if v.flag("watch") && !bucket_watch && !v.flag("detach") {
        return serve_watch(v);
    }
    // `-d --watch`: a plain directory re-read on change, or a build context built and rebuilt on
    // change, by the detached worker (with live reload).
    let watch_detached = v.flag("watch") && !bucket_watch;
    if !watch_detached {
        if let Some(f) = WATCH_ONLY.iter().find(|f| v.has(f)) {
            return usage(format!("--{f} needs --watch"));
        }
    }
    if watch_detached {
        require_args(&v.positionals, 0, 1, "a directory")?;
    } else {
        require_args(
            &v.positionals,
            1,
            1,
            "an image reference, ./directory, archive file or bucket:name",
        )?;
    }
    let poll_ms = if watch_detached {
        crate::watch::poll_option(v.flag("poll"), v.str("poll-interval"))?
            .map(|d| d.as_millis() as u64)
    } else {
        None
    };
    let sync = if watch_detached { sync_of(v)? } else { None };
    // `--reload` without --watch: the live-reload script and stream, so pages reload after a restart.
    let reload = if bucket_watch && !v.has("reload") {
        Some(true)
    } else {
        reload_of(v)?
    };
    let bind = parse_publish(v.str("publish"))?;
    let allowed_hosts = allowed_hosts_of(v)?;
    let isolate = isolate_of(v)?;
    let cache = cache_of(v)?;
    let (log_json, log_ip, quiet) = logging_of(v)?;
    let (auth, auth_entries, auth_file) = auth_of(v, &bind.host)?;
    let per_ip = per_ip_of(v)?;
    let sharing = sharing_of(v, &bind.host)?;
    let (tls, tls_paths) = tls_of(v)?;
    let throttle = throttle_of(v)?;
    let mime = mime_of(v)?;
    let (spa, spa_exclude, spa_fallback) = spa_options(v)?;
    let base = match &sharing.random_base {
        Some(b) => Some(b.clone()),
        None => parse_base(v.str("base"))?,
    };
    let rewrite_base = parse_rewrite_base(v.str("rewrite-base"))?;
    let (host_profile, html_handling) = profile_options(v)?;
    let profile = crate::server::routing_for(host_profile.as_deref(), html_handling.as_deref());
    let country = parse_country(v.str("country"))?;
    let strict_site_files = v.flag("strict-site-files");
    let name = v.str("name");
    if name.is_some() && !v.flag("detach") {
        return usage("--name needs -d (only detached servers are tracked)");
    }
    let store = Store::open_default()?;
    let (label, mut source) = if watch_detached {
        watched_directory(v.positionals.first().map(String::as_str).unwrap_or("."))?
    } else {
        resolve_source(&store, &v.positionals[0])?
    };
    if let Some(raw) = v.str("max-bytes") {
        let crate::servers::ServerSource::Bucket { max_bytes, .. } = &mut source else {
            return usage("--max-bytes is for a bucket (bucket:<name>)");
        };
        if raw.is_empty()
            || raw.len() > 15
            || !raw.bytes().all(|b| b.is_ascii_digit())
            || raw.parse::<u64>().unwrap_or(0) < 1
        {
            return usage(format!(
                "--max-bytes expects a number of bytes (at least 1), got '{raw}'"
            ));
        }
        *max_bytes = Some(raw.parse().unwrap_or(0));
    }
    let (watch_build, watch_page) = if watch_detached {
        detached_watch_of(v, &source)?
    } else {
        (None, crate::servers::WatchPage::default())
    };
    if is_wildcard(&bind.host) {
        err(&format!(
            "warning: binding {}: the site will be reachable from other machines\n",
            bind.host
        ));
    }

    let keep_os_metadata = v.flag("keep-os-metadata");
    let warn = |m: &str| err(&format!("warning: {m}\n"));
    if !v.flag("detach") {
        // A bucket server's files read so far: a reload reads only what changed and shares the rest.
        let bucket_cache = Arc::new(std::sync::Mutex::new(crate::bucket::BucketReadCache::new()));
        let site = load_served_site_cached(
            &store,
            &source,
            &ServedTreeOptions {
                keep_os_metadata,
                warn: Some(&warn),
            },
            &bucket_cache,
        )?;
        let tree = site.tree;
        if profile.is_none_or(|p| p.site_files) {
            check_site_files(&tree, strict_site_files, &warn, site.content.as_deref())?;
        }
        warn_spa_fallback(&tree, spa_fallback.as_deref(), &warn);
        let modified: Arc<RwLock<Option<i64>>> =
            Arc::new(RwLock::new(served_last_modified(&store, &source)));
        let live = reload.map(|morph| {
            LiveReload::with_options(&crate::server::LiveReloadOptions {
                morph,
                ..Default::default()
            })
        });
        let n = tree.len();
        catch_signals();
        let shared: crate::server::SharedTree = Arc::new(std::sync::RwLock::new(Arc::new(tree)));
        let proxy = proxy_option(v)?;
        // `--respond-stdin` prints its answers on standard output: an attachment's failure goes to
        // standard error there.
        // The labels and files of a served image, for the attachments it suggests.
        let image_labels = match &source {
            crate::servers::ServerSource::Image { image_id } => {
                Some(store.details(image_id)?.config.labels)
            }
            _ => None,
        };
        let image_tree = shared.read().map(|t| t.clone()).unwrap_or_default();
        let attachments = attachments_of(
            v,
            &warn,
            if v.flag("respond-stdin") {
                Arc::new(|l: &str| err(&format!("{l}\n")))
            } else {
                log_writer(log_json)
            },
            image_labels
                .as_ref()
                .map(|labels| crate::attach::ImageSuggestions {
                    labels,
                    tree: &image_tree,
                }),
        )?;
        let site_options = SiteServerOptions {
            attachments,
            log: Some(log_writer(log_json)),
            spa,
            spa_exclude,
            spa_fallback,
            base: base
                .clone()
                .map(|b| -> crate::server::BaseFn { Arc::new(move || Some(b.clone())) }),
            rewrite_base: rewrite_base
                .clone()
                .map(|b| -> crate::server::BaseFn { Arc::new(move || Some(b.clone())) }),
            profile,
            dev_not_found: !is_wildcard(&bind.host),
            country: country.clone(),
            server_id: None,
            live_reload: live.clone(),
            last_modified: Some(Arc::new({
                let modified = modified.clone();
                move || modified.read().ok().and_then(|m| *m)
            })),
            warn: reload.map(|_| -> crate::server::LogFn {
                Arc::new(|m: &str| err(&format!("warning: {m}\n")))
            }),
            allowed_hosts: Some(allowed_hosts.clone()),
            proxy: Some(proxy),
            cors: v.flag("cors"),
            isolate: isolate.clone(),
            cache: cache.clone(),
            log_json,
            log_ip,
            quiet,
            auth: auth.clone(),
            max_connections_per_ip: per_ip,
            limit_loopback: false,
            hide_base: sharing.random_base.is_some(),
            ip_rules: sharing.ip_rules.clone(),
            noindex: sharing.noindex,
            client_info: true,
            tls: tls.clone(),
            compress: v.flag("compress"),
            gzip_cache: Default::default(),
            throttle: throttle.as_ref().map(|t| t.1),
            mime: mime.as_deref().map(mime_map),
            content: site.content,
            ..Default::default()
        };
        if v.flag("respond-stdin") {
            return respond_stdin(&shared, &site_options);
        }
        let server = listen_shared(shared.clone(), site_options, &bind.host, bind.port)?;
        if log_json {
            out(&format!(
                "{}\n",
                crate::server::started_log_line(
                    &now_iso(),
                    &label,
                    n,
                    &site_url(&server.host, server.port, base.as_deref(), tls.is_some())
                )
            ));
        } else {
            out(&format!(
                "Serving {label} ({n} files) at {}  (Ctrl-C to stop)\n{}{}",
                site_url(&server.host, server.port, base.as_deref(), tls.is_some()),
                network_lines(&server.host, server.port, base.as_deref(), tls.is_some()),
                throttle_line(throttle.as_ref().map(|t| t.0.as_str()))
            ));
        }
        // A bucket is followed on its own (a request after a change sees the new files within a
        // second); with `--reload` the open pages reload as well.
        let stop_follow = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let follower = match &source {
            crate::servers::ServerSource::Bucket { name, .. } => {
                let (name, source, label) = (name.clone(), source.clone(), label.clone());
                let (shared, modified, live) = (shared.clone(), modified.clone(), live.clone());
                let (stop, bucket_cache) = (stop_follow.clone(), bucket_cache.clone());
                Some(std::thread::spawn(move || {
                    let Ok(store) = Store::open_default() else {
                        return;
                    };
                    let warn = |m: &str| err(&format!("warning: {m}\n"));
                    let mut reload = || -> Result<()> {
                        let next = load_served_site_cached(
                            &store,
                            &source,
                            &ServedTreeOptions {
                                keep_os_metadata,
                                warn: Some(&warn),
                            },
                            &bucket_cache,
                        )?;
                        let current = shared.read().map(|t| t.clone()).unwrap_or_default();
                        if next.tree.digest() == current.digest() {
                            return Ok(());
                        }
                        if profile.is_none_or(|p| p.site_files) {
                            check_site_files(
                                &next.tree,
                                strict_site_files,
                                &warn,
                                next.content.as_deref(),
                            )?;
                        }
                        let event = live.as_ref().map(|_| {
                            crate::server::reload_event_for(&current, &next.tree, true, false)
                                .unwrap_or_else(|| crate::server::OK_EVENT.to_string())
                        });
                        let n = next.tree.len();
                        if let Ok(mut t) = shared.write() {
                            *t = Arc::new(next.tree);
                        }
                        if let Ok(mut m) = modified.write() {
                            *m = served_last_modified(&store, &source);
                        }
                        if let (Some(l), Some(e)) = (&live, event) {
                            l.send(&e);
                        }
                        out(&format!("Re-read {label} ({n} files)\n"));
                        Ok(())
                    };
                    let mut on_error = |e: &SitefileError| {
                        err(&format!(
                            "warning: {label}: error[{}]: {}; serving the last good copy\n",
                            e.code,
                            e.message()
                        ))
                    };
                    crate::bucket::follow_bucket(
                        &store,
                        &name,
                        &stop,
                        Duration::from_millis(crate::bucket::BUCKET_POLL_MS),
                        Duration::from_millis(1000),
                        &mut reload,
                        &mut on_error,
                    );
                }))
            }
            _ => None,
        };
        let restart: Box<dyn Fn() + Send> = {
            let (source, label, shared) = (source.clone(), label.clone(), shared.clone());
            Box::new(move || {
                if !matches!(source, crate::servers::ServerSource::Dir { .. }) {
                    let bucket = matches!(source, crate::servers::ServerSource::Bucket { .. });
                    let what = if matches!(source, crate::servers::ServerSource::Image { .. }) {
                        "an image"
                    } else if bucket {
                        "a bucket, followed on its own"
                    } else {
                        "an archive file"
                    };
                    let then = if bucket {
                        "changes are picked up within a second"
                    } else {
                        "start serve again to read it again"
                    };
                    out(&format!("Nothing to re-read: {label} is {what}; {then}\n"));
                    return;
                }
                let warn = |m: &str| err(&format!("warning: {m}\n"));
                let next = Store::open_default().and_then(|store| {
                    load_served_site(
                        &store,
                        &source,
                        &ServedTreeOptions {
                            keep_os_metadata,
                            warn: Some(&warn),
                        },
                    )
                });
                match next {
                    Ok(site) => {
                        let _ = check_site_files(&site.tree, false, &warn, site.content.as_deref());
                        let n = site.tree.len();
                        if let Ok(mut t) = shared.write() {
                            *t = Arc::new(site.tree);
                        }
                        out(&format!("Re-read {label} ({n} files)\n"));
                    }
                    Err(e) => err(&format!("error[{}]: {}\n", e.code, e.message())),
                }
            })
        };
        let keys = super::serve_keys::terminal(
            v.flag("qr"),
            v.str("open"),
            &server.host,
            server.port,
            base.as_deref(),
            tls.is_some(),
            restart,
        );
        let deadline = sharing
            .stop_after
            .as_ref()
            .map(|(secs, _)| std::time::Instant::now() + Duration::from_secs(*secs));
        loop {
            if received().is_some()
                || keys
                    .as_ref()
                    .is_some_and(|k| k.quit.load(std::sync::atomic::Ordering::SeqCst))
            {
                break;
            }
            if deadline.is_some_and(|d| std::time::Instant::now() >= d) {
                if let Some((_, text)) = &sharing.stop_after {
                    out(&format!("Stopping: --stop-after {text} reached\n"));
                }
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        drop(keys);
        stop_follow.store(true, std::sync::atomic::Ordering::SeqCst);
        if let Some(f) = follower {
            let _ = f.join();
        }
        server.close();
        return Ok(0);
    }

    if v.has("open") || v.flag("qr") {
        return usage("--open and --qr are for a server in the foreground, not -d");
    }
    // The worker loads and checks them when it starts (#374): a refused module is the error of
    // `serve -d`, and its warnings and notes go to the server's log.
    let (attach_specs, attach_memory, attach_timeout) = attach_options(v)?;
    let here = std::env::current_dir().unwrap_or_default();
    let attach: Vec<crate::attach::AttachSpec> = attach_specs
        .iter()
        .map(|a| crate::attach::attach_resolved(a, &here))
        .collect();
    for f in PROXY_FLAGS {
        if v.has(f) {
            return usage(format!(
                "--{f} is for a server in the foreground (or --watch), not -d"
            ));
        }
    }
    let reg = ServerRegistry::open(Some(store))?;
    let up = serve_detached_with(
        &reg,
        &DetachedServe {
            label: label.clone(),
            source,
            name: name.map(str::to_string),
            bind,
            spa,
            spa_exclude,
            spa_fallback,
            base,
            rewrite_base,
            host_profile,
            html_handling,
            keep_os_metadata,
            allowed_hosts,
            cors: v.flag("cors"),
            isolate,
            cache,
            log_format: log_json.then(|| "json".to_string()),
            log_ip,
            quiet,
            auth: auth_entries,
            auth_file,
            max_connections_per_ip: per_ip,
            hide_base: sharing.random_base.is_some(),
            allow_ip: (!sharing.allow_text.is_empty()).then(|| sharing.allow_text.clone()),
            deny_ip: (!sharing.deny_text.is_empty()).then(|| sharing.deny_text.clone()),
            tls_cert: tls_paths.as_ref().map(|p| p.0.clone()),
            tls_key: tls_paths.as_ref().map(|p| p.1.clone()),
            compress: v.flag("compress"),
            throttle: throttle.as_ref().map(|t| t.0.clone()),
            mime: mime.as_ref().map(|m| {
                m.iter()
                    .map(|(k, t)| (k.clone(), Value::String(t.clone())))
                    .collect()
            }),
            expires: sharing.stop_after.as_ref().map(|(secs, _)| {
                crate::store::iso_of_time(std::time::SystemTime::now() + Duration::from_secs(*secs))
            }),
            country,
            strict_site_files,
            watch: watch_detached,
            poll_ms,
            sync,
            reload,
            build: watch_build,
            page: watch_page,
            project: None,
            attach,
            attach_memory,
            attach_timeout,
        },
        None,
        &warn,
    )?;
    out(&format!(
        "Started {} ({}) serving {label} at {}\n{}{}",
        up.name,
        up.id,
        site_url(&up.host, up.port, up.base.as_deref(), up.tls_cert.is_some()),
        network_lines(&up.host, up.port, up.base.as_deref(), up.tls_cert.is_some()),
        throttle_line(up.throttle.as_deref())
    ));
    Ok(0)
}

/// `serve --watch [context]`: build in memory, serve, rebuild on change, live reload.
fn serve_watch(v: &Parsed) -> Result<i32> {
    require_args(&v.positionals, 0, 1, "a build context directory")?;
    if v.has("name") {
        return usage("--name needs -d (only detached servers are tracked)");
    }
    let bind = parse_publish(v.str("publish"))?;
    let proxy = proxy_option(v)?;
    let allowed_hosts = allowed_hosts_of(v)?;
    let isolate = isolate_of(v)?;
    let cache = cache_of(v)?;
    let (log_json, log_ip, quiet) = logging_of(v)?;
    let (auth, _, _) = auth_of(v, &bind.host)?;
    let per_ip = per_ip_of(v)?;
    if v.has("stop-after") {
        return usage("--stop-after does not apply to --watch");
    }
    let sharing = sharing_of(v, &bind.host)?;
    let (tls, _) = tls_of(v)?;
    let throttle = throttle_of(v)?;
    let mime = mime_of(v)?;
    let context = v.positionals.first().cloned().unwrap_or_else(|| ".".into());
    let file = v.str("file").filter(|s| !s.is_empty()).map(str::to_string);
    let arg_files = v.strs("build-arg-file");
    let arg_flags = v.strs("build-arg");
    let poll = crate::watch::poll_option(v.flag("poll"), v.str("poll-interval"))?;
    // A directory without a Sitefile, given no build flags, is served as it is (re-read on change).
    let build_flags =
        file.is_some() || v.has("target") || !arg_files.is_empty() || !arg_flags.is_empty();
    let plain = !build_flags && crate::recipe::find_recipe_name(&context, None).is_none();
    let css_inject = !v.flag("no-css-inject");
    let navigate = v.flag("navigate-to-changed");
    let sync = sync_of(v)?;
    let morph = reload_of(v)?.unwrap_or(true);
    let (spa, spa_exclude, spa_fallback) = spa_options(v)?;
    let base_flag = match &sharing.random_base {
        Some(b) => Some(b.clone()),
        None => parse_base(v.str("base"))?,
    };
    // `--base`, else the path of the last good build's EXPORT BASE URL.
    let base: Arc<RwLock<Option<String>>> = Arc::new(RwLock::new(base_flag.clone()));
    let rewrite_flag = parse_rewrite_base(v.str("rewrite-base"))?;
    let no_rewrite = v.flag("no-rewrite-base");
    if no_rewrite && rewrite_flag.is_some() {
        return usage("--rewrite-base and --no-rewrite-base cannot be combined");
    }
    let (host_profile, html_handling) = profile_options(v)?;
    let profile = crate::server::routing_for(host_profile.as_deref(), html_handling.as_deref());
    // `--rewrite-base`, else (unless --no-rewrite-base) the last good build's production URL.
    let rewrite_base: Arc<RwLock<Option<String>>> = Arc::new(RwLock::new(if no_rewrite {
        None
    } else {
        rewrite_flag.clone()
    }));
    let country = parse_country(v.str("country"))?;
    let strict_site_files = v.flag("strict-site-files");
    // The site-file warnings last printed: a rebuild repeats them only when they change.
    let last_site_warnings = std::cell::RefCell::new(String::new());
    let site_files = |tree: &Tree| -> Result<()> {
        if profile.is_some_and(|p| !p.site_files) {
            return Ok(());
        }
        let shown = crate::server::site_file_warnings(tree, None);
        let text = shown.join("\n");
        if text != *last_site_warnings.borrow() {
            for m in &shown {
                err(&format!("warning: {m}\n"));
            }
        }
        *last_site_warnings.borrow_mut() = text;
        check_site_files(tree, strict_site_files, &|_| {}, None)
    };
    if is_wildcard(&bind.host) {
        err(&format!(
            "warning: binding {}: the site will be reachable from other machines\n",
            bind.host
        ));
    }
    catch_signals();

    let current: crate::server::SharedTree = Arc::new(RwLock::new(Arc::new(Tree::empty())));
    // Last-Modified: the time of the build being served.
    let built_at: Arc<RwLock<Option<i64>>> = Arc::new(RwLock::new(None));
    let live = LiveReload::with_options(&crate::server::LiveReloadOptions {
        reset_service_workers: !v.flag("keep-service-workers"),
        css_inject,
        console: v.flag("console"),
        overlay: !v.flag("no-overlay"),
        navigate_to_changed: navigate,
        morph,
        sync,
    });
    let mut server: Option<crate::server::ListeningServer> = None;
    let started = std::cell::Cell::new(false);
    let memo = crate::memo::watch_memo();
    // Serve `next` and tell open pages what changed.
    let swap = |next: Tree| {
        let Ok(mut t) = current.write() else { return };
        let event = if started.get() {
            Some(
                crate::server::reload_event_for(&t, &next, css_inject, navigate)
                    .unwrap_or_else(|| crate::server::OK_EVENT.to_string()),
            )
        } else {
            None
        };
        *t = Arc::new(next);
        drop(t);
        if let Ok(mut b) = built_at.write() {
            *b = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .ok()
                .map(|d| d.as_secs() as i64);
        }
        if let Some(e) = event {
            live.send(&e);
        }
    };
    // A failed build or read: print it, and tell the pages (and pages opened later).
    let failed = |e: &SitefileError| -> BuildOutcome {
        let code = super::common::report(e);
        if e.code != E_USAGE {
            live.send(&crate::server::error_event(e));
        }
        BuildOutcome {
            code,
            wrote: Vec::new(),
        }
    };
    let mut run_build = || -> BuildOutcome {
        if started.get() {
            live.send(crate::server::BUILDING_EVENT);
        }
        if plain {
            return match crate::servers::load_directory_tree(std::path::Path::new(&context)) {
                Ok(tree) => {
                    let n = tree.len();
                    out(&format!(
                        "Read {n} file{} ({})\n",
                        if n == 1 { "" } else { "s" },
                        tree.digest()
                    ));
                    if let Err(e) = site_files(&tree) {
                        return failed(&e);
                    }
                    swap(tree);
                    BuildOutcome {
                        code: 0,
                        wrote: Vec::new(),
                    }
                }
                Err(e) => failed(&e),
            };
        }
        let attempt = || -> Result<(Tree, Option<String>, Option<String>)> {
            let mut options = BuildOptions {
                context_dir: context.clone(),
                sitefile: file.clone(),
                build_args: collect_build_args(&arg_files, &arg_flags)?,
                ..Default::default()
            };
            options.target = v.str("target").map(str::to_string);
            if v.flag("no-lockfile") {
                options.lockfile = LockfileSetting::Disabled;
            }
            if !v.flag("no-cache") {
                options.cache_dir = Some(super::cache::transform_cache_dir());
            }
            options.skip_base = true;
            options.keep_os_metadata = v.flag("keep-os-metadata");
            options.memo = memo.clone();
            let notice: Callback = Arc::new(|m: &str| err(&format!("{m}\n")));
            options.on_notice = Some(notice);
            let warning: Callback = Arc::new(|m: &str| err(&format!("warning: {m}\n")));
            options.on_warning = Some(warning);
            let r = build(&options)?;
            let prod = production_url(&r.plan);
            Ok((r.output, r.plan.export_base, prod))
        };
        match attempt() {
            Ok((tree, export_base, prod)) => {
                let n = tree.len();
                out(&format!(
                    "Built {n} file{} ({})\n",
                    if n == 1 { "" } else { "s" },
                    tree.digest()
                ));
                if let Err(e) = site_files(&tree) {
                    return failed(&e);
                }
                if base_flag.is_none() {
                    if let Ok(mut b) = base.write() {
                        *b = export_base_path(export_base.as_deref());
                    }
                }
                if !no_rewrite && rewrite_flag.is_none() {
                    if let Ok(mut b) = rewrite_base.write() {
                        *b = prod;
                    }
                }
                swap(tree);
                BuildOutcome {
                    code: 0,
                    wrote: Vec::new(),
                }
            }
            Err(e) => failed(&e),
        }
    };
    // After every other option was checked, as the TypeScript CLI does; a build context suggests nothing.
    let attachments = attachments_of(
        v,
        &|m: &str| err(&format!("warning: {m}\n")),
        log_writer(log_json),
        None,
    )?;
    let keys: std::cell::RefCell<Option<super::serve_keys::Keys>> = std::cell::RefCell::new(None);
    let rebuild = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut on_started = || -> Result<()> {
        let opts = SiteServerOptions {
            attachments: attachments.clone(),
            log: Some(log_writer(log_json)),
            spa,
            spa_exclude: spa_exclude.clone(),
            spa_fallback: spa_fallback.clone(),
            base: Some(Arc::new({
                let base = base.clone();
                move || base.read().ok().and_then(|b| b.clone())
            })),
            rewrite_base: Some(Arc::new({
                let rb = rewrite_base.clone();
                move || rb.read().ok().and_then(|b| b.clone())
            })),
            profile,
            dev_not_found: !is_wildcard(&bind.host),
            country: country.clone(),
            server_id: None,
            identity_key: None,
            live_reload: Some(live.clone()),
            last_modified: Some(Arc::new({
                let built_at = built_at.clone();
                move || built_at.read().ok().and_then(|t| *t)
            })),
            warn: Some(Arc::new(|m: &str| err(&format!("warning: {m}\n")))),
            allowed_hosts: Some(allowed_hosts.clone()),
            proxy: Some(proxy.clone()),
            cors: v.flag("cors"),
            isolate: isolate.clone(),
            cache: cache.clone(),
            log_json,
            log_ip,
            quiet,
            auth: auth.clone(),
            max_connections_per_ip: per_ip,
            limit_loopback: false,
            hide_base: sharing.random_base.is_some(),
            ip_rules: sharing.ip_rules.clone(),
            noindex: sharing.noindex,
            client_info: true,
            tls: tls.clone(),
            compress: v.flag("compress"),
            gzip_cache: Default::default(),
            throttle: throttle.as_ref().map(|t| t.1),
            mime: mime.as_deref().map(mime_map),
            content: None,
        };
        let s = listen_shared(current.clone(), opts, &bind.host, bind.port)?;
        let n = current.read().map(|t| t.len()).unwrap_or(0);
        let current_base = base.read().ok().and_then(|b| b.clone());
        if log_json {
            out(&format!(
                "{}\n",
                crate::server::started_log_line(
                    &now_iso(),
                    &context,
                    n,
                    &site_url(&s.host, s.port, current_base.as_deref(), tls.is_some())
                )
            ));
        } else {
            out(&format!(
                "Serving {context} ({n} files) at {}  (Ctrl-C to stop)\n{}{}",
                site_url(&s.host, s.port, current_base.as_deref(), tls.is_some()),
                network_lines(&s.host, s.port, current_base.as_deref(), tls.is_some()),
                throttle_line(throttle.as_ref().map(|t| t.0.as_str()))
            ));
        }
        let rebuild = rebuild.clone();
        let shown_base = base.read().ok().and_then(|b| b.clone());
        *keys.borrow_mut() = super::serve_keys::terminal(
            v.flag("qr"),
            v.str("open"),
            &s.host,
            s.port,
            shown_base.as_deref(),
            tls.is_some(),
            Box::new(move || rebuild.store(true, std::sync::atomic::Ordering::SeqCst)),
        );
        server = Some(s);
        started.set(true);
        Ok(())
    };
    let quit = || {
        keys.borrow()
            .as_ref()
            .is_some_and(|k| k.quit.load(std::sync::atomic::Ordering::SeqCst))
    };
    let take_rebuild = || rebuild.swap(false, std::sync::atomic::Ordering::SeqCst);
    let code = watch_loop(
        &WatchOptions {
            context: &context,
            sitefile: file.as_deref(),
            arg_files: &arg_files,
            poll,
            plain,
            rebuild: Some(&take_rebuild),
            say: None,
        },
        &mut run_build,
        &mut on_started,
        &|| received().is_some() || quit(),
    )?;
    drop(keys.borrow_mut().take());
    live.close();
    if let Some(s) = server {
        s.close();
    }
    Ok(code)
}

/// A detached server's TLS configuration, from the PEM files its record names (read at every start).
fn worker_tls(state: &ServerState) -> Result<Option<Arc<rustls::ServerConfig>>> {
    let (Some(c), Some(k)) = (&state.tls_cert, &state.tls_key) else {
        return Ok(None);
    };
    let read = |f: &String| {
        std::fs::read(f).map_err(|e| SitefileError::plain(E_SERVER, format!("{f}: {e}")))
    };
    Ok(Some(crate::server::tls_config(&read(c)?, &read(k)?)?))
}

/// A detached server's checker: its verifiers and its htpasswd file, read again at every start.
fn worker_auth(state: &ServerState) -> Result<Option<Arc<crate::serve_auth::BasicAuth>>> {
    let mut all = state.auth.clone();
    if let Some(f) = &state.auth_file {
        let text = std::fs::read_to_string(f)
            .map_err(|e| SitefileError::plain(E_SERVER, format!("--auth-file {f}: {e}")))?;
        all.extend(crate::serve_auth::parse_htpasswd(&text, f)?);
    }
    Ok((!all.is_empty() || state.auth_file.is_some())
        .then(|| Arc::new(crate::serve_auth::BasicAuth::new(all))))
}

/// What [`watch_directory`] works on.
struct WatchedDirectory {
    store: Store,
    state: ServerState,
    live: Arc<LiveReload>,
    current: crate::server::SharedTree,
    modified: Arc<RwLock<Option<i64>>>,
    stop: Arc<std::sync::atomic::AtomicBool>,
}

/// `-d --watch`: scan the served directory (every [`crate::watch::POLL`], or the record's
/// `pollMs`) until `stop`, and once changes settle read it again: a good read is served and open
/// pages are told what changed; a failed one is logged, shown in open pages, and the last good
/// copy stays (port of `watchDirectory` in src/cli/serve-worker.ts).
fn watch_directory(w: WatchedDirectory, stamp: &dyn Fn(&str)) {
    let crate::servers::ServerSource::Dir { path } = &w.state.source else {
        return;
    };
    let root = std::path::PathBuf::from(path);
    let watched = crate::watch::Watched {
        dirs: vec![root],
        files: Vec::new(),
        ignored: vec![crate::watch::resolve_real(&w.store.home)],
    };
    let warn = |m: &str| stamp(&format!("warning: {m}"));
    let site_files = crate::server::routing_for(
        w.state.host_profile.as_deref(),
        w.state.html_handling.as_deref(),
    )
    .is_none_or(|p| p.site_files);
    let warnings_of = |t: &Tree| -> String {
        if site_files {
            crate::server::site_file_warnings(t, None).join("\n")
        } else {
            String::new()
        }
    };
    // The site-file warnings last logged: a re-read repeats them only when they change.
    let mut last_warnings = w
        .current
        .read()
        .map(|t| warnings_of(&t))
        .unwrap_or_default();
    let interval = w
        .state
        .poll_ms
        .map(Duration::from_millis)
        .unwrap_or(crate::watch::POLL);
    let mut last = watched.scan();
    let mut dirty_since: Option<std::time::Instant> = None;
    while !w.stop.load(Ordering::SeqCst) {
        std::thread::sleep(interval);
        let snap = watched.scan();
        if snap != last {
            last = snap;
            dirty_since = Some(std::time::Instant::now()); // (re)start the debounce
            continue;
        }
        if !dirty_since.is_some_and(|t| t.elapsed() >= crate::watch::DEBOUNCE) {
            continue;
        }
        dirty_since = None;
        stamp("Change detected, re-reading");
        w.live.send(crate::server::BUILDING_EVENT);
        let read = (|| -> Result<Tree> {
            let next = crate::servers::load_served_tree_with(
                &w.store,
                &w.state.source,
                &ServedTreeOptions {
                    keep_os_metadata: w.state.keep_os_metadata,
                    warn: Some(&warn),
                },
            )?;
            let n = next.len();
            stamp(&format!(
                "Read {n} file{} ({})",
                if n == 1 { "" } else { "s" },
                next.digest()
            ));
            let warnings = warnings_of(&next);
            if warnings != last_warnings && !warnings.is_empty() {
                for m in warnings.split('\n') {
                    warn(m);
                }
            }
            last_warnings = warnings;
            if site_files {
                check_site_files(&next, w.state.strict_site_files, &|_| {}, None)?;
            }
            Ok(next)
        })();
        match read {
            Ok(next) => {
                let Ok(mut t) = w.current.write() else { return };
                let event = crate::server::reload_event_for(
                    &t,
                    &next,
                    !w.state.no_css_inject,
                    w.state.navigate_to_changed,
                )
                .unwrap_or_else(|| crate::server::OK_EVENT.to_string());
                *t = Arc::new(next);
                drop(t);
                if let Ok(mut m) = w.modified.write() {
                    *m = served_last_modified(&w.store, &w.state.source);
                }
                w.live.send(&event);
            }
            Err(e) => {
                stamp(&format!("error[{}]: {}", e.code, e.message()));
                w.live.send(&crate::server::error_event(&e));
                stamp("Read failed; serving the last good copy");
            }
        }
        // a change during the read differs from `last` in the next scan: one follow-up read
    }
}

/// One line of a detached server's log: time-stamped text, or a JSON object with `--log-format json`.
fn stamp_line(json: bool, m: &str) {
    let ts = now_iso();
    if json {
        let line = if m.starts_with('{') {
            m.to_string()
        } else {
            crate::server::json_log_line(&ts, m)
        };
        out(&format!("{line}\n"));
    } else {
        out(&format!("{ts} {m}\n"));
    }
}

/// What [`watch_build`] needs from the worker.
struct WatchedBuild {
    state: ServerState,
    json: bool,
    live: Arc<LiveReload>,
    current: crate::server::SharedTree,
    modified: Arc<RwLock<Option<i64>>>,
    base: Arc<RwLock<Option<String>>>,
    rewrite_base: Arc<RwLock<Option<String>>>,
    /// Told once the first build has finished: only then does the server listen (#354).
    first: std::sync::mpsc::Sender<()>,
    stop: Arc<std::sync::atomic::AtomicBool>,
}

/// `-d --watch` on a build context (johnhenry/sitefile#306): build it in memory (like `serve
/// --watch`), then rebuild whenever the context, the Sitefile or a `--build-arg-file` changes,
/// until `stop`. A good build is served and open pages are told what changed; a failed one is
/// logged and shown in open pages, and the last good build stays. The server starts listening only
/// once the first build has finished (#354), signalled through `first`. Port of `watchBuild` in src/cli/serve-worker.ts.
fn watch_build(w: WatchedBuild) {
    let json = w.json;
    let stamp = move |m: &str| stamp_line(json, m);
    let crate::servers::ServerSource::Dir { path: context } = &w.state.source else {
        return;
    };
    let b = w.state.build.clone().unwrap_or_default();
    let css_inject = !w.state.no_css_inject;
    let navigate = w.state.navigate_to_changed;
    let site_files_on = crate::server::routing_for(
        w.state.host_profile.as_deref(),
        w.state.html_handling.as_deref(),
    )
    .is_none_or(|p| p.site_files);
    let warn = move |m: &str| stamp(&format!("warning: {m}"));
    let memo = crate::memo::watch_memo();
    // The site-file warnings last logged: a rebuild repeats them only when they change.
    let mut last_warnings = String::new();
    let mut run_build = || -> BuildOutcome {
        w.live.send(crate::server::BUILDING_EVENT);
        let mut attempt = || -> Result<(Tree, Option<String>, Option<String>)> {
            let mut options = BuildOptions {
                context_dir: context.clone(),
                sitefile: b.sitefile.clone(),
                build_args: collect_build_args(&b.build_arg_files, &b.build_args)?,
                ..Default::default()
            };
            options.target = b.target.clone();
            if b.no_lockfile {
                options.lockfile = LockfileSetting::Disabled;
            }
            if !b.no_cache {
                options.cache_dir = Some(super::cache::transform_cache_dir());
            }
            options.skip_base = true;
            options.keep_os_metadata = w.state.keep_os_metadata;
            options.memo = memo.clone();
            let notice: Callback = Arc::new(move |m: &str| stamp(m));
            options.on_notice = Some(notice);
            let warning: Callback = Arc::new(warn);
            options.on_warning = Some(warning);
            let r = build(&options)?;
            let n = r.output.len();
            stamp(&format!(
                "Built {n} file{} ({})",
                if n == 1 { "" } else { "s" },
                r.output.digest()
            ));
            if site_files_on {
                let shown = crate::server::site_file_warnings(&r.output, None);
                let text = shown.join("\n");
                if text != last_warnings {
                    for m in &shown {
                        warn(m);
                    }
                }
                last_warnings = text;
                check_site_files(&r.output, w.state.strict_site_files, &|_| {}, None)?;
            }
            let prod = production_url(&r.plan);
            Ok((r.output, r.plan.export_base, prod))
        };
        match attempt() {
            Ok((tree, export_base, prod)) => {
                if w.state.base.is_none() {
                    if let Ok(mut v) = w.base.write() {
                        *v = export_base_path(export_base.as_deref());
                    }
                }
                if w.state.rewrite_base.is_none() && !b.no_rewrite_base {
                    if let Ok(mut v) = w.rewrite_base.write() {
                        *v = prod;
                    }
                }
                let event = {
                    let Ok(mut t) = w.current.write() else {
                        return BuildOutcome {
                            code: 1,
                            wrote: Vec::new(),
                        };
                    };
                    let event = crate::server::reload_event_for(&t, &tree, css_inject, navigate)
                        .unwrap_or_else(|| crate::server::OK_EVENT.to_string());
                    *t = Arc::new(tree);
                    event
                };
                if let Ok(mut m) = w.modified.write() {
                    *m = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .ok()
                        .map(|d| d.as_secs() as i64);
                }
                w.live.send(&event);
                BuildOutcome {
                    code: 0,
                    wrote: Vec::new(),
                }
            }
            Err(e) => {
                if e.code == E_USAGE {
                    stamp(&format!("error: {}", e.detail));
                } else {
                    stamp(&format!("error[{}]: {}", e.code, e.message()));
                }
                // pages show it (and pages opened later get it on connect)
                w.live.send(&crate::server::error_event(&e));
                BuildOutcome {
                    code: 1,
                    wrote: Vec::new(),
                }
            }
        }
    };
    let mut on_started = || -> Result<()> {
        let _ = w.first.send(());
        Ok(())
    };
    let say = move |line: &str, _: bool| stamp(line.strip_suffix('\n').unwrap_or(line));
    let arg_files = b.build_arg_files.clone();
    let stop = w.stop.clone();
    let r = watch_loop(
        &WatchOptions {
            context,
            sitefile: b.sitefile.as_deref(),
            arg_files: &arg_files,
            poll: w.state.poll_ms.map(Duration::from_millis),
            plain: false,
            rebuild: None,
            say: Some(&say),
        },
        &mut run_build,
        &mut on_started,
        &|| stop.load(Ordering::SeqCst),
    );
    if let Err(e) = r {
        stamp(&format!("error[{}]: {}", e.code, e.message()));
    }
}

/// `sitefile __serve-worker <id>`: the detached server process.
pub fn serve_worker(id: &str) -> i32 {
    // Out of the environment before anything else runs (crate::identity).
    let identity_key = crate::identity::take_key_from_env();
    let reg = match ServerRegistry::open(None) {
        Ok(r) => r,
        Err(e) => {
            err(&format!("{e}\n"));
            return 1;
        }
    };
    let state = match reg.read(id) {
        Ok(Some(s)) => s,
        Ok(None) => {
            err(&format!("error[E_SERVER]: no state for server '{id}'\n"));
            return 1;
        }
        Err(e) => {
            err(&format!("{e}\n"));
            return 1;
        }
    };
    // `--log-format json`: every line is a JSON object.
    let json = state.log_format.as_deref() == Some("json");
    let stamp = move |m: &str| stamp_line(json, m);
    catch_signals();
    // --stop-after: the record's expiry.
    let left_ms = state
        .expires
        .as_deref()
        .and_then(super::common::parse_iso)
        .map(|ms| {
            ms - std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0)
        });
    let deadline = left_ms
        .filter(|l| *l > 0)
        .map(|l| std::time::Instant::now() + Duration::from_millis(l as u64));
    // `-d --watch`: the directory is re-read (or the context rebuilt) on change and open pages
    // reload (or swap stylesheets).
    let watching = state.watch && matches!(state.source, crate::servers::ServerSource::Dir { .. });
    // `-d --watch` on a build context (#306): built in memory by watch_build, served from an
    // empty tree until the first build finishes.
    let building = watching && state.build.is_some();
    // `-d --reload` (without --watch too): the script and stream, so open pages reload after a
    // restart.
    let live = (watching || state.reload.is_some()).then(|| {
        LiveReload::with_options(&crate::server::LiveReloadOptions {
            reset_service_workers: !state.keep_service_workers,
            css_inject: !state.no_css_inject,
            console: state.console,
            overlay: !state.no_overlay,
            navigate_to_changed: state.navigate_to_changed,
            morph: state.reload.as_deref() != Some("full"),
            sync: state
                .sync
                .as_deref()
                .and_then(crate::server::SyncMode::parse),
        })
    });
    let current: crate::server::SharedTree = Arc::new(RwLock::new(Arc::new(Tree::empty())));
    // A bucket server's files read so far: a reload reads only what changed and shares the rest.
    let bucket_cache = Arc::new(std::sync::Mutex::new(crate::bucket::BucketReadCache::new()));
    let modified: Arc<RwLock<Option<i64>>> = Arc::new(RwLock::new(None));
    // A build context's `--base` / `--rewrite-base`, else what the last good build gives.
    let base: Arc<RwLock<Option<String>>> = Arc::new(RwLock::new(state.base.clone()));
    let rewrite_base: Arc<RwLock<Option<String>>> =
        Arc::new(RwLock::new(state.rewrite_base.clone()));
    let stop_watch = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut watcher: Option<std::thread::JoinHandle<()>> = None;
    let started = (|| -> Result<crate::server::ListeningServer> {
        if left_ms.is_some_and(|l| l <= 0) {
            return Err(SitefileError::plain(
                E_SERVER,
                format!(
                    "server expired at {} (--stop-after)",
                    state.expires.as_deref().unwrap_or("")
                ),
            ));
        }
        // A build context (#354): the first build runs before the server listens, so no request is
        // answered from the empty tree and the record is ready only once the site is there.
        let mut first_built = None;
        if let (true, Some(live)) = (building, live.as_ref()) {
            let (first, built) = std::sync::mpsc::channel::<()>();
            let ctx = WatchedBuild {
                state: state.clone(),
                json,
                live: live.clone(),
                current: current.clone(),
                modified: modified.clone(),
                base: base.clone(),
                rewrite_base: rewrite_base.clone(),
                first,
                stop: stop_watch.clone(),
            };
            watcher = Some(std::thread::spawn(move || watch_build(ctx)));
            first_built = Some(built);
        }
        let warn = |m: &str| stamp(&format!("warning: {m}"));
        let site = if building {
            crate::servers::ServedSite {
                tree: Tree::empty(),
                content: None,
            }
        } else {
            load_served_site_cached(
                &reg.store,
                &state.source,
                &ServedTreeOptions {
                    keep_os_metadata: state.keep_os_metadata,
                    warn: Some(&warn),
                },
                &bucket_cache,
            )?
        };
        let tree = site.tree;
        let routing = crate::server::routing_for(
            state.host_profile.as_deref(),
            state.html_handling.as_deref(),
        );
        if !building && routing.is_none_or(|p| p.site_files) {
            check_site_files(
                &tree,
                state.strict_site_files,
                &warn,
                site.content.as_deref(),
            )?;
        }
        if !building {
            if let Ok(mut m) = modified.write() {
                *m = served_last_modified(&reg.store, &state.source);
            }
        }
        let n = tree.len();
        if let Ok(mut t) = current.write() {
            *t = Arc::new(tree);
        }
        if let Some(built) = &first_built {
            // Until the first build is done (good or failed) nothing listens. The sender is dropped
            // when the build loop ends without one, which is a failure.
            loop {
                match built.recv_timeout(Duration::from_millis(50)) {
                    Ok(()) => break,
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                        if received().is_some() {
                            return Err(SitefileError::plain(
                                E_SERVER,
                                "stopped before the first build finished",
                            ));
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                        return Err(SitefileError::plain(
                            E_SERVER,
                            "the first build did not finish",
                        ));
                    }
                }
            }
        }
        let n = current.read().map(|t| t.len()).unwrap_or(n);
        let log: crate::server::LogFn = Arc::new(stamp);
        // `serve -d --attach` (#374): loaded and checked before anything listens, from the record;
        // a bare name is looked up in the served image.
        let attachments = if state.attach.is_empty() {
            None
        } else {
            let labels = match &state.source {
                crate::servers::ServerSource::Image { image_id } => {
                    Some(reg.store.details(image_id)?.config.labels)
                }
                _ => None,
            };
            let tree = current.read().map(|t| t.clone()).unwrap_or_default();
            attachments_from(
                &state.attach,
                state.attach_memory,
                state.attach_timeout,
                &warn,
                &|m| stamp(&format!("note: {m}")),
                log.clone(),
                labels
                    .as_ref()
                    .map(|labels| crate::attach::ImageSuggestions {
                        labels,
                        tree: &tree,
                    }),
            )?
        };
        let server = listen_shared(
            current.clone(),
            SiteServerOptions {
                attachments,
                spa: state.spa,
                spa_exclude: state.spa_exclude.clone(),
                spa_fallback: state.spa_fallback.clone(),
                base: if building {
                    Some(Arc::new({
                        let base = base.clone();
                        move || base.read().ok().and_then(|b| b.clone())
                    }))
                } else {
                    state
                        .base
                        .clone()
                        .map(|b| -> crate::server::BaseFn { Arc::new(move || Some(b.clone())) })
                },
                rewrite_base: if building {
                    Some(Arc::new({
                        let rb = rewrite_base.clone();
                        move || rb.read().ok().and_then(|b| b.clone())
                    }))
                } else {
                    state
                        .rewrite_base
                        .clone()
                        .map(|b| -> crate::server::BaseFn { Arc::new(move || Some(b.clone())) })
                },
                profile: crate::server::routing_for(
                    state.host_profile.as_deref(),
                    state.html_handling.as_deref(),
                ),
                country: state.country.clone(),
                log: Some(log),
                server_id: Some(id.to_string()),
                identity_key,
                live_reload: live.clone(),
                last_modified: Some(Arc::new({
                    let modified = modified.clone();
                    move || modified.read().ok().and_then(|m| *m)
                })),
                warn: live.as_ref().map(|_| -> crate::server::LogFn {
                    Arc::new(move |m: &str| stamp(&format!("warning: {m}")))
                }),
                allowed_hosts: Some(state.allowed_hosts.clone()),
                cors: state.cors,
                isolate: state.isolate.clone(),
                cache: state.cache.clone(),
                log_json: json,
                log_ip: state.log_ip,
                quiet: state.quiet,
                auth: worker_auth(&state)?,
                max_connections_per_ip: state.max_connections_per_ip,
                limit_loopback: false,
                hide_base: state.hide_base,
                ip_rules: (state.allow_ip.is_some() || state.deny_ip.is_some()).then(|| {
                    let parse = |v: &Option<Vec<String>>| -> Vec<crate::server::Cidr> {
                        v.iter()
                            .flatten()
                            .filter_map(|t| crate::server::parse_cidr(t))
                            .collect()
                    };
                    crate::server::IpRules {
                        allow: parse(&state.allow_ip),
                        deny: parse(&state.deny_ip),
                    }
                }),
                noindex: !(state.bind.host == "localhost"
                    || state.bind.host == "::1"
                    || state.bind.host.starts_with("127.")),
                client_info: true,
                tls: worker_tls(&state)?,
                compress: state.compress,
                gzip_cache: Default::default(),
                throttle: state
                    .throttle
                    .as_deref()
                    .and_then(crate::server::parse_throttle),
                mime: state.mime.as_ref().map(|m| {
                    Arc::new(
                        m.iter()
                            .filter_map(|(k, v)| v.as_str().map(|t| (k.clone(), t.to_string())))
                            .collect(),
                    )
                }),
                content: site.content,
                ..Default::default()
            },
            &state.bind.host,
            state.bind.port,
        )?;
        let (host, port) = (server.host.clone(), server.port);
        reg.update(id, |s| {
            s.pid = std::process::id() as i64;
            s.host = host.clone();
            s.port = port;
            s.ready = true;
            s.error = None;
        })?;
        let shown_base = if building {
            base.read().ok().and_then(|b| b.clone())
        } else {
            state.base.clone()
        };
        let url = site_url(&host, port, shown_base.as_deref(), state.tls_cert.is_some());
        if json {
            stamp(&crate::server::started_log_line(
                &now_iso(),
                &state.image,
                n,
                &url,
            ));
        } else {
            stamp(&format!("serving {} ({n} files) at {url}", state.image));
        }
        Ok(server)
    })();
    match started {
        Ok(server) => {
            let watcher = watcher.or_else(|| {
                live.as_ref().filter(|_| watching && !building).map(|live| {
                    let ctx = WatchedDirectory {
                        store: reg.store.clone(),
                        state: state.clone(),
                        live: live.clone(),
                        current: current.clone(),
                        modified: modified.clone(),
                        stop: stop_watch.clone(),
                    };
                    std::thread::spawn(move || watch_directory(ctx, &stamp))
                })
            });
            // A bucket is followed on its own (a request after a change sees the new files within a
            // second); with `--reload` the open pages reload as well.
            let follower = match &state.source {
                crate::servers::ServerSource::Bucket { name, .. } => {
                    let (name, state, store) = (name.clone(), state.clone(), reg.store.clone());
                    let (current, modified, live) =
                        (current.clone(), modified.clone(), live.clone());
                    let (stop, bucket_cache) = (stop_watch.clone(), bucket_cache.clone());
                    Some(std::thread::spawn(move || {
                        let warn = move |m: &str| stamp(&format!("warning: {m}"));
                        let mut reload = || -> Result<()> {
                            let next = load_served_site_cached(
                                &store,
                                &state.source,
                                &ServedTreeOptions {
                                    keep_os_metadata: state.keep_os_metadata,
                                    warn: Some(&warn),
                                },
                                &bucket_cache,
                            )?
                            .tree;
                            let cur = current.read().map(|t| t.clone()).unwrap_or_default();
                            if next.digest() == cur.digest() {
                                return Ok(());
                            }
                            if crate::server::routing_for(
                                state.host_profile.as_deref(),
                                state.html_handling.as_deref(),
                            )
                            .is_none_or(|p| p.site_files)
                            {
                                check_site_files(&next, state.strict_site_files, &warn, None)?;
                            }
                            let event = live.as_ref().map(|_| {
                                crate::server::reload_event_for(
                                    &cur,
                                    &next,
                                    !state.no_css_inject,
                                    state.navigate_to_changed,
                                )
                                .unwrap_or_else(|| crate::server::OK_EVENT.to_string())
                            });
                            let n = next.len();
                            if let Ok(mut t) = current.write() {
                                *t = Arc::new(next);
                            }
                            if let Ok(mut m) = modified.write() {
                                *m = served_last_modified(&store, &state.source);
                            }
                            if let (Some(l), Some(e)) = (&live, event) {
                                l.send(&e);
                            }
                            stamp(&format!("Re-read {} ({n} files)", state.image));
                            Ok(())
                        };
                        let mut on_error = |e: &SitefileError| {
                            stamp(&format!(
                                "warning: error[{}]: {}; serving the last good copy",
                                e.code,
                                e.message()
                            ))
                        };
                        crate::bucket::follow_bucket(
                            &store,
                            &name,
                            &stop,
                            Duration::from_millis(crate::bucket::BUCKET_POLL_MS),
                            Duration::from_millis(1000),
                            &mut reload,
                            &mut on_error,
                        );
                    }))
                }
                _ => None,
            };
            match wait_for_signal_until(deadline) {
                Some(sig) if json => stamp(&crate::server::stopped_log_line(&now_iso(), sig)),
                Some(sig) => stamp(&format!("received {sig}, shutting down")),
                None if json => stamp(&crate::server::stopped_log_line(&now_iso(), "expired")),
                None => stamp("--stop-after reached, shutting down"),
            }
            stop_watch.store(true, Ordering::SeqCst);
            if let Some(w) = watcher {
                let _ = w.join();
            }
            if let Some(f) = follower {
                let _ = f.join();
            }
            if let Some(live) = &live {
                live.close();
            }
            let (tx, rx) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                server.close();
                let _ = tx.send(());
            });
            let _ = rx.recv_timeout(Duration::from_secs(3));
            let _ = reg.update(id, |s| s.ready = false);
            0
        }
        Err(e) => {
            stop_watch.store(true, Ordering::SeqCst);
            let message = format!("error[{}]: {}", e.code, e.message());
            let ts = now_iso();
            if json {
                err(&format!(
                    "{}\n",
                    crate::server::json_log_line(&ts, &message)
                ));
            } else {
                err(&format!("{ts} {message}\n"));
            }
            let _ = reg.update(id, |s| {
                s.pid = 0;
                s.ready = false;
                s.error = Some(message.clone());
            });
            1
        }
    }
}

// ------------------------------------------------------------ servers

const PS_OPTS: &[OptSpec] = &[flag_s("all", 'a'), flag("json")];
pub const PS: Command = Command {
    name: "servers",
    summary: "list site servers (also: server ls)",
    usage: "servers [-a] [--json]",
    description: "List running site servers (-a: also exited ones). A server is running only if its process is alive\nand its port answers; stale entries show as exited. A record written by another runtime is always listed,\nas unmanaged: sitefile never stops, restarts or removes it.",
    flags: &["-a, --all   include exited servers", "--json      machine-readable output"],
    options: PS_OPTS,
    run: run_ps,
};

fn run_ps(v: &Parsed) -> Result<i32> {
    require_args(&v.positionals, 0, 0, "no arguments")?;
    let reg = ServerRegistry::open(None)?;
    let views: Vec<_> = reg
        .all()?
        .iter()
        .map(|s| reg.view(s))
        .filter(|s| v.flag("all") || s.status == "running")
        .collect();
    // Records of another runtime: sitefile cannot tell whether they run, so they are always listed, and never acted on.
    let foreign = reg.foreign()?;
    if v.flag("json") {
        // 'site' is the image reference or directory being served.
        let mut arr: Vec<Value> = views
            .iter()
            .map(|s| {
                let mut m = Map::new();
                if let Ok(Value::Object(st)) = serde_json::to_value(&s.state) {
                    for (k, val) in st {
                        // Credentials never leave the record: a server that needs them shows auth: true.
                        if k != "image" && k != "auth" {
                            m.insert(k, val);
                        }
                    }
                }
                m.insert("status".into(), Value::String(s.status.into()));
                m.insert("url".into(), Value::String(s.url.clone()));
                // A server bound to all interfaces also lists the URLs other machines use.
                let net = if s.status == "running" {
                    crate::server::network_urls(&s.state.host, s.state.port)
                        .into_iter()
                        .map(|u| crate::server::with_scheme(u, s.state.tls_cert.is_some()))
                        .collect()
                } else {
                    Vec::new()
                };
                if !net.is_empty() {
                    m.insert(
                        "networkUrls".into(),
                        Value::Array(net.into_iter().map(Value::String).collect()),
                    );
                }
                if !s.state.auth.is_empty() || s.state.auth_file.is_some() {
                    m.insert("auth".into(), Value::Bool(true));
                }
                // An attachment's config may hold keys: listed without it (#374).
                if !s.state.attach.is_empty() {
                    m.insert(
                        "attach".into(),
                        Value::Array(
                            s.state
                                .attach
                                .iter()
                                .map(|a| crate::attach::attach_record(a, false))
                                .collect(),
                        ),
                    );
                }
                m.insert("site".into(), Value::String(s.state.image.clone()));
                Value::Object(m)
            })
            .collect();
        arr.extend(foreign.iter().map(|s| {
            let mut m = Map::new();
            m.insert("id".into(), Value::String(s.id.clone()));
            m.insert("name".into(), Value::String(s.name.clone()));
            m.insert("runtime".into(), Value::String(s.runtime.clone()));
            m.insert("status".into(), Value::String("unmanaged".into()));
            if let Some(site) = &s.site {
                m.insert("site".into(), Value::String(site.clone()));
            }
            Value::Object(m)
        }));
        out(&(pretty_json(&Value::Array(arr)) + "\n"));
        return Ok(0);
    }
    let mut rows = vec![["NAME", "SITE", "URL", "STATUS", "ID"]
        .iter()
        .map(|s| s.to_string())
        .collect::<Vec<_>>()];
    for s in &views {
        rows.push(vec![
            s.state.name.clone(),
            s.state.image.clone(),
            if s.url.is_empty() {
                "-".into()
            } else {
                s.url.clone()
            },
            s.status.to_string(),
            s.state.id.clone(),
        ]);
    }
    for s in &foreign {
        rows.push(vec![
            s.name.clone(),
            s.site.clone().unwrap_or_else(|| "-".into()),
            "-".into(),
            format!("unmanaged (runtime {})", s.runtime),
            s.id.clone(),
        ]);
    }
    out(&table(&rows));
    Ok(0)
}

pub fn grace_of(v: &Parsed) -> Result<Duration> {
    let Some(t) = v.str("time") else {
        return Ok(Duration::from_secs(5));
    };
    let n = js_to_number(t);
    if !n.is_finite() || n < 0.0 {
        return usage("--time expects a number of seconds");
    }
    Ok(Duration::from_secs_f64(n))
}

/// Run `f` for each target; print each failure and keep going.
fn each_target(
    reg: &ServerRegistry,
    keys: &[String],
    f: impl Fn(&ServerState) -> Result<String>,
) -> Result<i32> {
    let mut failed = false;
    for key in keys {
        match reg.find(key).and_then(|s| f(&s)) {
            Ok(line) => out(&format!("{line}\n")),
            Err(e) => {
                err(&format!("error[{}]: {}\n", e.code, e.message()));
                failed = true;
            }
        }
    }
    Ok(if failed { 1 } else { 0 })
}

const TIME_OPTS: &[OptSpec] = &[string("time")];
pub const STOP: Command = Command {
    name: "stop",
    summary: "stop running site servers",
    usage: "server stop [--time secs] <name|id>...",
    description: "Send SIGTERM, wait up to --time seconds (default 5), then SIGKILL. Stopping an exited server is a no-op.",
    flags: &["--time <secs>   grace period before SIGKILL (default 5)"],
    options: TIME_OPTS,
    run: run_stop,
};

fn run_stop(v: &Parsed) -> Result<i32> {
    require_args(&v.positionals, 1, usize::MAX, "a server id or name")?;
    let reg = ServerRegistry::open(None)?;
    let grace = grace_of(v)?;
    each_target(&reg, &v.positionals, |s| {
        stop_server(&reg, s, grace)?;
        Ok(s.name.clone())
    })
}

const RM_OPTS: &[OptSpec] = &[flag_s("force", 'f')];
pub const RM: Command = Command {
    name: "rm",
    summary: "remove site servers",
    usage: "server rm [-f] <name|id>...",
    description: "Delete the record and log of exited servers. Running servers are refused unless -f, which stops them first.",
    flags: &["-f, --force   stop and remove running servers"],
    options: RM_OPTS,
    run: run_rm,
};

fn run_rm(v: &Parsed) -> Result<i32> {
    require_args(&v.positionals, 1, usize::MAX, "a server id or name")?;
    let reg = ServerRegistry::open(None)?;
    let force = v.flag("force");
    each_target(&reg, &v.positionals, |s| {
        if is_running(s) {
            if !force {
                return Err(SitefileError::plain(
                    E_SERVER,
                    format!("{} is running; stop it first or use -f", s.name),
                ));
            }
            stop_server(&reg, s, Duration::from_secs(5))?;
        }
        reg.remove(&s.id)?;
        Ok(s.name.clone())
    })
}

const LOGS_OPTS: &[OptSpec] = &[flag_s("follow", 'f'), string_s("tail", 'n'), flag("json")];
pub const LOGS: Command = Command {
    name: "logs",
    summary: "show a server's access log",
    usage: "server logs [-f] [-n lines] [--json] <name|id>",
    description: "Print the log of a detached server: one line per request (\"METHOD /path STATUS BYTES MSms\").",
    flags: &["-f, --follow    keep printing new lines until Ctrl-C", "-n, --tail <n>  only the last n lines", "--json          one JSON object per line (text lines of older servers are converted)"],
    options: LOGS_OPTS,
    run: run_logs,
};

/// The last n lines of text, each newline-terminated; a trailing newline is not an extra empty line.
pub fn tail_lines(text: &str, n: usize) -> String {
    let mut lines: Vec<&str> = text.split('\n').collect();
    if lines.last() == Some(&"") {
        lines.pop();
    }
    let keep = if n == 0 {
        &[][..]
    } else {
        &lines[lines.len().saturating_sub(n)..]
    };
    keep.iter().map(|l| format!("{l}\n")).collect()
}

fn run_logs(v: &Parsed) -> Result<i32> {
    use std::io::{Read, Seek, SeekFrom};
    require_args(&v.positionals, 1, 1, "a server id or name")?;
    let reg = ServerRegistry::open(None)?;
    let s = reg.find(&v.positionals[0])?;
    let raw = std::fs::read(&s.log_file).unwrap_or_default();
    let offset = raw.len() as u64;
    let mut text = String::from_utf8_lossy(&raw).into_owned();
    if let Some(tail) = v.str("tail") {
        let n = js_to_number(tail);
        if !super::common::is_safe_integer(n) || n < 0.0 {
            return usage("--tail expects a non-negative integer");
        }
        text = tail_lines(&text, n as usize);
    }
    let json = v.flag("json");
    let mut carry = String::new();
    // Write log bytes; with --json, whole lines only, each converted.
    let mut emit = |chunk: &str| {
        if !json {
            out(chunk);
            return;
        }
        carry.push_str(chunk);
        let Some(last) = carry.rfind('\n') else {
            return;
        };
        let whole: String = carry[..last]
            .split('\n')
            .map(|l| format!("{}\n", crate::server::log_line_as_json(l)))
            .collect();
        carry = carry[last + 1..].to_string();
        out(&whole);
    };
    emit(&text);
    if !v.flag("follow") {
        drop(emit);
        if json && !carry.is_empty() {
            out(&format!("{}\n", crate::server::log_line_as_json(&carry)));
        }
        return Ok(0);
    }
    catch_signals();
    let mut pos = offset;
    while received().is_none() {
        std::thread::sleep(Duration::from_millis(150));
        let Ok(mut f) = std::fs::File::open(&s.log_file) else {
            continue;
        };
        let size = f.metadata().map(|m| m.len()).unwrap_or(0);
        if size < pos {
            pos = 0;
        }
        if size > pos {
            let mut buf = vec![0u8; (size - pos) as usize];
            if f.seek(SeekFrom::Start(pos)).is_ok() && f.read_exact(&mut buf).is_ok() {
                pos = size;
                emit(&String::from_utf8_lossy(&buf));
            }
        }
    }
    Ok(0)
}

pub const RESTART: Command = Command {
    name: "restart",
    summary: "restart a site server",
    usage: "server restart [--time secs] <name|id>",
    description: "Stop the server if it is running, then start it again with the same name, image and bind address.\nImages are served by the same image ID; a directory or archive file is re-read.",
    flags: &["--time <secs>   grace period before SIGKILL (default 5)"],
    options: TIME_OPTS,
    run: run_restart,
};

fn run_restart(v: &Parsed) -> Result<i32> {
    require_args(&v.positionals, 1, 1, "a server id or name")?;
    let reg = ServerRegistry::open(None)?;
    let s = reg.find(&v.positionals[0])?;
    let up = restart_detached(&reg, &s, grace_of(v)?, None)?;
    out(&format!(
        "Restarted {} ({}) serving {} at {}\n{}",
        up.name,
        up.id,
        up.image,
        site_url(&up.host, up.port, up.base.as_deref(), up.tls_cert.is_some()),
        network_lines(&up.host, up.port, up.base.as_deref(), up.tls_cert.is_some())
    ));
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::servers::Bind;

    #[test]
    fn publish_specs() {
        assert_eq!(
            parse_publish(None).unwrap(),
            Bind {
                host: "127.0.0.1".into(),
                port: 0
            }
        );
        assert_eq!(parse_publish(Some("8080")).unwrap().port, 8080);
        assert_eq!(
            parse_publish(Some("localhost:80")).unwrap().host,
            "127.0.0.1"
        );
        assert_eq!(parse_publish(Some("[::1]:80")).unwrap().host, "::1");
        assert_eq!(parse_publish(Some("0.0.0.0:1")).unwrap().host, "0.0.0.0");
        assert!(parse_publish(Some("99999"))
            .unwrap_err()
            .detail
            .contains("out of range"));
        assert!(parse_publish(Some("example.com:80"))
            .unwrap_err()
            .detail
            .contains("must be an IP"));
        assert!(parse_publish(Some("::1:80")).is_err());
    }
}

#[cfg(test)]
mod tail_tests {
    use super::tail_lines;

    #[test]
    fn tail_with_and_without_trailing_newline() {
        assert_eq!(tail_lines("a\nb\nc\n", 2), "b\nc\n");
        assert_eq!(tail_lines("a\nb\nc", 2), "b\nc\n");
        assert_eq!(tail_lines("a\nb\nc", 10), "a\nb\nc\n");
        assert_eq!(tail_lines("a\nb\nc\n", 0), "");
        assert_eq!(tail_lines("", 3), "");
        assert_eq!(tail_lines("a\n\n", 1), "\n");
    }
}
