// The site handler as a PUBLIC library entry point (`@johnhenry/sitefile/site-handler`): what it does with values an
// embedder passes, whatever the CLI would have refused first. Only the public module is imported here (plus the
// internal one where a test needs a hook the public options do not have), so these also run against what ships.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createSiteHandler, createSiteResponder, type SiteProxy, type SiteTree } from '../src/site-handler.js';
import { createSiteHandler as createCoreHandler } from '../src/site-core.js';
import { makeFile, Tree } from '../src/tree.js';

const enc = (s: string) => new TextEncoder().encode(s);
const treeOf = (files: Record<string, string | Uint8Array>): Tree =>
  Tree.fromFiles(Object.entries(files).map(([p, c]) => [p, makeFile(typeof c === 'string' ? enc(c) : c, 't')] as const));
const get = (handler: (r: Request) => Promise<Response>, url: string, headers: Record<string, string> = {}, method = 'GET') => handler(new Request(url, { method, headers }));
const at = (path: string) => `https://site.test${path}`;

// ---- 1. base fails closed

test('base: normalized by the handler, so a bare "secret" is /secret/, never "everything at /"', async () => {
  const t = treeOf({ '/index.html': 'home', '/a.html': 'a' });
  for (const base of ['secret', '/secret', '/secret/', 'secret/', 'https://user.github.io/secret/']) {
    const h = createSiteHandler(t, { base, hideBase: true });
    assert.equal((await get(h, at('/'))).status, 404, `${base}: / is hidden`);
    assert.equal((await get(h, at('/a'))).status, 404, `${base}: the site is not at /`);
    assert.equal((await get(h, at('/index.html'))).status, 404, base);
    const inside = await get(h, at('/secret/'));
    assert.equal(inside.status, 200, base);
    assert.equal(await inside.text(), 'home', base);
    assert.equal((await get(h, at('/secret/a'))).status, 200, base);
    const slash = await get(h, at('/secret'));
    assert.equal(slash.status, 301, base);
    assert.equal(slash.headers.get('location'), '/secret/', base);
  }
  // without hideBase `/` redirects into the prefix
  const open = await get(createSiteHandler(t, { base: 'repo' }), at('/'));
  assert.equal(open.status, 302);
  assert.equal(open.headers.get('location'), '/repo/');
});

test('base and rewriteBase: a value the handler cannot normalize throws when the handler is created', () => {
  const t = treeOf({ '/index.html': 'home' });
  for (const base of ['/a/../b', '/a\\b', '/a/%2e%2e/b', '/%2F', '/a%2fb', 'a\0b', '/a/%5cb', '/%zz']) {
    assert.throws(() => createSiteHandler(t, { base }), /base expects a path/, JSON.stringify(base));
    assert.throws(() => createSiteHandler(t, { base: () => base }), /base expects a path/, `function: ${JSON.stringify(base)}`);
    assert.throws(() => createSiteResponder(t, { base }), /base expects a path/, `responder: ${JSON.stringify(base)}`);
  }
  for (const rewriteBase of ['example.com', 'ftp://example.com/', '//example.com', 'https://', '/blog', 'https://exa mple.com']) {
    assert.throws(() => createSiteHandler(t, { rewriteBase }), /rewriteBase expects the production URL/, rewriteBase);
  }
  assert.doesNotThrow(() => createSiteHandler(t, { base: '', rewriteBase: 'https://example.com/blog/' }));
  assert.doesNotThrow(() => createSiteHandler(t, { base: () => undefined, rewriteBase: () => undefined }));
});

test("isolate: true is 'require-corp', false is off, and any other value throws when the handler is created (johnhenry/sitefile#366)", async () => {
  const t = treeOf({ '/index.html': 'home' });
  const coep = async (isolate: unknown): Promise<[number, string | null, string | null]> => {
    const r = await get(createSiteHandler(t, { isolate } as never), at('/'));
    return [r.status, r.headers.get('cross-origin-embedder-policy'), r.headers.get('cross-origin-opener-policy')];
  };
  // the type takes the boolean: `--isolate` alone means require-corp (src/cli/servers.ts, isolateOf)
  const typed: Parameters<typeof createSiteHandler>[1] = { isolate: true };
  assert.deepEqual(await coep(typed!.isolate), [200, 'require-corp', 'same-origin']);
  assert.deepEqual(await coep('require-corp'), [200, 'require-corp', 'same-origin']);
  assert.deepEqual(await coep('credentialless'), [200, 'credentialless', 'same-origin']);
  for (const off of [false, undefined, null]) assert.deepEqual(await coep(off), [200, null, null], String(off));
  const refused: [unknown, string][] = [['bogus', "'bogus'"], ['', "''"], ['true', "'true'"], ['Require-Corp', "'Require-Corp'"], [1, '1'], [0, '0'], [{}, 'an object'], [[], 'an array'], [() => 'require-corp', 'a function'], ['require-corp\r\nx-evil: 1', "'require-corp\r\nx-evil: 1'"]];
  for (const [isolate, shown] of refused) {
    const expected = { name: 'SitefileError', code: 'E_USAGE', detail: `isolate expects true, false, 'require-corp' or 'credentialless', got ${shown}` };
    assert.throws(() => createSiteHandler(t, { isolate } as never), expected, shown);
    assert.throws(() => createSiteResponder(t, { isolate } as never), expected, `responder: ${shown}`);
  }
});

