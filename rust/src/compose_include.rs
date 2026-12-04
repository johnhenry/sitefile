//! `include` and `extends` of a Compose file (port of `src/compose-include.ts`, issue #359), for the
//! keys `sitefile up` reads.
//!
//! ```yaml
//! include:
//!   - ./docs/compose.yaml                 # its services join this file's; its paths are relative to its folder
//!   - path: ./api/compose.yaml
//!     project_directory: ./api            # what its relative paths are resolved against (default: its folder)
//!     env_file: ./api/dev.env             # its variables (default: .env in its project directory)
//! services:
//!   app:
//!     extends: base                       # or { service: base, file: ./common.yaml }
//!     ports: ["8081:80"]
//! ```
//!
//! - An included file is read as a Compose file of its own: interpolated with its own variables (the
//!   environment, then the including file's variables, then its env file), its own `include` and
//!   `extends` followed, and its services added before the including file's. A service name defined
//!   twice is an error.
//! - `extends` gives a service the keys of another one, of the same file or of `file`. Mappings merge
//!   key by key (`labels`, `build`, …; a `labels` list of `name=value` counts as a mapping), sequences
//!   append (`ports`, `profiles`, …; an entry equal to one already there is not repeated, and a
//!   `volumes` entry replaces the base's entry with the same container path), anything else is
//!   replaced by the extending service's value. Relative paths of a base from another folder (`build`,
//!   `volumes`) are made absolute.
//! - Every path (an included file, its `project_directory` and `env_file`, an `extends.file`) must be
//!   inside the project directory, the folder of the Compose file given to the command, also after
//!   symbolic links are followed; `allow_outside` (`--allow-outside`) lifts that.
//! - Includes nest at most [`MAX_INCLUDE_DEPTH`] files deep; a cycle of includes or of `extends` is an
//!   error.

use crate::compose_env::{
    compose_environment_in, interpolate_value, Environment, InterpolationState,
};
use crate::error::{ErrorCode::*, Result, SitefileError};
use crate::export::exporter::resolve_path;
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

pub const MAX_INCLUDE_DEPTH: usize = 16;

type Raw = Map<String, Value>;

pub struct IncludeOptions<'a> {
    /// `--env-file` paths for the file given to the command.
    pub env_files: &'a [String],
    /// `--allow-outside`: paths may leave the project directory.
    pub allow_outside: bool,
    /// Read a .yaml, .yml or .json file as data (`read_definition`).
    pub read: &'a dyn Fn(&str) -> Result<Value>,
}

pub struct ComposeDocument {
    /// The file's data, interpolated, without `include`, its `services` holding every service with
    /// `extends` applied.
    pub value: Value,
    /// Service name → the directory its relative paths are resolved against, for services of
    /// included files.
    pub dirs: Vec<(String, PathBuf)>,
    /// The variables of the file given to the command.
    pub env: Environment,
}

struct Context<'a> {
    options: &'a IncludeOptions<'a>,
    /// The project directory and its real path.
    root: PathBuf,
    real_root: PathBuf,
}

fn fail<T>(label: &str, detail: impl AsRef<str>) -> Result<T> {
    Err(SitefileError::plain(
        E_DATA,
        format!("{label}: {}", detail.as_ref()),
    ))
}

fn is_relative(s: &str) -> bool {
    s == "." || s == ".." || s.starts_with("./") || s.starts_with("../")
}

/// The real path of `p`, or for one that does not exist, of the nearest folder that does with the
/// rest added.
fn real_path(p: &Path) -> PathBuf {
    match crate::platform::canonicalize(p) {
        Ok(real) => real,
        Err(_) => match (p.parent(), p.file_name()) {
            (Some(parent), Some(name)) => real_path(parent).join(name),
            _ => p.to_path_buf(),
        },
    }
}

