//! The servers file for `sitefile up`, `down` and `ps` (port of
//! `src/servers-file.ts`, issue #223): several detached site servers described
//! in one place, like a Compose file.
//!
//! ```yaml
//! servers:
//!   docs:
//!     source: ./docs/dist     # a directory or archive file (relative to this file), or an image
//!     publish: 8081           # [host:]port, as serve -p (default 127.0.0.1, a free port)
//!     spa: true               # as serve --spa (default false)
//!     attach:                 # as serve --attach, in order (#374)
//!       - file: ./attach/gate.wasm      # relative to this file; a bare name: one the image suggests
//!         integrity: sha256:...
//!         config: "header=x-key;keys=a1"
//!         phases: [request]
//!       - ./attach/csp.wasm,phases=response   # or an --attach value
//! ```

use crate::compose_env::InterpolationState;
use crate::compose_file::{
    compose_names_only, is_compose_definition, parse_compose_definition_in, ComposeFile,
    COMPOSE_FILES,
};
use crate::compose_include::{load_compose_document, read_failure, IncludeOptions};
use crate::error::{ErrorCode::*, Result, SitefileError};
use crate::values::js_string_of;
use crate::yaml::parse_yaml;
use serde_json::Value;
use std::path::{Path, PathBuf};

pub const SERVERS_FILES: [&str; 3] = [
    "sitefile.servers.yaml",
    "sitefile.servers.yml",
    "sitefile.servers.json",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerSpec {
    pub name: String,
    /// As written: `./dir`, `../site.zip`, `/abs`, an image reference or ID, or an archive file name.
    pub source: String,
    /// `[host:]port` as written (a number in its decimal form); None: 127.0.0.1 and a free port.
    pub publish: Option<String>,
    pub spa: bool,
    /// `attach:` (#374), module paths as written (relative to the file).
    pub attach: Vec<crate::attach::AttachSpec>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServersFile {
    /// The file as given (for messages).
    pub label: String,
    /// The directory relative sources are resolved against.
    pub dir: PathBuf,
    pub servers: Vec<ServerSpec>,
}

const SERVER_KEYS: [&str; 4] = ["source", "publish", "spa", "attach"];
const ATTACH_KEYS: [&str; 4] = ["file", "integrity", "config", "phases"];

/// One `attach:` entry: an `--attach` value, or a mapping with a `file` (and `integrity`, `config`,
/// `phases`), which can name any path.
fn attach_entry(label: &str, at: &str, v: &Value) -> Result<crate::attach::AttachSpec> {
    let m = match v {
        Value::String(spec) => {
            return crate::attach::parse_attach_spec(spec)
                .or_else(|e| fail(label, format!("{at}: {}", e.detail)))
        }
        Value::Object(m) => m,
        _ => {
            return fail(
                label,
                format!("{at} must be an --attach value or a mapping with a file"),
            )
        }
    };
    if let Some(k) = m.keys().find(|k| !ATTACH_KEYS.contains(&k.as_str())) {
        return fail(
            label,
            format!(
                "{at}: unknown key '{k}' (expected {})",
                ATTACH_KEYS.join(", ")
            ),
        );
    }
    let module = match m.get("file") {
        Some(Value::String(x)) if !x.is_empty() => x.clone(),
        _ => return fail(label, format!("{at}: file must be a non-empty string")),
    };
    let integrity = match m.get("integrity") {
        None | Some(Value::Null) => None,
        Some(Value::String(d)) if crate::attach::is_attach_digest(d) => Some(d.clone()),
        _ => {
            return fail(
                label,
                format!("{at}: integrity must be sha256: and 64 hex digits"),
            )
        }
    };
    let config = match m.get("config") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(c)) => c.clone(),
        _ => return fail(label, format!("{at}: config must be a string")),
    };
    let (request, response) = match m.get("phases") {
        None | Some(Value::Null) => (true, true),
        Some(Value::Array(list))
            if !list.is_empty()
                && list
                    .iter()
                    .all(|p| matches!(p.as_str(), Some("request" | "response"))) =>
        {
            let has = |n: &str| list.iter().any(|p| p.as_str() == Some(n));
            (has("request"), has("response"))
        }
        _ => {
            return fail(
                label,
                format!("{at}: phases must be a list of request and response"),
            )
        }
    };
    Ok(crate::attach::AttachSpec {
        module,
        integrity,
        config,
        request,
        response,
        sensitive_headers: false,
        set_cookies: false,
        memory_mib: None,
        timeout_ms: None,
        max_result_bytes: None,
        max_module_bytes: None,
    })
}

