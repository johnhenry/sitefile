//! Buckets: named, mutable file trees owned by the store (port of `src/bucket.ts`; docs/CLI.md, "Buckets").
//!
//! ```text
//! $SITEFILE_HOME/buckets/<name>/            the files, plain (what `serve bucket:<name>` serves)
//! $SITEFILE_HOME/buckets/.meta/<name>.json  {"created": "<iso>"}, beside the tree and never in it
//! $SITEFILE_HOME/buckets/.tmp/              files being written (renamed into place when whole)
//! $SITEFILE_HOME/buckets/.staging/          a `--batch` tree being built, swapped in with one rename
//! ```
//!
//! Every change holds the store lock. A file is written to `.tmp` and renamed into place, so a reader sees
//! the old file or the new one, never half of it. Nothing here follows a symbolic link, and a file with
//! more than one hard link is never read: a bucket directory another program has planted links in is
//! refused, not read through.

use crate::digest::sha256;
use crate::error::{ErrorCode::*, Result, SitefileError};
use crate::export::exporter::random_hex;
use crate::paths::{fold_case, nfc};
use crate::platform::{DirBuilderExt, Meta, MetadataExt, OpenOptionsExt};
use crate::portable::windows_problem;
use crate::store::Store;
use crate::tree::{make_file, normalize_mode, ConflictPolicy, Node, Tree};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

pub const BUCKET_NAME_MAX: usize = 63;
/// What `bucket put` accepts from stdin or a file unless `--max-bytes` says otherwise.
pub const DEFAULT_PUT_MAX_BYTES: u64 = 256 * 1024 * 1024;
const SEGMENT_MAX: usize = 255;
const PATH_MAX: usize = 1024;
/// How often a server on a bucket looks for changes.
pub const BUCKET_POLL_MS: u64 = 250;

fn plain(code: crate::error::ErrorCode, m: impl Into<String>) -> SitefileError {
    SitefileError::plain(code, m)
}

fn io_err(what: &str, e: io::Error) -> SitefileError {
    plain(E_STORE, format!("{what}: {e}"))
}

// ------------------------------------------------------------ names and paths

fn name_ok(name: &str) -> bool {
    let b = name.as_bytes();
    let alnum = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    if b.is_empty() || !alnum(b[0]) || !alnum(b[b.len() - 1]) {
        return false;
    }
    let mut prev_sep = false;
    for &c in b {
        if alnum(c) {
            prev_sep = false;
        } else if matches!(c, b'.' | b'_' | b'-') && !prev_sep {
            prev_sep = true;
        } else {
            return false;
        }
    }
    true
}

/// Validate a bucket name (`E_USAGE`). The grammar is lowercase on purpose: two names never differ only in case.
pub fn check_bucket_name(name: &str) -> Result<String> {
    if name.is_empty() || name.len() > BUCKET_NAME_MAX || !name_ok(name) {
        return Err(plain(
            E_USAGE,
            format!(
                "invalid bucket name '{name}' (lowercase letters, digits, '.', '_' and '-' between them, at most {BUCKET_NAME_MAX} characters)"
            ),
        ));
    }
    if let Some(why) = windows_problem(&format!("/{name}")) {
        return Err(plain(
            E_USAGE,
            format!("invalid bucket name '{name}': {why}"),
        ));
    }
    Ok(name.to_string())
}

/// The segments of a path inside a bucket (`a/b/c.txt`), NFC. Refused: NUL, backslashes, `..` and `.`, a
/// leading `/` (absolute), empty segments, names Windows cannot hold, and over-long names. A single
/// trailing `/` is dropped (the caller decides whether a directory is fine).
pub fn check_bucket_path(raw: &str) -> Result<Vec<String>> {
    let p = nfc(raw).into_owned();
    if p.contains('\0') {
        return Err(plain(E_PATH, "bucket path contains a NUL byte"));
    }
    if p.contains('\\') {
        return Err(plain(
            E_PATH,
            format!("bucket path '{p}' must not contain a backslash"),
        ));
    }
    if p.starts_with('/') {
        return Err(plain(
            E_PATH_ESCAPE,
            format!("bucket path '{p}' must be relative to the bucket (no leading '/')"),
        ));
    }
    let body = p.strip_suffix('/').unwrap_or(&p);
    if body.is_empty() {
        return Ok(Vec::new());
    }
    let segs: Vec<String> = body.split('/').map(str::to_string).collect();
    for s in &segs {
        if s == ".." {
            return Err(plain(
                E_PATH_ESCAPE,
                format!("bucket path '{p}' must not contain '..'"),
            ));
        }
        if s.is_empty() {
            return Err(plain(
                E_PATH,
                format!("bucket path '{p}' has an empty segment"),
            ));
        }
        if s == "." {
            return Err(plain(
                E_PATH,
                format!("bucket path '{p}' must not contain '.' segments"),
            ));
        }
        if s.len() > SEGMENT_MAX {
            return Err(plain(
                E_PATH,
                format!("bucket path '{p}' has a segment longer than {SEGMENT_MAX} bytes"),
            ));
        }
    }
    if body.len() > PATH_MAX {
        return Err(plain(
            E_PATH,
            format!("bucket path '{p}' is longer than {PATH_MAX} bytes"),
        ));
    }
    if let Some(why) = windows_problem(&format!("/{body}")) {
        return Err(plain(
            E_PATH_PORTABLE,
            format!("bucket path '{p}' cannot be extracted on Windows: {why}"),
        ));
    }
    Ok(segs)
}

