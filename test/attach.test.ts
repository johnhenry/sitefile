// Serve-time attachments, ABI v1 (johnhenry/sitefile#374, docs/design/attachments.md): the module checks, what
// crosses in and out, where the chain runs relative to the server's own rules, the limits, and that every failure
// is a 500 and never the file. The module under test is test/fixtures/attach/probe.wasm, whose behaviour is its
// config (see test/fixtures/attach/probe-src/src/lib.rs).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { applyHeaderEdits, ATTACH_MAX_CALLS, ATTACH_MAX_RESULT, attachRequestJson, AttachmentFailure, parseAttachResult, type AttachmentDeclaration } from '../src/attach.js';
import { checkAttachmentModule, NodeAttachmentRunner } from '../src/attach-node.js';
import { attachmentName, isModulePath, loadAttachments, parseAttachSpec, safeRewrite, type AttachSpec, type LoadedAttachments } from '../src/attachments.js';
import { sha256 } from '../src/digest.js';
import { SitefileError } from '../src/errors.js';
import { BasicAuth, makeVerifier } from '../src/serve-auth.js';
import { closeServer, createSiteServer, listen } from '../src/server.js';
import { createSiteResponder, ERROR_PAGE, type SiteCoreOptions } from '../src/site-core.js';
import { createSiteHandler } from '../src/site-handler.js';
import { makeFile, Tree } from '../src/tree.js';
import { repoRoot } from './helpers/cli.js';

const PROBE = path.join(repoRoot, 'test', 'fixtures', 'attach', 'probe.wasm');
const pluginFixture = (name: string): Promise<Buffer> => readFile(path.join(repoRoot, 'test', 'fixtures', 'wasm', `${name}.wasm`));
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

const SITE: Record<string, string> = {
  '/index.html': '<h1>home</h1>',
  '/secret.txt': 'the file\n',
  '/fr/index.html': '<h1>accueil</h1>',
  '/new.html': '<h1>new</h1>',
  '/404.html': '<h1>not here</h1>',
  '/_redirects': '/old /new 301\n/moved/* /fr/:splat 200\n',
  '/_headers': '/*\n  x-from: site\n  x-keep: site\n',
};
const tree = Tree.fromFiles(Object.entries(SITE).map(([p, c]) => [p, makeFile(enc(c), 'test')]));

const open: LoadedAttachments[] = [];
after(() => {
  for (const a of open) a.close();
});

/** A long time limit unless a test is about the limit: this machine may be busy. */
const SLOW = { timeoutMs: 20000 };

interface Probe {
  respond: (target: string, init?: { method?: string; headers?: Record<string, string>; remoteAddress?: string }) => Promise<{ status: number; headers: Headers; body: string }>;
  log: string[];
}

/** A site handler with one probe attachment per config, in order. */
async function probes(configs: ReadonlyArray<string | Partial<AttachSpec>>, options: SiteCoreOptions = {}, limits: { timeoutMs?: number; memoryMiB?: number } = SLOW): Promise<Probe> {
  const log: string[] = [];
  const specs = configs.map((c): AttachSpec => ({ module: PROBE, request: true, response: true, sensitiveHeaders: false, setCookies: false, config: '', ...(typeof c === 'string' ? { config: c } : c) }));
  const loaded = await loadAttachments(specs, { ...limits, log: (l) => log.push(l) });
  open.push(loaded);
  const handler = createSiteResponder(tree, { ...options, attachments: loaded.chain, log: (l) => log.push(l) });
  return {
    log,
    respond: async (target, init = {}) => {
      const r = await handler({ method: init.method ?? 'GET', target, headers: new Headers(init.headers ?? {}), ...(init.remoteAddress !== undefined ? { remoteAddress: init.remoteAddress } : {}) });
      return { status: r.response.status, headers: r.response.headers, body: await r.response.text() };
    },
  };
}

const raw = (o: unknown): string => `raw=${JSON.stringify(o)}`;

