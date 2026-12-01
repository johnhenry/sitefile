import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import fsSync from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { BucketRace, Buckets, SwapCrash, bucketHooks, bucketStats, checkBucketName, checkBucketPath, parseBucketSource, readRegular, type BucketReadCache } from '../src/bucket.js';
import { followBucket } from '../src/bucket-follow.js';
import { SitefileError } from '../src/errors.js';
import { loadServedTree } from '../src/servers.js';
import { Store } from '../src/store.js';
import { cliPath, repoRoot, tmpDir, type CliResult } from './helpers/cli.js';

/** Run the CLI with an isolated SITEFILE_HOME and optional stdin. */
function cli(home: string, args: string[], stdin?: string | Buffer, cwd = repoRoot, env: Record<string, string> = {}): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [cliPath, ...args], { cwd, env: { ...process.env, SITEFILE_HOME: home, ...env }, encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr });
    });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(stdin ?? '');
  });
}

const homes: string[] = [];
async function newHome(): Promise<string> {
  const h = path.join(await tmpDir('sitefile-bucket-'), 'home');
  homes.push(h);
  return h;
}
after(async () => {
  for (const h of homes) {
    const r = await cli(h, ['servers', '-a', '--json']);
    try {
      for (const s of JSON.parse(r.stdout) as Array<{ id: string }>) await cli(h, ['server', 'rm', '-f', s.id]);
    } catch {
      /* nothing to clean */
    }
  }
});

async function code(p: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof SitefileError, String(e));
    return { code: e.code, message: e.message };
  }
  throw new Error('expected an error');
}

async function put(home: string, ref: string, text: string): Promise<void> {
  const r = await cli(home, ['bucket', 'put', ref], text);
  assert.equal(r.code, 0, r.stderr);
}

/** The bucket's files on disk, `path: content`, read without the bucket code. */
async function onDisk(home: string, name: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const e of (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.isDirectory()) await walk(path.join(dir, e.name), `${rel}/${e.name}`);
      else out[`${rel}/${e.name}`] = await fs.readFile(path.join(dir, e.name), 'utf8');
    }
  };
  await walk(path.join(home, 'buckets', name), '');
  return out;
}

const symlinks = process.platform === 'win32' ? { skip: 'symbolic links need privileges on Windows' } : {};

// ---------------------------------------------------------------- names and paths

test('bucket names: a small lowercase grammar, no reserved device names, never more than one path segment', () => {
  for (const ok of ['a', 'site', 'my-site', 'docs.v2', 'a_b', '0', 'x'.repeat(63)]) assert.equal(checkBucketName(ok), ok);
  for (const bad of ['', 'Site', 'a b', '.hidden', 'a..b', '-a', 'a-', 'a/b', '../x', '..', '.', 'a\\b', 'a\0b', 'x'.repeat(64), 'con', 'nul', 'com1', 'lpt9.txt', 'aux.x', 'é']) {
    assert.throws(() => checkBucketName(bad), (e: unknown) => e instanceof SitefileError && e.code === 'E_USAGE', JSON.stringify(bad));
  }
  assert.deepEqual(parseBucketSource('bucket:docs'), { name: 'docs', prefix: undefined });
  assert.deepEqual(parseBucketSource('bucket:docs/en/v1/'), { name: 'docs', prefix: 'en/v1' });
  assert.equal(parseBucketSource('docs'), undefined);
  assert.throws(() => parseBucketSource('bucket:../x'), SitefileError);
});

test('bucket paths: no traversal, absolute or backslash paths, NUL, empty or dot segments, non-portable names', () => {
  assert.deepEqual(checkBucketPath('a/b/c.txt'), ['a', 'b', 'c.txt']);
  assert.deepEqual(checkBucketPath('dir/'), ['dir']);
  assert.deepEqual(checkBucketPath(''), []);
  assert.deepEqual(checkBucketPath('.well-known/security.txt'), ['.well-known', 'security.txt']);
  const bad: Array<[string, string]> = [
    ['..', 'E_PATH_ESCAPE'],
    ['a/../b', 'E_PATH_ESCAPE'],
    ['a/..', 'E_PATH_ESCAPE'],
    ['/etc/passwd', 'E_PATH_ESCAPE'],
    ['a\\b', 'E_PATH'],
    ['..\\x', 'E_PATH'],
    ['a\0b', 'E_PATH'],
    ['a//b', 'E_PATH'],
    ['a/./b', 'E_PATH'],
    ['./a', 'E_PATH'],
    ['CON', 'E_PATH_PORTABLE'],
    ['a/nul.txt', 'E_PATH_PORTABLE'],
    ['a.', 'E_PATH_PORTABLE'],
    ['a/b ', 'E_PATH_PORTABLE'],
    ['C:/x', 'E_PATH_PORTABLE'],
    ['a/b?c', 'E_PATH_PORTABLE'],
    ['x'.repeat(256), 'E_PATH'],
    [Array.from({ length: 300 }, () => 'abc').join('/'), 'E_PATH'],
  ];
  for (const [p, c] of bad) assert.throws(() => checkBucketPath(p), (e: unknown) => e instanceof SitefileError && e.code === c, JSON.stringify(p));
});

test('a bucket name can never escape buckets/: odd names are refused and nothing is created outside', async () => {
  const home = await newHome();
  const outside = path.join(path.dirname(home), 'evil');
  for (const name of ['../evil', '..', 'a/../../evil', '/tmp/evil', '..\\evil', 'bucket:x']) {
    const r = await cli(home, ['bucket', 'create', name]);
    assert.equal(r.code, 2, `${name}: ${r.stderr}`);
    assert.match(r.stderr, /^error: invalid bucket name/, name);
  }
  assert.equal((await cli(home, ['bucket', 'create', 'ok'])).code, 0);
  for (const ref of ['ok/../../evil', 'ok/../../../evil', '../evil/x', 'ok//evil', 'ok/..']) {
    const r = await cli(home, ['bucket', 'put', ref], 'x');
    assert.equal(r.code, ref.startsWith('../') ? 2 : 1, `${ref}: ${r.stderr}`);
  }
  assert.equal(await fs.stat(outside).then(() => true, () => false), false);
  assert.deepEqual(await fs.readdir(path.join(home, 'buckets')).then((l) => l.filter((n) => !n.startsWith('.'))), ['ok']);
  assert.deepEqual(await onDisk(home, 'ok'), {});
  assert.equal((await cli(home, ['bucket', 'get', 'ok/../../../etc/passwd'])).code, 1);
  assert.equal((await cli(home, ['bucket', 'rm', '-r', 'ok/../..'])).code, 1);
  assert.deepEqual(await fs.readdir(path.join(home, 'buckets')).then((l) => l.filter((n) => !n.startsWith('.'))), ['ok']);
});

// ---------------------------------------------------------------- the commands

test('create, put, get, ls and rm: a bucket is filled, read back and emptied', async () => {
  const home = await newHome();
  let r = await cli(home, ['bucket', 'create', 'site']);
  assert.deepEqual([r.code, r.stdout], [0, 'Created bucket site\n']);
  r = await cli(home, ['bucket', 'create', 'site']);
  assert.deepEqual([r.code, r.stderr], [1, "error[E_CONFLICT]: bucket 'site' already exists\n"]);
  assert.equal((await cli(home, ['bucket', 'put', 'site/index.html'], '<h1>hi</h1>')).stdout, 'Put site/index.html (11 bytes)\n');
  assert.equal((await cli(home, ['bucket', 'put', 'site/index.html'], '<h1>hi</h1>')).stdout, 'Unchanged site/index.html (11 bytes)\n');
  assert.equal((await cli(home, ['bucket', 'put', 'site/index.html'], '<h1>two</h1>')).stdout, 'Replaced site/index.html (12 bytes)\n');
  await put(home, 'site/docs/en/a.txt', 'a');
  await put(home, 'site/docs/b.txt', 'bb');
  assert.deepEqual(await onDisk(home, 'site'), { '/docs/b.txt': 'bb', '/docs/en/a.txt': 'a', '/index.html': '<h1>two</h1>' });

  r = await cli(home, ['bucket', 'get', 'site/docs/en/a.txt']);
  assert.deepEqual([r.code, r.stdout], [0, 'a']);
  const out = path.join(await tmpDir(), 'got.txt');
  assert.equal((await cli(home, ['bucket', 'get', 'site/docs/b.txt', '-o', out])).code, 0);
  assert.equal(await fs.readFile(out, 'utf8'), 'bb');
  assert.equal((await cli(home, ['bucket', 'get', 'site/docs/b.txt', '-o', out])).code, 1, 'an existing -o file needs --force');
  assert.equal((await cli(home, ['bucket', 'get', 'site/docs/b.txt', '-o', out, '--force'])).code, 0);
  r = await cli(home, ['bucket', 'get', 'site/docs']);
  assert.match(r.stderr, /^error\[E_UNSUPPORTED_FILE\]: 'bucket:site\/docs' is a directory, not a file\n/);
  r = await cli(home, ['bucket', 'get', 'site/nope.txt']);
  assert.equal(r.stderr, "error[E_NOT_FOUND]: no such file in bucket 'site': /nope.txt\n");

  r = await cli(home, ['bucket', 'ls', 'site']);
  assert.equal(r.stdout, '644         2  /docs/b.txt\n644         1  /docs/en/a.txt\n644        12  /index.html\n');
  r = await cli(home, ['bucket', 'ls', 'site/docs', '-q']);
  assert.equal(r.stdout, '/docs/b.txt\n/docs/en/a.txt\n');
  r = await cli(home, ['bucket', 'ls', 'site/docs/b.txt', '--json']);
  assert.deepEqual(JSON.parse(r.stdout), [{ path: '/docs/b.txt', mode: '644', size: 2 }]);
  assert.equal((await cli(home, ['bucket', 'ls', 'site/missing'])).code, 1);
  const list = JSON.parse((await cli(home, ['bucket', 'ls', '--json'])).stdout) as Array<{ name: string; files: number; size: number }>;
  assert.deepEqual(list.map((b) => [b.name, b.files, b.size]), [['site', 3, 15]]);
  assert.match((await cli(home, ['bucket', 'ls'])).stdout, /^NAME {2}FILES {2}SIZE {2}CREATED\nsite {2}3 {6}15B {3}/);

  r = await cli(home, ['bucket', 'rm', 'site/docs']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /is a directory; use -r/);
  assert.equal((await cli(home, ['bucket', 'rm', 'site/docs/b.txt'])).stdout, 'Removed site/docs/b.txt\n');
  assert.equal((await cli(home, ['bucket', 'rm', '-r', 'site/docs'])).code, 0);
  assert.deepEqual(await onDisk(home, 'site'), { '/index.html': '<h1>two</h1>' });
  assert.equal((await cli(home, ['bucket', 'rm', 'site/index.html'])).code, 0);
  assert.equal((await cli(home, ['bucket', 'rm', 'site'])).stdout, 'Removed bucket site (0 files)\n');
  assert.equal((await cli(home, ['bucket', 'get', 'site/index.html'])).stderr, 'error[E_NOT_FOUND]: no such bucket: site\n');
});

test('an executable file keeps its executable bit (and nothing else of its mode)', async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'b']);
  const src = path.join(await tmpDir(), 'run.sh');
  await fs.writeFile(src, '#!/bin/sh\n');
  await fs.chmod(src, 0o700);
  assert.equal((await cli(home, ['bucket', 'put', 'b/bin/run.sh', src])).code, 0);
  if (process.platform !== 'win32') assert.equal((await fs.stat(path.join(home, 'buckets', 'b', 'bin', 'run.sh'))).mode & 0o777, 0o755);
  assert.match((await cli(home, ['bucket', 'ls', 'b'])).stdout, process.platform === 'win32' ? /644/ : /^755 /);
});

