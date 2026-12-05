//! What `sitefile up`, `down` and `ps` do with a servers file or a Compose file, as library
//! functions (issue #378). The CLI (`cli/up.rs`) reads the file, prints from what these return and
//! sets the exit code; an embedder calls the same functions and shows the same rows and outcomes.
//!
//! ```text
//! load_project_file ──▶ project_plan ──▶ up    ─▶ UpReport (one ServiceOutcome per site, in start order)
//!                                    ├─▶ ps    ─▶ Vec<PsRow>
//!                       (the file) ──┴─▶ down  ─▶ Vec<DownOutcome>
//! ```
//!
//! `project` is the real path of the file (what `canonicalize` gives): the servers `up` starts are
//! recorded with it, and `down` and `ps` find them by it.

use crate::compose_file::{
    compose_build_context, compose_closure, compose_describe, compose_folder_only, compose_order,
    compose_site, is_site, profile_selected, ComposeFile, ComposeSite,
};
use crate::error::{ErrorCode::*, Result, SitefileError};
use crate::servers::{
    archive_source, is_regular_file, is_running, looks_like_dir, parse_publish, resolve_source,
    restart_detached, serve_detached_with, stop_server, Bind, DetachedServe, ServerRegistry,
    ServerSource, ServerState, WatchBuild,
};
use crate::servers_file::ProjectFile;
use crate::store::Store;
use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// What a site of the file is: a server of a servers file, or a site service of a Compose file.
#[derive(Debug, Clone)]
pub enum SiteKind {
    /// A server of a servers file: its `source` as written, `spa` and `attach` (module paths as
    /// written, relative to the file).
    Server {
        source: String,
        spa: bool,
        attach: Vec<crate::attach::AttachSpec>,
    },
    /// A site service of a Compose file, read strictly.
    Service(Box<ComposeSite>),
}

/// An entry of the file that is a site.
#[derive(Debug, Clone)]
pub struct PlanSite {
    /// `publish` of a server, `ports` of a service, as written.
    pub publish: Option<String>,
    /// Compose `depends_on` (empty for a servers file).
    pub depends_on: Vec<String>,
    pub kind: SiteKind,
}

/// One entry of the file, in file order: what `ps` lists before anything is started.
#[derive(Debug, Clone)]
pub struct PlanRow {
    pub name: String,
    /// The SITE column of `ps` before the server exists: the source, folder, build context or image
    /// as written (for a service that is not a site, its image or build context, or empty).
    pub shown: String,
    /// `None`: a Compose service that is not a site, left for a container engine.
    pub site: Option<PlanSite>,
}

/// A Compose service that is not a site.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkippedService {
    pub name: String,
    /// As `up` names it: `db (image postgres:16)`.
    pub shown: String,
}

/// A servers file or a Compose file, as `up`, `down` and `ps` use it.
#[derive(Debug, Clone)]
pub struct ProjectPlan {
    /// The file as given (for messages).
    pub label: String,
    /// `server` (a servers file) or `service` (a Compose file), for messages.
    pub what: &'static str,
    /// The directory a servers file's paths are resolved against.
    pub dir: PathBuf,
    /// The Compose file (`None` for a servers file).
    pub compose: Option<ComposeFile>,
    /// Every entry, in file order.
    pub rows: Vec<PlanRow>,
    /// Compose services left for a container engine, in file order.
    pub skipped: Vec<SkippedService>,
    /// Compose keys that are not read, each once, in file order (`up` and `ps` warn about them).
    pub ignored: Vec<String>,
    /// Compose site services that serve a folder and name no image or build, which a container
    /// engine refuses (`up` notes them; sitefile serves them all the same).
    pub folder_only: Vec<String>,
}

impl ProjectPlan {
    /// Every name of the file, in file order.
    pub fn names(&self) -> Vec<String> {
        self.rows.iter().map(|r| r.name.clone()).collect()
    }

    /// The entries that are sites, in file order.
    pub fn sites(&self) -> impl Iterator<Item = (&str, &PlanSite)> {
        self.rows
            .iter()
            .filter_map(|r| r.site.as_ref().map(|s| (r.name.as_str(), s)))
    }
}

