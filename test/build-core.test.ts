// The build core (`@johnhenry/sitefile/build-core`, johnhenry/sitefile#382): `sitefile build` on files a host
// supplies, with no `node:` module in its graph. It runs where Node's built-ins do not exist and gives what the CLI
// gives for the same files, because both run the same parser, planner and stage runner (src/stages.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { buildFromContext, ociImage, planRecipe, type BuildCoreOptions } from '../src/build-core.js';
import { build } from '../src/executor.js';
import { isSitefileError } from '../src/errors.js';
import { runCli, tmpDir } from './helpers/cli.js';

/** Every module a compiled module imports, directly or not (static imports, re-exports, side-effect imports, import()). */
function moduleGraph(entry: URL, ext = '.js'): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  const visit = (file: URL): void => {
    const key = fileURLToPath(file);
    if (graph.has(key)) return;
    const code = readFileSync(file, 'utf8');
    const specs = [...code.matchAll(/(?:^|[\n;])\s*(?:import|export)\b[^'"`;]*?from\s*['"]([^'"]+)['"]|(?:^|[\n;])\s*import\s*['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => (m[1] ?? m[2] ?? m[3])!);
    graph.set(key, specs);
    for (const spec of specs) if (spec.startsWith('.')) visit(new URL(ext === '.js' ? spec : spec.replace(/\.js$/, ext), file));
  };
  visit(entry);
  return graph;
}

