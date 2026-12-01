//! `bucket create|ls|rm|put|get|snapshot|restore` (port of `src/cli/bucket.ts`).

use super::args::{flag, flag_s, string, string_s, strings, strings_s, OptSpec, Parsed};
use super::common::{
    err, human_size, now_ms, out, pretty_json, relative_time, require_args, table, usage, Command,
};
use crate::bucket::{
    check_bucket_name, check_bucket_path, split_bucket_ref, BucketChange, Buckets, PutResult,
    DEFAULT_LOAD_MAX_BYTES, DEFAULT_PUT_MAX_BYTES,
};
use crate::error::{ErrorCode::*, Result, SitefileError};
use crate::export::archive_writers::source_date_epoch;
use crate::export::exporter::{export_file, random_hex, ExportOptions};
use crate::export::oci::{parse_labels, OciOptions};
use crate::platform::PermissionsExt;
use crate::refs::parse_local_ref;
use crate::resources::local::{LocalContext, LocalContextOptions};
use crate::resources::types::Resource;
use crate::servers::{is_running, ServerRegistry, ServerSource};
use crate::store::{short_id, Store};
use crate::tree::Node;
use serde_json::json;
use std::fs;
use std::path::Path;

fn octal(mode: u32) -> String {
    format!("{mode:o}")
}

fn open() -> Result<(Store, Buckets)> {
    let store = Store::open_default()?;
    let buckets = Buckets::open(&store);
    Ok((store, buckets))
}