test('serverId, cache and mime: a value that would reach a header as it is throws when the handler is created (johnhenry/sitefile#366)', async () => {
  const t = treeOf({ '/index.html': 'home', '/a.css': 'a{}' });
  const usage = (detail: string | RegExp) => (e: unknown): boolean => {
    const err = e as { code?: string; detail?: string };
    assert.equal(err.code, 'E_USAGE');
    if (typeof detail === 'string') assert.equal(err.detail, detail);
    else assert.match(err.detail ?? '', detail);
    return true;
  };
  for (const serverId of ['a\nb', 'a\r\nx-evil: 1', 'caf\u00e9', '\u2603', ' padded ', {}]) {
    assert.throws(() => createSiteHandler(t, { serverId } as never), usage('serverId expects printable ASCII characters (it is sent as the x-sitefile-server header)'), JSON.stringify(serverId));
  }
  assert.equal((await get(createSiteHandler(t, { serverId: '0123456789ab' }), at('/'))).headers.get('x-sitefile-server'), '0123456789ab');
  assert.equal((await get(createSiteHandler(t, { serverId: '' }), at('/'))).headers.get('x-sitefile-server'), null);

  for (const [cache, detail] of [
    [{ maxAge: 'abc' }, "cache.maxAge expects a whole number of seconds (0 or more), got 'abc'"],
    [{ maxAge: -1 }, 'cache.maxAge expects a whole number of seconds (0 or more), got -1'],
    [{ maxAge: 1.5 }, 'cache.maxAge expects a whole number of seconds (0 or more), got 1.5'],
    [{ maxAge: NaN }, 'cache.maxAge expects a whole number of seconds (0 or more), got NaN'],
    [{ maxAgeHtml: '60\r\nx-evil: 1' }, "cache.maxAgeHtml expects a whole number of seconds (0 or more), got '60\r\nx-evil: 1'"],
    [{ maxAgeHtml: Infinity }, 'cache.maxAgeHtml expects a whole number of seconds (0 or more), got Infinity'],
    ['1h', "cache expects an object ({ maxAge, immutable, maxAgeHtml }), got '1h'"],
  ] as const) {
    assert.throws(() => createSiteHandler(t, { cache } as never), usage(detail), detail);
  }
  const cached = createSiteHandler(t, { cache: { maxAge: 0, maxAgeHtml: 60, immutable: true } });
  assert.equal((await get(cached, at('/'))).headers.get('cache-control'), 'public, max-age=60');
  assert.equal((await get(cached, at('/a.css'))).headers.get('cache-control'), 'public, max-age=0, immutable');

  assert.throws(() => createSiteHandler(t, { mime: new Map([['css', 'text/css\r\nx-evil: 1']]) }), usage("mime expects a content type such as text/plain for 'css', got 'text/css\r\nx-evil: 1'"));
  assert.throws(() => createSiteHandler(t, { mime: new Map([['css', 'css']]) }), usage("mime expects a content type such as text/plain for 'css', got 'css'"));
  assert.throws(() => createSiteHandler(t, { mime: new Map([['css', 5]]) } as never), usage("mime expects a content type such as text/plain for 'css', got 5"));
  assert.throws(() => createSiteHandler(t, { mime: { css: 'text/css' } } as never), usage('mime expects a Map of extension to content type, got an object'));
  const typed = createSiteHandler(t, { mime: new Map([['css', 'text/x-css; charset=utf-8']]) });
  assert.equal((await get(typed, at('/a.css'))).headers.get('content-type'), 'text/x-css; charset=utf-8');

  // base and rewriteBase that are not strings are the same usage error, not a TypeError
  assert.throws(() => createSiteHandler(t, { base: 5 } as never), usage('base expects a path such as /repo/, got 5'));
  assert.throws(() => createSiteHandler(t, { rewriteBase: {} } as never), usage('rewriteBase expects the production URL such as https://example.com/, got an object'));

  // Options of the wrong shape: each answered 500 to requests (lastModified: a Date, a number, a string), or for
  // profile was accepted without complaint; all are refused when the handler is created.
  const fetch = async () => ({ bytes: enc('up') });
  const fullProfile = { htmlHandling: 'auto', redirectStatus: 301, siteFiles: true, notFound: 'nearest', slashHtml: 'redirect' };
  const shapes: [Record<string, unknown>, string][] = [
    [{ lastModified: 'nope' }, "lastModified expects a function that returns Unix seconds (or undefined), got 'nope'"],
    [{ lastModified: new Date(0) }, 'lastModified expects a function that returns Unix seconds (or undefined), got an object'],
    [{ lastModified: 12345 }, 'lastModified expects a function that returns Unix seconds (or undefined), got 12345'],
    [{ allowedHosts: 'example.com' }, "allowedHosts expects a list of host names, got 'example.com'"],
    [{ allowedHosts: [5] }, 'allowedHosts expects a list of host names, got an array'],
    [{ spa: true, spaExclude: '/api/*' }, "spaExclude expects a list of path patterns, got '/api/*'"],
    [{ spa: true, spaExclude: [null] }, 'spaExclude expects a list of path patterns, got an array'],
    [{ spa: true, spaFallback: 5 }, 'spaFallback expects a path such as /200.html, got 5'],
    [{ country: 5 }, 'country expects a country code such as us, got 5'],
    [{ content: 'x' }, "content expects an object with a read function, got 'x'"],
    [{ content: {} }, 'content expects an object with a read function, got an object'],
    [{ content: { read: 'x' } }, "content expects an object with a read function, got 'x'"],
    [{ content: { read: () => undefined, deflated: 'x' } }, "content.deflated expects a function, got 'x'"],
    [{ proxy: 'x' }, "proxy expects an object with a fetch function, got 'x'"],
    [{ proxy: {} }, 'proxy.fetch expects a function, got undefined'],
    [{ proxy: { fetch: 'x' } }, "proxy.fetch expects a function, got 'x'"],
    [{ proxy: { fetch, routes: {} } }, 'proxy.routes expects a list of { prefix, target }, got an object'],
    [{ proxy: { fetch, routes: [{ prefix: 5, target: 'https://a.example/' }] } }, 'proxy.routes expects a list of { prefix, target }, got an object'],
    [{ proxy: { fetch, allow: 'a.example' } }, "proxy.allow expects a list of host names, got 'a.example'"],
    [{ proxy: { fetch, allow: [5] } }, 'proxy.allow expects a list of host names, got an array'],
    [{ profile: 'netlify' }, "profile expects a routing profile (an object: hostProfile() or routingFor() make one), got 'netlify'"],
    [{ profile: { ...fullProfile, htmlHandling: 'drop-trailing-slash' } }, "profile.htmlHandling expects auto, force-slash, drop-slash, none, got 'drop-trailing-slash'"],
    [{ profile: { ...fullProfile, redirectStatus: 99999 } }, 'profile.redirectStatus expects a redirect status (300 to 399), got 99999'],
    [{ profile: { ...fullProfile, siteFiles: 'yes' } }, "profile.siteFiles expects true or false, got 'yes'"],
    [{ profile: { ...fullProfile, notFound: 1 } }, 'profile.notFound expects nearest, root or index, got 1'],
    [{ profile: { ...fullProfile, slashHtml: undefined } }, 'profile.slashHtml expects redirect or not-found, got undefined'],
  ];
  for (const [options, detail] of shapes) {
    assert.throws(() => createSiteHandler(t, options as never), usage(detail), detail);
    assert.throws(() => createSiteResponder(t, options as never), usage(detail), `responder: ${detail}`);
  }
  // null is "not given" for every option, and for the options themselves
  const nulls = { spa: null, proxy: null, spaExclude: null, spaFallback: null, serverId: null, lastModified: null, base: null, rewriteBase: null, allowedHosts: null, profile: null, hideBase: null, devNotFound: null, country: null, cors: null, isolate: null, cache: null, noindex: null, compress: null, mime: null, content: null };
  const withRule = treeOf({ '/index.html': 'home', '/a.css': 'a{}', '/_redirects': '/c /a.css 200 Country=us\n' });
  for (const h of [createSiteHandler(withRule, nulls as never), createSiteHandler(withRule, null as never), createSiteHandler(withRule, {})]) {
    assert.deepEqual([(await get(h, at('/'))).status, (await get(h, at('/a.css'))).status, (await get(h, at('/c'))).status, (await get(h, at('/missing'))).status], [200, 200, 404, 404]);
  }
  // the right shapes still work: a profile as routingFor makes it, lists of strings, a content reader
  const shaped = createSiteHandler(withRule, { profile: fullProfile as never, allowedHosts: ['site.test'], spa: true, spaExclude: ['/api/*'], spaFallback: '/index.html', country: 'us', content: { read: () => undefined }, proxy: { fetch, routes: [{ prefix: '/up', target: 'https://a.example/' }], allow: ['a.example'] } });
  assert.equal(await (await get(shaped, at('/c'), { host: 'site.test' })).text(), 'a{}');
  assert.equal(await (await get(shaped, at('/up/x'), { host: 'site.test' })).text(), 'up');
  // what a hook does later is its own: one that throws is a 500 for that request, never a crash
  const throwing = createSiteHandler(t, { lastModified: () => { throw new Error('clock'); } });
  assert.equal((await get(throwing, at('/'))).status, 500);
  assert.equal((await get(throwing, at('/missing'))).status, 404);

  // lastModified is read per request: a value that is not a time is no time, never "Invalid Date"
  for (const bad of [NaN, Infinity, 'yesterday', 1e300]) {
    const r = await get(createSiteHandler(t, { lastModified: () => bad as number }), at('/'));
    assert.deepEqual([r.status, r.headers.get('last-modified')], [200, null], String(bad));
  }
  assert.equal((await get(createSiteHandler(t, { lastModified: () => 1_700_000_000 }), at('/'))).headers.get('last-modified'), 'Tue, 14 Nov 2023 22:13:20 GMT');
});