const rel = (file: string): string => file.replace(/^.*\/lib\/src\//, '');

test('the build core imports no node: module and no package, and shares the parser, the planner and the stage runner with the CLI build', () => {
  const graph = moduleGraph(new URL('../src/build-core.js', import.meta.url));
  const builtins = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);
  const bad: string[] = [];
  for (const [file, specs] of graph) for (const spec of specs) if (!spec.startsWith('.') || builtins.has(spec)) bad.push(`${rel(file)} imports ${spec}`);
  assert.deepEqual(bad, []);
  const core = new Set([...graph.keys()].map(rel));
  for (const shared of ['language/parser.js', 'language/validate.js', 'planner.js', 'stages.js', 'tree.js', 'oci.js']) assert.ok(core.has(shared), `the build core runs ${shared}`);
  // The CLI build runs the same modules (no second implementation), and its graph does import node: (the check can fail).
  const cli = moduleGraph(new URL('../src/executor.js', import.meta.url));
  const cliFiles = new Set([...cli.keys()].map(rel));
  for (const shared of ['language/parser.js', 'planner.js', 'stages.js']) assert.ok(cliFiles.has(shared), `the CLI build runs ${shared}`);
  assert.ok(cli.get(fileURLToPath(new URL('../src/executor.js', import.meta.url)))!.includes('./stages.js'));
  assert.ok([...cli.values()].some((specs) => specs.some((s) => s.startsWith('node:'))));
  // Nothing in the core's graph reaches for Buffer or for process other than through src/builtins.ts.
  const leaks: string[] = [];
  for (const file of graph.keys()) {
    const code = readFileSync(file, 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    // archive-writers.js: `sourceDateEpoch()` defaults to process.env, and only the CLI calls it.
    if (/\bprocess\./.test(code) && !file.endsWith('/builtins.js') && !file.endsWith('/archive-writers.js')) leaks.push(`${rel(file)}: process`);
    // archive-writers.js: only the zip writer uses Buffer; the core writes tars (OCI layers), which do not.
    if (/\bBuffer\./.test(code) && !file.endsWith('/archive-writers.js')) leaks.push(`${rel(file)}: Buffer`);
  }
  assert.deepEqual(leaks, []);
  // Its declarations name no Node type either, so a browser project type-checks them without @types/node.
  const types = moduleGraph(new URL('../src/build-core.d.ts', import.meta.url), '.d.ts');
  const nodeTypes = [...types.keys()].filter((f) => /\bBuffer\b|\bNodeJS\.|['"]node:/.test(readFileSync(f, 'utf8'))).map(rel);
  assert.ok(types.size >= 5, `expected the core's declarations, got ${types.size}`);
  assert.deepEqual(nodeTypes, []);
});

// ---- the acceptance case: a recipe with COPY, REDIRECT, HEADER and EXPORT, built where no Node built-in exists

const RECIPE = `ARG TITLE = "Core"
FROM scratch AS assets
COPY --exclude=*.bak site/css/ /css/

FROM scratch
COPY site/ /
COPY --from=assets / /static/
COPY --chmod=755 <<SH /bin/run.sh
#!/bin/sh
echo hello
SH
RENDER --escape=html <<HTML TO /about.html
<h1>\${TITLE}</h1>
HTML
REDIRECT /old /new.html STATUS 301
REDIRECT /blog/* /posts/:splat
HEADER /* X-Frame-Options: DENY
HEADER /static/css/* Cache-Control: public, max-age=60
EXPORT /
`;

/** The context: path -> [text, mode]. NFC name, an executable file, ignored and excluded files. */
const FILES: Record<string, [string, number]> = {
  Sitefile: [RECIPE, 0o644],
  '.sitefileignore': ['drafts/\n', 0o644],
  '.git/HEAD': ['ref: refs/heads/main\n', 0o644],
  'site/index.html': ['<!doctype html><title>Home</title><link rel=stylesheet href=/static/css/site.css>', 0o644],
  'site/new.html': ['<p>new</p>', 0o644],
  'site/café.html': ['<p>café</p>', 0o644],
  'site/tool.sh': ['#!/bin/sh\nexit 0\n', 0o755],
  'site/css/site.css': ['body{margin:0}', 0o644],
  'site/css/old.bak': ['old', 0o644],
  'site/drafts/wip.html': ['<p>not yet</p>', 0o644],
};

async function writeContext(files: Record<string, [string, number]>): Promise<string> {
  const dir = path.join(await tmpDir('sitefile-core-'), 'site-ctx');
  for (const [p, [text, mode]] of Object.entries(files)) {
    const file = path.join(dir, p);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
    await fs.chmod(file, mode);
  }
  return dir;
}

/** Every file under `dir`: [path, 644|755, base64], sorted. */
async function readOut(dir: string, withMode = true): Promise<Array<[string, string, string]>> {
  const out: Array<[string, string, string]> = [];
  const walk = async (d: string, prefix: string): Promise<void> => {
    for (const e of await fs.readdir(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p, `${prefix}/${e.name}`);
      else out.push([`${prefix}/${e.name}`.normalize('NFC'), withMode ? ((await fs.stat(p)).mode & 0o111 ? '755' : '644') : '', (await fs.readFile(p)).toString('base64')]);
    }
  };
  await walk(dir, '');
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

test('acceptance: in a runtime with no Node built-ins, the build core builds COPY, REDIRECT, HEADER and EXPORT to the files and the OCI image `sitefile build` writes', async () => {
  const ctx = await writeContext(FILES);
  const out = await tmpDir('sitefile-core-out-');
  const env = { SOURCE_DATE_EPOCH: '' };
  const dir = await runCli(out, ['build', ctx, '-o', path.join(out, 'dir')], undefined, env);
  assert.equal(dir.code, 0, dir.stderr);
  const oci = await runCli(out, ['build', ctx, '--format', 'oci', '-o', path.join(out, 'layout')], undefined, env);
  assert.equal(oci.code, 0, oci.stderr);
  const tar = await runCli(out, ['build', ctx, '--format', 'oci', '-o', path.join(out, 'image.tar')], undefined, env);
  assert.equal(tar.code, 0, tar.stderr);

  // The child: a loader hook refuses every specifier that is not a relative file (node:*, packages), then
  // process, Buffer, require and global are deleted, so what runs is what a browser page or a service worker has.
  const coreUrl = new URL('../src/build-core.js', import.meta.url).href;
  const input = path.join(out, 'input.json');
  await fs.writeFile(input, JSON.stringify({ files: Object.entries(FILES).map(([p, [text, mode]]) => [p, text, mode]), title: path.basename(ctx) }));
  const code = `
    import { readFileSync } from 'node:fs';
    import { registerHooks } from 'node:module';
    const { files, title } = JSON.parse(readFileSync(${JSON.stringify(input)}, 'utf8'));
    const refused = [];
    registerHooks({ resolve(specifier, context, next) {
      if (!specifier.startsWith('.') && !specifier.startsWith('file:')) { refused.push(specifier); throw new Error('no ' + specifier + ' in a browser'); }
      return next(specifier, context);
    } });
    const write = console.log.bind(console);
    for (const name of ['process', 'Buffer', 'require', 'global', 'setImmediate']) delete globalThis[name];
    const gone = [typeof process, typeof Buffer, typeof require, typeof global];
    const te = new TextEncoder();
    const b64 = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192)); return btoa(s); };
    const { buildFromContext, ociImage } = await import(${JSON.stringify(coreUrl)});
    const context = new Map(files.map(([p, text, mode]) => [p, { bytes: te.encode(text), mode }]));
    const r = await buildFromContext({ context });
    const img = ociImage(r, { title });
    // No Brotli encoder here: PRECOMPRESS br is refused unless the host gives one; gzip (the shared deflate encoder) works.
    const precompress = async (format, brotli) => buildFromContext({ context: { 'a.html': 'x'.repeat(4000) }, sitefile: 'FROM scratch\\nCOPY a.html /\\nPRECOMPRESS ' + format + ' / MIN 0\\nEXPORT /\\n', ...(brotli ? { brotli } : {}) })
      .then((b) => b.output.entries().map(([p]) => p).join(' '), (e) => e.code);
    write(JSON.stringify({
      gone, refused, br: await precompress('br'), gzip: await precompress('gzip'), brHook: await precompress('br', () => new Uint8Array([1])),
      output: r.output.entries().map(([p, n]) => [p, n.mode === 0o755 ? '755' : '644', b64(n.bytes)]),
      warnings: r.warnings,
      manifest: img.manifestDigest,
      layout: img.layout.entries().map(([p, n]) => [p, '', b64(n.bytes)]),
      archive: b64(img.archive()),
    }));
  `;
  const stdout = await new Promise<string>((resolve, reject) =>
    execFile(process.execPath, ['--input-type=module', '-e', code], { maxBuffer: 64 << 20 }, (e, so, se) => (e ? reject(new Error(`${e.message}\n${se}`)) : resolve(so))),
  );
  const r = JSON.parse(stdout) as { gone: string[]; refused: string[]; br: string; gzip: string; brHook: string; output: Array<[string, string, string]>; warnings: string[]; manifest: string; layout: Array<[string, string, string]>; archive: string };
  assert.deepEqual(r.gone, ['undefined', 'undefined', 'undefined', 'undefined']);
  assert.deepEqual(r.refused, []);
  assert.deepEqual([r.br, r.gzip, r.brHook], ['E_UNSUPPORTED', '/a.html /a.html.gz', '/a.html /a.html.br']);

  const expected = await readOut(path.join(out, 'dir'));
  assert.deepEqual(r.output, expected);
  // What the recipe asked for is there (and the CLI agrees, above): the site rules, the modes, the ignored files gone.
  const byPath = new Map(r.output.map(([p, m, b]) => [p, { mode: m, text: Buffer.from(b, 'base64').toString('utf8') }]));
  assert.equal(byPath.get('/_redirects')?.text, '/old /new.html 301\n/blog/* /posts/:splat 301\n');
  assert.match(byPath.get('/_headers')!.text, /^\/\*\n {2}X-Frame-Options: DENY\n/);
  assert.equal(byPath.get('/bin/run.sh')?.mode, '755');
  assert.equal(byPath.get('/tool.sh')?.mode, '755');
  assert.equal(byPath.get('/about.html')?.text, '<h1>Core</h1>\n');
  assert.ok(byPath.has('/café.html') && byPath.has('/static/css/site.css'));
  for (const gone of ['/drafts/wip.html', '/static/css/old.bak', '/.git/HEAD', '/.sitefileignore']) assert.ok(!byPath.has(gone), gone);
  assert.ok(byPath.has('/css/old.bak'), 'COPY site/ / is not excluded, only the --exclude COPY is');

  // The OCI image: the same layout, file for file, and the same archive.
  assert.match(oci.stdout, new RegExp(r.manifest));
  assert.deepEqual(r.layout, await readOut(path.join(out, 'layout'), false));
  assert.equal(r.archive, (await fs.readFile(path.join(out, 'image.tar'))).toString('base64'));
});

// ---- the same recipes through the CLI's library build and the build core, compared

interface Case {
  readonly name: string;
  readonly files: Record<string, string | [string, number]>;
  readonly options?: Omit<BuildCoreOptions, 'context'>;
}

const page = (title: string, body = ''): string => `<!doctype html><html><head><title>${title}</title><link rel="stylesheet" href="/style.css"></head><body>${body}<a href="/about.html">about</a></body></html>`;
const SITE = { 'public/index.html': page('Home'), 'public/about.html': page('About'), 'public/style.css': 'body{margin:0}'.repeat(40), 'public/img/a.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>' };

const CASES: Case[] = [
  { name: 'COPY a directory and a file into a directory, --parents, --chmod', files: { ...SITE, Sitefile: 'FROM scratch\nCOPY public/ /\nCOPY --parents public/img/a.svg /kept/\nCOPY --chmod=755 public/style.css /bin/\nEXPORT /\n' } },
  { name: 'multi-stage with --target', files: { ...SITE, Sitefile: 'FROM scratch AS base\nCOPY public/ /\nFROM base AS extra\nCOPY <<T /extra.txt\nmore\nT\nFROM scratch\nCOPY --from=extra /extra.txt /\nEXPORT /\n' }, options: { target: 'extra' } },
  { name: 'FINGERPRINT with cache headers, CANONICAL, SITEMAP, ROBOTS, PRECACHE', files: { ...SITE, Sitefile: 'ARG URL = "https://example.com/"\nFROM scratch\nCOPY public/ /\nFINGERPRINT /style.css\nCANONICAL BASE ${URL}\nSITEMAP BASE ${URL}\nROBOTS DISALLOW /drafts/ SITEMAP\nPRECACHE /index.html /style.*.css TO /precache-manifest.json\nEXPORT /\n' }, options: { buildArgs: { URL: 'https://example.org/' } } },
  { name: 'CSP and HEADER and REDIRECT, EXPORT FOR cloudflare', files: { ...SITE, Sitefile: 'FROM scratch\nCOPY public/ /\nCSP POLICY "default-src \'self\'"\nHEADER /*.css Cache-Control: public, max-age=3600\nREDIRECT /a /about.html STATUS 302\nEXPORT / FOR cloudflare\n' } },
  { name: 'EXPORT FOR vercel (a host with its own files)', files: { ...SITE, Sitefile: 'FROM scratch\nCOPY public/ /\nREDIRECT /a /about.html\nHEADER /* X-Frame-Options: DENY\nEXPORT / FOR vercel\n' } },
  { name: 'PRECOMPRESS gzip, LET and RENDER from a context file', files: { ...SITE, 'tpl/page.html': '<h1>${GREETING}</h1>${file "/style.css"}', Sitefile: 'ARG NAME = "you"\nFROM scratch\nLET GREETING = "Hello, ${NAME}"\nCOPY public/ /\nRENDER --escape=html ./tpl/page.html TO /hello.html\nPRECOMPRESS gzip / MIN 64\nEXPORT /\n' } },
  { name: 'PRECOMPRESS br in a host with a Brotli encoder (Node)', files: { ...SITE, Sitefile: 'FROM scratch\nCOPY public/ /\nPRECOMPRESS gzip br / MIN 64\nEXPORT /\n' } },
  { name: 'FROM a context folder and a sub-directory EXPORT', files: { ...SITE, 'other/x.txt': 'x', Sitefile: 'FROM ./public\nCOPY other/ /deep/\nEXPORT /deep\n' } },
  {
    name: 'local IMPORTs: every document format, a directory, DRAFTS, SORT BY, SCHEMA, INTEGRITY-free files (#386)',
    files: {
      'posts/a.md': '---\ntitle: A\ndate: 2026-01-02\n---\nfirst *post*\n',
      'posts/b.md': '---\ntitle: B\ndate: 2026-02-03\n---\nsecond\n',
      'posts/c.md': '---\ntitle: C\ndate: 2026-03-04\ndraft: true\n---\nthird\n',
      'data/site.json': '{"name":"Core"}',
      'data/nav.yaml': '- title: Home\n  href: /\n',
      'data/people.csv': 'name,role\nAda,dev\n',
      'data/note.md': '# Note\n',
      'data/head.html': '<meta name="x" content="y">',
      'data/logo.txt': 'logo',
      'schema.json': '{"required":["title"]}',
      'static/s.css': 'body{}',
      'post.html': '<h1>${p.title}</h1>${p.content|raw}\n',
      'index.html': '<h1>${site.name}</h1>${#each nav as n}<a href="${n.href}">${n.title}</a>${/each}${#each people as p}${p.name}${/each}${#each posts as q}<li>${q.title}</li>${/each}${note.content|raw}${head|raw}\n',
      Sitefile: [
        'FROM scratch',
        'IMPORT posts FROM ./posts AS markdown DRAFTS false SORT BY date DESC SCHEMA ./schema.json',
        'IMPORT site FROM ./data/site.json AS json',
        'IMPORT nav FROM ./data/nav.yaml AS yaml',
        'IMPORT people FROM ./data/people.csv AS csv',
        'IMPORT note FROM ./data/note.md AS markdown',
        'IMPORT head FROM ./data/head.html AS html',
        'IMPORT logo FROM ./data/logo.txt',
        'IMPORT static FROM ./static AS tree',
        'RENDER --escape=html ./post.html TO /posts/${p.slug}/index.html FOR p IN posts',
        'RENDER --escape=html ./index.html TO /index.html',
        'COPY logo: /logo.txt',
        'COPY static:/ /static/',
        'FEED posts BASE https://example.com/ LINK /posts/${item.slug}/ TO /feed.xml TITLE "Posts"',
        'EXPORT /',
        '',
      ].join('\n'),
    },
  },
  { name: 'a local import that fails SCHEMA', files: { 'd.json': '{}', 's.json': '{"required":["title"]}', Sitefile: 'FROM scratch\nIMPORT d FROM ./d.json AS json SCHEMA ./s.json\nEXPORT /\n' } },
  { name: 'a local import of invalid JSON', files: { 'd.json': '{', Sitefile: 'FROM scratch\nIMPORT d FROM ./d.json AS json\nEXPORT /\n' } },
  { name: 'a local import of a directory AS csv', files: { 'd/x': 'x', Sitefile: 'FROM scratch\nIMPORT d FROM ./d AS csv\nEXPORT /\n' } },
  { name: 'a local import that does not exist', files: { Sitefile: 'FROM scratch\nIMPORT d FROM ./nope.json AS json\nEXPORT /\n' } },
  { name: 'a file that does not exist', files: { ...SITE, Sitefile: 'FROM scratch\nCOPY public/missing.html /\nEXPORT /\n' } },
  { name: 'COPY of a directory to a file path that is a file', files: { ...SITE, Sitefile: 'FROM scratch\nCOPY public/index.html /x\nCOPY public/ /x/\nEXPORT /\n' } },
  { name: 'EXPORT of a file', files: { ...SITE, Sitefile: 'FROM scratch\nCOPY public/ /\nEXPORT /index.html\n' } },
  { name: 'a path escaping the context', files: { ...SITE, Sitefile: 'FROM scratch\nCOPY ../secret /\nEXPORT /\n' } },
  { name: 'names that differ only in case', files: { ...SITE, 'public/A.txt': 'a', 'public/sub/a.txt': 'b', Sitefile: 'FROM scratch\nCOPY public/ /\nCOPY public/sub/a.txt /a.txt\nEXPORT /\n' } },
  { name: 'an empty export warns', files: { ...SITE, Sitefile: 'FROM scratch\nCOPY public/ /\nEXPORT /nothing-here\n' } },
  { name: 'a .sitefileignore with a byte order mark (kept, as the CLI reads it: part of the first rule)', files: { ...SITE, 'public/secret.txt': 's', 'public/other.txt': 'o', '.sitefileignore': '\uFEFFpublic/secret.txt\npublic/other.txt\n', Sitefile: 'FROM scratch\nCOPY public/ /\nEXPORT /\n' } },
  { name: 'CHECKLINKS (internal links)', files: { ...SITE, 'public/broken.html': page('Broken', '<a href="/nope.html">x</a>'), Sitefile: 'FROM scratch\nCOPY public/ /\nCHECKLINKS --warn\nEXPORT /\n' } },
];

type Outcome = { ok: true; files: Array<[string, string, string]>; warnings: readonly string[] } | { ok: false; code: string; message: string };

const summary = (output: { entries(): Array<[string, { bytes: Uint8Array; mode: number }]> }): Array<[string, string, string]> =>
  output.entries().map(([p, n]) => [p, n.mode.toString(8), Buffer.from(n.bytes).toString('base64')]);

async function outcome(run: () => Promise<{ output: { entries(): Array<[string, { bytes: Uint8Array; mode: number }]> }; warnings: readonly string[] }>): Promise<Outcome> {
  try {
    const r = await run();
    return { ok: true, files: summary(r.output), warnings: r.warnings };
  } catch (e) {
    if (!isSitefileError(e)) throw e;
    return { ok: false, code: e.code, message: e.message };
  }
}

for (const c of CASES) {
  test(`the build core and the CLI build agree: ${c.name}`, async () => {
    const files = Object.fromEntries(Object.entries(c.files).map(([p, v]) => [p, typeof v === 'string' ? ([v, 0o644] as [string, number]) : v]));
    const ctx = await writeContext(files);
    const cli = await outcome(() => build({ contextDir: ctx, label: 'Sitefile', lockfile: false, ...(c.options ?? {}) }));
    const core = await outcome(() => buildFromContext({ context: Object.entries(files).map(([p, [text, mode]]) => [p, { bytes: text, mode }] as const), ...(c.options ?? {}) }));
    assert.deepEqual(core, cli);
    // Agreeing on a failure is not enough for this one: it must build.
    if (c.name.startsWith('local IMPORTs')) assert.ok(core.ok && core.files.some(([p]) => p === '/posts/b/index.html'), JSON.stringify(core));
  });
}

// ---- what this host cannot do

test('what needs a host the build core does not have fails with E_UNSUPPORTED, at its line, before anything runs', async () => {
  const run = (sitefile: string, files: Record<string, string> = {}) => buildFromContext({ context: { 'a.txt': 'a', ...files }, sitefile });
  const unsupported = async (sitefile: string, pattern: RegExp, files: Record<string, string> = {}): Promise<void> => {
    await assert.rejects(run(sitefile, files), (e: unknown) => isSitefileError(e) && e.code === 'E_UNSUPPORTED' && pattern.test(e.message));
  };
  const local = /Sitefile:1 IMPORT data: this host resolves only local imports/;
  await unsupported('IMPORT data FROM https://example.com/a.json AS json\nFROM scratch\nCOPY a.txt /\nEXPORT /\n', local);
  await unsupported('IMPORT data FROM git+https://example.com/a.git#main\nFROM scratch\nCOPY a.txt /\nEXPORT /\n', local);
  await unsupported('IMPORT data FROM ./other AS sitefile\nFROM scratch\nCOPY a.txt /\nEXPORT /\n', local, { 'other/Sitefile': 'FROM scratch\n' });
  await unsupported('IMPORT data FROM ./a.zip AS tree\nFROM scratch\nCOPY a.txt /\nEXPORT /\n', /Sitefile:1 IMPORT data: this host reads no archives/, { 'a.zip': 'PK' });
  await unsupported('IMPORT data FROM ./a.wbn AS wbn\nFROM scratch\nCOPY a.txt /\nEXPORT /\n', /Sitefile:1 IMPORT data: this host reads no archives or Web Bundles/, { 'a.wbn': 'x' });
  await unsupported('PLUGIN up FROM ./up.mjs\nFROM scratch\nCOPY a.txt /\nEXPORT /\n', /Sitefile:1 PLUGIN up/, { 'up.mjs': 'export default {}' });
  await unsupported('FROM image ghcr.io/me/theme:1.2\nCOPY a.txt /\nEXPORT /\n', /FROM ghcr\.io\/me\/theme:1\.2: this host has no image store/);
  await unsupported('FROM scratch\nCOPY a.html /\nCHECKLINKS --warn --external\nEXPORT /\n', /CHECKLINKS --external needs a network/, { 'a.html': '<a href="https://example.com/">x</a>' });
  // an OCI export on a BASE image needs that image
  const r = await buildFromContext({ context: { 'a.txt': 'a' }, sitefile: 'FROM scratch\nCOPY a.txt /\nEXPORT / AS oci BASE nginx:alpine\n' });
  assert.throws(() => ociImage(r), (e: unknown) => isSitefileError(e) && e.code === 'E_UNSUPPORTED');
});

test('with a target, IMPORT, PLUGIN and TOOL of later stages are still needed, by the CLI build and by the core', async () => {
  const recipes = [
    'IMPORT data FROM ./missing.json\nFROM scratch AS first\nCOPY a.txt /\nFROM first\nRENDER <<T TO /x.html\n${data}\nT\nEXPORT /\n',
    'PLUGIN up FROM ./up/up.mjs\nFROM scratch AS first\nCOPY a.txt /\nFROM first\nEXPORT /\n',
  ];
  for (const sitefile of recipes) {
    const files = { 'a.txt': ['a', 0o644], 'up/up.mjs': ['export default {}', 0o644], Sitefile: [sitefile, 0o644] } as Record<string, [string, number]>;
    const ctx = await writeContext(files);
    // The CLI resolves the import (missing: E_NOT_FOUND) and checks the plugin (not allowed) though `first` uses neither.
    const cli = await outcome(() => build({ contextDir: ctx, label: 'Sitefile', lockfile: false, target: 'first' }));
    assert.ok(!cli.ok && ['E_NOT_FOUND', 'E_UNSUPPORTED'].includes(cli.code), JSON.stringify(cli));
    const core = await outcome(() => buildFromContext({ context: { 'a.txt': 'a', 'up/up.mjs': 'export default {}' }, sitefile, target: 'first' }));
    // The core reads a local import as the CLI does, and refuses the plugin before anything runs.
    if (sitefile.startsWith('IMPORT')) assert.ok(!core.ok && core.code === 'E_NOT_FOUND' && /missing\.json/.test(core.message), JSON.stringify(core));
    else assert.ok(!core.ok && core.code === 'E_UNSUPPORTED' && /Sitefile:1 PLUGIN up/.test(core.message), JSON.stringify(core));
  }
  // Without them the target builds.
  const r = await buildFromContext({ context: { 'a.txt': 'a' }, sitefile: 'FROM scratch AS first\nCOPY a.txt /\nFROM first\nEXPORT /\n', target: 'first' });
  assert.deepEqual(r.output.entries().map(([p]) => p), ['/a.txt']);
});

test('the context: paths are checked and normalized, a recipe is found by name, and planRecipe plans without building', async () => {
  const bad = async (context: BuildCoreOptions['context'], code: string): Promise<void> => {
    await assert.rejects(buildFromContext({ context, sitefile: 'FROM scratch\nEXPORT /\n' }), (e: unknown) => isSitefileError(e) && e.code === code);
  };
  await bad({ '../x': 'a' }, 'E_PATH_ESCAPE');
  await bad({ 'a/../../x': 'a' }, 'E_PATH_ESCAPE');
  await bad([['café', 'a'], ['café', 'b']], 'E_PATH_COLLISION');
  await bad({ a: 'file', 'a/b': 'inside a file' }, 'E_PATH_COLLISION');
  await bad({ 'x\0y': 'a' }, 'E_PATH');
  await bad({ a: 42 as unknown as string }, 'E_TYPE');
  // ./ and / prefixes are the context root; a Map works; the recipe is read from the context
  const r = await buildFromContext({ context: new Map([['./Stockerfile', 'FROM scratch\nCOPY a.txt /\nEXPORT /\n'], ['/a.txt', 'a']]), recipeNames: ['Stockerfile', 'Sitefile'] });
  assert.deepEqual(r.output.entries().map(([p]) => p), ['/a.txt']);
  assert.equal(r.output.get('/a.txt')!.origin, 'Stockerfile:2 COPY');
  await assert.rejects(buildFromContext({ context: { 'a.txt': 'a' } }), (e: unknown) => isSitefileError(e) && e.code === 'E_NOT_FOUND' && /tried: Sitefile/.test(e.message));
  const p = planRecipe('ARG X = "1"\nFROM scratch AS a\nCOPY ./x /x\nFROM a\nEXPORT /x\n', { buildArgs: { X: '2' }, target: 'a' });
  assert.equal(p.vars.get('X'), '2');
  assert.equal(p.target, 'a');
  assert.throws(() => planRecipe('NOPE\n'), (e: unknown) => isSitefileError(e) && e.code === 'E_UNKNOWN_INSTRUCTION');
});

// ---- the host's hooks: what a host can give the build core (the stage runner's own hooks, passed through)

const HOOK_SITE: Record<string, string> = {
  'public/index.html': '<!doctype html><html><head><link rel="stylesheet" href="/style.css"><script src="/app.js"></script><script>console.log(1)</script></head><body><a href="/about.html">about</a></body></html>',
  'public/about.html': '<!doctype html><html><head><link rel="stylesheet" href="/style.css"></head><body>About</body></html>',
  'public/style.css': 'body{margin:0}'.repeat(40),
  'public/app.js': 'console.log("app")\n'.repeat(20),
  Sitefile: 'FROM scratch\nCOPY public/ /\nFINGERPRINT /style.css /app.js INTEGRITY\nCSP POLICY "default-src \'self\'"\nPRECACHE /index.html /about.html TO /precache.json\nREDIRECT /old /about.html\nEXPORT /\n',
};

const nodeHash = (algorithm: 'sha256' | 'sha384', bytes: Uint8Array): Uint8Array => new Uint8Array(createHash(algorithm).update(bytes).digest());
/** A wrong hash of the right length: Node's, every byte inverted. */
const wrongHash = (algorithm: 'sha256' | 'sha384', bytes: Uint8Array): Uint8Array => nodeHash(algorithm, bytes).map((b) => b ^ 0xff);
const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const text = (r: { output: { entries(): Array<[string, { bytes: Uint8Array }]> } }, p: string): string => {
  const n = r.output.entries().find(([q]) => q === p);
  assert.ok(n, `${p} is in the output`);
  return Buffer.from(n[1].bytes).toString('utf8');
};

test('hash: a host hash function that computes the same digests gives the same build and image, and is used for both algorithms', async () => {
  const calls = new Set<string>();
  const hook = (a: 'sha256' | 'sha384', b: Uint8Array): Uint8Array => (calls.add(a), nodeHash(a, b));
  const plain = await buildFromContext({ context: HOOK_SITE });
  const hooked = await buildFromContext({ context: HOOK_SITE, hash: hook });
  assert.deepEqual(summary(hooked.output), summary(plain.output));
  assert.deepEqual(hooked.warnings, plain.warnings);
  assert.deepEqual([...calls].sort(), ['sha256', 'sha384']);
  calls.clear();
  const a = ociImage(plain, { title: 't' });
  const b = ociImage(hooked, { title: 't' });
  assert.ok(calls.has('sha256'), "ociImage uses the hash the result was built with");
  assert.equal(b.manifestDigest, a.manifestDigest);
  assert.deepEqual(Buffer.from(b.archive()), Buffer.from(a.archive()));
});

test('hash: a host hash function is used for every digest of the build and the image (a wrong one shows in each)', async () => {
  const plain = await buildFromContext({ context: HOOK_SITE });
  const wrong = await buildFromContext({ context: HOOK_SITE, hash: wrongHash });
  const css = Buffer.from(HOOK_SITE['public/style.css']!);
  const js = Buffer.from(HOOK_SITE['public/app.js']!);
  const paths = wrong.output.entries().map(([p]) => p);
  // FINGERPRINT names
  const cssName = `/style.${hex(wrongHash('sha256', css)).slice(0, 10)}.css`;
  const jsName = `/app.${hex(wrongHash('sha256', js)).slice(0, 10)}.js`;
  assert.ok(paths.includes(cssName) && paths.includes(jsName), paths.join(' '));
  assert.ok(!paths.includes(`/style.${hex(nodeHash('sha256', css)).slice(0, 10)}.css`));
  // INTEGRITY (sha384)
  const index = text(wrong, '/index.html');
  assert.ok(index.includes(`integrity="sha384-${Buffer.from(wrongHash('sha384', js)).toString('base64')}"`), index);
  // CSP hashes of inline scripts
  const headers = text(wrong, '/_headers');
  assert.ok(headers.includes(`'sha256-${Buffer.from(wrongHash('sha256', Buffer.from('console.log(1)'))).toString('base64')}'`), headers);
  assert.notEqual(headers, text(plain, '/_headers'));
  // PRECACHE revisions
  const about = Buffer.from(text(wrong, '/about.html'));
  assert.ok(text(wrong, '/precache.json').includes(hex(wrongHash('sha256', about)).slice(0, 10)));
  // the file digests of the tree
  for (const [, n] of wrong.output.entries()) assert.equal(n.digest, 'sha256:' + hex(wrongHash('sha256', n.bytes)));
  // the image: its manifest digest and every blob's name
  const img = ociImage(wrong, { title: 't' });
  const blobs = img.layout.entries().filter(([p]) => p.startsWith('/blobs/sha256/'));
  assert.ok(blobs.length >= 3);
  for (const [p, n] of blobs) assert.equal(p.slice('/blobs/sha256/'.length), hex(wrongHash('sha256', n.bytes)));
  assert.notEqual(img.manifestDigest, ociImage(plain, { title: 't' }).manifestDigest);
  // `hash` on ociImage wins over the build's
  const own = ociImage(wrong, { title: 't', hash: nodeHash });
  for (const [p, n] of own.layout.entries().filter(([q]) => q.startsWith('/blobs/sha256/'))) assert.equal(p.slice('/blobs/sha256/'.length), hex(nodeHash('sha256', n.bytes)));
});

test('hash: a build with a hash runs alone, so a build without one at the same time keeps the built-in hashing; a wrong length fails', async () => {
  const plain = await buildFromContext({ context: HOOK_SITE });
  const [x, y, z] = await Promise.all([
    buildFromContext({ context: HOOK_SITE, hash: wrongHash }),
    buildFromContext({ context: HOOK_SITE }),
    buildFromContext({ context: HOOK_SITE, hash: wrongHash }),
  ]);
  assert.deepEqual(summary(y.output), summary(plain.output));
  assert.deepEqual(summary(x.output), summary(z.output));
  assert.notDeepEqual(summary(x.output), summary(plain.output));
  await assert.rejects(buildFromContext({ context: HOOK_SITE, hash: () => new Uint8Array(4) }), (e: unknown) => isSitefileError(e) && e.code === 'E_TYPE' && /4 bytes for sha256/.test(e.message));
  // and the built-in hashing is back after a failed build
  assert.deepEqual(summary((await buildFromContext({ context: HOOK_SITE })).output), summary(plain.output));
});

test('checkExternal: a host that can request URLs gets CHECKLINKS --external as the CLI does it', async () => {
  const asked: string[] = [];
  const files = { 'a.html': '<a href="https://example.com/ok">ok</a> <a href="https://example.com/gone">gone</a>' };
  const sitefile = 'FROM scratch\nCOPY a.html /\nCHECKLINKS --warn --external\nEXPORT /\n';
  const r = await buildFromContext({ context: files, sitefile, checkExternal: async (url) => (asked.push(url), url.endsWith('/gone') ? 'HTTP 404' : undefined) });
  assert.deepEqual(asked.sort(), ['https://example.com/gone', 'https://example.com/ok']);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0]!, /https:\/\/example\.com\/gone.*HTTP 404/s);
  await assert.rejects(buildFromContext({ context: files, sitefile: sitefile.replace('--warn ', ''), checkExternal: async () => 'HTTP 500' }), (e: unknown) => isSitefileError(e) && /HTTP 500/.test(e.message));
});

test('fromImage: a host that has images gets FROM image, with the files as they are', async () => {
  let seen: { ref: string; at?: string } | undefined;
  const r = await buildFromContext({
    context: { 'a.txt': 'a' },
    sitefile: 'FROM image ghcr.io/me/theme:1.2 AT /srv/www\nCOPY a.txt /\nEXPORT /\n',
    fromImage: async (base) => {
      seen = { ref: base.ref, ...(base.at !== undefined ? { at: base.at } : {}) };
      return { files: { 'index.html': 'theme', 'bin/run': { bytes: '#!/bin/sh\n', mode: 0o755 }, '.git/HEAD': 'kept', '.sitefileignore': 'index.html\n' }, digest: 'sha256:' + 'a'.repeat(64), name: 'ghcr.io/me/theme:1.2' };
    },
  });
  assert.deepEqual(seen, { ref: 'ghcr.io/me/theme:1.2', at: '/srv/www' });
  assert.deepEqual(r.output.entries().map(([p, n]) => [p, n.mode.toString(8)]), [['/.git/HEAD', '644'], ['/.sitefileignore', '644'], ['/a.txt', '644'], ['/bin/run', '755'], ['/index.html', '644']]);
  assert.equal(r.output.entries().find(([p]) => p === '/index.html')![1].origin, `image ghcr.io/me/theme:1.2@sha256:${'a'.repeat(64)}`);
  await assert.rejects(
    buildFromContext({ context: { 'a.txt': 'a' }, sitefile: 'FROM image theme:1\nEXPORT /\n', fromImage: async () => ({ files: { '../x': 'x' }, digest: 'sha256:' + 'a'.repeat(64), name: 'theme:1' }) }),
    (e: unknown) => isSitefileError(e) && e.code === 'E_PATH_ESCAPE',
  );
});

test('brotli: a host with a Brotli encoder gets PRECOMPRESS br from it; the core never runs a plugin, hooks or not', async () => {
  const files = { 'a.html': 'x'.repeat(4000) };
  const sitefile = 'FROM scratch\nCOPY a.html /\nPRECOMPRESS br / MIN 0\nEXPORT /\n';
  const r = await buildFromContext({ context: files, sitefile, brotli: () => new Uint8Array([1, 2, 3]) });
  assert.deepEqual(summary(r.output).find(([p]) => p === '/a.html.br'), ['/a.html.br', '644', Buffer.from([1, 2, 3]).toString('base64')]);
  // Node's encoder as the hook: the CLI's bytes.
  const native = await buildFromContext({ context: files, sitefile });
  const viaHook = await buildFromContext({ context: files, sitefile, brotli: (b) => new Uint8Array(brotliCompressSync(b, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11, [zlibConstants.BROTLI_PARAM_LGWIN]: 22 } })) });
  assert.deepEqual(summary(viaHook.output), summary(native.output));
  // Every hook given, PLUGIN and TOOL are still refused before anything runs.
  const all: Omit<BuildCoreOptions, 'context'> = { hash: nodeHash, checkExternal: async () => undefined, fromImage: async () => ({ files: {}, digest: 'sha256:' + 'a'.repeat(64), name: 'x' }), brotli: (b) => b };
  await assert.rejects(buildFromContext({ context: { 'up/up.mjs': 'export default {}' }, sitefile: 'PLUGIN up FROM ./up/up.mjs\nFROM scratch\nEXPORT /\n', ...all }), (e: unknown) => isSitefileError(e) && e.code === 'E_UNSUPPORTED' && /PLUGIN up/.test(e.message));
});

