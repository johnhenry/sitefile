#!/usr/bin/env node
// Examples smoke test: builds every example with the TypeScript CLI and checks
// what each one is meant to show. Exits non-zero on the first failure.
//
//   npm run examples                 # all of them
//   node examples/run.mjs blog       # one
//
// Needs `npm run build` first (the `examples` script does it). Every build gets
// its own temporary output directory and SITEFILE_HOME, so nothing is written
// to the examples or to ~/.sitefile (except `bake`, whose outputs are its own
// gitignored examples/bake/dist/, removed afterwards).
// Both implementations building every example identically is checked by
// `npm run conformance`, not here.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, '..', 'lib', 'src', 'cli.js');
const home = mkdtempSync(path.join(os.tmpdir(), 'sitefile-examples-home-'));
const temps = [home];

function run(args, cwd = here) {
  return execFileSync(process.execPath, [cli, ...args], {
    cwd,
    env: { ...process.env, SITEFILE_HOME: home, SOURCE_DATE_EPOCH: '' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function build(name, args = []) {
  const out = mkdtempSync(path.join(os.tmpdir(), `sitefile-example-${name}-`));
  temps.push(out);
  run(['build', path.join(here, name), '-o', path.join(out, 'site'), '--force', ...args]);
  return path.join(out, 'site');
}

function files(dir, prefix = '') {
  return readdirSync(dir).flatMap((n) => {
    const abs = path.join(dir, n);
    return statSync(abs).isDirectory() ? files(abs, `${prefix}${n}/`) : [`${prefix}${n}`];
  });
}

const read = (dir, p) => readFileSync(path.join(dir, p), 'utf8');

const examples = {
  hello() {
    const site = build('hello', ['--build-arg', 'TITLE=Tom & <Jerry>']);
    assert.match(read(site, 'index.html'), /Tom &amp; &lt;Jerry&gt;/, 'build arg is substituted and HTML-escaped');
    assert.ok(files(site).includes('style.css'));
  },
  book() {
    const out = mkdtempSync(path.join(os.tmpdir(), 'sitefile-example-book-'));
    temps.push(out);
    run(['build', path.join(here, 'book'), '-o', path.join(out, 'book.epub'), '--force']);
    const epub = readFileSync(path.join(out, 'book.epub'));
    assert.equal(epub.subarray(30, 38).toString('latin1'), 'mimetype', 'EXPORT AS epub writes mimetype first');
    assert.equal(epub.subarray(38, 58).toString('latin1'), 'application/epub+zip', 'stored');
  },
  inline() {
    assert.ok(files(build('inline')).includes('index.html'), 'a template written inside the Sitefile renders');
  },
  multistage() {
    assert.ok(files(build('multistage')).length > 0, 'the last stage is exported');
  },
  'shared-stages'() {
    const site = build('shared-stages', ['--build-arg', 'ACCENT=teal']);
    assert.match(read(site, 'assets/theme.css'), /teal/, "an ARG reaches the imported Sitefile's stages");
  },
  blog() {
    const list = files(build('blog'));
    for (const p of ['index.html', 'feed.xml', 'sitemap.xml', 'asset-manifest.json']) assert.ok(list.includes(p), `blog writes ${p}`);
    assert.ok(list.some((p) => p.startsWith('posts/')) && list.some((p) => p.startsWith('tags/')), 'one page per post and per tag');
  },
  precompress() {
    const list = files(build('precompress'));
    assert.ok(list.includes('index.html.gz') && list.includes('style.css.gz'), 'PRECOMPRESS writes .gz sidecars');
    assert.ok(!list.includes('logo.svg.gz'), 'files under MIN are left alone');
  },
  data() {
    assert.ok(files(build('data')).length > 0, 'YAML, CSV and Web Bundle data render');
  },
  robots() {
    const site = build('robots');
    assert.match(read(site, 'robots.txt'), /^User-agent: \*\nDisallow: \/drafts\/\n\nSitemap: https:\/\/example.com\/sitemap.xml\n$/, 'ROBOTS points at the sitemap');
    assert.match(read(site, '.well-known/security.txt'), /^Contact: mailto:security@example.com\nExpires: 2099-01-01T00:00:00Z\n/, 'SECURITY_TXT writes RFC 9116 fields');
  },
  motion() {
    assert.throws(() => build('motion'), 'a JavaScript plugin does not run without --allow-plugin');
    assert.ok(files(build('motion', ['--allow-plugin', 'motion'])).some((p) => p.endsWith('.svg')), 'the plugin writes SVG');
  },
  canonical() {
    const site = build('canonical');
    assert.match(read(site, 'index.html'), /<link rel="canonical" href="https:\/\/example.com\/"><\/head>/, 'CANONICAL links the home page');
    assert.match(read(site, 'about.html'), /href="https:\/\/example.com\/about"/, 'PRETTY drops .html');
    assert.equal(read(site, 'old.html').match(/rel="canonical"/g).length, 1, 'a page with its own canonical link keeps it');
  },
  hreflang() {
    const site = build('hreflang');
    assert.match(read(site, 'fr/about.html'), /<link rel="alternate" hreflang="en" href="https:\/\/example.com\/en\/about.html">/, 'a folder translation links the other language');
    assert.match(read(site, 'blog/bonjour.html'), /hreflang="en" href="https:\/\/example.com\/blog\/hello.html"/, 'translationKey pairs posts with different slugs');
    assert.match(read(site, 'sitemap.xml'), /<xhtml:link rel="alternate" hreflang="x-default" href="https:\/\/example.com\/en\/"\/>/, 'SITEMAP lists the alternates, with x-default');
  },
  fileable() {
    // The plugin reads only its own folder, so fileable is vendored into it first (gitignored).
    execFileSync(process.execPath, [path.join(here, 'fileable', 'vendor.mjs')], { stdio: 'ignore' });
    assert.throws(() => build('fileable'), /--allow-plugin fileable/, 'a JavaScript plugin does not run without --allow-plugin');
    const site = build('fileable', ['--allow-plugin', 'fileable']);
    assert.deepEqual(files(site).sort(), ['docs/index.html', 'docs/pages/getting-started.html', 'docs/pages/limits.html', 'docs/pages/sandbox.html', 'docs/search.json', 'docs/style.css'], 'the fileable tree lands under TO /docs/');
    assert.match(read(site, 'docs/pages/sandbox.html'), /<strong>vendored<\/strong>/, 'markdown from the value import is rendered');
    assert.throws(
      () => build('fileable', ['--allow-plugin', 'fileable', '--build-arg', 'TEMPLATE=cmd.mjs']),
      (e) => /E_PLUGIN/.test(e.stderr) && /cannot start processes/.test(e.stderr),
      "fileable's cmd attribute fails clearly in the sandbox",
    );
  },
  precache() {
    const site = build('precache');
    const manifest = JSON.parse(read(site, 'precache-manifest.json'));
    assert.deepEqual(manifest.map((e) => e.url).slice(0, 2), ['/index.html', '/offline.html'], 'PRECACHE lists the files');
    assert.ok(manifest.some((e) => e.url.startsWith('/style.') && e.revision === null), 'a fingerprinted file needs no revision');
    assert.match(read(site, 'sw.js'), /precacheAndRoute\(\[/, 'the manifest is injected into the service worker');
  },
  wasm() {
    assert.ok(files(build('wasm')).some((p) => p.endsWith('.svg')), 'an import-free WebAssembly plugin runs with no flag');
  },
  csp() {
    const site = build('csp');
    assert.match(read(site, '_headers'), /^\/\n  Content-Security-Policy: default-src 'self';.*script-src 'self' 'sha256-[A-Za-z0-9+\/]+=';.*style-src 'self' 'sha256-/m, 'CSP hashes the inline script and style');
  },
  image() {
    const list = files(build('image'));
    assert.ok(list.some((p) => /\.(png|jpe?g|webp)$/.test(p)), 'the image plugin writes resized images');
  },
  mime() {
    const site = build('mime');
    assert.equal(read(site, '_headers'), '/*.usdz\n  Content-Type: model/vnd.usdz+zip\n/*.ts\n  Content-Type: video/mp2t\n', 'MIME writes Content-Type rules');
  },
  theme() {
    // Stored as an image only: themed-site starts FROM it.
    run(['build', path.join(here, 'theme'), '-t', 'theme:1']);
    assert.match(run(['images']), /theme\s+1/, 'the theme is in the image store');
  },
  'themed-site'() {
    if (!run(['images']).match(/theme\s+1/)) examples.theme();
    assert.ok(files(build('themed-site')).includes('index.html'), 'a site builds FROM a stored theme image');
  },
  buckets() {
    const ctx = path.join(here, 'buckets');
    run(['build', ctx, '-t', 'buckets:built', '--no-lockfile']);
    run(['bucket', 'create', 'buckets']);
    run(['bucket', 'put', 'buckets', path.join(ctx, 'public')]);
    assert.equal(run(['bucket', 'ls', 'buckets', '-q']), '/_redirects\n/index.html\n/style.css\n', 'the files of ./public are in the bucket');
    run(['bucket', 'snapshot', 'buckets', '-t', 'buckets:snapshot']);
    const ids = Object.fromEntries(JSON.parse(run(['images', '--json'])).filter((i) => i.repository === 'buckets').map((i) => [i.tag, i.id]));
    assert.ok(ids.built && ids.built === ids.snapshot, 'the snapshot of the bucket is the image the recipe builds (same ID)');
  },
  attachments() {
    // Serve-time attachments: an access gate from a file, and a policy the image itself suggests (applied only when named).
    const ctx = path.join(here, 'attachments');
    const list = files(build('attachments'));
    assert.ok(list.includes('index.html') && list.includes('_attach/csp.wasm'), 'the module is a file of the build');
    const digest = `sha256:${createHash('sha256').update(readFileSync(path.join(ctx, 'csp.wasm'))).digest('hex')}`;
    run(['build', ctx, '-t', 'attachments:1', '--no-lockfile', '--label', 'dev.sitefile.attach.csp.file=/_attach/csp.wasm', '--label', `dev.sitefile.attach.csp.digest=${digest}`, '--label', 'dev.sitefile.attach.csp.about=A Content-Security-Policy for HTML pages']);
    /** Answer requests with the site handler alone (`serve --respond-stdin`): [{ status, headers, body }], and what was said on stderr. */
    const respond = (args, requests) => {
      const r = spawnSync(process.execPath, [cli, 'serve', '--respond-stdin', ...args], { cwd: here, env: { ...process.env, SITEFILE_HOME: home }, input: JSON.stringify(requests), encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return { said: r.stderr, answers: JSON.parse(r.stdout).map((a) => ({ status: a.status, headers: Object.fromEntries(a.headers), body: Buffer.from(a.body, 'base64').toString('utf8') })) };
    };
    const get = (target, headers = {}) => ({ method: 'GET', target, headers });
    const policy = "default-src 'self'; frame-ancestors 'none'";

    // Not named: the image's suggestion is said and not applied, and the module is not served.
    let r = respond(['attachments:1'], [get('/'), get('/_attach/csp.wasm')]);
    assert.match(r.said, new RegExp(`^note: this image suggests the attachment 'csp' \\(${digest}\\): A Content-Security-Policy for HTML pages; it runs only with --attach csp$`, 'm'));
    assert.equal(r.answers[0].headers['content-security-policy'], undefined, 'a suggestion is never applied by itself');
    assert.equal(r.answers[1].status, 404, 'files under /_attach/ are not served');
    // Named: HTML responses get the policy (the 404 page too), other files do not.
    r = respond(['attachments:1', '--attach', `csp,timeout=20000:${policy}`], [get('/'), get('/style.css'), get('/missing')]);
    assert.doesNotMatch(r.said, /note: /);
    assert.equal(r.answers[0].headers['content-security-policy'], policy);
    assert.equal(r.answers[1].headers['content-security-policy'], undefined);
    assert.deepEqual([r.answers[2].status, r.answers[2].headers['content-security-policy']], [404, policy]);
    // The gate, from a file: no key, a wrong key, a right key.
    r = respond([path.join(ctx, 'public'), '--attach', `${path.join(ctx, 'gate.wasm')},timeout=20000:keys=k1,k2`], [get('/'), get('/', { 'x-api-key': 'nope' }), get('/', { 'x-api-key': 'k2' })]);
    assert.deepEqual(r.answers.map((a) => a.status), [403, 403, 200]);
    assert.equal(r.answers[0].body, '403 Forbidden\n');
    assert.equal(r.answers[2].headers['cache-control'], 'private, no-store');
    assert.match(r.answers[2].body, /<h1>Attachments<\/h1>/);
  },
  async compose() {
    // `sitefile up` on a Compose file: the two services that are sites are served (a build context and a folder),
    // the database is left for a container engine, and `down` removes both servers again.
    const ctx = path.join(here, 'compose');
    assert.ok(files(build('compose')).includes('index.html'), 'the app service is an ordinary build context too');
    const rows = () => JSON.parse(run(['ps', '--json'], ctx));
    assert.deepEqual(rows().map((r) => [r.name, r.status]), [['app', 'not created'], ['notes', 'not created'], ['db', 'left for a container engine']]);
    try {
      const up = run(['up'], ctx);
      assert.match(up, /^Started app \(/m, up);
      assert.match(up, /^Started notes \(/m, up);
      assert.match(up, /^Left for a container engine: db /m, up);
      const [app, notes, db] = rows();
      assert.deepEqual([app.status, notes.status, db.status], ['running', 'running', 'left for a container engine']);
      assert.match(await (await fetch(app.url)).text(), /<h1>Compose example<\/h1>/, 'the app service is built from ./Sitefile and served');
      assert.match(await (await fetch(notes.url)).text(), /<h1>Notes<\/h1>/, 'the notes service is the folder ./notes');
      // A page navigation to a path with no file (fetch() cannot send Sec-Fetch-Mode: navigate itself).
      const navigated = await new Promise((resolve, reject) => {
        http.get(`${app.url}client/route`, { headers: { accept: 'text/html', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } }, (res) => resolve(res.statusCode)).on('error', reject);
      });
      assert.equal(navigated, 200, 'the spa label is read: a navigation falls back to the app shell');
    } finally {
      run(['down'], ctx);
    }
    assert.deepEqual(rows().map((r) => r.status), ['not created', 'not created', 'left for a container engine'], 'down removed both servers');
  },
  bake() {
    const dist = path.join(here, 'bake', 'dist');
    rmSync(dist, { recursive: true, force: true });
    try {
      run(['bake'], path.join(here, 'bake'));
      const outs = readdirSync(dist).flatMap((env) => readdirSync(path.join(dist, env)).map((l) => `${env}/${l}`));
      assert.equal(outs.length, 4, `one output per matrix combination (got ${outs.join(', ')})`);
    } finally {
      rmSync(dist, { recursive: true, force: true });
    }
  },
};

// Every example directory is covered, and nothing else is listed.
const dirs = readdirSync(here).filter((n) => existsSync(path.join(here, n, 'Sitefile'))).sort();
assert.deepEqual(Object.keys(examples).sort(), dirs, 'examples/run.mjs lists exactly the example directories');

const only = process.argv.slice(2);
let failed = 0;
try {
  for (const [name, check] of Object.entries(examples)) {
    if (only.length && !only.includes(name)) continue;
    try {
      await check();
      console.log(`ok   ${name}`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${name}: ${e.stderr || e.message}`);
    }
  }
} finally {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