test('base given as a function: checked once at construction; a later value it cannot normalize answers 500, never the whole site', async () => {
  const t = treeOf({ '/index.html': 'home' });
  let value: string | undefined = 'repo';
  const h = createSiteHandler(t, { base: () => value, hideBase: true });
  assert.equal(await (await get(h, at('/repo/'))).text(), 'home');
  value = '/a/../b';
  assert.equal((await get(h, at('/repo/'))).status, 500);
  assert.equal((await get(h, at('/'))).status, 500);
  value = undefined;
  assert.equal(await (await get(h, at('/'))).text(), 'home');
});

test('rewriteBase is normalized like the CLI does (a trailing slash, a query and a fragment are dropped)', async () => {
  const t = treeOf({ '/index.html': '<a href="https://example.com/blog/x">x</a>' });
  const h = createSiteHandler(t, { rewriteBase: 'https://example.com/blog/?q#f' });
  assert.equal(await (await get(h, at('/'))).text(), '<a href="https://site.test/x">x</a>');
});

// ---- 2. the proxy has a policy of its own

const PROXY_FAILED = '502 Bad Gateway: the request could not be proxied\n';

function proxySite(target: string): Tree {
  return treeOf({ '/index.html': 'home', '/_redirects': `/p ${target} 200\n/p/* ${target.replace(/\/$/, '')}/:splat 200\n` });
}