test('--attach specs: module, digest, options and a config that is taken as it is', () => {
  const d = `sha256:${'ab'.repeat(32)}`;
  assert.deepEqual(parseAttachSpec('./gate.wasm'), { module: './gate.wasm', config: '', request: true, response: true, sensitiveHeaders: false, setCookies: false });
  assert.deepEqual(parseAttachSpec(`./gate.wasm@${d},headers=sensitive,cookies=set,phases=request,memory=8,timeout=200,max-result=4096,max-module=100000:keys=a:b,c;;x=1`), {
    module: './gate.wasm',
    integrity: d,
    config: 'keys=a:b,c;;x=1',
    request: true,
    response: false,
    sensitiveHeaders: true,
    setCookies: true,
    memoryMiB: 8,
    timeoutMs: 200,
    maxResultBytes: 4096,
    maxModuleBytes: 100000,
  });
  assert.equal(parseAttachSpec('a.wasm,phases=response').request, false);
  assert.equal(parseAttachSpec('a.wasm,phases=request+response:').config, '');
  assert.equal(parseAttachSpec('C:\\mods\\a.wasm:cfg').module, 'C:\\mods\\a.wasm');
  assert.equal(parseAttachSpec(`a.wasm@${d}:x`).config, 'x');
  const usage = (spec: string, message: string): void => assert.throws(() => parseAttachSpec(spec), (e) => e instanceof SitefileError && e.code === 'E_USAGE' && e.message === message, spec);
  usage(':config', "--attach expects <module.wasm>[@sha256:<digest>][,option=value...][:<config>], got ':config'");
  usage('a.wasm@sha256:abc', "--attach a.wasm: a digest is sha256: and 64 hex digits, got 'sha256:abc'");
  usage('a.wasm,headers=all', "--attach a.wasm: unknown option 'headers=all' (headers=sensitive, cookies=set, phases=request|response|request+response, memory=<MiB>, timeout=<ms>, max-result=<bytes>, max-module=<bytes>)");
  usage('a.wasm,memory=0', "--attach a.wasm: memory expects a number of MiB from 1 to 4096, got '0'");
  usage('a.wasm,timeout=1e3', "--attach a.wasm: timeout expects a number of milliseconds from 1 to 600000, got '1e3'");
  assert.equal(attachmentName('./mods/My Gate.WASM'), 'My_Gate');
  assert.equal(isModulePath('gate'), false);
  assert.equal(isModulePath('gate.wasm') && isModulePath('./gate'), true);
  assert.deepEqual(safeRewrite('/a/%62/'), { path: '/a/b/' });
  assert.equal(safeRewrite('/a/../b'), undefined);
});