fn fail<T>(label: &str, detail: impl AsRef<str>) -> Result<T> {
    Err(SitefileError::plain(
        E_DATA,
        format!("{label}: {}", detail.as_ref()),
    ))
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

/// What to call a file that could not be read (johnhenry/sitefile#368). Which of the two it is comes
/// from its content, which there is none of, so the name decides: `sitefile.servers.*` is a servers
/// file, `compose.*` and `docker-compose.*` are a Compose file, and any other name could be either.
pub fn project_file_kind(file: &str) -> &'static str {
    let base = Path::new(file)
        .file_name()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if base.starts_with("sitefile.servers.") {
        "servers file"
    } else if base.starts_with("compose.") || base.starts_with("docker-compose.") {
        "Compose file"
    } else {
        "servers or Compose file"
    }
}

/// `file` when given, else the first of [`SERVERS_FILES`] in the current directory, else the first
/// of the Compose file names (`compose.yaml`, `compose.yml`, `docker-compose.yaml`,
/// `docker-compose.yml`; issue #344). A name that exists is the file even when it cannot be read (no
/// permission, a directory): reading it says so, and a later name is never used in its place.
pub fn find_servers_file(file: Option<&str>) -> Result<String> {
    use std::io::ErrorKind;
    if let Some(f) = file {
        return Ok(f.to_string());
    }
    for name in SERVERS_FILES.iter().chain(COMPOSE_FILES.iter()) {
        let there = match std::fs::symlink_metadata(name) {
            Ok(_) => true,
            Err(e) => !matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory),
        };
        if there {
            return Ok(name.to_string());
        }
    }
    Err(SitefileError::plain(
        E_NOT_FOUND,
        format!(
            "no servers file: {} (or {}) not found in the current directory (or pass -f)",
            SERVERS_FILES.join(", "),
            COMPOSE_FILES.join(", ")
        ),
    ))
}

/// Check the shape of a parsed servers file.
pub fn parse_servers_definition(value: &Value, label: &str, dir: &Path) -> Result<ServersFile> {
    let Value::Object(top) = value else {
        return fail(label, "a servers file must be a mapping with a servers key");
    };
    if let Some(k) = top.keys().find(|k| *k != "servers") {
        return fail(label, format!("unknown key '{k}' (expected servers)"));
    }
    let raw = match top.get("servers") {
        Some(Value::Object(m)) if !m.is_empty() => m,
        _ => return fail(label, "servers must be a non-empty mapping of name: server"),
    };
    let mut servers = Vec::new();
    for (name, s) in raw {
        if !is_name(name) {
            return fail(
                label,
                format!("'{name}' is not a valid server name (letters, digits, '_', '.', '-'; at most 63)"),
            );
        }
        // A key of digits only would be reordered by JavaScript objects; file order is the start order.
        if name.bytes().all(|b| b.is_ascii_digit()) {
            return fail(
                label,
                format!("'{name}' is not a valid server name here: use at least one letter"),
            );
        }
        let at = format!("server '{name}'");
        let Value::Object(m) = s else {
            return fail(label, format!("{at} must be a mapping with a source"));
        };
        if let Some(k) = m.keys().find(|k| !SERVER_KEYS.contains(&k.as_str())) {
            return fail(
                label,
                format!(
                    "{at}: unknown key '{k}' (expected {})",
                    SERVER_KEYS.join(", ")
                ),
            );
        }
        let source = match m.get("source") {
            Some(Value::String(x)) if !x.is_empty() => x.clone(),
            _ => return fail(label, format!("{at}: source must be a non-empty string")),
        };
        let publish = match m.get("publish") {
            None | Some(Value::Null) => None,
            Some(Value::String(x)) => Some(x.clone()),
            Some(n @ Value::Number(num))
                if num.as_f64().is_some_and(|f| {
                    f >= 0.0 && f.fract() == 0.0 && f <= 9_007_199_254_740_991.0
                }) =>
            {
                Some(js_string_of(n))
            }
            _ => {
                return fail(
                    label,
                    format!("{at}: publish must be [host:]port (a string or a port number)"),
                )
            }
        };
        let spa = match m.get("spa") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(b)) => *b,
            _ => return fail(label, format!("{at}: spa must be true or false")),
        };
        let attach = match m.get("attach") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(list)) => {
                let mut out = Vec::new();
                for (i, entry) in list.iter().enumerate() {
                    out.push(attach_entry(label, &format!("{at}: attach[{i}]"), entry)?);
                }
                out
            }
            _ => return fail(label, format!("{at}: attach must be a list")),
        };
        servers.push(ServerSpec {
            name: name.clone(),
            source,
            publish,
            spa,
            attach,
        });
    }
    Ok(ServersFile {
        label: label.to_string(),
        dir: dir.to_path_buf(),
        servers,
    })
}

