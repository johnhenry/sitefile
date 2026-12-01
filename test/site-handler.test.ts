import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { builtinModules } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createSiteHandler, createSiteResponder, type SiteTree } from '../src/site-handler.js';
import { createSiteHandler as createCoreHandler, createSiteResponder as createCoreResponder, RELOAD_SCRIPT } from '../src/site-core.js';
import { createSiteServer, closeServer, listen } from '../src/server.js';
import { makeFile, Tree } from '../src/tree.js';
import { gzip } from '../src/deflate.js';

const enc = (s: string) => new TextEncoder().encode(s);
const treeOf = (files: Record<string, string | Uint8Array>): Tree =>
  Tree.fromFiles(Object.entries(files).map(([p, c]) => [p, makeFile(typeof c === 'string' ? enc(c) : c, 't')] as const));

/** Every module the handler imports, directly or not, by reading the compiled files. */
function moduleGraph(entry: URL): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  const visit = (file: URL): void => {
    const key = fileURLToPath(file);
    if (graph.has(key)) return;
    const code = readFileSync(file, 'utf8');
    // static imports, re-exports, side-effect imports and dynamic import() calls
    const specs = [...code.matchAll(/(?:^|[\n;])\s*(?:import|export)\b[^'"`;]*?from\s*['"]([^'"]+)['"]|(?:^|[\n;])\s*import\s*['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => (m[1] ?? m[2] ?? m[3])!);
    graph.set(key, specs);
    for (const spec of specs) if (spec.startsWith('.')) visit(new URL(spec, file));
  };
  visit(entry);
  return graph;
}

test('the site handler imports no node: module, directly or through another module', () => {
  const graph = moduleGraph(new URL('../src/site-handler.js', import.meta.url));
  assert.ok(graph.size >= 6, `expected the handler's modules, got ${graph.size}`);
  const builtins = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);
  const bad: string[] = [];
  for (const [file, specs] of graph) for (const spec of specs) if (spec.startsWith('node:') || builtins.has(spec) || (!spec.startsWith('.') && !spec.startsWith('node:'))) bad.push(`${file.replace(/^.*\/lib\//, 'lib/')} imports ${spec}`);
  assert.deepEqual(bad, []);
  // The server adapter does import them: the check is able to fail.
  const server = moduleGraph(new URL('../src/server.js', import.meta.url));
  assert.ok([...server.values()].some((specs) => specs.some((s) => s.startsWith('node:'))));
});

const site = treeOf({
  '/index.html': '<h1>home</h1>',
  '/about.html': '<h1>about</h1>',
  '/docs/index.html': '<h1>docs</h1>',
  '/404.html': '<h1>gone</h1>',
  '/app.js': 'console.log(1)',
  '/v.txt': '0123456789',
  '/big.js.br': 'BR',
  '/big.js': 'x'.repeat(2000),
  '/_redirects': '/old /new 301\n/proxy/* https://upstream.test/:splat 200\n',
  '/_headers': '/app.js\n  X-Custom: yes\n',
});
const get = (handler: (r: Request) => Promise<Response>, path: string, headers: Record<string, string> = {}, method = 'GET') => handler(new Request(`https://site.test${path}`, { method, headers }));