test('paths that differ only in case, or that make a file a directory, are refused and change nothing', async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'b']);
  await put(home, 'b/Readme.md', 'one');
  await put(home, 'b/Docs/a.txt', 'a');
  let r = await cli(home, ['bucket', 'put', 'b/README.md'], 'two');
  assert.equal(r.stderr, "error[E_PATH_COLLISION]: '/README.md' differs only in case from '/Readme.md'; case-insensitive file systems cannot hold both\n");
  r = await cli(home, ['bucket', 'put', 'b/docs/b.txt'], 'b');
  assert.equal(r.stderr, "error[E_PATH_COLLISION]: '/docs' differs only in case from '/Docs'; case-insensitive file systems cannot hold both\n");
  r = await cli(home, ['bucket', 'put', 'b/Readme.md/x'], 'x');
  assert.equal(r.stderr, "error[E_CONFLICT]: cannot write '/Readme.md/x': '/Readme.md' is a file\n");
  r = await cli(home, ['bucket', 'put', 'b/Docs'], 'x');
  assert.equal(r.stderr, "error[E_CONFLICT]: cannot write '/Docs': it is a directory\n");
  assert.deepEqual(await onDisk(home, 'b'), { '/Docs/a.txt': 'a', '/Readme.md': 'one' });
});

test('put from stdin or a file is limited: --max-bytes cuts it off and leaves no file and no temp file', async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'b']);
  await put(home, 'b/keep.txt', 'keep');
  let r = await cli(home, ['bucket', 'put', 'b/big.bin', '--max-bytes', '10'], 'x'.repeat(11));
  assert.equal(r.stderr, 'error[E_TOO_LARGE]: the input is larger than the limit of 10 bytes (--max-bytes raises it)\n');
  r = await cli(home, ['bucket', 'put', 'b/keep.txt', '--max-bytes', '3'], 'abcd');
  assert.equal(r.code, 1);
  assert.equal((await cli(home, ['bucket', 'put', 'b/ok.bin', '--max-bytes', '10'], 'x'.repeat(10))).code, 0);
  const file = path.join(await tmpDir(), 'f.bin');
  await fs.writeFile(file, 'y'.repeat(20));
  r = await cli(home, ['bucket', 'put', 'b/f.bin', file, '--max-bytes', '19']);
  assert.match(r.stderr, /^error\[E_TOO_LARGE\]: '.*f\.bin' is larger than the limit of 19 bytes/);
  assert.deepEqual(await onDisk(home, 'b'), { '/keep.txt': 'keep', '/ok.bin': 'x'.repeat(10) });
  assert.deepEqual(await fs.readdir(path.join(home, 'buckets', '.tmp')), [], 'no temporary file is left');
  for (const bad of ['0', '-1', 'abc', '1.5']) assert.equal((await cli(home, ['bucket', 'put', 'b/z', '--max-bytes', bad], 'x')).code, 2, bad);
  // A directory is held to the limit as a whole.
  const dir = await tmpDir();
  await fs.writeFile(path.join(dir, 'a'), 'aaaaaa');
  await fs.writeFile(path.join(dir, 'b'), 'bbbbbb');
  r = await cli(home, ['bucket', 'put', 'b/d', dir, '--max-bytes', '11']);
  assert.equal(r.code, 1);
  assert.equal((await cli(home, ['bucket', 'ls', 'b/d'])).code, 1);
});

test('putting a directory: unchanged files are counted, different content needs --overwrite, --batch swaps the tree in', async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'b']);
  const dir = await tmpDir();
  await fs.mkdir(path.join(dir, 'sub'));
  await fs.writeFile(path.join(dir, 'index.html'), 'v1');
  await fs.writeFile(path.join(dir, 'sub', 'a.css'), 'a{}');
  let r = await cli(home, ['bucket', 'put', 'b/pub', dir]);
  assert.equal(r.stdout, 'Put 2 files into b/pub (0 unchanged)\n');
  r = await cli(home, ['bucket', 'put', 'b/pub', dir]);
  assert.equal(r.stdout, 'Put 0 files into b/pub (2 unchanged)\n');
  await fs.writeFile(path.join(dir, 'index.html'), 'v2');
  r = await cli(home, ['bucket', 'put', 'b/pub', dir]);
  assert.equal(r.stderr, "error[E_CONFLICT]: '/pub/index.html' in bucket 'b' already holds different content; use --overwrite to replace it\n");
  assert.deepEqual(await onDisk(home, 'b'), { '/pub/index.html': 'v1', '/pub/sub/a.css': 'a{}' });
  r = await cli(home, ['bucket', 'put', 'b/pub', dir, '--overwrite', '--batch']);
  assert.equal(r.stdout, 'Put 1 file into b/pub (1 unchanged)\n');
  assert.deepEqual(await onDisk(home, 'b'), { '/pub/index.html': 'v2', '/pub/sub/a.css': 'a{}' });
  assert.deepEqual(await fs.readdir(path.join(home, 'buckets', '.staging')), []);
  // The root of the bucket, and the flags that only mean something for a directory.
  r = await cli(home, ['bucket', 'put', 'b', dir]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal((await onDisk(home, 'b'))['/index.html'], 'v2');
  assert.equal((await cli(home, ['bucket', 'put', 'b/x', '--batch'], 'x')).code, 2);
  assert.equal((await cli(home, ['bucket', 'put', 'b/', dir.replace(/$/, '/nope')])).code, 1);
});

// ---------------------------------------------------------------- links planted in a bucket

test('a symbolic link planted in a bucket is never followed by get, ls, serve, snapshot, put or restore', symlinks, async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'b']);
  await put(home, 'b/index.html', 'fine');
  const outside = await tmpDir('sitefile-outside-');
  await fs.writeFile(path.join(outside, 'secret.txt'), 'SECRET');
  const bdir = path.join(home, 'buckets', 'b');
  await fs.symlink(outside, path.join(bdir, 'linkdir'));
  await fs.symlink(path.join(outside, 'secret.txt'), path.join(bdir, 'linkfile'));
  const expectEscape = (r: CliResult, what: string): void => {
    assert.equal(r.code, 1, `${what}: ${r.stderr}`);
    assert.match(r.stderr, /^error\[E_PATH_ESCAPE\]: .*(is a symbolic link; a bucket never follows symbolic links|has a link at \/\S+: remove it with "sitefile bucket rm b\/\S+")\n/, what);
    assert.ok(!r.stdout.includes('SECRET') && !r.stderr.includes('SECRET'), what);
  };
  expectEscape(await cli(home, ['bucket', 'get', 'b/linkfile']), 'get a linked file');
  expectEscape(await cli(home, ['bucket', 'get', 'b/linkdir/secret.txt']), 'get through a linked directory');
  expectEscape(await cli(home, ['bucket', 'ls', 'b']), 'ls');
  expectEscape(await cli(home, ['bucket', 'ls', 'b/linkdir']), 'ls a linked directory');
  expectEscape(await cli(home, ['bucket', 'snapshot', 'b', '-t', 'b:1']), 'snapshot');
  expectEscape(await cli(home, ['serve', '-d', 'bucket:b']), 'serve');
  expectEscape(await cli(home, ['serve', '-d', 'bucket:b/linkdir']), 'serve a linked prefix');
  // Writes through a linked directory land nowhere outside.
  expectEscape(await cli(home, ['bucket', 'put', 'b/linkdir/new.txt'], 'PWNED'), 'put through a linked directory');
  expectEscape(await cli(home, ['bucket', 'put', 'b/linkfile'], 'PWNED'), 'put over a link');
  expectEscape(await cli(home, ['bucket', 'rm', 'b/linkdir/secret.txt']), 'rm through a linked directory');
  const dir = await tmpDir();
  await fs.mkdir(path.join(dir, 'linkdir'));
  await fs.writeFile(path.join(dir, 'linkdir', 'x.txt'), 'x');
  expectEscape(await cli(home, ['bucket', 'put', 'b', dir, '--overwrite']), 'put a directory over a linked directory');
  assert.equal((await cli(home, ['bucket', 'snapshot', 'b', '-t', 'x:1'])).code, 1);
  assert.deepEqual(await fs.readdir(outside), ['secret.txt']);
  assert.equal(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'SECRET');
  // The link itself can be removed (never what it points at), after which the bucket works again.
  assert.equal((await cli(home, ['bucket', 'rm', 'b/linkdir'])).code, 0);
  assert.equal((await cli(home, ['bucket', 'rm', 'b/linkfile'])).code, 0);
  assert.equal(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'SECRET');
  assert.equal((await cli(home, ['bucket', 'snapshot', 'b', '-t', 'x:1'])).code, 0);
  // A bucket directory that is itself a link is refused.
  await cli(home, ['bucket', 'create', 'c']);
  await fs.rm(path.join(home, 'buckets', 'c'), { recursive: true });
  await fs.symlink(outside, path.join(home, 'buckets', 'c'));
  expectEscape(await cli(home, ['bucket', 'get', 'c/secret.txt']), 'get from a linked bucket');
  expectEscape(await cli(home, ['bucket', 'put', 'c/new.txt'], 'PWNED'), 'put into a linked bucket');
  assert.deepEqual(await fs.readdir(outside), ['secret.txt']);
});