/// `name/path/inside`: its name, the segments after the first `/`, and whether there was a `/`.
pub fn split_bucket_ref(arg: &str) -> Result<(String, Vec<String>, bool)> {
    match arg.find('/') {
        None => Ok((check_bucket_name(arg)?, Vec::new(), false)),
        Some(i) => Ok((
            check_bucket_name(&arg[..i])?,
            check_bucket_path(&arg[i + 1..])?,
            true,
        )),
    }
}

/// `bucket:<name>[/prefix]` as `serve` and the servers file write it: its name and prefix, or `None`
/// when `arg` is not one.
pub fn parse_bucket_source(arg: &str) -> Result<Option<(String, Option<String>)>> {
    let Some(rest) = arg.strip_prefix("bucket:") else {
        return Ok(None);
    };
    let (name, segs, _) = split_bucket_ref(rest)?;
    Ok(Some((name, (!segs.is_empty()).then(|| segs.join("/")))))
}

pub fn bucket_label(name: &str, prefix: Option<&str>) -> String {
    match prefix {
        Some(p) => format!("bucket:{name}/{p}"),
        None => format!("bucket:{name}"),
    }
}

fn shown_path(segs: &[String]) -> String {
    format!("/{}", segs.join("/"))
}

fn bucket_path_of(name: &str, segs: &[String]) -> String {
    format!("bucket:{name}{}", shown_path(segs))
}

// ------------------------------------------------------------ the file system

fn mode_of(st: &Meta) -> u32 {
    normalize_mode(st.mode())
}

fn is_link(st: &Meta) -> bool {
    st.file_type().is_symlink()
}

fn lstat_opt(p: &Path) -> Result<Option<Meta>> {
    match crate::platform::lstat(p) {
        Ok(m) => Ok(Some(m)),
        Err(e) if matches!(e.kind(), io::ErrorKind::NotFound) => Ok(None),
        Err(e) if e.raw_os_error() == Some(20) => Ok(None), // ENOTDIR
        Err(e) => Err(io_err(&format!("cannot read '{}'", p.display()), e)),
    }
}

fn symlink_error(what: &str) -> SitefileError {
    plain(
        E_PATH_ESCAPE,
        format!("{what} is a symbolic link; a bucket never follows symbolic links"),
    )
}
fn hardlink_error(what: &str, n: u64) -> SitefileError {
    plain(
        E_HARDLINK,
        format!("{what} has {n} hard links and may alias a file outside the bucket; a bucket never reads such a file"),
    )
}
fn special_error(what: &str) -> SitefileError {
    plain(
        E_UNSUPPORTED_FILE,
        format!("{what} is not a regular file or directory (sockets, fifos and devices are not supported)"),
    )
}

/// The bytes and mode of a regular file with one link; the path must still be the file `st` described.
fn read_regular(file: &Path, st: &Meta, what: &str) -> Result<(Vec<u8>, u32)> {
    if is_link(st) {
        return Err(symlink_error(what));
    }
    if !st.is_file() {
        return Err(special_error(what));
    }
    if st.nlink() > 1 {
        return Err(hardlink_error(what, st.nlink()));
    }
    let mut f = fs::File::open(file).map_err(|e| io_err(&format!("cannot read {what}"), e))?;
    let now = crate::platform::fstat(&f).map_err(|e| io_err(&format!("cannot read {what}"), e))?;
    let same = !cfg!(unix) || (now.ino() == st.ino() && now.dev() == st.dev());
    if !now.is_file() || now.nlink() > 1 || !same {
        return Err(plain(
            E_PATH_ESCAPE,
            format!("{what} changed while it was being read"),
        ));
    }
    let mut bytes = Vec::new();
    f.read_to_end(&mut bytes)
        .map_err(|e| io_err(&format!("cannot read {what}"), e))?;
    Ok((bytes, mode_of(&now)))
}

fn names_of(dir: &Path) -> Result<Vec<String>> {
    let mut out = Vec::new();
    for e in
        fs::read_dir(dir).map_err(|e| io_err(&format!("cannot read '{}'", dir.display()), e))?
    {
        let e = e.map_err(|e| io_err(&format!("cannot read '{}'", dir.display()), e))?;
        out.push(e.file_name().to_string_lossy().into_owned());
    }
    Ok(out)
}

#[derive(Debug, Clone)]
pub struct BucketEntry {
    /// `/a/b.txt`
    pub path: String,
    pub size: u64,
    pub mode: u32,
    pub bytes: Option<Vec<u8>>,
}