test('the handler answers plain Request objects: pages, clean URLs, the 404 page, redirects, _headers', async () => {
  const h = createSiteHandler(site, { serverId: 'abc' });
  const index = await get(h, '/');
  assert.equal(index.status, 200);
  assert.equal(await index.text(), '<h1>home</h1>');
  assert.equal(index.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(index.headers.get('x-sitefile-server'), 'abc');
  assert.equal(index.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await (await get(h, '/about')).text(), '<h1>about</h1>');
  const dir = await get(h, '/docs');
  assert.equal(dir.status, 301);
  assert.equal(dir.headers.get('location'), '/docs/');
  const miss = await get(h, '/nope');
  assert.equal(miss.status, 404);
  assert.equal(await miss.text(), '<h1>gone</h1>');
  const moved = await get(h, '/old?x=1');
  assert.equal(moved.status, 301);
  assert.equal(moved.headers.get('location'), '/new?x=1');
  assert.equal((await get(h, '/app.js')).headers.get('x-custom'), 'yes');
  // _redirects and _headers are never served
  assert.equal((await get(h, '/_redirects')).status, 404);
  assert.equal((await get(h, '/_headers')).status, 404);
  assert.equal((await get(h, '/', {}, 'POST')).status, 405);
  const head = await get(h, '/v.txt', {}, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '10');
  assert.equal(await head.text(), '');
});

test('the handler: ETags, 304, byte ranges, precompressed sidecars, --spa and --isolate', async () => {
  const h = createSiteHandler(site, { isolate: 'require-corp', spa: true });
  const first = await get(h, '/v.txt');
  const etag = first.headers.get('etag')!;
  assert.match(etag, /^"[0-9a-f]{64}"$/);
  assert.equal(first.headers.get('cross-origin-embedder-policy'), 'require-corp');
  assert.equal((await get(h, '/v.txt', { 'if-none-match': etag })).status, 304);
  const part = await get(h, '/v.txt', { range: 'bytes=2-4' });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 2-4/10');
  assert.equal(await part.text(), '234');
  assert.equal((await get(h, '/v.txt', { range: 'bytes=10-' })).status, 416);
  const br = await get(h, '/big.js', { 'accept-encoding': 'br, gzip' });
  assert.equal(br.headers.get('content-encoding'), 'br');
  assert.equal(await br.text(), 'BR');
  assert.equal((await get(h, '/big.js', { 'accept-encoding': 'gzip' })).headers.get('content-encoding'), null);
  // --spa: a navigation to a missing path gets the app shell, a subresource does not
  assert.equal(await (await get(h, '/some/route', { 'sec-fetch-mode': 'navigate' })).text(), '<h1>home</h1>');
  assert.equal((await get(h, '/missing.js', { 'sec-fetch-mode': 'no-cors' })).status, 404);
  // --compress gzips on the fly
  const z = await get(createSiteHandler(treeOf({ '/a.txt': 'y'.repeat(4000) }), { compress: true }), '/a.txt', { 'accept-encoding': 'gzip' });
  assert.equal(z.headers.get('content-encoding'), 'gzip');
  assert.deepEqual(new Uint8Array(await z.arrayBuffer()), gzip(enc('y'.repeat(4000))));
});

test('the handler: a proxy rule goes through the fetch the host supplies, and without one is a 502', async () => {
  const seen: string[] = [];
  const h = createSiteHandler(site, {
    proxy: {
      fetch: async (target, request) => {
        seen.push(`${request.method} ${target}`);
        return { status: 200, headers: [['content-type', ['text/plain']], ['connection', ['close']]], bytes: enc('up') };
      },
    },
  });
  const r = await get(h, '/proxy/a/b?q=1');
  assert.equal(r.status, 200);
  assert.equal(await r.text(), 'up');
  assert.equal(r.headers.get('connection'), null);
  assert.deepEqual(seen, ['GET https://upstream.test/a/b?q=1']);
  const none = await get(createSiteHandler(site), '/proxy/a');
  assert.equal(none.status, 502);
  assert.match(await none.text(), /^502 Bad Gateway: /);
});

test('the handler streams a large file and a range as views of the tree bytes, not copies', async () => {
  const bytes = new Uint8Array(3 * 1024 * 1024).map((_, i) => i % 251);
  const file = makeFile(bytes, 't');
  const h = createSiteHandler(Tree.fromFiles([['/big.bin', file]]));
  const whole = await get(h, '/big.bin');
  assert.equal(whole.headers.get('content-length'), String(bytes.length));
  assert.ok(whole.body instanceof ReadableStream);
  let total = 0;
  let chunks = 0;
  let views = true;
  for await (const chunk of whole.body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength;
    chunks++;
    views &&= chunk.buffer === bytes.buffer && chunk.byteLength <= 64 * 1024;
  }
  assert.equal(total, bytes.length);
  assert.ok(chunks > 40);
  assert.ok(views, 'every chunk is a view of the tree bytes');
  const range = await get(h, '/big.bin', { range: 'bytes=1000000-2999999' });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('content-length'), '2000000');
  assert.equal(range.headers.get('content-range'), `bytes 1000000-2999999/${bytes.length}`);
  const got = new Uint8Array(await range.arrayBuffer());
  assert.equal(got.length, 2000000);
  assert.deepEqual(got.subarray(0, 300), bytes.subarray(1000000, 1000300));
  assert.deepEqual(got.subarray(-300), bytes.subarray(2999700, 3000000));
});

