// A build context the host supplies as files in memory (paths with bytes and modes), for the build core
// (`../build-core.ts`): a browser page, a service worker or an edge function has no folder to read. It reads the way
// `./local.ts` reads a folder, with the same messages: `.git` and the `.sitefileignore` rules are skipped in directory
// reads, modes are 0644 or 0755 (any executable bit), and names are NFC. There are no symbolic or hard links to
// follow: the host resolved them when it listed the files.
import { SitefileError, type SourceSpan } from '../errors.js';
import { sha256 } from '../digest.js';
import { nfc, normalizeLocal, posixBasename } from '../paths.js';
import { Tree, makeFile, type FileNode } from '../tree.js';
import { IgnoreRules, SITEFILEIGNORE as SITEFILEIGNORE_NAME } from './ignore.js';
import type { FileResource, TreeResource } from './resource.js';

/** One context file: its bytes (a string is UTF-8) and its mode (any executable bit makes it 0755; default 0644). */
export interface ContextFile {
  readonly bytes: Uint8Array | string;
  readonly mode?: number;
}

/**
 * The files of a build context: context-relative POSIX paths (`index.html`, `css/site.css`; a leading `./` or `/` is
 * allowed) to their bytes, or to {@link ContextFile}s. A plain object, a `Map`, or any iterable of pairs.
 */
export type ContextFiles =
  | Readonly<Record<string, Uint8Array | string | ContextFile>>
  | Iterable<readonly [string, Uint8Array | string | ContextFile]>;

function display(rel: string): string {
  return rel === '' ? '.' : './' + rel;
}

const enc = new TextEncoder();

/** The order a directory walk visits paths in: segment by segment, each directory's names sorted. */
function walkOrder(a: string, b: string): number {
  const x = a.split('/');
  const y = b.split('/');
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
  return x.length - y.length;
}

/** The build context as files in memory (a `ContextReader` of `../stages.ts`, as `./local.ts` is). */
export class MemoryContext {
  private constructor(
    private readonly files: ReadonlyMap<string, { readonly bytes: Uint8Array; readonly mode: number }>,
    private readonly dirs: ReadonlySet<string>,
    private readonly ignore: readonly string[],
    private readonly rules: IgnoreRules,
  ) {}

  /**
   * The context of `files`. A path that escapes the context (`../x`) or is not a path is E_PATH_ESCAPE / E_PATH; two
   * paths that are one after normalization (NFC, `./`, repeated slashes), or a path that is both a file and a
   * directory, are E_PATH_COLLISION. `ignore`: context-relative paths skipped in directory reads (default `.git`);
   * `sitefileignore: false` reads a `.sitefileignore` as any file instead of applying its rules (an image's files).
   */
  static from(files: ContextFiles, options: { readonly ignore?: readonly string[]; readonly sitefileignore?: boolean } = {}): MemoryContext {
    const pairs: Iterable<readonly [string, Uint8Array | string | ContextFile]> =
      Symbol.iterator in Object(files) && !(files instanceof Uint8Array) ? (files as Iterable<readonly [string, Uint8Array | string | ContextFile]>) : Object.entries(files as Record<string, Uint8Array | string | ContextFile>);
    const out = new Map<string, { bytes: Uint8Array; mode: number }>();
    for (const [raw, value] of pairs) {
      if (typeof raw !== 'string') throw new SitefileError('E_PATH', 'a build context path must be a string');
      const rel = normalizeLocal(raw.replace(/^\/+/, '')).path;
      if (rel === '') throw new SitefileError('E_PATH', `'${raw}' names the context itself, not a file`);
      const file: ContextFile = typeof value === 'string' || value instanceof Uint8Array ? { bytes: value } : value;
      if (file === null || typeof file !== 'object' || !(typeof file.bytes === 'string' || file.bytes instanceof Uint8Array)) {
        throw new SitefileError('E_TYPE', `build context file '${raw}': expected bytes (a Uint8Array or a string)`);
      }
      if (out.has(rel)) throw new SitefileError('E_PATH_COLLISION', `'${display(rel)}' names more than one file in the build context: their names differ only in Unicode normalization (NFC/NFD) or in './' and slashes; rename one`);
      const bytes = typeof file.bytes === 'string' ? enc.encode(file.bytes) : file.bytes;
      out.set(rel, { bytes, mode: (file.mode ?? 0o644) & 0o111 ? 0o755 : 0o644 });
    }
    const dirs = new Set<string>();
    for (const rel of out.keys()) {
      for (let i = rel.indexOf('/'); i !== -1; i = rel.indexOf('/', i + 1)) dirs.add(rel.slice(0, i));
    }
    for (const d of dirs) if (out.has(d)) throw new SitefileError('E_PATH_COLLISION', `'${display(d)}' is both a file and a directory in the build context`);
    const ignore = (options.ignore ?? ['.git']).map((p) => normalizeLocal(nfc(p).replace(/^\/+/, '')).path).filter((p) => p !== '');
    let rules = IgnoreRules.empty;
    if (dirs.has(SITEFILEIGNORE_NAME)) throw new SitefileError('E_UNSUPPORTED_FILE', `'${SITEFILEIGNORE_NAME}' is not a regular file`);
    const ignoreFile = out.get(SITEFILEIGNORE_NAME);
    // As LocalContext reads it (`readFile(…, 'utf8')`): a byte order mark is kept, so it is part of the first rule.
    if (ignoreFile && options.sitefileignore !== false) rules = IgnoreRules.parse(nfc(new TextDecoder('utf-8', { ignoreBOM: true }).decode(ignoreFile.bytes)));
    return new MemoryContext(out, dirs, ignore, rules);
  }

