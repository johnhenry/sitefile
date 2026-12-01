import { createReadStream, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sourceDateEpoch } from '../archive-writers.js';
import { BUCKET_NAME_MAX, Buckets, checkBucketName, checkBucketPath, DEFAULT_LOAD_MAX_BYTES, DEFAULT_PUT_MAX_BYTES, splitBucketRef } from '../bucket.js';
import { SitefileError } from '../errors.js';
import { exportFile } from '../exporter.js';
import { parseLabels } from '../oci.js';
import { parseLocalRef } from '../ref.js';
import { LocalContext } from '../resources/local.js';
import { isRunning, ServerRegistry } from '../servers.js';
import { shortId, Store } from '../store.js';
import { Tree, type FileNode } from '../tree.js';
import { validateImageTags } from './build-image.js';
import { humanSize, relativeTime, requireArgs, str, strs, table, usage, type Command } from './common.js';

const octal = (mode: number): string => mode.toString(8);

async function open(): Promise<{ store: Store; buckets: Buckets }> {
  const store = await Store.open();
  return { store, buckets: Buckets.open(store) };
}

/** `--max-bytes`: a whole number of bytes, at least 1. */
function maxBytesOf(v: Record<string, unknown>): number {
  const raw = str(v['max-bytes'] as string | undefined);
  if (raw === undefined) return DEFAULT_PUT_MAX_BYTES;
  if (!/^[0-9]{1,15}$/.test(raw) || Number(raw) < 1) usage(`--max-bytes expects a number of bytes (at least 1), got '${raw}'`);
  return Number(raw);
}

/** `--max-bytes` for a bucket read into memory (`snapshot`, `restore`): a whole number of bytes, at least 1. */
function loadLimitOf(v: Record<string, unknown>): number {
  const raw = str(v['max-bytes'] as string | undefined);
  if (raw === undefined) return DEFAULT_LOAD_MAX_BYTES;
  if (!/^[0-9]{1,15}$/.test(raw) || Number(raw) < 1) usage(`--max-bytes expects a number of bytes (at least 1), got '${raw}'`);
  return Number(raw);
}

/** A path with a hidden segment: a name starting with a dot, but `.well-known` (what `serve` hides from a folder or a bucket). */
const isHiddenPath = (p: string): boolean => p.split('/').some((s) => s.startsWith('.') && s !== '.well-known' && s !== '');

const create: Command = {
  name: 'bucket create',
  summary: 'create an empty bucket',
  usage: 'bucket create <name>',
  description: `Create an empty bucket: a named, mutable tree of files in the store ($SITEFILE_HOME/buckets/<name>/, plain files).\nA name is lowercase letters, digits, '.', '_' and '-' between them, at most ${BUCKET_NAME_MAX} characters.`,
  flags: [],
  options: {},
  async run(_v, pos) {
    requireArgs(pos, 1, 1, 'a bucket name');
    const { buckets } = await open();
    const name = checkBucketName(pos[0] as string);
    await buckets.create(name);
    process.stdout.write(`Created bucket ${name}\n`);
    return 0;
  },
};