test('the handler reads any tree that has the SiteTree methods, per request', async () => {
  const files = new Map<string, { bytes: Uint8Array; digest: string }>([['/index.html', { bytes: enc('one'), digest: 'sha256:' + '0'.repeat(64) }]]);
  const own: SiteTree = {
    get: (p) => files.get(p),
    isFile: (p) => files.has(p),
    isDirectory: (p) => p === '/',
    entries: () => files.entries(),
  };
  const h = createSiteHandler(() => own, { devNotFound: true });
  assert.equal(await (await get(h, '/')).text(), 'one');
  files.set('/index.html', { bytes: enc('two'), digest: 'sha256:' + '1'.repeat(64) });
  assert.equal(await (await get(h, '/')).text(), 'two');
  assert.match(await (await get(h, '/INDEX.html')).text(), /404 Not Found/);
});

test('the responder reports what answered and takes the target as received', async () => {
  const respond = createSiteResponder(site);
  const reply = await respond({ method: 'GET', target: '/old', headers: new Headers() });
  assert.equal(reply.response.status, 301);
  // what answered (for the access log) is the adapters' business: the public reply has none
  assert.deepEqual(Object.keys(reply).sort(), ['bytes', 'response']);
  assert.match((await createCoreResponder(site)({ method: 'GET', target: '/old', headers: new Headers() })).note, /\(_redirects:1\)/);
  // a raw target a Request could never carry: traversal is refused, not normalized away
  assert.equal((await respond({ method: 'GET', target: '/a/../v.txt', headers: new Headers() })).response.status, 400);
  assert.equal((await respond({ method: 'GET', target: '/%2e%2e/v.txt', headers: new Headers() })).response.status, 400);
  assert.equal((await respond({ method: 'GET', target: '/a\\b', headers: new Headers() })).response.status, 400);
  assert.equal((await respond({ method: 'GET', target: 'http://x.test/v.txt', headers: new Headers() })).response.status, 200);
});

/** GET over a socket, with the request target sent as written. */
function over(port: number, target: string, headers: Record<string, string>, method = 'GET'): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: target, method, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const hs: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) if (!['date', 'connection', 'keep-alive'].includes(k)) hs[k] = Array.isArray(v) ? v.join(', ') : String(v);
        resolve({ status: res.statusCode ?? 0, headers: hs, body: Buffer.concat(chunks) });
      });
    });
    r.on('error', reject);
    r.end();
  });
}

