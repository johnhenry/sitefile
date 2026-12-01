import { createHash, randomBytes } from 'node:crypto';
import { constants as C, promises as fs, type Stats } from 'node:fs';
import path from 'node:path';
import { sha256 } from './digest.js';
import { SitefileError } from './errors.js';
import { foldCase, nfc } from './paths.js';
import { windowsProblem } from './portable.js';
import type { Store } from './store.js';
import { makeFile, Tree, type FileNode } from './tree.js';

/**
 * Buckets: named, mutable file trees owned by the store (docs/CLI.md, "Buckets"). Twin: rust/src/bucket.rs.
 *
 *   $SITEFILE_HOME/buckets/<name>/          the files, plain (what `serve bucket:<name>` serves)
 *   $SITEFILE_HOME/buckets/.meta/<name>.json  {"created": "<iso>"}, beside the tree and never in it
 *   $SITEFILE_HOME/buckets/.tmp/            files being written (renamed into place when whole)
 *   $SITEFILE_HOME/buckets/.staging/        a `--batch` tree being built, swapped in with two renames
 *   $SITEFILE_HOME/buckets/.swap/           the journal and the displaced tree of a swap in progress (never swept)
 *
 * Every change holds the store lock. A file is written to `.tmp` and renamed into place, so a reader sees
 * the old file or the new one, never half of it. Nothing here follows a symbolic link, and a file with
 * more than one hard link is never read: a bucket directory another program has planted links in is
 * refused, not read through.
 */

export const BUCKET_NAME_MAX = 63;
/** What `bucket put` accepts from stdin or a file unless `--max-bytes` says otherwise. */
export const DEFAULT_PUT_MAX_BYTES = 256 * 1024 * 1024;
/** A path segment's longest UTF-8 length, and a whole path's. */
const SEGMENT_MAX = 255;
const PATH_MAX = 1024;
const NAME_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;

const code = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | null)?.code;

// ------------------------------------------------------------ names and paths

/** Validate a bucket name (`E_USAGE`). The grammar is lowercase on purpose: two names never differ only in case. */
export function checkBucketName(name: string): string {
  if (name.length === 0 || name.length > BUCKET_NAME_MAX || !NAME_RE.test(name)) {
    throw new SitefileError(
      'E_USAGE',
      `invalid bucket name '${name}' (lowercase letters, digits, '.', '_' and '-' between them, at most ${BUCKET_NAME_MAX} characters)`,
    );
  }
  const why = windowsProblem(`/${name}`);
  if (why !== undefined) throw new SitefileError('E_USAGE', `invalid bucket name '${name}': ${why}`);
  return name;
}

/**
 * The segments of a path inside a bucket (`a/b/c.txt`), NFC. Refused: NUL, backslashes, `..` and `.`, a leading
 * `/` (absolute), empty segments, names Windows cannot hold, and over-long names. A single trailing `/` is
 * dropped (the caller decides whether a directory is fine).
 */
export function checkBucketPath(raw: string): string[] {
  const p = nfc(raw);
  if (p.includes('\0')) throw new SitefileError('E_PATH', 'bucket path contains a NUL byte');
  if (p.includes('\\')) throw new SitefileError('E_PATH', `bucket path '${p}' must not contain a backslash`);
  if (p.startsWith('/')) throw new SitefileError('E_PATH_ESCAPE', `bucket path '${p}' must be relative to the bucket (no leading '/')`);
  const body = p.endsWith('/') ? p.slice(0, -1) : p;
  if (body === '') return [];
  const segs = body.split('/');
  for (const s of segs) {
    if (s === '..') throw new SitefileError('E_PATH_ESCAPE', `bucket path '${p}' must not contain '..'`);
    if (s === '') throw new SitefileError('E_PATH', `bucket path '${p}' has an empty segment`);
    if (s === '.') throw new SitefileError('E_PATH', `bucket path '${p}' must not contain '.' segments`);
    if (Buffer.byteLength(s) > SEGMENT_MAX) throw new SitefileError('E_PATH', `bucket path '${p}' has a segment longer than ${SEGMENT_MAX} bytes`);
  }
  if (Buffer.byteLength(body) > PATH_MAX) throw new SitefileError('E_PATH', `bucket path '${p}' is longer than ${PATH_MAX} bytes`);
  const why = windowsProblem(`/${body}`);
  if (why !== undefined) throw new SitefileError('E_PATH_PORTABLE', `bucket path '${p}' cannot be extracted on Windows: ${why}`);
  return segs;
}

/** `name/path/inside` → its name and the segments of what follows the first `/` (none for a bare name). */
export function splitBucketRef(arg: string): { name: string; segs: string[]; slash: boolean } {
  const i = arg.indexOf('/');
  const name = checkBucketName(i === -1 ? arg : arg.slice(0, i));
  if (i === -1) return { name, segs: [], slash: false };
  return { name, segs: checkBucketPath(arg.slice(i + 1)), slash: true };
}

/** `bucket:<name>[/prefix]` as `serve` and the servers file write it, or undefined when `arg` is not one. */
export function parseBucketSource(arg: string): { name: string; prefix: string | undefined } | undefined {
  if (!arg.startsWith('bucket:')) return undefined;
  const { name, segs } = splitBucketRef(arg.slice(7));
  return { name, prefix: segs.length > 0 ? segs.join('/') : undefined };
}

export const bucketLabel = (name: string, prefix?: string): string => `bucket:${name}${prefix !== undefined ? `/${prefix}` : ''}`;

const shownPath = (segs: readonly string[]): string => `/${segs.join('/')}`;
const bucketPathOf = (name: string, segs: readonly string[]): string => `bucket:${name}${shownPath(segs)}`;


// ------------------------------------------------------------ the file system

const modeOf = (st: Stats): number => (st.mode & 0o111 ? 0o755 : 0o644);

/** What the tests may hook and count (never set in production). */
export const bucketHooks: {
  beforeRead?: (file: string) => void | Promise<void>;
  /** Called at each point of a swap; a test throws {@link SwapCrash} to stop the protocol there as a crash would (nothing is cleaned up). */
  crash?: (point: 'swap-journal' | 'swap-displaced' | 'swap-placed' | 'rm-cleaned' | 'rm-displaced') => void;
  /** Called before every flush with the path; a test throws to make that flush fail. */
  flush?: (path: string) => void;
  /** Where warnings go (default: standard error). */
  warn?: (message: string) => void;
} = {};

/** Thrown by a test's `bucketHooks.crash`: the swap stops where it is and leaves everything as a crash would. */
export class SwapCrash extends Error {}
export const bucketStats = { fileReads: 0 };

/** The most bytes `serve`, `snapshot` and `restore` hold in memory for a bucket unless `--max-bytes` says otherwise. */
export const DEFAULT_LOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024;

async function lstatOrUndefined(p: string): Promise<Stats | undefined> {
  try {
    return await fs.lstat(p);
  } catch (e) {
    if (code(e) === 'ENOENT' || code(e) === 'ENOTDIR') return undefined;
    throw e;
  }
}