/// `written` (relative to `dir`) as an absolute path, refused when it leaves the project directory.
fn resolve_inside(
    ctx: &Context,
    label: &str,
    what: &str,
    dir: &Path,
    written: &str,
) -> Result<PathBuf> {
    let abs = resolve_path(&dir.join(written));
    if ctx.options.allow_outside {
        return Ok(abs);
    }
    if !abs.starts_with(&ctx.root) || !real_path(&abs).starts_with(&ctx.real_root) {
        return Err(SitefileError::plain(
            E_PATH_ESCAPE,
            format!("{label}: {what} '{written}' is outside the project directory (pass --allow-outside to allow it)"),
        ));
    }
    Ok(abs)
}

/// Why a file that could not be read could not be: `None` when it does not exist (`E_NOT_FOUND`), else
/// the words a message ends with (`E_UNSUPPORTED_FILE`: it is there, and is not a file that can be
/// read). Found by looking at the file again, so that both implementations say the same whatever
/// their platform's error text. TypeScript twin: `readFailure` in `src/compose-include.ts`.
pub fn read_failure(file: &Path) -> Option<&'static str> {
    use std::io::ErrorKind;
    let missing =
        |e: &std::io::Error| matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory);
    match std::fs::metadata(file) {
        Err(e) if missing(&e) => return None,
        Err(_) => return Some("permission denied"),
        Ok(m) if m.is_dir() => return Some("it is a directory, not a file"),
        Ok(_) => {}
    }
    match std::fs::File::open(file) {
        Err(e) if missing(&e) => None,
        Err(e) if e.kind() == ErrorKind::PermissionDenied => Some("permission denied"),
        _ => Some("it exists but could not be read"),
    }
}

/// The data of an included or extended file; one that cannot be read is an error naming where it was
/// asked for: `E_NOT_FOUND` when it does not exist, `E_UNSUPPORTED_FILE` with the reason when it does
/// ([`read_failure`]).
fn read_file(ctx: &Context, label: &str, what: &str, written: &str, abs: &Path) -> Result<Value> {
    (ctx.options.read)(&abs.display().to_string()).map_err(|e| {
        if e.code == E_NOT_FOUND {
            SitefileError::plain(
                E_NOT_FOUND,
                format!("{label}: {what} '{written}' cannot be read"),
            )
        } else if e.code == E_UNSUPPORTED_FILE {
            SitefileError::plain(
                E_UNSUPPORTED_FILE,
                format!(
                    "{label}: {what} '{written}' cannot be read: {}",
                    read_failure(abs).unwrap_or("it exists but could not be read")
                ),
            )
        } else {
            e
        }
    })
}

/// A `labels` list of `name=value` as a mapping.
fn labels_mapping(list: &[Value]) -> Option<Value> {
    let mut out = Raw::new();
    for item in list {
        let item = item.as_str()?;
        match item.split_once('=') {
            Some((k, v)) => out.insert(k.to_string(), Value::String(v.to_string())),
            None => out.insert(item.to_string(), Value::String(String::new())),
        };
    }
    Some(Value::Object(crate::render::js::object_order(out)))
}

/// The container path of a `volumes` entry.
fn volume_target(entry: &Value) -> Option<String> {
    match entry {
        Value::String(s) => s.split(':').nth(1).map(str::to_string),
        Value::Object(o) => o.get("target").and_then(Value::as_str).map(str::to_string),
        _ => None,
    }
}

/// `own` over `base`, by the rules of `extends`.
fn merge_value(key: &str, base: Value, own: Value) -> Value {
    let (mut base, mut own) = (base, own);
    if key == "labels" {
        if let (Value::Array(list), Value::Object(_)) = (&base, &own) {
            if let Some(m) = labels_mapping(list) {
                base = m;
            }
        }
        if let (Value::Object(_), Value::Array(list)) = (&base, &own) {
            if let Some(m) = labels_mapping(list) {
                own = m;
            }
        }
    }
    match (base, own) {
        (Value::Object(b), Value::Object(o)) => Value::Object(merge_mappings(b, o)),
        (Value::Array(b), Value::Array(o)) => {
            let mut out = b;
            for item in o {
                if key == "volumes" {
                    if let Some(target) = volume_target(&item) {
                        out.retain(|x| volume_target(x).as_deref() != Some(target.as_str()));
                    }
                }
                if !out.contains(&item) {
                    out.push(item);
                }
            }
            Value::Array(out)
        }
        (_, own) => own,
    }
}

