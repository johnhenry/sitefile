// The site handler (#339): `(Request) => Response` for a tree, with no listener and no `node:` imports.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSiteHandler, siteTreeFromFiles, hostProfile, Tree, makeFile } from '../src/index.js';
import { closeServer, createSiteServer, listen, siteHandlerOptions, type SiteServerOptions } from '../src/server.js';
import { parseStdioRequest, STDIO_BAD_REQUEST, stdioFetchRequest, stdioResponseLine, StdioSite } from '../src/serve-stdio.js';
import { answerResponse } from '../src/site-handler.js';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const FILES: Record<string, string> = {
  '/index.html': '<h1>home</h1>',
  '/about.html': '<h1>about</h1>',
  '/docs/index.html': '<h1>docs</h1>',
  '/docs/404.html': 'no such doc',
  '/404.html': 'nothing here',
  '/app.js': 'console.log(1)\n'.repeat(100),
  '/app.js.br': 'BR',
  '/app.js.gz': 'GZ',
  '/data.bin': '0123456789',
  '/_redirects': '/old /about 301\n/go/* /docs/:splat 302\n/rewritten /about 200\n/gone /404.html 410\n/api/* https://upstream.test/v1/:splat 200\n',
  '/_headers': '/about\n  X-Frame-Options: DENY\n/*.js\n  Cache-Control: max-age=60\n',
};
const tree = Tree.fromFiles(Object.entries(FILES).map(([p, c]) => [p, makeFile(enc(c), 't')] as const));
const get = (handle: (r: Request) => Promise<Response>, target: string, init: RequestInit = {}): Promise<Response> => handle(new Request(`http://site.test${target}`, init));