/** A file that vanished or changed between being listed and being read: the whole read is tried again. */
export class BucketRace extends SitefileError {}

/** The sentence for a link planted in a bucket (`ls`, `serve`, `snapshot`, `put`, `restore` say the same). */
const linkSentence = (name: string, rel: string): string => `bucket '${name}' has a link at ${rel}: remove it with "sitefile bucket rm ${name}${rel}"`;
const symlinkError = (what: string): SitefileError =>
  new SitefileError('E_PATH_ESCAPE', `${what} is a symbolic link; a bucket never follows symbolic links`);
const hardlinkError = (what: string, n: number): SitefileError =>
  new SitefileError('E_HARDLINK', `${what} has ${n} hard links and may alias a file outside the bucket; a bucket never reads such a file`);
const specialError = (what: string): SitefileError =>
  new SitefileError('E_UNSUPPORTED_FILE', `${what} is not a regular file or directory (sockets, fifos and devices are not supported)`);

/**
 * The bytes and mode of a regular file with one link. It is opened without following a symbolic link and without
 * blocking (a FIFO swapped in after `st` was taken must not hang the command, which may hold the store lock), and
 * the open file must still be the one `st` described. On Windows there is no `O_NOFOLLOW`, no FIFO in a directory
 * and no stable inode here: a reparse point swapped in is caught by the file-type and link-count checks only.
 */
export async function readRegular(file: string, st: Stats, what: string): Promise<{ bytes: Uint8Array; mode: number }> {
  if (st.isSymbolicLink()) throw symlinkError(what);
  if (!st.isFile()) throw specialError(what);
  if (st.nlink > 1) throw hardlinkError(what, st.nlink);
  let fh;
  try {
    fh = await fs.open(file, C.O_RDONLY | (C.O_NOFOLLOW ?? 0) | (C.O_NONBLOCK ?? 0));
  } catch (e) {
    if (code(e) === 'ELOOP') throw symlinkError(what);
    if (code(e) === 'ENOENT') throw new BucketRace('E_NOT_FOUND', `${what} vanished while it was being read`);
    throw e;
  }
  try {
    const now = await fh.stat();
    // The path must still be the file we looked at (a swap between the check and the open is refused).
    if (!now.isFile() || now.nlink > 1 || (process.platform !== 'win32' && (now.ino !== st.ino || now.dev !== st.dev))) {
      throw new BucketRace('E_PATH_ESCAPE', `${what} changed while it was being read`);
    }
    if (process.platform === 'win32') {
      // No O_NOFOLLOW and no dev here: the handle must be the file the path names now (NTFS reports its 64-bit file
      // index as ino, exact with bigint) and the one that was listed (size and mtime).
      const [h, p] = [await fh.stat({ bigint: true }), await fs.lstat(file, { bigint: true })];
      if (!p.isFile() || h.ino !== p.ino || h.size !== p.size || h.mtimeNs !== p.mtimeNs || h.size !== BigInt(st.size) || now.mtimeMs !== st.mtimeMs) {
        throw new BucketRace('E_PATH_ESCAPE', `${what} changed while it was being read`);
      }
    }
    // At most the size that was listed, plus one byte to notice a file that grew: the size cap holds whatever happens
    // after the listing (a file that changed size is read again from a fresh listing, and counted there).
    const buf = Buffer.allocUnsafeSlow(st.size + 1);
    let n = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, n);
      if (bytesRead === 0) break;
      n += bytesRead;
      if (n === buf.length) break;
    }
    if (n !== st.size) throw new BucketRace('E_PATH_ESCAPE', `${what} changed while it was being read`);
    bucketStats.fileReads++;
    return { bytes: new Uint8Array(buf.buffer, buf.byteOffset, n), mode: modeOf(now) };
  } finally {
    await fh.close();
  }
}

const warned = new Set<string>();
/** A warning, once per message and process. */
function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  (bucketHooks.warn ?? ((m: string) => void process.stderr.write(`warning: ${m}\n`)))(message);
}

/** Whether `n` is a bucket name in full (grammar, length, reserved names): checked before any path is built from a name read off the disk. */
function isBucketName(n: string): boolean {
  try {
    checkBucketName(n);
    return true;
  } catch {
    return false;
  }
}

/** Every read of a bucket file goes through here: the hook (tests), then the one guarded open. */
async function readEntry(e: BucketEntry, what: string): Promise<{ bytes: Uint8Array; mode: number }> {
  await bucketHooks.beforeRead?.(e.file);
  return readRegular(e.file, e.st, what);
}

const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export interface BucketEntry {
  readonly path: string; // '/a/b.txt'
  readonly size: number;
  readonly mode: number;
  /** The file on disk and what was seen of it (a read checks it is still that file). */
  readonly file: string;
  readonly st: Stats;
  /** Size, mtime, ctime and inode: what says a file is the one read before. */
  readonly stamp: string;
}

const stampOf = (st: Stats): string => `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}`;

/** Files already read, by path: a reload reads only the files whose stamp changed and shares the others. */
export type BucketReadCache = Map<string, { stamp: string; node: FileNode }>;

/**
 * Every file under `dir` (a real directory) with `lstat` only, as bucket-relative paths: nothing is read, so the cost is
 * proportional to the number of entries. A file or directory that vanishes during the walk is skipped. Symbolic links
 * and hard-linked files are errors that say which link to remove, special files are `E_UNSUPPORTED_FILE`, and two names
 * that differ only in Unicode normalization are `E_PATH_COLLISION`. `o.dirs` receives every directory, empty ones too.
 */
export async function scanDirectory(dir: string, name: string, relBase: readonly string[], o: { dirs?: string[] } = {}): Promise<BucketEntry[]> {
  const out: BucketEntry[] = [];
  const root = await fs.lstat(dir);
  const walk = async (real: string, rel: string[]): Promise<void> => {
    let names: string[];
    try {
      names = (await fs.readdir(real)).sort(byName);
    } catch (e) {
      if (code(e) === 'ENOENT' && rel.length > 0) return; // removed while we walked
      throw e;
    }
    const seen = new Set<string>();
    for (const raw of names) {
      const n = nfc(raw);
      const childRel = [...rel, n];
      const full = shownPath([...relBase, ...childRel]);
      if (seen.has(n)) throw new SitefileError('E_PATH_COLLISION', `'bucket:${name}${full}' names more than one file in the bucket: their names differ only in Unicode normalization (NFC/NFD); rename one`);
      seen.add(n);
      const child = path.join(real, raw);
      const st = await lstatOrUndefined(child);
      if (st === undefined) continue;
      if (st.isSymbolicLink()) throw new SitefileError('E_PATH_ESCAPE', linkSentence(name, full));
      if (st.isDirectory()) {
        o.dirs?.push(shownPath(childRel));
        await walk(child, childRel);
      } else if (st.isFile()) {
        if (st.nlink > 1) throw new SitefileError('E_HARDLINK', linkSentence(name, full));
        out.push({ path: shownPath(childRel), size: st.size, mode: modeOf(st), file: child, st, stamp: stampOf(st) });
      } else throw specialError(`'bucket:${name}${full}'`);
    }
  };
  await walk(dir, []);
  // Entries that vanished are skipped, but not because the whole directory moved away (a `--batch` swap): the walk is
  // only good if the directory is still the one it started in.
  const after = await lstatOrUndefined(dir);
  if (after === undefined || after.ino !== root.ino || after.dev !== root.dev) throw new BucketRace('E_NOT_FOUND', `bucket '${name}' vanished while it was being read`);
  return out;
}