const ls: Command = {
  name: 'bucket ls',
  summary: 'list buckets, or the files of one',
  usage: 'bucket ls [<name>[/prefix]] [--json] [-q]',
  description:
    'Without an argument, list the buckets (NAME FILES SIZE CREATED). With <name>[/prefix], list the files under that\ndirectory (or the one file), as MODE SIZE PATH, paths relative to the bucket. A prefix is a path of whole names.',
  flags: ['--json         machine-readable output', '-q, --quiet    only the names (buckets) or paths (files)'],
  options: { json: { type: 'boolean' }, quiet: { type: 'boolean', short: 'q' } },
  async run(v, pos) {
    requireArgs(pos, 0, 1, 'a bucket name, or name/prefix');
    const { buckets } = await open();
    if (pos.length === 0) {
      const list = await buckets.list();
      if (v.json) process.stdout.write(JSON.stringify(list, null, 2) + '\n');
      else if (v.quiet) for (const b of list) process.stdout.write(`${b.name}\n`);
      else process.stdout.write(table([['NAME', 'FILES', 'SIZE', 'CREATED'], ...list.map((b) => [b.name, b.problem === undefined ? String(b.files) : '-', b.problem === undefined ? humanSize(b.size) : '-', relativeTime(b.created)])]));
      // A bucket that cannot be read says why and what to do; the others are listed all the same.
      if (!v.json) for (const b of list) if (b.problem !== undefined) process.stderr.write(`warning: ${b.problem}\n`);
      return 0;
    }
    const { name, segs } = splitBucketRef(pos[0] as string);
    const files = await buckets.listFiles(name, segs);
    if (v.json) process.stdout.write(JSON.stringify(files.map((f) => ({ path: f.path, mode: octal(f.mode), size: f.size })), null, 2) + '\n');
    else if (v.quiet) for (const f of files) process.stdout.write(`${f.path}\n`);
    else for (const f of files) process.stdout.write(`${octal(f.mode)}  ${String(f.size).padStart(8)}  ${f.path}\n`);
    return 0;
  },
};

const rm: Command = {
  name: 'bucket rm',
  summary: 'remove a bucket, a file or a directory of one',
  usage: 'bucket rm [-f] [-r] <name>[/path]',
  description:
    'With a bare <name>, remove the bucket: it must be empty and not served by a running server, or pass -f (the files are\ngone for good; a server keeps serving its last copy until it is restarted, and then cannot start). With <name>/<path>,\nremove that file, or with -r that directory and everything in it. Links inside a bucket are removed, never followed.',
  flags: ['-f, --force       remove a bucket that has files or is served', '-r, --recursive   remove a directory and everything in it'],
  options: { force: { type: 'boolean', short: 'f' }, recursive: { type: 'boolean', short: 'r' } },
  async run(v, pos) {
    requireArgs(pos, 1, 1, 'a bucket name, or name/path');
    const { store, buckets } = await open();
    const ref = pos[0] as string;
    const { name, segs, slash } = splitBucketRef(ref);
    if (slash) {
      if (segs.length === 0) usage("expected name/path; to remove the bucket itself, write its name without a '/'");
      await buckets.removePath(name, segs, !!v.recursive);
      process.stdout.write(`Removed ${name}/${segs.join('/')}\n`);
      return 0;
    }
    if (v.recursive) usage('-r is for a directory inside a bucket (name/path); a bucket with files needs -f');
    const isLink = (await buckets.kindOf(name)) === 'link'; // a link planted where the bucket should be: rm removes the link only
    if (!isLink) await buckets.realDir(name);
    const reg = await ServerRegistry.open(store);
    const serving: Array<{ name: string; id: string }> = [];
    for (const s of await reg.all()) {
      if (s.source.kind === 'bucket' && s.source.name === name && (await isRunning(s))) serving.push({ name: s.name, id: s.id });
    }
    if (serving.length > 0 && !v.force) {
      throw new SitefileError(
        'E_SERVER',
        `bucket '${name}' is served by ${serving.map((s) => `${s.name} (${s.id})`).join(', ')}; stop ${serving.length === 1 ? 'it' : 'them'} first ("sitefile server rm ${serving[0]!.name}"), or use -f to remove the bucket anyway`,
      );
    }
    const files = isLink ? 0 : v.force ? await buckets.stats(name).then((s) => s.files, () => 0) : (await buckets.stats(name)).files;
    if (files > 0 && !v.force) throw new SitefileError('E_CONFLICT', `bucket '${name}' holds ${files} file${files === 1 ? '' : 's'}; use -f to remove it and them`);
    // Said before the removal: if a late step fails after the bucket is gone, the person has been told what happens to the servers.
    for (const s of serving) process.stderr.write(`warning: ${s.name} (${s.id}) serves bucket '${name}': it keeps its last copy, and cannot be restarted until the bucket exists again\n`);
    await buckets.remove(name);
    process.stdout.write(isLink ? `Removed bucket ${name} (a link; what it pointed at was not touched)\n` : `Removed bucket ${name} (${files} file${files === 1 ? '' : 's'})\n`);
    return 0;
  },
};