test('restore into a bucket whose directory holds a planted link writes nothing outside it', symlinks, async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'src']);
  await put(home, 'src/sub/a.txt', 'a');
  assert.equal((await cli(home, ['bucket', 'snapshot', 'src', '-t', 'img:1'])).code, 0);
  await cli(home, ['bucket', 'create', 'dst']);
  const outside = await tmpDir('sitefile-outside-');
  await fs.symlink(outside, path.join(home, 'buckets', 'dst', 'sub'));
  for (const extra of [[], ['--batch'], ['--overwrite'], ['--delete', '--batch']]) {
    const r = await cli(home, ['bucket', 'restore', 'img:1', 'dst', ...extra]);
    assert.equal(r.code, 1, `${extra.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, /E_PATH_ESCAPE/);
    assert.deepEqual(await fs.readdir(outside), []);
  }
});

test('a hard link planted in a bucket is not read; replacing it leaves the other name alone', { skip: process.platform === 'win32' ? 'hard links of this kind need care on Windows' : false }, async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'b']);
  await put(home, 'b/index.html', 'fine');
  const outside = await tmpDir('sitefile-outside-');
  const secret = path.join(outside, 'secret.txt');
  await fs.writeFile(secret, 'SECRET');
  await fs.link(secret, path.join(home, 'buckets', 'b', 'hard.txt'));
  const expectLink = (r: CliResult, what: string): void => {
    assert.equal(r.code, 1, `${what}: ${r.stderr}`);
    assert.match(r.stderr, /^error\[E_HARDLINK\]: .*(has 2 hard links and may alias a file outside the bucket|has a link at \/hard\.txt: remove it with "sitefile bucket rm b\/hard\.txt")/, what);
    assert.ok(!r.stdout.includes('SECRET'), what);
  };
  expectLink(await cli(home, ['bucket', 'get', 'b/hard.txt']), 'get');
  expectLink(await cli(home, ['bucket', 'ls', 'b']), 'ls');
  expectLink(await cli(home, ['bucket', 'snapshot', 'b', '-t', 'b:1']), 'snapshot');
  expectLink(await cli(home, ['serve', '-d', 'bucket:b']), 'serve');
  // put replaces the directory entry (rename), so the file it was linked to keeps its bytes.
  assert.equal((await cli(home, ['bucket', 'put', 'b/hard.txt'], 'mine')).code, 0);
  assert.equal(await fs.readFile(secret, 'utf8'), 'SECRET');
  assert.equal(await fs.readFile(path.join(home, 'buckets', 'b', 'hard.txt'), 'utf8'), 'mine');
  assert.equal((await cli(home, ['bucket', 'get', 'b/hard.txt'])).stdout, 'mine');
});

// ---------------------------------------------------------------- snapshot and restore

test('snapshot writes the image build makes from a recipe that copies the same files, and serving both gives the same bytes', async () => {
  const home = await newHome();
  const ctx = path.join(await tmpDir(), 'site'); // the image title is the context directory's name
  await fs.mkdir(path.join(ctx, 'files', 'blog'), { recursive: true });
  await fs.writeFile(path.join(ctx, 'files', 'index.html'), '<h1>home</h1>');
  await fs.writeFile(path.join(ctx, 'files', 'blog', 'post.html'), '<h1>post</h1>');
  await fs.writeFile(path.join(ctx, 'files', 'app.js'), 'run()');
  await fs.chmod(path.join(ctx, 'files', 'app.js'), 0o755);
  await fs.writeFile(path.join(ctx, 'Sitefile'), 'FROM scratch\nCOPY ./files/ /\nEXPORT /\n');
  assert.equal((await cli(home, ['build', ctx, '-t', 'site:built'])).code, 0);
  assert.equal((await cli(home, ['bucket', 'create', 'site'])).code, 0);
  assert.equal((await cli(home, ['bucket', 'put', 'site', path.join(ctx, 'files')])).code, 0);
  const r = await cli(home, ['bucket', 'snapshot', 'site', '-t', 'site:snap', '-t', 'site:latest']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^Tagged site:snap [0-9a-f]{12} \(3 files\)\nTagged site:latest [0-9a-f]{12} \(3 files\)\n$/);
  const store = await Store.open(home);
  const refs = await store.refs();
  assert.equal(refs['site:snap'], refs['site:built'], 'the same image ID');
  assert.equal(refs['site:latest'], refs['site:built']);
  // Serve the bucket and the image: the same bytes for every path.
  const url = (s: string): string => /at (http:\/\/\S+)/.exec(s)![1]!;
  const a = url((await cli(home, ['serve', '-d', 'bucket:site'])).stdout);
  const b = url((await cli(home, ['serve', '-d', 'site:snap'])).stdout);
  for (const p of ['', 'blog/post.html', 'app.js', 'missing']) {
    const [x, y] = [await fetch(a + p), await fetch(b + p)];
    assert.equal(x.status, y.status, p);
    assert.equal(await x.text(), await y.text(), p);
  }
  // Changing the bucket afterwards does not change the image.
  await put(home, 'site/index.html', '<h1>new</h1>');
  assert.equal((await store.refs())['site:snap'], refs['site:built']);
  assert.equal((await cli(home, ['bucket', 'snapshot', 'site', '-t', 'site:2'])).code, 0);
  assert.notEqual((await store.refs())['site:2'], refs['site:built']);
});

test('snapshot: a tag is required, labels and root apply, hidden files warn, nothing but the files and the title reach the image', async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'b']);
  await put(home, 'b/index.html', 'x');
  await put(home, 'b/.env', 'TOKEN=1');
  await put(home, 'b/.well-known/security.txt', 'c');
  let r = await cli(home, ['bucket', 'snapshot', 'b']);
  assert.equal(r.code, 2);
  assert.equal(r.stderr, "error: snapshot requires -t <name[:tag]>\nRun 'sitefile --help' for usage.\n");
  assert.equal((await cli(home, ['bucket', 'snapshot', 'nope', '-t', 'x:1'])).stderr, 'error[E_NOT_FOUND]: no such bucket: nope\n');
  r = await cli(home, ['bucket', 'snapshot', 'b', '-t', 'b:1', '--label', 'org.example.k=v', '--oci-root', '/www']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, 'warning: left out 1 hidden file (/.env); --include-hidden puts it in the image, which serves every file it holds\n');
  const info = JSON.parse((await cli(home, ['image', 'inspect', 'b:1', '--json'])).stdout) as { root: string; labels: Record<string, string>; files: Array<{ path: string }> };
  assert.equal(info.root, '/www');
  assert.equal(info.labels['org.example.k'], 'v');
  assert.equal(info.labels['org.opencontainers.image.title'], 'b');
  assert.deepEqual(info.files.map((f) => f.path), ['/.well-known/security.txt', '/index.html']);
  // --include-hidden puts it in, and says so.
  r = await cli(home, ['bucket', 'snapshot', 'b', '-t', 'b:all', '--include-hidden']);
  assert.equal(r.stderr, 'warning: the snapshot holds a hidden file (/.env); a bucket does not serve hidden files, but an image does\n');
  const all = JSON.parse((await cli(home, ['image', 'inspect', 'b:all', '--json'])).stdout) as { files: Array<{ path: string }> };
  assert.deepEqual(all.files.map((f) => f.path), ['/.env', '/.well-known/security.txt', '/index.html']);
  // No path of the store, no bucket directory and no cache entry in any blob; no cache directory at all.
  for (const blob of await fs.readdir(path.join(home, 'blobs', 'sha256'))) {
    const text = (await fs.readFile(path.join(home, 'blobs', 'sha256', blob))).toString('latin1');
    assert.ok(!text.includes(home) && !text.includes('buckets/'), blob);
  }
  assert.equal(await fs.stat(path.join(home, 'cache')).then(() => true, () => false), false);
  assert.deepEqual((await fs.readdir(home)).sort(), ['blobs', 'buckets', 'index.json', 'oci-layout']);
});

test('restore: different content is refused before anything is written unless --overwrite; --delete makes the bucket equal the image', async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'src']);
  await put(home, 'src/index.html', 'v1');
  await put(home, 'src/css/a.css', 'a');
  await cli(home, ['bucket', 'snapshot', 'src', '-t', 'img:1']);
  // A new bucket is created.
  let r = await cli(home, ['bucket', 'restore', 'img:1', 'dst']);
  assert.equal(r.stdout, 'Created bucket dst\nRestored ' + (await Store.open(home).then((s) => s.refs()))['img:1']!.slice(7, 19) + ' into dst: 2 written, 0 unchanged, 0 removed\n');
  assert.deepEqual(await onDisk(home, 'dst'), { '/css/a.css': 'a', '/index.html': 'v1' });
  // Same content: nothing to do.
  r = await cli(home, ['bucket', 'restore', 'img:1', 'dst']);
  assert.match(r.stdout, /: 0 written, 2 unchanged, 0 removed\n$/);
  // Different content: refused, and not even the other files are touched.
  await put(home, 'dst/index.html', 'edited');
  await fs.rm(path.join(home, 'buckets', 'dst', 'css'), { recursive: true });
  r = await cli(home, ['bucket', 'restore', 'img:1', 'dst']);
  assert.equal(r.stderr, "error[E_CONFLICT]: '/index.html' in bucket 'dst' already holds different content; use --overwrite to replace it\n");
  assert.deepEqual(await onDisk(home, 'dst'), { '/index.html': 'edited' });
  await put(home, 'dst/extra.txt', 'extra');
  r = await cli(home, ['bucket', 'restore', 'img:1', 'dst', '--overwrite']);
  assert.match(r.stdout, /: 2 written, 0 unchanged, 0 removed\n$/);
  assert.deepEqual(await onDisk(home, 'dst'), { '/css/a.css': 'a', '/extra.txt': 'extra', '/index.html': 'v1' });
  r = await cli(home, ['bucket', 'restore', 'img:1', 'dst', '--delete', '--batch']);
  assert.match(r.stdout, /: 0 written, 2 unchanged, 1 removed\n$/);
  assert.deepEqual(await onDisk(home, 'dst'), { '/css/a.css': 'a', '/index.html': 'v1' });
  assert.equal((await cli(home, ['bucket', 'restore', 'nope:1', 'dst'])).stderr, 'error[E_NOT_FOUND]: no such image: nope:1\n');
  // A file where the image has a directory is a conflict whatever the flags.
  await fs.rm(path.join(home, 'buckets', 'dst', 'css'), { recursive: true });
  await put(home, 'dst/css', 'a file');
  r = await cli(home, ['bucket', 'restore', 'img:1', 'dst', '--overwrite']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^error\[E_CONFLICT\]: cannot write '\/css\/a\.css': '\/css' is a file/);
});

test('a restore of an image with a name a bucket cannot hold names it and writes nothing', async () => {
  const home = await newHome();
  const ctx = await tmpDir();
  await fs.mkdir(path.join(ctx, 'files'));
  await fs.writeFile(path.join(ctx, 'files', 'ok.txt'), 'ok');
  await fs.writeFile(path.join(ctx, 'files', 'nul.txt'), 'x');
  await fs.writeFile(path.join(ctx, 'Sitefile'), 'FROM scratch\nCOPY ./files/ /\nEXPORT /\n');
  assert.equal((await cli(home, ['build', ctx, '-t', 'img:1'])).code, 0);
  const r = await cli(home, ['bucket', 'restore', 'img:1', 'dst']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^error\[E_PATH_PORTABLE\]: bucket path 'nul\.txt' cannot be extracted on Windows/);
  assert.equal(await fs.stat(path.join(home, 'buckets', 'dst')).then(() => true, () => false), false);
});

// ---------------------------------------------------------------- serving

test('serve bucket: serves the files, honours _redirects and _headers, serves a prefix, hides hidden files, and follows changes', async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'site']);
  await put(home, 'site/index.html', 'v1');
  await put(home, 'site/_redirects', '/old /new.html 301\n');
  await put(home, 'site/_headers', '/*\n  X-From: bucket\n');
  await put(home, 'site/new.html', 'new');
  await put(home, 'site/.env', 'SECRET');
  await put(home, 'site/.well-known/security.txt', 'contact');
  await put(home, 'site/docs/index.html', 'docs home');
  const url = (s: string): string => /at (http:\/\/\S+)/.exec(s)![1]!;
  const r = await cli(home, ['serve', '-d', '--name', 'bs', 'bucket:site']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^Started bs \([0-9a-f]{12}\) serving bucket:site at http:/);
  const base = url(r.stdout);
  let res = await fetch(base);
  assert.equal(await res.text(), 'v1');
  assert.equal(res.headers.get('x-from'), 'bucket');
  res = await fetch(base + 'old', { redirect: 'manual' });
  assert.equal([res.status, res.headers.get('location')].join(' '), '301 /new.html');
  assert.equal((await fetch(base + '.env')).status, 404);
  assert.equal(await (await fetch(base + '.well-known/security.txt')).text(), 'contact');
  assert.match((await fetch(base)).headers.get('last-modified') ?? '', /GMT$/);

  // The record names the bucket (never a path).
  const [listed] = JSON.parse((await cli(home, ['servers', '--json'])).stdout) as Array<{ id: string; site: string }>;
  assert.equal(listed!.site, 'bucket:site');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(home, 'servers', `${listed!.id}.json`), 'utf8')).source, { kind: 'bucket', name: 'site' });

  // A new request sees a change soon after it is made, and a removed file is gone.
  const until = async (p: string, want: (t: string, status: number) => boolean): Promise<void> => {
    for (let i = 0; i < 80; i++) {
      const x = await fetch(base + p);
      if (want(await x.text(), x.status)) return;
      await new Promise((ok) => setTimeout(ok, 50));
    }
    assert.fail(`${p} never changed`);
  };
  await put(home, 'site/index.html', 'v2');
  await until('', (t) => t === 'v2');
  await put(home, 'site/fresh.html', 'fresh');
  await until('fresh.html', (t, s) => s === 200 && t === 'fresh');
  assert.equal((await cli(home, ['bucket', 'rm', 'site/fresh.html'])).code, 0);
  await until('fresh.html', (_t, s) => s === 404);

  // A prefix is the root of the second server.
  const p = await cli(home, ['serve', '-d', 'bucket:site/docs/']);
  assert.match(p.stdout, /serving bucket:site\/docs at /);
  assert.equal(await (await fetch(url(p.stdout))).text(), 'docs home');
  assert.equal((await fetch(url(p.stdout) + 'new.html')).status, 404);
  assert.equal((await cli(home, ['serve', '-d', 'bucket:site/nope'])).stderr.includes('E_NOT_FOUND'), true);
  assert.equal((await cli(home, ['serve', '-d', 'bucket:nope'])).stderr, 'error[E_NOT_FOUND]: no such bucket: nope\n');
  assert.equal((await cli(home, ['serve', '-d', 'bucket:Bad'])).code, 2);

  // A bucket that is broken after the start (a link planted) keeps the last good copy, and the server says so.
  if (process.platform !== 'win32') {
    const outside = await tmpDir('sitefile-outside-');
    await fs.writeFile(path.join(outside, 'secret.txt'), 'SECRET');
    await fs.symlink(outside, path.join(home, 'buckets', 'site', 'planted'));
    await new Promise((ok) => setTimeout(ok, 1000));
    assert.equal(await (await fetch(base)).text(), 'v2');
    assert.equal((await fetch(base + 'planted/secret.txt')).status, 404);
    const logs = (await cli(home, ['server', 'logs', 'bs'])).stdout;
    assert.match(logs, /warning: error\[E_PATH_ESCAPE\]: bucket 'site' has a link at \/planted: remove it with "sitefile bucket rm site\/planted"; serving the last good copy/);
    await fs.unlink(path.join(home, 'buckets', 'site', 'planted'));
    await put(home, 'site/index.html', 'v3');
    await until('', (t) => t === 'v3');
  }
});

test('serve bucket: --watch is live reload (no other watch flag applies), and the rules of a folder hold (--spa, --base)', async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'app']);
  await put(home, 'app/index.html', '<!doctype html><html><head><title>app</title></head><body>app</body></html>');
  let r = await cli(home, ['serve', '--watch', '--poll', 'bucket:app']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /^error: --poll does not apply to a bucket/);
  r = await cli(home, ['serve', '-d', '--watch', '--spa', '--base', '/x/', 'bucket:app']);
  assert.equal(r.code, 0, r.stderr);
  const base = /at (http:\/\/\S+)/.exec(r.stdout)![1]!;
  const navigate = (url: string): Promise<{ status: number; body: string }> =>
    new Promise((ok, fail) => {
      http
        .get(url, { headers: { accept: 'text/html', 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' } }, (res) => {
          let body = '';
          res.on('data', (c: Buffer) => (body += c));
          res.on('end', () => ok({ status: res.statusCode ?? 0, body }));
        })
        .on('error', fail);
    });
  assert.match((await navigate(base)).body, /__sitefile\/reload\.js/);
  assert.equal((await navigate(base + 'deep/link')).status, 200, '--spa falls back to index.html');
  const [s] = JSON.parse((await cli(home, ['servers', '--json'])).stdout) as Array<{ id: string }>;
  const state = JSON.parse(await fs.readFile(path.join(home, 'servers', `${s!.id}.json`), 'utf8'));
  assert.equal(state.reload, 'morph');
  assert.equal(state.watch, undefined);
});

test('a servers file serves a bucket by name; up is idempotent and ps lists it', async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'docs']);
  await put(home, 'docs/index.html', 'from the file');
  const dir = await tmpDir();
  await fs.writeFile(path.join(dir, 'sitefile.servers.yaml'), 'servers:\n  docs:\n    source: bucket:docs\n  missing:\n    source: bucket:nope\n');
  let r = await cli(home, ['up'], undefined, dir);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /error\[E_NOT_FOUND\]: .*server 'missing': no such bucket: nope/);
  await fs.writeFile(path.join(dir, 'sitefile.servers.yaml'), 'servers:\n  docs:\n    source: bucket:docs\n');
  r = await cli(home, ['up'], undefined, dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^Started docs \([0-9a-f]{12}\) serving bucket:docs at http:/);
  assert.equal(await (await fetch(/at (http:\/\/\S+)/.exec(r.stdout)![1]!)).text(), 'from the file');
  r = await cli(home, ['up'], undefined, dir);
  assert.match(r.stdout, /^docs \([0-9a-f]{12}\) is up to date at http:/);
  r = await cli(home, ['ps', '--json'], undefined, dir);
  assert.equal((JSON.parse(r.stdout) as Array<{ site: string; status: string }>)[0]!.site, 'bucket:docs');
  assert.equal((await cli(home, ['down'], undefined, dir)).code, 0);
});

test('removing a bucket: files and a running server need -f; the server keeps its last copy and cannot restart', async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'b']);
  await put(home, 'b/index.html', 'last copy');
  let r = await cli(home, ['bucket', 'rm', 'b']);
  assert.equal(r.stderr, "error[E_CONFLICT]: bucket 'b' holds 1 file; use -f to remove it and them\n");
  r = await cli(home, ['serve', '-d', '--name', 'web', 'bucket:b']);
  const base = /at (http:\/\/\S+)/.exec(r.stdout)![1]!;
  const id = /Started web \(([0-9a-f]{12})\)/.exec(r.stdout)![1]!;
  r = await cli(home, ['bucket', 'rm', 'b']);
  assert.equal(r.stderr, `error[E_SERVER]: bucket 'b' is served by web (${id}); stop it first ("sitefile server rm web"), or use -f to remove the bucket anyway\n`);
  assert.equal(await (await fetch(base)).text(), 'last copy');
  assert.equal((await cli(home, ['bucket', 'rm', '-r', 'b'])).code, 2);
  r = await cli(home, ['bucket', 'rm', '-f', 'b']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, 'Removed bucket b (1 file)\n');
  assert.equal(r.stderr, `warning: web (${id}) serves bucket 'b': it keeps its last copy, and cannot be restarted until the bucket exists again\n`);
  assert.equal(await fs.stat(path.join(home, 'buckets', 'b')).then(() => true, () => false), false);
  assert.equal(await fs.stat(path.join(home, 'buckets', '.meta', 'b.json')).then(() => true, () => false), false);
  await new Promise((ok) => setTimeout(ok, 700));
  assert.equal(await (await fetch(base)).text(), 'last copy');
  r = await cli(home, ['server', 'restart', 'web']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /no such bucket: b/);
  // A bucket of the same name created again is picked up by a server that is running (here: stopped, so just removable).
  assert.equal((await cli(home, ['server', 'rm', '-f', 'web'])).code, 0);
});

test('an exited server does not stop a bucket from being removed', async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'b']);
  let r = await cli(home, ['serve', '-d', '--name', 'web', 'bucket:b']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal((await cli(home, ['server', 'stop', 'web'])).code, 0);
  r = await cli(home, ['bucket', 'rm', 'b']);
  assert.equal(r.stdout, 'Removed bucket b (0 files)\n');
});

// ---------------------------------------------------------------- the store's rules

test('writes are by temp file and rename, under the store lock: a reader never sees half a file, and a stale lock does not block', async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'b']);
  const store = await Store.open(home);
  const buckets = Buckets.open(store);
  // While a writer holds the lock, a put waits for it rather than interleaving.
  let release!: () => void;
  const held = store.withLock(() => new Promise<void>((r) => (release = r)));
  let done = false;
  const pending = cli(home, ['bucket', 'put', 'b/x.txt'], 'x').then((r) => {
    done = true;
    return r;
  });
  await new Promise((ok) => setTimeout(ok, 400));
  assert.equal(done, false, 'put waits for the lock');
  assert.equal(await fs.stat(path.join(home, 'buckets', 'b', 'x.txt')).then(() => true, () => false), false);
  release();
  await held;
  assert.equal((await pending).code, 0);
  // Large content replaced repeatedly while another process reads it: every read is wholly old or wholly new.
  const a = 'a'.repeat(300_000);
  const b = 'b'.repeat(300_000);
  await put(home, 'b/big.txt', a);
  let stop = false;
  const writer = (async () => {
    for (let i = 0; i < 12 && !stop; i++) await cli(home, ['bucket', 'put', 'b/big.txt'], i % 2 ? a : b);
  })();
  let reads = 0;
  while (!stop && reads < 400) {
    const { bytes } = await buckets.get('b', ['big.txt']);
    const text = Buffer.from(bytes).toString();
    assert.ok(text === a || text === b, 'a reader saw a mix');
    reads++;
    if (reads % 20 === 0) await new Promise((ok) => setTimeout(ok, 1));
    if (reads >= 100) stop = true;
  }
  await writer;
  assert.deepEqual(await fs.readdir(path.join(home, 'buckets', '.tmp')), []);
});

test('buckets are not part of the image store: images, prune and cache commands leave them alone, and listing the store ignores them', async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'b']);
  await put(home, 'b/index.html', 'keep me');
  assert.equal((await cli(home, ['bucket', 'snapshot', 'b', '-t', 'b:1'])).code, 0);
  assert.equal((await cli(home, ['rmi', 'b:1'])).code, 0);
  assert.equal((await cli(home, ['image', 'prune'])).code, 0);
  assert.equal((await cli(home, ['cache', 'prune', '--max-size', '1B'])).code, 0);
  assert.deepEqual(await onDisk(home, 'b'), { '/index.html': 'keep me' });
  assert.equal((await cli(home, ['images', '-q'])).stdout, '');
  // cache du reports the buckets (the file and its metadata) and never offers them for eviction.
  const du = JSON.parse((await cli(home, ['cache', 'du', '--json'])).stdout) as { caches: Array<{ name: string; items: number; bytes: number; evictable: number }> };
  const row = du.caches.find((c) => c.name === 'buckets')!;
  assert.deepEqual([row.items, row.evictable], [2, 0]);
  assert.ok(row.bytes >= 7);
});

test('library: Buckets and loadServedTree agree, and a prefix tree is re-rooted', async () => {
  const home = await newHome();
  const store = await Store.open(home);
  const b = Buckets.open(store);
  await b.create('lib');
  const enc = new TextEncoder();
  await b.putFile('lib', ['a', 'b.txt'], (async function* () { yield enc.encode('hi'); })(), 0o644, 100);
  const t = await loadServedTree(store, { kind: 'bucket', name: 'lib', prefix: 'a' });
  assert.deepEqual(t.entries().map(([p]) => p), ['/b.txt']);
  assert.equal((await code(loadServedTree(store, { kind: 'bucket', name: 'lib', prefix: 'zz' }))).code, 'E_NOT_FOUND');
  assert.equal((await code(b.create('lib'))).code, 'E_CONFLICT');
  assert.equal((await code(b.putFile('lib', ['a'], (async function* () { yield enc.encode('x'); })(), 0o644, 100))).code, 'E_CONFLICT');
});

// ---------------------------------------------------------------- review fixes: swap, hidden files, conflicts, links, size

/** Everything under a bucket on disk, directories (empty ones too) and file contents: two equal snapshots mean no byte changed. */
async function diskState(home: string, name: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const e of (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        out.push(`d ${rel}/${e.name}`);
        await walk(p, `${rel}/${e.name}`);
      } else out.push(`f ${rel}/${e.name} ${await fs.readFile(p, 'utf8')}`);
    }
  };
  await walk(path.join(home, 'buckets', name), '');
  return out;
}

/** Run `--batch` of `src` into bucket `b` in this process and crash at `point` (the seam throws, nothing is cleaned up, as after a power cut). */
async function crashAt(home: string, point: string, src: string): Promise<void> {
  const b = Buckets.open(await Store.open(home));
  const { makeFile } = await import('../src/tree.js');
  const writes: Array<readonly [string, ReturnType<typeof makeFile>]> = [];
  for (const n of await fs.readdir(src)) writes.push([`/${n}`, makeFile(await fs.readFile(path.join(src, n)), 'test')]);
  bucketHooks.crash = (p) => {
    if (p === point) throw new SwapCrash('crash');
  };
  try {
    await assert.rejects(b.apply('b', { writes, deleteOthers: false }, { overwrite: true, batch: true }), SwapCrash);
  } finally {
    delete bucketHooks.crash;
  }
}

test('a crash at any point of a --batch swap loses nothing: the next command recovers, and the sweep never takes the displaced tree', async () => {
  const points: Array<[string, 'old' | 'new']> = [['swap-journal', 'old'], ['swap-displaced', 'old'], ['swap-placed', 'new']];
  for (const [point, want] of points) {
    const home = await newHome();
    await cli(home, ['bucket', 'create', 'b']);
    await put(home, 'b/a.txt', 'old');
    await put(home, 'b/keep/k.txt', 'keep');
    const src = await tmpDir();
    await fs.writeFile(path.join(src, 'a.txt'), 'new');
    await fs.writeFile(path.join(src, 'fresh.txt'), 'fresh');
    await crashAt(home, point, src);
    // The displaced tree keeps its old mtime when renamed: age everything in the scratch directories by two hours,
    // as a long-dead crash would have, and let create sweep.
    const old = new Date(Date.now() - 2 * 3_600_000);
    for (const d of ['.tmp', '.staging', '.swap']) for (const n of await fs.readdir(path.join(home, 'buckets', d)).catch(() => [])) await fs.utimes(path.join(home, 'buckets', d, n), old, old);
    assert.equal((await cli(home, ['bucket', 'create', 'other'])).code, 0, point);
    const ls = await cli(home, ['bucket', 'ls', 'b', '-q']);
    assert.equal(ls.code, 0, `${point}: ${ls.stderr}`);
    if (want === 'old') {
      assert.equal(ls.stdout, '/a.txt\n/keep/k.txt\n', point);
      assert.equal((await cli(home, ['bucket', 'get', 'b/a.txt'])).stdout, 'old', point);
    } else {
      assert.equal(ls.stdout, '/a.txt\n/fresh.txt\n/keep/k.txt\n', point);
      assert.equal((await cli(home, ['bucket', 'get', 'b/a.txt'])).stdout, 'new', point);
    }
    assert.equal((await cli(home, ['bucket', 'get', 'b/keep/k.txt'])).stdout, 'keep', point);
    // A second --batch works.
    await fs.writeFile(path.join(src, 'a.txt'), 'newer');
    const again = await cli(home, ['bucket', 'put', 'b', src, '--overwrite', '--batch']);
    assert.equal(again.code, 0, `${point}: ${again.stderr}`);
    assert.equal((await cli(home, ['bucket', 'get', 'b/a.txt'])).stdout, 'newer', point);
    assert.equal((await cli(home, ['bucket', 'get', 'b/keep/k.txt'])).stdout, 'keep', point);
    assert.deepEqual(await fs.readdir(path.join(home, 'buckets', '.swap')), [], `${point}: journal and displaced tree are gone`);
  }
});

test('a crash after the first rename is also recovered by get, ls and serve, which do not need a writer first', async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'b']);
  await put(home, 'b/a.txt', 'old');
  const src = await tmpDir();
  await fs.writeFile(path.join(src, 'a.txt'), 'new');
  await crashAt(home, 'swap-displaced', src);
  assert.equal(await fs.stat(path.join(home, 'buckets', 'b')).then(() => true, () => false), false, 'the crash left no bucket directory');
  assert.equal((await cli(home, ['bucket', 'get', 'b/a.txt'])).stdout, 'old');
  assert.equal(await fs.readFile(path.join(home, 'buckets', 'b', 'a.txt'), 'utf8'), 'old');
});

test('recovery takes no path from the journal: crafted journals touch nothing outside that bucket\'s own staging and swap entries', async () => {
  const bad = [
    { stage: '' }, // the old format, filled in below
    { token: '..' },
    { token: '../..' },
    { token: '/etc' },
    { token: '../b' },
    { token: 'a/b' },
    { token: '0123456789abcdef/..' },
    { token: '0123456789abcde' }, // too short
    { token: 'ABCDEF0123456789' }, // not lowercase hex
    { token: 7 },
    { token: ['0123456789abcdef'] },
  ];
  for (const [i, journal] of bad.entries()) {
    const home = await newHome();
    await cli(home, ['bucket', 'create', 'b']);
    await cli(home, ['bucket', 'create', 'other']);
    await put(home, 'b/a.txt', 'mine');
    await put(home, 'other/o.txt', 'theirs');
    const root = path.join(home, 'buckets');
    await fs.mkdir(path.join(root, '.staging'), { recursive: true });
    await fs.writeFile(path.join(root, 'sentinel.txt'), 'S');
    await fs.mkdir(path.join(root, '.swap'), { recursive: true });
    const j = i === 0 ? { stage: `${root}/.staging/..` } : journal; // not path.join: that would fold the `..` away
    await fs.writeFile(path.join(root, '.swap', 'b.json'), JSON.stringify(j));
    await fs.writeFile(path.join(root, '.swap', 'other.old'), 'not a tree, but not b\'s either'); // another bucket's entry
    await fs.mkdir(path.join(root, '.staging', 'other.0123456789abcdef')); // another bucket's staged tree, same token
    const r = await cli(home, ['bucket', 'get', 'b/a.txt']);
    assert.equal(r.stdout, 'mine', `${JSON.stringify(j)}: ${r.stderr}`);
    assert.equal((await cli(home, ['bucket', 'put', 'b/x.txt'], 'x')).code, 0, JSON.stringify(j)); // a writer recovers
    assert.equal(await fs.readFile(path.join(root, 'sentinel.txt'), 'utf8'), 'S', `${JSON.stringify(j)}: the buckets root is intact`);
    assert.equal(await fs.readFile(path.join(root, 'other', 'o.txt'), 'utf8'), 'theirs', JSON.stringify(j));
    assert.equal(await fs.readFile(path.join(root, 'b', 'a.txt'), 'utf8'), 'mine', JSON.stringify(j));
    assert.ok(await fs.stat(path.join(root, '.swap', 'other.old')).then(() => true, () => false), `${JSON.stringify(j)}: another bucket's swap entry is untouched`);
    assert.ok(await fs.stat(path.join(root, '.staging', 'other.0123456789abcdef')).then(() => true, () => false), `${JSON.stringify(j)}: another bucket's staged tree is untouched`);
    assert.equal(await fs.stat(path.join(root, '.swap', 'b.json')).then(() => true, () => false), false, `${JSON.stringify(j)}: the journal is consumed`);
  }
});

