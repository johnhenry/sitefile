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
 *   $SITEFILE_HOME/buckets/.staging/        a `--batch` tree being built, swapped in with one rename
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

async function lstatOrUndefined(p: string): Promise<Stats | undefined> {
  try {
    return await fs.lstat(p);
  } catch (e) {
    if (code(e) === 'ENOENT' || code(e) === 'ENOTDIR') return undefined;
    throw e;
  }
}

const symlinkError = (what: string): SitefileError =>
  new SitefileError('E_PATH_ESCAPE', `${what} is a symbolic link; a bucket never follows symbolic links`);
const hardlinkError = (what: string, n: number): SitefileError =>
  new SitefileError('E_HARDLINK', `${what} has ${n} hard links and may alias a file outside the bucket; a bucket never reads such a file`);
const specialError = (what: string): SitefileError =>
  new SitefileError('E_UNSUPPORTED_FILE', `${what} is not a regular file or directory (sockets, fifos and devices are not supported)`);

/** The bytes and mode of a regular file with one link, opened without following a symbolic link. */
async function readRegular(file: string, st: Stats, what: string): Promise<{ bytes: Uint8Array; mode: number }> {
  if (st.isSymbolicLink()) throw symlinkError(what);
  if (!st.isFile()) throw specialError(what);
  if (st.nlink > 1) throw hardlinkError(what, st.nlink);
  let fh;
  try {
    fh = await fs.open(file, C.O_RDONLY | (C.O_NOFOLLOW ?? 0));
  } catch (e) {
    if (code(e) === 'ELOOP') throw symlinkError(what);
    throw e;
  }
  try {
    const now = await fh.stat();
    // The path must still be the file we looked at (a swap between the check and the open is refused).
    if (!now.isFile() || now.nlink > 1 || (process.platform !== 'win32' && (now.ino !== st.ino || now.dev !== st.dev))) {
      throw new SitefileError('E_PATH_ESCAPE', `${what} changed while it was being read`);
    }
    return { bytes: new Uint8Array(await fh.readFile()), mode: modeOf(now) };
  } finally {
    await fh.close();
  }
}

const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export interface BucketEntry {
  readonly path: string; // '/a/b.txt'
  readonly size: number;
  readonly mode: number;
  readonly bytes?: Uint8Array;
}

/**
 * Every file under `dir` (a real directory), as bucket-relative paths. Symbolic links, hard-linked files and
 * special files are errors, two names that differ only in Unicode normalization are `E_PATH_COLLISION`.
 * `bytes` also reads the files.
 */
export async function scanDirectory(dir: string, label: string, relBase: readonly string[], bytes: boolean): Promise<BucketEntry[]> {
  const out: BucketEntry[] = [];
  const walk = async (real: string, rel: string[]): Promise<void> => {
    const names = (await fs.readdir(real)).sort(byName);
    const seen = new Set<string>();
    for (const raw of names) {
      const name = nfc(raw);
      const childRel = [...rel, name];
      const shown = `${label}${shownPath([...relBase, ...childRel])}`;
      if (seen.has(name)) throw new SitefileError('E_PATH_COLLISION', `'${shown}' names more than one file in the bucket: their names differ only in Unicode normalization (NFC/NFD); rename one`);
      seen.add(name);
      const child = path.join(real, raw);
      const st = await fs.lstat(child);
      if (st.isSymbolicLink()) throw symlinkError(`'${shown}'`);
      if (st.isDirectory()) await walk(child, childRel);
      else if (st.isFile()) {
        if (st.nlink > 1) throw hardlinkError(`'${shown}'`, st.nlink);
        if (bytes) {
          const f = await readRegular(child, st, `'${shown}'`);
          out.push({ path: shownPath(childRel), size: f.bytes.byteLength, mode: f.mode, bytes: f.bytes });
        } else out.push({ path: shownPath(childRel), size: st.size, mode: modeOf(st) });
      } else throw specialError(`'${shown}'`);
    }
  };
  await walk(dir, []);
  return out;
}

// ------------------------------------------------------------ buckets