test('a module is checked before a server starts: size, imports, exports, digest', async () => {
  const probe = await readFile(PROBE);
  assert.equal(checkAttachmentModule('probe', probe), sha256(probe));
  assert.equal(checkAttachmentModule('probe', probe, sha256(probe)), sha256(probe));
  const refused = (f: () => unknown, code: string, message: string): void => assert.throws(f, (e) => e instanceof SitefileError && e.code === code && e.message === message);
  refused(() => checkAttachmentModule('probe', probe, sha256(enc('other'))), 'E_INTEGRITY', `attachment 'probe': integrity mismatch: expected ${sha256(enc('other'))}, got ${sha256(probe)}`);
  refused(() => checkAttachmentModule('probe', probe, undefined, 1000), 'E_ATTACHMENT', `attachment 'probe': the module is ${probe.byteLength} bytes, more than the 1000 allowed`);
  refused(() => checkAttachmentModule('x', enc('not wasm')), 'E_ATTACHMENT', "attachment 'x': not a valid WebAssembly module");
  refused(
    () => checkAttachmentModule('x', new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
    'E_ATTACHMENT',
    "attachment 'x': an attachment must export memory 'memory'",
  );
  // A module that imports anything cannot be attached, whatever it exports.
  const imports = await pluginFixture('imports');
  assert.throws(() => checkAttachmentModule('x', imports), (e) => e instanceof SitefileError && e.code === 'E_ATTACHMENT' && /^attachment 'x': an attachment can't import anything, so it can't reach files, the network or the clock; this module imports /.test(e.message));
  // The memory limit is per memory: a module may have one (this one asks for 128 MiB more).
  const memories = await pluginFixture('attach-memories');
  refused(() => checkAttachmentModule('x', memories), 'E_ATTACHMENT', "attachment 'x': an attachment may have one memory; this module has 3");
  // A build plugin is not an attachment (and the other way round: PLUGIN refuses the probe).
  refused(
    () => checkAttachmentModule('x', new Uint8Array(0)),
    'E_ATTACHMENT',
    "attachment 'x': not a valid WebAssembly module",
  );
  const plugin = await pluginFixture('const');
  refused(() => checkAttachmentModule('x', plugin), 'E_ATTACHMENT', "attachment 'x': an attachment must export function 'sitefile_attach' (it exports sitefile_transform: it is a build plugin, for PLUGIN and TRANSFORM)");
  await assert.rejects(loadAttachments([parseAttachSpec('./no-such.wasm')], { cwd: repoRoot }), (e) => e instanceof SitefileError && e.code === 'E_NOT_FOUND' && e.message === "attachment 'no-such': './no-such.wasm' does not exist");
  // No digest: the server starts, and says which digest would pin the file.
  const warnings: string[] = [];
  const loaded = await loadAttachments([parseAttachSpec(`${PROBE}`)], { warn: (m) => warnings.push(m) });
  open.push(loaded);
  assert.deepEqual(warnings, [`attachment 'probe' has no digest, so ${PROBE} is trusted as it is (pin it as ${PROBE}@${sha256(probe)})`]);
  assert.deepEqual(loaded.list.map((a) => [a.name, a.file, a.digest, a.pinned]), [['probe', PROBE, sha256(probe), false]]);
});

test('what an attachment is given: the path the rules match, sorted headers without credentials, the client, random and now', async () => {
  const p = await probes(['saw=x-saw', 'request@client=x-client'], { base: '/docs/' });
  let r = await p.respond('/docs/fr/?a=1&b=2', { headers: { 'Accept-Language': 'fr', Authorization: 'Basic eDp5', Cookie: 'k=v', 'Proxy-Authorization': 'x', 'X-Api-Key': 'k1' }, remoteAddress: '203.0.113.9' });
  assert.equal(r.status, 200);
  // The response phase ran last, so its line is the one that is left: the request fields again, plus the status and
  // the names of the headers about to be sent (the request phase's own edits among them).
  assert.equal(
    r.headers.get('x-saw'),
    'response GET path=/fr/ raw=/docs/fr/ query=a=1&b=2 headers=accept-language,x-api-key random=true now=true status=200 response=accept-ranges,cache-control,content-length,content-type,etag,x-content-type-options,x-from,x-keep,x-saw,x-client',
  );
  assert.equal(r.headers.get('x-client'), '203.0.113.9');
  const q = await probes([{ config: 'request@saw=x-saw', sensitiveHeaders: true }, 'request@client=x-client']);
  r = await q.respond('/secret.txt', { headers: { Authorization: 'Basic eDp5', Cookie: 'k=v', 'Proxy-Authorization': 'x' } });
  assert.equal(r.headers.get('x-saw'), 'request GET path=/secret.txt raw=/secret.txt query= headers=authorization,cookie,proxy-authorization random=true now=true');
  assert.equal(r.headers.get('x-client'), '-', 'no listener, no address');
  assert.deepEqual(p.log, []);
});

test('pass: set and remove win over _headers and built-in headers; "before" puts a default under them', async () => {
  let p = await probes([raw({ pass: true, set: [['X-From', ' attachment '], ['x-new', 'a'], ['x-new', 'b']], remove: ['x-keep', 'Access-Control-Allow-Origin'] })], { cors: true });
  let r = await p.respond('/secret.txt');
  assert.equal(r.body, 'the file\n');
  assert.equal(r.headers.get('x-from'), 'attachment', 'over _headers, trimmed');
  assert.equal(r.headers.get('x-new'), 'a, b');
  assert.equal(r.headers.get('x-keep'), null);
  assert.equal(r.headers.get('access-control-allow-origin'), null, 'a built-in header can be removed');
  p = await probes([`request@${raw({ pass: true, before: true, set: [['x-from', 'default'], ['x-only', 'default']], remove: ['access-control-allow-origin'] })}`], { cors: true });
  r = await p.respond('/secret.txt');
  assert.equal(r.headers.get('x-from'), 'site', '_headers wins over a "before" edit');
  assert.equal(r.headers.get('x-only'), 'default');
  assert.equal(r.headers.get('access-control-allow-origin'), null);
  // The 404 page is just a response: the request phase ran, and the response phase sees 404.
  p = await probes(['response@saw=x-saw']);
  r = await p.respond('/nope');
  assert.equal(r.status, 404);
  assert.match(r.headers.get('x-saw')!, /^response GET path=\/nope .* status=404 /);
  // The root path keeps its meaning with a chain in the way (it is a directory request: `/index.html`, not a redirect).
  r = await p.respond('/');
  assert.deepEqual([r.status, r.body], [200, '<h1>home</h1>']);
  assert.match(r.headers.get('x-saw')!, /^response GET path=\/ raw=\/ /);
  // HEAD runs the same chain; only the body is dropped.
  r = await p.respond('/secret.txt', { method: 'HEAD' });
  assert.match(r.headers.get('x-saw')!, /^response HEAD path=\/secret\.txt .* status=200 /);
  assert.equal(r.body, '');
  assert.equal(r.headers.get('content-length'), '9');
});

test('rewrite: the new path is what _redirects, _headers and the lookup see; the next attachment sees it too', async () => {
  let p = await probes([`request@${raw({ rewrite: '/fr/' })}`, 'saw=x-saw']);
  let r = await p.respond('/anything?x=1');
  assert.equal(r.body, '<h1>accueil</h1>');
  assert.match(r.headers.get('x-saw')!, /^response GET path=\/fr\/ raw=\/anything query=x=1 /);
  assert.equal(r.headers.get('x-from'), 'site');
  // A rewrite feeds the rules: /old is a 301 in _redirects, and a 200 rule rewrites again.
  p = await probes([`request@${raw({ rewrite: '/old' })}`]);
  r = await p.respond('/x');
  assert.equal(r.status, 301);
  assert.equal(r.headers.get('location'), '/new');
  p = await probes([`request@${raw({ rewrite: '/moved/index.html' })}`]);
  assert.equal((await p.respond('/x')).body, '<h1>accueil</h1>');
  // It cannot leave the site, carry a query, or be anything but a path the server would accept: 500, not the file.
  for (const to of ['/../secret.txt', '/%2e%2e/secret.txt', '/a%2fb', 'secret.txt', '/secret.txt?x', '/a\\b', '/%00', 7]) {
    p = await probes([`request@${raw({ rewrite: to })}`]);
    r = await p.respond('/secret.txt');
    assert.equal(r.status, 500, String(to));
    assert.equal(r.body, ERROR_PAGE);
    assert.equal(p.log.length, 1, String(to));
    assert.match(p.log[0]!, /^error\[E_ATTACHMENT\]: attachment 'probe': the result is invalid: "rewrite" must be a path/);
  }
});

test('respond: answers at once; later attachments and the lookup do not run, earlier ones still get their response phase', async () => {
  const p = await probes(['response@saw=x-first', `request@${raw({ respond: { status: 403, headers: [['x-why', 'gate']], text: 'no\n' } })};;response@saw=x-self`, 'saw=x-later'], { cors: true });
  const r = await p.respond('/secret.txt');
  assert.equal(r.status, 403);
  assert.equal(r.body, 'no\n');
  assert.equal(r.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(r.headers.get('content-length'), '3');
  assert.equal(r.headers.get('x-why'), 'gate');
  assert.equal(r.headers.get('access-control-allow-origin'), '*', 'the headers every response carries');
  assert.equal(r.headers.get('x-from'), null, '_headers is not consulted');
  assert.match(r.headers.get('x-first')!, /^response GET path=\/secret\.txt .* status=403 /);
  assert.equal(r.headers.get('x-self'), null, 'the one that answered has no response phase');
  assert.equal(r.headers.get('x-later'), null);
  // bytes, an empty body, a HEAD, and a response-phase respond that replaces a file's response wholesale
  let q = await probes([`request@${raw({ respond: { status: 200, bytes: 'AAEC' } })}`]);
  let a = await q.respond('/x');
  assert.equal(a.headers.get('content-type'), 'application/octet-stream');
  assert.equal(a.headers.get('content-length'), '3');
  q = await probes([`request@${raw({ respond: { status: 204 } })}`]);
  a = await q.respond('/x');
  assert.deepEqual([a.status, a.body, a.headers.get('content-type')], [204, '', null]);
  q = await probes([`response@${raw({ respond: { status: 451, text: 'gone' } })}`, 'response@saw=x-saw'], { cors: true });
  a = await q.respond('/secret.txt');
  assert.deepEqual([a.status, a.body, a.headers.get('content-length'), a.headers.get('etag'), a.headers.get('access-control-allow-origin')], [451, 'gone', '4', null, '*']);
  assert.match(a.headers.get('x-saw')!, / status=451 response=access-control-allow-origin,cache-control,x-content-type-options,content-type$/, 'the headers every response carries, then its own');
  a = await q.respond('/secret.txt', { method: 'HEAD' });
  assert.deepEqual([a.status, a.body, a.headers.get('content-length')], [451, '', '4']);
});

test('phases= limits what an attachment is called for', async () => {
  const p = await probes([{ config: 'saw=x-saw', response: false }, { config: 'trap', request: false, response: false }]);
  const r = await p.respond('/secret.txt');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('x-saw')!, /^request /);
});

test('what never reaches an attachment: a malformed path, another method, a path outside --base, the server own paths', async () => {
  const p = await probes(['trap'], { base: '/docs/' });
  assert.equal((await p.respond('/docs/../secret.txt')).status, 400);
  assert.equal((await p.respond('/docs/x', { method: 'POST' })).status, 405);
  assert.equal((await p.respond('/elsewhere')).status, 404);
  assert.equal((await p.respond('/')).status, 302);
  assert.equal((await p.respond('/docs/__sitefile/anything')).status, 404);
  assert.deepEqual(p.log, []);
  assert.equal((await p.respond('/docs/secret.txt')).status, 500);
});

test('fail closed: a trap, a timeout, too much memory, a result too large or outside memory are a 500, never the file, logged once per kind', async () => {
  const cases: Array<[string, string, { timeoutMs?: number; memoryMiB?: number }?]> = [
    ['trap', 'the module trapped'],
    ['loop', 'timed out after 150 ms', { timeoutMs: 150 }],
    ['grow=8', 'used more than 4 MiB of memory', { ...SLOW, memoryMiB: 4 }],
    ['big=1048577', 'the result is larger than 1048576 bytes'],
    ['outside', 'sitefile_attach returned a result outside memory'],
    ['raw=nope', 'the result is not UTF-8 JSON'],
    ['raw=[]', 'the result is invalid: it must be a JSON object'],
    [raw({ error: 'config: missing key\u0007' }), 'the module reported: config: missing key?'],
    [raw({ pass: true, rewrite: '/x' }), 'the result is invalid: it must have exactly one of "pass", "rewrite", "respond" or "error"'],
    [raw({}), 'the result is invalid: it must have exactly one of "pass", "rewrite", "respond" or "error"'],
    [raw({ pass: false }), 'the result is invalid: "pass" must be true'],
    [raw({ pass: true, extra: 1 }), 'the result is invalid: "extra" is not a field of a "pass" result'],
    [raw({ pass: true, set: [['content-length', '0']] }), "the result is invalid: the header 'content-length' is the server's own"],
    [raw({ pass: true, remove: ['X-Sitefile-Server'] }), "the result is invalid: the header 'x-sitefile-server' is the server's own"],
    [raw({ pass: true, set: [['x-sitefile-proof', '00']] }), "the result is invalid: the header 'x-sitefile-proof' is the server's own"],
    [raw({ pass: true, set: [['set-cookie', 'a=b']] }), "the result is invalid: 'set-cookie' needs the attachment to be declared with cookies=set"],
    [raw({ pass: true, set: [['x-a', 'b\r\nx-injected: 1']] }), "the result is invalid: the value of 'x-a' must be printable ASCII"],
    [raw({ pass: true, set: [['x a', 'b']] }), 'the result is invalid: a name in "set" is not a header name'],
    [raw({ pass: true, set: { 'x-a': 'b' } }), 'the result is invalid: "set" must be a list of [name, value] pairs'],
    [raw({ respond: { status: 99 } }), 'the result is invalid: "status" must be a whole number from 200 to 599'],
    [raw({ respond: { status: 600 } }), 'the result is invalid: "status" must be a whole number from 200 to 599'],
    [raw({ respond: { status: 200, text: 'a', bytes: 'YQ==' } }), 'the result is invalid: "respond" takes "text" or "bytes", not both'],
    [raw({ respond: { status: 200, bytes: 'not base64!' } }), 'the result is invalid: "bytes" must be a base64 string'],
    [raw({ respond: { status: 304, text: 'body' } }), 'the result is invalid: a 304 response has no body'],
    [raw({ respond: { status: 200, body: 'x' } }), 'the result is invalid: "body" is not a field of "respond"'],
    [`response@${raw({ pass: true, before: true })}`, 'the result is invalid: "before" has no meaning in the response phase'],
    [`response@${raw({ rewrite: '/x' })}`, 'the result is invalid: "rewrite" is for the request phase'],
  ];
  for (const [config, message, limits] of cases) {
    const p = await probes([config], {}, limits ?? SLOW);
    for (let i = 0; i < 2; i++) {
      const r = await p.respond('/secret.txt');
      assert.equal(r.status, 500, config);
      assert.equal(r.body, ERROR_PAGE, config);
      assert.equal(r.headers.get('etag'), null, config);
    }
    assert.deepEqual(p.log, [`error[E_ATTACHMENT]: attachment 'probe': ${message}`], config);
  }
  // Within its limits the same module passes, and a later call is not affected by an earlier failure.
  const ok = await probes(['grow=2'], {}, { ...SLOW, memoryMiB: 8 });
  const r = await ok.respond('/secret.txt');
  assert.deepEqual([r.status, r.body, r.headers.get('x-grew')], [200, 'the file\n', 'true']);
  // cookies=set is what lets a module set a cookie.
  const cookie = await probes([{ config: `request@${raw({ pass: true, set: [['set-cookie', 'a=b'], ['set-cookie', 'c=d']] })}`, setCookies: true }]);
  assert.deepEqual((await cookie.respond('/secret.txt')).headers.getSetCookie(), ['a=b', 'c=d']);
});

test('calls at once are capped per attachment: a call that finds every lane busy waits, up to its time limit, then fails', async () => {
  assert.equal(ATTACH_MAX_CALLS, 4);
  const bytes = await readFile(PROBE);
  const limits = { memoryMiB: 64, timeoutMs: 1000, maxResultBytes: ATTACH_MAX_RESULT };
  const d: AttachmentDeclaration = { name: 'probe', config: '', request: true, response: true, sensitiveHeaders: false, setCookies: false, limits };
  const json = (config: string): Uint8Array => enc(attachRequestJson({ ...d, config }, 'request', { method: 'GET', path: '/', rawPath: '/', query: '', headers: [] }, { random: '00', now: 0 }));
  const timedOut = (e: unknown): boolean => e instanceof AttachmentFailure && e.kind === 'timeout';
  // Two lanes, both running a call that loops: the third call fails once it has waited (here 50 ms).
  const busy = new NodeAttachmentRunner([{ bytes, limits }], 2, 50);
  try {
    const loops = [busy.call(0, json('loop')), busy.call(0, json('loop'))].map((l) => assert.rejects(l, timedOut));
    await assert.rejects(busy.call(0, json('')), (e) => e instanceof AttachmentFailure && e.kind === 'busy' && e.message === '2 calls were already running');
    await Promise.all(loops);
    assert.ok((await busy.call(0, json(''))).byteLength > 0, 'a lane is free again');
  } finally {
    busy.close();
  }
  // A lane that frees while a call waits is the waiting call's.
  const queued = new NodeAttachmentRunner([{ bytes, limits }], 1, 20000);
  try {
    const loop = assert.rejects(queued.call(0, json('loop')), timedOut);
    const next = queued.call(0, json(''));
    await loop;
    assert.ok((await next).byteLength > 0);
  } finally {
    queued.close();
  }
});

test('results are parsed strictly: unknown fields, wrong types and the result cap', () => {
  const d: AttachmentDeclaration = { name: 'p', config: '', request: true, response: true, sensitiveHeaders: false, setCookies: false, limits: { memoryMiB: 64, timeoutMs: 50, maxResultBytes: 64 } };
  const parse = (o: unknown, phase: 'request' | 'response' = 'request'): unknown => parseAttachResult(d, phase, enc(typeof o === 'string' ? o : JSON.stringify(o)), safeRewrite);
  assert.deepEqual(parse({ pass: true }), { kind: 'pass', edit: { set: [], remove: [] }, before: false });
  assert.deepEqual(parse('\ufeff{"rewrite":"/a/","before":true,"set":[["X-A","1"]]}'), { kind: 'rewrite', path: '/a/', edit: { set: [['x-a', '1']], remove: [] }, before: true });
  assert.deepEqual(parse({ respond: { status: 200 } }), { kind: 'respond', response: { status: 200, headers: [], body: new Uint8Array(0) } });
  assert.throws(() => parse(`{"pass":true,"set":[["x-a","${'a'.repeat(64)}"]]}`), /the result is larger than 64 bytes/);
  assert.throws(() => parse({ pass: true, before: 'yes' }), /"before" must be true or false/);
  assert.throws(() => parse({ pass: true, remove: 'x' }), /"remove" must be a list of header names/);
  assert.throws(() => parse({ respond: [] }), /"respond" must be an object/);
  assert.throws(() => parse({ respond: { status: 200.5 } }), /"status" must be a whole number/);
  assert.throws(() => parse({ error: 7 }), /"error" must be a string/);
  assert.deepEqual(applyHeaderEdits([['a', '1'], ['b', '2'], ['c', '3']], [{ set: [['b', 'x'], ['b', 'y']], remove: ['a'] }, { set: [], remove: ['zz'] }]), [['c', '3'], ['b', 'x'], ['b', 'y']]);
});

test('through the listener: the built-in gates run first, and the client address is the socket\'s', async () => {
  const spec = { module: PROBE, request: true, response: true, sensitiveHeaders: false, setCookies: false };
  const loaded = await loadAttachments([{ ...spec, config: 'request@saw=x-saw' }, { ...spec, config: 'request@client=x-client' }], SLOW);
  open.push(loaded);
  const auth = new BasicAuth([{ user: 'alice', verifier: makeVerifier('s3cret') }]);
  const server = createSiteServer(tree, { attachments: loaded.chain, auth, allowedHosts: [] });
  const { port } = await listen(server, '127.0.0.1', 0);
  const get = (headers: Record<string, string>): Promise<{ status: number; saw: string | undefined; client: string | undefined }> =>
    new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/secret.txt', headers }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode ?? 0, saw: res.headers['x-saw'] as string | undefined, client: res.headers['x-client'] as string | undefined }));
      }).on('error', reject);
    });
  try {
    // Refused by --auth and by the Host check before any attachment: no x-saw on the refusal.
    assert.deepEqual(await get({}), { status: 401, saw: undefined, client: undefined });
    assert.deepEqual(await get({ host: 'evil.example', authorization: 'Basic YWxpY2U6czNjcmV0' }), { status: 403, saw: undefined, client: undefined });
    const ok = await get({ authorization: 'Basic YWxpY2U6czNjcmV0' });
    assert.equal(ok.status, 200);
    assert.equal(ok.saw, 'request GET path=/secret.txt raw=/secret.txt query= headers=host random=true now=true', 'the credential it was not declared for is withheld');
    assert.equal(ok.client, '127.0.0.1');
  } finally {
    await closeServer(server);
  }
});

test('the public handler takes a chain, and refuses what is not one', async () => {
  const loaded = await loadAttachments([{ module: PROBE, config: raw({ respond: { status: 418, text: 'tea' } }), request: true, response: true, sensitiveHeaders: false, setCookies: false }], SLOW);
  open.push(loaded);
  const handler = createSiteHandler(tree, { attachments: loaded.chain });
  const r = await handler(new Request('https://site.test/secret.txt'));
  assert.deepEqual([r.status, await r.text()], [418, 'tea']);
  assert.throws(() => createSiteHandler(tree, { attachments: {} as never }), (e) => e instanceof SitefileError && e.code === 'E_USAGE');
});
