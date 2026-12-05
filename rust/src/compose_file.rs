//! A Compose file as `sitefile up`, `down` and `ps` read it (port of
//! `src/compose-file.ts`, issue #344): the subset of Compose that means
//! something for a site.
//!
//! ```yaml
//! services:
//!   docs:
//!     image: docs:1                       # a site image from the local store
//!     ports: ["8081:80"]                  # [host:][published:]target; the target port has no meaning here
//!     labels:
//!       dev.sitefile.serve.spa: "true"    # as serve --spa
//!   app:
//!     build: ./app                        # a context with a recipe: built, served and rebuilt on change
//!   notes:
//!     image: nginx:alpine                 # what a container engine would run; never pulled here
//!     volumes: ["./notes:/usr/share/nginx/html:ro"]   # a folder (or archive file) served as it is
//!     labels:
//!       dev.sitefile.site: "true"
//!   db:
//!     image: postgres:16                  # not a site: left for a container engine
//! ```
//!
//! Whether a service is a site can depend on the image store and on the build
//! context, so [`is_site`] takes the store (issue #378: the one rule `up`, `ps`
//! and an embedder use); the keys that describe a site are then read strictly
//! by [`compose_site`], and a service that is not a site is never checked
//! beyond its name, labels, profiles and dependencies. What `up`, `down` and
//! `ps` do with the file is `compose_up.rs`.
//!
//! Labels sitefile does not know (anything outside `dev.sitefile.*`) are kept
//! on [`ComposeService::labels`], in file order, so that a caller can show
//! them; this is intended and stable.

use crate::error::{ErrorCode::*, Result, SitefileError};
use crate::servers::Bind;
use crate::store::Store;
use crate::values::js_string_of;
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

pub const COMPOSE_FILES: [&str; 4] = [
    "compose.yaml",
    "compose.yml",
    "docker-compose.yaml",
    "docker-compose.yml",
];

/// `true`: a site, whatever the image store says; `false`: never a site.
pub const LABEL_SITE: &str = "dev.sitefile.site";
/// `true` | `false`, as `serve --spa`.
pub const LABEL_SPA: &str = "dev.sitefile.serve.spa";
/// `true` or `require-corp`, `credentialless`, `false`, as `serve --isolate [--coep …]`.
pub const LABEL_ISOLATE: &str = "dev.sitefile.serve.isolate";
/// `true` or `morph`, `full`, `false`, as `serve --reload […]`.
pub const LABEL_RELOAD: &str = "dev.sitefile.serve.reload";

/// What `up --export compose` writes beside a folder's bind mount so that the file is a valid
/// Compose project for a container engine (issue #358): a stock static file server and its web
/// root. sitefile serves the bind mount itself and never pulls or runs the image.
pub const COMPOSE_FOLDER_IMAGE: &str = "nginx:alpine";
pub const COMPOSE_FOLDER_TARGET: &str = "/usr/share/nginx/html";
/// The port the stock image listens on.
pub const COMPOSE_FOLDER_PORT: u16 = 80;

const LABEL_NAMES: [&str; 4] = [LABEL_SITE, LABEL_SPA, LABEL_ISOLATE, LABEL_RELOAD];
const LABEL_PREFIX: &str = "dev.sitefile.";

/// Top-level keys that are read (`services`), carry no behaviour (`name`, `version`) or belong to a container engine.
const TOP_KEYS: [&str; 7] = [
    "services", "name", "version", "volumes", "networks", "configs", "secrets",
];
/// The keys of a service that mean something for a site.
const SERVICE_KEYS: [&str; 7] = [
    "image",
    "build",
    "ports",
    "labels",
    "profiles",
    "depends_on",
    "volumes",
];
const BUILD_KEYS: [&str; 4] = ["context", "dockerfile", "target", "args"];

#[derive(Debug, Clone, PartialEq)]
pub struct ComposeService {
    pub name: String,
    /// The directory its relative paths are resolved against: the file's, or an included file's
    /// project directory.
    pub dir: PathBuf,
    /// The service as written.
    pub raw: Map<String, Value>,
    /// `image` as written.
    pub image: Option<String>,
    /// The `dev.sitefile.site` label: true, false, or None when absent.
    pub site: Option<bool>,
    /// Label name → value, in file order (a value that is not a string or boolean is None).
    pub labels: Vec<(String, Option<String>)>,
    pub profiles: Vec<String>,
    /// Names of services of this file, in the order written.
    pub depends_on: Vec<String>,
}