test('every state of a swap on disk is recovered as the table says, and recovering twice changes nothing', async () => {
  const token = '0123456789abcdef';
  // [journal, bucket dir, old, staged tree], then what must be true afterwards.
  type Want = { dir?: string; old: boolean; journal: boolean; staged: boolean };
  const table: Array<[string, boolean, boolean, boolean, boolean, Want]> = [
    ['no bucket at all', false, false, false, false, { old: false, journal: false, staged: false }],
    ['bucket only', false, true, false, false, { dir: 'D', old: false, journal: false, staged: false }],
    ['bucket and a leftover old, no journal: the old is kept', false, true, true, false, { dir: 'D', old: true, journal: false, staged: false }],
    ['old only, no journal (the journal was lost): put back', false, false, true, false, { dir: 'O', old: false, journal: false, staged: false }],
    ['journal, bucket, no old: the swap never began', true, true, false, true, { dir: 'D', old: false, journal: false, staged: false }],
    ['journal, bucket, old: the swap finished', true, true, true, true, { dir: 'D', old: false, journal: false, staged: false }],
    ['journal, old, no bucket: rolled back', true, false, true, true, { dir: 'O', old: false, journal: false, staged: false }],
    ['journal, staged tree only: the staged tree is placed', true, false, false, true, { dir: 'S', old: false, journal: false, staged: false }],
    ['journal alone', true, false, false, false, { old: false, journal: false, staged: false }],
    ['old only and a staged tree, no journal: the old is put back, the stage is left to the sweep', false, false, true, true, { dir: 'O', old: false, journal: false, staged: true }],
  ];
  for (const [label, journal, dir, old, staged, want] of table) {
    const home = await newHome();
    const store = await Store.open(home);
    const b = Buckets.open(store);
    const root = path.join(home, 'buckets');
    const make = async (p: string, text: string): Promise<void> => {
      await fs.mkdir(p, { recursive: true });
      await fs.writeFile(path.join(p, 'f.txt'), text);
    };
    await fs.mkdir(path.join(root, '.swap'), { recursive: true });
    await fs.mkdir(path.join(root, '.staging'), { recursive: true });
    if (dir) await make(path.join(root, 'b'), 'D');
    if (old) await make(path.join(root, '.swap', 'b.old'), 'O');
    if (staged) await make(path.join(root, '.staging', `b.${token}`), 'S');
    if (journal) await fs.writeFile(path.join(root, '.swap', 'b.json'), JSON.stringify({ token }));
    const state = async (): Promise<string> => {
      const d = await fs.readFile(path.join(root, 'b', 'f.txt'), 'utf8').catch(() => '-');
      const parts = [d, await fs.stat(path.join(root, '.swap', 'b.old')).then(() => 'old', () => '-'), await fs.stat(path.join(root, '.swap', 'b.json')).then(() => 'journal', () => '-'), await fs.stat(path.join(root, '.staging', `b.${token}`)).then(() => 'staged', () => '-')];
      return parts.join(' ');
    };
    await b.recover('b');
    await store.withLock(() => b.recoverLocked('b'));
    const once = await state();
    assert.equal(once, [want.dir ?? '-', want.old ? 'old' : '-', want.journal ? 'journal' : '-', want.staged ? 'staged' : '-'].join(' '), label);
    await store.withLock(() => b.recoverLocked('b'));
    await b.recover('b');
    assert.equal(await state(), once, `${label}: recovering twice changes nothing`);
  }
});