/// Every file under `dir` (a real directory), as bucket-relative paths. Symbolic links, hard-linked files and
/// special files are errors, two names that differ only in Unicode normalization are `E_PATH_COLLISION`.
/// `bytes` also reads the files.
pub fn scan_directory(
    dir: &Path,
    label: &str,
    rel_base: &[String],
    bytes: bool,
) -> Result<Vec<BucketEntry>> {
    fn walk(
        real: &Path,
        rel: &[String],
        label: &str,
        rel_base: &[String],
        bytes: bool,
        out: &mut Vec<BucketEntry>,
    ) -> Result<()> {
        let mut names = names_of(real)?;
        names.sort();
        let mut seen = BTreeSet::new();
        for raw in names {
            let name = nfc(&raw).into_owned();
            let mut child_rel = rel.to_vec();
            child_rel.push(name.clone());
            let mut full = rel_base.to_vec();
            full.extend(child_rel.iter().cloned());
            let shown = format!("{label}{}", shown_path(&full));
            if !seen.insert(name) {
                return Err(plain(
                    E_PATH_COLLISION,
                    format!("'{shown}' names more than one file in the bucket: their names differ only in Unicode normalization (NFC/NFD); rename one"),
                ));
            }
            let child = real.join(&raw);
            let st = crate::platform::lstat(&child)
                .map_err(|e| io_err(&format!("cannot read '{shown}'"), e))?;
            if is_link(&st) {
                return Err(symlink_error(&format!("'{shown}'")));
            }
            if st.is_dir() {
                walk(&child, &child_rel, label, rel_base, bytes, out)?;
            } else if st.is_file() {
                if st.nlink() > 1 {
                    return Err(hardlink_error(&format!("'{shown}'"), st.nlink()));
                }
                if bytes {
                    let (b, mode) = read_regular(&child, &st, &format!("'{shown}'"))?;
                    out.push(BucketEntry {
                        path: shown_path(&child_rel),
                        size: b.len() as u64,
                        mode,
                        bytes: Some(b),
                    });
                } else {
                    out.push(BucketEntry {
                        path: shown_path(&child_rel),
                        size: st.len(),
                        mode: mode_of(&st),
                        bytes: None,
                    });
                }
            } else {
                return Err(special_error(&format!("'{shown}'")));
            }
        }
        Ok(())
    }
    let mut out = Vec::new();
    walk(dir, &[], label, rel_base, bytes, &mut out)?;
    Ok(out)
}

fn tree_of(name: &str, entries: Vec<BucketEntry>) -> Result<Tree> {
    let origin = format!("bucket:{name}");
    Tree::empty().with_files(
        entries.into_iter().map(|e| {
            (
                e.path,
                make_file(e.bytes.unwrap_or_default(), origin.clone(), e.mode),
            )
        }),
        ConflictPolicy::Error,
        None,
    )
}

// ------------------------------------------------------------ buckets

#[derive(Debug, Clone)]
pub struct BucketSummary {
    pub name: String,
    pub created: String,
    pub files: usize,
    pub size: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PutResult {
    Created,
    Replaced,
    Unchanged,
}

/// What a bulk change does to a bucket (`put` of a directory, `restore`).
pub struct BucketChange {
    pub writes: Vec<(String, Node)>,
    /// Remove the files that are not among `writes`, after the writes (`restore --delete`).
    pub delete_others: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct BucketChangeResult {
    pub written: usize,
    pub unchanged: usize,
    pub removed: usize,
}

pub struct Buckets {
    pub store: Store,
    pub root: PathBuf,
}

fn mkdir(p: &Path, mode: u32) -> io::Result<()> {
    fs::DirBuilder::new().recursive(false).mode(mode).create(p)
}
fn mkdir_all(p: &Path, mode: u32) -> io::Result<()> {
    fs::DirBuilder::new().recursive(true).mode(mode).create(p)
}

impl Buckets {
    pub fn open(store: &Store) -> Buckets {
        Buckets {
            root: store.home.join("buckets"),
            store: store.clone(),
        }
    }

    fn dir_of(&self, name: &str) -> Result<PathBuf> {
        Ok(self.root.join(check_bucket_name(name)?))
    }
    fn meta_file(&self, name: &str) -> PathBuf {
        self.root.join(".meta").join(format!("{name}.json"))
    }
    fn tmp_dir(&self) -> PathBuf {
        self.root.join(".tmp")
    }
    fn staging_dir(&self) -> PathBuf {
        self.root.join(".staging")
    }
    fn scratch(&self, dir: &Path) -> Result<PathBuf> {
        mkdir_all(dir, 0o700).map_err(|e| io_err("cannot create a scratch directory", e))?;
        Ok(dir.join(random_hex(8)))
    }