fn merge_mappings(base: Raw, own: Raw) -> Raw {
    let mut out = base;
    for (k, v) in own {
        let merged = match out.get(&k) {
            Some(b) => merge_value(&k, b.clone(), v),
            None => v,
        };
        out.insert(k, merged);
    }
    crate::render::js::object_order(out)
}

/// A service whose relative `build` and `volumes` paths, written for `dir`, are absolute.
fn absolute_paths(service: &Raw, dir: &Path) -> Raw {
    let abs = |s: &str| -> String {
        if is_relative(s) {
            resolve_path(&dir.join(s)).display().to_string()
        } else {
            s.to_string()
        }
    };
    let mut out = service.clone();
    match service.get("build") {
        Some(Value::String(b)) => {
            out.insert("build".into(), Value::String(abs(b)));
        }
        Some(Value::Object(b)) => {
            let mut b = b.clone();
            let context = match b.get("context") {
                Some(Value::String(c)) => Value::String(abs(c)),
                None | Some(Value::Null) => Value::String(dir.display().to_string()),
                Some(other) => other.clone(),
            };
            b.insert("context".into(), context);
            out.insert(
                "build".into(),
                Value::Object(crate::render::js::object_order(b)),
            );
        }
        _ => {}
    }
    if let Some(Value::Array(volumes)) = service.get("volumes") {
        let mapped = volumes
            .iter()
            .map(|v| match v {
                Value::String(s) => match s.find(':') {
                    Some(colon) => Value::String(format!("{}{}", abs(&s[..colon]), &s[colon..])),
                    None => v.clone(),
                },
                Value::Object(o) => match o.get("source") {
                    Some(Value::String(source)) => {
                        let mut o = o.clone();
                        o.insert("source".into(), Value::String(abs(source)));
                        Value::Object(o)
                    }
                    _ => v.clone(),
                },
                _ => v.clone(),
            })
            .collect();
        out.insert("volumes".into(), Value::Array(mapped));
    }
    out
}

/// A file's data with its string values interpolated; it must be a mapping.
fn interpolated(
    label: &str,
    value: &Value,
    env: &Environment,
    state: &mut InterpolationState,
) -> Result<Raw> {
    if !value.is_object() {
        return fail(
            label,
            "a Compose file must be a mapping with a services key",
        );
    }
    match interpolate_value(value, env, state, "") {
        Ok(Value::Object(o)) => Ok(o),
        Ok(_) => fail(
            label,
            "a Compose file must be a mapping with a services key",
        ),
        Err((at, detail)) => fail(label, format!("{at}: {detail}")),
    }
}

/// The services of one file's data with `extends` applied, in file order.
struct Extender<'a, 'c> {
    ctx: &'a Context<'c>,
    label: &'a str,
    dir: &'a Path,
    raw: &'a Raw,
    env: &'a Environment,
    files: &'a [PathBuf],
    done: Vec<(String, Value)>,
}