test('a journal that is empty, garbage, random bytes or not UTF-8 still recovers from the directory state', async () => {
  const { randomBytes } = await import('node:crypto');
  const journals: Buffer[] = [Buffer.alloc(0), Buffer.from('not json'), Buffer.from([0xff, 0xfe, 0x00, 0xc3, 0x28]), randomBytes(64), randomBytes(1), Buffer.from('{"token":')];
  for (const [i, j] of journals.entries()) {
    const home = await newHome();
    const b = Buckets.open(await Store.open(home));
    const root = path.join(home, 'buckets');
    await fs.mkdir(path.join(root, '.swap'), { recursive: true });
    await fs.mkdir(path.join(root, '.swap', 'b.old'));
    await fs.writeFile(path.join(root, '.swap', 'b.old', 'f.txt'), 'O');
    await fs.writeFile(path.join(root, '.swap', 'b.json'), j);
    await b.recover('b');
    assert.equal(await fs.readFile(path.join(root, 'b', 'f.txt'), 'utf8'), 'O', `journal ${i}`);
    assert.equal(await fs.stat(path.join(root, '.swap', 'b.json')).then(() => true, () => false), false, `journal ${i}: consumed`);
  }
});

test('the staged copy of unchanged files goes through the guarded open: a link or a FIFO swapped in after the listing is refused', { skip: process.platform === 'win32' }, async () => {
  for (const kind of ['symlink', 'fifo']) {
    const home = await newHome();
    const store = await Store.open(home);
    const b = Buckets.open(store);
    await b.create('b');
    const enc = new TextEncoder();
    for (const n of ['a', 'victim', 'z']) await b.putFile('b', [n], (async function* () { yield enc.encode(n); })(), 0o644, 10);
    const outside = await tmpDir();
    await fs.writeFile(path.join(outside, 'secret'), 'SECRET');
    const { makeFile } = await import('../src/tree.js');
    bucketHooks.beforeRead = async (f) => {
      if (path.basename(f) !== 'victim') return;
      await fs.rm(f);
      if (kind === 'symlink') await fs.symlink(path.join(outside, 'secret'), f);
      else execFileSync('mkfifo', [f]);
    };
    try {
      const outcome = await Promise.race([
        b.apply('b', { writes: [['/a', makeFile(enc.encode('changed'), 'test')]], deleteOthers: false }, { overwrite: true, batch: true }).then(() => 'done', (e: unknown) => (e instanceof SitefileError ? e.code : String(e))),
        new Promise((ok) => setTimeout(() => ok('hung'), 5000)),
      ]);
      assert.match(String(outcome), /^E_(PATH_ESCAPE|NOT_FOUND)$/, kind);
    } finally {
      delete bucketHooks.beforeRead;
    }
    // Nothing of the secret was copied into a placed tree, and the old tree is in place.
    assert.equal(await fs.readFile(path.join(home, 'buckets', 'b', 'a'), 'utf8'), 'a', kind);
    for (const n of (await fs.readdir(path.join(home, 'buckets', 'b'))).filter((x) => x !== 'victim')) assert.notEqual(await fs.readFile(path.join(home, 'buckets', 'b', n), 'utf8').catch(() => ''), 'SECRET', kind);
  }
});

