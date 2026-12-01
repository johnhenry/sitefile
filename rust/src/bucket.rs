//! Buckets: named, mutable file trees owned by the store (port of `src/bucket.ts`; docs/CLI.md, "Buckets").
//!
//! ```text
//! $SITEFILE_HOME/buckets/<name>/            the files, plain (what `serve bucket:<name>` serves)
//! $SITEFILE_HOME/buckets/.meta/<name>.json  {"created": "<iso>"}, beside the tree and never in it
//! $SITEFILE_HOME/buckets/.tmp/              files being written (renamed into place when whole)
//! $SITEFILE_HOME/buckets/.staging/          a `--batch` tree being built, swapped in with two renames
//! $SITEFILE_HOME/buckets/.swap/             the journal and the displaced tree of a swap in progress (never swept)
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
use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
#[cfg(feature = "test-seams")]
use std::sync::atomic::AtomicU64;
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(feature = "test-seams")]
use std::sync::Mutex;
use std::time::{Duration, Instant};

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
    // Something that vanished under us (a swap moved the directory): a race, which a read tries again.
    if e.kind() == io::ErrorKind::NotFound {
        return plain(E_NOT_FOUND, format!("{what}: it {VANISHED}"));
    }
    plain(E_STORE, format!("{what}: {e}"))
}

/// A warning on standard error, once per message and process.
fn warn_once(message: &str) {
    static WARNED: std::sync::Mutex<BTreeSet<String>> = std::sync::Mutex::new(BTreeSet::new());
    let first = WARNED
        .lock()
        .map(|mut w| w.insert(message.to_string()))
        .unwrap_or(true);
    if first {
        eprintln!("warning: {message}");
    }
}

// ------------------------------------------------------------ names and paths

/// Whether `n` is a bucket name in full (grammar, length, reserved names): checked before any path is built from a
/// name read off the disk.
fn is_bucket_name(n: &str) -> bool {
    check_bucket_name(n).is_ok()
}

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

/// [`lstat_opt`] for a path another process may be deleting right now (the displaced tree of a finished swap): on
/// Windows a file in the middle of its deletion answers "access denied", which here means it is going away.
fn lstat_vanishing(p: &Path) -> Result<Option<Meta>> {
    match lstat_opt(p) {
        Err(e) if cfg!(windows) && e.detail.contains("(os error 5)") => Ok(None),
        r => r,
    }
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

/// The sentence for a link planted in a bucket (`ls`, `serve`, `snapshot`, `put`, `restore` say the same).
fn link_sentence(name: &str, rel: &str) -> String {
    format!(
        "bucket '{name}' has a link at {rel}: remove it with \"sitefile bucket rm {name}{rel}\""
    )
}

const VANISHED: &str = "vanished while it was being read";
const CHANGED: &str = "changed while it was being read";

/// A file that vanished or changed between being listed and being read: the whole read is tried again.
fn is_race(e: &SitefileError) -> bool {
    e.detail.ends_with(VANISHED) || e.detail.ends_with(CHANGED)
}

// The test seams below exist only with the `test-seams` feature, which the release profile and the release-binaries
// workflow do not enable (the tests get it through a dev-dependency of the package on itself): no library consumer
// and no shipped binary has them.

/// How many files have been read (a test spy, as `bucketStats.fileReads` in TypeScript).
#[cfg(feature = "test-seams")]
#[doc(hidden)]
pub static FILE_READS: AtomicU64 = AtomicU64::new(0);

/// Test hook: called with the path of every file about to be read (`bucketHooks.beforeRead`).
#[cfg(feature = "test-seams")]
#[doc(hidden)]
pub static BEFORE_READ: Mutex<Option<fn(&Path)>> = Mutex::new(None);

/// Test hook: called before every flush with its path; true makes that flush fail (`bucketHooks.flush`).
#[cfg(feature = "test-seams")]
#[doc(hidden)]
pub static FLUSH: Mutex<Option<fn(&Path) -> bool>> = Mutex::new(None);

/// The flags that keep an open from following a link (`O_NOFOLLOW`) and from blocking on a FIFO swapped in
/// after the listing (`O_NONBLOCK`), from `libc` (already in the build through std's dependencies; named directly
/// so no table of numbers per target is kept here, see Cargo.toml). The file read is then checked to be a regular
/// file with one link, which a non-blocking descriptor does not change, so the flag is never cleared.
#[cfg(unix)]
fn open_for_read(file: &Path) -> io::Result<fs::File> {
    fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(file)
}
/// Windows has no `O_NOFOLLOW`, and no FIFO can be a name in a directory; a reparse point swapped in is caught by the
/// file-type, link-count and file-identity (volume serial number and file index) checks that follow.
#[cfg(not(unix))]
fn open_for_read(file: &Path) -> io::Result<fs::File> {
    fs::File::open(file)
}

#[cfg(unix)]
fn is_eloop(e: &io::Error) -> bool {
    e.raw_os_error() == Some(libc::ELOOP)
}
#[cfg(not(unix))]
fn is_eloop(_: &io::Error) -> bool {
    false
}

/// The bytes and mode of a regular file with one link. It is opened without following a symbolic link and without
/// blocking, and the open file must still be the one `st` described.
fn read_regular_impl(file: &Path, st: &Meta, what: &str) -> Result<(Vec<u8>, u32)> {
    if is_link(st) {
        return Err(symlink_error(what));
    }
    if !st.is_file() {
        return Err(special_error(what));
    }
    if st.nlink() > 1 {
        return Err(hardlink_error(what, st.nlink()));
    }
    let f = match open_for_read(file) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            return Err(plain(E_NOT_FOUND, format!("{what} {VANISHED}")))
        }
        // ELOOP: the name became a symbolic link after it was listed.
        Err(e) if is_eloop(&e) => return Err(symlink_error(what)),
        Err(e) => return Err(io_err(&format!("cannot read {what}"), e)),
    };
    let now = crate::platform::fstat(&f).map_err(|e| io_err(&format!("cannot read {what}"), e))?;
    if !now.is_file() || now.nlink() > 1 || now.ino() != st.ino() || now.dev() != st.dev() {
        return Err(plain(E_PATH_ESCAPE, format!("{what} {CHANGED}")));
    }
    // At most the size that was listed, plus one byte to notice a file that grew: the size cap holds whatever happens
    // after the listing (a file that changed size is read again from a fresh listing, and counted there).
    let mut bytes = Vec::new();
    f.take(st.len() + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| io_err(&format!("cannot read {what}"), e))?;
    if bytes.len() as u64 != st.len() {
        return Err(plain(E_PATH_ESCAPE, format!("{what} {CHANGED}")));
    }
    #[cfg(feature = "test-seams")]
    FILE_READS.fetch_add(1, Ordering::SeqCst);
    Ok((bytes, mode_of(&now)))
}