impl Extender<'_, '_> {
    fn resolve(
        &mut self,
        name: &str,
        chain: &[String],
        state: &mut InterpolationState,
    ) -> Result<Value> {
        if let Some((_, v)) = self.done.iter().find(|(n, _)| n == name) {
            return Ok(v.clone());
        }
        let service = self.raw.get(name).cloned().unwrap_or(Value::Null);
        // Shapes are checked by the reader; a service that is not a mapping has nothing to extend.
        let Value::Object(map) = &service else {
            return Ok(service);
        };
        let e = match map.get("extends") {
            None | Some(Value::Null) => return Ok(service),
            Some(e) => e.clone(),
        };
        let (label, at) = (self.label, format!("service '{name}'"));
        if let Some(i) = chain.iter().position(|n| n == name) {
            let mut cycle: Vec<&str> = chain[i..].iter().map(String::as_str).collect();
            cycle.push(name);
            return fail(
                label,
                format!("extends forms a cycle: {}", cycle.join(" -> ")),
            );
        }
        let from = match e {
            Value::String(s) => {
                let mut m = Raw::new();
                m.insert("service".into(), Value::String(s));
                m
            }
            Value::Object(m) => m,
            _ => Raw::new(),
        };
        let base_name = match from.get("service") {
            Some(Value::String(s)) if !s.is_empty() => s.clone(),
            _ => {
                return fail(
                    label,
                    format!(
                        "{at}: extends must be a service name or a mapping with service (and file)"
                    ),
                )
            }
        };
        for k in from.keys() {
            if k != "service" && k != "file" {
                return fail(
                    label,
                    format!("{at}: extends: unknown key '{k}' (expected service, file)"),
                );
            }
        }
        let base = match from.get("file") {
            None | Some(Value::Null) => {
                if !self.raw.contains_key(&base_name) {
                    return fail(
                        label,
                        format!("{at}: extends '{base_name}', which is not a service of this file"),
                    );
                }
                let mut chain = chain.to_vec();
                chain.push(name.to_string());
                self.resolve(&base_name, &chain, state)?
            }
            Some(Value::String(file)) if !file.is_empty() => {
                let abs = resolve_inside(self.ctx, label, "extends.file", self.dir, file)?;
                let real = real_path(&abs);
                if self.files.contains(&real) {
                    return fail(label, format!("{at}: extends.file '{file}' forms a cycle"));
                }
                if self.files.len() >= MAX_INCLUDE_DEPTH {
                    return fail(
                        label,
                        format!(
                            "{at}: extends.file is nested deeper than {MAX_INCLUDE_DEPTH} files"
                        ),
                    );
                }
                let data = read_file(self.ctx, label, "extends.file", file, &abs)?;
                let other = interpolated(file, &data, self.env, state)?;
                let base_dir = abs.parent().unwrap_or(Path::new("/")).to_path_buf();
                let mut files = self.files.to_vec();
                files.push(real);
                let services =
                    extended(self.ctx, file, &base_dir, &other, self.env, &files, state)?;
                let Some((_, found)) = services.into_iter().find(|(n, _)| n == &base_name) else {
                    return fail(
                        label,
                        format!("{at}: extends '{base_name}', which is not a service of '{file}'"),
                    );
                };
                match found {
                    Value::Object(o) if base_dir != self.dir => {
                        Value::Object(absolute_paths(&o, &base_dir))
                    }
                    other => other,
                }
            }
            Some(_) => return fail(label, format!("{at}: extends.file must be a path")),
        };
        let Value::Object(base) = base else {
            return fail(
                label,
                format!("{at}: extends '{base_name}', which is not a mapping"),
            );
        };
        let mut own = map.clone();
        own.remove("extends");
        Ok(Value::Object(merge_mappings(base, own)))
    }
}

fn extended(
    ctx: &Context,
    label: &str,
    dir: &Path,
    value: &Raw,
    env: &Environment,
    files: &[PathBuf],
    state: &mut InterpolationState,
) -> Result<Vec<(String, Value)>> {
    let raw = match value.get("services") {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(Value::Object(raw)) => raw,
        Some(_) => return fail(label, "services must be a mapping of name: service"),
    };
    let mut x = Extender {
        ctx,
        label,
        dir,
        raw,
        env,
        files,
        done: Vec::new(),
    };
    for name in raw.keys() {
        let v = x.resolve(name, &[], state)?;
        x.done.push((name.clone(), v));
    }
    Ok(x.done)
}

struct Include {
    path: String,
    project_directory: Option<String>,
    env_files: Vec<String>,
}