  /** How many files the context holds. */
  get size(): number {
    return this.files.size;
  }

  private kind(rel: string): 'file' | 'directory' | undefined {
    if (rel === '' || this.dirs.has(rel)) return 'directory';
    return this.files.has(rel) ? 'file' : undefined;
  }

  private found(rel: string, span?: SourceSpan): 'file' | 'directory' {
    const k = this.kind(rel);
    if (!k) throw new SitefileError('E_NOT_FOUND', `'${display(rel)}' does not exist in the build context`, span);
    return k;
  }

  async stat(rel: string, span?: SourceSpan): Promise<'file' | 'directory'> {
    return this.found(rel, span);
  }

  async readFile(rel: string, span?: SourceSpan): Promise<FileResource> {
    if (this.found(rel, span) !== 'file') throw new SitefileError('E_UNSUPPORTED_FILE', `'${display(rel)}' is a directory, not a file`, span);
    const f = this.files.get(rel)!;
    return { kind: 'file', bytes: f.bytes, mode: f.mode, basename: posixBasename(rel), provenance: { uri: './' + rel, digest: sha256(f.bytes) } };
  }

  private isIgnored(rel: string): boolean {
    return this.ignore.some((ig) => rel === ig || rel.startsWith(ig + '/'));
  }

  /** `exclude` (COPY --exclude) skips paths relative to `rel`, like `.sitefileignore` rules (an excluded directory's files with it). */
  async readTree(rel: string, origin: string, span?: SourceSpan, exclude?: IgnoreRules): Promise<TreeResource> {
    if (this.found(rel, span) !== 'directory') throw new SitefileError('E_UNSUPPORTED_FILE', `'${display(rel)}' is a file, not a directory`, span);
    const prefix = rel === '' ? '' : rel + '/';
    const files: Array<[string, FileNode]> = [];
    // A directory walk skips a directory and everything in it, so a file is read only when none of the
    // directories between `rel` and it is skipped (and it is not skipped itself).
    const skipped = (ctx: string, inTree: string, dir: boolean): boolean => this.isIgnored(ctx) || this.rules.ignores(ctx, dir) || !!exclude?.ignores(inTree, dir);
    const paths = [...this.files.keys()].filter((p) => p.startsWith(prefix)).sort(walkOrder);
    for (const ctx of paths) {
      const inTree = ctx.slice(prefix.length);
      let skip = false;
      for (let i = inTree.indexOf('/'); i !== -1 && !skip; i = inTree.indexOf('/', i + 1)) skip = skipped(prefix + inTree.slice(0, i), inTree.slice(0, i), true);
      if (skip || skipped(ctx, inTree, false)) continue;
      const f = this.files.get(ctx)!;
      files.push(['/' + inTree, makeFile(f.bytes, origin, f.mode)]);
    }
    // With the instruction's span: two names that differ only in case fail at the line that read the directory.
    const tree = Tree.empty.withFiles(files, 'error', span);
    return { kind: 'tree', tree, provenance: { uri: rel === '' ? './' : './' + rel, digest: tree.digest() } };
  }
}
