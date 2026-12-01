// The Node adapter around the site handler (`createSiteServer`): what it must do BEFORE the handler runs, and that it
// does not copy a body the handler streams.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Writable } from 'node:stream';
import { makeFile, Tree } from '../src/tree.js';
import { BasicAuth, makeVerifier } from '../src/serve-auth.js';
import { closeServer, createSiteServer, listen, LiveReload, parseCidr } from '../src/server.js';
import { cliPath, tmpDir } from './helpers/cli.js';

const enc = (s: string) => new TextEncoder().encode(s);
const treeOf = (files: Record<string, string | Uint8Array>): Tree =>
  Tree.fromFiles(Object.entries(files).map(([p, c]) => [p, makeFile(typeof c === 'string' ? enc(c) : c, 't')] as const));

// ---- the order: IP rules, Host, authentication, then the handler

/** A response object that records what the adapter writes, with the few `ServerResponse` members it uses. */
class FakeResponse extends Writable {
  status = 0;
  headers: Record<string, unknown> = {};
  hints: unknown[] = [];
  chunks: Buffer[] = [];
  headersSent = false;
  finished = new Promise<void>((resolve) => this.once('finish', resolve));
  writeHead(status: number, headers: Record<string, unknown>): this {
    this.status = status;
    this.headers = headers;
    this.headersSent = true;
    return this;
  }
  writeEarlyHints(hints: unknown): void {
    this.hints.push(hints);
  }
  override _write(chunk: Uint8Array, _encoding: string, done: () => void): void {
    this.chunks.push(Buffer.from(chunk));
    done();
  }
}

interface Ask {
  readonly method?: string;
  readonly url: string;
  readonly headers?: Record<string, string>;
  readonly remote?: string;
}

/** Run one request through the server's request listener, as if it came from `remote`. */
async function ask(server: http.Server, r: Ask): Promise<{ status: number; headers: Record<string, unknown>; body: string; hints: unknown[] }> {
  const headers = Object.fromEntries(Object.entries({ host: '127.0.0.1:1', ...(r.headers ?? {}) }).map(([k, v]) => [k.toLowerCase(), v]));
  const req = { method: r.method ?? 'GET', url: r.url, headers, socket: { remoteAddress: r.remote ?? '127.0.0.1' }, httpVersionMajor: 1, httpVersionMinor: 1, on: () => req };
  const res = new FakeResponse();
  (server.listeners('request')[0] as (req: unknown, res: unknown) => void)(req, res);
  await Promise.race([res.finished, new Promise((resolve) => setTimeout(resolve, 250))]);
  return { status: res.status, headers: res.headers, body: Buffer.concat(res.chunks).toString(), hints: res.hints };
}

/** A tree that counts every lookup, so a refused request can be shown to have read nothing. */
function countingTree(files: Record<string, string | Uint8Array>): { tree: Tree; lookups: () => number } {
  const inner = treeOf(files);
  let n = 0;
  const wrap = <F extends (...args: never[]) => unknown>(f: F): F => ((...args: never[]) => (n++, f.apply(inner, args))) as F;
  const tree = { get: wrap(inner.get), isFile: wrap(inner.isFile), isDirectory: wrap(inner.isDirectory), entries: wrap(inner.entries) } as unknown as Tree;
  return { tree, lookups: () => n };
}

const SITE = {
  '/index.html': '<h1>home</h1>',
  '/v.txt': '0123456789',
  '/big.js': 'x'.repeat(2000),
  '/big.js.br': 'BR',
  '/hints.html': '<h1>hints</h1>',
  '/404.html': '<h1>gone</h1>',
  '/_redirects': '/old /new 301\n',
  '/_headers': '/hints.html\n  Link: </a.css>; rel=preload; as=style\n',
};