/// Read a servers file or a Compose file (.yaml, .yml or .json) as data. A file that cannot be read is
/// named by what its name says it is ([`project_file_kind`]): `E_NOT_FOUND` when it does not exist,
/// `E_UNSUPPORTED_FILE` with the reason when it does (a directory, no permission). Bytes that are not
/// UTF-8 are read as U+FFFD, as the TypeScript reader does.
pub fn read_definition(file: &str) -> Result<Value> {
    let kind = project_file_kind(file);
    let base = Path::new(file)
        .file_name()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let json = base.ends_with(".json");
    if !json && !base.ends_with(".yaml") && !base.ends_with(".yml") {
        return Err(SitefileError::plain(
            E_USAGE,
            format!("{kind} '{file}': unknown format (use a .yaml, .yml or .json file)"),
        ));
    }
    let bytes = std::fs::read(file).map_err(|_| match read_failure(Path::new(file)) {
        None => SitefileError::plain(E_NOT_FOUND, format!("cannot read {kind} '{file}'")),
        Some(why) => SitefileError::plain(
            E_UNSUPPORTED_FILE,
            format!("cannot read {kind} '{file}': {why}"),
        ),
    })?;
    let text = String::from_utf8_lossy(&bytes);
    if json {
        serde_json::from_str::<Value>(text.strip_prefix('\u{feff}').unwrap_or(&text))
            .map_err(|e| SitefileError::plain(E_DATA, format!("{file} is not valid JSON: {e}")))
    } else {
        parse_yaml(&text, file)
    }
}

/// The directory relative paths of `file` are resolved against.
fn dir_of(file: &str) -> PathBuf {
    let abs = crate::export::exporter::resolve_path(Path::new(file));
    abs.parent().unwrap_or(Path::new("/")).to_path_buf()
}

/// Read and check a servers file (.yaml, .yml or .json).
pub fn load_servers_file(file: &str) -> Result<ServersFile> {
    parse_servers_definition(&read_definition(file)?, file, &dir_of(file))
}

/// A servers file, or a Compose file (a mapping with `services` and no `servers`; issue #344).
#[derive(Debug, Clone, PartialEq)]
pub enum ProjectFile {
    Servers(ServersFile),
    Compose(ComposeFile),
}