function spyProxy(extra: Partial<SiteProxy> = {}): { proxy: SiteProxy; seen: Array<{ target: string; method: string; headers: Record<string, string>; redirect: string }> } {
  const seen: Array<{ target: string; method: string; headers: Record<string, string>; redirect: string }> = [];
  return {
    seen,
    proxy: {
      ...extra,
      fetch: async (target, request) => {
        seen.push({ target, method: request.method, headers: { ...request.headers }, redirect: request.redirect });
        return { status: 200, headers: [['content-type', ['text/plain']]], bytes: enc('upstream') };
      },
    },
  };
}

const REFUSED = [
  'http://169.254.169.254/latest/meta-data/',
  'https://169.254.169.254/latest/meta-data/',
  'http://example.com/',
  'https://127.0.0.1/',
  'https://127.1/',
  'https://2130706433/',
  'https://0x7f.0.0.1/',
  'https://0.0.0.0/',
  'https://localhost/',
  'https://app.localhost/',
  'https://localhost./',
  'https://10.1.2.3/',
  'https://172.16.0.1/',
  'https://172.31.255.255/',
  'https://192.168.1.1/',
  'https://100.64.0.1/',
  'https://192.0.2.1/',
  'https://224.0.0.1/',
  'https://255.255.255.255/',
  'https://[::1]/',
  'https://[::]/',
  'https://[fe80::1]/',
  'https://[fd00::1]/',
  'https://[::ffff:127.0.0.1]/',
  'https://[::ffff:a9fe:a9fe]/',
  'https://[64:ff9b::7f00:1]/',
  'https://[2002:7f00:1::]/',
  'https://[2001:db8::1]/',
  'https://metadata/',
  'https://printer.local/',
  'https://db.internal/',
  'https://user:secret@example.com/',
];

test('the handler refuses a _redirects proxy target that is not public by its literal host, before any fetch', async () => {
  for (const target of REFUSED) {
    const { proxy, seen } = spyProxy();
    const h = createSiteHandler(proxySite(target), { proxy });
    const r = await get(h, at('/p'));
    assert.equal(r.status, 502, target);
    assert.equal(await r.text(), PROXY_FAILED, target);
    assert.deepEqual(seen, [], `${target} must not reach the fetch`);
  }
});

test('public https hosts and addresses are fetched, with redirect: manual', async () => {
  for (const target of ['https://example.com/', 'https://api.example.com:8443/v1/', 'https://8.8.8.8/', 'https://[2606:4700::1111]/', 'https://[2002:808:808::]/']) {
    const { proxy, seen } = spyProxy();
    const r = await get(createSiteHandler(proxySite(target), { proxy }), at('/p/a?x=1'));
    assert.equal(r.status, 200, target);
    assert.equal(await r.text(), 'upstream', target);
    assert.equal(seen.length, 1, target);
    assert.equal(seen[0]!.redirect, 'manual');
    assert.equal(seen[0]!.method, 'GET');
  }
});