    /// The bucket's directory when it exists as a real directory (never a symbolic link), else `E_NOT_FOUND`.
    pub fn real_dir(&self, name: &str) -> Result<PathBuf> {
        let dir = self.dir_of(name)?;
        let Some(st) = lstat_opt(&dir)? else {
            return Err(plain(E_NOT_FOUND, format!("no such bucket: {name}")));
        };
        if is_link(&st) {
            return Err(symlink_error(&format!("bucket '{name}'")));
        }
        if !st.is_dir() {
            return Err(plain(
                E_STORE,
                format!("bucket '{name}' is not a directory"),
            ));
        }
        Ok(dir)
    }

    /// The directory at `segs` below the bucket, each component checked with `lstat`: a symbolic link
    /// anywhere on the way is refused. A component is found by its NFC spelling, as the readers do.
    pub fn resolve_directory(&self, name: &str, segs: &[String]) -> Result<PathBuf> {
        let mut cur = self.real_dir(name)?;
        for (i, seg) in segs.iter().enumerate() {
            let hit = names_of(&cur)?.into_iter().find(|e| nfc(e) == seg.as_str());
            let Some(hit) = hit else {
                return Err(plain(
                    E_NOT_FOUND,
                    format!(
                        "no such path in bucket '{name}': {}",
                        shown_path(&segs[..=i])
                    ),
                ));
            };
            let next = cur.join(&hit);
            let st = crate::platform::lstat(&next)
                .map_err(|e| io_err(&format!("cannot read '{}'", next.display()), e))?;
            if is_link(&st) {
                return Err(symlink_error(&format!(
                    "'{}'",
                    bucket_path_of(name, &segs[..=i])
                )));
            }
            if !st.is_dir() {
                return Err(plain(
                    E_NOT_FOUND,
                    format!("'{}' is not a directory", bucket_path_of(name, &segs[..=i])),
                ));
            }
            cur = next;
        }
        Ok(cur)
    }

    // -------------------------------------------------------- create, list, remove

    pub fn create(&self, name: &str) -> Result<()> {
        self.dir_of(name)?;
        mkdir_all(&self.root, 0o700)
            .map_err(|e| io_err("cannot create the buckets directory", e))?;
        self.store.with_lock(|| {
            self.sweep_scratch();
            if lstat_opt(&self.dir_of(name)?)?.is_some() {
                return Err(plain(E_CONFLICT, format!("bucket '{name}' already exists")));
            }
            mkdir_all(&self.root.join(".meta"), 0o700)
                .map_err(|e| io_err("cannot create the metadata directory", e))?;
            mkdir(&self.dir_of(name)?, 0o755)
                .map_err(|e| io_err(&format!("cannot create bucket '{name}'"), e))?;
            let tmp = self.scratch(&self.tmp_dir())?;
            let created = crate::store::now_iso();
            let write = || -> io::Result<()> {
                let mut f = fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .open(&tmp)?;
                f.write_all(format!("{{\"created\":\"{created}\"}}\n").as_bytes())?;
                drop(f);
                fs::rename(&tmp, self.meta_file(name))
            };
            write().map_err(|e| io_err("cannot write the bucket's metadata", e))
        })
    }

    /// Delete the scratch files an interrupted write left (older than an hour). The caller holds the lock.
    fn sweep_scratch(&self) {
        for d in [self.tmp_dir(), self.staging_dir()] {
            let Ok(rd) = fs::read_dir(&d) else { continue };
            for e in rd.flatten() {
                let old = e
                    .metadata()
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.elapsed().ok())
                    .is_some_and(|age| age > Duration::from_secs(3600));
                if old {
                    let p = e.path();
                    let _ = fs::remove_dir_all(&p).or_else(|_| fs::remove_file(&p));
                }
            }
        }
    }