fn includes_of(label: &str, raw: Option<&Value>) -> Result<Vec<Include>> {
    const SHAPE: &str = "include must be a list of paths or of mappings with path (and project_directory, env_file)";
    let list = match raw {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(Value::Array(list)) => list,
        Some(_) => return fail(label, SHAPE),
    };
    let mut out = Vec::new();
    for entry in list {
        let m = match entry {
            Value::String(s) if !s.is_empty() => {
                out.push(Include {
                    path: s.clone(),
                    project_directory: None,
                    env_files: Vec::new(),
                });
                continue;
            }
            Value::Object(m) => m,
            _ => return fail(label, SHAPE),
        };
        for k in m.keys() {
            if !["path", "project_directory", "env_file"].contains(&k.as_str()) {
                return fail(
                    label,
                    format!(
                        "include: unknown key '{k}' (expected path, project_directory, env_file)"
                    ),
                );
            }
        }
        let path = match m.get("path") {
            Some(Value::Array(p)) if p.len() > 1 => {
                return fail(
                    label,
                    "include: several files in one path (an override) are not supported: list them as separate entries",
                )
            }
            Some(Value::Array(p)) if p.len() == 1 => p[0].clone(),
            Some(p) => p.clone(),
            None => Value::Null,
        };
        let path = match path {
            Value::String(s) if !s.is_empty() => s,
            _ => return fail(label, SHAPE),
        };
        let project_directory = match m.get("project_directory") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
            Some(_) => return fail(label, "include: project_directory must be a path"),
        };
        let env = match m.get("env_file") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(list)) => list.clone(),
            Some(one) => vec![one.clone()],
        };
        let mut env_files = Vec::new();
        for f in env {
            match f {
                Value::String(s) if !s.is_empty() => env_files.push(s),
                _ => return fail(label, "include: env_file must be a path or a list of paths"),
            }
        }
        out.push(Include {
            path,
            project_directory,
            env_files,
        });
    }
    Ok(out)
}

struct Loaded {
    value: Raw,
    services: Vec<(String, Value)>,
    dirs: Vec<(String, PathBuf)>,
}

/// One file: its services (the included ones first) and the directory of each included one.
fn load(
    ctx: &Context,
    label: &str,
    dir: &Path,
    value: &Value,
    env: &Environment,
    files: &[PathBuf],
    state: &mut InterpolationState,
) -> Result<Loaded> {
    let doc = interpolated(label, value, env, state)?;
    let mut services: Vec<(String, Value)> = Vec::new();
    let mut dirs: Vec<(String, PathBuf)> = Vec::new();
    for inc in includes_of(label, doc.get("include"))? {
        let abs = resolve_inside(ctx, label, "include", dir, &inc.path)?;
        let real = real_path(&abs);
        if files.contains(&real) {
            return fail(label, format!("include '{}' forms a cycle", inc.path));
        }
        if files.len() >= MAX_INCLUDE_DEPTH {
            return fail(
                label,
                format!("include is nested deeper than {MAX_INCLUDE_DEPTH} files"),
            );
        }
        let child_dir = match &inc.project_directory {
            None => abs.parent().unwrap_or(Path::new("/")).to_path_buf(),
            Some(d) => resolve_inside(ctx, label, "include.project_directory", dir, d)?,
        };
        let mut env_files = Vec::new();
        for f in &inc.env_files {
            env_files.push(
                resolve_inside(ctx, label, "include.env_file", dir, f)?
                    .display()
                    .to_string(),
            );
        }
        // The including file's variables come before the included file's own.
        let default_label = format!(
            "{}.env",
            &inc.path[..inc.path.rfind('/').map_or(0, |i| i + 1)]
        );
        let child_env =
            compose_environment_in(env.layer(), &child_dir, &default_label, &env_files, state)?;
        let data = read_file(ctx, label, "include", &inc.path, &abs)?;
        let mut child_files = files.to_vec();
        child_files.push(real);
        let child = load(
            ctx,
            &inc.path,
            &child_dir,
            &data,
            &child_env,
            &child_files,
            state,
        )?;
        for (name, service) in child.services {
            if services.iter().any(|(n, _)| n == &name) {
                return fail(
                    label,
                    format!(
                        "include '{}': service '{name}' is already defined by another included file",
                        inc.path
                    ),
                );
            }
            let d = child
                .dirs
                .iter()
                .find(|(n, _)| n == &name)
                .map(|(_, d)| d.clone())
                .unwrap_or_else(|| child_dir.clone());
            dirs.push((name.clone(), d));
            services.push((name, service));
        }
    }
    for (name, service) in extended(ctx, label, dir, &doc, env, files, state)? {
        if services.iter().any(|(n, _)| n == &name) {
            return fail(
                label,
                format!("service '{name}' is also defined by an included file"),
            );
        }
        services.push((name, service));
    }
    Ok(Loaded {
        value: doc,
        services,
        dirs,
    })
}