test('proxy.allow widens the policy for the hosts it names; a route target host is allowed by being written', async () => {
  const cases: Array<[string, string[]]> = [
    ['http://169.254.169.254/x', ['169.254.169.254']],
    ['https://localhost:3000/x', ['localhost']],
    ['http://svc.internal/x', ['.internal']],
    ['https://a.b.corp.test/x', ['.corp.test']],
    ['https://corp.test/x', ['.corp.test']],
    ['https://[::1]/x', ['::1']],
    ['http://EXAMPLE.com/x', ['Example.COM']],
  ];
  for (const [target, allow] of cases) {
    const { proxy, seen } = spyProxy({ allow });
    const r = await get(createSiteHandler(proxySite(target), { proxy }), at('/p'));
    assert.equal(r.status, 200, `${target} with ${allow}`);
    assert.equal(seen.length, 1, target);
  }
  // the allow-list names hosts: it does not let another one through
  const { proxy, seen } = spyProxy({ allow: ['api.example.com'] });
  const r = await get(createSiteHandler(proxySite('https://10.0.0.1/x'), { proxy }), at('/p'));
  assert.equal(r.status, 502);
  assert.deepEqual(seen, []);
  // a --proxy route is the embedder's own configuration
  const routed = spyProxy({ routes: [{ prefix: '/api', target: 'http://localhost:3000/base' }] });
  const ok = await get(createSiteHandler(treeOf({ '/index.html': 'home' }), { proxy: routed.proxy }), at('/api/a%20b?q=1'));
  assert.equal(ok.status, 200);
  assert.deepEqual(routed.seen.map((s) => s.target), ['http://localhost:3000/base/a%20b?q=1']);
  assert.throws(() => createSiteHandler(treeOf({}), { proxy: { routes: [{ prefix: '/x', target: 'not a url' }], fetch: async () => ({ bytes: new Uint8Array(0) }) } }), /not a URL/);
});

test('the upstream request carries no cookie, authorization or host (and the upstream set-cookie does not come back)', async () => {
  const seen: Array<Record<string, string>> = [];
  const proxy: SiteProxy = {
    fetch: async (_target, request) => {
      seen.push({ ...request.headers });
      return { status: 200, headers: [['content-type', ['text/plain']], ['set-cookie', ['sid=1; Path=/']], ['x-up', ['1']]], bytes: enc('ok') };
    },
  };
  const h = createSiteHandler(proxySite('https://example.com/'), { proxy });
  const r = await get(h, at('/p/a'), {
    cookie: 'session=abc',
    authorization: 'Basic Zm9vOmJhcg==',
    'proxy-authorization': 'Basic Zm9vOmJhcg==',
    host: 'victim.test',
    'x-forwarded-for': '1.2.3.4',
    origin: 'https://site.test',
    referer: 'https://site.test/',
    accept: 'text/html',
    'accept-language': 'en',
    range: 'bytes=0-9',
    'if-none-match': '"x"',
    'if-modified-since': 'Sun, 06 Nov 1994 08:49:37 GMT',
  });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('set-cookie'), null);
  assert.equal(r.headers.get('x-up'), '1');
  assert.deepEqual(seen, [{ accept: 'text/html', 'accept-language': 'en', range: 'bytes=0-9', 'if-none-match': '"x"', 'if-modified-since': 'Sun, 06 Nov 1994 08:49:37 GMT' }]);
});

test('an upstream redirect is an upstream error, and the 502 never says what the fetch threw', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const redirecting: SiteProxy = { fetch: async () => ({ status, headers: [['location', ['http://169.254.169.254/']]], bytes: new Uint8Array(0) }) };
    const r = await get(createSiteHandler(proxySite('https://example.com/'), { proxy: redirecting }), at('/p'));
    assert.equal(r.status, 502, String(status));
    assert.equal(r.headers.get('location'), null);
    assert.equal(await r.text(), PROXY_FAILED);
  }
  const logged: string[] = [];
  const throwing: SiteProxy = {
    fetch: async () => {
      throw new Error('connect ECONNREFUSED https://admin:hunter2@db.example.com/x?token=abc123#frag at 10.0.0.9');
    },
  };
  const h = createCoreHandler(proxySite('https://example.com/'), { proxy: throwing, log: (line) => logged.push(line) });
  const r = await get(h, at('/p'));
  assert.equal(r.status, 502);
  const body = await r.text();
  assert.equal(body, PROXY_FAILED);
  assert.doesNotMatch(body, /hunter2|abc123|ECONNREFUSED|10\.0\.0\.9/);
  // the detail goes to the operator's hook, redacted
  assert.equal(logged.length, 1);
  assert.match(logged[0]!, /ECONNREFUSED/);
  assert.doesNotMatch(logged[0]!, /hunter2|admin|abc123|frag/);
  // a handler with no proxy: 502, fixed message
  const none = await get(createSiteHandler(proxySite('https://example.com/')), at('/p'));
  assert.equal(none.status, 502);
  assert.equal(await none.text(), PROXY_FAILED);
});