    pub fn created_of(&self, name: &str) -> String {
        if let Ok(text) = fs::read_to_string(self.meta_file(name)) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
                if let Some(c) = v.get("created").and_then(|c| c.as_str()) {
                    return c.to_string();
                }
            }
        }
        self.dir_of(name)
            .ok()
            .and_then(|d| fs::metadata(d).ok())
            .and_then(|m| m.modified().ok())
            .map(crate::store::iso_of_time)
            .unwrap_or_default()
    }

    pub fn stats(&self, name: &str) -> Result<(usize, u64)> {
        let entries = scan_directory(&self.real_dir(name)?, &format!("bucket:{name}"), &[], false)?;
        Ok((entries.len(), entries.iter().map(|e| e.size).sum()))
    }

    pub fn list(&self) -> Result<Vec<BucketSummary>> {
        let mut out = Vec::new();
        let mut names = names_of(&self.root).unwrap_or_default();
        names.sort();
        for n in names {
            if n.starts_with('.') || !name_ok(&n) || n.len() > BUCKET_NAME_MAX {
                continue;
            }
            let Some(st) = lstat_opt(&self.root.join(&n))? else {
                continue;
            };
            if !st.is_dir() || is_link(&st) {
                continue;
            }
            let (files, size) = self.stats(&n)?;
            out.push(BucketSummary {
                created: self.created_of(&n),
                name: n,
                files,
                size,
            });
        }
        Ok(out)
    }

    /// Remove a bucket. The caller has already refused what should be refused (files, running servers).
    pub fn remove(&self, name: &str) -> Result<()> {
        self.store.with_lock(|| {
            let dir = self.real_dir(name)?;
            let gone = self.scratch(&self.tmp_dir())?;
            fs::rename(&dir, &gone)
                .map_err(|e| io_err(&format!("cannot remove bucket '{name}'"), e))?; // out of sight at once
            let _ = fs::remove_file(self.meta_file(name));
            let _ = fs::remove_dir_all(&gone);
            Ok(())
        })
    }

    // -------------------------------------------------------- reading

    /// The files under `prefix` (a directory, or a single file), without their contents.
    pub fn list_files(&self, name: &str, prefix: &[String]) -> Result<Vec<BucketEntry>> {
        let dir = self.real_dir(name)?;
        let label = format!("bucket:{name}");
        if prefix.is_empty() {
            return scan_directory(&dir, &label, &[], false);
        }
        let parent = self.resolve_directory(name, &prefix[..prefix.len() - 1])?;
        let last = &prefix[prefix.len() - 1];
        let shown = format!("'{}'", bucket_path_of(name, prefix));
        let Some(hit) = names_of(&parent)?
            .into_iter()
            .find(|e| nfc(e) == last.as_str())
        else {
            return Err(plain(
                E_NOT_FOUND,
                format!("no such path in bucket '{name}': {}", shown_path(prefix)),
            ));
        };
        let child = parent.join(&hit);
        let st = crate::platform::lstat(&child)
            .map_err(|e| io_err(&format!("cannot read {shown}"), e))?;
        if is_link(&st) {
            return Err(symlink_error(&shown));
        }
        if st.is_file() {
            if st.nlink() > 1 {
                return Err(hardlink_error(&shown, st.nlink()));
            }
            return Ok(vec![BucketEntry {
                path: shown_path(prefix),
                size: st.len(),
                mode: mode_of(&st),
                bytes: None,
            }]);
        }
        if !st.is_dir() {
            return Err(special_error(&shown));
        }
        let head = shown_path(prefix);
        Ok(scan_directory(&child, &label, prefix, false)?
            .into_iter()
            .map(|e| BucketEntry {
                path: format!("{head}{}", e.path),
                ..e
            })
            .collect())
    }

    /// One file's bytes, with the sandbox rules of every read.
    pub fn get(&self, name: &str, segs: &[String]) -> Result<(Vec<u8>, u32)> {
        let shown = format!("'{}'", bucket_path_of(name, segs));
        let parent = self.resolve_directory(name, &segs[..segs.len() - 1])?;
        let last = &segs[segs.len() - 1];
        let Some(hit) = names_of(&parent)?
            .into_iter()
            .find(|e| nfc(e) == last.as_str())
        else {
            return Err(plain(
                E_NOT_FOUND,
                format!("no such file in bucket '{name}': {}", shown_path(segs)),
            ));
        };
        let file = parent.join(&hit);
        let st = crate::platform::lstat(&file)
            .map_err(|e| io_err(&format!("cannot read {shown}"), e))?;
        if st.is_dir() && !is_link(&st) {
            return Err(plain(
                E_UNSUPPORTED_FILE,
                format!("{shown} is a directory, not a file"),
            ));
        }
        read_regular(&file, &st, &shown)
    }

    /// The tree of a bucket (or of a directory `prefix` of it, re-rooted): every file, hidden ones too, read
    /// through the sandbox. The origin of its files is `bucket:<name>`.
    pub fn load_tree(&self, name: &str, prefix: &[String]) -> Result<Tree> {
        let dir = self.resolve_directory(name, prefix)?;
        tree_of(
            name,
            scan_directory(&dir, &format!("bucket:{name}"), prefix, true)?,
        )
    }

    // -------------------------------------------------------- writing

    /// Put one file. `source` yields its bytes (stdin, a file); it is staged in `.tmp` first (so a failed or
    /// oversized transfer changes nothing) and renamed into place under the lock.
    pub fn put_file(
        &self,
        name: &str,
        segs: &[String],
        source: &mut dyn Read,
        mode: u32,
        max_bytes: u64,
    ) -> Result<(PutResult, u64)> {
        self.dir_of(name)?;
        self.real_dir(name)?;
        mkdir_all(&self.root, 0o700)
            .map_err(|e| io_err("cannot create the buckets directory", e))?;
        let tmp = self.scratch(&self.tmp_dir())?;
        let r = (|| -> Result<(PutResult, u64)> {
            let mut f = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp)
                .map_err(|e| io_err("cannot stage the file", e))?;
            let mut hasher = Sha256::new();
            let mut size: u64 = 0;
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                let n = source
                    .read(&mut buf)
                    .map_err(|e| io_err("cannot read the input", e))?;
                if n == 0 {
                    break;
                }
                size += n as u64;
                if size > max_bytes {
                    return Err(plain(
                        E_TOO_LARGE,
                        format!("the input is larger than the limit of {max_bytes} bytes (--max-bytes raises it)"),
                    ));
                }
                hasher.update(&buf[..n]);
                f.write_all(&buf[..n])
                    .map_err(|e| io_err("cannot stage the file", e))?;
            }
            drop(f);
            let mode = normalize_mode(mode);
            crate::platform::set_mode(&tmp, mode)
                .map_err(|e| io_err("cannot stage the file", e))?;
            let digest = format!(
                "sha256:{}",
                hasher
                    .finalize()
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect::<String>()
            );
            let result = self
                .store
                .with_lock(|| self.place(name, segs, &tmp, &digest, size, mode))?;
            Ok((result, size))
        })();
        let _ = fs::remove_file(&tmp);
        r
    }

    /// The directory that will hold `segs`' last segment, created as needed, every step checked. The caller holds the lock.
    fn prepare_parent(&self, name: &str, segs: &[String], create: bool) -> Result<PathBuf> {
        let mut cur = self.real_dir(name)?;
        for i in 0..segs.len().saturating_sub(1) {
            let seg = &segs[i];
            let entries = names_of(&cur)?;
            let Some(hit) = match_entry(&entries, seg, segs, i)? else {
                if !create {
                    return Err(plain(
                        E_NOT_FOUND,
                        format!(
                            "no such path in bucket '{name}': {}",
                            shown_path(&segs[..=i])
                        ),
                    ));
                }
                cur = cur.join(seg);
                mkdir(&cur, 0o755)
                    .map_err(|e| io_err(&format!("cannot create '{}'", cur.display()), e))?;
                continue;
            };
            let next = cur.join(&hit);
            let st = crate::platform::lstat(&next)
                .map_err(|e| io_err(&format!("cannot read '{}'", next.display()), e))?;
            if is_link(&st) {
                return Err(symlink_error(&format!(
                    "'{}'",
                    bucket_path_of(name, &segs[..=i])
                )));
            }
            if !st.is_dir() {
                return Err(plain(
                    E_CONFLICT,
                    format!(
                        "cannot write '{}': '{}' is a file",
                        shown_path(segs),
                        shown_path(&segs[..=i])
                    ),
                ));
            }
            cur = next;
        }
        Ok(cur)
    }

    /// Move the staged file `tmp` to `segs`: the one rename that makes it visible. The caller holds the lock.
    fn place(
        &self,
        name: &str,
        segs: &[String],
        tmp: &Path,
        digest: &str,
        size: u64,
        mode: u32,
    ) -> Result<PutResult> {
        let parent = self.prepare_parent(name, segs, true)?;
        let last = &segs[segs.len() - 1];
        let hit = match_entry(&names_of(&parent)?, last, segs, segs.len() - 1)?;
        let dest = parent.join(hit.as_deref().unwrap_or(last));
        let st = if hit.is_some() {
            Some(
                crate::platform::lstat(&dest)
                    .map_err(|e| io_err(&format!("cannot read '{}'", dest.display()), e))?,
            )
        } else {
            None
        };
        let mut result = PutResult::Created;
        if let Some(st) = st {
            let shown = format!("'{}'", bucket_path_of(name, segs));
            if is_link(&st) {
                return Err(symlink_error(&shown));
            }
            if st.is_dir() {
                return Err(plain(
                    E_CONFLICT,
                    format!("cannot write '{}': it is a directory", shown_path(segs)),
                ));
            }
            if !st.is_file() {
                return Err(special_error(&shown));
            }
            result = PutResult::Replaced;
            if st.len() == size && mode_of(&st) == mode && st.nlink() == 1 {
                if let Ok((have, _)) = read_regular(&dest, &st, &shown) {
                    if sha256(&have) == digest {
                        return Ok(PutResult::Unchanged);
                    }
                }
            }
        }
        rename_retry(tmp, &dest)
            .map_err(|e| io_err(&format!("cannot write '{}'", dest.display()), e))?;
        Ok(result)
    }

    /// Apply a bulk change. By default each file is written atomically on its own; with `batch` the whole
    /// resulting tree is built beside the bucket and swapped in with one rename, so a reader sees all of the
    /// change or none of it (for the instant between the two renames the directory does not exist). Nothing is
    /// written when `overwrite` is false and a file would change.
    pub fn apply(
        &self,
        name: &str,
        change: &BucketChange,
        overwrite: bool,
        batch: bool,
    ) -> Result<BucketChangeResult> {
        self.store.with_lock(|| {
            self.sweep_scratch();
            let dir = self.real_dir(name)?;
            let current = tree_of(name, scan_directory(&dir, &format!("bucket:{name}"), &[], true)?)?;
            let mut changing: Vec<(String, Node)> = Vec::new();
            let mut unchanged = 0;
            for (p, node) in &change.writes {
                match current.get(p) {
                    Some(have) if have.digest == node.digest && have.mode == node.mode => unchanged += 1,
                    Some(_) if !overwrite => {
                        return Err(plain(
                            E_CONFLICT,
                            format!("'{p}' in bucket '{name}' already holds different content; use --overwrite to replace it"),
                        ))
                    }
                    _ => changing.push((p.clone(), node.clone())),
                }
            }
            // Path conflicts (a file where a directory is, names that differ only in case) fail before anything is written.
            let next = current.with_files(changing.clone(), ConflictPolicy::Overwrite, None)?;
            let kept: BTreeSet<&String> = change.writes.iter().map(|(p, _)| p).collect();
            let removes: Vec<String> = if change.delete_others {
                current.entries().map(|(p, _)| p.clone()).filter(|p| !kept.contains(p)).collect()
            } else {
                Vec::new()
            };
            if batch {
                self.swap_in(&dir, &next, &removes)?;
            } else {
                for (p, node) in &changing {
                    let segs = check_bucket_path(&p[1..])?;
                    let tmp = self.scratch(&self.tmp_dir())?;
                    let r = (|| -> Result<()> {
                        fs::write(&tmp, &node.bytes[..]).map_err(|e| io_err("cannot stage the file", e))?;
                        crate::platform::set_mode(&tmp, node.mode).map_err(|e| io_err("cannot stage the file", e))?;
                        self.place(name, &segs, &tmp, &node.digest, node.bytes.len() as u64, node.mode)?;
                        Ok(())
                    })();
                    let _ = fs::remove_file(&tmp);
                    r?;
                }
                for p in &removes {
                    self.remove_locked(name, &check_bucket_path(&p[1..])?, false)?;
                }
            }
            Ok(BucketChangeResult {
                written: changing.len(),
                unchanged,
                removed: removes.len(),
            })
        })
    }

    /// Build `next` (minus `removes`) in `.staging` and swap it for the bucket directory. The caller holds the lock.
    fn swap_in(&self, dir: &Path, next: &Tree, removes: &[String]) -> Result<()> {
        let stage = self.scratch(&self.staging_dir())?;
        mkdir(&stage, 0o755).map_err(|e| io_err("cannot create the staging directory", e))?;
        let r = (|| -> Result<()> {
            let dropped: BTreeSet<&String> = removes.iter().collect();
            for (p, node) in next.entries() {
                if dropped.contains(p) {
                    continue;
                }
                let file = p[1..].split('/').fold(stage.clone(), |a, s| a.join(s));
                if let Some(parent) = file.parent() {
                    mkdir_all(parent, 0o755).map_err(|e| io_err("cannot stage the tree", e))?;
                }
                let mut f = fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(node.mode)
                    .open(&file)
                    .map_err(|e| io_err("cannot stage the tree", e))?;
                f.write_all(&node.bytes)
                    .map_err(|e| io_err("cannot stage the tree", e))?;
                drop(f);
                crate::platform::set_mode(&file, node.mode)
                    .map_err(|e| io_err("cannot stage the tree", e))?;
            }
            let old = self.scratch(&self.tmp_dir())?;
            rename_retry(dir, &old).map_err(|e| io_err("cannot swap the tree in", e))?;
            if let Err(e) = rename_retry(&stage, dir) {
                let _ = fs::rename(&old, dir); // put the old tree back
                return Err(io_err("cannot swap the tree in", e));
            }
            let _ = fs::remove_dir_all(&old);
            Ok(())
        })();
        let _ = fs::remove_dir_all(&stage);
        r
    }

    /// Remove a file, or (with `recursive`) a directory and everything in it; empty parents go too.
    pub fn remove_path(&self, name: &str, segs: &[String], recursive: bool) -> Result<()> {
        self.store
            .with_lock(|| self.remove_locked(name, segs, recursive))
    }

    fn remove_locked(&self, name: &str, segs: &[String], recursive: bool) -> Result<()> {
        let parent = self.prepare_parent(name, segs, false)?;
        let last = &segs[segs.len() - 1];
        let Some(hit) = names_of(&parent)?
            .into_iter()
            .find(|e| nfc(e) == last.as_str())
        else {
            return Err(plain(
                E_NOT_FOUND,
                format!("no such path in bucket '{name}': {}", shown_path(segs)),
            ));
        };
        let target = parent.join(&hit);
        let st = crate::platform::lstat(&target)
            .map_err(|e| io_err(&format!("cannot read '{}'", target.display()), e))?;
        if st.is_dir() && !is_link(&st) {
            if !recursive {
                return Err(plain(
                    E_USAGE,
                    format!(
                        "'{}' is a directory; use -r to remove it and everything in it",
                        bucket_path_of(name, segs)
                    ),
                ));
            }
            fs::remove_dir_all(&target)
                .map_err(|e| io_err(&format!("cannot remove '{}'", target.display()), e))?;
        } else {
            // a file, or a link: the link itself, never what it points at
            fs::remove_file(&target)
                .or_else(|e| {
                    if is_link(&st) {
                        fs::remove_dir(&target)
                    } else {
                        Err(e)
                    }
                })
                .map_err(|e| io_err(&format!("cannot remove '{}'", target.display()), e))?;
        }
        // Directories that became empty are not kept (a tree has no empty directories).
        let root = self.real_dir(name)?;
        let mut cur = parent;
        while cur != root {
            if names_of(&cur)?.is_empty() {
                fs::remove_dir(&cur)
                    .map_err(|e| io_err(&format!("cannot remove '{}'", cur.display()), e))?;
            } else {
                break;
            }
            let Some(up) = cur.parent() else { break };
            cur = up.to_path_buf();
        }
        Ok(())
    }
}