test('createSiteHandler answers what serve answers', async () => {
  const handle = createSiteHandler(tree);
  const home = await get(handle, '/');
  assert.equal(home.status, 200);
  assert.equal(home.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(home.headers.get('cache-control'), 'no-cache');
  assert.equal(await home.text(), '<h1>home</h1>');
  // Clean URLs, directory indexes and their redirects.
  assert.equal(await (await get(handle, '/about')).text(), '<h1>about</h1>');
  assert.equal((await get(handle, '/about')).headers.get('x-frame-options'), 'DENY');
  const slash = await get(handle, '/docs?x=1');
  assert.deepEqual([slash.status, slash.headers.get('location')], [301, '/docs/?x=1']);
  assert.deepEqual([(await get(handle, '/about/')).status, (await get(handle, '/about/')).headers.get('location')], [301, '/about']);
  // The nearest 404.html.
  const missing = await get(handle, '/docs/nope');
  assert.deepEqual([missing.status, await missing.text()], [404, 'no such doc']);
  assert.deepEqual([(await get(handle, '/nope')).status, await (await get(handle, '/nope')).text()], [404, 'nothing here']);
  // _redirects and _headers apply and are never served.
  const old = await get(handle, '/old');
  assert.deepEqual([old.status, old.headers.get('location'), await old.text()], [301, '/about', '']);
  assert.equal((await get(handle, '/go/a/b')).headers.get('location'), '/docs/a/b');
  assert.equal(await (await get(handle, '/rewritten')).text(), '<h1>about</h1>');
  assert.equal((await get(handle, '/gone')).status, 410);
  assert.equal((await get(handle, '/_redirects')).status, 404);
  assert.equal((await get(handle, '/_headers')).status, 404);
  assert.equal((await get(handle, '/app.js')).headers.get('cache-control'), 'max-age=60');
  // Methods.
  const post = await get(handle, '/', { method: 'POST', body: 'x' });
  assert.deepEqual([post.status, post.headers.get('allow')], [405, 'GET, HEAD']);
  const head = await get(handle, '/data.bin', { method: 'HEAD' });
  assert.deepEqual([head.status, head.headers.get('content-length'), await head.text()], [200, '10', '']);
  // Unsafe paths never reach the tree (a Request's URL is already normalized; an encoded slash is not).
  assert.equal((await get(handle, '/docs%2Findex.html')).status, 400);
});

test('ETags, conditional requests and ranges', async () => {
  const handle = createSiteHandler(tree, { lastModified: () => 784111777 });
  const res = await get(handle, '/data.bin');
  const etag = res.headers.get('etag')!;
  assert.equal(etag, `"${tree.get('/data.bin')!.digest.replace('sha256:', '')}"`);
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  assert.equal(res.headers.get('last-modified'), 'Sun, 06 Nov 1994 08:49:37 GMT');
  const notModified = await get(handle, '/data.bin', { headers: { 'if-none-match': etag } });
  assert.deepEqual([notModified.status, notModified.body], [304, null]);
  assert.equal((await get(handle, '/data.bin', { headers: { 'if-modified-since': 'Sun, 06 Nov 1994 08:49:37 GMT' } })).status, 304);
  const part = await get(handle, '/data.bin', { headers: { range: 'bytes=2-5' } });
  assert.deepEqual([part.status, part.headers.get('content-range'), await part.text()], [206, 'bytes 2-5/10', '2345']);
  const tail = await get(handle, '/data.bin', { headers: { range: 'bytes=-3' } });
  assert.equal(await tail.text(), '789');
  const beyond = await get(handle, '/data.bin', { headers: { range: 'bytes=10-' } });
  assert.deepEqual([beyond.status, beyond.headers.get('content-range')], [416, 'bytes */10']);
  // If-Range with another validator: the whole file.
  assert.equal((await get(handle, '/data.bin', { headers: { range: 'bytes=0-1', 'if-range': '"other"' } })).status, 200);
});

test('precompressed sidecars, --compress, --spa, --isolate, --cors, --base and host profiles', async () => {
  const handle = createSiteHandler(tree);
  const br = await get(handle, '/app.js', { headers: { 'accept-encoding': 'gzip, br' } });
  assert.deepEqual([br.headers.get('content-encoding'), br.headers.get('vary'), await br.text()], ['br', 'accept-encoding', 'BR']);
  assert.ok(br.headers.get('etag')!.endsWith('-br"'));
  const gz = await get(handle, '/app.js', { headers: { 'accept-encoding': 'gzip' } });
  assert.deepEqual([gz.headers.get('content-encoding'), await gz.text()], ['gzip', 'GZ']);
  const identity = await get(handle, '/app.js');
  assert.deepEqual([identity.headers.get('content-encoding'), identity.headers.get('vary')], [null, 'accept-encoding']);

  const big = Tree.fromFiles([['/big.txt', makeFile(enc('abc '.repeat(1000)), 't')]]);
  const zipped = await get(createSiteHandler(big, { compress: true }), '/big.txt', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(zipped.headers.get('content-encoding'), 'gzip');
  const plain = new Response(new Response(await zipped.arrayBuffer()).body!.pipeThrough(new DecompressionStream('gzip')));
  assert.equal(await plain.text(), 'abc '.repeat(1000));

  const spa = createSiteHandler(Tree.fromFiles([['/index.html', makeFile(enc('shell'), 't')]]), { spa: true });
  assert.equal(await (await get(spa, '/users/5', { headers: { 'sec-fetch-mode': 'navigate' } })).text(), 'shell');
  assert.equal((await get(spa, '/users/5.js', { headers: { 'sec-fetch-mode': 'no-cors' } })).status, 404);

  const isolated = await get(createSiteHandler(tree, { isolate: 'require-corp' }), '/');
  assert.deepEqual(
    ['cross-origin-opener-policy', 'cross-origin-embedder-policy', 'cross-origin-resource-policy'].map((h) => isolated.headers.get(h)),
    ['same-origin', 'require-corp', 'same-origin'],
  );

  const cors = createSiteHandler(tree, { cors: true });
  const preflight = await get(cors, '/anything', { method: 'OPTIONS', headers: { 'access-control-request-headers': 'x-a' } });
  assert.deepEqual([preflight.status, preflight.headers.get('access-control-allow-headers'), preflight.headers.get('access-control-allow-origin')], [204, 'x-a', '*']);

  const based = createSiteHandler(tree, { base: '/repo/' });
  assert.deepEqual([(await get(based, '/')).status, (await get(based, '/')).headers.get('location')], [302, '/repo/']);
  assert.equal(await (await get(based, '/repo/about')).text(), '<h1>about</h1>');
  assert.equal((await get(based, '/repo/old')).headers.get('location'), '/repo/about');
  assert.equal((await get(based, '/about')).status, 404);

  const vercel = createSiteHandler(tree, { profile: hostProfile('vercel') });
  assert.equal(await (await get(vercel, '/_redirects')).text(), FILES['/_redirects']);
  assert.equal((await get(vercel, '/about')).status, 404);
});

test('the Host allow-list and authentication come first; Host is the URL host when the header is absent', async () => {
  const guarded = createSiteHandler(tree, { allowedHosts: ['site.test'] });
  assert.equal((await get(guarded, '/')).status, 200);
  assert.equal((await guarded(new Request('http://evil.test/'))).status, 403);
  assert.equal((await guarded(new Request('http://127.0.0.1:8080/'))).status, 200);
  const auth = createSiteHandler(tree, { auth: { allows: (h) => h === 'Basic b2s6b2s=' } });
  const refused = await get(auth, '/');
  assert.deepEqual([refused.status, refused.headers.get('www-authenticate')], [401, 'Basic realm="sitefile", charset="UTF-8"']);
  assert.equal((await get(auth, '/', { headers: { authorization: 'Basic b2s6b2s=' } })).status, 200);
  // --rewrite-base writes the request's own origin.
  const site = Tree.fromFiles([['/index.html', makeFile(enc('<a href="https://example.com/blog/x">x</a>'), 't')]]);
  const rebased = createSiteHandler(site, { rewriteBase: 'https://example.com/blog' });
  assert.equal(await (await rebased(new Request('http://localhost:4000/'))).text(), '<a href="http://localhost:4000/x">x</a>');
});

test('proxy rules need a proxy; with one, its fetch decides', async () => {
  const none = await get(createSiteHandler(tree), '/api/users?x=1');
  assert.equal(none.status, 502);
  assert.equal(await none.text(), '502 Bad Gateway: error[E_UNSUPPORTED]: this handler was given no proxy\n');
  const seen: string[] = [];
  const handle = createSiteHandler(tree, {
    proxy: {
      routes: [{ prefix: '/p', target: 'https://other.test/base/' }],
      fetch: async (target, init) => {
        seen.push(`${init.method} ${target} ${JSON.stringify(init.headers)}`);
        return { status: 201, headers: [['content-type', ['text/plain']], ['set-cookie', ['a=1', 'b=2']], ['connection', ['close']]], bytes: enc('upstream') };
      },
    },
  });
  const res = await get(handle, '/api/users?x=1', { headers: { accept: 'text/plain', cookie: 'secret=1' } });
  assert.deepEqual([res.status, res.headers.get('content-length'), res.headers.get('connection'), await res.text()], [201, '8', null, 'upstream']);
  assert.deepEqual(res.headers.getSetCookie(), ['a=1', 'b=2']);
  await get(handle, '/p/a b/c');
  assert.deepEqual(seen, ['GET https://upstream.test/v1/users?x=1 {"accept":"text/plain"}', 'GET https://other.test/base/a%20b/c {}']);
  const failing = createSiteHandler(tree, { proxy: { fetch: () => Promise.reject(new Error('down')) } });
  assert.equal(await (await get(failing, '/api/x')).text(), '502 Bad Gateway: error: Error: down\n');
});

test('siteTreeFromFiles is a tree without node:crypto, and a function is read per request', async () => {
  const plain = await siteTreeFromFiles(Object.entries(FILES).map(([p, c]) => [p, enc(c)] as const));
  assert.deepEqual(plain.entries().map(([p, f]) => [p, f.digest]), tree.entries().map(([p, f]) => [p, f.digest]));
  assert.ok(plain.isDirectory('/') && plain.isDirectory('/docs') && !plain.isDirectory('/about.html') && !plain.isDirectory('/nope'));
  const a = createSiteHandler(tree);
  const b = createSiteHandler(plain);
  for (const target of ['/', '/about', '/docs', '/docs/x', '/old', '/app.js', '/_headers']) {
    const [x, y] = [await get(a, target), await get(b, target)];
    assert.deepEqual([y.status, [...y.headers], await y.text()], [x.status, [...x.headers], await x.text()], target);
  }
  await assert.rejects(siteTreeFromFiles([['relative.txt', enc('x')]]), /not a tree path/);
  await assert.rejects(siteTreeFromFiles([['/a/../b', enc('x')]]), /not a tree path/);
  await assert.rejects(siteTreeFromFiles([['/a', enc('x')], ['/a/b', enc('y')]]), /both a file and a directory/);
  let current = plain;
  const live = createSiteHandler(() => current);
  assert.equal((await get(live, '/old')).status, 301);
  current = await siteTreeFromFiles([['/index.html', enc('next')]]);
  assert.equal(await (await get(live, '/')).text(), 'next');
  assert.equal((await get(live, '/old')).status, 404);
});

/** One raw answer of a listening server: status, headers (without the listener's own) and body. */
function overPort(port: number, method: string, target: string, headers: Record<string, string>): Promise<{ status: number; headers: Array<[string, string]>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: target, headers: { ...headers, connection: 'close' } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const hs = new Headers();
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
          const k = res.rawHeaders[i]!.toLowerCase();
          if (!['date', 'connection', 'keep-alive', 'transfer-encoding'].includes(k)) hs.append(k, res.rawHeaders[i + 1]!);
        }
        resolve({ status: res.statusCode ?? 0, headers: [...hs], body: Buffer.concat(chunks).toString('latin1') });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('the listener is an adapter: the same answers over a port and from the handler', async () => {
  const variants: SiteServerOptions[] = [
    {},
    { spa: true, cors: true, isolate: 'credentialless', compress: true, noindex: true, lastModified: () => 1_700_000_000 },
    { base: '/repo/', cache: { maxAge: 60, immutable: true, maxAgeHtml: 5 }, devNotFound: true },
    { profile: hostProfile('cloudflare'), allowedHosts: [] },
    { profile: hostProfile('github-pages'), rewriteBase: 'https://example.com' },
  ];
  const requests: Array<[string, string, Record<string, string>]> = [];
  for (const target of ['/', '/about', '/about/', '/about.html', '/docs', '/docs/', '/docs/nope', '/nope', '/old?q=1', '/go/x', '/rewritten', '/gone', '/_redirects', '/app.js', '/data.bin', '/api/x', '/repo/', '/repo/about', '/repo', '/%zz', '/ABOUT']) {
    requests.push(['GET', target, {}], ['HEAD', target, {}], ['GET', target, { 'accept-encoding': 'br, gzip', 'sec-fetch-mode': 'navigate' }], ['GET', target, { range: 'bytes=1-3' }]);
  }
  requests.push(['POST', '/', {}], ['OPTIONS', '/x', { 'access-control-request-headers': 'x-a, x-b' }], ['GET', '/', { host: 'evil.test' }], ['GET', '/data.bin', { 'if-none-match': '*' }]);
  let compared = 0;
  for (const options of variants) {
    const server = createSiteServer(tree, options);
    const { port } = await listen(server, '127.0.0.1', 0);
    const handle = createSiteHandler(tree, siteHandlerOptions(options));
    try {
      for (const [method, target, headers] of requests) {
        const host = headers.host ?? `127.0.0.1:${port}`;
        const want = await overPort(port, method, target, { host, ...headers });
        const res = await handle(new Request(`http://${host}${target}`, { method, headers }));
        const got = { status: res.status, headers: [...res.headers], body: Buffer.from(await res.arrayBuffer()).toString('latin1') };
        assert.deepEqual(got, want, `${method} ${target} ${JSON.stringify(headers)} ${JSON.stringify(Object.keys(options))}`);
        compared++;
      }
    } finally {
      await closeServer(server);
    }
  }
  assert.equal(compared, variants.length * requests.length);
});

const LIB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

/** The modules `entry` imports, transitively (static `import … from` and `export … from`). */
function moduleGraph(entry: string): Map<string, string> {
  const seen = new Map<string, string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    const code = readFileSync(file, 'utf8');
    seen.set(file, code);
    for (const m of code.matchAll(/(?:^|\n)\s*(?:import|export)\b[^'"\n;]*?from\s*['"]([^'"]+)['"]|(?:^|\n)\s*import\s*['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const spec = (m[1] ?? m[2] ?? m[3])!;
      assert.ok(spec.startsWith('./') || spec.startsWith('../'), `${path.basename(file)} imports '${spec}': the site handler may only import its own relative modules`);
      visit(path.resolve(path.dirname(file), spec));
    }
  };
  visit(entry);
  return seen;
}

test('the handler module graph has no node: import and uses no Node global', () => {
  const graph = moduleGraph(path.join(LIB, 'site-handler.js'));
  assert.deepEqual(
    [...graph.keys()].map((f) => path.basename(f)).sort(),
    ['deflate.js', 'errors.js', 'mime-data.js', 'mime.js', 'serve-rules.js', 'site-handler.js'],
  );
  for (const [file, code] of graph) {
    const bare = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
    for (const name of ['Buffer', 'process', 'require', '__dirname', 'setImmediate', 'global']) {
      assert.ok(!new RegExp(`(^|[^.\\w$'"\`-])${name}\\b(?!['"\`:])`).test(bare), `${path.basename(file)} uses ${name}`);
    }
  }
});

test('the handler never touches a Node global while it runs', () => {
  // A stand-in for a browser. Node's own Request and Response need Buffer and process, so they
  // cannot be deleted; instead every read of them made from a file under lib/src/ is recorded.
  const script = `
    const url = ${JSON.stringify(pathToFileURL(path.join(LIB, 'site-handler.js')).href)};
    const write = process.stdout.write.bind(process.stdout);
    const used = [];
    for (const name of ['Buffer', 'process', 'setImmediate', 'global']) {
      const real = globalThis[name];
      Object.defineProperty(globalThis, name, {
        configurable: true,
        get() {
          if (/\\/lib\\/src\\//.test(new Error().stack)) used.push(name);
          return real;
        },
      });
    }
    const { createSiteHandler, siteTreeFromFiles } = await import(url);
    const enc = (s) => new TextEncoder().encode(s);
    const tree = await siteTreeFromFiles([['/index.html', enc('<p>home</p>')], ['/about.html', enc('about')], ['/big.txt', enc('abc '.repeat(600))], ['/big.txt.dcz', enc('x'.repeat(64))], ['/_redirects', enc('/old /about 301\\n/api/* https://up.test/:splat 200\\n')], ['/_headers', enc('/*\\n  X-A: b\\n')]]);
    const handle = createSiteHandler(tree, { spa: true, compress: true, isolate: 'require-corp', rewriteBase: 'https://example.com', reloadScript: true, devNotFound: true, cors: true });
    const out = [];
    for (const [target, headers] of [['/', { 'sec-fetch-mode': 'navigate' }], ['/about', {}], ['/old', {}], ['/big.txt', { 'accept-encoding': 'gzip' }], ['/big.txt', { range: 'bytes=0-3' }], ['/big.txt', { 'accept-encoding': 'dcz', 'available-dictionary': ':eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHg=:' }], ['/ABOUT', {}], ['/api/x', {}]]) {
      const res = await handle(new Request('http://site.test' + target, { headers }));
      out.push([res.status, res.headers.get('content-encoding') ?? res.headers.get('location') ?? res.headers.get('content-type'), (await res.arrayBuffer()).byteLength]);
    }
    write(JSON.stringify([used, out]));
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const [used, out] = JSON.parse(run.stdout) as [string[], Array<[number, string, number]>];
  assert.deepEqual(used, []);
  assert.deepEqual(
    out.map((o) => [o[0], o[1]]),
    [[200, 'text/html; charset=utf-8'], [200, 'text/html; charset=utf-8'], [301, '/about'], [200, 'gzip'], [206, 'text/plain; charset=utf-8'], [200, 'dcz'], [404, 'text/html; charset=utf-8'], [502, 'text/plain; charset=utf-8']],
  );
  assert.ok(out[0]![2] > '<p>home</p>'.length, 'the reload script is added to a navigated page');
  assert.equal(out[4]![2], 4);
  // The trap works: the same read from a file under lib/src/ is seen.
  const control = spawnSync(process.execPath, ['--input-type=module', '-e', script.replace("'site-handler.js'", "'x'").replace(JSON.stringify(pathToFileURL(path.join(LIB, 'site-handler.js')).href), JSON.stringify(pathToFileURL(path.join(LIB, 'wbn.js')).href)).replace('const { createSiteHandler, siteTreeFromFiles } = await import(url);', 'await import(url); write(JSON.stringify([used, []])); process.exit(0);')], { encoding: 'utf8' });
  assert.equal(control.status, 0, control.stderr);
  assert.ok((JSON.parse(control.stdout) as [string[], unknown])[0].includes('Buffer'), 'reading Buffer in lib/src/wbn.js is recorded');
});

test('serve --stdio lines', async () => {
  assert.equal(parseStdioRequest('x'), undefined);
  assert.equal(parseStdioRequest('[]'), undefined);
  assert.equal(parseStdioRequest('{"method":"GET"}'), undefined);
  assert.equal(parseStdioRequest('{"target":""}'), undefined);
  assert.equal(parseStdioRequest('{"target":"/","method":"G T"}'), undefined);
  assert.equal(parseStdioRequest('{"target":"/","headers":{"a":1}}'), undefined);
  assert.deepEqual(parseStdioRequest('{"target":"/a?b","headers":{"Accept":"x","accept":"y"}}'), { method: 'GET', target: '/a?b', headers: { accept: 'y' } });
  // A Request only when it says exactly the same thing.
  const fetchable = (target: string, headers: Record<string, string> = { host: 'h' }, method = 'GET'): boolean => stdioFetchRequest({ method, target, headers }) !== undefined;
  assert.ok(fetchable('/a?b=1'));
  assert.ok(fetchable('http://other.test/a'));
  assert.ok(!fetchable('/a/../b'));
  assert.ok(!fetchable('/a\\b'));
  assert.ok(!fetchable('/a#f'));
  assert.ok(!fetchable('/a?'));
  assert.ok(!fetchable('/a', {}));
  assert.ok(!fetchable('/a', { host: 'h', 'x-a': ' padded ' }));
  assert.ok(!fetchable('/a', { host: 'h' }, 'get'));
  // A response line is what a fetch Response carries (the same vector as rust/src/site_handler.rs).
  const odd = answerResponse({ status: 200, headers: { 'x-b': [' two ', 'three'], 'set-cookie': ['a=1', 'b=2'], 'bad name': 'x', 'x-wide': '\u2192', a: '1' }, body: enc('hi'), note: '' });
  assert.equal(await stdioResponseLine(odd), '{"status":200,"headers":[["a","1"],["set-cookie","a=1"],["set-cookie","b=2"],["x-b","two, three"]],"body":"aGk="}');
  assert.ok((await stdioResponseLine(answerResponse({ status: 999, headers: {}, body: undefined, note: '' }))).startsWith('{"status":502,'));
  assert.ok((await stdioResponseLine(answerResponse({ status: 304, headers: {}, body: enc('x'), note: '' }))).endsWith('"body":""}'));
  const site = new StdioSite(tree);
  assert.equal(await site.answer('nope'), STDIO_BAD_REQUEST);
  const etag = tree.get('/data.bin')!.digest.replace('sha256:', '');
  assert.equal(
    await site.answer('{"target":"/data.bin","headers":{"host":"h","range":"bytes=0-1"}}'),
    `{"status":206,"headers":[["accept-ranges","bytes"],["cache-control","no-cache"],["content-length","2"],["content-range","bytes 0-1/10"],["content-type","application/octet-stream"],["etag","\\"${etag}\\""],["x-content-type-options","nosniff"]],"body":"MDE="}`,
  );
  // The same answer whether or not the request can travel as a Request.
  const viaParts = JSON.parse(await site.answer('{"target":"/about?","headers":{"host":"h"}}')) as { status: number; body: string };
  const viaRequest = JSON.parse(await site.answer('{"target":"/about","headers":{"host":"h"}}')) as { status: number; body: string };
  assert.deepEqual(viaParts, viaRequest);
  assert.equal((JSON.parse(await site.answer('{"target":"/a/../about","headers":{"host":"h"}}')) as { status: number }).status, 400);
});
