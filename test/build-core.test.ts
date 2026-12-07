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
    // No Brotli encoder here: PRECOMPRESS br is refused; gzip (the shared deflate encoder) works.
    const precompress = async (format) => buildFromContext({ context: { 'a.html': 'x'.repeat(4000) }, sitefile: 'FROM scratch\\nCOPY a.html /\\nPRECOMPRESS ' + format + ' / MIN 0\\nEXPORT /\\n' })
      .then((b) => b.output.entries().map(([p]) => p).join(' '), (e) => e.code);
    write(JSON.stringify({
      gone, refused, br: await precompress('br'), gzip: await precompress('gzip'),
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
  const r = JSON.parse(stdout) as { gone: string[]; refused: string[]; br: string; gzip: string; output: Array<[string, string, string]>; warnings: string[]; manifest: string; layout: Array<[string, string, string]>; archive: string };
  assert.deepEqual(r.gone, ['undefined', 'undefined', 'undefined', 'undefined']);
  assert.deepEqual(r.refused, []);
  assert.deepEqual([r.br, r.gzip], ['E_UNSUPPORTED', '/a.html /a.html.gz']);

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
  { name: 'a file that does not exist', files: { ...SITE, Sitefile: 'FROM scratch\nCOPY public/missing.html /\nEXPORT /\n' } },
  { name: 'COPY of a directory to a file path that is a file', files: { ...SITE, Sitefile: 'FROM scratch\nCOPY public/index.html /x\nCOPY public/ /x/\nEXPORT /\n' } },
  { name: 'EXPORT of a file', files: { ...SITE, Sitefile: 'FROM scratch\nCOPY public/ /\nEXPORT /index.html\n' } },
  { name: 'a path escaping the context', files: { ...SITE, Sitefile: 'FROM scratch\nCOPY ../secret /\nEXPORT /\n' } },
  { name: 'names that differ only in case', files: { ...SITE, 'public/A.txt': 'a', 'public/sub/a.txt': 'b', Sitefile: 'FROM scratch\nCOPY public/ /\nCOPY public/sub/a.txt /a.txt\nEXPORT /\n' } },
  { name: 'an empty export warns', files: { ...SITE, Sitefile: 'FROM scratch\nCOPY public/ /\nEXPORT /nothing-here\n' } },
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
  });
}

// ---- what this host cannot do

test('what needs a host the build core does not have fails with E_UNSUPPORTED, at its line, before anything runs', async () => {
  const run = (sitefile: string, files: Record<string, string> = {}) => buildFromContext({ context: { 'a.txt': 'a', ...files }, sitefile });
  const unsupported = async (sitefile: string, pattern: RegExp, files: Record<string, string> = {}): Promise<void> => {
    await assert.rejects(run(sitefile, files), (e: unknown) => isSitefileError(e) && e.code === 'E_UNSUPPORTED' && pattern.test(e.message));
  };
  await unsupported('IMPORT data FROM ./a.txt\nFROM scratch\nCOPY a.txt /\nEXPORT /\n', /Sitefile:1 IMPORT data: this host resolves no imports/);
  await unsupported('PLUGIN up FROM ./up.mjs\nFROM scratch\nCOPY a.txt /\nEXPORT /\n', /Sitefile:1 PLUGIN up/, { 'up.mjs': 'export default {}' });
  await unsupported('FROM image ghcr.io/me/theme:1.2\nCOPY a.txt /\nEXPORT /\n', /FROM ghcr\.io\/me\/theme:1\.2: this host has no image store/);
  await unsupported('FROM scratch\nCOPY a.html /\nCHECKLINKS --warn --external\nEXPORT /\n', /CHECKLINKS --external needs a network/, { 'a.html': '<a href="https://example.com/">x</a>' });
  // an OCI export on a BASE image needs that image
  const r = await buildFromContext({ context: { 'a.txt': 'a' }, sitefile: 'FROM scratch\nCOPY a.txt /\nEXPORT / AS oci BASE nginx:alpine\n' });
  assert.throws(() => ociImage(r), (e: unknown) => isSitefileError(e) && e.code === 'E_UNSUPPORTED');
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