/** Every kind of answer the handler can give, and the live-reload endpoints the adapter answers itself. */
const KINDS: ReadonlyArray<{ name: string; req: Ask; ok: number }> = [
  { name: 'a page', req: { url: '/' }, ok: 200 },
  { name: 'the 404 page', req: { url: '/nope' }, ok: 404 },
  { name: 'a redirect', req: { url: '/old' }, ok: 301 },
  { name: 'a precompressed sidecar', req: { url: '/big.js', headers: { 'accept-encoding': 'br' } }, ok: 200 },
  { name: 'a byte range', req: { url: '/v.txt', headers: { range: 'bytes=2-4' } }, ok: 206 },
  { name: 'HEAD', req: { method: 'HEAD', url: '/v.txt' }, ok: 200 },
  { name: 'OPTIONS', req: { method: 'OPTIONS', url: '/anything' }, ok: 204 },
  { name: 'a method that is not allowed', req: { method: 'DELETE', url: '/' }, ok: 405 },
  { name: 'a page with early hints', req: { url: '/hints.html' }, ok: 200 },
  { name: 'the reload client script', req: { url: '/__sitefile/reload.js' }, ok: 200 },
  { name: 'the reload event stream (HEAD)', req: { method: 'HEAD', url: '/__sitefile/reload' }, ok: 200 },
  { name: 'the reload event stream', req: { url: '/__sitefile/reload' }, ok: 200 },
  { name: 'the console endpoint', req: { method: 'POST', url: '/__sitefile/console' }, ok: 403 },
  { name: 'an absolute-form target', req: { url: 'http://x.test/v.txt' }, ok: 200 },
];

test('the adapter applies IP rules, then Host, then authentication, before the handler reads anything, for every answer', async () => {
  const auth = new BasicAuth([{ user: 'u', verifier: makeVerifier('pw', undefined, 1000) }]);
  const goodAuth = `Basic ${Buffer.from('u:pw').toString('base64')}`;
  const touched: string[] = [];
  const counted = countingTree(SITE);
  const live = new LiveReload();
  const server = createSiteServer(counted.tree, {
    cors: true,
    auth,
    allowedHosts: ['good.test'],
    ipRules: { allow: [], deny: [parseCidr('203.0.113.0/24')!] },
    liveReload: live,
    lastModified: () => (touched.push('lastModified'), 1_700_000_000),
    content: { read: (p) => (touched.push(`read ${p}`), undefined) },
    log: () => undefined,
    quiet: true,
  });
  const base = (r: Ask, extra: Record<string, string>, remote: string): Ask => ({ ...r, remote, headers: { ...(r.headers ?? {}), ...extra } });
  try {
    // control: with everything in order every kind is answered, and the handler did read the tree
    for (const k of KINDS) {
      const before = counted.lookups();
      const r = await ask(server, base(k.req, { host: 'good.test', authorization: goodAuth }, '198.51.100.7'));
      assert.equal(r.status, k.ok, `${k.name}: answered`);
      if (!k.name.startsWith('the reload') && !['the console endpoint', 'OPTIONS', 'a method that is not allowed'].includes(k.name)) assert.ok(counted.lookups() > before, `${k.name}: the handler read the tree`);
      if (k.name === 'a page with early hints') assert.equal(r.hints.length, 1, 'early hints are sent to a client that is let in');
    }
    // the same requests, each refused in the order IP rules, Host, authentication
    const refusals: ReadonlyArray<{ why: string; extra: Record<string, string>; remote: string; status: number; body: RegExp; header?: string }> = [
      { why: 'a denied address (with a bad Host and no credentials too)', extra: { host: 'evil.test' }, remote: '203.0.113.9', status: 403, body: /<h1>403 Forbidden<\/h1>\n$/ },
      { why: 'a denied address (with good Host and credentials)', extra: { host: 'good.test', authorization: goodAuth }, remote: '203.0.113.9', status: 403, body: /<h1>403 Forbidden<\/h1>\n$/ },
      { why: 'a Host that is not allowed (no credentials)', extra: { host: 'evil.test' }, remote: '198.51.100.7', status: 403, body: /answers requests for localhost and IP addresses only/ },
      { why: 'a Host that is not allowed (good credentials)', extra: { host: 'evil.test', authorization: goodAuth }, remote: '198.51.100.7', status: 403, body: /answers requests for localhost and IP addresses only/ },
      { why: 'no credentials', extra: { host: 'good.test' }, remote: '198.51.100.7', status: 401, body: /<h1>401 Unauthorized<\/h1>/, header: 'www-authenticate' },
      { why: 'wrong credentials', extra: { host: 'good.test', authorization: 'Basic dTp3cm9uZw==' }, remote: '198.51.100.7', status: 401, body: /<h1>401 Unauthorized<\/h1>/, header: 'www-authenticate' },
    ];
    for (const refusal of refusals) {
      for (const k of KINDS) {
        const lookups = counted.lookups();
        touched.length = 0;
        const streams = live.size;
        const r = await ask(server, base(k.req, refusal.extra, refusal.remote));
        const label = `${k.name} from ${refusal.why}`;
        assert.equal(r.status, refusal.status, label);
        if (k.req.method !== 'HEAD') assert.match(r.body, refusal.body, label);
        if (refusal.header !== undefined) assert.ok(refusal.header in r.headers, label);
        assert.equal(counted.lookups(), lookups, `${label}: the handler read the tree`);
        assert.deepEqual(touched, [], `${label}: the handler read contents or timestamps`);
        assert.deepEqual(r.hints, [], `${label}: early hints before a refusal`);
        assert.equal(live.size, streams, `${label}: an event stream was attached`);
        assert.equal(r.headers['content-encoding'], undefined, label);
        assert.equal(r.headers['etag'], undefined, label);
      }
    }
  } finally {
    for (const c of (live as unknown as { clients: Map<Writable, unknown> }).clients.keys()) c.destroy();
  }
});