/// Read and check a servers file or a Compose file; which one it is comes from its content, not its name.
///
/// A Compose file's string values are interpolated (`${VAR}`, issue #359; `compose_env.rs`) with
/// the variables of the environment and of `env_files` (the `--env-file` paths; none: `.env` beside
/// the file): an invalid `$` or a required variable that is missing is `E_DATA` naming the file and
/// the value's path, and its `include` and `extends` are followed (`compose_include.rs`; with
/// `allow_outside` also to files outside its directory). With `interpolate` false the file is read
/// for the names of its own services only, and nothing in it is checked, interpolated or followed
/// (`down`). A servers file's values are always taken as written.
pub fn load_project_file(
    file: &str,
    env_files: &[String],
    interpolate: bool,
    allow_outside: bool,
) -> Result<ProjectFile> {
    let value = read_definition(file)?;
    let dir = dir_of(file);
    if !is_compose_definition(&value) {
        return Ok(ProjectFile::Servers(parse_servers_definition(
            &value, file, &dir,
        )?));
    }
    if !interpolate {
        return Ok(ProjectFile::Compose(compose_names_only(&value, file, &dir)));
    }
    let mut state = InterpolationState::default();
    let options = IncludeOptions {
        env_files,
        allow_outside,
        read: &read_definition,
    };
    let doc = load_compose_document(file, &dir, &value, &options, &mut state)?;
    let mut compose = parse_compose_definition_in(&doc.value, file, &dir, &doc.dirs)?;
    compose.unset = state.unset;
    compose.compose_profiles = doc.env.get("COMPOSE_PROFILES");
    Ok(ProjectFile::Compose(compose))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(json: &str) -> Result<ServersFile> {
        parse_servers_definition(
            &serde_json::from_str(json).unwrap(),
            "f.yaml",
            Path::new("/d"),
        )
    }

    #[test]
    fn parses_servers_in_file_order() {
        let f = parse(r#"{"servers":{"b":{"source":"./b","publish":8081,"spa":true},"a":{"source":"img:1","publish":"0.0.0.0:80"}}}"#).unwrap();
        assert_eq!(
            f.servers,
            vec![
                ServerSpec {
                    name: "b".into(),
                    source: "./b".into(),
                    publish: Some("8081".into()),
                    spa: true,
                    attach: Vec::new(),
                },
                ServerSpec {
                    name: "a".into(),
                    source: "img:1".into(),
                    publish: Some("0.0.0.0:80".into()),
                    spa: false,
                    attach: Vec::new(),
                },
            ]
        );
    }

    #[test]
    fn rejects_bad_shapes() {
        for (json, msg) in [
            ("[]", "f.yaml: a servers file must be a mapping with a servers key"),
            (r#"{"x":1}"#, "f.yaml: unknown key 'x' (expected servers)"),
            (r#"{"servers":{}}"#, "f.yaml: servers must be a non-empty mapping of name: server"),
            (r#"{"servers":{"-a":{"source":"x"}}}"#, "f.yaml: '-a' is not a valid server name (letters, digits, '_', '.', '-'; at most 63)"),
            (r#"{"servers":{"12":{"source":"x"}}}"#, "f.yaml: '12' is not a valid server name here: use at least one letter"),
            (r#"{"servers":{"a":"x"}}"#, "f.yaml: server 'a' must be a mapping with a source"),
            (r#"{"servers":{"a":{"source":"x","port":1}}}"#, "f.yaml: server 'a': unknown key 'port' (expected source, publish, spa, attach)"),
            (r#"{"servers":{"a":{}}}"#, "f.yaml: server 'a': source must be a non-empty string"),
            (r#"{"servers":{"a":{"source":"x","publish":1.5}}}"#, "f.yaml: server 'a': publish must be [host:]port (a string or a port number)"),
            (r#"{"servers":{"a":{"source":"x","spa":"yes"}}}"#, "f.yaml: server 'a': spa must be true or false"),
        ] {
            let e = parse(json).unwrap_err();
            assert_eq!((e.code, e.detail.as_str()), (E_DATA, msg), "{json}");
        }
    }

    #[test]
    fn attach_entries_and_their_errors() {
        let digest = format!("sha256:{}", "b".repeat(64));
        let json = format!(
            r#"{{"servers":{{"a":{{"source":"./a","attach":["./x.wasm,phases=response:c",{{"file":"./y.wasm","integrity":"{digest}","config":"k=v","phases":["request"]}}]}}}}}}"#
        );
        let f = parse(&json).unwrap();
        let a = &f.servers[0].attach;
        assert_eq!(a.len(), 2);
        assert_eq!(
            (
                a[0].module.as_str(),
                a[0].config.as_str(),
                a[0].request,
                a[0].response
            ),
            ("./x.wasm", "c", false, true)
        );
        assert_eq!(
            (
                a[1].module.as_str(),
                a[1].integrity.as_deref(),
                a[1].config.as_str(),
                a[1].request,
                a[1].response
            ),
            ("./y.wasm", Some(digest.as_str()), "k=v", true, false)
        );
        for (attach, msg) in [
            (r#""x""#, "f.yaml: server 'a': attach must be a list"),
            ("[1]", "f.yaml: server 'a': attach[0] must be an --attach value or a mapping with a file"),
            (r#"["x.wasm,bad=1"]"#, "f.yaml: server 'a': attach[0]: --attach x.wasm: unknown option 'bad=1' (headers=sensitive, cookies=set, phases=request|response|request+response, memory=<MiB>, timeout=<ms>, max-result=<bytes>, max-module=<bytes>)"),
            (r#"[{"file":"x.wasm","memory":1}]"#, "f.yaml: server 'a': attach[0]: unknown key 'memory' (expected file, integrity, config, phases)"),
            (r#"[{"file":""}]"#, "f.yaml: server 'a': attach[0]: file must be a non-empty string"),
            (r#"[{"file":"x.wasm","integrity":"abc"}]"#, "f.yaml: server 'a': attach[0]: integrity must be sha256: and 64 hex digits"),
            (r#"[{"file":"x.wasm","config":1}]"#, "f.yaml: server 'a': attach[0]: config must be a string"),
            (r#"[{"file":"x.wasm","phases":[]}]"#, "f.yaml: server 'a': attach[0]: phases must be a list of request and response"),
            (r#"[{"file":"x.wasm","phases":"request"}]"#, "f.yaml: server 'a': attach[0]: phases must be a list of request and response"),
        ] {
            let json = format!(r#"{{"servers":{{"a":{{"source":"x","attach":{attach}}}}}}}"#);
            let e = parse(&json).unwrap_err();
            assert_eq!((e.code, e.detail.as_str()), (E_DATA, msg), "{json}");
        }
    }
}
