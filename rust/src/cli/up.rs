//! `sitefile up`, `down` and `ps` (port of `src/cli/up.ts`, issue #223).

use super::args::{flag, string, string_s, strings, OptSpec, Parsed};
use super::common::{err, out, pretty_json, require_args, table, usage, Command};
use super::servers::grace_of;
use crate::compose_file::{
    compose_build_context, compose_build_names_file, compose_describe, compose_folder_only,
    compose_from_servers, compose_has_build, compose_has_volumes, compose_order, compose_site,
    profile_selected, ComposeFile, ComposeService, ComposeSite, ExportedServer,
    COMPOSE_FOLDER_IMAGE,
};
use crate::error::{ErrorCode::*, Result, SitefileError};
use crate::server::format_url;
use crate::servers::{
    archive_source, is_regular_file, is_running, looks_like_dir, parse_publish, resolve_source,
    restart_detached, serve_detached_with, stop_server, Bind, DetachedServe, ServerRegistry,
    ServerSource, ServerState, WatchBuild,
};
use crate::servers_file::{find_servers_file, load_project_file, ProjectFile};
use crate::store::Store;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// A servers-file source: a path (`./dist`, `../site.zip`, `/abs`) relative to
/// the file's directory; otherwise an image reference or ID, else an archive
/// file by that name next to the file.
fn file_source(store: &Store, dir: &Path, src: &str) -> Result<(String, ServerSource)> {
    if src.starts_with("bucket:") {
        return resolve_source(store, src);
    }
    if looks_like_dir(src) {
        let p = crate::export::exporter::resolve_path(&dir.join(src));
        return resolve_source(store, &p.display().to_string());
    }
    match store.resolve(src) {
        Ok(id) => Ok((src.to_string(), ServerSource::Image { image_id: id })),
        Err(e) => {
            let file = crate::export::exporter::resolve_path(&dir.join(src))
                .display()
                .to_string();
            if e.code == E_NOT_FOUND && is_regular_file(&file) {
                return Ok(archive_source(&file));
            }
            Err(e)
        }
    }
}

/// What a site of the file is: a server of a servers file, or a site service of a Compose file.
enum Kind {
    Server { source: String, spa: bool },
    Service(Box<ComposeSite>),
}

/// One entry that is a site.
struct Site {
    name: String,
    publish: Option<String>,
    /// Compose `depends_on`.
    depends_on: Vec<String>,
    kind: Kind,
}

/// Every entry in file order: a site, or a Compose service that is not one.
struct Entry {
    name: String,
    shown: String,
    site: bool,
}

/// A servers file or a Compose file, as up, down and ps use it.
struct Plan {
    label: String,
    /// `server` (a servers file) or `service` (a Compose file), for messages.
    what: &'static str,
    dir: PathBuf,
    compose: Option<ComposeFile>,
    rows: Vec<Entry>,
    sites: Vec<Site>,
    /// Compose services left for a container engine: `db (image postgres:16)`.
    skipped: Vec<String>,
    /// Compose keys that are not read, each once, in file order.
    ignored: Vec<String>,
    /// Compose site services that serve a folder and name no image or build, which a container
    /// engine refuses.
    folder_only: Vec<String>,
}

/// The servers file or Compose file and its real path (the `project` its servers are recorded with).
fn open(v: &Parsed) -> Result<(ProjectFile, String)> {
    let name = find_servers_file(v.str("file"))?;
    let file = load_project_file(&name)?;
    let real = crate::platform::canonicalize(&name)
        .map_err(|_| {
            SitefileError::plain(E_NOT_FOUND, format!("cannot read servers file '{name}'"))
        })?
        .display()
        .to_string();
    Ok((file, real))
}

/// Every name of the file, in file order.
fn names_of(f: &ProjectFile) -> Vec<String> {
    match f {
        ProjectFile::Servers(file) => file.servers.iter().map(|s| s.name.clone()).collect(),
        ProjectFile::Compose(file) => file.services.iter().map(|s| s.name.clone()).collect(),
    }
}