test('an upstream status a Response cannot carry (1xx, 204/205/304 with a body, out of range) is a 502, not a 500', async () => {
  const answer = (status: number | undefined, bytes: string): SiteProxy => ({ fetch: async () => ({ ...(status !== undefined ? { status } : {}), headers: [], bytes: enc(bytes) }) });
  for (const [status, body] of [[100, ''], [101, ''], [102, 'x'], [199, ''], [204, 'x'], [205, 'x'], [304, 'x'], [600, ''], [0, ''], [999, ''], [200.5, '']] as const) {
    const r = await get(createSiteHandler(proxySite('https://example.com/'), { proxy: answer(status, body) }), at('/p'));
    assert.equal(r.status, 502, `${status} with ${JSON.stringify(body)}`);
    assert.equal(await r.text(), PROXY_FAILED);
  }
  for (const status of [204, 205, 304]) {
    const r = await get(createSiteHandler(proxySite('https://example.com/'), { proxy: answer(status, '') }), at('/p'));
    assert.equal(r.status, status);
    assert.equal(await r.text(), '');
  }
  const head = await get(createSiteHandler(proxySite('https://example.com/'), { proxy: answer(200, 'abc') }), at('/p'), {}, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '3');
});

// ---- 3. Host is not reflected without an allow-list

const rewriteSite = treeOf({
  '/index.html': '<a href="https://prod.test/x">x</a>',
  '/style.css': 'a{background:url(https://prod.test/i.png)}',
  '/feed.xml': '<link>https://prod.test/f</link>',
});

test('the origin written by rewriteBase is the request URL, whatever the Host header says', async () => {
  const h = createSiteHandler(rewriteSite, { rewriteBase: 'https://prod.test' });
  for (const host of ['evil.test', 'evil.test:8080', 'victim.test"><script>']) {
    const r = await get(h, 'https://good.test:8443/', { host });
    assert.equal(r.status, 200);
    const body = await r.text();
    assert.equal(body, '<a href="https://good.test:8443/x">x</a>');
    assert.doesNotMatch(body, /evil|victim/);
  }
  assert.equal(await (await get(h, 'http://plain.test/style.css')).text(), 'a{background:url(http://plain.test/i.png)}');
  assert.equal(await (await get(h, 'https://good.test/feed.xml')).text(), '<link>https://good.test/f</link>');
  // a responder with no URL has no origin to write: pages are left as they are
  const r = await createSiteResponder(rewriteSite, { rewriteBase: 'https://prod.test' })({ method: 'GET', target: '/', headers: new Headers({ host: 'evil.test' }) });
  assert.equal(await r.response.text(), '<a href="https://prod.test/x">x</a>');
});

test('allowedHosts: the Host header is checked (403 for others) and then is the host written; the scheme stays the URL\'s', async () => {
  const h = createSiteHandler(rewriteSite, { rewriteBase: 'https://prod.test', allowedHosts: ['good.test', '.dev.test'] });
  const ok = await get(h, 'https://good.test/', { host: 'good.test:9000' });
  assert.equal(await ok.text(), '<a href="https://good.test:9000/x">x</a>');
  assert.equal(await (await get(h, 'http://good.test/', { host: 'GOOD.test' })).text(), '<a href="http://GOOD.test/x">x</a>');
  assert.equal(await (await get(h, 'https://a.b.dev.test/', { host: 'a.b.dev.test' })).text(), '<a href="https://a.b.dev.test/x">x</a>');
  // no Host header: the URL's host
  assert.equal(await (await get(h, 'https://good.test/')).text(), '<a href="https://good.test/x">x</a>');
  for (const host of ['evil.test', 'good.test.evil.test', 'notdev.test', 'localhost.evil.test']) {
    const r = await get(h, 'https://good.test/', { host });
    assert.equal(r.status, 403, host);
    assert.match(await r.text(), /<h1>403 Forbidden<\/h1><p>This server answers requests for localhost and IP addresses only/);
  }
  // refused before anything is looked up, whatever the method or path
  assert.equal((await get(h, 'https://good.test/missing', { host: 'evil.test' })).status, 403);
  assert.equal((await get(h, 'https://good.test/', { host: 'evil.test' }, 'POST')).status, 403);
  assert.equal((await get(createSiteHandler(rewriteSite, { cors: true, allowedHosts: [] }), 'https://good.test/', { host: 'evil.test' }, 'OPTIONS')).status, 403);
  // localhost and addresses always pass; '*' allows every name
  assert.equal((await get(h, 'https://good.test/', { host: 'localhost:3000' })).status, 200);
  assert.equal((await get(h, 'https://good.test/', { host: '192.168.1.5' })).status, 200);
  assert.equal((await get(createSiteHandler(rewriteSite, { allowedHosts: ['*'] }), 'https://good.test/', { host: 'anything.test' })).status, 200);
  // a Host that is not safe to write into a page is not written
  const unsafe = await get(createSiteHandler(rewriteSite, { rewriteBase: 'https://prod.test', allowedHosts: ['*'] }), 'https://good.test/', { host: 'a b' });
  assert.equal(await unsafe.text(), '<a href="https://prod.test/x">x</a>');
});