/// The Compose file given to the command (`value`, read from `file` in `dir`), interpolated, with
/// its includes merged in and `extends` applied.
pub fn load_compose_document(
    file: &str,
    dir: &Path,
    value: &Value,
    options: &IncludeOptions,
    state: &mut InterpolationState,
) -> Result<ComposeDocument> {
    let default_label = format!("{}.env", &file[..file.rfind('/').map_or(0, |i| i + 1)]);
    let env = compose_environment_in(
        Environment::default(),
        dir,
        &default_label,
        options.env_files,
        state,
    )?;
    let ctx = Context {
        options,
        root: dir.to_path_buf(),
        real_root: real_path(dir),
    };
    let real = real_path(&resolve_path(Path::new(file)));
    let top = load(&ctx, file, dir, value, &env, &[real], state)?;
    let had_services = top.value.get("services").is_some_and(Value::is_object);
    let mut services = Raw::new();
    for (name, service) in top.services {
        services.insert(name, service);
    }
    let any = !services.is_empty();
    let services = Value::Object(crate::render::js::object_order(services));
    let mut out = Raw::new();
    let mut placed = false;
    for (k, v) in top.value {
        if k == "include" {
            continue;
        }
        if k == "services" {
            if any || had_services {
                out.insert(k, services.clone());
            } else {
                out.insert(k, v);
            }
            placed = true;
        } else {
            out.insert(k, v);
        }
    }
    if !placed && any {
        out.insert("services".into(), services);
    }
    Ok(ComposeDocument {
        value: Value::Object(crate::render::js::object_order(out)),
        dirs: top.dirs,
        env,
    })
}

#[cfg(test)]
mod tests {
    #[allow(unused_imports)]
    use crate::error::ErrorCode::*;
    use crate::servers_file::{load_project_file, ProjectFile};
    use serde_json::json;
    use std::path::{Path, PathBuf};