const put: Command = {
  name: 'bucket put',
  summary: 'put a file, or a directory of files, into a bucket',
  usage: 'bucket put [--max-bytes n] <name>/<path> [<file|->]  |  bucket put [--overwrite] [--batch] <name>[/prefix] <dir>',
  description:
    'Write <file> (or stdin, also written "-") to <path> in the bucket. The file is written to a temporary name and\nrenamed into place, so a reader sees the old file or the new one, never half of it; an existing file is replaced.\nWith a directory, every file in it is put under <prefix> (default: the root of the bucket); a file that would\nreplace different content needs --overwrite. By default each file is written on its own; with --batch the\nresulting tree is built beside the bucket and swapped in with one rename, so a reader sees all of the change or\nnone of it. Paths: no "..", no absolute or backslash paths, no names Windows cannot hold, and no two names that\ndiffer only in case.',
  flags: [
    `--max-bytes <n>   most bytes a file or a directory may hold (default ${DEFAULT_PUT_MAX_BYTES}); stdin is cut off there`,
    '--overwrite       a directory put may replace files that hold different content',
    '--batch           a directory put becomes visible all at once (see above)',
  ],
  options: { 'max-bytes': { type: 'string' }, overwrite: { type: 'boolean' }, batch: { type: 'boolean' } },
  async run(v, pos) {
    requireArgs(pos, 1, 2, '<name>/<path> and a file (or - for stdin)');
    const { buckets } = await open();
    const ref = pos[0] as string;
    const { name, segs } = splitBucketRef(ref);
    const src = pos[1] ?? '-';
    const maxBytes = maxBytesOf(v);
    const st = src === '-' ? undefined : await fs.stat(src).catch(() => undefined);
    if (src !== '-' && st === undefined) throw new SitefileError('E_NOT_FOUND', `'${src}' does not exist`);
    if (st?.isDirectory()) {
      const ctx = await LocalContext.open(src, { sitefileignore: false });
      const { tree } = await ctx.readTree('', 'bucket put');
      let total = 0;
      const writes: Array<readonly [string, FileNode]> = [];
      for (const [p, node] of tree.entries()) {
        total += node.bytes.byteLength;
        if (total > maxBytes) throw new SitefileError('E_TOO_LARGE', `'${src}' holds more than the limit of ${maxBytes} bytes (--max-bytes raises it)`);
        const full = '/' + checkBucketPath([...segs, ...p.slice(1).split('/')].join('/')).join('/');
        writes.push([full, node]);
      }
      await buckets.recover(name);
      await buckets.realDir(name);
      const r = await buckets.apply(name, { writes, deleteOthers: false }, { overwrite: !!v.overwrite, batch: !!v.batch });
      process.stdout.write(`Put ${r.written} file${r.written === 1 ? '' : 's'} into ${ref.replace(/\/+$/, '')} (${r.unchanged} unchanged)\n`);
      return 0;
    }
    if (v.overwrite || v.batch) usage('--overwrite and --batch are for putting a directory');
    if (segs.length === 0 || ref.endsWith('/')) usage(`expected <name>/<path> of a file, got '${ref}'`);
    if (st !== undefined && !st.isFile()) throw new SitefileError('E_UNSUPPORTED_FILE', `'${src}' is not a regular file or directory`);
    if (st !== undefined && st.size > maxBytes) throw new SitefileError('E_TOO_LARGE', `'${src}' is larger than the limit of ${maxBytes} bytes (--max-bytes raises it)`);
    const source = st === undefined ? process.stdin : createReadStream(src);
    const { result, size } = await buckets.putFile(name, segs, source, st?.mode ?? 0o644, maxBytes);
    const verb = result === 'created' ? 'Put' : result === 'replaced' ? 'Replaced' : 'Unchanged';
    process.stdout.write(`${verb} ${name}/${segs.join('/')} (${size} byte${size === 1 ? '' : 's'})\n`);
    return 0;
  },
};