// ---- 4. the public surface

test('the ./site-handler subpath exports createSiteHandler, createSiteResponder and the attachment chain, nothing else', async () => {
  const sub = (await import('../src/site-handler.js')) as Record<string, unknown>;
  // The two handlers, and what an `attachments` option is made of (johnhenry/sitefile#374).
  assert.deepEqual(Object.keys(sub).sort(), ['AttachmentFailure', 'createAttachmentChain', 'createSiteHandler', 'createSiteResponder']);
  const main = (await import('../src/index.js')) as Record<string, unknown>;
  assert.equal(main.createSiteHandler, sub.createSiteHandler);
  assert.equal(main.createSiteResponder, sub.createSiteResponder);
  // nothing else of the handler's implementation leaks into the main export either
  const core = (await import('../src/site-core.js')) as Record<string, unknown>;
  const internals = Object.keys(core).filter((k) => !['createSiteHandler', 'createSiteResponder'].includes(k));
  assert.ok(internals.length > 30, 'the internals are in the implementation module');
  assert.deepEqual(internals.filter((k) => k in main), []);
  // the package map points the subpath at the public module only
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { exports: Record<string, { default: string }> };
  assert.equal(pkg.exports['./site-handler']!.default, './lib/src/site-handler.js');
  assert.equal(Object.keys(pkg.exports).some((k) => k.includes('site-core')), false);
});

test('the public options carry no hooks: log, warn, injectReload and operator passed anyway are ignored', async () => {
  const lines: string[] = [];
  const loose = { injectReload: true, warn: (m: string) => lines.push(m), log: (m: string) => lines.push(m), operator: true } as unknown as Parameters<typeof createSiteHandler>[1];
  const t = treeOf({ '/index.html': '<body>home</body>', '/_redirects': '/p https://127.0.0.1/ 200\n' });
  const h = createSiteHandler(t, { ...loose, proxy: { fetch: async () => ({ bytes: enc('reached') }) } });
  assert.equal(await (await get(h, at('/'), { 'sec-fetch-mode': 'navigate' })).text(), '<body>home</body>');
  // `operator` would switch the handler's proxy policy off: it must not be reachable from here
  assert.equal((await get(h, at('/p'))).status, 502);
});

// ---- 7. traversal through the handler itself

/** A tree that records every path it is asked about. */
function spyTree(files: Record<string, string>): { tree: SiteTree; asked: string[] } {
  const inner = treeOf(files);
  const asked: string[] = [];
  return {
    asked,
    tree: {
      get: (p) => (asked.push(p), inner.get(p)),
      isFile: (p) => (asked.push(p), inner.isFile(p)),
      isDirectory: (p) => (asked.push(p), inner.isDirectory(p)),
      entries: () => inner.entries(),
    },
  };
}