/// [`read_regular_impl`] for the tests.
#[cfg(feature = "test-seams")]
#[doc(hidden)]
pub fn read_regular(file: &Path, st: &Meta, what: &str) -> Result<(Vec<u8>, u32)> {
    read_regular_impl(file, st, what)
}

/// Every read of a bucket file goes through here: the hook (tests), then the one guarded open.
fn read_entry(e: &BucketEntry, what: &str) -> Result<(Vec<u8>, u32)> {
    #[cfg(feature = "test-seams")]
    if let Ok(g) = BEFORE_READ.lock() {
        if let Some(h) = *g {
            h(&e.file);
        }
    }
    read_regular_impl(&e.file, &e.st, what)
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
    /// The file on disk and what was seen of it (a read checks it is still that file).
    pub file: PathBuf,
    pub st: Meta,
    /// Size, mtime, ctime and inode: what says a file is the one read before.
    pub stamp: String,
}

fn stamp_of(m: &Meta) -> String {
    format!(
        "{}:{}.{}:{}.{}:{}",
        m.len(),
        m.mtime(),
        m.mtime_nsec(),
        m.ctime(),
        m.ctime_nsec(),
        m.ino()
    )
}

/// Files already read, by path (the stamp they were read with and the node): a reload reads only the files whose
/// stamp changed and shares the others.
pub type BucketReadCache = HashMap<String, (String, Node)>;

/// Every file under `dir` (a real directory) with `lstat` only, as bucket-relative paths: nothing is read, so the
/// cost is proportional to the number of entries. A file or directory that vanishes during the walk is skipped.
/// Symbolic links and hard-linked files are errors that say which link to remove, special files are
/// `E_UNSUPPORTED_FILE`, and two names that differ only in Unicode normalization are `E_PATH_COLLISION`.
/// `dirs` receives every directory, empty ones too.
pub fn scan_directory(
    dir: &Path,
    name: &str,
    rel_base: &[String],
    mut dirs: Option<&mut Vec<String>>,
) -> Result<Vec<BucketEntry>> {
    #[allow(clippy::too_many_arguments)]
    fn walk(
        real: &Path,
        rel: &[String],
        name: &str,
        rel_base: &[String],
        dirs: &mut Option<&mut Vec<String>>,
        out: &mut Vec<BucketEntry>,
    ) -> Result<()> {
        let mut names = match names_of(real) {
            Ok(n) => n,
            Err(_) if !rel.is_empty() && !real.exists() => return Ok(()), // removed while we walked
            Err(e) => return Err(e),
        };
        names.sort();
        let mut seen = BTreeSet::new();
        for raw in names {
            let n = nfc(&raw).into_owned();
            let mut child_rel = rel.to_vec();
            child_rel.push(n.clone());
            let mut full = rel_base.to_vec();
            full.extend(child_rel.iter().cloned());
            let full = shown_path(&full);
            if !seen.insert(n) {
                return Err(plain(
                    E_PATH_COLLISION,
                    format!("'bucket:{name}{full}' names more than one file in the bucket: their names differ only in Unicode normalization (NFC/NFD); rename one"),
                ));
            }
            let child = real.join(&raw);
            let Some(st) = lstat_opt(&child)? else {
                continue;
            };
            if is_link(&st) {
                return Err(plain(E_PATH_ESCAPE, link_sentence(name, &full)));
            }
            if st.is_dir() {
                if let Some(d) = dirs.as_mut() {
                    d.push(shown_path(&child_rel));
                }
                walk(&child, &child_rel, name, rel_base, dirs, out)?;
            } else if st.is_file() {
                if st.nlink() > 1 {
                    return Err(plain(E_HARDLINK, link_sentence(name, &full)));
                }
                out.push(BucketEntry {
                    path: shown_path(&child_rel),
                    size: st.len(),
                    mode: mode_of(&st),
                    file: child,
                    stamp: stamp_of(&st),
                    st,
                });
            } else {
                return Err(special_error(&format!("'bucket:{name}{full}'")));
            }
        }
        Ok(())
    }
    let mut out = Vec::new();
    let root = crate::platform::lstat(dir)
        .map_err(|e| io_err(&format!("cannot read '{}'", dir.display()), e))?;
    walk(dir, &[], name, rel_base, &mut dirs, &mut out)?;
    // Entries that vanished are skipped, but not because the whole directory moved away (a `--batch` swap): the walk is
    // only good if the directory is still the one it started in.
    match lstat_opt(dir)? {
        Some(after) if after.ino() == root.ino() && after.dev() == root.dev() => Ok(out),
        _ => Err(plain(E_NOT_FOUND, format!("bucket '{name}' {VANISHED}"))),
    }
}

fn fold_path(p: &str) -> String {
    p.split('/')
        .map(|s| fold_case(&nfc(s)))
        .collect::<Vec<_>>()
        .join("/")
}

// ------------------------------------------------------------ buckets