/// Read the file as a plan: for a Compose file, decide which services are sites ([`is_site`]) and
/// read those strictly ([`compose_site`]; its error is the error of the whole plan).
pub fn project_plan(store: &Store, f: &ProjectFile) -> Result<ProjectPlan> {
    let file = match f {
        ProjectFile::Servers(file) => {
            return Ok(ProjectPlan {
                label: file.label.clone(),
                what: "server",
                dir: file.dir.clone(),
                compose: None,
                rows: file
                    .servers
                    .iter()
                    .map(|s| PlanRow {
                        name: s.name.clone(),
                        shown: s.source.clone(),
                        site: Some(PlanSite {
                            publish: s.publish.clone(),
                            depends_on: Vec::new(),
                            kind: SiteKind::Server {
                                source: s.source.clone(),
                                spa: s.spa,
                                attach: s.attach.clone(),
                            },
                        }),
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
    let mut skipped = Vec::new();
    let mut ignored = file.ignored.clone();
    let mut folder_only = Vec::new();
    for s in &file.services {
        if !is_site(store, s) {
            rows.push(PlanRow {
                name: s.name.clone(),
                shown: s
                    .image
                    .clone()
                    .or_else(|| compose_build_context(s))
                    .unwrap_or_default(),
                site: None,
            });
            skipped.push(SkippedService {
                name: s.name.clone(),
                shown: format!("{} ({})", s.name, compose_describe(s)),
            });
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
        rows.push(PlanRow {
            name: s.name.clone(),
            shown,
            site: Some(PlanSite {
                publish: site.publish.clone(),
                depends_on: s.depends_on.clone(),
                kind: SiteKind::Service(Box::new(site)),
            }),
        });
    }
    Ok(ProjectPlan {
        label: file.label.clone(),
        what: "service",
        dir: file.dir.clone(),
        compose: Some(file.clone()),
        rows,
        skipped,
        ignored,
        folder_only,
    })
}

/// A detached server of `source` with every option off, on `127.0.0.1` and a free port.
pub fn plain_serve(label: String, source: ServerSource, spa: bool) -> DetachedServe {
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
        attach: Vec::new(),
        attach_memory: None,
        attach_timeout: None,
    }
}

/// A servers-file source: a path (`./dist`, `../site.zip`, `/abs`) relative to the file's
/// directory; otherwise an image reference or ID, else an archive file by that name next to the
/// file.
pub fn servers_file_source(store: &Store, dir: &Path, src: &str) -> Result<(String, ServerSource)> {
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

/// What a site service serves, as a detached server: its folder, else its build (built in memory,
/// rebuilt on change), else its image (which must be in the store: nothing is pulled), with
/// `isolate` and `reload` from its labels. The name, address and project are left for the caller.
pub fn compose_serve(store: &Store, site: &ComposeSite) -> Result<DetachedServe> {
    let dir = &site.dir;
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

/// What an entry that is a site serves, as a detached server, before its name, address and project
/// are set (a servers-file source is resolved against `plan.dir`).
pub fn resolve_site(store: &Store, plan: &ProjectPlan, site: &PlanSite) -> Result<DetachedServe> {
    match &site.kind {
        SiteKind::Server {
            source,
            spa,
            attach,
        } => {
            let (label, source) = servers_file_source(store, &plan.dir, source)?;
            let mut d = plain_serve(label, source, *spa);
            d.attach = attach
                .iter()
                .map(|a| crate::attach::attach_resolved(a, &plan.dir))
                .collect();
            Ok(d)
        }
        SiteKind::Service(s) => compose_serve(store, s),
    }
}

/// Whether a server already is what the file describes: same source, address, `spa`, `isolate`,
/// `reload`, watch, build and attachments. `up` leaves such a server running (or restarts it when it exited) and
/// replaces any other.
pub fn same_config(cur: &ServerState, w: &DetachedServe) -> bool {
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
        && cur.attach == w.attach
        && cur.attach_memory == w.attach_memory
        && cur.attach_timeout == w.attach_timeout
}

/// The names given, checked: one that is not in `known` is `E_NOT_FOUND` listing the known ones
/// (`{label}: no such {what}: …`). Each name once, in the order given.
pub fn check_names(
    given: &[String],
    label: &str,
    what: &str,
    known: &[String],
) -> Result<Vec<String>> {
    let unknown: Vec<&str> = given
        .iter()
        .filter(|n| !known.contains(n))
        .map(String::as_str)
        .collect();
    if !unknown.is_empty() {
        return Err(SitefileError::plain(
            E_NOT_FOUND,
            format!(
                "{label}: no such {what}: {} ({what}s: {})",
                unknown.join(", "),
                known.join(", ")
            ),
        ));
    }
    let mut out: Vec<String> = Vec::new();
    for n in given {
        if !out.contains(n) {
            out.push(n.clone());
        }
    }
    Ok(out)
}

fn union(names: Vec<String>, more: impl Iterator<Item = String>) -> Vec<String> {
    let mut out = names;
    for n in more {
        if !out.contains(&n) {
            out.push(n);
        }
    }
    out
}

/// The records a file started (`ServerState::project` is `project`): those named in `names`, in that
/// order, then any no longer in the file (oldest first).
pub fn project_servers<'a>(
    all: &'a [ServerState],
    names: &[String],
    project: &str,
) -> Vec<&'a ServerState> {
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

/// Every name of a file, in file order (also a file read for its names only).
pub fn project_names(f: &ProjectFile) -> Vec<String> {
    match f {
        ProjectFile::Servers(file) => file.servers.iter().map(|s| s.name.clone()).collect(),
        ProjectFile::Compose(file) => file.services.iter().map(|s| s.name.clone()).collect(),
    }
}

fn parse_publish_for(plan: &ProjectPlan, name: &str, publish: Option<&str>) -> Result<Bind> {
    let key = if plan.compose.is_some() {
        "ports"
    } else {
        "publish"
    };
    parse_publish(publish).map_err(|e| {
        SitefileError::plain(
            E_DATA,
            format!(
                "{}: {} '{name}': {key}: {}",
                plan.label, plan.what, e.detail
            ),
        )
    })
}

/// What `up` is asked to do.
#[derive(Debug, Clone, Default)]
pub struct UpOptions<'a> {
    /// Only these entries (and, in a Compose file, the services they depend on). Empty: all.
    pub names: Vec<String>,
    /// The active Compose profiles (`*` for all). The CLI adds `COMPOSE_PROFILES` to `--profile`:
    /// `ComposeFile::compose_profiles`, else the environment.
    pub profiles: Vec<String>,
    /// A Compose service that is not a site is an error (`--strict`).
    pub strict: bool,
    /// Grace period before SIGKILL when a server is replaced or restarted.
    pub grace: Duration,
    /// The worker executable (`None`: the current one); see `servers::serve_detached`.
    pub worker_exe: Option<&'a Path>,
}

/// What `up` did with one site.
#[derive(Debug, Clone)]
pub enum UpStatus {
    /// Running with the same configuration: left alone.
    UpToDate,
    /// Same configuration, but it had exited: restarted.
    Restarted,
    /// No server of that name: started.
    Started,
    /// A server of that name with another configuration: stopped, removed and started anew.
    Recreated,
    /// Not started: it depends on these services, which did not start (`E_SERVER`).
    DependencyFailed(Vec<String>),
    /// Starting, restarting or replacing it failed.
    Failed(SitefileError),
}

/// One site's outcome, in the order `up` handled them (dependencies first).
#[derive(Debug, Clone)]
pub struct ServiceOutcome {
    pub name: String,
    /// What it serves, as the CLI shows it (`DetachedServe::label`).
    pub serving: String,
    pub status: UpStatus,
    /// The server record after `up`: the running one, the restarted one or the new one. `None` when
    /// it failed.
    pub server: Option<ServerState>,
}

impl ServiceOutcome {
    pub fn failed(&self) -> bool {
        matches!(
            self.status,
            UpStatus::DependencyFailed(_) | UpStatus::Failed(_)
        )
    }
}

/// What `up` tells its caller while it works, in the order the CLI prints it.
#[derive(Debug, Clone)]
pub enum UpEvent<'a> {
    /// Compose keys that are not read (before anything is resolved; `ProjectPlan::ignored`).
    Ignored(&'a [String]),
    /// Folder services a container engine would refuse (once everything resolved, before anything
    /// starts; `ProjectPlan::folder_only`).
    FolderOnly(&'a [String]),
    /// A warning from starting a server (OS metadata files a directory or archive skips), with the
    /// name of the server.
    Warning { name: &'a str, message: &'a str },
    /// One site handled.
    Service(&'a ServiceOutcome),
}

/// What `up` did.
#[derive(Debug, Clone)]
pub struct UpReport {
    /// One per selected site, in start order.
    pub services: Vec<ServiceOutcome>,
    /// The selected Compose services left for a container engine.
    pub skipped: Vec<SkippedService>,
    /// Servers this file started that are no longer in it (`down` stops them).
    pub stale: Vec<ServerState>,
}

impl UpReport {
    /// Whether any site failed (the CLI exits 1).
    pub fn failed(&self) -> bool {
        self.services.iter().any(ServiceOutcome::failed)
    }
}

/// `sitefile up`: start the sites of a plan, detached, recorded with `project`. Idempotent: a
/// server that runs with the same configuration is left alone ([`same_config`]), an exited one is
/// restarted, and one whose entry changed is replaced.
///
/// Every check comes before anything starts, and fails the whole call: an unknown name, `strict`
/// with a service that is not a site, a source that cannot be resolved, an address that cannot be
/// parsed, a name taken by a server of another runtime or one not started from this file. After
/// that, each site has its [`ServiceOutcome`] (a site whose dependency failed is not started), and
/// `Err` is never returned. `on_event` is called as `up` goes.
pub fn up(
    reg: &ServerRegistry,
    plan: &ProjectPlan,
    project: &str,
    options: &UpOptions,
    on_event: &dyn Fn(&UpEvent),
) -> Result<UpReport> {
    let store = &reg.store;
    let given = check_names(&options.names, &plan.label, plan.what, &plan.names())?;
    // With names: those entries and, in a Compose file, what they depend on. A named service is
    // started whatever its profile; one it depends on only when its profile is active.
    let wanted_names: Option<Vec<String>> = if given.is_empty() {
        None
    } else {
        Some(match &plan.compose {
            Some(compose) => compose_closure(compose, &given),
            None => given.clone(),
        })
    };
    let wanted_name = |name: &str| {
        wanted_names
            .as_ref()
            .is_none_or(|w| w.iter().any(|x| x == name))
    };
    let skipped: Vec<SkippedService> = plan
        .skipped
        .iter()
        .filter(|s| wanted_name(&s.name))
        .cloned()
        .collect();
    if options.strict && !skipped.is_empty() {
        return Err(SitefileError::plain(
            E_DATA,
            format!(
                "{}: --strict: not a site: {}",
                plan.label,
                skipped
                    .iter()
                    .map(|s| s.shown.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
        ));
    }
    if !plan.ignored.is_empty() {
        on_event(&UpEvent::Ignored(&plan.ignored));
    }
    let in_profile = |name: &str| match &plan.compose {
        None => true,
        Some(compose) => {
            given.iter().any(|g| g == name)
                || compose
                    .services
                    .iter()
                    .find(|x| x.name == name)
                    .is_some_and(|x| profile_selected(x, &options.profiles))
        }
    };
    let selected: Vec<(&str, &PlanSite)> = plan
        .sites()
        .filter(|(name, _)| wanted_name(name) && in_profile(name))
        .collect();
    let names: Vec<String> = selected.iter().map(|(n, _)| n.to_string()).collect();
    let order = match &plan.compose {
        Some(compose) => compose_order(compose, &names),
        None => names,
    };
    // Resolve everything first: a typo or a missing directory starts nothing.
    let mut wanted: Vec<(DetachedServe, &PlanSite)> = Vec::new();
    for name in &order {
        let Some((_, s)) = selected.iter().find(|(x, _)| x == name) else {
            continue;
        };
        let mut d = resolve_site(store, plan, s).map_err(|e| {
            SitefileError::new(
                e.code,
                format!("{}: {} '{}': {}", plan.label, plan.what, name, e.detail),
                e.span.clone(),
            )
        })?;
        d.name = Some(name.clone());
        d.bind = parse_publish_for(plan, name, s.publish.as_deref())?;
        d.project = Some(project.to_string());
        wanted.push((d, s));
    }
    let all = reg.all()?;
    let foreign = reg.foreign()?;
    for (w, _) in &wanted {
        let name = w.name.as_deref().unwrap_or_default();
        if let Some(taken) = foreign.iter().find(|s| s.name == name) {
            return Err(SitefileError::plain(
                E_SERVER,
                format!("{}: {}", plan.label, crate::servers::name_taken(taken)),
            ));
        }
        if all
            .iter()
            .any(|s| s.name == name && s.project.as_deref() != Some(project))
        {
            return Err(SitefileError::plain(
                E_SERVER,
                format!(
                    "{}: a server named '{name}' already exists and was not started from this file; remove it with \"sitefile server rm {name}\"",
                    plan.label
                ),
            ));
        }
    }
    if !plan.folder_only.is_empty() {
        on_event(&UpEvent::FolderOnly(&plan.folder_only));
    }
    let mut services: Vec<ServiceOutcome> = Vec::new();
    let mut not_started: Vec<String> = Vec::new();
    for (w, site) in &wanted {
        let name = w.name.clone().unwrap_or_default();
        let needs: Vec<String> = site
            .depends_on
            .iter()
            .filter(|d| not_started.contains(d))
            .cloned()
            .collect();
        let outcome = if !needs.is_empty() {
            ServiceOutcome {
                name: name.clone(),
                serving: w.label.clone(),
                status: UpStatus::DependencyFailed(needs),
                server: None,
            }
        } else {
            let cur = all.iter().find(|s| s.name == name);
            let warnings: RefCell<Vec<String>> = RefCell::new(Vec::new());
            let r = (|| -> Result<(UpStatus, ServerState)> {
                if let Some(cur) = cur.filter(|c| same_config(c, w)) {
                    if is_running(cur) {
                        return Ok((UpStatus::UpToDate, cur.clone()));
                    }
                    let again = restart_detached(reg, cur, options.grace, options.worker_exe)?;
                    return Ok((UpStatus::Restarted, again));
                }
                if let Some(cur) = cur {
                    stop_server(reg, cur, options.grace)?;
                    reg.remove(&cur.id)?;
                }
                let started = serve_detached_with(reg, w, options.worker_exe, &|m| {
                    warnings.borrow_mut().push(m.to_string())
                })?;
                Ok((
                    if cur.is_some() {
                        UpStatus::Recreated
                    } else {
                        UpStatus::Started
                    },
                    started,
                ))
            })();
            for m in warnings.borrow().iter() {
                on_event(&UpEvent::Warning {
                    name: &name,
                    message: m,
                });
            }
            match r {
                Ok((status, server)) => ServiceOutcome {
                    name: name.clone(),
                    serving: w.label.clone(),
                    status,
                    server: Some(server),
                },
                Err(e) => ServiceOutcome {
                    name: name.clone(),
                    serving: w.label.clone(),
                    status: UpStatus::Failed(e),
                    server: None,
                },
            }
        };
        if outcome.failed() {
            not_started.push(name);
        }
        on_event(&UpEvent::Service(&outcome));
        services.push(outcome);
    }
    let stale = all
        .iter()
        .filter(|s| {
            s.project.as_deref() == Some(project) && !plan.sites().any(|(n, _)| n == s.name)
        })
        .cloned()
        .collect();
    Ok(UpReport {
        services,
        skipped,
        stale,
    })
}

/// What `down` did with one server.
#[derive(Debug, Clone)]
pub struct DownOutcome {
    /// The record as it was.
    pub server: ServerState,
    /// `None`: stopped and removed.
    pub error: Option<SitefileError>,
}

/// `sitefile down`: stop (SIGTERM, then SIGKILL after `grace`) and remove the servers `up` started
/// from the file recorded as `project`, also ones no longer in it; with `names`, only those (a name
/// that is neither in the file nor such a server is `E_NOT_FOUND`). A file read for its names only
/// (`load_project_file` with `interpolate` false) is enough.
pub fn down(
    reg: &ServerRegistry,
    file: &ProjectFile,
    project: &str,
    names: &[String],
    grace: Duration,
) -> Result<Vec<DownOutcome>> {
    let all = reg.all()?;
    let mine = project_servers(&all, &project_names(file), project);
    let (label, what) = match file {
        ProjectFile::Servers(f) => (f.label.as_str(), "server"),
        ProjectFile::Compose(f) => (f.label.as_str(), "service"),
    };
    let known = union(project_names(file), mine.iter().map(|s| s.name.clone()));
    let given = check_names(names, label, what, &known)?;
    let mut out = Vec::new();
    for s in mine {
        if !given.is_empty() && !given.contains(&s.name) {
            continue;
        }
        let r = stop_server(reg, s, grace).and_then(|_| reg.remove(&s.id));
        out.push(DownOutcome {
            server: s.clone(),
            error: r.err(),
        });
    }
    Ok(out)
}

/// One row of `sitefile ps` (the `--json` object).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PsRow {
    pub name: String,
    /// What it serves: the record's, else as written in the file.
    pub site: String,
    /// Empty until the server is ready, and for an entry with no server.
    pub url: String,
    /// `running`, `exited`, `not created` or `left for a container engine`.
    pub status: String,
    pub id: Option<String>,
    pub runtime: Option<String>,
    /// False for a server the file started that is no longer in it.
    pub listed: bool,
}

/// `sitefile ps`: the entries of the plan in file order with the state of their server, then the
/// servers the file started that are no longer in it; with `names`, only those rows (a name that is
/// neither is `E_NOT_FOUND`).
pub fn ps(
    reg: &ServerRegistry,
    plan: &ProjectPlan,
    project: &str,
    names: &[String],
) -> Result<Vec<PsRow>> {
    let all = reg.all()?;
    let unlisted: Vec<&ServerState> = project_servers(&all, &plan.names(), project)
        .into_iter()
        .filter(|rec| !plan.rows.iter().any(|s| s.name == rec.name))
        .collect();
    let known = union(plan.names(), unlisted.iter().map(|r| r.name.clone()));
    let given = check_names(names, &plan.label, plan.what, &known)?;
    let shown = |name: &String| given.is_empty() || given.contains(name);
    let mut rows: Vec<PsRow> = Vec::new();
    for s in plan.rows.iter().filter(|r| shown(&r.name)) {
        match all
            .iter()
            .find(|x| x.name == s.name && x.project.as_deref() == Some(project))
        {
            None => rows.push(PsRow {
                name: s.name.clone(),
                site: s.shown.clone(),
                url: String::new(),
                status: if s.site.is_some() {
                    "not created".into()
                } else {
                    "left for a container engine".into()
                },
                id: None,
                runtime: None,
                listed: true,
            }),
            Some(rec) => {
                let view = reg.view(rec);
                rows.push(PsRow {
                    name: s.name.clone(),
                    site: rec.image.clone(),
                    url: view.url,
                    status: view.status.into(),
                    id: Some(rec.id.clone()),
                    runtime: Some(rec.runtime.clone()),
                    listed: true,
                });
            }
        }
    }
    for rec in unlisted.into_iter().filter(|r| shown(&r.name)) {
        let view = reg.view(rec);
        rows.push(PsRow {
            name: rec.name.clone(),
            site: rec.image.clone(),
            url: view.url,
            status: view.status.into(),
            id: Some(rec.id.clone()),
            runtime: Some(rec.runtime.clone()),
            listed: false,
        });
    }
    Ok(rows)
}