// ---- --throttle streams, it does not copy

test('under --throttle a large file and a range of it are streamed in slices, never read into one buffer', async () => {
  const size = 64 * 1024 * 1024;
  const bytes = new Uint8Array(size).map((_, i) => i % 251);
  const tree = Tree.fromFiles([['/big.bin', makeFile(bytes, 't')]]);
  // 1 GiB/s: a slice is 100 MiB, so the first tick would send everything if the body were one buffer
  const server = createSiteServer(tree, { throttle: { bytesPerSecond: 1024 * 1024 * 1024, latencyMs: 0 }, quiet: true });
  const { port } = await listen(server, '127.0.0.1', 0);
  // Spies: a body read whole (Response.arrayBuffer() and friends) or gathered into one buffer (Buffer.concat, which is what
  // those do inside Node) is the failure. A slice of 100 MiB would be one such buffer too.
  const spied: string[] = [];
  const concat = Buffer.concat;
  Buffer.concat = ((parts: Uint8Array[], total?: number) => {
    const size = total ?? parts.reduce((n, p) => n + p.byteLength, 0);
    if (size >= 4 * 1024 * 1024) spied.push(`Buffer.concat of ${size} bytes`);
    return concat.call(Buffer, parts, total);
  }) as typeof Buffer.concat;
  const originals = new Map<string, unknown>();
  for (const name of ['arrayBuffer', 'blob', 'bytes', 'text'] as const) {
    originals.set(name, Response.prototype[name]);
    Object.defineProperty(Response.prototype, name, {
      configurable: true,
      writable: true,
      value: function (this: Response) {
        spied.push(name);
        return (originals.get(name) as () => Promise<unknown>).call(this);
      },
    });
  }
  try {
    for (const [range, expected] of [[undefined, size], ['bytes=1000-' + String(size - 1001), size - 1001 - 1000 + 1]] as const) {
      let received = 0;
      let first: number | undefined;
      let sum = 0;
      await new Promise<void>((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port, path: '/big.bin', headers: range ? { range } : {}, agent: false }, (res) => {
            assert.equal(res.statusCode, range ? 206 : 200);
            res.on('data', (c: Buffer) => {
              first ??= c[0];
              received += c.byteLength;
              sum += c[c.byteLength - 1]!;
            });
            res.on('end', resolve);
            res.on('error', reject);
          })
          .on('error', reject);
      });
      assert.equal(received, expected, String(range));
      assert.equal(first, range ? 1000 % 251 : 0);
      assert.ok(sum > 0);
    }
    assert.deepEqual(spied, [], 'no body was read whole or gathered into one buffer');
  } finally {
    Buffer.concat = concat;
    for (const [name, original] of originals) Object.defineProperty(Response.prototype, name, { configurable: true, writable: true, value: original });
    await closeServer(server);
  }
});