#[derive(Debug, Clone)]
pub struct BucketSummary {
    pub name: String,
    pub created: String,
    pub files: usize,
    pub size: u64,
    /// Set when the bucket cannot be read (a link planted in it): the sentence that says what to do.
    pub problem: Option<String>,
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

/// The most bytes `serve`, `snapshot` and `restore` hold in memory for a bucket unless `--max-bytes` says otherwise.
pub const DEFAULT_LOAD_MAX_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// Test seam: called at each point of a swap or of a removal with its name (`swap-journal`, `swap-displaced`,
/// `swap-placed`, `rm-cleaned`, `rm-displaced`); when it returns true the operation stops there as a crash would
/// (nothing is cleaned up). Nothing reads the environment.
#[cfg(feature = "test-seams")]
#[doc(hidden)]
pub static CRASH: Mutex<Option<fn(&str) -> bool>> = Mutex::new(None);

/// The error an operation stopped by the crash seam returns, and what tells it not to clean up.
#[cfg(feature = "test-seams")]
#[doc(hidden)]
pub const SWAP_CRASH: &str = "simulated crash (test seam)";

/// Whether `e` is what the crash seam returns (never, without the feature: the shipped binary holds no such string).
#[cfg(feature = "test-seams")]
fn is_crash(e: &SitefileError) -> bool {
    e.detail == SWAP_CRASH
}
#[cfg(not(feature = "test-seams"))]
fn is_crash(_e: &SitefileError) -> bool {
    false
}

#[cfg(feature = "test-seams")]
fn crash_point(point: &str) -> Result<()> {
    if let Ok(g) = CRASH.lock() {
        if let Some(h) = *g {
            if h(point) {
                return Err(plain(E_STORE, SWAP_CRASH));
            }
        }
    }
    Ok(())
}
#[cfg(not(feature = "test-seams"))]
fn crash_point(_point: &str) -> Result<()> {
    Ok(())
}

/// What a swap's staging directory is called: the journal may name nothing else (`^[a-f0-9]{16,64}$`).
fn stage_token_ok(t: &str) -> bool {
    (16..=64).contains(&t.len()) && t.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Whether a directory that could not be opened or flushed is one the platform or file system simply cannot flush
/// (EINVAL, ENOTSUP, EISDIR, EBADF, EPERM; on Windows a directory cannot be opened for it): the only failure of a
/// flush that is excused, the same in the TypeScript port. A file is never excused, nor is EIO, ENOSPC, EMFILE, EACCES.
fn dir_cannot_flush(e: &io::Error) -> bool {
    #[cfg(unix)]
    {
        matches!(e.raw_os_error(), Some(c) if c == libc::EINVAL || c == libc::ENOTSUP || c == libc::EISDIR || c == libc::EBADF || c == libc::EPERM)
    }
    #[cfg(not(unix))]
    {
        matches!(
            e.kind(),
            io::ErrorKind::PermissionDenied
                | io::ErrorKind::InvalidInput
                | io::ErrorKind::Unsupported
        )
    }
}

/// Flush a file or a directory to disk. A failed flush is an error: the swap that needs it stops before its first
/// rename. On macOS `sync_all` is `F_FULLFSYNC`, which some file systems refuse (ENOTSUP, ENOTTY): the plain
/// `fsync` is the fallback there.
fn fsync_path(p: &Path, dir: bool) -> Result<()> {
    #[cfg(feature = "test-seams")]
    if let Ok(g) = FLUSH.lock() {
        if let Some(h) = *g {
            if h(p) {
                return Err(io_err(
                    &format!("cannot flush '{}'", p.display()),
                    io::Error::other("EIO (test seam)"),
                ));
            }
        }
    }
    let what = format!("cannot flush '{}'", p.display());
    // FlushFileBuffers needs write access to the handle: a file is opened for writing on Windows (a directory cannot
    // be opened there at all).
    let opened = if cfg!(windows) && !dir {
        fs::OpenOptions::new().write(true).open(p)
    } else {
        fs::File::open(p)
    };
    let f = match opened {
        Ok(f) => f,
        Err(e) if dir && dir_cannot_flush(&e) => return Ok(()),
        Err(e) => return Err(io_err(&what, e)),
    };
    let r = f.sync_all();
    #[cfg(target_os = "macos")]
    let r = match r {
        Err(e) if matches!(e.raw_os_error(), Some(c) if c == libc::ENOTSUP || c == libc::ENOTTY) => {
            use std::os::fd::AsRawFd;
            // SAFETY: the descriptor is open for the duration of the call.
            if unsafe { libc::fsync(f.as_raw_fd()) } == 0 {
                Ok(())
            } else {
                Err(io::Error::last_os_error())
            }
        }
        r => r,
    };
    match r {
        Err(e) if dir && dir_cannot_flush(&e) => Ok(()),
        Err(e) => Err(io_err(&what, e)),
        Ok(()) => Ok(()),
    }
}

fn fsync_dir(p: &Path) -> Result<()> {
    fsync_path(p, true)
}

/// Flush every directory under `dir`, then `dir` (the files were flushed as they were staged).
fn fsync_tree(dir: &Path) -> Result<()> {
    let rd =
        fs::read_dir(dir).map_err(|e| io_err(&format!("cannot read '{}'", dir.display()), e))?;
    for e in rd.flatten() {
        if e.file_type().is_ok_and(|t| t.is_dir()) {
            fsync_tree(&e.path())?;
        }
    }
    fsync_dir(dir)
}

/// Write a staged file, flush it, and only then give it its final mode (a read-only file cannot be flushed on Windows).
fn write_staged(to: &Path, bytes: &[u8], mode: u32) -> Result<()> {
    fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(to)
        .and_then(|mut f| f.write_all(bytes))
        .map_err(|e| io_err("cannot stage the tree", e))?;
    fsync_path(to, false)?;
    crate::platform::set_mode(to, mode).map_err(|e| io_err("cannot stage the tree", e))
}

/// Remove a file or a directory tree; only "it was not there" is excused. Never used on anything but scratch,
/// `.old`, journals and staged trees, and an error there is never ignored.
fn remove_tree(p: &Path) -> Result<()> {
    match fs::remove_dir_all(p) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => match fs::symlink_metadata(p) {
            Ok(m) if !m.is_dir() => remove_file_ok(p),
            _ => Err(io_err(&format!("cannot remove '{}'", p.display()), e)),
        },
    }
}

fn remove_file_ok(p: &Path) -> Result<()> {
    match fs::remove_file(p) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(io_err(&format!("cannot remove '{}'", p.display()), e)),
    }
}

/// A staged tree belongs to a bucket by its name: `.staging/<bucket>.<token>`.
fn stage_name(name: &str, token: &str) -> String {
    format!("{name}.{token}")
}