export interface BucketSummary {
  readonly name: string;
  readonly created: string;
  readonly files: number;
  readonly size: number;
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
  private async scratch(dir: string): Promise<string> {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    return path.join(dir, randomBytes(8).toString('hex'));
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
  async resolveDirectory(name: string, segs: readonly string[]): Promise<string> {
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
      await this.sweepScratch();
      if ((await lstatOrUndefined(this.dirOf(name))) !== undefined) throw new SitefileError('E_CONFLICT', `bucket '${name}' already exists`);
      await fs.mkdir(path.join(this.root, '.meta'), { recursive: true, mode: 0o700 });
      await fs.mkdir(this.dirOf(name), { mode: 0o755 });
      const tmp = await this.scratch(this.tmpDir);
      await fs.writeFile(tmp, JSON.stringify({ created: new Date().toISOString() }) + '\n', { mode: 0o600 });
      await fs.rename(tmp, this.metaFile(name));
    });
  }

  /** Delete the scratch files an interrupted write left (older than an hour). The caller holds the lock. */
  private async sweepScratch(): Promise<void> {
    for (const d of [this.tmpDir, this.stagingDir]) {
      for (const n of await fs.readdir(d).catch(() => [] as string[])) {
        const st = await lstatOrUndefined(path.join(d, n));
        if (st && Date.now() - st.mtimeMs > 3_600_000) await fs.rm(path.join(d, n), { recursive: true, force: true });
      }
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
    const entries = await scanDirectory(await this.realDir(name), `bucket:${name}`, [], false);
    return { files: entries.length, size: entries.reduce((n, e) => n + e.size, 0) };
  }

  async list(): Promise<BucketSummary[]> {
    const out: BucketSummary[] = [];
    for (const n of (await fs.readdir(this.root).catch(() => [] as string[])).sort(byName)) {
      if (n.startsWith('.') || !NAME_RE.test(n) || n.length > BUCKET_NAME_MAX) continue;
      const st = await lstatOrUndefined(path.join(this.root, n));
      if (!st?.isDirectory()) continue;
      const { files, size } = await this.stats(n);
      out.push({ name: n, created: await this.createdOf(n), files, size });
    }
    return out;
  }

  /** Remove a bucket. The caller has already refused what should be refused (files, running servers). */
  async remove(name: string): Promise<void> {
    await this.store.withLock(async () => {
      const dir = await this.realDir(name);
      const gone = await this.scratch(this.tmpDir);
      await fs.rename(dir, gone); // out of sight at once, then deleted
      await fs.rm(this.metaFile(name), { force: true });
      await fs.rm(gone, { recursive: true, force: true });
    });
  }

  // -------------------------------------------------------- reading

  /** The files under `prefix` (a directory, or a single file), without their contents. */
  async listFiles(name: string, prefix: readonly string[]): Promise<BucketEntry[]> {
    const dir = await this.realDir(name);
    if (prefix.length === 0) return scanDirectory(dir, `bucket:${name}`, [], false);
    const parent = await this.resolveDirectory(name, prefix.slice(0, -1));
    const last = prefix[prefix.length - 1] as string;
    const hit = (await fs.readdir(parent)).find((e) => nfc(e) === last);
    const shown = `'${bucketPathOf(name, prefix)}'`;
    if (hit === undefined) throw new SitefileError('E_NOT_FOUND', `no such path in bucket '${name}': ${shownPath(prefix)}`);
    const st = await fs.lstat(path.join(parent, hit));
    if (st.isSymbolicLink()) throw symlinkError(shown);
    if (st.isFile()) {
      if (st.nlink > 1) throw hardlinkError(shown, st.nlink);
      return [{ path: shownPath(prefix), size: st.size, mode: modeOf(st) }];
    }
    if (!st.isDirectory()) throw specialError(shown);
    return (await scanDirectory(path.join(parent, hit), `bucket:${name}`, prefix, false)).map((e) => ({ ...e, path: shownPath(prefix) + e.path }));
  }

  /** One file's bytes, with the sandbox rules of every read. */
  async get(name: string, segs: readonly string[]): Promise<{ bytes: Uint8Array; mode: number }> {
    const shown = `'${bucketPathOf(name, segs)}'`;
    const parent = await this.resolveDirectory(name, segs.slice(0, -1));
    const last = segs[segs.length - 1] as string;
    const hit = (await fs.readdir(parent)).find((e) => nfc(e) === last);
    if (hit === undefined) throw new SitefileError('E_NOT_FOUND', `no such file in bucket '${name}': ${shownPath(segs)}`);
    const file = path.join(parent, hit);
    const st = await fs.lstat(file);
    if (st.isDirectory()) throw new SitefileError('E_UNSUPPORTED_FILE', `${shown} is a directory, not a file`);
    return readRegular(file, st, shown);
  }

  /**
   * The tree of a bucket (or of a directory `prefix` of it, re-rooted): every file, hidden ones too, read through
   * the sandbox. The origin of its files is `bucket:<name>`.
   */
  async loadTree(name: string, prefix: readonly string[] = []): Promise<Tree> {
    const dir = await this.resolveDirectory(name, prefix);
    const entries = await scanDirectory(dir, `bucket:${name}`, prefix, true);
    return Tree.empty.withFiles(entries.map((e) => [e.path, makeFile(e.bytes as Uint8Array, `bucket:${name}`, e.mode)] as const), 'error');
  }

  // -------------------------------------------------------- writing

  /**
   * Put one file. `source` yields its bytes (stdin, a file); it is staged in `.tmp` first (so a failed or
   * oversized transfer changes nothing) and renamed into place under the lock.
   */
  async putFile(name: string, segs: readonly string[], source: AsyncIterable<Uint8Array>, mode: number, maxBytes: number): Promise<{ result: PutResult; size: number }> {
    this.dirOf(name);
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
      const result = await this.store.withLock(() => this.place(name, segs, tmp, digest, size, mode & 0o111 ? 0o755 : 0o644));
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
   * resulting tree is built beside the bucket and swapped in with one rename, so a reader sees all of the
   * change or none of it (for the instant between the two renames the directory does not exist). Nothing is
   * written when `overwrite` is false and a file would change.
   */
  async apply(name: string, change: BucketChange, o: { overwrite: boolean; batch: boolean }): Promise<BucketChangeResult> {
    return this.store.withLock(async () => {
      await this.sweepScratch();
      const dir = await this.realDir(name);
      const current = Tree.empty.withFiles(
        (await scanDirectory(dir, `bucket:${name}`, [], true)).map((e) => [e.path, makeFile(e.bytes as Uint8Array, `bucket:${name}`, e.mode)] as const),
        'error',
      );
      const changing: Array<readonly [string, FileNode]> = [];
      let unchanged = 0;
      for (const [p, node] of change.writes) {
        const have = current.get(p);
        if (have !== undefined && have.digest === node.digest && have.mode === node.mode) unchanged++;
        else if (have !== undefined && !o.overwrite) {
          throw new SitefileError('E_CONFLICT', `'${p}' in bucket '${name}' already holds different content; use --overwrite to replace it`);
        } else changing.push([p, node]);
      }
      // Path conflicts (a file where a directory is, names that differ only in case) fail before anything is written.
      const next = current.withFiles(changing, 'overwrite');
      const kept = new Set(change.writes.map(([p]) => p));
      const removes = change.deleteOthers ? current.entries().map(([p]) => p).filter((p) => !kept.has(p)) : [];
      if (o.batch) await this.swapIn(name, dir, next, removes);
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

  /** Build `next` (minus `removes`) in `.staging` and swap it for the bucket directory. The caller holds the lock. */
  private async swapIn(name: string, dir: string, next: Tree, removes: readonly string[]): Promise<void> {
    const stage = await this.scratch(this.stagingDir);
    await fs.mkdir(stage, { mode: 0o755 });
    try {
      const drop = new Set(removes);
      for (const [p, node] of next.entries()) {
        if (drop.has(p)) continue;
        const file = path.join(stage, ...p.slice(1).split('/'));
        await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o755 });
        await fs.writeFile(file, node.bytes, { mode: node.mode });
        await fs.chmod(file, node.mode);
      }
      const old = await this.scratch(this.tmpDir);
      await renameRetry(dir, old);
      try {
        await renameRetry(stage, dir);
      } catch (e) {
        await fs.rename(old, dir); // put the old tree back
        throw e;
      }
      await fs.rm(old, { recursive: true, force: true });
    } finally {
      await fs.rm(stage, { recursive: true, force: true });
    }
  }

  /** Remove a file, or (with `recursive`) a directory and everything in it; empty parents go too. */
  async removePath(name: string, segs: readonly string[], recursive: boolean): Promise<void> {
    await this.store.withLock(() => this.removeLocked(name, segs, recursive));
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

/** Rename, retrying briefly where Windows refuses while a reader has a file open. */
async function renameRetry(from: string, to: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      return await fs.rename(from, to);
    } catch (e) {
      if (i >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(code(e) ?? '')) throw e;
      await new Promise((r) => setTimeout(r, 25 + Math.random() * 25));
    }
  }
}
