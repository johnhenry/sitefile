// The example attachments (examples/attachments/: an access gate keyed on a header, a Content-Security-Policy for
// HTML responses) and what an image may say about attachments (johnhenry/sitefile#374): labels suggest, `--attach
// <name>` applies, and the module must be the file the image's own digest label describes.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { attachSuggestions, loadAttachments, parseAttachSpec, suggestionNote, type ImageSuggestions, type LoadedAttachments } from '../src/attachments.js';
import { sha256 } from '../src/digest.js';
import { SitefileError } from '../src/errors.js';
import { createSiteResponder, ERROR_PAGE, type SiteCoreOptions } from '../src/site-core.js';
import { makeFile, Tree } from '../src/tree.js';
import { repoRoot } from './helpers/cli.js';

const dir = path.join(repoRoot, 'examples', 'attachments');
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const open: LoadedAttachments[] = [];
after(() => {
  for (const a of open) a.close();
});

const SITE: Record<string, string> = {
  '/index.html': '<h1>home</h1>',
  '/style.css': 'body{}',
  '/404.html': '<h1>not here</h1>',
  '/_redirects': '/old /index.html 301\n',
  '/_headers': '/*\n  content-security-policy: default-src *\n',
};

async function serve(specs: string[], files: Record<string, string | Uint8Array> = SITE, options: SiteCoreOptions = {}, image?: ImageSuggestions) {
  const log: string[] = [];
  const tree = Tree.fromFiles(Object.entries(files).map(([p, c]) => [p, makeFile(typeof c === 'string' ? enc(c) : c, 'test')]));
  const loaded = await loadAttachments(
    specs.map((s) => ({ ...parseAttachSpec(s), timeoutMs: 20000 })),
    { cwd: dir, log: (l) => log.push(l), ...(image ? { image } : {}) },
  );
  open.push(loaded);
  const handler = createSiteResponder(tree, { ...options, attachments: loaded.chain });
  const get = async (target: string, headers: Record<string, string> = {}, method = 'GET') => {
    const r = await handler({ method, target, headers: new Headers(headers) });
    return { status: r.response.status, headers: r.response.headers, body: await r.response.text() };
  };
  return { get, log, loaded };
}

test('gate.wasm: a request passes with one of the keys in the header, and is a 403 otherwise, before any rule', async () => {
  const s = await serve(['./gate.wasm:keys=k1,k2']);
  let r = await s.get('/');
  assert.deepEqual([r.status, r.body, r.headers.get('cache-control'), r.headers.get('content-type')], [403, '403 Forbidden\n', 'no-store', 'text/plain; charset=utf-8']);
  assert.equal((await s.get('/', { 'x-api-key': 'k3' })).status, 403);
  assert.equal((await s.get('/', { 'x-api-key': 'k' })).status, 403, 'a prefix of a key is not a key');
  assert.equal((await s.get('/', { 'x-api-key': 'k1,k2' })).status, 403);
  r = await s.get('/', { 'X-Api-Key': 'k2' });
  assert.deepEqual([r.status, r.body, r.headers.get('cache-control')], [200, '<h1>home</h1>', 'private, no-store']);
  // The gate runs before _redirects and the 404 page: neither says anything to a request without a key.
  assert.equal((await s.get('/old')).status, 403);
  assert.equal((await s.get('/missing')).status, 403);
  assert.equal((await s.get('/old', { 'x-api-key': 'k1' })).status, 301);
  assert.equal((await s.get('/', {}, 'HEAD')).status, 403);
  assert.deepEqual(s.log, []);
  // Another header, named in any case.
  const t = await serve(['./gate.wasm:header=X-Token;keys=s3cret']);
  assert.equal((await t.get('/', { 'x-api-key': 's3cret' })).status, 403);
  assert.equal((await t.get('/', { 'x-token': 's3cret' })).status, 200);
});