test('the crash switch is not in the shipped code: lib/src has no SITEFILE_TEST_CRASH and no environment variable of that kind', async () => {
  const walk = async (dir: string): Promise<string[]> => (await fs.readdir(dir, { withFileTypes: true })).flatMap((e) => (e.isDirectory() ? [] : [path.join(dir, e.name)]));
  const files: string[] = [];
  for (const d of ['lib/src', 'lib/src/cli']) files.push(...(await walk(path.join(repoRoot, d))).filter((f) => f.endsWith('.js')));
  assert.ok(files.length > 20);
  for (const f of files) assert.ok(!(await fs.readFile(f, 'utf8')).includes('SITEFILE_TEST_CRASH'), f);
});

test('a file that grew after it was listed is not read past its listed size', async () => {
  const dir = await tmpDir();
  const file = path.join(dir, 'f');
  await fs.writeFile(file, 'ab');
  const st = await fs.lstat(file);
  await fs.appendFile(file, 'cdef');
  await assert.rejects(readRegular(file, st, "'f'"), BucketRace);
  await fs.writeFile(file, 'a'); // shrunk
  await assert.rejects(readRegular(file, st, "'f'"), BucketRace);
  await fs.writeFile(file, 'ab');
  const ok = await readRegular(file, await fs.lstat(file), "'f'");
  assert.equal(Buffer.from(ok.bytes).toString(), 'ab');
});

test('reads that are not loadTree (ls, stats, list, get) are not cut by a swap either', async () => {
  const home = await newHome();
  const store = await Store.open(home);
  const b = Buckets.open(store);
  await b.create('b');
  const { makeFile } = await import('../src/tree.js');
  const enc = new TextEncoder();
  await b.putFile('b', ['f.txt'], (async function* () { yield enc.encode('v0'); })(), 0o644, 100);
  let done = false;
  let reads = 0;
  const reader = (async () => {
    while (!done) {
      assert.equal((await b.listFiles('b', [])).length, 1);
      assert.equal((await b.stats('b')).files, 1);
      assert.equal((await b.list()).find((x) => x.name === 'b')?.problem, undefined);
      assert.match(Buffer.from((await b.get('b', ['f.txt'])).bytes).toString(), /^v\d+$/);
      reads++;
    }
  })();
  for (let i = 1; i <= 40; i++) {
    await new Promise((ok) => setTimeout(ok, 6));
    await b.apply('b', { writes: [['/f.txt', makeFile(enc.encode(`v${i}`), 'test')]], deleteOthers: false }, { overwrite: true, batch: true });
  }
  done = true;
  await reader;
  assert.ok(reads > 5, `${reads} rounds of reads`);
});

test('a read serves an intact bucket from a store it cannot write to, and says so when recovery is truly needed', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'b']);
  await put(home, 'b/a.txt', 'mine');
  const root = path.join(home, 'buckets');
  await fs.mkdir(path.join(root, '.swap'), { recursive: true });
  await fs.writeFile(path.join(root, '.swap', 'b.json'), JSON.stringify({ token: '0123456789abcdef' })); // a leftover journal
  await fs.chmod(home, 0o500); // no lock file can be made
  try {
    const r = await cli(home, ['bucket', 'get', 'b/a.txt']);
    assert.equal(r.stdout, 'mine', r.stderr);
    assert.equal((await cli(home, ['bucket', 'ls', 'b', '-q'])).stdout, '/a.txt\n');
    // Now the bucket is really missing, with its tree in .swap: recovery is needed and impossible.
    await fs.chmod(home, 0o700);
    await fs.rename(path.join(root, 'b'), path.join(root, '.swap', 'b.old'));
    await fs.chmod(home, 0o500);
    const bad = await cli(home, ['bucket', 'get', 'b/a.txt']);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /^error\[E_STORE\]: bucket 'b' needs the recovery of an interrupted swap, which needs the store lock: /);
  } finally {
    await fs.chmod(home, 0o700);
  }
  assert.equal((await cli(home, ['bucket', 'get', 'b/a.txt'])).stdout, 'mine', 'and with the lock available the same read recovers it');
});

test('a reader during --batch sees the old tree or the new one, never neither', async () => {
  const home = await newHome();
  const store = await Store.open(home);
  const b = Buckets.open(store);
  await b.create('b');
  const enc = new TextEncoder();
  await b.putFile('b', ['f.txt'], (async function* () { yield enc.encode('v0'); })(), 0o644, 100);
  const file = (text: string) => ({ bytes: enc.encode(text), mode: 0o644, digest: '', origin: 'test' });
  const { makeFile } = await import('../src/tree.js');
  let done = false;
  let reads = 0;
  const seen = new Set<string>();
  const reader = (async () => {
    while (!done) {
      const got = Buffer.from((await b.get('b', ['f.txt'])).bytes).toString();
      const tree = await b.loadTree('b');
      const viaTree = Buffer.from(tree.get('/f.txt')!.bytes).toString();
      assert.match(got, /^v\d+$/);
      assert.match(viaTree, /^v\d+$/);
      seen.add(got);
      reads++;
    }
  })();
  void file;
  for (let i = 1; i <= 40; i++) {
    await new Promise((ok) => setTimeout(ok, 8));
    await b.apply('b', { writes: [['/f.txt', makeFile(enc.encode(`v${i}`), 'test')]], deleteOthers: false }, { overwrite: true, batch: true });
  }
  done = true;
  await reader;
  assert.ok(reads > 10 && seen.size > 1, `the reader ran during the swaps (${reads} reads, ${seen.size} versions)`);
});

test('restore and put <dir> refuse before writing anything when an empty directory is in the way, in every conflict case', async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'src']);
  await put(home, 'src/a.txt', 'first');
  await put(home, 'src/index.html', 'page');
  await put(home, 'src/docs/guide.txt', 'guide');
  assert.equal((await cli(home, ['bucket', 'snapshot', 'src', '-t', 'img:1'])).code, 0);

  // 1. An empty directory where the image has a file.
  await cli(home, ['bucket', 'create', 'dst']);
  await fs.mkdir(path.join(home, 'buckets', 'dst', 'index.html'));
  let before = await diskState(home, 'dst');
  for (const extra of [[], ['--overwrite'], ['--batch'], ['--overwrite', '--batch', '--delete']]) {
    const r = await cli(home, ['bucket', 'restore', 'img:1', 'dst', ...extra]);
    assert.equal(r.stderr, "error[E_CONFLICT]: cannot write '/index.html': it is a directory\n", extra.join(' '));
    assert.deepEqual(await diskState(home, 'dst'), before, `${extra.join(' ')}: byte-identical after the refusal`);
  }
  // 2. An empty directory that differs only in case from where a file goes.
  await fs.rmdir(path.join(home, 'buckets', 'dst', 'index.html'));
  await fs.mkdir(path.join(home, 'buckets', 'dst', 'Docs'));
  before = await diskState(home, 'dst');
  for (const extra of [[], ['--overwrite'], ['--batch']]) {
    const r = await cli(home, ['bucket', 'restore', 'img:1', 'dst', ...extra]);
    assert.equal(r.stderr, "error[E_PATH_COLLISION]: '/docs' differs only in case from '/Docs'; case-insensitive file systems cannot hold both\n", extra.join(' '));
    assert.deepEqual(await diskState(home, 'dst'), before, `${extra.join(' ')}: byte-identical after the refusal`);
  }
  // The same for putting a directory.
  const dir = await tmpDir();
  await fs.mkdir(path.join(dir, 'docs'));
  await fs.writeFile(path.join(dir, 'a.txt'), 'x');
  await fs.writeFile(path.join(dir, 'docs', 'g.txt'), 'x');
  const r = await cli(home, ['bucket', 'put', 'dst', dir, '--overwrite']);
  assert.equal(r.code, 1);
  assert.deepEqual(await diskState(home, 'dst'), before);
});

test('one planted link makes that bucket say so, not every bucket fail: ls lists the others, and restore, put <dir> and snapshot refuse with the same sentence', { skip: process.platform === 'win32' }, async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'good']);
  await put(home, 'good/index.html', 'fine');
  await cli(home, ['bucket', 'create', 'bad']);
  await put(home, 'bad/index.html', 'fine');
  const outside = await tmpDir();
  await fs.symlink(outside, path.join(home, 'buckets', 'bad', 'planted'));
  const sentence = `bucket 'bad' has a link at /planted: remove it with "sitefile bucket rm bad/planted"`;
  let r = await cli(home, ['bucket', 'ls']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^NAME +FILES +SIZE +CREATED\nbad +- +- +.*\ngood +1 +4B +/);
  assert.equal(r.stderr, `warning: ${sentence}\n`);
  const json = JSON.parse((await cli(home, ['bucket', 'ls', '--json'])).stdout) as Array<{ name: string; files: number; problem?: string }>;
  assert.deepEqual(json.map((b) => [b.name, b.files, b.problem]), [['bad', 0, sentence], ['good', 1, undefined]]);
  await fs.writeFile(path.join(outside, 'x.txt'), 'x');
  const src = await tmpDir();
  await fs.writeFile(path.join(src, 'n.txt'), 'n');
  assert.equal((await cli(home, ['bucket', 'snapshot', 'good', '-t', 'g:1'])).code, 0);
  for (const args of [['bucket', 'restore', 'g:1', 'bad'], ['bucket', 'put', 'bad', src], ['bucket', 'snapshot', 'bad', '-t', 'b:1'], ['bucket', 'ls', 'bad'], ['serve', '-d', 'bucket:bad']]) {
    r = await cli(home, args);
    assert.equal(r.stderr, `error[E_PATH_ESCAPE]: ${sentence}\n`, args.join(' '));
  }
  assert.equal((await cli(home, ['bucket', 'rm', 'bad'])).code, 1, 'a bucket with a link and files still needs -f');
  assert.equal((await cli(home, ['bucket', 'rm', 'bad/planted'])).code, 0, 'the sentence names the way out');
  r = await cli(home, ['bucket', 'ls']);
  assert.equal(r.stderr, '');
  assert.equal((await cli(home, ['bucket', 'put', 'bad', src])).code, 0);
  assert.deepEqual(await fs.readdir(outside), ['x.txt']);
});

test('a hard link makes the bucket say so in ls, with the same sentence', { skip: process.platform === 'win32' }, async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'bad']);
  await put(home, 'bad/a.txt', 'a');
  const outside = await tmpDir();
  await fs.writeFile(path.join(outside, 's.txt'), 's');
  await fs.link(path.join(outside, 's.txt'), path.join(home, 'buckets', 'bad', 'hard.txt'));
  const r = await cli(home, ['bucket', 'ls']);
  assert.equal(r.code, 0);
  assert.equal(r.stderr, `warning: bucket 'bad' has a link at /hard.txt: remove it with "sitefile bucket rm bad/hard.txt"\n`);
});

