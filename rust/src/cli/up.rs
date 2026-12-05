//! `sitefile up`, `down` and `ps` (port of `src/cli/up.ts`, issue #223): the arguments and the
//! printing. What they do is `compose_up.rs` (issue #378), which an embedder calls the same way.

use super::args::{flag, string, string_s, strings, OptSpec, Parsed};
use super::common::{err, out, pretty_json, table, usage, Command};
use super::servers::grace_of;
use crate::compose_file::{compose_from_servers, ExportedServer, COMPOSE_FOLDER_IMAGE};
use crate::compose_up::{self, ProjectPlan, UpEvent, UpOptions, UpStatus};
use crate::error::{ErrorCode::*, Result, SitefileError};
use crate::server::format_url;
use crate::servers::{parse_publish, Bind, ServerRegistry};
use crate::servers_file::{find_servers_file, load_project_file, ProjectFile};
use crate::store::Store;
use serde_json::{json, Value};

/// The servers file or Compose file and its real path (the `project` its servers are recorded with).
/// `interpolate` false: a Compose file's values are taken as written (`down` reads only names, which
/// are never interpolated, so a variable that is missing cannot keep it from stopping servers).
fn open(v: &Parsed, interpolate: bool) -> Result<(ProjectFile, String)> {
    let name = find_servers_file(v.str("file"))?;
    let env_files = v.strs("env-file");
    let file = load_project_file(&name, &env_files, interpolate, v.flag("allow-outside"))?;
    match &file {
        ProjectFile::Servers(f) if !env_files.is_empty() => {
            return usage(format!(
                "--env-file needs a Compose file; '{}' is a servers file",
                f.label
            ));
        }
        ProjectFile::Servers(_) => {}
        // One line for each variable that is not set and has no default, before anything is made
        // of the values.
        ProjectFile::Compose(f) => {
            for unset in &f.unset {
                err(&format!(
                    "warning: {}: the variable {unset} is not set: an empty string is used\n",
                    f.label
                ));
            }
        }
    }
    let kind = match &file {
        ProjectFile::Servers(_) => "servers",
        ProjectFile::Compose(_) => "Compose",
    };
    let real = crate::platform::canonicalize(&name)
        .map_err(|_| {
            SitefileError::plain(E_NOT_FOUND, format!("cannot read {kind} file '{name}'"))
        })?
        .display()
        .to_string();
    Ok((file, real))
}

fn label_of(f: &ProjectFile) -> &str {
    match f {
        ProjectFile::Servers(file) => &file.label,
        ProjectFile::Compose(file) => &file.label,
    }
}

/// The `warning:` line for Compose keys that are not read: each key once, by name.
fn warn_ignored(label: &str, ignored: &[String]) {
    if !ignored.is_empty() {
        err(&format!(
            "warning: {label}: ignored (no meaning for a site): {}\n",
            ignored.join(", ")
        ));
    }
}

/// The `note:` line of `up` for folder services a container engine would refuse (issue #358): one
/// line naming them and the fix. sitefile serves them all the same.
fn note_folder_only(label: &str, folder_only: &[String]) {
    if !folder_only.is_empty() {
        err(&format!(
            "note: {label}: docker compose would reject this file: no image or build for {} (add \"image: {COMPOSE_FOLDER_IMAGE}\" beside the folder; sitefile serves the folder and never pulls the image)\n",
            folder_only.join(", ")
        ));
    }
}