/// The on-disk name of `seg` among `entries` (the same NFC name), `None` when absent; a name that differs
/// only in case is `E_PATH_COLLISION`.
fn match_entry(entries: &[String], seg: &str, segs: &[String], i: usize) -> Result<Option<String>> {
    if let Some(exact) = entries.iter().find(|e| nfc(e) == seg) {
        return Ok(Some(exact.clone()));
    }
    let folded = fold_case(seg);
    if let Some(other) = entries.iter().find(|e| fold_case(&nfc(e)) == folded) {
        let mut shown: Vec<String> = segs[..i].to_vec();
        shown.push(nfc(other).into_owned());
        return Err(plain(
            E_PATH_COLLISION,
            format!(
                "'{}' differs only in case from '{}'; case-insensitive file systems cannot hold both",
                shown_path(&segs[..=i]),
                shown_path(&shown)
            ),
        ));
    }
    Ok(None)
}

/// Rename, retrying briefly where Windows refuses while a reader has a file open.
fn rename_retry(from: &Path, to: &Path) -> io::Result<()> {
    let mut i = 0;
    loop {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) => {
                let retry =
                    cfg!(windows) && matches!(e.kind(), io::ErrorKind::PermissionDenied) && i < 20;
                if !retry {
                    return Err(e);
                }
                i += 1;
                let jitter = u64::from_str_radix(&random_hex(1), 16).unwrap_or(0) * 25 / 255;
                std::thread::sleep(Duration::from_millis(25 + jitter));
            }
        }
    }
}