test('snapshot leaves hidden files out by default, so a snapshot served from an image never serves a dotfile', async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'b']);
  await put(home, 'b/index.html', 'page');
  await put(home, 'b/.env', 'TOKEN=1');
  await put(home, 'b/.git/config', '[core]');
  await put(home, 'b/sub/.secret', 's');
  await put(home, 'b/.well-known/security.txt', 'contact');
  const r = await cli(home, ['bucket', 'snapshot', 'b', '-t', 'b:1']);
  assert.equal(r.stdout.replace(/[0-9a-f]{12}/, 'ID'), 'Tagged b:1 ID (2 files)\n');
  assert.equal(r.stderr, 'warning: left out 3 hidden files (/.env, /.git/config, /sub/.secret); --include-hidden puts them in the image, which serves every file it holds\n');
  const serve = async (image: string, target: string): Promise<number> => {
    const a = await cli(home, ['serve', image, '--respond-stdin'], JSON.stringify([{ method: 'GET', target }]));
    return (JSON.parse(a.stdout) as Array<{ status: number }>)[0]!.status;
  };
  for (const t of ['/.env', '/.git/config', '/sub/.secret']) assert.equal(await serve('b:1', t), 404, t);
  assert.equal(await serve('b:1', '/.well-known/security.txt'), 200);
  assert.equal(await serve('b:1', '/'), 200);
  // Opting in puts them in the image, and the image then serves them: that is what the flag and its warning are for.
  assert.equal((await cli(home, ['bucket', 'snapshot', 'b', '-t', 'b:2', '--include-hidden'])).code, 0);
  assert.equal(await serve('b:2', '/.env'), 200);
});

test('snapshot of a bucket equals build of the recipe that copies its files without the hidden ones', async () => {
  const home = await newHome();
  const ctx = path.join(await tmpDir(), 'site');
  await fs.mkdir(path.join(ctx, 'files', '.well-known'), { recursive: true });
  await fs.mkdir(path.join(ctx, 'files', 'sub', '.cache'), { recursive: true });
  for (const [p, c] of Object.entries({ 'index.html': 'i', '.env': 'e', '.well-known/s.txt': 's', 'sub/a.css': 'a', 'sub/.dot': 'd', 'sub/.cache/x': 'x' })) await fs.writeFile(path.join(ctx, 'files', p), c);
  await fs.writeFile(path.join(ctx, 'Sitefile'), "FROM scratch\nCOPY --exclude=.* --exclude=!.well-known ./files/ /\nEXPORT /\n");
  assert.equal((await cli(home, ['build', ctx, '-t', 'site:built'])).code, 0);
  await cli(home, ['bucket', 'create', 'site']);
  assert.equal((await cli(home, ['bucket', 'put', 'site', path.join(ctx, 'files')])).code, 0);
  assert.equal((await cli(home, ['bucket', 'snapshot', 'site', '-t', 'site:snap'])).code, 0);
  const refs = await (await Store.open(home)).refs();
  assert.equal(refs['site:snap'], refs['site:built']);
});

test('a large bucket: a reload reads only the files that changed and shares the rest, and a size cap is a clear error before any read', async () => {
  const home = await newHome();
  const store = await Store.open(home);
  const b = Buckets.open(store);
  await b.create('big');
  const enc = new TextEncoder();
  for (let i = 0; i < 20; i++) await b.putFile('big', ['d', `f${i}.txt`], (async function* () { yield enc.encode(`file ${i}`); })(), 0o644, 100);
  const cache: BucketReadCache = new Map();
  const reads = (): number => bucketStats.fileReads;
  let r0 = reads();
  const t1 = await b.loadTree('big', [], { cache });
  assert.equal(reads() - r0, 20, 'the first load reads every file');
  r0 = reads();
  const t2 = await b.loadTree('big', [], { cache });
  assert.equal(reads() - r0, 0, 'an unchanged bucket reads no file');
  for (const [p, n] of t1.entries()) assert.equal(t2.get(p)!.bytes, n.bytes, `${p} is the same bytes, not a copy`);
  await b.putFile('big', ['d', 'f3.txt'], (async function* () { yield enc.encode('changed!'); })(), 0o644, 100);
  r0 = reads();
  const t3 = await b.loadTree('big', [], { cache });
  assert.equal(reads() - r0, 1, 'one changed file, one read');
  assert.equal(Buffer.from(t3.get('/d/f3.txt')!.bytes).toString(), 'changed!');
  assert.equal(t3.get('/d/f4.txt')!.bytes, t2.get('/d/f4.txt')!.bytes);
  r0 = reads();
  const e = await code(b.loadTree('big', [], { maxBytes: 10 }));
  assert.equal(e.code, 'E_TOO_LARGE');
  assert.match(e.message, /^bucket:big holds \d+ bytes, more than the limit of 10 \(--max-bytes raises it\)$/);
  assert.equal(reads() - r0, 0, 'nothing is read once the listing shows it is too big');
});

test('--max-bytes caps serve, snapshot and restore with a clear error', async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'b']);
  await put(home, 'b/index.html', '0123456789');
  assert.equal((await cli(home, ['bucket', 'snapshot', 'b', '-t', 'b:1'])).code, 0);
  let r = await cli(home, ['bucket', 'snapshot', 'b', '-t', 'b:2', '--max-bytes', '5']);
  assert.equal(r.stderr, 'error[E_TOO_LARGE]: bucket:b holds 10 bytes, more than the limit of 5 (--max-bytes raises it)\n');
  r = await cli(home, ['serve', '-d', '--max-bytes', '5', 'bucket:b']);
  assert.equal(r.stderr, 'error[E_TOO_LARGE]: bucket:b holds 10 bytes, more than the limit of 5 (--max-bytes raises it)\n');
  r = await cli(home, ['bucket', 'restore', 'b:1', 'c', '--max-bytes', '5']);
  assert.equal(r.stderr, 'error[E_TOO_LARGE]: the image holds 10 bytes, more than the limit of 5 (--max-bytes raises it)\n');
  assert.equal((await cli(home, ['serve', '--max-bytes', '5', 'b:1'])).code, 2);
  r = await cli(home, ['serve', '-d', '--max-bytes', '10', 'bucket:b']);
  assert.equal(r.code, 0, r.stderr);
});

test('a FIFO swapped in after the listing cannot hang a read (the open does not block), and a planted FIFO is refused', { skip: process.platform === 'win32' }, async () => {
  const dir = await tmpDir();
  const file = path.join(dir, 'f');
  await fs.writeFile(file, 'x');
  const st = await fs.lstat(file);
  await fs.rm(file);
  execFileSync('mkfifo', [file]);
  const outcome = await Promise.race([readRegular(file, st, "'f'").then(() => 'read', (e: unknown) => (e instanceof BucketRace ? 'refused' : String(e))), new Promise((ok) => setTimeout(() => ok('hung'), 3000))]);
  assert.equal(outcome, 'refused');
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'b']);
  execFileSync('mkfifo', [path.join(home, 'buckets', 'b', 'pipe')]);
  const r = await cli(home, ['bucket', 'ls', 'b']);
  assert.match(r.stderr, /^error\[E_UNSUPPORTED_FILE\]: 'bucket:b\/pipe' is not a regular file or directory/);
});

test('a file that vanishes while the bucket is read is looked at again, and a follower retries a failed reload', async () => {
  const home = await newHome();
  const store = await Store.open(home);
  const b = Buckets.open(store);
  await b.create('b');
  const enc = new TextEncoder();
  for (const n of ['a', 'b', 'c']) await b.putFile('b', [n], (async function* () { yield enc.encode(n); })(), 0o644, 10);
  let hits = 0;
  bucketHooks.beforeRead = async (f) => {
    if (path.basename(f) === 'b' && hits++ === 0) await fs.rm(f); // mid-scan ENOENT, once
  };
  try {
    const t = await b.loadTree('b');
    assert.deepEqual(t.entries().map(([p]) => p), ['/a', '/c'], 'the second look finds the file gone and lists the rest');
  } finally {
    delete bucketHooks.beforeRead;
  }
  // The follower: a reload that fails is tried again without any change, and the error is reported once.
  let calls = 0;
  const errors: unknown[] = [];
  const stop = followBucket(store, { kind: 'bucket', name: 'b' }, {
    pollMs: 20,
    retryMs: 60,
    reload: async () => {
      if (++calls === 2) throw new SitefileError('E_NOT_FOUND', 'a file vanished');
    },
    onError: (e) => errors.push(e),
  });
  for (let i = 0; i < 100 && calls < 1; i++) await new Promise((ok) => setTimeout(ok, 20)); // the first look has been made
  await fs.writeFile(path.join(home, 'buckets', 'b', 'a'), 'changed'); // a change: the second call, which fails
  for (let i = 0; i < 100 && calls < 3; i++) await new Promise((ok) => setTimeout(ok, 30));
  stop();
  assert.ok(calls >= 3, `the failed reload was retried (${calls} calls)`);
  assert.equal(errors.length, 1);
});

// ---------------------------------------------------------------- round three: rm, sweep, flush, names, modes, public surface

test('bucket rm cannot resurrect a bucket: whatever step of rm a crash stops at, create afterwards never brings the old tree back', async () => {
  for (const point of ['rm-cleaned', 'rm-displaced', 'none'] as const) {
    const home = await newHome();
    const store = await Store.open(home);
    const b = Buckets.open(store);
    await b.create('b');
    const root = path.join(home, 'buckets');
    await put(home, 'b/f.txt', 'NEW');
    // The "no journal, bucket, leftover old" row: a finished swap whose cleanup did not happen.
    await fs.mkdir(path.join(root, '.swap', 'b.old'), { recursive: true });
    await fs.writeFile(path.join(root, '.swap', 'b.old', 'f.txt'), 'OLD');
    // Even a journal and a staged tree of the bucket go with it.
    await fs.writeFile(path.join(root, '.swap', 'b.json'), JSON.stringify({ token: '0123456789abcdef' }));
    await fs.mkdir(path.join(root, '.staging', 'b.0123456789abcdef'), { recursive: true });
    bucketHooks.crash = (p) => {
      if (p === point) throw new SwapCrash('crash');
    };
    try {
      if (point === 'none') await b.remove('b');
      else await assert.rejects(b.remove('b'), SwapCrash);
    } finally {
      delete bucketHooks.crash;
    }
    // Whatever runs next (a listing, a read, create) must not find the old tree.
    await cli(home, ['bucket', 'ls']);
    const created = await cli(home, ['bucket', 'create', 'b']);
    const text = async (): Promise<string[]> => (await fs.readdir(path.join(root, 'b')).catch(() => [])).sort();
    if (created.code === 0) assert.deepEqual(await text(), [], `${point}: a new bucket is empty`);
    else {
      assert.match(created.stderr, /already exists/, point);
      assert.equal((await cli(home, ['bucket', 'get', 'b/f.txt'])).stdout, 'NEW', `${point}: the intact bucket, not the displaced one`);
    }
    for (const f of await fs.readdir(path.join(root, 'b')).catch(() => [])) assert.notEqual(await fs.readFile(path.join(root, 'b', f), 'utf8').catch(() => ''), 'OLD', point);
  }
});

test('the sweep never takes another bucket\'s staged tree, even aged: create B recovers A first', async () => {
  const home = await newHome();
  const root = path.join(home, 'buckets');
  await cli(home, ['bucket', 'create', 'seed']);
  const token = '0123456789abcdef';
  // Bucket a: "journal, no directory, no old, a staged tree" (roll forward), waiting to be recovered.
  await fs.mkdir(path.join(root, '.swap'), { recursive: true });
  await fs.writeFile(path.join(root, '.swap', 'a.json'), JSON.stringify({ token }));
  await fs.mkdir(path.join(root, '.staging', `a.${token}`), { recursive: true });
  await fs.writeFile(path.join(root, '.staging', `a.${token}`, 'f.txt'), 'STAGED');
  // Another bucket's entry with the same token, and an unrelated old one.
  await fs.mkdir(path.join(root, '.staging', `c.${token}`), { recursive: true });
  await fs.mkdir(path.join(root, '.staging', 'zombie.ffffffffffffffff'), { recursive: true });
  const old = new Date(Date.now() - 2 * 3_600_000);
  for (const n of await fs.readdir(path.join(root, '.staging'))) await fs.utimes(path.join(root, '.staging', n), old, old);
  assert.equal((await cli(home, ['bucket', 'create', 'bb'])).code, 0);
  assert.equal((await cli(home, ['bucket', 'get', 'a/f.txt'])).stdout, 'STAGED', 'a rolled forward to its staged tree');
  assert.equal(await fs.stat(path.join(root, '.staging', `c.${token}`)).then(() => true, () => false), false, 'no journal names c, so its aged staged tree is swept');
  assert.equal(await fs.stat(path.join(root, '.staging', 'zombie.ffffffffffffffff')).then(() => true, () => false), false, 'an unowned aged staged tree is swept');
  // A journaled bucket's staged tree is recovered first, and what a journal names is never swept.
  await fs.mkdir(path.join(root, '.staging', `d.${token}`), { recursive: true });
  await fs.writeFile(path.join(root, '.staging', `d.${token}`, 'f.txt'), 'D');
  await fs.writeFile(path.join(root, '.swap', 'd.json'), JSON.stringify({ token }));
  await fs.utimes(path.join(root, '.staging', `d.${token}`), old, old);
  assert.equal((await cli(home, ['bucket', 'create', 'ee'])).code, 0);
  assert.equal((await cli(home, ['bucket', 'get', 'd/f.txt'])).stdout, 'D');
});