test('under --throttle a small body still arrives whole, in slices of the bandwidth, and HEAD and empty answers end', async () => {
  const server = createSiteServer(treeOf({ '/a.txt': 'a'.repeat(250), '/empty.txt': '' }), { throttle: { bytesPerSecond: 1000, latencyMs: 0 }, quiet: true });
  const { port } = await listen(server, '127.0.0.1', 0);
  try {
    const get = (path: string, method = 'GET'): Promise<{ status: number; body: string; chunks: number }> =>
      new Promise((resolve, reject) => {
        http
          .request({ host: '127.0.0.1', port, path, method, agent: false }, (res) => {
            const parts: Buffer[] = [];
            res.on('data', (c: Buffer) => parts.push(c));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts).toString(), chunks: parts.length }));
          })
          .on('error', reject)
          .end();
      });
    const a = await get('/a.txt');
    assert.equal(a.body, 'a'.repeat(250));
    // 100 bytes per 100 ms tick: three ticks
    assert.ok(a.chunks >= 2, `${a.chunks} chunks`);
    assert.equal((await get('/empty.txt')).body, '');
    assert.equal((await get('/a.txt', 'HEAD')).body, '');
    assert.equal((await get('/nope')).status, 404);
  } finally {
    await closeServer(server);
  }
});

// ---- the hidden `serve --respond-stdin`

/** Run `sitefile <args>` with `input` on stdin (and its own SITEFILE_HOME). */
function runWithStdin(home: string, args: string[], input: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [cliPath, ...args], { env: { ...process.env, SITEFILE_HOME: home } }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr });
    });
    child.stdin!.on('error', () => undefined);
    child.stdin!.end(input);
  });
}

test('serve --respond-stdin is refused with every flag that needs a listener, with one usage error each', async () => {
  const home = await tmpDir();
  const site = await tmpDir();
  await fs.writeFile(path.join(site, 'index.html'), 'home\n');
  const refused: Array<[string[], string]> = [
    [['-d'], '-d'],
    [['--watch'], '--watch'],
    [['-p', '127.0.0.1:47190'], '-p'],
    [['--publish', '127.0.0.1:47190'], '-p'],
    [['--tls-cert', 'x.pem', '--tls-key', 'x.key'], '--tls-cert'],
    [['--tls-key', 'x.key'], '--tls-key'],
    [['--auth', 'u:p'], '--auth'],
    [['--auth-file', 'users.htpasswd'], '--auth-file'],
  ];
  for (const [flags, shown] of refused) {
    const r = await runWithStdin(home, ['serve', '--respond-stdin', ...flags, site], '[]');
    assert.equal(r.code, 2, flags.join(' '));
    assert.equal(r.stdout, '', flags.join(' '));
    assert.equal(r.stderr, `error: --respond-stdin answers without a listener: it takes no ${shown}\nRun 'sitefile --help' for usage.\n`, flags.join(' '));
  }
  // nothing was started or recorded
  assert.deepEqual(await fs.readdir(path.join(home, 'servers')).catch(() => []), []);
});

test('serve --respond-stdin: stdin is a JSON array of request objects, anything else is one usage error', async () => {
  const home = await tmpDir();
  const site = await tmpDir();
  await fs.writeFile(path.join(site, 'index.html'), 'home\n');
  const ok = await runWithStdin(home, ['serve', '--respond-stdin', site], '[]');
  assert.deepEqual([ok.code, ok.stdout], [0, '[]\n']);
  const one = await runWithStdin(home, ['serve', '--respond-stdin', site], '[{"target":"/","headers":{"host":"127.0.0.1"}}]');
  assert.equal(one.code, 0);
  const [answer] = JSON.parse(one.stdout) as Array<{ status: number; body: string }>;
  assert.equal(answer!.status, 200);
  assert.equal(Buffer.from(answer!.body, 'base64').toString(), 'home\n');
  for (const input of ['{}', '"x"', '1', 'null', 'true', '[1]', '[[]]', '[null]', 'not json', '']) {
    const r = await runWithStdin(home, ['serve', '--respond-stdin', site], input);
    assert.equal(r.code, 2, JSON.stringify(input));
    assert.equal(r.stdout, '', JSON.stringify(input));
    assert.equal(r.stderr, "error: --respond-stdin expects a JSON array of requests ({ method, target, headers }) on stdin\nRun 'sitefile --help' for usage.\n", JSON.stringify(input));
  }
});