test('the handler and the server over a port answer the same bytes', async () => {
  const options = { spa: true, cors: true, compress: true, serverId: 'same', cache: { maxAge: 60 }, lastModified: () => 1_700_000_000 };
  const server = createSiteServer(site, options);
  const { port } = await listen(server, '127.0.0.1', 0);
  try {
    const handler = createCoreResponder(site, { ...options, operator: true, allowedHosts: ['*'] });
    const cases: Array<[string, string, Record<string, string>]> = [
      ['GET', '/', {}],
      ['GET', '/about', {}],
      ['GET', '/docs', {}],
      ['GET', '/nope', {}],
      ['GET', '/old', {}],
      ['GET', '/v.txt', { range: 'bytes=3-5' }],
      ['GET', '/v.txt', { range: 'bytes=99-' }],
      ['HEAD', '/v.txt', {}],
      ['GET', '/big.js', { 'accept-encoding': 'br' }],
      ['GET', '/app.js', { 'accept-encoding': 'gzip' }],
      ['GET', '/some/route', { 'sec-fetch-mode': 'navigate' }],
      ['GET', '/%2e%2e/v.txt', {}],
      ['GET', '/a\\b', {}],
      ['GET', 'http://x.test/about', {}],
      ['OPTIONS', '/anything', { 'access-control-request-headers': 'x-a' }],
      ['DELETE', '/', {}],
    ];
    for (const [method, target, headers] of cases) {
      const socket = await over(port, target, headers, method);
      const reply = await handler({ method, target, headers: new Headers({ host: `127.0.0.1:${port}`, ...headers }) });
      const direct: Record<string, string> = {};
      for (const [k, v] of reply.response.headers) direct[k] = v;
      const body = Buffer.from(await reply.response.arrayBuffer());
      const label = `${method} ${target}`;
      assert.equal(socket.status, reply.response.status, label);
      assert.deepEqual(socket.headers, direct, label);
      assert.ok(socket.body.equals(body), label);
      assert.equal(reply.bytes, body.length, label);
    }
  } finally {
    await closeServer(server);
  }
});