impl ComposeService {
    /// The value of a label: `None` when the service has no such label, `Some(None)` when its value
    /// is neither a string nor a boolean. A later entry wins.
    pub fn label(&self, name: &str) -> Option<&Option<String>> {
        // A later entry of a list wins, as a Map's set does.
        self.labels
            .iter()
            .rev()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ComposeFile {
    /// The file as given (for messages).
    pub label: String,
    /// The top-level `name` (the project's name), when it is a string; `None` otherwise and for a
    /// file read for its names only.
    pub name: Option<String>,
    /// The directory relative paths are resolved against.
    pub dir: PathBuf,
    pub services: Vec<ComposeService>,
    /// Top-level keys that are not read, in file order (`x-*` extension fields are not listed).
    pub ignored: Vec<String>,
    /// Variables the file uses that are not set and have no default, in the order met
    /// (`compose_env.rs`).
    pub unset: Vec<String>,
    /// `COMPOSE_PROFILES` from the environment or the env file.
    pub compose_profiles: Option<String>,
}

/// The build of a site service: `build: ./context` or `build: { context, dockerfile, target, args }`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ComposeBuild {
    /// As written (default `.`), relative to the file.
    pub context: String,
    /// `dockerfile`: the recipe file, relative to the context (None: the context's recipe).
    pub recipe: Option<String>,
    pub target: Option<String>,
    /// `NAME=value`, or a bare `NAME` (a null value: taken from the environment), as `--build-arg`.
    pub args: Vec<String>,
}

/// What a site service asks for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ComposeSite {
    pub name: String,
    /// The directory `folder` and `build.context` are relative to.
    pub dir: PathBuf,
    pub image: Option<String>,
    pub build: Option<ComposeBuild>,
    /// The folder (or archive file) under `volumes`, as written, relative to the file.
    pub folder: Option<String>,
    /// `[host:]port` for `serve -p`; None: 127.0.0.1 and a free port.
    pub publish: Option<String>,
    pub spa: bool,
    /// `require-corp` or `credentialless`.
    pub isolate: Option<String>,
    /// `full` or `morph`.
    pub reload: Option<String>,
    /// Keys of the service that are not read, in file order (`build.<key>` for one inside `build`).
    pub ignored: Vec<String>,
}

fn fail<T>(label: &str, detail: impl AsRef<str>) -> Result<T> {
    Err(SitefileError::plain(
        E_DATA,
        format!("{label}: {}", detail.as_ref()),
    ))
}

fn is_path(s: &str) -> bool {
    s == "." || s == ".." || s.starts_with("./") || s.starts_with("../") || s.starts_with('/')
}

fn is_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