// ------------------------------------------------------------ following

/// Keep a server on `bucket:<name>[/prefix]` current. Every [`BUCKET_POLL_MS`] the bucket directory is
/// compared with what was last read (size, mtime, ctime and inode of every entry; links are never
/// followed); on a change `reload` runs, so a request made after a put sees the new files within that
/// interval. A reload that fails (a symbolic link planted in the bucket, the bucket removed) is reported
/// once through `on_error` and the last good copy stays; the next change retries. Runs until `stop` is
/// set. The first look reloads too: the server read the bucket before this stamp was taken, and a change
/// in between must not be missed (`reload` keeps the tree it has when nothing differs). Port of
/// `followBucket` in src/bucket-follow.ts.
pub fn follow_bucket(
    store: &Store,
    name: &str,
    stop: &AtomicBool,
    reload: &mut dyn FnMut() -> Result<()>,
    on_error: &mut dyn FnMut(&SitefileError),
) {
    let dir = Buckets::open(store).root.join(name);
    let mut last: Option<String> = None;
    let mut last_error = String::new();
    while !stop.load(Ordering::SeqCst) {
        let now = stamp_of(&dir);
        if last.as_ref() != Some(&now) {
            last = Some(now);
            match reload() {
                Ok(()) => last_error.clear(),
                Err(e) => {
                    let text = format!("error[{}]: {}", e.code, e.message());
                    if text != last_error {
                        on_error(&e);
                    }
                    last_error = text;
                }
            }
        }
        let mut waited = 0;
        while waited < BUCKET_POLL_MS && !stop.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(25));
            waited += 25;
        }
    }
}

/// What a poll compares: the path, type, size, mtime, ctime and inode of every entry (links are not
/// followed), and the directory itself; nothing is left out, `.git` included.
fn stamp_of(dir: &Path) -> String {
    fn one(p: &Path, out: &mut String) -> Option<bool> {
        let m = crate::platform::lstat(p).ok()?;
        out.push_str(&format!(
            "{}\0{}:{}:{}.{}:{}.{}:{}\n",
            p.display(),
            m.mode() & 0o170000,
            m.len(),
            m.mtime(),
            m.mtime_nsec(),
            m.ctime(),
            m.ctime_nsec(),
            m.ino()
        ));
        Some(m.is_dir() && !m.file_type().is_symlink())
    }
    fn walk(dir: &Path, out: &mut String) {
        let Ok(rd) = fs::read_dir(dir) else { return };
        let mut paths: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
        paths.sort();
        for p in paths {
            if one(&p, out) == Some(true) {
                walk(&p, out);
            }
        }
    }
    let mut out = String::new();
    if one(dir, &mut out).is_none() {
        out.push_str("missing\n");
    }
    walk(dir, &mut out);
    out
}