test('gate.wasm: a config without keys, or one it does not understand, refuses every request with a 500', async () => {
  for (const [config, message] of [
    ['', 'config: no keys (keys=<key>,<key>,...)'],
    ['keys=', 'config: no keys (keys=<key>,<key>,...)'],
    ['key=k1', "config: expected header=<name>;keys=<key>,<key>, got 'key=k1'"],
  ] as const) {
    const s = await serve([`./gate.wasm:${config}`]);
    const r = await s.get('/', { 'x-api-key': 'k1' });
    assert.deepEqual([r.status, r.body], [500, ERROR_PAGE], config);
    assert.deepEqual(s.log, [`error[E_ATTACHMENT]: attachment 'gate': the module reported: ${message}`]);
  }
});

test('csp.wasm: HTML responses get the policy, whatever served them, over a policy from _headers; nothing else does', async () => {
  const policy = "default-src 'self'; frame-ancestors 'none'";
  const s = await serve([`./csp.wasm:${policy}`], SITE, { spa: true });
  assert.equal((await s.get('/')).headers.get('content-security-policy'), policy, 'replaces the one _headers set');
  assert.equal((await s.get('/style.css')).headers.get('content-security-policy'), 'default-src *', 'not HTML: as _headers left it');
  const missing = await s.get('/missing');
  assert.deepEqual([missing.status, missing.headers.get('content-security-policy')], [404, policy], 'the 404 page is HTML too');
  const shell = await s.get('/app/route', { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', accept: 'text/html' });
  assert.deepEqual([shell.status, shell.headers.get('content-security-policy')], [200, policy], 'and so is the SPA fallback');
  assert.equal((await s.get('/old')).headers.get('content-security-policy'), null, 'a redirect has no content type');
  const ro = await serve(["./csp.wasm:report-only; default-src 'none'"]);
  const r = await ro.get('/');
  assert.equal(r.headers.get('content-security-policy-report-only'), "default-src 'none'");
  assert.equal(r.headers.get('content-security-policy'), 'default-src *', 'the enforced policy of _headers stays');
  // No policy: a server meant to send one never serves a page without it.
  const none = await serve(['./csp.wasm']);
  assert.equal((await none.get('/')).status, 500);
  assert.deepEqual(none.log, ["error[E_ATTACHMENT]: attachment 'csp': the module reported: config: no policy (for example: default-src 'self')"]);
});

test('labels suggest attachments; a malformed suggestion is not one, and nothing of it is printed', () => {
  const d = `sha256:${'a'.repeat(64)}`;
  const labels = {
    'dev.sitefile.attach.csp.file': '/_attach/csp.wasm',
    'dev.sitefile.attach.csp.digest': d,
    'dev.sitefile.attach.csp.about': `Adds a policy\u001b[31m ${'x'.repeat(200)}`,
    'dev.sitefile.attach.gate.file': '/_attach/sub/gate.wasm',
    'dev.sitefile.attach.gate.digest': d,
    // not suggestions: no digest, a digest that is not one, a file outside /_attach/, a name that is not one
    'dev.sitefile.attach.nodigest.file': '/_attach/a.wasm',
    'dev.sitefile.attach.baddigest.file': '/_attach/a.wasm',
    'dev.sitefile.attach.baddigest.digest': 'sha256:abc',
    'dev.sitefile.attach.outside.file': '/assets/a.wasm',
    'dev.sitefile.attach.outside.digest': d,
    'dev.sitefile.attach.up.file': '/_attach/../a.wasm',
    'dev.sitefile.attach.up.digest': d,
    'dev.sitefile.attach.encoded.file': '/_attach/%2e%2e/a.wasm',
    'dev.sitefile.attach.encoded.digest': d,
    'dev.sitefile.attach.Bad Name.file': '/_attach/a.wasm',
    'dev.sitefile.attach.Bad Name.digest': d,
    'dev.sitefile.attach.file': '/_attach/a.wasm',
    'org.opencontainers.image.title': 'site',
  };
  const got = attachSuggestions(labels);
  assert.deepEqual(got, [
    { name: 'csp', digest: d, file: '/_attach/csp.wasm', about: `Adds a policy?[31m ${'x'.repeat(101)}` },
    { name: 'gate', digest: d, file: '/_attach/sub/gate.wasm' },
  ]);
  assert.equal(got[0]!.about!.length, 120);
  assert.equal(suggestionNote(got[1]!), `this image suggests the attachment 'gate' (${d}); it runs only with --attach gate`);
  assert.deepEqual(attachSuggestions({}), []);
});

test('--attach <name> takes the module from the served image, and only when it is the file the image describes', async () => {
  const csp = new Uint8Array(await readFile(path.join(dir, 'csp.wasm')));
  const files = { ...SITE, '/_attach/csp.wasm': csp };
  const image = (labels: Record<string, string>, tree: Record<string, string | Uint8Array> = files): ImageSuggestions => ({ labels, read: (p) => (typeof tree[p] === 'string' ? enc(tree[p] as string) : (tree[p] as Uint8Array | undefined)) });
  const good = { 'dev.sitefile.attach.csp.file': '/_attach/csp.wasm', 'dev.sitefile.attach.csp.digest': sha256(csp) };

  const s = await serve(["csp:default-src 'self'"], files, {}, image(good));
  assert.equal((await s.get('/')).headers.get('content-security-policy'), "default-src 'self'");
  assert.deepEqual(s.loaded.list.map((a) => [a.name, a.file, a.suggested, a.digest, a.pinned]), [['csp', '/_attach/csp.wasm', true, sha256(csp), true]]);
  // The module is a file of the image, and is never served; neither is anything else under /_attach/.
  const hidden = await s.get('/_attach/csp.wasm');
  assert.deepEqual([hidden.status, hidden.body], [404, '<h1>not here</h1>']);

  const refused = (p: Promise<unknown>, code: string, message: string): Promise<void> => assert.rejects(p, (e) => e instanceof SitefileError && e.code === code && e.message === message);
  const other = `sha256:${'0'.repeat(64)}`;
  await refused(
    serve(['csp'], files, {}, image({ ...good, 'dev.sitefile.attach.csp.digest': other })),
    'E_INTEGRITY',
    `attachment 'csp': integrity mismatch: the image's label says ${other}, its file /_attach/csp.wasm is ${sha256(csp)}`,
  );
  // The operator's own pin is checked as well.
  await refused(serve([`csp@${other}`], files, {}, image(good)), 'E_INTEGRITY', `attachment 'csp': integrity mismatch: expected ${other}, got ${sha256(csp)}`);
  await refused(serve(['csp'], SITE, {}, image(good, SITE)), 'E_ATTACHMENT', "attachment 'csp': the image's label names /_attach/csp.wasm, which is not a file of the image");
  await refused(serve(['gate'], files, {}, image(good)), 'E_NOT_FOUND', "attachment 'gate': the image suggests no attachment 'gate' (it suggests: csp); to attach a file, write its path (./gate.wasm)");
  await refused(serve(['csp'], files, {}, image({})), 'E_NOT_FOUND', "attachment 'csp': the image suggests no attachment 'csp'; to attach a file, write its path (./csp.wasm)");
  // A directory, an archive or a bucket suggests nothing, whatever it holds under /_attach/.
  await refused(serve(['csp'], files), 'E_NOT_FOUND', "attachment 'csp': 'csp' is not a module file, and only an image suggests attachments by name; to attach a file, write its path (./csp.wasm)");
});

test('files under /_attach/ are never served, with or without attachments', async () => {
  const tree = Tree.fromFiles(Object.entries({ ...SITE, '/_attach/x.wasm': 'module', '/_attach/notes/index.html': 'notes', '/_attachments/a.txt': 'fine' }).map(([p, c]) => [p, makeFile(enc(c), 'test')]));
  const handler = createSiteResponder(tree, {});
  const status = async (target: string): Promise<number> => (await handler({ method: 'GET', target, headers: new Headers() })).response.status;
  assert.equal(await status('/_attach/x.wasm'), 404);
  assert.equal(await status('/_attach/notes/'), 404);
  assert.equal(await status('/_attach/notes/index.html'), 404);
  assert.equal(await status('/_attachments/a.txt'), 200, 'only that directory');
});