const get: Command = {
  name: 'bucket get',
  summary: 'write a file of a bucket to stdout or a file',
  usage: 'bucket get <name>/<path> [-o <file>] [--force]',
  description: 'Write the file to stdout, or with -o to <file> (an existing file needs --force). A symbolic link, or a file with more\nthan one hard link, is refused: a bucket never reads through them.',
  flags: ['-o, --out <file>   write here instead of stdout', '--force            replace an existing -o file'],
  options: { out: { type: 'string', short: 'o' }, force: { type: 'boolean' } },
  async run(v, pos) {
    requireArgs(pos, 1, 1, '<name>/<path>');
    const { buckets } = await open();
    const ref = pos[0] as string;
    const { name, segs } = splitBucketRef(ref);
    if (segs.length === 0 || ref.endsWith('/')) usage(`expected <name>/<path> of a file, got '${ref}'`);
    const f = await buckets.get(name, segs);
    const out = str(v.out);
    if (out === undefined) {
      process.stdout.write(f.bytes);
      return 0;
    }
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'sitefile-bucket-'));
    try {
      await exportFile(f.bytes, out, { contextDir: scratch, ...(v.force ? { force: true } : {}) });
    } finally {
      await fs.rm(scratch, { recursive: true, force: true });
    }
    return 0;
  },
};

const snapshot: Command = {
  name: 'bucket snapshot',
  summary: 'write an image from a bucket\'s current files',
  usage: 'bucket snapshot <name> -t <name[:tag]>... [--include-hidden] [--max-bytes n] [--label key=value] [--oci-root path] [--platform os/arch]',
  description:
    'Store an image of the files the bucket holds now and tag it: the same image `build -t` makes from a Sitefile that\ncopies those files (same files, same root, platform and labels, so the same image ID). This is how a version of a\nbucket is made; the bucket itself keeps no history. Hidden files (a name starting with a dot, but .well-known) are\nleft out, and the command says how many: an image serves every file it holds and a bucket does not serve those, so a\n.env or .git put in a bucket by mistake does not become public. --include-hidden puts them in, with a warning.',
  flags: ['-t, --tag <name[:tag]>   tag the image (repeatable; at least one)', '--include-hidden          also put hidden files in the image (default: left out)', '--max-bytes <n>          most bytes the bucket may hold (default 2147483648)', '--label <key=value>      add an OCI image config label (repeatable)', '--oci-root <path>        directory inside the image layer (default /srv/www)', '--platform <os/arch>     image platform (default linux/amd64)'],
  options: { tag: { type: 'string', short: 't', multiple: true }, label: { type: 'string', multiple: true }, 'oci-root': { type: 'string' }, platform: { type: 'string' }, 'include-hidden': { type: 'boolean' }, 'max-bytes': { type: 'string' } },
  async run(v, pos) {
    requireArgs(pos, 1, 1, 'a bucket name');
    const name = checkBucketName(pos[0] as string);
    const tags = strs(v.tag);
    if (tags.length === 0) usage('snapshot requires -t <name[:tag]>');
    validateImageTags(tags);
    const labels = parseLabels(strs(v.label));
    const { store, buckets } = await open();
    const maxBytes = loadLimitOf(v);
    await buckets.recover(name);
    let tree = await store.withLock(() => buckets.loadTree(name, [], { maxBytes, locked: true })); // one consistent view: writers hold the lock
    const hidden = tree.entries().map(([p]) => p).filter(isHiddenPath);
    const list = (): string => hidden.slice(0, 3).join(', ') + (hidden.length > 3 ? `, … (${hidden.length} in all)` : '');
    if (hidden.length > 0 && v['include-hidden']) {
      process.stderr.write(`warning: the snapshot holds ${hidden.length === 1 ? 'a hidden file' : 'hidden files'} (${list()}); a bucket does not serve hidden files, but an image does\n`);
    } else if (hidden.length > 0) {
      process.stderr.write(`warning: left out ${hidden.length} hidden ${hidden.length === 1 ? 'file' : 'files'} (${list()}); --include-hidden puts ${hidden.length === 1 ? 'it' : 'them'} in the image, which serves every file it holds\n`);
      const drop = new Set(hidden);
      tree = Tree.fromFiles(tree.entries().filter(([p]) => !drop.has(p)));
    }
    const { id } = await store.addImage(tree, {
      root: str(v['oci-root']),
      platform: str(v.platform),
      epoch: sourceDateEpoch(),
      title: name,
      ...(strs(v.label).length > 0 ? { labels } : {}),
    });
    for (const t of tags) {
      const key = await store.tag(id, parseLocalRef(t));
      process.stdout.write(`Tagged ${key} ${shortId(id)} (${tree.size} file${tree.size === 1 ? '' : 's'})\n`);
    }
    return 0;
  },
};