const foldPath = (p: string): string => p.split('/').map((s) => foldCase(nfc(s))).join('/');

// ------------------------------------------------------------ buckets

export interface BucketSummary {
  readonly name: string;
  readonly created: string;
  readonly files: number;
  readonly size: number;
  /** Set when the bucket cannot be read (a link planted in it): the sentence that says what to do. */
  readonly problem?: string;
}

export type PutResult = 'created' | 'replaced' | 'unchanged';

/** What a bulk change does to a bucket (`put` of a directory, `restore`). */
export interface BucketChange {
  readonly writes: ReadonlyArray<readonly [string, FileNode]>;
  /** Remove the files that are not among `writes`, after the writes (`restore --delete`). */
  readonly deleteOthers: boolean;
}

export interface BucketChangeResult {
  readonly written: number;
  readonly unchanged: number;
  readonly removed: number;
}

const EMPTY = new Uint8Array(0);

/** What a swap's staging directory is called: the journal may name nothing else. */
const STAGE_TOKEN = /^[a-f0-9]{16,64}$/;

/** A staged tree belongs to a bucket by its name: `.staging/<bucket>.<token>`. */
const stageName = (name: string, token: string): string => `${name}.${token}`;

/**
 * Flush a file or a directory to disk. A failed flush is an error (EIO, ENOSPC, EMFILE, EACCES ...): the swap that
 * needs it stops before its first rename. The one thing tolerated, identically in the Rust port, is a directory that
 * cannot be opened or flushed because the file system or the platform has no such thing (EINVAL, ENOTSUP, EISDIR,
 * EBADF, EPERM: Windows, some network file systems): there the rename is as durable as the file system makes it, and
 * recovery does not depend on the journal (docs/CLI.md, "Buckets"). A file is never excused.
 */
const DIR_CANNOT_FLUSH = ['EINVAL', 'ENOTSUP', 'EISDIR', 'EBADF', 'EPERM'];
async function fsyncPath(p: string, dir = false): Promise<void> {
  bucketHooks.flush?.(p);
  let fh;
  try {
    // FlushFileBuffers needs write access to the handle: a file is opened for it on Windows (a directory cannot be opened there).
    fh = await fs.open(p, process.platform === 'win32' && !dir ? 'r+' : 'r');
  } catch (e) {
    if (dir && DIR_CANNOT_FLUSH.includes(code(e) ?? '')) return;
    throw e;
  }
  try {
    await fh.sync();
  } catch (e) {
    if (!(dir && DIR_CANNOT_FLUSH.includes(code(e) ?? ''))) throw e;
  } finally {
    await fh.close();
  }
}
const fsyncDir = (p: string): Promise<void> => fsyncPath(p, true);

/** Flush every file and directory under `dir`, then `dir`. */
async function fsyncTree(dir: string): Promise<void> {
  for (const e of await fs.readdir(dir, { withFileTypes: true })) if (e.isDirectory()) await fsyncTree(path.join(dir, e.name));
  await fsyncDir(dir);
}

/** Write a staged file, flush it, and only then give it its final mode (a read-only file cannot be flushed on Windows). */
async function writeStaged(file: string, bytes: Uint8Array, mode: number): Promise<void> {
  await fs.writeFile(file, bytes, { mode: 0o600 });
  await fsyncPath(file);
  await fs.chmod(file, mode);
}

export class Buckets {
  readonly root: string;
  private constructor(readonly store: Store) {
    this.root = path.join(store.home, 'buckets');
  }

  static open(store: Store): Buckets {
    return new Buckets(store);
  }

  private dirOf(name: string): string {
    return path.join(this.root, checkBucketName(name));
  }
  private metaFile(name: string): string {
    return path.join(this.root, '.meta', `${name}.json`);
  }
  private get tmpDir(): string {
    return path.join(this.root, '.tmp');
  }
  private get stagingDir(): string {
    return path.join(this.root, '.staging');
  }
  /** `.swap/<name>.json` is the journal of a `--batch` swap, `.swap/<name>.old` the displaced tree: the sweep never touches either. */
  private get swapDir(): string {
    return path.join(this.root, '.swap');
  }
  private journalOf(name: string): string {
    return path.join(this.swapDir, `${name}.json`);
  }
  private oldOf(name: string): string {
    return path.join(this.swapDir, `${name}.old`);
  }
  private async scratch(dir: string): Promise<string> {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    return path.join(dir, randomBytes(8).toString('hex'));
  }

  // -------------------------------------------------------- an interrupted swap

  /**
   * A `--batch` swap is: build the new tree in `.staging/<bucket>.<token>`, journal `.swap/<name>.json` = `{"token": "<hex>"}`
   * (data only: every path is derived from the bucket name and a token matching /^[a-f0-9]{16,64}$/, never read from
   * the journal), rename the bucket to `.swap/<name>.old`, rename the staged tree to the bucket, remove the journal,
   * remove `.old`. Durability, in this order: every staged file and directory is fsynced; the journal is written to a
   * temporary file, fsynced, renamed, and `.swap` is fsynced, all BEFORE the first bucket rename (else power loss could
   * keep that rename and lose the journal); after each rename that matters the directories it changed are fsynced (the
   * bucket's parent and `.swap` after the first, the parent and `.staging` after the second, `.swap` after the
   * journal's removal). Windows cannot fsync a directory: files are flushed (FlushFileBuffers) and NTFS journals its
   * own metadata, but the order of two renames across a power loss is not guaranteed there; recovery below does not
   * depend on the journal for that reason.
   *
   * Recovery runs under the lock before anything else touches the bucket, and decides from the directory state
   * (J journal, D bucket directory, O `.swap/<name>.old`, S the staged tree `.staging/<name>.<token>`):
   *
   *   J  D  O  S   action
   *   -  -  -  .   nothing (no such bucket)
   *   -  y  -  .   nothing
   *   -  y  y  .   keep O: a leftover of a finished swap; only the next successful swap of this bucket, or
   *                `bucket rm`, removes it, never create or a sweep
   *   -  -  y  .   put O back as D (power loss kept the first rename and lost the journal)
   *   y  y  -  .   the swap never began or was rolled back: remove S and J
   *   y  y  y  .   the swap finished: remove O, S and J
   *   y  -  y  .   the new tree was never placed: put O back as D, remove S and J (rolled back, not finished)
   *   y  -  -  y   O is gone and D is not there: the complete staged tree becomes D, J is removed
   *   y  -  -  -   nothing left to restore: remove J
   *
   * `bucket rm` runs the other way round: it recovers, then removes O, J and every S of the bucket and fsyncs `.swap`
   * and `.staging`, failing loudly if it cannot, and only then renames D away, so a crash inside it leaves D (or
   * nothing), never an O that the next command would put back: a removed bucket cannot come back with old contents.
   * No removal of an O, J or S is ever ignored.
   *
   * A journal that is unreadable, empty, garbage or not UTF-8 names no token: the state is decided from D, O and J's
   * existence alone. Running recovery again changes nothing.
   */
  private async needsRecovery(name: string): Promise<boolean> {
    if ((await lstatOrUndefined(this.journalOf(name))) !== undefined) return true;
    return (await lstatOrUndefined(this.oldOf(name))) !== undefined && (await lstatOrUndefined(this.dirOf(name))) === undefined;
  }