test('a failed flush stops the swap before its first rename and leaves the bucket as it was', async () => {
  for (const failing of ['staging', 'swap', 'file']) {
    const home = await newHome();
    const store = await Store.open(home);
    const b = Buckets.open(store);
    await b.create('b');
    await put(home, 'b/a.txt', 'old');
    await put(home, 'b/k.txt', 'keep');
    const before = await diskState(home, 'b');
    const { makeFile } = await import('../src/tree.js');
    bucketHooks.flush = (p) => {
      const hit = failing === 'staging' ? path.basename(p) === '.staging' : failing === 'swap' ? path.basename(p) === '.swap' : p.endsWith(`${path.sep}a.txt`) && p.includes('.staging');
      if (hit) throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' });
    };
    try {
      await assert.rejects(b.apply('b', { writes: [['/a.txt', makeFile(new TextEncoder().encode('new'), 'test')]], deleteOthers: false }, { overwrite: true, batch: true }), /EIO/, failing);
    } finally {
      delete bucketHooks.flush;
    }
    assert.deepEqual(await diskState(home, 'b'), before, `${failing}: the bucket is as it was`);
    assert.deepEqual(await fs.readdir(path.join(home, 'buckets', '.swap')).catch(() => []), [], `${failing}: no journal, no displaced tree`);
    assert.deepEqual((await fs.readdir(path.join(home, 'buckets', '.staging')).catch(() => [])).filter((n) => n.startsWith('b.')), [], `${failing}: no staged tree`);
    // And with working flushes the same swap goes through.
    await b.apply('b', { writes: [['/a.txt', makeFile(new TextEncoder().encode('new'), 'test')]], deleteOthers: false }, { overwrite: true, batch: true });
    assert.equal((await cli(home, ['bucket', 'get', 'b/a.txt'])).stdout, 'new');
  }
});

test('the journal is private (0600) and the staged tree is named for its bucket', { skip: process.platform === 'win32' }, async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'b']);
  await put(home, 'b/a.txt', 'old');
  const src = await tmpDir();
  await fs.writeFile(path.join(src, 'a.txt'), 'new');
  await crashAt(home, 'swap-journal', src);
  const j = path.join(home, 'buckets', '.swap', 'b.json');
  assert.equal((await fs.stat(j)).mode & 0o777, 0o600);
  const token = (JSON.parse(await fs.readFile(j, 'utf8')) as { token: string }).token;
  assert.match(token, /^[a-f0-9]{32}$/);
  assert.deepEqual(await fs.readdir(path.join(home, 'buckets', '.staging')), [`b.${token}`]);
});

test('the test seams are not part of the package: no entry point exports them, and the exports map names no bucket module', async () => {
  const index = (await import('../src/index.js')) as Record<string, unknown>;
  const handler = (await import('../src/site-handler.js')) as Record<string, unknown>;
  for (const name of ['bucketHooks', 'SwapCrash', 'bucketStats', 'readRegular', 'BucketRace', 'Buckets', 'scanDirectory']) {
    assert.ok(!(name in index), `index exports ${name}`);
    assert.ok(!(name in handler), `site-handler exports ${name}`);
  }
  const pkg = JSON.parse(await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8')) as { exports: Record<string, unknown> };
  assert.deepEqual(Object.keys(pkg.exports).sort(), ['.', './site-handler']);
});

// ---------------------------------------------------------------- round four: one bad entry must not block the store

const unix = { skip: process.platform === 'win32' || process.getuid?.() === 0 ? 'needs permissions that root and Windows ignore' : false };

test('an undeletable scratch entry is warned about once and does not stop create or put on any bucket', unix, async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'one']);
  const root = path.join(home, 'buckets');
  const stuck = [path.join(root, '.tmp', 'abcdef0123456789'), path.join(root, '.staging', 'zombie.ffffffffffffffff')];
  const old = new Date(Date.now() - 2 * 3_600_000);
  for (const d of stuck) {
    await fs.mkdir(d, { recursive: true });
    await fs.writeFile(path.join(d, 'x'), 'x');
    await fs.utimes(d, old, old);
    await fs.chmod(d, 0o500); // its file cannot be unlinked
  }
  try {
    const r = await cli(home, ['bucket', 'create', 'two']);
    assert.equal(r.code, 0, r.stderr);
    for (const d of stuck) assert.ok(r.stderr.includes(`warning: cannot remove the old scratch entry '${d}': `), `${d}: ${r.stderr}`);
    assert.equal(r.stderr.split('\n').filter((l) => l.startsWith('warning:')).length, 2, 'once per entry');
    const p = await cli(home, ['bucket', 'put', 'one/f.txt'], 'x');
    assert.equal(p.code, 0, p.stderr);
    const b = await cli(home, ['bucket', 'put', 'one', await tmpDir(), '--batch']);
    assert.equal(b.code, 0, b.stderr);
  } finally {
    for (const d of stuck) await fs.chmod(d, 0o700).catch(() => undefined);
  }
});

test('bucket ls reports a swap entry it cannot use as a problem of that entry and lists the rest', async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'good']);
  const root = path.join(home, 'buckets');
  await fs.mkdir(path.join(root, '.swap'), { recursive: true });
  const long = 'x'.repeat(70);
  await fs.writeFile(path.join(root, '.swap', `${long}.json`), '{}');
  await fs.writeFile(path.join(root, '.swap', `${long}.old`), '');
  const r = await cli(home, ['bucket', 'ls', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const list = JSON.parse(r.stdout) as Array<{ name: string; problem?: string }>;
  assert.ok(list.some((b) => b.name === 'good' && b.problem === undefined));
  const bad = list.filter((b) => b.problem !== undefined);
  assert.equal(bad.length, 2);
  assert.match(bad[0]!.problem!, /does not name a bucket: remove it by hand from /);
  assert.equal((await cli(home, ['bucket', 'ls'])).code, 0);
});

test('bucket ls lists the others when the recovery of one bucket fails', unix, async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'good']);
  const root = path.join(home, 'buckets');
  await fs.mkdir(path.join(root, '.swap', 'a.old'), { recursive: true }); // a bucket displaced by a swap that crashed
  await fs.writeFile(path.join(root, '.swap', 'a.old', 'f.txt'), 'A');
  await fs.chmod(root, 0o500); // putting it back is impossible
  try {
    const r = await cli(home, ['bucket', 'ls', '--json']);
    assert.equal(r.code, 0, r.stderr);
    const list = JSON.parse(r.stdout) as Array<{ name: string; problem?: string }>;
    assert.ok(list.some((b) => b.name === 'good' && b.problem === undefined));
    assert.match(list.find((b) => b.name === 'a')?.problem ?? '', /^bucket 'a' cannot be recovered from an interrupted swap: /);
  } finally {
    await fs.chmod(root, 0o700);
  }
  assert.equal((await cli(home, ['bucket', 'get', 'a/f.txt'])).stdout, 'A', 'with the store writable the same entry recovers');
});

test('bucket rm removes a planted link (never its target) so the name is usable again', { skip: process.platform === 'win32' }, async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'b']);
  const outside = await tmpDir();
  await fs.writeFile(path.join(outside, 'keep.txt'), 'KEEP');
  await fs.rm(path.join(home, 'buckets', 'b'), { recursive: true });
  await fs.symlink(outside, path.join(home, 'buckets', 'b'));
  assert.equal((await cli(home, ['bucket', 'get', 'b/keep.txt'])).code, 1);
  const r = await cli(home, ['bucket', 'rm', 'b']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, 'Removed bucket b (a link; what it pointed at was not touched)\n');
  assert.equal(await fs.readFile(path.join(outside, 'keep.txt'), 'utf8'), 'KEEP');
  assert.equal((await cli(home, ['bucket', 'create', 'b'])).code, 0);
  assert.deepEqual(await fs.readdir(path.join(home, 'buckets', 'b')), []);
});

test('rm -f says what a running server keeps before it removes, and a late failure says the bucket IS removed and what is left where', unix, async () => {
  const home = await newHome();
  await cli(home, ['bucket', 'create', 'b']);
  await put(home, 'b/d/x.txt', 'x');
  const served = await cli(home, ['serve', '-d', '--name', 'web', 'bucket:b']);
  assert.equal(served.code, 0, served.stderr);
  const inner = path.join(home, 'buckets', 'b', 'd');
  await fs.chmod(inner, 0o500); // the final deletion of the renamed tree will fail
  try {
    const r = await cli(home, ['bucket', 'rm', '-f', 'b']);
    assert.equal(r.code, 1);
    const lines = r.stderr.split('\n');
    assert.match(lines[0]!, /^warning: web \([0-9a-f]{12}\) serves bucket 'b': it keeps its last copy/, 'the warning comes first');
    assert.match(lines[1]!, /^error\[E_STORE\]: bucket 'b' IS removed, but its files are left in '.*\.tmp\/[0-9a-f]+' \(delete that directory by hand/);
    assert.equal(await fs.stat(path.join(home, 'buckets', 'b')).then(() => true, () => false), false);
    const left = /left in '([^']+)'/.exec(r.stderr)![1]!;
    assert.ok(await fs.stat(left).then(() => true, () => false));
    assert.equal((await cli(home, ['bucket', 'create', 'again'])).code, 0, 'the store is not blocked');
  } finally {
    for (const n of await fs.readdir(path.join(home, 'buckets', '.tmp')).catch(() => [] as string[])) await fs.chmod(path.join(home, 'buckets', '.tmp', n, 'd'), 0o700).catch(() => undefined);
  }
});

test('a staged file is flushed before it gets its final mode (a read-only file cannot be flushed on Windows)', { skip: process.platform === 'win32' }, async () => {
  const home = await newHome();
  const store = await Store.open(home);
  const b = Buckets.open(store);
  await b.create('b');
  const enc = new TextEncoder();
  await b.putFile('b', ['keep.txt'], (async function* () { yield enc.encode('k'); })(), 0o755, 10);
  const { makeFile } = await import('../src/tree.js');
  const modes: Array<[string, number]> = [];
  bucketHooks.flush = (p) => {
    if (p.includes(`${path.sep}.staging${path.sep}`) && !p.endsWith('.staging') && /\.[a-z]+$/.test(p)) modes.push([p, fsSync.statSync(p).mode & 0o777]);
  };
  try {
    await b.apply('b', { writes: [['/new.txt', makeFile(enc.encode('n'), 'test', 0o755)]], deleteOthers: false }, { overwrite: true, batch: true });
  } finally {
    delete bucketHooks.flush;
  }
  assert.equal(modes.length, 2, 'one flush per staged file (copied and written)');
  for (const [p, m] of modes) assert.equal(m, 0o600, `${p} was flushed before its final mode`);
  assert.equal((await fs.stat(path.join(home, 'buckets', 'b', 'new.txt'))).mode & 0o777, 0o755);
  assert.equal((await fs.stat(path.join(home, 'buckets', 'b', 'keep.txt'))).mode & 0o777, 0o755);
});