test('the handler runs where Buffer does not exist (a browser, a service worker, an edge runtime): pages, ranges, gzip, .dcz deltas, zip entries, proxying', async () => {
  const handlerUrl = new URL('../src/site-core.js', import.meta.url).href;
  const treeUrl = new URL('../src/tree.js', import.meta.url).href;
  // Tree is built first (it uses Node); then Buffer is removed, the handler is imported and driven.
  const code = `
    const { Tree, makeFile } = await import(${JSON.stringify(treeUrl)});
    const te = new TextEncoder();
    const text = te.encode('<h1>' + 'x'.repeat(300000) + '</h1>');
    const hash = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
    const dcz = new Uint8Array(60); dcz.set(hash, 8);
    const file = (s) => makeFile(typeof s === 'string' ? te.encode(s) : s, 't');
    const tree = Tree.fromFiles([
      ['/index.html', makeFile(text, 't')], ['/_redirects', file('/a /b 302\\n/p/* https://example.com/:splat 200\\n')],
      ['/a.txt', file('y'.repeat(4000))], ['/v.txt', file('0123456789')], ['/big.bin', file(new Uint8Array(700000).fill(7))],
      ['/a.js', file('js')], ['/a.js.dcz', file(dcz)], ['/z.txt', file('zip')], ['/br.js', file('x'.repeat(2000))], ['/br.js.br', file('BR')],
    ]);
    new Request('https://warm.test'); new Response(new Uint8Array(1), { headers: { a: 'b' } }); // Node loads its fetch lazily, and that code uses Buffer
    delete globalThis.Buffer;
    const { createSiteHandler } = await import(${JSON.stringify(handlerUrl)});
    const h = createSiteHandler(tree, {
      rewriteBase: 'https://prod.test', injectReload: true, compress: true,
      content: { read: () => undefined, deflated: (p) => (p === '/z.txt' ? { deflate: new Uint8Array([3, 0]), crc: 0, size: 0 } : undefined) },
      proxy: { fetch: async (target, request) => ({ status: 200, headers: [['content-type', ['text/plain']], ['x-target', [target + ' ' + request.redirect]]], bytes: te.encode('up') }) },
    });
    const bytesOf = async (r) => { const parts = []; let n = 0; if (r.body) for await (const c of r.body) { parts.push(c); n += c.length; } const out = new Uint8Array(n); let at = 0; for (const c of parts) { out.set(c, at); at += c.length; } return out; };
    const textOf = async (r) => new TextDecoder().decode(await bytesOf(r));
    const drain = async (r) => { let n = 0, tail = ''; if (r.body) for await (const c of r.body) { n += c.length; tail = (tail + new TextDecoder().decode(c)).slice(-60); } return { n, tail }; };
    const page = await h(new Request('https://local.test/', { headers: { 'sec-fetch-mode': 'navigate' } }));
    const pageBody = await drain(page);
    const moved = await h(new Request('https://local.test/a'));
    const gz = await h(new Request('https://local.test/a.txt', { headers: { 'accept-encoding': 'gzip' } }));
    const gzBody = await bytesOf(gz);
    const part = await h(new Request('https://local.test/v.txt', { headers: { range: 'bytes=2-4' } }));
    const big = await h(new Request('https://local.test/big.bin', { headers: { range: 'bytes=100-600099' } }));
    const bigBody = await drain(big);
    const bad = await h(new Request('https://local.test/v.txt', { headers: { range: 'bytes=99-' } }));
    const sidecar = await h(new Request('https://local.test/br.js', { headers: { 'accept-encoding': 'br' } }));
    const delta = await h(new Request('https://local.test/a.js', { headers: { 'accept-encoding': 'dcz', 'available-dictionary': ':' + btoa(String.fromCharCode(...hash)) + ':' } }));
    const zip = await h(new Request('https://local.test/z.txt', { headers: { 'accept-encoding': 'gzip' } }));
    const zipBody = await bytesOf(zip);
    const proxied = await h(new Request('https://local.test/p/a/b?q=1'));
    console.log(JSON.stringify({
      gone: typeof Buffer, status: page.status, size: pageBody.n, script: pageBody.tail.endsWith('<script src="/__sitefile/reload.js"></script>'), moved: moved.status, to: moved.headers.get('location'),
      gzip: [gz.status, gz.headers.get('content-encoding'), gzBody[0], gzBody[1], gzBody.length < 400],
      range: [part.status, part.headers.get('content-range'), await textOf(part)],
      bigRange: [big.status, big.headers.get('content-range'), bigBody.n],
      unsatisfiable: [bad.status, bad.headers.get('content-range')],
      sidecar: [sidecar.status, sidecar.headers.get('content-encoding'), await textOf(sidecar)],
      dcz: [delta.status, delta.headers.get('content-encoding'), (await bytesOf(delta)).byteLength],
      zip: [zip.status, zip.headers.get('content-encoding'), zipBody.length, zipBody[0], zipBody[1]],
      proxy: [proxied.status, await textOf(proxied), proxied.headers.get('x-target')],
    }));
  `;
  const { execFile } = await import('node:child_process');
  const out = await new Promise<string>((resolve, reject) => execFile(process.execPath, ['--input-type=module', '-e', code], (e, stdout, stderr) => (e ? reject(new Error(stderr)) : resolve(stdout))));
  const r = JSON.parse(out) as Record<string, unknown>;
  assert.deepEqual(r, {
    gone: 'undefined',
    status: 200,
    size: 300009 + RELOAD_SCRIPT.length,
    script: true,
    moved: 302,
    to: '/b',
    gzip: [200, 'gzip', 0x1f, 0x8b, true],
    range: [206, 'bytes 2-4/10', '234'],
    bigRange: [206, 'bytes 100-600099/700000', 600000],
    unsatisfiable: [416, 'bytes */10'],
    sidecar: [200, 'br', 'BR'],
    dcz: [200, 'dcz', 60],
    zip: [200, 'gzip', 20, 0x1f, 0x8b],
    proxy: [200, 'up', 'https://example.com/a/b?q=1 manual'],
  });
});

test('the handler is a package subpath of its own and part of the main export', async () => {
  const spec = '@johnhenry/sitefile/site-handler';
  const sub = (await import(spec)) as { createSiteHandler: unknown };
  const main = (await import('../src/index.js')) as { createSiteHandler: unknown };
  assert.equal(typeof sub.createSiteHandler, 'function');
  assert.equal(main.createSiteHandler, createSiteHandler);
});