  /** Recover for a writer: under the lock, before it works on the bucket. */
  async recover(name: string): Promise<void> {
    if (!(await this.needsRecovery(name))) return;
    await this.store.withLock(() => this.recoverLocked(name));
  }

  /**
   * Recover for a reader: an intact bucket (its directory is there) is served as it is, leftovers and all, so a read
   * never writes (the store may be read-only). Only a bucket whose directory is missing is recovered, which needs
   * the lock (it also waits for a swap in progress); if that is impossible the read fails and says why.
   */
  private async recoverForRead(name: string): Promise<void> {
    if (!(await this.needsRecovery(name))) return;
    if ((await lstatOrUndefined(this.dirOf(name))) !== undefined) return;
    try {
      await this.store.withLock(() => this.recoverLocked(name));
    } catch (e) {
      if (e instanceof SitefileError && e.code === 'E_STORE') {
        throw new SitefileError('E_STORE', `bucket '${name}' needs the recovery of an interrupted swap, which needs the store lock: ${e.message}`, undefined, { cause: e });
      }
      throw e;
    }
  }

  /** {@link recover} for a caller that holds the lock. */
  async recoverLocked(name: string): Promise<void> {
    const journal = this.journalOf(name);
    const dir = this.dirOf(name);
    const old = this.oldOf(name);
    let hasJournal = false;
    let token: string | undefined;
    try {
      const bytes = await fs.readFile(journal);
      hasJournal = true;
      try {
        const t = (JSON.parse(new TextDecoder('utf-8').decode(bytes)) as { token?: unknown } | null)?.token;
        if (typeof t === 'string' && STAGE_TOKEN.test(t)) token = t;
      } catch {
        /* unreadable, empty, garbage or not UTF-8: no token */
      }
    } catch (e) {
      if (code(e) === 'ENOENT') hasJournal = false;
      else hasJournal = (await lstatOrUndefined(journal)) !== undefined;
    }
    const stage = token === undefined ? undefined : path.join(this.stagingDir, stageName(name, token));
    const hasDir = (await lstatOrUndefined(dir)) !== undefined;
    const hasOld = (await lstatOrUndefined(old)) !== undefined;
    if (!hasDir && hasOld) {
      await renameRetry(old, dir);
      await fsyncDir(this.root);
      await fsyncDir(this.swapDir);
    } else if (!hasDir && hasJournal && stage !== undefined && (await lstatOrUndefined(stage)) !== undefined) {
      await renameRetry(stage, dir);
      await fsyncDir(this.root);
      await fsyncDir(this.stagingDir);
    }
    if (hasJournal) {
      if (hasDir && hasOld) await fs.rm(old, { recursive: true, force: true });
      if (stage !== undefined) await fs.rm(stage, { recursive: true, force: true });
      await fs.rm(journal, { force: true });
      await fsyncDir(this.swapDir);
    }
  }

  /** A swap of this bucket has begun and not ended (a reader that finds the bucket missing waits for it). */
  private async swapPending(name: string): Promise<boolean> {
    return (await lstatOrUndefined(this.journalOf(name))) !== undefined;
  }

  /**
   * Run a read of the bucket. A `--batch` swap in progress (or interrupted) is waited for or recovered first, and a
   * read that is cut by a swap (the bucket's directory is another one now, or missing during the swap) is repeated,
   * bounded: a reader sees the old tree or the new one, whatever kind of read it is.
   */
  private async reading<T>(name: string, fn: () => Promise<T>): Promise<T> {
    for (let i = 0; ; i++) {
      await this.recoverForRead(name);
      const before = await lstatOrUndefined(this.dirOf(name));
      try {
        return await fn();
      } catch (e) {
        const missing = (e instanceof SitefileError && e.code === 'E_NOT_FOUND') || e instanceof BucketRace || code(e) === 'ENOENT' || code(e) === 'ENOTDIR';
        if (i < 8 && missing) {
          const after = await lstatOrUndefined(this.dirOf(name));
          const moved = before !== undefined && (after === undefined || after.ino !== before.ino || after.dev !== before.dev);
          if (moved || (await this.swapPending(name))) continue;
        }
        throw e;
      }
    }
  }

  /** What is at the bucket's name: a directory, a link (planted: `rm` may remove it), or nothing. */
  async kindOf(name: string): Promise<'dir' | 'link' | undefined> {
    const st = await lstatOrUndefined(this.dirOf(name));
    return st === undefined ? undefined : st.isSymbolicLink() ? 'link' : 'dir';
  }

  /** The bucket's directory when it exists as a real directory (never a symbolic link), else `E_NOT_FOUND`. */
  async realDir(name: string): Promise<string> {
    const dir = this.dirOf(name);
    const st = await lstatOrUndefined(dir);
    if (st === undefined) throw new SitefileError('E_NOT_FOUND', `no such bucket: ${name}`);
    if (st.isSymbolicLink()) throw symlinkError(`bucket '${name}'`);
    if (!st.isDirectory()) throw new SitefileError('E_STORE', `bucket '${name}' is not a directory`);
    return dir;
  }

  /**
   * The directory at `segs` below the bucket, each component checked with `lstat`: a symbolic link anywhere on
   * the way is refused. A component is found by its NFC spelling, as the readers do.
   */
  resolveDirectory(name: string, segs: readonly string[]): Promise<string> {
    return this.reading(name, () => this.resolveDir(name, segs));
  }