    fn project(name: &str, files: &[(&str, &str)]) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("sitefile-include-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        for (rel, text) in files {
            let p = dir.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, text).unwrap();
        }
        crate::platform::canonicalize(&dir).unwrap()
    }

    fn load(dir: &Path, allow_outside: bool) -> crate::error::Result<ProjectFile> {
        load_project_file(
            &dir.join("compose.yaml").display().to_string(),
            &[],
            true,
            allow_outside,
        )
    }

    /// The same file as "extends: mappings merge, …" in test/compose.test.ts.
    #[test]
    fn extends_merges_mappings_appends_sequences_and_replaces_the_rest() {
        let dir = project(
            "extends",
            &[(
                "compose.yaml",
                "services:\n  base:\n    image: base:1\n    build: { context: ./ctx, args: { A: \"1\", B: \"2\" } }\n    labels: [\"one=1\", \"two=2\"]\n    profiles: [a, b]\n    ports: [\"8080:80\"]\n    volumes: [\"./base:/site:ro\", \"./data:/data\"]\n    depends_on: [other]\n  mid:\n    extends: base\n    image: mid:1\n    build: { args: { B: \"3\", C: \"4\" }, target: site }\n    labels: { two: \"II\", three: \"3\" }\n    profiles: [b, c]\n    volumes: [\"./mid:/site\"]\n  top:\n    extends: { service: mid }\n    ports: [\"8080:80\", \"8081:80\"]\n    depends_on: [base]\n  other:\n    image: other:1\n",
            )],
        );
        let ProjectFile::Compose(file) = load(&dir, false).unwrap() else {
            panic!("not a Compose file");
        };
        let raw = |name: &str| {
            serde_json::Value::Object(
                file.services
                    .iter()
                    .find(|s| s.name == name)
                    .unwrap()
                    .raw
                    .clone(),
            )
        };
        assert_eq!(
            raw("mid"),
            json!({
                "image": "mid:1",
                "build": { "context": "./ctx", "args": { "A": "1", "B": "3", "C": "4" }, "target": "site" },
                "labels": { "one": "1", "two": "II", "three": "3" },
                "profiles": ["a", "b", "c"],
                "ports": ["8080:80"],
                "volumes": ["./data:/data", "./mid:/site"],
                "depends_on": ["other"],
            })
        );
        assert_eq!(raw("top")["ports"], json!(["8080:80", "8081:80"]));
        assert_eq!(raw("top")["depends_on"], json!(["other", "base"]));
        assert!(raw("top").get("extends").is_none());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // The paths are written into YAML double-quoted strings, which a Windows path's backslashes
    // would not survive.
    #[cfg(unix)]
    #[test]
    fn included_services_keep_their_folder_and_paths_stay_inside_the_project() {
        let outside = project(
            "outside",
            &[(
                "compose.yaml",
                "services:\n  far:\n    volumes: [\"./site:/site:ro\"]\n",
            )],
        );
        let dir = project(
            "inside",
            &[
                ("compose.yaml", "include: [./docs/compose.yaml]\nservices:\n  app:\n    image: a:1\n"),
                ("docs/compose.yaml", "services:\n  docs:\n    volumes: [\"./public:/site:ro\"]\n    labels:\n      tag: \"${SF_T_TAG}\"\n"),
                ("docs/.env", "SF_T_TAG=from-docs\n"),
            ],
        );
        let ProjectFile::Compose(file) = load(&dir, false).unwrap() else {
            panic!("not a Compose file");
        };
        let names: Vec<(&str, PathBuf)> = file
            .services
            .iter()
            .map(|s| (s.name.as_str(), s.dir.clone()))
            .collect();
        assert_eq!(names, [("docs", dir.join("docs")), ("app", dir.clone())]);
        assert_eq!(file.services[0].raw["labels"]["tag"], json!("from-docs"));
        assert!(file.unset.is_empty());
        let escapes = |yaml: String| {
            std::fs::write(dir.join("compose.yaml"), yaml).unwrap();
            let e = load(&dir, false).unwrap_err();
            assert_eq!(e.code, E_PATH_ESCAPE, "{}", e.detail);
            assert!(e
                .detail
                .ends_with("is outside the project directory (pass --allow-outside to allow it)"));
        };
        let far = outside.join("compose.yaml").display().to_string();
        escapes(format!("include: [\"{far}\"]\nservices: {{}}\n"));
        escapes("include: [../elsewhere.yaml]\nservices: {}\n".to_string());
        escapes(
            "include:\n  - path: ./docs/compose.yaml\n    project_directory: ..\nservices: {}\n"
                .to_string(),
        );
        escapes(format!(
            "services:\n  a:\n    extends: {{ service: far, file: \"{far}\" }}\n"
        ));
        std::os::unix::fs::symlink(&far, dir.join("link.yaml")).unwrap();
        escapes("include: [./link.yaml]\nservices: {}\n".to_string());
        // --allow-outside: the included service keeps its own folder, and the extended one's
        // relative path is made absolute there.
        std::fs::write(
            dir.join("compose.yaml"),
            format!("include: [\"{far}\"]\nservices:\n  near:\n    extends: {{ service: far, file: \"{far}\" }}\n"),
        )
        .unwrap();
        let ProjectFile::Compose(file) = load(&dir, true).unwrap() else {
            panic!("not a Compose file");
        };
        assert_eq!(file.services[0].dir, outside);
        assert_eq!(
            file.services[1].raw["volumes"],
            json!([format!("{}:/site:ro", outside.join("site").display())])
        );
        std::fs::remove_dir_all(&dir).unwrap();
        std::fs::remove_dir_all(&outside).unwrap();
    }
}