/// 16 random bytes as hex from the operating system's random source (`ring`, already a dependency: getrandom or
/// BCryptGenRandom), on every platform; if it fails the swap fails.
fn os_token() -> Result<String> {
    use ring::rand::{SecureRandom, SystemRandom};
    let mut b = [0u8; 16];
    SystemRandom::new()
        .fill(&mut b)
        .map_err(|_| plain(E_STORE, "the operating system's random source failed"))?;
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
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
    /// `.swap/<name>.json` is the journal of a `--batch` swap, `.swap/<name>.old` the displaced tree: the sweep never touches either.
    fn swap_dir(&self) -> PathBuf {
        self.root.join(".swap")
    }
    fn journal_of(&self, name: &str) -> PathBuf {
        self.swap_dir().join(format!("{name}.json"))
    }
    fn old_of(&self, name: &str) -> PathBuf {
        self.swap_dir().join(format!("{name}.old"))
    }
    fn scratch(&self, dir: &Path) -> Result<PathBuf> {
        mkdir_all(dir, 0o700).map_err(|e| io_err("cannot create a scratch directory", e))?;
        Ok(dir.join(random_hex(8)))
    }

    // -------------------------------------------------------- an interrupted swap

    /// A `--batch` swap is: build the new tree in `.staging/<bucket>.<token>`, journal `.swap/<name>.json` = `{"token": "<hex>"}`
    /// (data only: every path is derived from the bucket name and a token matching `^[a-f0-9]{16,64}$`, never read
    /// from the journal), rename the bucket to `.swap/<name>.old`, rename the staged tree to the bucket, remove the
    /// journal, remove `.old`. Durability, in this order: every staged file and directory is fsynced; the journal is
    /// written to a temporary file, fsynced, renamed, and `.swap` is fsynced, all BEFORE the first bucket rename (else
    /// power loss could keep that rename and lose the journal); after each rename that matters the directories it
    /// changed are fsynced (the bucket's parent and `.swap` after the first, the parent and `.staging` after the
    /// second, `.swap` after the journal's removal). Windows cannot fsync a directory: files are flushed
    /// (FlushFileBuffers) and NTFS journals its own metadata, but the order of two renames across a power loss is not
    /// guaranteed there; recovery below does not depend on the journal for that reason.
    ///
    /// Recovery runs under the lock before anything else touches the bucket, and decides from the directory state
    /// (J journal, D bucket directory, O `.swap/<name>.old`, S the staged tree `.staging/<name>.<token>`):
    ///
    /// ```text
    ///   J  D  O  S   action
    ///   -  -  -  .   nothing (no such bucket)
    ///   -  y  -  .   nothing
    ///   -  y  y  .   keep O: a leftover of a finished swap; only the next successful swap of this bucket, or
    ///                `bucket rm`, removes it, never create or a sweep
    ///   -  -  y  .   put O back as D (power loss kept the first rename and lost the journal)
    ///   y  y  -  .   the swap never began or was rolled back: remove S and J
    ///   y  y  y  .   the swap finished: remove O, S and J
    ///   y  -  y  .   the new tree was never placed: put O back as D, remove S and J (rolled back, not finished)
    ///   y  -  -  y   O is gone and D is not there: the complete staged tree becomes D, J is removed
    ///   y  -  -  -   nothing left to restore: remove J
    ///
    /// `bucket rm` runs the other way round: it recovers, then removes O, J and every S of the bucket and fsyncs `.swap`
    /// and `.staging`, failing loudly if it cannot, and only then renames D away, so a crash inside it leaves D (or
    /// nothing), never an O that the next command would put back: a removed bucket cannot come back with old contents.
    /// No removal of an O, J or S is ever ignored.
    /// ```
    ///
    /// A journal that is unreadable, empty, garbage or not UTF-8 names no token: the state is decided from D, O and
    /// J's existence alone. Running recovery again changes nothing.
    fn needs_recovery(&self, name: &str) -> Result<bool> {
        if lstat_vanishing(&self.journal_of(name))?.is_some() {
            return Ok(true);
        }
        Ok(lstat_vanishing(&self.old_of(name))?.is_some()
            && lstat_opt(&self.dir_of(name)?)?.is_none())
    }

    /// Recover for a writer: under the lock, before it works on the bucket.
    pub fn recover(&self, name: &str) -> Result<()> {
        if !self.needs_recovery(name)? {
            return Ok(());
        }
        self.store.with_lock(|| self.recover_locked(name))
    }

    /// Recover for a reader: an intact bucket (its directory is there) is served as it is, leftovers and all, so a
    /// read never writes (the store may be read-only). Only a bucket whose directory is missing is recovered, which
    /// needs the lock (it also waits for a swap in progress); if that is impossible the read fails and says why.
    fn recover_for_read(&self, name: &str) -> Result<()> {
        if !self.needs_recovery(name)? || lstat_opt(&self.dir_of(name)?)?.is_some() {
            return Ok(());
        }
        self.store.with_lock(|| self.recover_locked(name)).map_err(|e| {
            if e.code == E_STORE {
                plain(
                    E_STORE,
                    format!(
                        "bucket '{name}' needs the recovery of an interrupted swap, which needs the store lock: {}",
                        e.message()
                    ),
                )
            } else {
                e
            }
        })
    }

    /// [`Buckets::recover`] for a caller that holds the lock.
    pub fn recover_locked(&self, name: &str) -> Result<()> {
        let journal = self.journal_of(name);
        let dir = self.dir_of(name)?;
        let old = self.old_of(name);
        let has_journal = lstat_opt(&journal)?.is_some();
        let token = if has_journal {
            // Bytes, not text: a journal that is not UTF-8 names no token, it does not stop the recovery.
            fs::read(&journal)
                .ok()
                .and_then(|b| {
                    serde_json::from_str::<serde_json::Value>(&String::from_utf8_lossy(&b)).ok()
                })
                .and_then(|v| v.get("token").and_then(|t| t.as_str()).map(str::to_string))
                .filter(|t| stage_token_ok(t))
        } else {
            None
        };
        let stage = token.map(|t| self.staging_dir().join(stage_name(name, &t)));
        let has_dir = lstat_opt(&dir)?.is_some();
        let has_old = lstat_opt(&old)?.is_some();
        if !has_dir && has_old {
            rename_retry(&old, &dir).map_err(|e| io_err("cannot restore the bucket", e))?;
            fsync_dir(&self.root)?;
            fsync_dir(&self.swap_dir())?;
        } else if let (false, true, Some(stage)) = (has_dir, has_journal, stage.as_ref()) {
            if lstat_opt(stage)?.is_some() {
                rename_retry(stage, &dir).map_err(|e| io_err("cannot restore the bucket", e))?;
                fsync_dir(&self.root)?;
                fsync_dir(&self.staging_dir())?;
            }
        }
        if has_journal {
            if has_dir && has_old {
                remove_tree(&old)?;
            }
            if let Some(stage) = &stage {
                remove_tree(stage)?;
            }
            remove_file_ok(&journal)?;
            fsync_dir(&self.swap_dir())?;
        }
        Ok(())
    }

    fn swap_pending(&self, name: &str) -> bool {
        lstat_opt(&self.journal_of(name)).ok().flatten().is_some()
    }

    /// Run a read of the bucket. A `--batch` swap in progress (or interrupted) is waited for or recovered first, and a
    /// read that is cut by a swap (the bucket's directory is another one now, or missing during the swap) is
    /// repeated, bounded: a reader sees the old tree or the new one, whatever kind of read it is.
    fn reading<T>(&self, name: &str, f: impl Fn() -> Result<T>) -> Result<T> {
        let mut i = 0;
        loop {
            self.recover_for_read(name)?;
            let before = self
                .dir_of(name)
                .ok()
                .and_then(|d| lstat_opt(&d).ok().flatten());
            match f() {
                Ok(v) => return Ok(v),
                Err(e) => {
                    let missing = e.code == E_NOT_FOUND || is_race(&e);
                    if i < 8 && missing {
                        let after = self
                            .dir_of(name)
                            .ok()
                            .and_then(|d| lstat_opt(&d).ok().flatten());
                        let moved = before.as_ref().is_some_and(|b| {
                            after
                                .as_ref()
                                .is_none_or(|a| a.ino() != b.ino() || a.dev() != b.dev())
                        });
                        if moved || self.swap_pending(name) {
                            i += 1;
                            continue;
                        }
                    }
                    return Err(e);
                }
            }
        }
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
        self.reading(name, || self.resolve_dir(name, segs))
    }

    fn resolve_dir(&self, name: &str, segs: &[String]) -> Result<PathBuf> {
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
            self.recover_locked(name)?;
            self.sweep_scratch()?;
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

    /// Delete the scratch files an interrupted write left (older than an hour). The caller holds the lock, and has
    /// recovered the bucket it works on: only `.tmp` and `.staging` are swept, never `.swap`, where a swap in progress
    /// keeps the tree it displaced.
    fn sweep_scratch(&self) -> Result<()> {
        // Every journaled bucket is recovered first (a staged tree may be the only copy of one that is waiting to roll
        // forward), and whatever a journal still names is never swept, even when its bucket cannot be recovered now.
        let mut named: BTreeSet<String> = BTreeSet::new();
        for j in names_of(&self.swap_dir()).unwrap_or_default() {
            let Some(n) = j.strip_suffix(".json") else {
                continue;
            };
            if !is_bucket_name(n) {
                continue;
            }
            // Its journal and staged tree stay, and are protected below, if it cannot be recovered now.
            let _ = self.recover_locked(n);
            if let Some(t) = self.journal_token(n) {
                named.insert(stage_name(n, &t));
            }
        }
        for d in [self.tmp_dir(), self.staging_dir()] {
            let Ok(rd) = fs::read_dir(&d) else { continue };
            for e in rd.flatten() {
                if d == self.staging_dir()
                    && named.contains(&e.file_name().to_string_lossy().into_owned())
                {
                    continue;
                }
                let old = e
                    .metadata()
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.elapsed().ok())
                    .is_some_and(|age| age > Duration::from_secs(3600));
                if !old {
                    continue;
                }
                // Best effort, per entry: a leftover that cannot be removed (permissions, a busy file) is reported
                // once and left, it must not stop every writer of every bucket from then on.
                if let Err(er) = remove_tree(&e.path()) {
                    let at = d.join(e.file_name());
                    warn_once(&format!(
                        "cannot remove the old scratch entry '{}': {}; it is left in place",
                        at.display(),
                        er.message()
                    ));
                }
            }
        }
        Ok(())
    }

    /// The token a journal names, if it names one: data, never a path.
    fn journal_token(&self, name: &str) -> Option<String> {
        let b = fs::read(self.journal_of(name)).ok()?;
        serde_json::from_str::<serde_json::Value>(&String::from_utf8_lossy(&b))
            .ok()?
            .get("token")?
            .as_str()
            .map(str::to_string)
            .filter(|t| stage_token_ok(t))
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
        self.reading(name, || {
            let entries = scan_directory(&self.real_dir(name)?, name, &[], None)?;
            Ok((entries.len(), entries.iter().map(|e| e.size).sum()))
        })
    }

    /// Every bucket; one that cannot be read (a link planted in it) carries a `problem` and the others are listed all the same.
    pub fn list(&self) -> Result<Vec<BucketSummary>> {
        let mut out: Vec<BucketSummary> = Vec::new();
        let problem = |name: &str, message: String| BucketSummary {
            name: name.to_string(),
            created: String::new(),
            files: 0,
            size: 0,
            problem: Some(message),
        };
        // A swap entry is recovered as a read would; one that cannot be (or whose name is no bucket name) is a problem
        // of its own, not of the listing.
        let mut swaps = names_of(&self.swap_dir()).unwrap_or_default();
        swaps.sort();
        for j in swaps {
            let base = j
                .strip_suffix(".json")
                .or_else(|| j.strip_suffix(".old"))
                .unwrap_or("");
            if base.is_empty() {
                continue;
            }
            if !is_bucket_name(base) {
                let shown = if j.chars().count() > 80 {
                    format!("{}...", j.chars().take(77).collect::<String>())
                } else {
                    j.clone()
                };
                out.push(problem(
                    &j,
                    format!(
                        "the swap entry '{shown}' does not name a bucket: remove it by hand from {}",
                        self.swap_dir().display()
                    ),
                ));
                continue;
            }
            if out.iter().any(|x| x.name == base) {
                continue;
            }
            if let Err(e) = self.recover_for_read(base) {
                out.push(problem(
                    base,
                    format!(
                        "bucket '{base}' cannot be recovered from an interrupted swap: {}",
                        e.message()
                    ),
                ));
            }
        }
        let mut names = names_of(&self.root).unwrap_or_default();
        names.sort();
        for n in names {
            if n.starts_with('.') || !is_bucket_name(&n) {
                continue;
            }
            if out.iter().any(|x| x.name == n) {
                continue;
            }
            let Some(st) = lstat_opt(&self.root.join(&n))? else {
                continue;
            };
            if !st.is_dir() || is_link(&st) {
                continue;
            }
            let created = self.created_of(&n);
            match self.stats(&n) {
                Ok((files, size)) => out.push(BucketSummary {
                    created,
                    name: n,
                    files,
                    size,
                    problem: None,
                }),
                Err(e) if e.code == E_PATH_ESCAPE || e.code == E_HARDLINK => {
                    out.push(BucketSummary {
                        created,
                        name: n,
                        files: 0,
                        size: 0,
                        problem: Some(e.message()),
                    })
                }
                Err(e) => return Err(e),
            }
        }
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(out)
    }

    /// What is at the bucket's name: a directory, a link (planted: `rm` may remove it), or nothing.
    pub fn kind_of(&self, name: &str) -> Result<Option<&'static str>> {
        Ok(lstat_opt(&self.dir_of(name)?)?.map(|st| if is_link(&st) { "link" } else { "dir" }))
    }

    /// Remove a bucket. The caller has already refused what should be refused (files, running servers). From the
    /// moment the bucket is out of sight, what goes wrong is a leftover, and the error says the bucket IS removed.
    pub fn remove(&self, name: &str) -> Result<()> {
        self.store.with_lock(|| {
            self.recover_locked(name)?;
            let dir = self.dir_of(name)?;
            let Some(st) = lstat_opt(&dir)? else {
                return Err(plain(E_NOT_FOUND, format!("no such bucket: {name}")));
            };
            // A directory, or a link planted where the bucket should be: the link itself is removed, never its target.
            if !is_link(&st) && !st.is_dir() {
                return Err(plain(
                    E_STORE,
                    format!("bucket '{name}' is not a directory"),
                ));
            }
            // First everything that could bring the bucket back: its displaced tree, its journal and its staged
            // trees, durably. A crash from here on leaves the bucket (harmless) or nothing, never an `.old` to be
            // put back.
            remove_tree(&self.old_of(name))?;
            remove_file_ok(&self.journal_of(name))?;
            let prefix = format!("{name}.");
            for n in names_of(&self.staging_dir()).unwrap_or_default() {
                if n.strip_prefix(&prefix).is_some_and(stage_token_ok) {
                    remove_tree(&self.staging_dir().join(&n))?;
                }
            }
            if self.swap_dir().exists() {
                fsync_dir(&self.swap_dir())?;
            }
            crash_point("rm-cleaned")?;
            let mut gone: Option<PathBuf> = None;
            if is_link(&st) {
                if fs::remove_file(&dir).is_err() {
                    fs::remove_dir(&dir)
                        .map_err(|e| io_err(&format!("cannot remove the link '{name}'"), e))?; // a directory link on Windows
                }
            } else {
                let g = self.scratch(&self.tmp_dir())?;
                fs::rename(&dir, &g)
                    .map_err(|e| io_err(&format!("cannot remove bucket '{name}'"), e))?; // out of sight at once
                gone = Some(g);
            }
            let left = |what: String, e: SitefileError| {
                plain(
                    E_STORE,
                    format!("bucket '{name}' IS removed, but {what}: {}", e.message()),
                )
            };
            if let Err(e) = fsync_dir(&self.root).and_then(|()| crash_point("rm-displaced")) {
                if is_crash(&e) {
                    return Err(e);
                }
                return Err(left("the removal may not be durable yet (the parent directory could not be flushed)".to_string(), e));
            }
            remove_file_ok(&self.meta_file(name)).map_err(|e| {
                left(
                    format!(
                        "its metadata file '{}' is left behind (delete it by hand)",
                        self.meta_file(name).display()
                    ),
                    e,
                )
            })?;
            if let Some(g) = gone {
                remove_tree(&g).map_err(|e| {
                    left(
                        format!(
                            "its files are left in '{}' (delete that directory by hand; a later write sweeps it after an hour)",
                            g.display()
                        ),
                        e,
                    )
                })?;
            }
            Ok(())
        })
    }

    // -------------------------------------------------------- reading

    /// The files under `prefix` (a directory, or a single file), without their contents.
    pub fn list_files(&self, name: &str, prefix: &[String]) -> Result<Vec<BucketEntry>> {
        self.reading(name, || {
            let dir = self.real_dir(name)?;
            if prefix.is_empty() {
                return scan_directory(&dir, name, &[], None);
            }
            let parent = self.resolve_dir(name, &prefix[..prefix.len() - 1])?;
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
                return Err(plain(
                    E_PATH_ESCAPE,
                    link_sentence(name, &shown_path(prefix)),
                ));
            }
            if st.is_file() {
                if st.nlink() > 1 {
                    return Err(plain(E_HARDLINK, link_sentence(name, &shown_path(prefix))));
                }
                return Ok(vec![BucketEntry {
                    path: shown_path(prefix),
                    size: st.len(),
                    mode: mode_of(&st),
                    file: child,
                    stamp: stamp_of(&st),
                    st,
                }]);
            }
            if !st.is_dir() {
                return Err(special_error(&shown));
            }
            let head = shown_path(prefix);
            Ok(scan_directory(&child, name, prefix, None)?
                .into_iter()
                .map(|e| BucketEntry {
                    path: format!("{head}{}", e.path),
                    ..e
                })
                .collect())
        })
    }

    /// One file's bytes, with the sandbox rules of every read.
    pub fn get(&self, name: &str, segs: &[String]) -> Result<(Vec<u8>, u32)> {
        self.reading(name, || {
            let shown = format!("'{}'", bucket_path_of(name, segs));
            let parent = self.resolve_dir(name, &segs[..segs.len() - 1])?;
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
            read_regular_impl(&file, &st, &shown)
        })
    }

    /// The tree of a bucket (or of a directory `prefix` of it, re-rooted): every file, hidden ones too, read
    /// through the sandbox. The origin of its files is `bucket:<name>`.
    ///
    /// Listing is by `lstat`; only files whose stamp (size, mtime, ctime, inode) differs from `cache` are read, and
    /// the others are the very nodes of the last load, so a reload holds the changed files once, not the bucket
    /// twice. The cache is replaced by the files of this load. More than `max_bytes` (default
    /// [`DEFAULT_LOAD_MAX_BYTES`]) is `E_TOO_LARGE` before any byte is read. `locked`: the caller holds the store
    /// lock (no recovery is attempted).
    pub fn load_tree(
        &self,
        name: &str,
        prefix: &[String],
        mut cache: Option<&mut BucketReadCache>,
        max_bytes: Option<u64>,
        locked: bool,
    ) -> Result<Tree> {
        let mut once = || -> Result<Tree> {
            let mut attempt = 0;
            loop {
                match self.load_once(name, prefix, cache.as_deref_mut(), max_bytes) {
                    Err(e) if is_race(&e) && attempt < 5 => attempt += 1, // a file changed under us: look again
                    r => return r,
                }
            }
        };
        if locked {
            return once();
        }
        // `reading` takes a Fn; the retry state lives in `once`, so run it through a RefCell.
        let cell = std::cell::RefCell::new(once);
        self.reading(name, || (cell.borrow_mut())())
    }

    fn load_once(
        &self,
        name: &str,
        prefix: &[String],
        cache: Option<&mut BucketReadCache>,
        max_bytes: Option<u64>,
    ) -> Result<Tree> {
        let dir = self.resolve_dir(name, prefix)?;
        let entries = scan_directory(&dir, name, prefix, None)?;
        let limit = max_bytes.unwrap_or(DEFAULT_LOAD_MAX_BYTES);
        let total: u64 = entries.iter().map(|e| e.size).sum();
        if total > limit {
            let shown = if prefix.is_empty() {
                format!("bucket:{name}")
            } else {
                format!("bucket:{name}/{}", prefix.join("/"))
            };
            return Err(plain(
                E_TOO_LARGE,
                format!("{shown} holds {total} bytes, more than the limit of {limit} (--max-bytes raises it)"),
            ));
        }
        let origin = format!("bucket:{name}");
        let mut next: BucketReadCache = HashMap::new();
        for e in &entries {
            if let Some((stamp, node)) = cache.as_deref().and_then(|c| c.get(&e.path)) {
                if *stamp == e.stamp {
                    next.insert(e.path.clone(), (stamp.clone(), node.clone()));
                    continue;
                }
            }
            let mut shown_segs = prefix.to_vec();
            shown_segs.extend(e.path[1..].split('/').map(str::to_string));
            let (bytes, mode) = read_entry(e, &format!("'{origin}{}'", shown_path(&shown_segs)))?;
            next.insert(
                e.path.clone(),
                (e.stamp.clone(), make_file(bytes, origin.clone(), mode)),
            );
        }
        let tree = Tree::empty().with_files(
            next.iter().map(|(p, (_, n))| (p.clone(), n.clone())),
            ConflictPolicy::Error,
            None,
        )?;
        if let Some(c) = cache {
            *c = next;
        }
        Ok(tree)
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
        self.recover(name)?;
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
            let result = self.store.with_lock(|| {
                self.recover_locked(name)?;
                self.place(name, segs, &tmp, &digest, size, mode)
            })?;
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
                if let Ok((have, _)) = read_regular_impl(&dest, &st, &shown) {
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
    /// resulting tree is built beside the bucket and swapped in (see [`Buckets::recover`]), so a reader sees all of
    /// the change or none of it. **Nothing is written** when a conflict is found, and every conflict is found first:
    /// a file that would replace different content without `overwrite`, a file where a directory is (an empty one
    /// too), a name that differs only in case from a file or an empty directory, a file where a directory has to be.
    /// Existing files are listed by `lstat` and read only when a write names the same path, so the bucket is not
    /// held in memory.
    pub fn apply(
        &self,
        name: &str,
        change: &BucketChange,
        overwrite: bool,
        batch: bool,
    ) -> Result<BucketChangeResult> {
        self.store.with_lock(|| {
            self.recover_locked(name)?;
            self.sweep_scratch()?;
            let dir = self.real_dir(name)?;
            let mut dirs: Vec<String> = Vec::new();
            let entries = scan_directory(&dir, name, &[], Some(&mut dirs))?;
            let existing: HashMap<&str, &BucketEntry> = entries.iter().map(|e| (e.path.as_str(), e)).collect();
            let mut changing: Vec<(String, Node)> = Vec::new();
            let mut unchanged = 0;
            for (p, node) in &change.writes {
                let Some(have) = existing.get(p.as_str()) else {
                    changing.push((p.clone(), node.clone()));
                    continue;
                };
                let same = have.size == node.bytes.len() as u64
                    && have.mode == node.mode
                    && sha256(&read_entry(have, &format!("'bucket:{name}{p}'"))?.0) == node.digest;
                if same {
                    unchanged += 1;
                } else if !overwrite {
                    return Err(plain(
                        E_CONFLICT,
                        format!("'{p}' in bucket '{name}' already holds different content; use --overwrite to replace it"),
                    ));
                } else {
                    changing.push((p.clone(), node.clone()));
                }
            }
            // Directories count too: an empty one is no file, but a file cannot take its place, nor differ from it only in case.
            let dir_at: BTreeSet<&str> = dirs.iter().map(String::as_str).collect();
            let dir_fold: HashMap<String, &str> = dirs.iter().map(|d| (fold_path(d), d.as_str())).collect();
            for (p, _) in &changing {
                if dir_at.contains(p.as_str()) {
                    return Err(plain(E_CONFLICT, format!("cannot write '{p}': it is a directory")));
                }
                let segs: Vec<&str> = p[1..].split('/').collect();
                for i in 0..segs.len() {
                    let q = format!("/{}", segs[..=i].join("/"));
                    if let Some(other) = dir_fold.get(&fold_path(&q)) {
                        if *other != q {
                            return Err(plain(
                                E_PATH_COLLISION,
                                format!("'{q}' differs only in case from '{other}'; case-insensitive file systems cannot hold both"),
                            ));
                        }
                    }
                }
            }
            // Path conflicts among files (a file where a directory is, names that differ only in case) too.
            let origin = format!("bucket:{name}");
            Tree::empty()
                .with_files(
                    entries.iter().map(|e| (e.path.clone(), make_file(Vec::new(), origin.clone(), e.mode))),
                    ConflictPolicy::Error,
                    None,
                )?
                .with_files(changing.clone(), ConflictPolicy::Overwrite, None)?;
            let kept: BTreeSet<&String> = change.writes.iter().map(|(p, _)| p).collect();
            let removes: Vec<String> = if change.delete_others {
                entries.iter().map(|e| e.path.clone()).filter(|p| !kept.contains(p)).collect()
            } else {
                Vec::new()
            };
            if batch {
                self.swap_in(name, &dir, &entries, &changing, &removes)?;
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

    /// Build the new tree in `.staging` (unchanged files are copied from the bucket, changed ones written) and swap
    /// it for the bucket directory: journal, displace, place, unjournal. The caller holds the lock. Empty
    /// directories are not carried over (a tree has none).
    fn swap_in(
        &self,
        name: &str,
        dir: &Path,
        entries: &[BucketEntry],
        changing: &[(String, Node)],
        removes: &[String],
    ) -> Result<()> {
        let token = os_token()?;
        mkdir_all(&self.staging_dir(), 0o700)
            .map_err(|e| io_err("cannot create the staging directory", e))?;
        let stage = self.staging_dir().join(stage_name(name, &token));
        mkdir(&stage, 0o755).map_err(|e| io_err("cannot create the staging directory", e))?;
        let (mut journaled, mut displaced, mut placed) = (false, false, false);
        let r = (|| -> Result<()> {
            let dropped: BTreeSet<&String> = removes.iter().collect();
            let replaced: BTreeSet<&String> = changing.iter().map(|(p, _)| p).collect();
            let at = |p: &str| p[1..].split('/').fold(stage.clone(), |a, s| a.join(s));
            for e in entries {
                if dropped.contains(&e.path) || replaced.contains(&e.path) {
                    continue;
                }
                // Unchanged files are copied through the one guarded read (no link followed, no FIFO opened, same
                // file as listed).
                let (bytes, _) = read_entry(e, &format!("'bucket:{name}{}'", e.path))?;
                let to = at(&e.path);
                if let Some(parent) = to.parent() {
                    mkdir_all(parent, 0o755).map_err(|e| io_err("cannot stage the tree", e))?;
                }
                write_staged(&to, &bytes, e.mode)?;
            }
            for (p, node) in changing {
                let to = at(p);
                if let Some(parent) = to.parent() {
                    mkdir_all(parent, 0o755).map_err(|e| io_err("cannot stage the tree", e))?;
                }
                write_staged(&to, &node.bytes[..], node.mode)?;
            }
            fsync_tree(&stage)?;
            fsync_dir(&self.staging_dir())?;
            let old = self.old_of(name);
            let journal = self.journal_of(name);
            mkdir_all(&self.swap_dir(), 0o700)
                .map_err(|e| io_err("cannot create the swap directory", e))?;
            // Recovery has run and the bucket directory is there, so a `.old` is the leftover of a finished swap:
            // this successful swap is what removes it (never create, never a sweep).
            remove_tree(&old)?;
            let jt = self.scratch(&self.tmp_dir())?;
            {
                let mut jf = fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .open(&jt)
                    .map_err(|e| io_err("cannot write the swap journal", e))?;
                jf.write_all(format!("{{\"token\":\"{token}\"}}\n").as_bytes())
                    .and_then(|_| jf.sync_all())
                    .map_err(|e| io_err("cannot write the swap journal", e))?;
            }
            fs::rename(&jt, &journal).map_err(|e| io_err("cannot write the swap journal", e))?;
            journaled = true;
            fsync_dir(&self.swap_dir())?;
            crash_point("swap-journal")?;
            if let Err(e) = rename_retry(dir, &old) {
                remove_file_ok(&journal)?;
                return Err(io_err("cannot swap the tree in", e));
            }
            displaced = true;
            fsync_dir(&self.root)?;
            fsync_dir(&self.swap_dir())?;
            crash_point("swap-displaced")?;
            if let Err(e) = rename_retry(&stage, dir) {
                rename_retry(&old, dir).map_err(|e2| {
                    io_err(
                        &format!(
                            "cannot swap the tree in, and cannot put the old tree back from '{}'",
                            old.display()
                        ),
                        e2,
                    )
                })?; // the journal stays until it is back
                fsync_dir(&self.root)?;
                fsync_dir(&self.swap_dir())?;
                remove_file_ok(&journal)?;
                return Err(io_err("cannot swap the tree in", e));
            }
            placed = true;
            fsync_dir(&self.root)?;
            fsync_dir(&self.staging_dir())?;
            crash_point("swap-placed")?;
            remove_file_ok(&journal)?;
            fsync_dir(&self.swap_dir())?;
            remove_tree(&old)?;
            Ok(())
        })();
        // A flush or a rename that failed before the new tree was in place leaves the bucket as it was.
        let crashed = r.as_ref().is_err_and(is_crash);
        let mut r = r;
        if r.is_err() && !crashed && journaled && !placed {
            if displaced && lstat_opt(dir)?.is_none() {
                rename_retry(&self.old_of(name), dir)
                    .map_err(|e| io_err("cannot put the old tree back", e))?;
            }
            remove_file_ok(&self.journal_of(name))?;
        }
        if !crashed {
            match (remove_tree(&stage), r.as_ref().is_ok()) {
                (Err(c), true) => r = Err(c),
                (Err(c), false) => {
                    let p = r.unwrap_err();
                    r = Err(plain(
                        p.code,
                        format!(
                            "{}; and the staged tree could not be removed: {}",
                            p.message(),
                            c.message()
                        ),
                    ));
                }
                _ => {}
            }
        }
        r
    }

    /// Remove a file, or (with `recursive`) a directory and everything in it; empty parents go too.
    pub fn remove_path(&self, name: &str, segs: &[String], recursive: bool) -> Result<()> {
        self.store.with_lock(|| {
            self.recover_locked(name)?;
            self.remove_locked(name, segs, recursive)
        })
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

/// Rename, retrying briefly where Windows refuses while a reader has a file open (the same on every rename of a
/// swap, rollback included; `EPERM`, `EBUSY` and `EACCES` of Node are `PermissionDenied` and a sharing violation here).
fn rename_retry(from: &Path, to: &Path) -> io::Result<()> {
    let mut i = 0;
    loop {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) => {
                let busy = matches!(e.kind(), io::ErrorKind::PermissionDenied)
                    || matches!(e.raw_os_error(), Some(16) | Some(32));
                if !(cfg!(windows) && busy && i < 20) {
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

/// Keep a server on `bucket:<name>[/prefix]` current. Every `poll` the bucket directory is compared with what was
/// last read (size, mtime, ctime and inode of every entry; links are not followed): the poll only `lstat`s, so its
/// cost is proportional to the number of entries, never to their size. On a change `reload` runs (it reads only the
/// files whose stamp changed, see [`BucketReadCache`]), so a request made after a put sees the new files within that
/// interval. A reload that fails (a symbolic link planted in the bucket, the bucket removed, a file gone mid-read) is
/// reported once through `on_error` and the last good copy stays; it is tried again on the next change and after
/// `retry`. Runs until `stop` is set. The first look reloads too: the server read the bucket before this stamp was
/// taken, and a change in between must not be missed (`reload` keeps the tree it has when nothing differs). Port of
/// `followBucket` in src/bucket-follow.ts.
pub fn follow_bucket(
    store: &Store,
    name: &str,
    stop: &AtomicBool,
    poll: Duration,
    retry: Duration,
    reload: &mut dyn FnMut() -> Result<()>,
    on_error: &mut dyn FnMut(&SitefileError),
) {
    let dir = Buckets::open(store).root.join(name);
    let mut last: Option<String> = None;
    let mut last_error = String::new();
    let mut failed_at: Option<Instant> = None;
    while !stop.load(Ordering::SeqCst) {
        let now = stamp_of_dir(&dir);
        let again = failed_at.is_some_and(|t| t.elapsed() >= retry);
        if last.as_ref() != Some(&now) || again {
            last = Some(now);
            match reload() {
                Ok(()) => {
                    last_error.clear();
                    failed_at = None;
                }
                Err(e) => {
                    failed_at = Some(Instant::now());
                    let text = format!("error[{}]: {}", e.code, e.message());
                    if text != last_error {
                        on_error(&e);
                    }
                    last_error = text;
                }
            }
        }
        let mut waited = Duration::ZERO;
        while waited < poll && !stop.load(Ordering::SeqCst) {
            let step = Duration::from_millis(10).min(poll);
            std::thread::sleep(step);
            waited += step;
        }
    }
}

/// What a poll compares: the path, type, size, mtime, ctime and inode of every entry (links are not
/// followed), and the directory itself; nothing is left out, `.git` included.
fn stamp_of_dir(dir: &Path) -> String {
    fn one(p: &Path, out: &mut String) -> Option<bool> {
        let m = crate::platform::lstat(p).ok()?;
        out.push_str(&format!(
            "{}\0{}:{}\n",
            p.display(),
            m.mode() & 0o170000,
            stamp_of(&m)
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