const restore: Command = {
  name: 'bucket restore',
  summary: 'write an image\'s files into a bucket',
  usage: 'bucket restore <ref|id> <name> [--overwrite] [--delete] [--batch] [--max-bytes n]',
  description:
    'Write the files of an image of the store into the bucket (created when it does not exist). A file that would\nreplace different content stops the restore before anything is written, unless --overwrite. With --delete the files\nthe image does not have are removed too, so the bucket then holds exactly the image. With --batch the change is\nbuilt beside the bucket and swapped in with one rename, so a reader sees all of it or none.',
  flags: ['--overwrite   replace files that hold different content', '--delete      remove files the image does not have', '--batch       make the change visible all at once', '--max-bytes <n>   most bytes the image may hold (default 2147483648)'],
  options: { overwrite: { type: 'boolean' }, delete: { type: 'boolean' }, batch: { type: 'boolean' }, 'max-bytes': { type: 'string' } },
  async run(v, pos) {
    requireArgs(pos, 2, 2, 'an image reference and a bucket name');
    const name = checkBucketName(pos[1] as string);
    const { store, buckets } = await open();
    const id = await store.resolve(pos[0] as string);
    const tree = await store.loadTree(id);
    const limit = loadLimitOf(v);
    const total = tree.entries().reduce((n, [, f]) => n + f.bytes.byteLength, 0);
    if (total > limit) throw new SitefileError('E_TOO_LARGE', `the image holds ${total} bytes, more than the limit of ${limit} (--max-bytes raises it)`);
    const writes: Array<readonly [string, FileNode]> = [];
    for (const [p, node] of tree.entries()) writes.push(['/' + checkBucketPath(p.slice(1)).join('/'), node]);
    await buckets.recover(name);
    try {
      await buckets.realDir(name);
    } catch (e) {
      if (!(e instanceof SitefileError) || e.code !== 'E_NOT_FOUND') throw e;
      await buckets.create(name);
      process.stdout.write(`Created bucket ${name}\n`);
    }
    const r = await buckets.apply(name, { writes, deleteOthers: !!v.delete }, { overwrite: !!v.overwrite, batch: !!v.batch });
    process.stdout.write(`Restored ${shortId(id)} into ${name}: ${r.written} written, ${r.unchanged} unchanged, ${r.removed} removed\n`);
    return 0;
  },
};

export const bucketSubcommands: ReadonlyMap<string, Command> = new Map([
  ['create', create],
  ['ls', ls],
  ['list', ls],
  ['rm', rm],
  ['put', put],
  ['get', get],
  ['snapshot', snapshot],
  ['restore', restore],
]);