fn label_of(f: &ProjectFile) -> &str {
    match f {
        ProjectFile::Servers(file) => &file.label,
        ProjectFile::Compose(file) => &file.label,
    }
}

/// Whether an image reference names a site image of the local store (its manifest has a site layer).
fn is_site_image(store: &Store, reference: &str) -> bool {
    store
        .resolve(reference)
        .and_then(|id| store.details(&id))
        .map(|d| !crate::export::oci::site_layer_indices(&d.manifest, &d.config).is_empty())
        .unwrap_or(false)
}

/// Whether a Compose service is a site. The `dev.sitefile.site` label decides when it is there.
/// Without it: a `build` is a site when its context holds a recipe (and `build.dockerfile` names no
/// other file), an `image` when it is a site image of the local store (nothing is pulled to find
/// out), and a service with neither when it lists a volume.
fn is_site(store: &Store, file: &ComposeFile, s: &ComposeService) -> bool {
    if let Some(site) = s.site {
        return site;
    }
    if compose_has_build(s) {
        return match compose_build_context(s) {
            Some(context) if !compose_build_names_file(s) => {
                let dir = crate::export::exporter::resolve_path(&file.dir.join(context));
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

/// A detached server with every option off.
fn plain_serve(label: String, source: ServerSource, spa: bool) -> DetachedServe {
    DetachedServe {
        label,
        source,
        name: None,
        bind: Bind {
            host: "127.0.0.1".into(),
            port: 0,
        },
        spa,
        spa_exclude: Vec::new(),
        spa_fallback: None,
        base: None,
        rewrite_base: None,
        host_profile: None,
        html_handling: None,
        keep_os_metadata: false,
        allowed_hosts: Vec::new(),
        cors: false,
        isolate: None,
        cache: None,
        log_format: None,
        log_ip: false,
        quiet: false,
        auth: Vec::new(),
        auth_file: None,
        max_connections_per_ip: 0,
        hide_base: false,
        allow_ip: None,
        deny_ip: None,
        expires: None,
        tls_cert: None,
        tls_key: None,
        compress: false,
        throttle: None,
        mime: None,
        country: None,
        strict_site_files: false,
        watch: false,
        poll_ms: None,
        sync: None,
        reload: None,
        build: None,
        page: Default::default(),
        project: None,
    }
}

/// What a site service serves: its folder, else its build (built in memory, rebuilt on change),
/// else its image.
fn compose_serve(store: &Store, dir: &Path, site: &ComposeSite) -> Result<DetachedServe> {
    let with_options = |mut d: DetachedServe| {
        d.isolate = site.isolate.clone();
        d.reload = site.reload.as_deref().map(|m| m == "morph");
        d
    };
    if let Some(folder) = &site.folder {
        let p = crate::export::exporter::resolve_path(&dir.join(folder));
        let (label, source) = resolve_source(store, &p.display().to_string())?;
        return Ok(with_options(plain_serve(label, source, site.spa)));
    }
    if let Some(b) = &site.build {
        let context = crate::export::exporter::resolve_path(&dir.join(&b.context));
        if !std::fs::metadata(&context)
            .map(|m| m.is_dir())
            .unwrap_or(false)
        {
            return Err(SitefileError::plain(
                E_NOT_FOUND,
                format!("build context '{}' is not a directory", b.context),
            ));
        }
        let sitefile = match &b.recipe {
            None => {
                crate::recipe::resolve_recipe(&context)?;
                None
            }
            Some(recipe) => {
                let file = crate::export::exporter::resolve_path(&context.join(recipe))
                    .display()
                    .to_string();
                if !is_regular_file(&file) {
                    return Err(SitefileError::plain(
                        E_NOT_FOUND,
                        format!("build.dockerfile '{recipe}' is not a file of the context"),
                    ));
                }
                Some(file)
            }
        };
        crate::build_args::collect_build_args(&[], &b.args)
            .map_err(|e| SitefileError::plain(E_DATA, format!("build.args: {}", e.detail)))?;
        let real = crate::platform::canonicalize(&context).unwrap_or(context.clone());
        let mut d = plain_serve(
            context.display().to_string(),
            ServerSource::Dir {
                path: real.display().to_string(),
            },
            site.spa,
        );
        d.watch = true;
        d.build = Some(WatchBuild {
            sitefile,
            target: b.target.clone(),
            build_args: b
                .args
                .iter()
                .map(|kv| {
                    if kv.contains('=') {
                        kv.clone()
                    } else {
                        format!("{kv}={}", std::env::var(kv).unwrap_or_default())
                    }
                })
                .collect(),
            ..Default::default()
        });
        return Ok(with_options(d));
    }
    let image = site.image.clone().unwrap_or_default();
    match store.resolve(&image) {
        Ok(id) => Ok(with_options(plain_serve(
            image,
            ServerSource::Image { image_id: id },
            site.spa,
        ))),
        Err(e) if e.code == E_NOT_FOUND => Err(SitefileError::plain(
            E_NOT_FOUND,
            format!(
                "{}; \"sitefile up\" does not pull (run \"sitefile pull {image}\")",
                e.detail
            ),
        )),
        Err(e) => Err(e),
    }
}

fn resolve(store: &Store, plan: &Plan, site: &Site) -> Result<DetachedServe> {
    match &site.kind {
        Kind::Server { source, spa } => {
            let (label, source) = file_source(store, &plan.dir, source)?;
            Ok(plain_serve(label, source, *spa))
        }
        Kind::Service(s) => compose_serve(store, &plan.dir, s),
    }
}

/// Read the file as a plan: for a Compose file, decide which services are sites and read those strictly.
fn plan_of(store: &Store, f: &ProjectFile) -> Result<Plan> {
    let file = match f {
        ProjectFile::Servers(file) => {
            return Ok(Plan {
                label: file.label.clone(),
                what: "server",
                dir: file.dir.clone(),
                compose: None,
                rows: file
                    .servers
                    .iter()
                    .map(|s| Entry {
                        name: s.name.clone(),
                        shown: s.source.clone(),
                        site: true,
                    })
                    .collect(),
                sites: file
                    .servers
                    .iter()
                    .map(|s| Site {
                        name: s.name.clone(),
                        publish: s.publish.clone(),
                        depends_on: Vec::new(),
                        kind: Kind::Server {
                            source: s.source.clone(),
                            spa: s.spa,
                        },
                    })
                    .collect(),
                skipped: Vec::new(),
                ignored: Vec::new(),
                folder_only: Vec::new(),
            })
        }
        ProjectFile::Compose(file) => file,
    };
    let mut rows = Vec::new();
    let mut sites = Vec::new();
    let mut skipped = Vec::new();
    let mut ignored = file.ignored.clone();
    let mut folder_only = Vec::new();
    for s in &file.services {
        if !is_site(store, file, s) {
            rows.push(Entry {
                name: s.name.clone(),
                shown: s
                    .image
                    .clone()
                    .or_else(|| compose_build_context(s))
                    .unwrap_or_default(),
                site: false,
            });
            skipped.push(format!("{} ({})", s.name, compose_describe(s)));
            continue;
        }
        let site = compose_site(file, s)?;
        for k in &site.ignored {
            if !ignored.contains(k) {
                ignored.push(k.clone());
            }
        }
        if compose_folder_only(s, &site) {
            folder_only.push(s.name.clone());
        }
        let shown = site
            .folder
            .clone()
            .or_else(|| site.build.as_ref().map(|b| b.context.clone()))
            .or_else(|| site.image.clone())
            .unwrap_or_default();
        rows.push(Entry {
            name: s.name.clone(),
            shown,
            site: true,
        });
        sites.push(Site {
            name: s.name.clone(),
            publish: site.publish.clone(),
            depends_on: s.depends_on.clone(),
            kind: Kind::Service(Box::new(site)),
        });
    }
    Ok(Plan {
        label: file.label.clone(),
        what: "service",
        dir: file.dir.clone(),
        compose: Some(file.clone()),
        rows,
        sites,
        skipped,
        ignored,
        folder_only,
    })
}

/// The `warning:` line for Compose keys that are not read: each key once, by name.
fn warn_ignored(plan: &Plan) {
    if !plan.ignored.is_empty() {
        err(&format!(
            "warning: {}: ignored (no meaning for a site): {}\n",
            plan.label,
            plan.ignored.join(", ")
        ));
    }
}

/// The `note:` line of `up` for folder services a container engine would refuse (issue #358): one
/// line naming them and the fix. sitefile serves them all the same.
fn note_folder_only(plan: &Plan) {
    if !plan.folder_only.is_empty() {
        err(&format!(
            "note: {}: docker compose would reject this file: no image or build for {} (add \"image: {COMPOSE_FOLDER_IMAGE}\" beside the folder; sitefile serves the folder and never pulls the image)\n",
            plan.label,
            plan.folder_only.join(", ")
        ));
    }
}

/// `--profile` values and `COMPOSE_PROFILES` (comma-separated).
fn active_profiles(v: &Parsed) -> Vec<String> {
    let mut out = v.strs("profile");
    if let Ok(env) = std::env::var("COMPOSE_PROFILES") {
        out.extend(
            env.split(',')
                .map(str::trim)
                .filter(|p| !p.is_empty())
                .map(str::to_string),
        );
    }
    out
}

fn parse_publish_for(
    label: &str,
    what: &str,
    name: &str,
    key: &str,
    publish: Option<&str>,
) -> Result<Bind> {
    parse_publish(publish).map_err(|e| {
        SitefileError::plain(
            E_DATA,
            format!("{label}: {what} '{name}': {key}: {}", e.detail),
        )
    })
}

const FILE_FLAG: &str =
    "-f, --file <path>   servers file or Compose file (default: sitefile.servers.yaml, .yml or .json, else compose.yaml, here)";
const UP_FLAGS: &[&str] = &[
    FILE_FLAG,
    "--profile <name>    also start Compose services with this profile (repeatable; * for all; also COMPOSE_PROFILES)",
    "--strict            a Compose service that is not a site is an error",
    "--export compose    print the servers file as a Compose file and start nothing",
    "--time <secs>       grace period before SIGKILL when a server is replaced (default 5)",
];
const DOWN_FLAGS: &[&str] = &[
    FILE_FLAG,
    "--time <secs>       grace period before SIGKILL (default 5)",
];
const PS_FLAGS: &[&str] = &[FILE_FLAG, "--json              machine-readable output"];
const UP_OPTS: &[OptSpec] = &[
    string_s("file", 'f'),
    string("time"),
    strings("profile"),
    flag("strict"),
    string("export"),
];
const DOWN_OPTS: &[OptSpec] = &[string_s("file", 'f'), string("time")];
const PS_OPTS: &[OptSpec] = &[string_s("file", 'f'), flag("json")];

pub const UP: Command = Command {
    name: "up",
    summary: "start the servers of a servers file or Compose file (detached; idempotent)",
    usage: "up [-f file] [--profile name] [--strict] [--export compose] [--time secs]",
    description: "Start every server of the servers file in the background, as serve -d would, named by its key. Running again\nis safe: a server that is running with the same source, address and options is left alone, an exited one is\nrestarted, and one whose entry changed is replaced. Every source is checked before anything starts. A server\nwith the same name that this file did not start is refused (remove it with \"sitefile rm <name>\").\n\nThe file may be a Compose file (a services key): image, build, ports, labels, profiles, depends_on and volumes\nare read. A service that is not a site is left for a container engine and named in one line (an error with\n--strict). A service is a site when its dev.sitefile.site label says so; without the label, when its image is\na site image of the local store, its build context holds a recipe, or it has only a folder under volumes.",
    flags: UP_FLAGS,
    options: UP_OPTS,
    run: run_up,
};

pub const DOWN: Command = Command {
    name: "down",
    summary: "stop and remove the servers a servers file or Compose file started",
    usage: "down [-f file] [--time secs]",
    description: "Stop (SIGTERM, then SIGKILL after --time seconds) and remove every server that \"sitefile up\" started from the\nservers file or Compose file, also ones no longer listed in it (and whatever their profile). Servers started\notherwise are not touched.",
    flags: DOWN_FLAGS,
    options: DOWN_OPTS,
    run: run_down,
};

pub const PS: Command = Command {
    name: "ps",
    summary: "list the servers of a servers file or Compose file",
    usage: "ps [-f file] [--json]",
    description: "List the servers of the servers file in file order: running, exited, or not created (never started by \"sitefile up\"),\nthen servers it started that are no longer listed in it. For a Compose file, a service that is not a site is listed\nas left for a container engine.",
    flags: PS_FLAGS,
    options: PS_OPTS,
    run: run_ps,
};

fn same_config(cur: &ServerState, w: &DetachedServe) -> bool {
    let build = |b: &Option<WatchBuild>| {
        b.as_ref()
            .map(|b| (b.sitefile.clone(), b.target.clone(), b.build_args.clone()))
    };
    cur.source == w.source
        && cur.spa == w.spa
        && cur.keep_os_metadata == w.keep_os_metadata
        && cur.bind == w.bind
        && cur.isolate == w.isolate
        && cur.reload.as_deref() == w.reload.map(|morph| if morph { "morph" } else { "full" })
        && cur.watch == w.watch
        && build(&cur.build) == build(&w.build)
}

fn run_up(v: &Parsed) -> Result<i32> {
    require_args(&v.positionals, 0, 0, "no arguments")?;
    let grace = grace_of(v)?;
    let format = v.str("export");
    if let Some(f) = format.filter(|f| *f != "compose") {
        return usage(format!("--export expects compose, got '{f}'"));
    }
    let (read, project) = open(v)?;
    if format.is_some() {
        let ProjectFile::Servers(file) = &read else {
            return usage(format!(
                "--export compose: '{}' is already a Compose file",
                label_of(&read)
            ));
        };
        let mut servers = Vec::new();
        for s in &file.servers {
            let bind = match s.publish.as_deref() {
                None => None,
                publish => Some(parse_publish_for(
                    &file.label,
                    "server",
                    &s.name,
                    "publish",
                    publish,
                )?),
            };
            servers.push(ExportedServer {
                name: s.name.clone(),
                source: s.source.clone(),
                spa: s.spa,
                bind,
            });
        }
        out(&compose_from_servers(&servers));
        return Ok(0);
    }
    let profiles = active_profiles(v);
    if matches!(read, ProjectFile::Servers(_)) && !v.strs("profile").is_empty() {
        return usage(format!(
            "--profile needs a Compose file; '{}' is a servers file",
            label_of(&read)
        ));
    }
    let store = Store::open_default()?;
    let file = plan_of(&store, &read)?;
    if v.flag("strict") && !file.skipped.is_empty() {
        return Err(SitefileError::plain(
            E_DATA,
            format!(
                "{}: --strict: not a site: {}",
                file.label,
                file.skipped.join(", ")
            ),
        ));
    }
    warn_ignored(&file);
    let selected: Vec<&Site> = match &file.compose {
        Some(compose) => file
            .sites
            .iter()
            .filter(|s| {
                compose
                    .services
                    .iter()
                    .find(|x| x.name == s.name)
                    .is_some_and(|x| profile_selected(x, &profiles))
            })
            .collect(),
        None => file.sites.iter().collect(),
    };
    let names: Vec<String> = selected.iter().map(|s| s.name.clone()).collect();
    let order = match &file.compose {
        Some(compose) => compose_order(compose, &names),
        None => names,
    };
    // Resolve everything first: a typo or a missing directory starts nothing.
    let mut wanted: Vec<(DetachedServe, &Site)> = Vec::new();
    for name in &order {
        let Some(s) = selected.iter().find(|x| &x.name == name) else {
            continue;
        };
        let mut d = resolve(&store, &file, s).map_err(|e| {
            SitefileError::new(
                e.code,
                format!("{}: {} '{}': {}", file.label, file.what, s.name, e.detail),
                e.span.clone(),
            )
        })?;
        d.name = Some(s.name.clone());
        d.bind = parse_publish_for(
            &file.label,
            file.what,
            &s.name,
            if file.compose.is_some() {
                "ports"
            } else {
                "publish"
            },
            s.publish.as_deref(),
        )?;
        d.project = Some(project.clone());
        wanted.push((d, s));
    }
    let reg = ServerRegistry::open(Some(store))?;
    let all = reg.all()?;
    for (w, _) in &wanted {
        let name = w.name.as_deref().unwrap_or_default();
        if all
            .iter()
            .any(|s| s.name == name && s.project.as_deref() != Some(project.as_str()))
        {
            return Err(SitefileError::plain(
                E_SERVER,
                format!(
                    "{}: a server named '{name}' already exists and was not started from this file; remove it with \"sitefile rm {name}\"",
                    file.label
                ),
            ));
        }
    }
    // Once everything resolved, so that a run that starts nothing prints its error alone.
    note_folder_only(&file);
    let mut failed = false;
    let mut not_started: Vec<String> = Vec::new();
    for (w, site) in &wanted {
        let name = w.name.clone().unwrap_or_default();
        let needs: Vec<&str> = site
            .depends_on
            .iter()
            .filter(|d| not_started.contains(d))
            .map(String::as_str)
            .collect();
        if !needs.is_empty() {
            err(&format!(
                "error[E_SERVER]: {name}: not started: it depends on {}, which did not start\n",
                needs.join(", ")
            ));
            not_started.push(name);
            failed = true;
            continue;
        }
        let cur = all.iter().find(|s| s.name == name);
        let r = (|| -> Result<()> {
            if let Some(cur) = cur.filter(|c| same_config(c, w)) {
                if is_running(cur) {
                    out(&format!(
                        "{} ({}) is up to date at {}\n",
                        cur.name,
                        cur.id,
                        format_url(&cur.host, cur.port)
                    ));
                    return Ok(());
                }
                let again = restart_detached(&reg, cur, grace, None)?;
                out(&format!(
                    "Restarted {} ({}) serving {} at {}\n",
                    again.name,
                    again.id,
                    again.image,
                    format_url(&again.host, again.port)
                ));
                return Ok(());
            }
            if let Some(cur) = cur {
                stop_server(&reg, cur, grace)?;
                reg.remove(&cur.id)?;
            }
            let started = serve_detached_with(&reg, w, None, &|m| err(&format!("warning: {m}\n")))?;
            out(&format!(
                "{} {} ({}) serving {} at {}\n",
                if cur.is_some() {
                    "Recreated"
                } else {
                    "Started"
                },
                started.name,
                started.id,
                w.label,
                format_url(&started.host, started.port)
            ));
            Ok(())
        })();
        if let Err(e) = r {
            err(&format!("error[{}]: {name}: {}\n", e.code, e.message()));
            not_started.push(name);
            failed = true;
        }
    }
    if !file.skipped.is_empty() {
        out(&format!(
            "Left for a container engine: {}\n",
            file.skipped.join(", ")
        ));
    }
    for s in &all {
        if s.project.as_deref() == Some(project.as_str())
            && !file.sites.iter().any(|w| w.name == s.name)
        {
            err(&format!(
                "warning: {} was started from {} but is no longer in it; \"sitefile down\" stops it\n",
                s.name, file.label
            ));
        }
    }
    Ok(if failed { 1 } else { 0 })
}

/// The records this file started: its entries in file order, then any no longer in it (oldest first).
fn of_project<'a>(all: &'a [ServerState], names: &[String], project: &str) -> Vec<&'a ServerState> {
    let mine: Vec<&ServerState> = all
        .iter()
        .filter(|s| s.project.as_deref() == Some(project))
        .collect();
    let mut out: Vec<&ServerState> = Vec::new();
    for n in names {
        for m in &mine {
            if &m.name == n {
                out.push(m);
            }
        }
    }
    for m in &mine {
        if !out.iter().any(|o| o.id == m.id) {
            out.push(m);
        }
    }
    out
}

fn run_down(v: &Parsed) -> Result<i32> {
    require_args(&v.positionals, 0, 0, "no arguments")?;
    let grace = grace_of(v)?;
    let (file, project) = open(v)?;
    let reg = ServerRegistry::open(None)?;
    let all = reg.all()?;
    let mut failed = false;
    for s in of_project(&all, &names_of(&file), &project) {
        let r = stop_server(&reg, s, grace).and_then(|_| reg.remove(&s.id));
        match r {
            Ok(()) => out(&format!("Removed {} ({})\n", s.name, s.id)),
            Err(e) => {
                err(&format!("error[{}]: {}: {}\n", e.code, s.name, e.message()));
                failed = true;
            }
        }
    }
    Ok(if failed { 1 } else { 0 })
}

struct Row {
    name: String,
    site: String,
    url: String,
    status: String,
    id: Option<String>,
    listed: bool,
}

fn run_ps(v: &Parsed) -> Result<i32> {
    require_args(&v.positionals, 0, 0, "no arguments")?;
    let (read, project) = open(v)?;
    let store = Store::open_default()?;
    let file = plan_of(&store, &read)?;
    warn_ignored(&file);
    let reg = ServerRegistry::open(Some(store))?;
    let all = reg.all()?;
    let mut rows: Vec<Row> = Vec::new();
    for s in &file.rows {
        match all
            .iter()
            .find(|x| x.name == s.name && x.project.as_deref() == Some(project.as_str()))
        {
            None => rows.push(Row {
                name: s.name.clone(),
                site: s.shown.clone(),
                url: String::new(),
                status: if s.site {
                    "not created".into()
                } else {
                    "left for a container engine".into()
                },
                id: None,
                listed: true,
            }),
            Some(rec) => {
                let view = reg.view(rec);
                rows.push(Row {
                    name: s.name.clone(),
                    site: rec.image.clone(),
                    url: view.url,
                    status: view.status.into(),
                    id: Some(rec.id.clone()),
                    listed: true,
                });
            }
        }
    }
    for rec in of_project(&all, &names_of(&read), &project) {
        if file.rows.iter().any(|s| s.name == rec.name) {
            continue;
        }
        let view = reg.view(rec);
        rows.push(Row {
            name: rec.name.clone(),
            site: rec.image.clone(),
            url: view.url,
            status: view.status.into(),
            id: Some(rec.id.clone()),
            listed: false,
        });
    }
    if v.flag("json") {
        let arr: Vec<Value> = rows
            .iter()
            .map(|r| {
                json!({
                    "name": r.name,
                    "site": r.site,
                    "url": r.url,
                    "status": r.status,
                    "id": r.id,
                    "listed": r.listed,
                })
            })
            .collect();
        out(&(pretty_json(&Value::Array(arr)) + "\n"));
        return Ok(0);
    }
    let mut t: Vec<Vec<String>> = vec![["NAME", "SITE", "URL", "STATUS", "ID"]
        .iter()
        .map(|s| s.to_string())
        .collect()];
    for r in &rows {
        t.push(vec![
            r.name.clone(),
            if r.site.is_empty() {
                "-".into()
            } else {
                r.site.clone()
            },
            if r.url.is_empty() {
                "-".into()
            } else {
                r.url.clone()
            },
            if r.listed {
                r.status.clone()
            } else {
                format!("{} (not in the file)", r.status)
            },
            r.id.clone().unwrap_or_else(|| "-".into()),
        ]);
    }
    out(&table(&t));
    Ok(0)
}