fn run_up(v: &Parsed) -> Result<i32> {
    let grace = grace_of(v)?;
    let format = v.str("export");
    if let Some(f) = format.filter(|f| *f != "compose") {
        return usage(format!("--export expects compose, got '{f}'"));
    }
    let (read, project) = open(v, true)?;
    if format.is_some() {
        if !v.positionals.is_empty() {
            return usage(format!(
                "--export compose takes no names: unexpected arguments: {}",
                v.positionals.join(" ")
            ));
        }
        let ProjectFile::Servers(file) = &read else {
            return usage(format!(
                "--export compose: '{}' is already a Compose file",
                label_of(&read)
            ));
        };
        let mut servers = Vec::new();
        for s in &file.servers {
            // A Compose file has no place for them: refused rather than dropped (#374).
            if !s.attach.is_empty() {
                return usage(format!(
                    "--export compose: server '{}' has attachments, which a Compose file cannot carry",
                    s.name
                ));
            }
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
    let profiles = active_profiles(v, &read);
    if matches!(read, ProjectFile::Servers(_)) && !v.strs("profile").is_empty() {
        return usage(format!(
            "--profile needs a Compose file; '{}' is a servers file",
            label_of(&read)
        ));
    }
    let store = Store::open_default()?;
    let plan: ProjectPlan = compose_up::project_plan(&store, &read)?;
    let reg = ServerRegistry::open(Some(store))?;
    let options = UpOptions {
        names: v.positionals.clone(),
        profiles,
        strict: v.flag("strict"),
        grace,
        worker_exe: None,
    };
    let label = plan.label.clone();
    let report = compose_up::up(&reg, &plan, &project, &options, &|e| match e {
        UpEvent::Ignored(keys) => warn_ignored(&label, keys),
        UpEvent::FolderOnly(names) => note_folder_only(&label, names),
        UpEvent::Warning { message, .. } => err(&format!("warning: {message}\n")),
        UpEvent::Service(o) => match (&o.status, &o.server) {
            (UpStatus::DependencyFailed(needs), _) => err(&format!(
                "error[E_SERVER]: {}: not started: it depends on {}, which did not start\n",
                o.name,
                needs.join(", ")
            )),
            (UpStatus::Failed(e), _) => {
                err(&format!("error[{}]: {}: {}\n", e.code, o.name, e.message()))
            }
            (UpStatus::UpToDate, Some(s)) => out(&format!(
                "{} ({}) is up to date at {}\n",
                s.name,
                s.id,
                format_url(&s.host, s.port)
            )),
            (UpStatus::Restarted, Some(s)) => out(&format!(
                "Restarted {} ({}) serving {} at {}\n",
                s.name,
                s.id,
                s.image,
                format_url(&s.host, s.port)
            )),
            (status, Some(s)) => out(&format!(
                "{} {} ({}) serving {} at {}\n",
                if matches!(status, UpStatus::Recreated) {
                    "Recreated"
                } else {
                    "Started"
                },
                s.name,
                s.id,
                o.serving,
                format_url(&s.host, s.port)
            )),
            (_, None) => {}
        },
    })?;
    if !report.skipped.is_empty() {
        out(&format!(
            "Left for a container engine: {}\n",
            report
                .skipped
                .iter()
                .map(|s| s.shown.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    for s in &report.stale {
        err(&format!(
            "warning: {} was started from {} but is no longer in it; \"sitefile down\" stops it\n",
            s.name, plan.label
        ));
    }
    Ok(if report.failed() { 1 } else { 0 })
}

fn run_down(v: &Parsed) -> Result<i32> {
    let grace = grace_of(v)?;
    let (file, project) = open(v, false)?;
    let reg = ServerRegistry::open(None)?;
    let mut failed = false;
    for o in compose_up::down(&reg, &file, &project, &v.positionals, grace)? {
        match o.error {
            None => out(&format!("Removed {} ({})\n", o.server.name, o.server.id)),
            Some(e) => {
                err(&format!(
                    "error[{}]: {}: {}\n",
                    e.code,
                    o.server.name,
                    e.message()
                ));
                failed = true;
            }
        }
    }
    Ok(if failed { 1 } else { 0 })
}

fn run_ps(v: &Parsed) -> Result<i32> {
    let (read, project) = open(v, true)?;
    let store = Store::open_default()?;
    let plan = compose_up::project_plan(&store, &read)?;
    warn_ignored(&plan.label, &plan.ignored);
    let reg = ServerRegistry::open(Some(store))?;
    let rows = compose_up::ps(&reg, &plan, &project, &v.positionals)?;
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
                    "runtime": r.runtime,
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

/// `--profile` values and `COMPOSE_PROFILES` (comma-separated; from the environment, else the
/// Compose file's env file).
fn active_profiles(v: &Parsed, read: &ProjectFile) -> Vec<String> {
    let mut out = v.strs("profile");
    let from = match read {
        ProjectFile::Compose(f) => f.compose_profiles.clone(),
        ProjectFile::Servers(_) => None,
    };
    if let Some(env) = from.or_else(|| std::env::var("COMPOSE_PROFILES").ok()) {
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
const OUTSIDE_FLAG: &str =
    "--allow-outside     include and extends of a Compose file may name files outside its directory";
const ENV_FILE_FLAG: &str =
    "--env-file <path>   variables for a Compose file, instead of .env beside it (repeatable; the environment wins)";
const UP_FLAGS: &[&str] = &[
    FILE_FLAG,
    ENV_FILE_FLAG,
    OUTSIDE_FLAG,
    "--profile <name>    also start Compose services with this profile (repeatable; * for all; also COMPOSE_PROFILES)",
    "--strict            a Compose service that is not a site is an error",
    "--export compose    print the servers file as a Compose file and start nothing",
    "--time <secs>       grace period before SIGKILL when a server is replaced (default 5)",
];
const DOWN_FLAGS: &[&str] = &[
    FILE_FLAG,
    "--env-file <path>   accepted as for up; down reads only names, so it is not read",
    "--time <secs>       grace period before SIGKILL (default 5)",
];
const PS_FLAGS: &[&str] = &[
    FILE_FLAG,
    ENV_FILE_FLAG,
    OUTSIDE_FLAG,
    "--json              machine-readable output",
];
const UP_OPTS: &[OptSpec] = &[
    string_s("file", 'f'),
    strings("env-file"),
    flag("allow-outside"),
    string("time"),
    strings("profile"),
    flag("strict"),
    string("export"),
];
const DOWN_OPTS: &[OptSpec] = &[string_s("file", 'f'), strings("env-file"), string("time")];
const PS_OPTS: &[OptSpec] = &[
    string_s("file", 'f'),
    strings("env-file"),
    flag("allow-outside"),
    flag("json"),
];

pub const UP: Command = Command {
    name: "up",
    summary: "start the servers of a servers file or Compose file (detached; idempotent)",
    usage: "up [-f file] [--env-file path] [--allow-outside] [--profile name] [--strict] [--export compose] [--time secs] [name…]",
    description: "Start every server of the servers file in the background, as serve -d would, named by its key. Running again\nis safe: a server that is running with the same source, address and options is left alone, an exited one is\nrestarted, and one whose entry changed is replaced. Every source is checked before anything starts. A server\nwith the same name that this file did not start is refused (remove it with \"sitefile server rm <name>\").\n\nThe file may be a Compose file (a services key): image, build, ports, labels, profiles, depends_on and volumes\nare read. A service that is not a site is left for a container engine and named in one line (an error with\n--strict). A service is a site when its dev.sitefile.site label says so; without the label, when its image is\na site image of the local store, its build context holds a recipe, or it has only a folder under volumes.\n${VAR}, ${VAR:-default} and the other Compose forms are replaced in its values, from the environment and then\nfrom .env beside the file; include and extends are followed (inside the file's directory, unless --allow-outside).\n\nWith names, only those servers are started; in a Compose file, also the services they depend on.",
    flags: UP_FLAGS,
    options: UP_OPTS,
    run: run_up,
};

pub const DOWN: Command = Command {
    name: "down",
    summary: "stop and remove the servers a servers file or Compose file started",
    usage: "down [-f file] [--env-file path] [--time secs] [name…]",
    description: "Stop (SIGTERM, then SIGKILL after --time seconds) and remove every server that \"sitefile up\" started from the\nservers file or Compose file, also ones no longer listed in it (and whatever their profile). Servers started\notherwise are not touched. With names, only those servers. A Compose file is read for its names only: its\nvariables are not looked up.",
    flags: DOWN_FLAGS,
    options: DOWN_OPTS,
    run: run_down,
};

pub const PS: Command = Command {
    name: "ps",
    summary: "list the servers of a servers file or Compose file",
    usage: "ps [-f file] [--env-file path] [--allow-outside] [--json] [name…]",
    description: "List the servers of the servers file in file order: running, exited, or not created (never started by \"sitefile up\"),\nthen servers it started that are no longer listed in it. For a Compose file, a service that is not a site is listed\nas left for a container engine. With names, only those rows.",
    flags: PS_FLAGS,
    options: PS_OPTS,
    run: run_ps,
};