/// `^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$`
fn is_name(n: &str) -> bool {
    let b = n.as_bytes();
    !b.is_empty()
        && b.len() <= 63
        && b[0].is_ascii_alphanumeric()
        && b.iter()
            .all(|&c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-'))
}

fn present(v: Option<&Value>) -> Option<&Value> {
    v.filter(|x| !x.is_null())
}

/// A JavaScript safe integer that is not negative.
fn safe_integer(n: &serde_json::Number) -> bool {
    n.as_f64()
        .is_some_and(|f| f >= 0.0 && f.fract() == 0.0 && f <= 9_007_199_254_740_991.0)
}

/// Whether a parsed file is a Compose file: a mapping with `services` and no `servers`.
pub fn is_compose_definition(value: &Value) -> bool {
    matches!(value, Value::Object(m) if m.contains_key("services") && !m.contains_key("servers"))
}

fn labels_of(raw: Option<&Value>) -> Option<Vec<(String, Option<String>)>> {
    let mut out = Vec::new();
    match present(raw) {
        None => {}
        Some(Value::Array(items)) => {
            for item in items {
                let Value::String(item) = item else {
                    return None;
                };
                match item.split_once('=') {
                    Some((k, v)) => out.push((k.to_string(), Some(v.to_string()))),
                    None => out.push((item.clone(), Some(String::new()))),
                }
            }
        }
        Some(Value::Object(m)) => {
            for (k, v) in m {
                let value = match v {
                    Value::Array(_) | Value::Object(_) => return None,
                    Value::String(s) => Some(s.clone()),
                    Value::Bool(b) => Some(b.to_string()),
                    Value::Null => Some(String::new()),
                    Value::Number(_) => None,
                };
                out.push((k.clone(), value));
            }
        }
        Some(_) => return None,
    }
    Some(out)
}

fn names_of(raw: Option<&Value>) -> Option<Vec<String>> {
    match present(raw) {
        None => Some(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|x| match x {
                Value::String(s) if !s.is_empty() => Some(s.clone()),
                _ => None,
            })
            .collect(),
        Some(_) => None,
    }
}

/// Check the shape of a parsed Compose file.
pub fn parse_compose_definition(value: &Value, label: &str, dir: &Path) -> Result<ComposeFile> {
    parse_compose_definition_in(value, label, dir, &[])
}

/// A Compose file read for the names of its services only, with nothing checked (`down`): a file
/// that `up` would refuse, or whose included files are gone, can still be used to stop what it
/// started.
pub fn compose_names_only(value: &Value, label: &str, dir: &Path) -> ComposeFile {
    let services = value
        .get("services")
        .and_then(Value::as_object)
        .map(|raw| {
            raw.keys()
                .map(|name| ComposeService {
                    name: name.clone(),
                    dir: dir.to_path_buf(),
                    raw: Map::new(),
                    image: None,
                    site: None,
                    labels: Vec::new(),
                    profiles: Vec::new(),
                    depends_on: Vec::new(),
                })
                .collect()
        })
        .unwrap_or_default();
    ComposeFile {
        label: label.to_string(),
        name: None,
        dir: dir.to_path_buf(),
        services,
        ignored: Vec::new(),
        unset: Vec::new(),
        compose_profiles: None,
    }
}

/// [`parse_compose_definition`]; `dirs` gives the directory of the services that came from an
/// included file (`compose_include.rs`).
pub fn parse_compose_definition_in(
    value: &Value,
    label: &str,
    dir: &Path,
    dirs: &[(String, PathBuf)],
) -> Result<ComposeFile> {
    let Value::Object(top) = value else {
        return fail(
            label,
            "a Compose file must be a mapping with a services key",
        );
    };
    let raw = match top.get("services") {
        Some(Value::Object(m)) if !m.is_empty() => m,
        _ => {
            return fail(
                label,
                "services must be a non-empty mapping of name: service",
            )
        }
    };
    let mut services: Vec<ComposeService> = Vec::new();
    for (name, s) in raw {
        if !is_name(name) {
            return fail(
                label,
                format!("'{name}' is not a valid service name (letters, digits, '_', '.', '-'; at most 63)"),
            );
        }
        // A key of digits only would be reordered by JavaScript objects; file order is the start order.
        if is_digits(name) {
            return fail(
                label,
                format!("'{name}' is not a valid service name here: use at least one letter"),
            );
        }
        let at = format!("service '{name}'");
        let Value::Object(m) = s else {
            return fail(label, format!("{at} must be a mapping"));
        };
        let image = match present(m.get("image")) {
            None => None,
            Some(Value::String(x)) if !x.is_empty() => Some(x.clone()),
            Some(_) => return fail(label, format!("{at}: image must be a non-empty string")),
        };
        let Some(labels) = labels_of(m.get("labels")) else {
            return fail(
                label,
                format!("{at}: labels must be a mapping of name: value or a list of name=value"),
            );
        };
        let mut service = ComposeService {
            name: name.clone(),
            dir: dirs
                .iter()
                .find(|(n, _)| n == name)
                .map(|(_, d)| d.clone())
                .unwrap_or_else(|| dir.to_path_buf()),
            raw: m.clone(),
            image,
            site: None,
            labels,
            profiles: Vec::new(),
            depends_on: Vec::new(),
        };
        if let Some(v) = service.label(LABEL_SITE) {
            service.site = match v.as_deref() {
                Some("true") => Some(true),
                Some("false") => Some(false),
                _ => {
                    return fail(
                        label,
                        format!("{at}: label {LABEL_SITE} must be true or false"),
                    )
                }
            };
        }
        let Some(profiles) = names_of(m.get("profiles")) else {
            return fail(label, format!("{at}: profiles must be a list of names"));
        };
        service.profiles = profiles;
        let depends_on = match m.get("depends_on") {
            Some(Value::Object(d)) => Some(d.keys().cloned().collect()),
            other => names_of(other),
        };
        let Some(depends_on) = depends_on else {
            return fail(
                label,
                format!("{at}: depends_on must be a list of service names or a mapping of them"),
            );
        };
        service.depends_on = depends_on;
        services.push(service);
    }
    for s in &services {
        for d in &s.depends_on {
            if !services.iter().any(|x| &x.name == d) {
                return fail(
                    label,
                    format!(
                        "service '{}': depends_on names '{d}', which is not a service of this file",
                        s.name
                    ),
                );
            }
        }
    }
    if let Some(cycle) = find_cycle(&services) {
        return fail(
            label,
            format!("depends_on forms a cycle: {}", cycle.join(" -> ")),
        );
    }
    let ignored = top
        .keys()
        .filter(|k| !TOP_KEYS.contains(&k.as_str()) && !k.starts_with("x-"))
        .cloned()
        .collect();
    Ok(ComposeFile {
        label: label.to_string(),
        name: top.get("name").and_then(Value::as_str).map(str::to_string),
        dir: dir.to_path_buf(),
        services,
        ignored,
        unset: Vec::new(),
        compose_profiles: None,
    })
}

/// The first dependency cycle, as `a, b, a`, searching services in file order and dependencies as written.
fn find_cycle(services: &[ComposeService]) -> Option<Vec<String>> {
    fn visit(
        name: &str,
        services: &[ComposeService],
        done: &mut Vec<String>,
        stack: &mut Vec<String>,
    ) -> Option<Vec<String>> {
        if let Some(at) = stack.iter().position(|n| n == name) {
            let mut cycle = stack[at..].to_vec();
            cycle.push(name.to_string());
            return Some(cycle);
        }
        if done.iter().any(|n| n == name) {
            return None;
        }
        stack.push(name.to_string());
        if let Some(s) = services.iter().find(|s| s.name == name) {
            for d in &s.depends_on {
                if let Some(c) = visit(d, services, done, stack) {
                    return Some(c);
                }
            }
        }
        stack.pop();
        done.push(name.to_string());
        None
    }
    let mut done = Vec::new();
    let mut stack = Vec::new();
    services
        .iter()
        .find_map(|s| visit(&s.name, services, &mut done, &mut stack))
}

/// `names` and every service they depend on, directly or through other services (sites or not).
pub fn compose_closure(file: &ComposeFile, names: &[String]) -> Vec<String> {
    fn visit(name: &str, file: &ComposeFile, out: &mut Vec<String>) {
        if out.iter().any(|n| n == name) {
            return;
        }
        out.push(name.to_string());
        if let Some(s) = file.services.iter().find(|s| s.name == name) {
            for d in &s.depends_on {
                visit(d, file, out);
            }
        }
    }
    let mut out = Vec::new();
    for n in names {
        visit(n, file, &mut out);
    }
    out
}

/// `names` (in file order) so that every service comes after the services it depends on, directly
/// or through services that are not in `names` (which are left out). The file has no cycle
/// ([`parse_compose_definition`]).
pub fn compose_order(file: &ComposeFile, names: &[String]) -> Vec<String> {
    fn visit(
        name: &str,
        file: &ComposeFile,
        names: &[String],
        seen: &mut Vec<String>,
        out: &mut Vec<String>,
    ) {
        if seen.iter().any(|n| n == name) {
            return;
        }
        seen.push(name.to_string());
        if let Some(s) = file.services.iter().find(|s| s.name == name) {
            for d in &s.depends_on {
                visit(d, file, names, seen, out);
            }
        }
        if names.iter().any(|n| n == name) {
            out.push(name.to_string());
        }
    }
    let mut out = Vec::new();
    let mut seen = Vec::new();
    for n in names {
        visit(n, file, names, &mut seen, &mut out);
    }
    out
}

/// Whether a service is selected: it has no `profiles`, or one of them is active (`*` activates all).
pub fn profile_selected(s: &ComposeService, active: &[String]) -> bool {
    s.profiles.is_empty()
        || active.iter().any(|p| p == "*")
        || s.profiles.iter().any(|p| active.contains(p))
}

/// The context of `build` as written (`.` by default), or None when `build` is absent or has another shape.
pub fn compose_build_context(s: &ComposeService) -> Option<String> {
    match s.raw.get("build") {
        Some(Value::String(b)) if !b.is_empty() => Some(b.clone()),
        Some(Value::Object(b)) => match present(b.get("context")) {
            None => Some(".".to_string()),
            Some(Value::String(c)) if !c.is_empty() => Some(c.clone()),
            Some(_) => None,
        },
        _ => None,
    }
}

/// Whether `build` names its own file (`build.dockerfile`).
pub fn compose_build_names_file(s: &ComposeService) -> bool {
    matches!(s.raw.get("build"), Some(Value::Object(b)) if present(b.get("dockerfile")).is_some())
}

/// Whether a service has a `build`.
pub fn compose_has_build(s: &ComposeService) -> bool {
    present(s.raw.get("build")).is_some()
}

/// Whether a service lists anything under `volumes`.
pub fn compose_has_volumes(s: &ComposeService) -> bool {
    matches!(s.raw.get("volumes"), Some(Value::Array(v)) if !v.is_empty())
}

/// What a service that is not a site is, for messages: `image postgres:16`, `build ./worker` or `no image`.
/// Whether an image reference names a site image of the store (its manifest has a site layer).
/// Nothing is pulled: an image that is not in the store is not a site image.
pub fn is_site_image(store: &Store, reference: &str) -> bool {
    store
        .resolve(reference)
        .and_then(|id| store.details(&id))
        .map(|d| !crate::export::oci::site_layer_indices(&d.manifest, &d.config).is_empty())
        .unwrap_or(false)
}

/// Whether a Compose service is a site (issue #378: the rule of `up` and `ps`). The
/// `dev.sitefile.site` label decides when it is there. Without it: a `build` is a site when its
/// context holds a recipe (and `build.dockerfile` names no other file), an `image` when it is a
/// site image of the store ([`is_site_image`]; nothing is pulled to find out), and a service with
/// neither when it lists a volume.
pub fn is_site(store: &Store, s: &ComposeService) -> bool {
    if let Some(site) = s.site {
        return site;
    }
    if compose_has_build(s) {
        return match compose_build_context(s) {
            Some(context) if !compose_build_names_file(s) => {
                let dir = crate::export::exporter::resolve_path(&s.dir.join(context));
                crate::recipe::find_recipe_name(&dir, None).is_some()
            }
            _ => false,
        };
    }
    match &s.image {
        Some(image) => is_site_image(store, image),
        None => compose_has_volumes(s),
    }
}

pub fn compose_describe(s: &ComposeService) -> String {
    if let Some(image) = &s.image {
        return format!("image {image}");
    }
    match compose_build_context(s) {
        Some(context) => format!("build {context}"),
        None if compose_has_build(s) => "build".to_string(),
        None => "no image".to_string(),
    }
}

/// One entry of `ports` as `[host:]port` for `serve -p` (None: a free port on 127.0.0.1).
fn publish_of(label: &str, at: &str, entry: &Value) -> Result<Option<String>> {
    let shape = || {
        fail(
            label,
            format!("{at}: ports: expected [host:][published:]target or a mapping with published"),
        )
    };
    let protocol = || fail(label, format!("{at}: ports: protocol must be tcp"));
    match entry {
        // A number is a target port alone: the host port is free to choose.
        Value::Number(n) if safe_integer(n) => Ok(None),
        Value::String(entry) => {
            let bad = || {
                fail(
                    label,
                    format!("{at}: ports: expected [host:][published:]target, got '{entry}'"),
                )
            };
            let mut s = entry.as_str();
            if let Some((before, after)) = s.split_once('/') {
                if after != "tcp" {
                    return protocol();
                }
                s = before;
            }
            let mut host: Option<&str> = None;
            if s.starts_with('[') {
                let Some(close) = s.find(']') else {
                    return bad();
                };
                if s.as_bytes().get(close + 1) != Some(&b':') {
                    return bad();
                }
                host = Some(&s[..=close]);
                s = &s[close + 2..];
            }
            let mut fields: Vec<&str> = s.split(':').collect();
            if host.is_none() && fields.len() == 3 {
                host = Some(fields.remove(0));
            }
            if fields.len() > 2 || host == Some("") {
                return bad();
            }
            let target = fields[fields.len() - 1];
            let published = if fields.len() == 2 {
                Some(fields[0])
            } else {
                None
            };
            if !is_digits(target) || published.is_some_and(|p| !p.is_empty() && !is_digits(p)) {
                return bad();
            }
            if host.is_some() && published.is_none() {
                return bad();
            }
            let port = published.filter(|p| !p.is_empty());
            Ok(match host {
                Some(h) => Some(format!("{h}:{}", port.unwrap_or("0"))),
                None => port.map(str::to_string),
            })
        }
        Value::Object(m) => {
            if !matches!(present(m.get("protocol")), None | Some(Value::String(_)))
                || matches!(m.get("protocol"), Some(Value::String(p)) if p != "tcp")
            {
                return protocol();
            }
            let port = match present(m.get("published")) {
                None => None,
                Some(n @ Value::Number(num)) if safe_integer(num) => Some(js_string_of(n)),
                Some(Value::String(p)) if is_digits(p) => Some(p.clone()),
                Some(Value::String(p)) if p.is_empty() => None,
                Some(_) => {
                    return fail(
                        label,
                        format!("{at}: ports: published must be a port number"),
                    )
                }
            };
            match present(m.get("host_ip")) {
                None => Ok(port),
                Some(Value::String(ip)) if !ip.is_empty() => {
                    let host = if ip.contains(':') && !ip.starts_with('[') {
                        format!("[{ip}]")
                    } else {
                        ip.clone()
                    };
                    Ok(Some(format!("{host}:{}", port.as_deref().unwrap_or("0"))))
                }
                Some(_) => fail(label, format!("{at}: ports: host_ip must be a string")),
            }
        }
        _ => shape(),
    }
}

/// The folder of one `volumes` entry, as written.
fn folder_of(label: &str, at: &str, entry: &Value) -> Result<String> {
    if let Value::String(entry) = entry {
        let fields: Vec<&str> = entry.split(':').collect();
        if fields.len() < 2 || !is_path(fields[0]) {
            return fail(
                label,
                format!("{at}: volumes: '{entry}' is not a folder mount (expected ./folder:/path)"),
            );
        }
        return Ok(fields[0].to_string());
    }
    if let Value::Object(m) = entry {
        let bind = match present(m.get("type")) {
            None => true,
            Some(Value::String(t)) => t == "bind",
            Some(_) => false,
        };
        if let (true, Some(Value::String(source))) = (bind, m.get("source")) {
            if is_path(source) {
                return Ok(source.clone());
            }
        }
    }
    fail(
        label,
        format!(
            "{at}: volumes: a site's volume is a bind mount of a folder (type: bind, source: ./folder)"
        ),
    )
}

fn build_of(
    label: &str,
    at: &str,
    raw: Option<&Value>,
    ignored: &mut Vec<String>,
) -> Result<Option<ComposeBuild>> {
    let raw = match present(raw) {
        None => return Ok(None),
        Some(Value::String(context)) if !context.is_empty() => {
            return Ok(Some(ComposeBuild {
                context: context.clone(),
                recipe: None,
                target: None,
                args: Vec::new(),
            }))
        }
        Some(Value::Object(m)) => m,
        Some(_) => {
            return fail(
                label,
                format!("{at}: build must be a context path or a mapping with context"),
            )
        }
    };
    for k in raw.keys() {
        if !BUILD_KEYS.contains(&k.as_str()) && !k.starts_with("x-") {
            ignored.push(format!("build.{k}"));
        }
    }
    let text = |key: &str| -> Result<Option<String>> {
        match present(raw.get(key)) {
            None => Ok(None),
            Some(Value::String(v)) if !v.is_empty() => Ok(Some(v.clone())),
            Some(_) => fail(
                label,
                format!("{at}: build.{key} must be a non-empty string"),
            ),
        }
    };
    let bad_args = || {
        fail(
            label,
            format!("{at}: build.args must be a mapping of NAME: value or a list of NAME=value"),
        )
    };
    let mut args = Vec::new();
    match present(raw.get("args")) {
        None => {}
        Some(Value::Array(items)) => {
            for item in items {
                let Value::String(item) = item else {
                    return bad_args();
                };
                args.push(item.clone());
            }
        }
        Some(Value::Object(m)) => {
            for (k, v) in m {
                match v {
                    Value::Null => args.push(k.clone()),
                    Value::String(_) | Value::Bool(_) | Value::Number(_) => {
                        args.push(format!("{k}={}", js_string_of(v)))
                    }
                    _ => return bad_args(),
                }
            }
        }
        Some(_) => return bad_args(),
    }
    let context = text("context")?.unwrap_or_else(|| ".".to_string());
    let recipe = text("dockerfile")?;
    let target = text("target")?;
    Ok(Some(ComposeBuild {
        context,
        recipe,
        target,
        args,
    }))
}

/// What a site service asks for, read strictly: a bad value is `E_DATA` naming the file and the
/// service. The source is the folder under `volumes` when there is one, else the `build`, else the
/// `image`.
pub fn compose_site(file: &ComposeFile, s: &ComposeService) -> Result<ComposeSite> {
    let label = file.label.as_str();
    let at = format!("service '{}'", s.name);
    let mut ignored: Vec<String> = s
        .raw
        .keys()
        .filter(|k| !SERVICE_KEYS.contains(&k.as_str()) && !k.starts_with("x-"))
        .cloned()
        .collect();

    // A label written twice in a list counts once, at its first place, with its last value.
    let mut seen: Vec<&str> = Vec::new();
    for (k, _) in &s.labels {
        if seen.contains(&k.as_str()) {
            continue;
        }
        seen.push(k);
        if k.starts_with(LABEL_PREFIX) && !LABEL_NAMES.contains(&k.as_str()) {
            return fail(
                label,
                format!(
                    "{at}: unknown label '{k}' (expected {})",
                    LABEL_NAMES.join(", ")
                ),
            );
        }
    }
    let spa = match s.label(LABEL_SPA) {
        None => false,
        Some(v) => match v.as_deref() {
            Some("true") => true,
            Some("false") => false,
            _ => {
                return fail(
                    label,
                    format!("{at}: label {LABEL_SPA} must be true or false"),
                )
            }
        },
    };
    let isolate = match s.label(LABEL_ISOLATE) {
        None => None,
        Some(v) => match v.as_deref() {
            Some("true") | Some("require-corp") => Some("require-corp".to_string()),
            Some("credentialless") => Some("credentialless".to_string()),
            Some("false") => None,
            _ => {
                return fail(
                    label,
                    format!(
                    "{at}: label {LABEL_ISOLATE} must be true, false, require-corp or credentialless"
                ),
                )
            }
        },
    };
    let reload = match s.label(LABEL_RELOAD) {
        None => None,
        Some(v) => match v.as_deref() {
            Some("true") | Some("morph") => Some("morph".to_string()),
            Some("full") => Some("full".to_string()),
            Some("false") => None,
            _ => {
                return fail(
                    label,
                    format!("{at}: label {LABEL_RELOAD} must be true, false, full or morph"),
                )
            }
        },
    };

    let mut publish = None;
    match present(s.raw.get("ports")) {
        None => {}
        Some(Value::Array(ports)) => {
            if ports.len() > 1 {
                return fail(
                    label,
                    format!(
                        "{at}: a site listens on one port, ports lists {}",
                        ports.len()
                    ),
                );
            }
            if let Some(entry) = ports.first() {
                publish = publish_of(label, &at, entry)?;
            }
        }
        Some(_) => return fail(label, format!("{at}: ports must be a list")),
    }

    let mut folder = None;
    match present(s.raw.get("volumes")) {
        None => {}
        Some(Value::Array(volumes)) => {
            if volumes.len() > 1 {
                return fail(
                    label,
                    format!(
                        "{at}: a site is served from one folder, volumes lists {}",
                        volumes.len()
                    ),
                );
            }
            if let Some(entry) = volumes.first() {
                folder = Some(folder_of(label, &at, entry)?);
            }
        }
        Some(_) => return fail(label, format!("{at}: volumes must be a list")),
    }

    let build = build_of(label, &at, s.raw.get("build"), &mut ignored)?;
    if folder.is_none() && build.is_none() && s.image.is_none() {
        return fail(
            label,
            format!("{at}: nothing to serve: give it an image, a build or a folder under volumes"),
        );
    }
    Ok(ComposeSite {
        name: s.name.clone(),
        dir: s.dir.clone(),
        image: s.image.clone(),
        build,
        folder,
        publish,
        spa,
        isolate,
        reload,
        ignored,
    })
}

/// Whether a site service is one a container engine would refuse: it serves a folder and names
/// neither an `image` nor a `build` (`docker compose` rejects the whole file for that; issue #358).
pub fn compose_folder_only(s: &ComposeService, site: &ComposeSite) -> bool {
    site.folder.is_some() && site.image.is_none() && !compose_has_build(s)
}

/// A string as JSON, which is also a YAML double-quoted scalar.
fn quoted(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_default()
}

/// A YAML key: plain when that is unambiguous, else double-quoted.
fn yaml_name(s: &str) -> String {
    let b = s.as_bytes();
    let plain = !b.is_empty()
        && (b[0].is_ascii_alphabetic() || b[0] == b'_')
        && b.iter()
            .all(|&c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
        && !["true", "false", "null", "yes", "no", "on", "off", "y", "n"]
            .contains(&s.to_ascii_lowercase().as_str());
    if plain {
        s.to_string()
    } else {
        quoted(s)
    }
}

/// `^(\.\.?|~.*|\.\.?\/.*|\/.*|.*\/)$`, as serve: a source that names a path.
fn path_like(s: &str) -> bool {
    is_path(s) || s.starts_with('~') || s.ends_with('/')
}

/// One server of a servers file, with its `publish` already read (`parse_publish`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportedServer {
    pub name: String,
    pub source: String,
    pub spa: bool,
    pub bind: Option<Bind>,
}

/// The servers of a servers file as a Compose file (`sitefile up --export compose`): a path is a
/// folder under `volumes`, mounted read-only at the web root of a stock static file server named
/// as the `image` ([`COMPOSE_FOLDER_IMAGE`]; a container engine needs one, sitefile serves the
/// folder itself and never pulls it); anything else is an `image`. `publish` becomes one `ports`
/// entry (the target is the stock image's port for a folder, the published port otherwise); every
/// service carries `dev.sitefile.site`.
pub fn compose_from_servers(servers: &[ExportedServer]) -> String {
    let mut lines: Vec<String> = vec!["services:".to_string()];
    for s in servers {
        lines.push(format!("  {}:", yaml_name(&s.name)));
        let folder = path_like(&s.source);
        if folder {
            // `dist/` and `~x` are relative to the file, as `./dist/` and `./~x` are.
            let source = if is_path(&s.source) {
                s.source.clone()
            } else {
                format!("./{}", s.source)
            };
            lines.push(format!("    image: {}", quoted(COMPOSE_FOLDER_IMAGE)));
            lines.push("    volumes:".to_string());
            if source.contains(':') {
                lines.push("      - type: bind".to_string());
                lines.push(format!("        source: {}", quoted(&source)));
                lines.push(format!("        target: {COMPOSE_FOLDER_TARGET}"));
                lines.push("        read_only: true".to_string());
            } else {
                lines.push(format!(
                    "      - {}",
                    quoted(&format!("{source}:{COMPOSE_FOLDER_TARGET}:ro"))
                ));
            }
        } else {
            lines.push(format!("    image: {}", quoted(&s.source)));
        }
        if let Some(bind) = &s.bind {
            let host = if bind.host.contains(':') {
                format!("[{}]", bind.host)
            } else {
                bind.host.clone()
            };
            let target = if folder {
                COMPOSE_FOLDER_PORT
            } else {
                bind.port
            };
            let entry = if bind.port == 0 {
                format!("{host}::{COMPOSE_FOLDER_PORT}")
            } else {
                format!("{host}:{}:{target}", bind.port)
            };
            lines.push("    ports:".to_string());
            lines.push(format!("      - {}", quoted(&entry)));
        }
        lines.push("    labels:".to_string());
        lines.push(format!("      {LABEL_SITE}: \"true\""));
        if s.spa {
            lines.push(format!("      {LABEL_SPA}: \"true\""));
        }
    }
    lines.join("\n") + "\n"
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse(value: &Value) -> Result<ComposeFile> {
        parse_compose_definition(value, "c.yaml", Path::new("/d"))
    }

    /// The top-level `name` when it is a string (#378; test/compose.test.ts checks the same).
    #[test]
    fn the_project_name_is_kept() {
        let services = json!({ "web": { "image": "docs:1" } });
        let name = |v: Value| parse(&v).unwrap().name;
        assert_eq!(
            name(json!({ "name": "demo", "services": services })).as_deref(),
            Some("demo")
        );
        assert_eq!(name(json!({ "name": 3, "services": services })), None);
        assert_eq!(name(json!({ "services": services })), None);
    }

    /// rust/tests/fixtures/compose/cases.json: what src/compose-file.ts makes of each input
    /// (generate.mjs next to it; test/compose.test.ts checks the same file).
    #[test]
    fn differential_fixtures() {
        let fx: Value =
            serde_json::from_str(include_str!("../tests/fixtures/compose/cases.json")).unwrap();
        let errors = fx["errors"].as_array().unwrap();
        let sites = fx["sites"].as_array().unwrap();
        assert!(errors.len() > 10 && sites.len() > 30);
        for c in errors {
            let e = parse(&c["file"]).unwrap_err();
            assert_eq!(
                (e.code, e.detail),
                (E_DATA, format!("c.yaml: {}", c["error"].as_str().unwrap())),
                "{}",
                c["file"]
            );
        }
        for c in sites {
            let file = parse(&json!({ "services": { "s": c["service"] } })).unwrap();
            let read = compose_site(&file, &file.services[0]);
            if let Some(error) = c.get("error") {
                let e = read.unwrap_err();
                assert_eq!(
                    (e.code, e.detail),
                    (
                        E_DATA,
                        format!("c.yaml: service 's': {}", error.as_str().unwrap())
                    ),
                    "{}",
                    c["service"]
                );
                continue;
            }
            let site = read.unwrap();
            let got = json!({
                "image": site.image,
                "build": site.build.as_ref().map(|b| json!({
                    "context": b.context,
                    "recipe": b.recipe,
                    "target": b.target,
                    "args": b.args,
                })),
                "folder": site.folder,
                "publish": site.publish,
                "spa": site.spa,
                "isolate": site.isolate,
                "reload": site.reload,
                "ignored": site.ignored,
            });
            assert_eq!(got, c["site"], "{}", c["service"]);
        }
    }

    #[test]
    fn what_is_one_profiles_order_and_ignored_top_level_keys() {
        assert!(is_compose_definition(&json!({ "services": {} })));
        assert!(!is_compose_definition(
            &json!({ "servers": {}, "services": {} })
        ));
        assert!(!is_compose_definition(&json!({ "servers": {} })));
        assert!(!is_compose_definition(&json!([])));
        let file = parse(&json!({
            "name": "demo",
            "version": "3.9",
            "x-anchors": {},
            "include": ["other.yaml"],
            "services": {
                "web": { "image": "web:1", "depends_on": { "api": { "condition": "service_started" }, "db": {} } },
                "api": { "image": "api:1", "depends_on": ["db"], "profiles": ["backend"] },
                "db": { "image": "postgres:16", "labels": ["dev.sitefile.site=false"] },
                "docs": { "image": "docs:1", "labels": { "dev.sitefile.site": true }, "profiles": ["extra", "backend"] },
            },
            "volumes": { "data": {} },
            "networks": {},
            "models": {},
        }))
        .unwrap();
        assert_eq!(file.ignored, ["include", "models"]);
        let sites: Vec<(&str, Option<bool>)> = file
            .services
            .iter()
            .map(|s| (s.name.as_str(), s.site))
            .collect();
        assert_eq!(
            sites,
            [
                ("web", None),
                ("api", None),
                ("db", Some(false)),
                ("docs", Some(true))
            ]
        );
        assert_eq!(file.services[0].depends_on, ["api", "db"]);
        let names = |list: &[&str]| -> Vec<String> { list.iter().map(|s| s.to_string()).collect() };
        assert_eq!(
            compose_order(&file, &names(&["web", "api", "db", "docs"])),
            ["db", "api", "web", "docs"]
        );
        // A dependency that is not selected is skipped.
        assert_eq!(
            compose_order(&file, &names(&["web", "docs", "db"])),
            ["db", "web", "docs"]
        );
        let selected = |active: &[&str]| -> Vec<&str> {
            let active = names(active);
            file.services
                .iter()
                .filter(|s| profile_selected(s, &active))
                .map(|s| s.name.as_str())
                .collect()
        };
        assert_eq!(selected(&[]), ["web", "db"]);
        assert_eq!(selected(&["backend"]), ["web", "api", "db", "docs"]);
        assert_eq!(selected(&["extra"]), ["web", "db", "docs"]);
        assert_eq!(selected(&["*"]), ["web", "api", "db", "docs"]);
    }

    #[test]
    fn export_compose_text_and_it_reads_back() {
        let bind = |host: &str, port: u16| {
            Some(Bind {
                host: host.into(),
                port,
            })
        };
        let server = |name: &str, source: &str, spa: bool, bind: Option<Bind>| ExportedServer {
            name: name.into(),
            source: source.into(),
            spa,
            bind,
        };
        let text = compose_from_servers(&[
            server("docs", "./docs/dist", false, bind("127.0.0.1", 8081)),
            server("app", "dist/", true, None),
            server("theme", "theme:1", false, bind("::1", 0)),
            server("on", "/srv/a:b", false, bind("0.0.0.0", 80)),
        ]);
        assert_eq!(
            text,
            [
                "services:",
                "  docs:",
                "    image: \"nginx:alpine\"",
                "    volumes:",
                "      - \"./docs/dist:/usr/share/nginx/html:ro\"",
                "    ports:",
                "      - \"127.0.0.1:8081:80\"",
                "    labels:",
                "      dev.sitefile.site: \"true\"",
                "  app:",
                "    image: \"nginx:alpine\"",
                "    volumes:",
                "      - \"./dist/:/usr/share/nginx/html:ro\"",
                "    labels:",
                "      dev.sitefile.site: \"true\"",
                "      dev.sitefile.serve.spa: \"true\"",
                "  theme:",
                "    image: \"theme:1\"",
                "    ports:",
                "      - \"[::1]::80\"",
                "    labels:",
                "      dev.sitefile.site: \"true\"",
                "  \"on\":",
                "    image: \"nginx:alpine\"",
                "    volumes:",
                "      - type: bind",
                "        source: \"/srv/a:b\"",
                "        target: /usr/share/nginx/html",
                "        read_only: true",
                "    ports:",
                "      - \"0.0.0.0:80:80\"",
                "    labels:",
                "      dev.sitefile.site: \"true\"",
                "",
            ]
            .join("\n")
        );
        let file = parse(&crate::yaml::parse_yaml(&text, "c.yaml").unwrap()).unwrap();
        let read: Vec<(String, Option<String>, Option<String>, bool)> = file
            .services
            .iter()
            .map(|s| {
                let site = compose_site(&file, s).unwrap();
                assert_eq!(s.site, Some(true));
                (
                    s.name.clone(),
                    site.folder.clone().or(site.image.clone()),
                    site.publish,
                    site.spa,
                )
            })
            .collect();
        let row = |n: &str, src: &str, publish: Option<&str>, spa: bool| {
            (
                n.to_string(),
                Some(src.to_string()),
                publish.map(str::to_string),
                spa,
            )
        };
        assert_eq!(
            read,
            [
                row("docs", "./docs/dist", Some("127.0.0.1:8081"), false),
                row("app", "./dist/", None, true),
                row("theme", "theme:1", Some("[::1]:0"), false),
                row("on", "/srv/a:b", Some("0.0.0.0:80"), false),
            ]
        );
    }
}