test('traversal through the handler with Request objects: nothing outside the tree is looked up, whatever the spelling', async () => {
  const cases: Array<[string, number, string | undefined]> = [
    // the platform resolves dot segments before the handler sees them: the lookup is the clean path
    ['/a/../v.txt', 200, '/v.txt'],
    ['/a/./../v.txt', 200, '/v.txt'],
    ['/%2e%2e/v.txt', 200, '/v.txt'],
    ['/%2E%2E/%2e%2e/v.txt', 200, '/v.txt'],
    ['/..%2fv.txt', 400, undefined],
    ['/a%2f..%2fv.txt', 400, undefined],
    ['/a%2Fb', 400, undefined],
    ['/a%5cb', 400, undefined],
    ['/a%5C..%5Cv.txt', 400, undefined],
    ['/%5c..%5cv.txt', 400, undefined],
    ['/a/..%5cv.txt', 400, undefined],
    ['/a%00b', 400, undefined],
    ['/%00', 400, undefined],
    ['/a%0ab', 400, undefined],
    ['/%2e%2e%2f%2e%2e%2fetc/passwd', 400, undefined],
    ['/..%00/v.txt', 400, undefined],
    ['/%', 400, undefined],
    ['/%zz', 400, undefined],
    ['/%c0%af', 400, undefined],
    ['//v.txt', 200, '/v.txt'],
    ['///v.txt', 200, '/v.txt'],
    ['//etc/passwd', 404, undefined],
    ['/etc/passwd', 404, undefined],
    ['/a/b/../../../../etc/passwd', 404, undefined],
  ];
  for (const [path, status, served] of cases) {
    const { tree, asked } = spyTree({ '/v.txt': 'file', '/404.html': 'gone' });
    const h = createSiteHandler(tree);
    const r = await get(h, `https://site.test${path}`);
    const body = await r.text();
    assert.equal(r.status, status === 404 ? 404 : status, path);
    if (status === 200) assert.equal(body, 'file', path);
    if (served !== undefined) assert.ok(asked.includes(served), `${path} asked ${asked}`);
    for (const p of asked) assert.match(p, /^\/[^\\\0]*$/, `${path} looked up ${JSON.stringify(p)}`);
    for (const p of asked) assert.ok(!p.split('/').some((s) => s === '..' || s === '.') && !p.includes('//') && !/[\\\0\u0001-\u001f]/.test(p), `${path} looked up ${JSON.stringify(p)}`);
    if (status === 400) assert.deepEqual(asked.filter((p) => p !== '/_redirects' && p !== '/_headers'), [], `${path}: a 400 looks no path up`);
  }
  // under --base too: the prefix does not make a traversal reach further
  const based = createSiteHandler(spyTree({ '/v.txt': 'file' }).tree, { base: 'repo' });
  assert.equal((await get(based, at('/repo/%2e%2e/v.txt'))).status, 404);
  assert.equal((await get(based, at('/repo/..%2fv.txt'))).status, 400);
  assert.equal(await (await get(based, at('/repo/a/../v.txt'))).text(), 'file');
});

// ---- 7. byte ranges, edge cases

test('ranges: suffix, open-ended, multi-range, unsatisfiable, an empty file, and a range on a body that has a .br sidecar', async () => {
  const h = createSiteHandler(treeOf({ '/v.txt': '0123456789', '/empty.txt': '', '/big.js': 'x'.repeat(2000), '/big.js.br': 'BR' }));
  const range = (path: string, value: string, extra: Record<string, string> = {}) => get(h, at(path), { range: value, ...extra });
  const suffix = await range('/v.txt', 'bytes=-3');
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers.get('content-range'), 'bytes 7-9/10');
  assert.equal(await suffix.text(), '789');
  const wide = await range('/v.txt', 'bytes=-99');
  assert.equal(wide.status, 206);
  assert.equal(wide.headers.get('content-range'), 'bytes 0-9/10');
  const open = await range('/v.txt', 'bytes=4-');
  assert.equal(open.headers.get('content-range'), 'bytes 4-9/10');
  assert.equal(await open.text(), '456789');
  const clipped = await range('/v.txt', 'bytes=8-99');
  assert.equal(clipped.headers.get('content-range'), 'bytes 8-9/10');
  // several ranges: this server answers the whole file (RFC 9110 allows ignoring a Range)
  for (const value of ['bytes=0-1,3-4', 'bytes=0-1, -2']) {
    const multi = await range('/v.txt', value);
    assert.equal(multi.status, 200, value);
    assert.equal(multi.headers.get('content-range'), null);
    assert.equal(await multi.text(), '0123456789');
  }
  for (const value of ['bytes=10-', 'bytes=99-120', 'bytes=-0']) {
    const bad = await range('/v.txt', value);
    assert.equal(bad.status, 416, value);
    assert.equal(bad.headers.get('content-range'), 'bytes */10');
    assert.equal(await bad.text(), '');
  }
  // not a range at all: ignored
  for (const value of ['bytes=5-2', 'items=0-1', 'bytes=a-b', 'bytes=', 'bytes=1']) assert.equal((await range('/v.txt', value)).status, 200, value);
  // an empty file has no satisfiable range
  for (const value of ['bytes=0-', 'bytes=0-0', 'bytes=-1']) {
    const r = await range('/empty.txt', value);
    assert.equal(r.status, 416, value);
    assert.equal(r.headers.get('content-range'), 'bytes */0');
  }
  assert.equal((await get(h, at('/empty.txt'))).status, 200);
  // a range of a file that has a .br sidecar is cut from the file itself, not from the compressed variant
  const br = await range('/big.js', 'bytes=0-9', { 'accept-encoding': 'br' });
  assert.equal(br.status, 206);
  assert.equal(br.headers.get('content-encoding'), null);
  assert.equal(br.headers.get('content-range'), 'bytes 0-9/2000');
  assert.equal(await br.text(), 'xxxxxxxxxx');
  assert.equal((await get(h, at('/big.js'), { 'accept-encoding': 'br' })).headers.get('content-encoding'), 'br');
  // a range of a HEAD is the whole headers, and If-Range with another validator gives the whole file
  assert.equal((await get(h, at('/v.txt'), { range: 'bytes=0-1' }, 'HEAD')).status, 200);
  assert.equal((await range('/v.txt', 'bytes=0-1', { 'if-range': '"other"' })).status, 200);
});