  private async resolveDir(name: string, segs: readonly string[]): Promise<string> {
    let cur = await this.realDir(name);
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i] as string;
      const hit = (await fs.readdir(cur)).find((e) => nfc(e) === seg);
      if (hit === undefined) throw new SitefileError('E_NOT_FOUND', `no such path in bucket '${name}': ${shownPath(segs.slice(0, i + 1))}`);
      const next = path.join(cur, hit);
      const st = await fs.lstat(next);
      if (st.isSymbolicLink()) throw symlinkError(`'${bucketPathOf(name, segs.slice(0, i + 1))}'`);
      if (!st.isDirectory()) throw new SitefileError('E_NOT_FOUND', `'${bucketPathOf(name, segs.slice(0, i + 1))}' is not a directory`);
      cur = next;
    }
    return cur;
  }

  // -------------------------------------------------------- create, list, remove

  async create(name: string): Promise<void> {
    this.dirOf(name);
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    await this.store.withLock(async () => {
      await this.recoverLocked(name);
      await this.sweepScratch();
      if ((await lstatOrUndefined(this.dirOf(name))) !== undefined) throw new SitefileError('E_CONFLICT', `bucket '${name}' already exists`);
      await fs.mkdir(path.join(this.root, '.meta'), { recursive: true, mode: 0o700 });
      await fs.mkdir(this.dirOf(name), { mode: 0o755 });
      const tmp = await this.scratch(this.tmpDir);
      await fs.writeFile(tmp, JSON.stringify({ created: new Date().toISOString() }) + '\n', { mode: 0o600 });
      await fs.rename(tmp, this.metaFile(name));
    });
  }

  /**
   * Delete the scratch files an interrupted write left (older than an hour). The caller holds the lock, and has
   * recovered the bucket it works on: only `.tmp` and `.staging` are swept, never `.swap`, where a swap in progress
   * keeps the tree it displaced.
   */
  private async sweepScratch(): Promise<void> {
    // Every journaled bucket is recovered first (a staged tree may be the only copy of one that is waiting to roll
    // forward), and whatever a journal still names is never swept, even when its bucket cannot be recovered now.
    const named = new Set<string>();
    for (const j of await fs.readdir(this.swapDir).catch(() => [] as string[])) {
      if (!j.endsWith('.json') || !isBucketName(j.slice(0, -5))) continue;
      const n = j.slice(0, -5);
      try {
        await this.recoverLocked(n);
      } catch {
        /* its journal and staged tree stay, and are protected below */
      }
      const token = await this.journalToken(n);
      if (token !== undefined) named.add(stageName(n, token));
    }
    for (const d of [this.tmpDir, this.stagingDir]) {
      for (const n of await fs.readdir(d).catch(() => [] as string[])) {
        if (d === this.stagingDir && named.has(n)) continue;
        const st = await lstatOrUndefined(path.join(d, n));
        if (!st || Date.now() - st.mtimeMs <= 3_600_000) continue;
        // Best effort, per entry: a leftover that cannot be removed (permissions, a busy file) is reported once and left,
        // it must not stop every writer of every bucket from then on.
        try {
          await fs.rm(path.join(d, n), { recursive: true, force: true });
        } catch (e) {
          warnOnce(`cannot remove the old scratch entry '${path.join(d, n)}': ${(e as Error).message}; it is left in place`);
        }
      }
    }
  }

  /** The token a journal names, if it names one: data, never a path. */
  private async journalToken(name: string): Promise<string | undefined> {
    try {
      const bytes = await fs.readFile(this.journalOf(name));
      const t = (JSON.parse(new TextDecoder('utf-8').decode(bytes)) as { token?: unknown } | null)?.token;
      return typeof t === 'string' && STAGE_TOKEN.test(t) ? t : undefined;
    } catch {
      return undefined;
    }
  }

  async createdOf(name: string): Promise<string> {
    try {
      const j = JSON.parse(await fs.readFile(this.metaFile(name), 'utf8')) as { created?: unknown };
      if (typeof j.created === 'string') return j.created;
    } catch {
      /* fall through */
    }
    return (await fs.stat(this.dirOf(name))).mtime.toISOString();
  }

  async stats(name: string): Promise<{ files: number; size: number }> {
    return this.reading(name, async () => {
      const entries = await scanDirectory(await this.realDir(name), name, []);
      return { files: entries.length, size: entries.reduce((n, e) => n + e.size, 0) };
    });
  }

  /** Every bucket; one that cannot be read (a link planted in it) carries a `problem` and the others are listed all the same. */
  async list(): Promise<BucketSummary[]> {
    const out: BucketSummary[] = [];
    const problem = (name: string, e: unknown): void => {
      out.push({ name, created: '', files: 0, size: 0, problem: e instanceof SitefileError ? e.message : (e as Error).message });
    };
    // A swap entry is recovered like a read would; one that cannot be (or whose name is no bucket name) is a problem of
    // its own, not of the listing.
    for (const j of await fs.readdir(this.swapDir).catch(() => [] as string[])) {
      const base = j.endsWith('.json') ? j.slice(0, -5) : j.endsWith('.old') ? j.slice(0, -4) : '';
      if (base === '') continue;
      if (!isBucketName(base)) {
        problem(j, new SitefileError('E_STORE', `the swap entry '${j.length > 80 ? `${j.slice(0, 77)}...` : j}' does not name a bucket: remove it by hand from ${this.swapDir}`));
        continue;
      }
      try {
        await this.recoverForRead(base);
      } catch (e) {
        problem(base, new SitefileError('E_STORE', `bucket '${base}' cannot be recovered from an interrupted swap: ${(e as Error).message}`));
      }
    }
    for (const n of (await fs.readdir(this.root).catch(() => [] as string[])).sort(byName)) {
      if (n.startsWith('.') || !isBucketName(n)) continue;
      if (out.some((x) => x.name === n)) continue;
      const st = await lstatOrUndefined(path.join(this.root, n));
      if (!st?.isDirectory()) continue;
      const created = await this.createdOf(n);
      try {
        const { files, size } = await this.stats(n);
        out.push({ name: n, created, files, size });
      } catch (e) {
        if (!(e instanceof SitefileError) || (e.code !== 'E_PATH_ESCAPE' && e.code !== 'E_HARDLINK')) throw e;
        out.push({ name: n, created, files: 0, size: 0, problem: e.message });
      }
    }
    return out.sort((a, b) => byName(a.name, b.name));
  }

  /** Remove a bucket. The caller has already refused what should be refused (files, running servers). */
  async remove(name: string): Promise<void> {
    await this.store.withLock(async () => {
      await this.recoverLocked(name);
      const dir = this.dirOf(name);
      const st = await lstatOrUndefined(dir);
      if (st === undefined) throw new SitefileError('E_NOT_FOUND', `no such bucket: ${name}`);
      // A directory, or a link planted where the bucket should be: the link itself is removed, never its target.
      if (!st.isSymbolicLink() && !st.isDirectory()) throw new SitefileError('E_STORE', `bucket '${name}' is not a directory`);
      // First everything that could bring the bucket back: its displaced tree, its journal and its staged trees,
      // durably. A crash from here on leaves the bucket (harmless) or nothing, never an `.old` to be put back.
      await fs.rm(this.oldOf(name), { recursive: true, force: true });
      await fs.rm(this.journalOf(name), { force: true });
      for (const n of await fs.readdir(this.stagingDir).catch(() => [] as string[])) {
        if (n.startsWith(`${name}.`) && STAGE_TOKEN.test(n.slice(name.length + 1))) await fs.rm(path.join(this.stagingDir, n), { recursive: true, force: true });
      }
      await fsyncDir(this.swapDir).catch(async (e: unknown) => {
        if ((await lstatOrUndefined(this.swapDir)) !== undefined) throw e;
      });
      bucketHooks.crash?.('rm-cleaned');
      let gone: string | undefined;
      if (st.isSymbolicLink()) {
        try {
          await fs.unlink(dir);
        } catch (e) {
          if (!['EPERM', 'EISDIR'].includes(code(e) ?? '')) throw e;
          await fs.rmdir(dir); // a directory link on Windows
        }
      } else {
        gone = await this.scratch(this.tmpDir);
        await fs.rename(dir, gone); // out of sight at once, then deleted
      }
      // From here the bucket is gone: what goes wrong now is a leftover, and the error says so.
      const left = (what: string, e: unknown): SitefileError =>
        new SitefileError('E_STORE', `bucket '${name}' IS removed, but ${what}: ${(e as Error).message}`, undefined, { cause: e });
      try {
        await fsyncDir(this.root);
        bucketHooks.crash?.('rm-displaced');
      } catch (e) {
        if (e instanceof SwapCrash) throw e;
        throw left('the removal may not be durable yet (the parent directory could not be flushed)', e);
      }
      try {
        await fs.rm(this.metaFile(name), { force: true });
      } catch (e) {
        throw left(`its metadata file '${this.metaFile(name)}' is left behind (delete it by hand)`, e);
      }
      if (gone !== undefined) {
        try {
          await fs.rm(gone, { recursive: true, force: true });
        } catch (e) {
          throw left(`its files are left in '${gone}' (delete that directory by hand; a later write sweeps it after an hour)`, e);
        }
      }
    });
  }

  // -------------------------------------------------------- reading

  /** The files under `prefix` (a directory, or a single file), without their contents. */
  listFiles(name: string, prefix: readonly string[]): Promise<BucketEntry[]> {
    return this.reading(name, async () => {
      const dir = await this.realDir(name);
      if (prefix.length === 0) return scanDirectory(dir, name, []);
      const parent = await this.resolveDir(name, prefix.slice(0, -1));
      const last = prefix[prefix.length - 1] as string;
      const hit = (await fs.readdir(parent)).find((e) => nfc(e) === last);
      const shown = `'${bucketPathOf(name, prefix)}'`;
      if (hit === undefined) throw new SitefileError('E_NOT_FOUND', `no such path in bucket '${name}': ${shownPath(prefix)}`);
      const file = path.join(parent, hit);
      const st = await fs.lstat(file);
      if (st.isSymbolicLink()) throw new SitefileError('E_PATH_ESCAPE', linkSentence(name, shownPath(prefix)));
      if (st.isFile()) {
        if (st.nlink > 1) throw new SitefileError('E_HARDLINK', linkSentence(name, shownPath(prefix)));
        return [{ path: shownPath(prefix), size: st.size, mode: modeOf(st), file, st, stamp: stampOf(st) }];
      }
      if (!st.isDirectory()) throw specialError(shown);
      return (await scanDirectory(file, name, prefix)).map((e) => ({ ...e, path: shownPath(prefix) + e.path }));
    });
  }

  /** One file's bytes, with the sandbox rules of every read. */
  get(name: string, segs: readonly string[]): Promise<{ bytes: Uint8Array; mode: number }> {
    return this.reading(name, async () => {
      const shown = `'${bucketPathOf(name, segs)}'`;
      const parent = await this.resolveDir(name, segs.slice(0, -1));
      const last = segs[segs.length - 1] as string;
      const hit = (await fs.readdir(parent)).find((e) => nfc(e) === last);
      if (hit === undefined) throw new SitefileError('E_NOT_FOUND', `no such file in bucket '${name}': ${shownPath(segs)}`);
      const file = path.join(parent, hit);
      const st = await fs.lstat(file);
      if (st.isDirectory()) throw new SitefileError('E_UNSUPPORTED_FILE', `${shown} is a directory, not a file`);
      return readRegular(file, st, shown);
    });
  }

  /**
   * The tree of a bucket (or of a directory `prefix` of it, re-rooted): every file, hidden ones too, read through
   * the sandbox. The origin of its files is `bucket:<name>`.
   *
   * Listing is by `lstat`; only files whose stamp (size, mtime, ctime, inode) differs from `o.cache` are read, and the
   * others are the very nodes of the last load, so a reload holds the changed files once, not the bucket twice. The
   * cache is replaced by the files of this load. More than `o.maxBytes` (default {@link DEFAULT_LOAD_MAX_BYTES}) is
   * `E_TOO_LARGE` before any byte is read. `o.locked`: the caller holds the store lock (no recovery is attempted).
   */
  async loadTree(name: string, prefix: readonly string[] = [], o: { cache?: BucketReadCache; maxBytes?: number; locked?: boolean } = {}): Promise<Tree> {
    const once = async (): Promise<Tree> => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await this.loadOnce(name, prefix, o);
        } catch (e) {
          if (e instanceof BucketRace && attempt < 5) continue; // a file changed under us: look again
          throw e;
        }
      }
    };
    return o.locked ? once() : this.reading(name, once);
  }

  private async loadOnce(name: string, prefix: readonly string[], o: { cache?: BucketReadCache; maxBytes?: number }): Promise<Tree> {
    const dir = await this.resolveDir(name, prefix);
    const entries = await scanDirectory(dir, name, prefix);
    const limit = o.maxBytes ?? DEFAULT_LOAD_MAX_BYTES;
    const total = entries.reduce((n, e) => n + e.size, 0);
    if (total > limit) throw new SitefileError('E_TOO_LARGE', `bucket:${name}${prefix.length > 0 ? `/${prefix.join('/')}` : ''} holds ${total} bytes, more than the limit of ${limit} (--max-bytes raises it)`);
    const origin = `bucket:${name}`;
    const next: BucketReadCache = new Map();
    for (const e of entries) {
      const cached = o.cache?.get(e.path);
      if (cached !== undefined && cached.stamp === e.stamp) {
        next.set(e.path, cached);
        continue;
      }
      const f = await readEntry(e, `'${origin}${shownPath([...prefix, ...e.path.slice(1).split('/')])}'`);
      next.set(e.path, { stamp: e.stamp, node: makeFile(f.bytes, origin, f.mode) });
    }
    const tree = Tree.empty.withFiles([...next].map(([p, v]) => [p, v.node] as const), 'error');
    if (o.cache) {
      o.cache.clear();
      for (const [p, v] of next) o.cache.set(p, v);
    }
    return tree;
  }

  // -------------------------------------------------------- writing

  /**
   * Put one file. `source` yields its bytes (stdin, a file); it is staged in `.tmp` first (so a failed or
   * oversized transfer changes nothing) and renamed into place under the lock.
   */
  async putFile(name: string, segs: readonly string[], source: AsyncIterable<Uint8Array>, mode: number, maxBytes: number): Promise<{ result: PutResult; size: number }> {
    this.dirOf(name);
    await this.recover(name);
    await this.realDir(name);
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    const tmp = await this.scratch(this.tmpDir);
    const hash = createHash('sha256');
    let size = 0;
    const fh = await fs.open(tmp, 'wx', 0o600);
    try {
      for await (const chunk of source) {
        size += chunk.byteLength;
        if (size > maxBytes) throw new SitefileError('E_TOO_LARGE', `the input is larger than the limit of ${maxBytes} bytes (--max-bytes raises it)`);
        hash.update(chunk);
        await fh.write(chunk);
      }
      await fh.close();
      await fs.chmod(tmp, mode & 0o111 ? 0o755 : 0o644);
      const digest = `sha256:${hash.digest('hex')}`;
      const result = await this.store.withLock(async () => {
        await this.recoverLocked(name);
        return this.place(name, segs, tmp, digest, size, mode & 0o111 ? 0o755 : 0o644);
      });
      return { result, size };
    } catch (e) {
      await fh.close().catch(() => undefined);
      throw e;
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }

  /** The directory that will hold `segs`' last segment, created as needed, every step checked. The caller holds the lock. */
  private async prepareParent(name: string, segs: readonly string[], create: boolean): Promise<string> {
    let cur = await this.realDir(name);
    for (let i = 0; i < segs.length - 1; i++) {
      const seg = segs[i] as string;
      const entries = await fs.readdir(cur);
      const hit = this.matchEntry(entries, seg, segs, i);
      if (hit === undefined) {
        if (!create) throw new SitefileError('E_NOT_FOUND', `no such path in bucket '${name}': ${shownPath(segs.slice(0, i + 1))}`);
        cur = path.join(cur, seg);
        await fs.mkdir(cur, { mode: 0o755 });
        continue;
      }
      const next = path.join(cur, hit);
      const st = await fs.lstat(next);
      if (st.isSymbolicLink()) throw symlinkError(`'${bucketPathOf(name, segs.slice(0, i + 1))}'`);
      if (!st.isDirectory()) throw new SitefileError('E_CONFLICT', `cannot write '${shownPath(segs)}': '${shownPath(segs.slice(0, i + 1))}' is a file`);
      cur = next;
    }
    return cur;
  }

  /** The on-disk name of `seg` among `entries` (the same NFC name), `undefined` when absent; a name that differs only in case is `E_PATH_COLLISION`. */
  private matchEntry(entries: readonly string[], seg: string, segs: readonly string[], i: number): string | undefined {
    const exact = entries.find((e) => nfc(e) === seg);
    if (exact !== undefined) return exact;
    const folded = foldCase(seg);
    const other = entries.find((e) => foldCase(nfc(e)) === folded);
    if (other !== undefined) {
      throw new SitefileError(
        'E_PATH_COLLISION',
        `'${shownPath(segs.slice(0, i + 1))}' differs only in case from '${shownPath([...segs.slice(0, i), nfc(other)])}'; case-insensitive file systems cannot hold both`,
      );
    }
    return undefined;
  }

  /** Move the staged file `tmp` to `segs`: the one rename that makes it visible. The caller holds the lock. */
  private async place(name: string, segs: readonly string[], tmp: string, digest: string, size: number, mode: number): Promise<PutResult> {
    const parent = await this.prepareParent(name, segs, true);
    const last = segs[segs.length - 1] as string;
    const hit = this.matchEntry(await fs.readdir(parent), last, segs, segs.length - 1);
    const dest = path.join(parent, hit ?? last);
    const st = hit === undefined ? undefined : await fs.lstat(dest);
    let result: PutResult = 'created';
    if (st !== undefined) {
      const shown = `'${bucketPathOf(name, segs)}'`;
      if (st.isSymbolicLink()) throw symlinkError(shown);
      if (st.isDirectory()) throw new SitefileError('E_CONFLICT', `cannot write '${shownPath(segs)}': it is a directory`);
      if (!st.isFile()) throw specialError(shown);
      result = 'replaced';
      if (st.size === size && modeOf(st) === mode && st.nlink === 1) {
        const have = await readRegular(dest, st, shown).catch(() => undefined);
        if (have !== undefined && sha256(have.bytes) === digest) return 'unchanged';
      }
    }
    await renameRetry(tmp, dest);
    return result;
  }

  /**
   * Apply a bulk change. By default each file is written atomically on its own; with `batch` the whole
   * resulting tree is built beside the bucket and swapped in (see {@link recover}), so a reader sees all of the
   * change or none of it. **Nothing is written** when a conflict is found, and every conflict is found first: a file
   * that would replace different content without `overwrite`, a file where a directory is (an empty one too), a name
   * that differs only in case from a file or an empty directory, a file where a directory has to be. Existing files
   * are listed by `lstat` and read only when a write names the same path, so the bucket is not held in memory.
   */
  async apply(name: string, change: BucketChange, o: { overwrite: boolean; batch: boolean }): Promise<BucketChangeResult> {
    return this.store.withLock(async () => {
      await this.recoverLocked(name);
      await this.sweepScratch();
      const dir = await this.realDir(name);
      const dirs: string[] = [];
      const entries = await scanDirectory(dir, name, [], { dirs });
      const existing = new Map(entries.map((e) => [e.path, e]));
      const changing: Array<readonly [string, FileNode]> = [];
      let unchanged = 0;
      for (const [p, node] of change.writes) {
        const have = existing.get(p);
        if (have === undefined) changing.push([p, node]);
        else {
          const same = have.size === node.bytes.byteLength && have.mode === node.mode && sha256((await readEntry(have, `'bucket:${name}${p}'`)).bytes) === node.digest;
          if (same) unchanged++;
          else if (!o.overwrite) throw new SitefileError('E_CONFLICT', `'${p}' in bucket '${name}' already holds different content; use --overwrite to replace it`);
          else changing.push([p, node]);
        }
      }
      // Directories count too: an empty one is no file, but a file cannot take its place, nor differ from it only in case.
      const dirAt = new Set(dirs);
      const dirFold = new Map(dirs.map((d) => [foldPath(d), d]));
      for (const [p] of changing) {
        if (dirAt.has(p)) throw new SitefileError('E_CONFLICT', `cannot write '${p}': it is a directory`);
        const segs = p.slice(1).split('/');
        for (let i = 0; i < segs.length; i++) {
          const q = `/${segs.slice(0, i + 1).join('/')}`;
          const other = dirFold.get(foldPath(q));
          if (other !== undefined && other !== q) throw new SitefileError('E_PATH_COLLISION', `'${q}' differs only in case from '${other}'; case-insensitive file systems cannot hold both`);
        }
      }
      // Path conflicts among files (a file where a directory is, names that differ only in case) too.
      Tree.empty.withFiles(entries.map((e) => [e.path, makeFile(EMPTY, `bucket:${name}`, e.mode)] as const), 'error').withFiles(changing, 'overwrite');
      const kept = new Set(change.writes.map(([p]) => p));
      const removes = change.deleteOthers ? entries.map((e) => e.path).filter((p) => !kept.has(p)) : [];
      if (o.batch) await this.swapIn(name, dir, entries, changing, removes);
      else {
        for (const [p, node] of changing) {
          const segs = checkBucketPath(p.slice(1));
          const tmp = await this.scratch(this.tmpDir);
          try {
            await fs.writeFile(tmp, node.bytes, { mode: 0o600 });
            await fs.chmod(tmp, node.mode);
            await this.place(name, segs, tmp, node.digest, node.bytes.byteLength, node.mode);
          } finally {
            await fs.rm(tmp, { force: true });
          }
        }
        for (const p of removes) await this.removeLocked(name, checkBucketPath(p.slice(1)), false);
      }
      return { written: changing.length, unchanged, removed: removes.length };
    });
  }

  /**
   * Build the new tree in `.staging` (unchanged files are copied from the bucket, changed ones written) and swap it
   * for the bucket directory: journal, displace, place, unjournal. The caller holds the lock. Empty directories are
   * not carried over (a tree has none).
   */
  private async swapIn(name: string, dir: string, entries: readonly BucketEntry[], changing: ReadonlyArray<readonly [string, FileNode]>, removes: readonly string[]): Promise<void> {
    const token = randomBytes(16).toString('hex'); // the operating system's random source
    await fs.mkdir(this.stagingDir, { recursive: true, mode: 0o700 });
    const stage = path.join(this.stagingDir, stageName(name, token));
    await fs.mkdir(stage, { mode: 0o755 });
    let crashed = false;
    let journaled = false;
    let displaced = false;
    let placed = false;
    try {
      const drop = new Set(removes);
      const replaced = new Set(changing.map(([p]) => p));
      const at = (p: string): string => path.join(stage, ...p.slice(1).split('/'));
      for (const e of entries) {
        if (drop.has(e.path) || replaced.has(e.path)) continue;
        // Unchanged files are copied through the one guarded read (no link followed, no FIFO opened, same file as listed).
        const f = await readEntry(e, `'bucket:${name}${e.path}'`);
        await fs.mkdir(path.dirname(at(e.path)), { recursive: true, mode: 0o755 });
        await writeStaged(at(e.path), f.bytes, e.mode);
      }
      for (const [p, node] of changing) {
        await fs.mkdir(path.dirname(at(p)), { recursive: true, mode: 0o755 });
        await writeStaged(at(p), node.bytes, node.mode);
      }
      await fsyncTree(stage);
      await fsyncDir(this.stagingDir);
      const old = this.oldOf(name);
      const journal = this.journalOf(name);
      await fs.mkdir(this.swapDir, { recursive: true, mode: 0o700 });
      // Recovery has run and the bucket directory is there, so a `.old` is the leftover of a finished swap: this
      // successful swap is what removes it (never create, never a sweep).
      await fs.rm(old, { recursive: true, force: true });
      const jt = await this.scratch(this.tmpDir);
      const jh = await fs.open(jt, 'wx', 0o600);
      try {
        await jh.writeFile(JSON.stringify({ token }) + '\n');
        await jh.sync();
      } finally {
        await jh.close();
      }
      await fs.rename(jt, journal);
      journaled = true;
      await fsyncDir(this.swapDir);
      bucketHooks.crash?.('swap-journal');
      try {
        await renameRetry(dir, old);
      } catch (e) {
        await fs.rm(journal, { force: true });
        throw e;
      }
      displaced = true;
      await fsyncDir(this.root);
      await fsyncDir(this.swapDir);
      bucketHooks.crash?.('swap-displaced');
      try {
        await renameRetry(stage, dir);
      } catch (e) {
        await renameRetry(old, dir); // put the old tree back (the journal stays until it is)
        await fsyncDir(this.root);
        await fsyncDir(this.swapDir);
        await fs.rm(journal, { force: true });
        throw e;
      }
      placed = true;
      await fsyncDir(this.root);
      await fsyncDir(this.stagingDir);
      bucketHooks.crash?.('swap-placed');
      await fs.rm(journal, { force: true });
      await fsyncDir(this.swapDir);
      await fs.rm(old, { recursive: true, force: true });
    } catch (e) {
      if (e instanceof SwapCrash) crashed = true;
      else if (journaled && !placed) {
        // A flush or a rename failed before the new tree was in place: leave the bucket as it was, journal and all gone.
        if (displaced && (await lstatOrUndefined(dir)) === undefined) await renameRetry(this.oldOf(name), dir);
        await fs.rm(this.journalOf(name), { force: true });
      }
      throw e;
    } finally {
      if (!crashed) await fs.rm(stage, { recursive: true, force: true });
    }
  }

  /** Remove a file, or (with `recursive`) a directory and everything in it; empty parents go too. */
  async removePath(name: string, segs: readonly string[], recursive: boolean): Promise<void> {
    await this.store.withLock(async () => {
      await this.recoverLocked(name);
      await this.removeLocked(name, segs, recursive);
    });
  }

  private async removeLocked(name: string, segs: readonly string[], recursive: boolean): Promise<void> {
    const parent = await this.prepareParent(name, segs, false);
    const last = segs[segs.length - 1] as string;
    const hit = (await fs.readdir(parent)).find((e) => nfc(e) === last);
    if (hit === undefined) throw new SitefileError('E_NOT_FOUND', `no such path in bucket '${name}': ${shownPath(segs)}`);
    const target = path.join(parent, hit);
    const st = await fs.lstat(target);
    if (st.isDirectory()) {
      if (!recursive) throw new SitefileError('E_USAGE', `'${bucketPathOf(name, segs)}' is a directory; use -r to remove it and everything in it`);
      await fs.rm(target, { recursive: true });
    } else await fs.unlink(target); // a file, or a link: the link itself, never what it points at
    // Directories that became empty are not kept (a tree has no empty directories).
    const root = await this.realDir(name);
    for (let cur = parent; cur !== root; cur = path.dirname(cur)) {
      if ((await fs.readdir(cur)).length > 0) break;
      await fs.rmdir(cur);
    }
  }
}

/** Rename, retrying briefly where Windows refuses while a reader has a file open (the same on every rename of a swap, rollback included). */
async function renameRetry(from: string, to: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      return await fs.rename(from, to);
    } catch (e) {
      if (i >= 20 || process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(code(e) ?? '')) throw e;
      await new Promise((r) => setTimeout(r, 25 + Math.random() * 25));
    }
  }
}