test('hash: the library build() never runs while a build core build with a host hash does, so its digests are its own', async () => {
  const files = Object.fromEntries(Object.entries(HOOK_SITE).map(([p, v]) => [p, [v, 0o644] as [string, number]]));
  const ctx = await writeContext(files);
  const lib = () => build({ contextDir: ctx, label: 'Sitefile', lockfile: false });
  const digests = (r: { output: { entries(): Array<[string, { bytes: Uint8Array; mode: number; digest: string }]> } }) => r.output.entries().map(([p, n]) => [p, n.digest, Buffer.from(n.bytes).toString('base64')]);
  const solo = digests(await lib());
  // A hooked core build held mid-build (in its CHECKLINKS --external probe) while the library build starts.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let entered!: () => void;
  const inside = new Promise<void>((r) => (entered = r));
  const hooked = buildFromContext({
    context: { ...HOOK_SITE, 'public/ext.html': '<a href="https://example.com/">x</a>' },
    sitefile: HOOK_SITE.Sitefile!.replace('EXPORT /', 'CHECKLINKS --warn --external\nEXPORT /'),
    hash: wrongHash,
    checkExternal: async () => (entered(), await gate, undefined),
  });
  await inside;
  let libDone = false;
  const during = lib().then((r) => ((libDone = true), r));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(libDone, false, 'the library build waits for the hooked one');
  release();
  const [h, l] = await Promise.all([hooked, during]);
  assert.deepEqual(digests(l), solo);
  for (const [, n] of h.output.entries()) assert.equal(n.digest, 'sha256:' + hex(wrongHash('sha256', n.bytes)));
  // Started together, in either order, many times: each keeps its own hashing.
  for (let i = 0; i < 3; i++) {
    const [a, b, c, d] = await Promise.all([lib(), buildFromContext({ context: HOOK_SITE, hash: wrongHash }), lib(), buildFromContext({ context: HOOK_SITE, hash: wrongHash })]);
    assert.deepEqual(digests(a), solo);
    assert.deepEqual(digests(c), solo);
    for (const r of [b, d]) for (const [, n] of r.output.entries()) assert.equal(n.digest, 'sha256:' + hex(wrongHash('sha256', n.bytes)));
  }
});