fn plural(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// `--max-bytes`: a whole number of bytes, at least 1.
fn max_bytes_of(v: &Parsed) -> Result<u64> {
    let Some(raw) = v.str("max-bytes") else {
        return Ok(DEFAULT_PUT_MAX_BYTES);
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
    Ok(raw.parse().unwrap_or(0))
}

/// `--max-bytes` for a bucket read into memory (`snapshot`, `restore`): a whole number of bytes, at least 1.
fn load_limit_of(v: &Parsed) -> Result<u64> {
    let Some(raw) = v.str("max-bytes") else {
        return Ok(DEFAULT_LOAD_MAX_BYTES);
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
    Ok(raw.parse().unwrap_or(0))
}

/// A path with a hidden segment: a name starting with a dot, but `.well-known` (what `serve` hides from a folder or a bucket).
fn is_hidden_path(p: &str) -> bool {
    p.split('/')
        .any(|s| s.starts_with('.') && s != ".well-known" && !s.is_empty())
}

pub const CREATE: Command = Command {
    name: "bucket create",
    summary: "create an empty bucket",
    usage: "bucket create <name>",
    description: "Create an empty bucket: a named, mutable tree of files in the store ($SITEFILE_HOME/buckets/<name>/, plain files).\nA name is lowercase letters, digits, '.', '_' and '-' between them, at most 63 characters.",
    flags: &[],
    options: &[],
    run: run_create,
};

fn run_create(v: &Parsed) -> Result<i32> {
    require_args(&v.positionals, 1, 1, "a bucket name")?;
    let (_, buckets) = open()?;
    let name = check_bucket_name(&v.positionals[0])?;
    buckets.create(&name)?;
    out(&format!("Created bucket {name}\n"));
    Ok(0)
}

const LS_OPTS: &[OptSpec] = &[flag("json"), flag_s("quiet", 'q')];
pub const LS: Command = Command {
    name: "bucket ls",
    summary: "list buckets, or the files of one",
    usage: "bucket ls [<name>[/prefix]] [--json] [-q]",
    description: "Without an argument, list the buckets (NAME FILES SIZE CREATED). With <name>[/prefix], list the files under that\ndirectory (or the one file), as MODE SIZE PATH, paths relative to the bucket. A prefix is a path of whole names.",
    flags: &["--json         machine-readable output", "-q, --quiet    only the names (buckets) or paths (files)"],
    options: LS_OPTS,
    run: run_ls,
};

fn run_ls(v: &Parsed) -> Result<i32> {
    require_args(&v.positionals, 0, 1, "a bucket name, or name/prefix")?;
    let (_, buckets) = open()?;
    if v.positionals.is_empty() {
        let list = buckets.list()?;
        if v.flag("json") {
            let arr: Vec<serde_json::Value> = list
                .iter()
                .map(|b| match &b.problem {
                    Some(p) => json!({ "name": b.name, "created": b.created, "files": b.files, "size": b.size, "problem": p }),
                    None => json!({ "name": b.name, "created": b.created, "files": b.files, "size": b.size }),
                })
                .collect();
            out(&(pretty_json(&serde_json::Value::Array(arr)) + "\n"));
        } else if v.flag("quiet") {
            for b in &list {
                out(&format!("{}\n", b.name));
            }
        } else {
            let now = now_ms();
            let mut rows = vec![vec![
                "NAME".to_string(),
                "FILES".into(),
                "SIZE".into(),
                "CREATED".into(),
            ]];
            for b in &list {
                let ok = b.problem.is_none();
                rows.push(vec![
                    b.name.clone(),
                    if ok { b.files.to_string() } else { "-".into() },
                    if ok { human_size(b.size) } else { "-".into() },
                    relative_time(&b.created, now),
                ]);
            }
            out(&table(&rows));
            // A bucket that cannot be read says why and what to do; the others are listed all the same.
            for b in &list {
                if let Some(p) = &b.problem {
                    err(&format!("warning: {p}\n"));
                }
            }
        }
        return Ok(0);
    }
    let (name, segs, _) = split_bucket_ref(&v.positionals[0])?;
    let files = buckets.list_files(&name, &segs)?;
    if v.flag("json") {
        let arr: Vec<serde_json::Value> = files
            .iter()
            .map(|f| json!({ "path": f.path, "mode": octal(f.mode), "size": f.size }))
            .collect();
        out(&(pretty_json(&serde_json::Value::Array(arr)) + "\n"));
    } else if v.flag("quiet") {
        for f in &files {
            out(&format!("{}\n", f.path));
        }
    } else {
        for f in &files {
            out(&format!("{}  {:>8}  {}\n", octal(f.mode), f.size, f.path));
        }
    }
    Ok(0)
}

const RM_OPTS: &[OptSpec] = &[flag_s("force", 'f'), flag_s("recursive", 'r')];
pub const RM: Command = Command {
    name: "bucket rm",
    summary: "remove a bucket, a file or a directory of one",
    usage: "bucket rm [-f] [-r] <name>[/path]",
    description: "With a bare <name>, remove the bucket: it must be empty and not served by a running server, or pass -f (the files are\ngone for good; a server keeps serving its last copy until it is restarted, and then cannot start). With <name>/<path>,\nremove that file, or with -r that directory and everything in it. Links inside a bucket are removed, never followed.",
    flags: &["-f, --force       remove a bucket that has files or is served", "-r, --recursive   remove a directory and everything in it"],
    options: RM_OPTS,
    run: run_rm,
};

fn run_rm(v: &Parsed) -> Result<i32> {
    require_args(&v.positionals, 1, 1, "a bucket name, or name/path")?;
    let (store, buckets) = open()?;
    let (name, segs, slash) = split_bucket_ref(&v.positionals[0])?;
    if slash {
        if segs.is_empty() {
            return usage(
                "expected name/path; to remove the bucket itself, write its name without a '/'",
            );
        }
        buckets.remove_path(&name, &segs, v.flag("recursive"))?;
        out(&format!("Removed {name}/{}\n", segs.join("/")));
        return Ok(0);
    }
    if v.flag("recursive") {
        return usage(
            "-r is for a directory inside a bucket (name/path); a bucket with files needs -f",
        );
    }
    // A link planted where the bucket should be: rm removes the link only.
    let is_link = buckets.kind_of(&name)? == Some("link");
    if !is_link {
        buckets.real_dir(&name)?;
    }
    let reg = ServerRegistry::open(Some(store))?;
    let mut serving: Vec<(String, String)> = Vec::new();
    for s in reg.all()? {
        if matches!(&s.source, ServerSource::Bucket { name: n, .. } if *n == name) && is_running(&s)
        {
            serving.push((s.name.clone(), s.id.clone()));
        }
    }
    if !serving.is_empty() && !v.flag("force") {
        let list: Vec<String> = serving.iter().map(|(n, i)| format!("{n} ({i})")).collect();
        return Err(SitefileError::plain(
            E_SERVER,
            format!(
                "bucket '{name}' is served by {}; stop {} first (\"sitefile server rm {}\"), or use -f to remove the bucket anyway",
                list.join(", "),
                if serving.len() == 1 { "it" } else { "them" },
                serving[0].0
            ),
        ));
    }
    let files = if is_link {
        0
    } else if v.flag("force") {
        buckets.stats(&name).map(|s| s.0).unwrap_or(0)
    } else {
        buckets.stats(&name)?.0
    };
    if files > 0 && !v.flag("force") {
        return Err(SitefileError::plain(
            E_CONFLICT,
            format!(
                "bucket '{name}' holds {files} file{}; use -f to remove it and them",
                if files == 1 { "" } else { "s" }
            ),
        ));
    }
    // Said before the removal: if a late step fails after the bucket is gone, the person has been told what happens to the servers.
    for (n, i) in &serving {
        err(&format!("warning: {n} ({i}) serves bucket '{name}': it keeps its last copy, and cannot be restarted until the bucket exists again\n"));
    }
    buckets.remove(&name)?;
    if is_link {
        out(&format!(
            "Removed bucket {name} (a link; what it pointed at was not touched)\n"
        ));
    } else {
        out(&format!(
            "Removed bucket {name} ({})\n",
            plural(files, "file", "files")
        ));
    }
    Ok(0)
}

const PUT_OPTS: &[OptSpec] = &[string("max-bytes"), flag("overwrite"), flag("batch")];
pub const PUT: Command = Command {
    name: "bucket put",
    summary: "put a file, or a directory of files, into a bucket",
    usage: "bucket put [--max-bytes n] <name>/<path> [<file|->]  |  bucket put [--overwrite] [--batch] <name>[/prefix] <dir>",
    description: "Write <file> (or stdin, also written \"-\") to <path> in the bucket. The file is written to a temporary name and\nrenamed into place, so a reader sees the old file or the new one, never half of it; an existing file is replaced.\nWith a directory, every file in it is put under <prefix> (default: the root of the bucket); a file that would\nreplace different content needs --overwrite. By default each file is written on its own; with --batch the\nresulting tree is built beside the bucket and swapped in with one rename, so a reader sees all of the change or\nnone of it. Paths: no \"..\", no absolute or backslash paths, no names Windows cannot hold, and no two names that\ndiffer only in case.",
    flags: &[
        "--max-bytes <n>   most bytes a file or a directory may hold (default 268435456); stdin is cut off there",
        "--overwrite       a directory put may replace files that hold different content",
        "--batch           a directory put becomes visible all at once (see above)",
    ],
    options: PUT_OPTS,
    run: run_put,
};

fn run_put(v: &Parsed) -> Result<i32> {
    require_args(
        &v.positionals,
        1,
        2,
        "<name>/<path> and a file (or - for stdin)",
    )?;
    let (_, buckets) = open()?;
    let reference = &v.positionals[0];
    let (name, segs, _) = split_bucket_ref(reference)?;
    let src = v.positionals.get(1).map(String::as_str).unwrap_or("-");
    let max_bytes = max_bytes_of(v)?;
    let st = if src == "-" {
        None
    } else {
        fs::metadata(src).ok()
    };
    if src != "-" && st.is_none() {
        return Err(SitefileError::plain(
            E_NOT_FOUND,
            format!("'{src}' does not exist"),
        ));
    }
    if st.as_ref().is_some_and(|s| s.is_dir()) {
        let ctx = LocalContext::open(
            src,
            &LocalContextOptions {
                sitefileignore: false,
                ..Default::default()
            },
        )?;
        let Resource::Tree { tree, .. } = ctx.read_tree("", "bucket put", None)? else {
            unreachable!("read_tree returns a tree")
        };
        let mut total: u64 = 0;
        let mut writes: Vec<(String, Node)> = Vec::new();
        for (p, node) in tree.entries() {
            total += node.bytes.len() as u64;
            if total > max_bytes {
                return Err(SitefileError::plain(
                    E_TOO_LARGE,
                    format!("'{src}' holds more than the limit of {max_bytes} bytes (--max-bytes raises it)"),
                ));
            }
            let mut parts = segs.clone();
            parts.extend(p[1..].split('/').map(str::to_string));
            let full = format!("/{}", check_bucket_path(&parts.join("/"))?.join("/"));
            writes.push((full, node.clone()));
        }
        buckets.recover(&name)?;
        buckets.real_dir(&name)?;
        let r = buckets.apply(
            &name,
            &BucketChange {
                writes,
                delete_others: false,
            },
            v.flag("overwrite"),
            v.flag("batch"),
        )?;
        out(&format!(
            "Put {} into {} ({} unchanged)\n",
            plural(r.written, "file", "files"),
            reference.trim_end_matches('/'),
            r.unchanged
        ));
        return Ok(0);
    }
    if v.flag("overwrite") || v.flag("batch") {
        return usage("--overwrite and --batch are for putting a directory");
    }
    if segs.is_empty() || reference.ends_with('/') {
        return usage(format!(
            "expected <name>/<path> of a file, got '{reference}'"
        ));
    }
    if let Some(s) = &st {
        if !s.is_file() {
            return Err(SitefileError::plain(
                E_UNSUPPORTED_FILE,
                format!("'{src}' is not a regular file or directory"),
            ));
        }
        if s.len() > max_bytes {
            return Err(SitefileError::plain(
                E_TOO_LARGE,
                format!(
                    "'{src}' is larger than the limit of {max_bytes} bytes (--max-bytes raises it)"
                ),
            ));
        }
    }
    let (result, size) = match &st {
        None => buckets.put_file(&name, &segs, &mut std::io::stdin().lock(), 0o644, max_bytes)?,
        Some(s) => {
            let mut f = fs::File::open(src).map_err(|e| {
                SitefileError::plain(E_NOT_FOUND, format!("cannot read '{src}': {e}"))
            })?;
            buckets.put_file(&name, &segs, &mut f, s.permissions().mode(), max_bytes)?
        }
    };
    let verb = match result {
        PutResult::Created => "Put",
        PutResult::Replaced => "Replaced",
        PutResult::Unchanged => "Unchanged",
    };
    out(&format!(
        "{verb} {name}/{} ({size} byte{})\n",
        segs.join("/"),
        if size == 1 { "" } else { "s" }
    ));
    Ok(0)
}

const GET_OPTS: &[OptSpec] = &[string_s("out", 'o'), flag("force")];
pub const GET: Command = Command {
    name: "bucket get",
    summary: "write a file of a bucket to stdout or a file",
    usage: "bucket get <name>/<path> [-o <file>] [--force]",
    description: "Write the file to stdout, or with -o to <file> (an existing file needs --force). A symbolic link, or a file with more\nthan one hard link, is refused: a bucket never reads through them.",
    flags: &["-o, --out <file>   write here instead of stdout", "--force            replace an existing -o file"],
    options: GET_OPTS,
    run: run_get,
};

/// Removes a scratch directory when dropped.
struct Scratch(std::path::PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn run_get(v: &Parsed) -> Result<i32> {
    require_args(&v.positionals, 1, 1, "<name>/<path>")?;
    let (_, buckets) = open()?;
    let reference = &v.positionals[0];
    let (name, segs, _) = split_bucket_ref(reference)?;
    if segs.is_empty() || reference.ends_with('/') {
        return usage(format!(
            "expected <name>/<path> of a file, got '{reference}'"
        ));
    }
    let (bytes, _) = buckets.get(&name, &segs)?;
    let Some(dest) = v.str("out") else {
        use std::io::Write;
        let mut o = std::io::stdout().lock();
        let _ = o.write_all(&bytes);
        let _ = o.flush();
        return Ok(0);
    };
    let dir = std::env::temp_dir().join(format!("sitefile-bucket-{}", random_hex(3)));
    fs::create_dir_all(&dir).map_err(|e| {
        SitefileError::plain(E_EXPORT, format!("cannot create a scratch directory: {e}"))
    })?;
    let scratch = Scratch(crate::export::exporter::resolve_path(&dir));
    let opts = ExportOptions::new(&scratch.0).force(v.flag("force"));
    export_file(&bytes, Path::new(dest), &opts)?;
    Ok(0)
}

const SNAPSHOT_OPTS: &[OptSpec] = &[
    strings_s("tag", 't'),
    strings("label"),
    string("oci-root"),
    string("platform"),
    flag("include-hidden"),
    string("max-bytes"),
];
pub const SNAPSHOT: Command = Command {
    name: "bucket snapshot",
    summary: "write an image from a bucket's current files",
    usage: "bucket snapshot <name> -t <name[:tag]>... [--include-hidden] [--max-bytes n] [--label key=value] [--oci-root path] [--platform os/arch]",
    description: "Store an image of the files the bucket holds now and tag it: the same image `build -t` makes from a Sitefile that\ncopies those files (same files, same root, platform and labels, so the same image ID). This is how a version of a\nbucket is made; the bucket itself keeps no history. Hidden files (a name starting with a dot, but .well-known) are\nleft out, and the command says how many: an image serves every file it holds and a bucket does not serve those, so a\n.env or .git put in a bucket by mistake does not become public. --include-hidden puts them in, with a warning.",
    flags: &["-t, --tag <name[:tag]>   tag the image (repeatable; at least one)", "--include-hidden          also put hidden files in the image (default: left out)", "--max-bytes <n>          most bytes the bucket may hold (default 2147483648)", "--label <key=value>      add an OCI image config label (repeatable)", "--oci-root <path>        directory inside the image layer (default /srv/www)", "--platform <os/arch>     image platform (default linux/amd64)"],
    options: SNAPSHOT_OPTS,
    run: run_snapshot,
};

fn run_snapshot(v: &Parsed) -> Result<i32> {
    require_args(&v.positionals, 1, 1, "a bucket name")?;
    let name = check_bucket_name(&v.positionals[0])?;
    let tags = v.strs("tag");
    if tags.is_empty() {
        return usage("snapshot requires -t <name[:tag]>");
    }
    crate::executor::validate_image_tags(&tags)?;
    let labels = parse_labels(&v.strs("label"))?;
    let (store, buckets) = open()?;
    let max_bytes = load_limit_of(v)?;
    buckets.recover(&name)?;
    // One consistent view: writers hold the lock.
    let mut tree =
        store.with_lock(|| buckets.load_tree(&name, &[], None, Some(max_bytes), true))?;
    let hidden: Vec<String> = tree
        .entries()
        .map(|(p, _)| p.clone())
        .filter(|p| is_hidden_path(p))
        .collect();
    if !hidden.is_empty() {
        let mut shown = hidden
            .iter()
            .take(3)
            .cloned()
            .collect::<Vec<_>>()
            .join(", ");
        if hidden.len() > 3 {
            shown.push_str(&format!(", … ({} in all)", hidden.len()));
        }
        let one = hidden.len() == 1;
        if v.flag("include-hidden") {
            err(&format!(
                "warning: the snapshot holds {} ({shown}); a bucket does not serve hidden files, but an image does\n",
                if one { "a hidden file" } else { "hidden files" }
            ));
        } else {
            err(&format!(
                "warning: left out {} hidden {} ({shown}); --include-hidden puts {} in the image, which serves every file it holds\n",
                hidden.len(),
                if one { "file" } else { "files" },
                if one { "it" } else { "them" }
            ));
            let drop: std::collections::BTreeSet<&String> = hidden.iter().collect();
            tree = crate::tree::Tree::from_files(
                tree.entries()
                    .filter(|(p, _)| !drop.contains(p))
                    .map(|(p, n)| (p.clone(), n.clone())),
            )?;
        }
    }
    let added = store.add_image(
        &tree,
        &OciOptions {
            root: v.str("oci-root").map(str::to_string),
            platform: v.str("platform").map(str::to_string),
            epoch: source_date_epoch()?,
            title: Some(name.clone()),
            labels,
            ..Default::default()
        },
    )?;
    let n = tree.len();
    for t in &tags {
        let key = store.tag(&added.id, &parse_local_ref(t)?)?;
        out(&format!(
            "Tagged {key} {} ({n} file{})\n",
            short_id(&added.id),
            if n == 1 { "" } else { "s" }
        ));
    }
    Ok(0)
}

const RESTORE_OPTS: &[OptSpec] = &[
    flag("overwrite"),
    flag("delete"),
    flag("batch"),
    string("max-bytes"),
];
pub const RESTORE: Command = Command {
    name: "bucket restore",
    summary: "write an image's files into a bucket",
    usage: "bucket restore <ref|id> <name> [--overwrite] [--delete] [--batch] [--max-bytes n]",
    description: "Write the files of an image of the store into the bucket (created when it does not exist). A file that would\nreplace different content stops the restore before anything is written, unless --overwrite. With --delete the files\nthe image does not have are removed too, so the bucket then holds exactly the image. With --batch the change is\nbuilt beside the bucket and swapped in with one rename, so a reader sees all of it or none.",
    flags: &["--overwrite   replace files that hold different content", "--delete      remove files the image does not have", "--batch       make the change visible all at once", "--max-bytes <n>   most bytes the image may hold (default 2147483648)"],
    options: RESTORE_OPTS,
    run: run_restore,
};

fn run_restore(v: &Parsed) -> Result<i32> {
    require_args(&v.positionals, 2, 2, "an image reference and a bucket name")?;
    let name = check_bucket_name(&v.positionals[1])?;
    let (store, buckets) = open()?;
    let id = store.resolve(&v.positionals[0])?;
    let tree = store.load_tree(&id)?;
    let limit = load_limit_of(v)?;
    let total: u64 = tree.entries().map(|(_, n)| n.bytes.len() as u64).sum();
    if total > limit {
        return Err(SitefileError::plain(
            E_TOO_LARGE,
            format!("the image holds {total} bytes, more than the limit of {limit} (--max-bytes raises it)"),
        ));
    }
    let mut writes: Vec<(String, Node)> = Vec::new();
    for (p, node) in tree.entries() {
        writes.push((
            format!("/{}", check_bucket_path(&p[1..])?.join("/")),
            node.clone(),
        ));
    }
    buckets.recover(&name)?;
    match buckets.real_dir(&name) {
        Ok(_) => {}
        Err(e) if e.code == E_NOT_FOUND => {
            buckets.create(&name)?;
            out(&format!("Created bucket {name}\n"));
        }
        Err(e) => return Err(e),
    }
    let r = buckets.apply(
        &name,
        &BucketChange {
            writes,
            delete_others: v.flag("delete"),
        },
        v.flag("overwrite"),
        v.flag("batch"),
    )?;
    out(&format!(
        "Restored {} into {name}: {} written, {} unchanged, {} removed\n",
        short_id(&id),
        r.written,
        r.unchanged,
        r.removed
    ));
    Ok(0)
}
