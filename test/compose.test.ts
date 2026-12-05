// sitefile up / down / ps on a Compose file (issues #344, #358, #359).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { composeFromServers, composeOrder, composeSite, isComposeDefinition, parseComposeDefinition, profileSelected, type ComposeSite } from '../src/compose-file.js';
import { isSitefileError } from '../src/errors.js';
import { loadProjectFile } from '../src/servers-file.js';
import { parseYaml } from '../src/yaml.js';
import { makeSite, repoRoot, runCli, tmpDir } from './helpers/cli.js';

// Detached servers a test leaves running are stopped when the file ends, before its temporary directories are
// removed: test/helpers/cli.ts (stopLeftServers).

async function home(): Promise<string> {
  const h = await tmpDir();
  return h;
}

/** A project directory: two site folders and a Compose file. */
async function project(yaml: string, name = 'compose.yaml'): Promise<string> {
  const dir = await tmpDir('sitefile-compose-');
  for (const [d, body] of [['docs', 'docs page'], ['app', 'app page']] as const) {
    await fs.mkdir(path.join(dir, d));
    await fs.writeFile(path.join(dir, d, 'index.html'), body);
  }
  await fs.writeFile(path.join(dir, name), yaml);
  return dir;
}

/** The line `up` adds for folder services with no image or build (issue #358). */
const folderNote = (names: string): string =>
  `note: compose.yaml: docker compose would reject this file: no image or build for ${names} (add "image: nginx:alpine" beside the folder; sitefile serves the folder and never pulls the image)\n`;

const urlOf = (stdout: string, name: string): string => {
  const m = new RegExp(`${name} \\([0-9a-f]{12}\\)[^\\n]* at (http://\\S+)`).exec(stdout);
  assert.ok(m, stdout);
  return m[1] as string;
};

interface Row {
  name: string;
  site: string;
  url: string;
  status: string;
  id: string | null;
  listed: boolean;
}

/** The shared table of shapes and messages: rust/tests/fixtures/compose/cases.json, checked by both implementations. */
interface Fixture {
  readonly errors: ReadonlyArray<{ readonly file: unknown; readonly error: string }>;
  readonly sites: ReadonlyArray<{ readonly service: Record<string, unknown>; readonly site?: Partial<ComposeSite>; readonly error?: string }>;
}

test('the Compose file: shapes, sites and messages (the fixture the Rust port checks too)', async () => {
  const fx = JSON.parse(await fs.readFile(path.join(repoRoot, 'rust', 'tests', 'fixtures', 'compose', 'cases.json'), 'utf8')) as Fixture;
  assert.ok(fx.errors.length > 10 && fx.sites.length > 30);
  for (const c of fx.errors) {
    assert.throws(() => parseComposeDefinition(c.file, 'c.yaml', '/d'), (e: unknown) => isSitefileError(e, 'E_DATA') && e.detail === `c.yaml: ${c.error}`, c.error);
  }
  for (const c of fx.sites) {
    const file = parseComposeDefinition({ services: { s: c.service } }, 'c.yaml', '/d');
    const read = (): ComposeSite => composeSite(file, file.services[0]!);
    if (c.error !== undefined) assert.throws(read, (e: unknown) => isSitefileError(e, 'E_DATA') && e.detail === `c.yaml: service 's': ${c.error}`, c.error);
    else {
      const site = read();
      const got = { image: site.image ?? null, build: site.build ? { context: site.build.context, recipe: site.build.recipe ?? null, target: site.build.target ?? null, args: site.build.args } : null, folder: site.folder ?? null, publish: site.publish ?? null, spa: site.spa, isolate: site.isolate ?? null, reload: site.reload ?? null, ignored: site.ignored };
      assert.deepEqual(got, c.site, JSON.stringify(c.service));
    }
  }
});

test('the Compose file: what is one, profiles, order, ignored top-level keys', () => {
  assert.equal(isComposeDefinition({ services: {} }), true);
  assert.equal(isComposeDefinition({ servers: {}, services: {} }), false);
  assert.equal(isComposeDefinition({ servers: {} }), false);
  assert.equal(isComposeDefinition([]), false);
  const file = parseComposeDefinition(
    {
      name: 'demo',
      version: '3.9',
      'x-anchors': {},
      include: ['other.yaml'],
      services: {
        web: { image: 'web:1', depends_on: { api: { condition: 'service_started' }, db: {} } },
        api: { image: 'api:1', depends_on: ['db'], profiles: ['backend'] },
        db: { image: 'postgres:16', labels: ['dev.sitefile.site=false'] },
        docs: { image: 'docs:1', labels: { 'dev.sitefile.site': true }, profiles: ['extra', 'backend'] },
      },
      volumes: { data: {} },
      networks: {},
      models: {},
    },
    'c.yaml',
    '/d',
  );
  assert.deepEqual(file.ignored, ['include', 'models']);
  assert.deepEqual(file.services.map((s) => [s.name, s.site, s.dependsOn, s.profiles]), [
    ['web', undefined, ['api', 'db'], []],
    ['api', undefined, ['db'], ['backend']],
    ['db', false, [], []],
    ['docs', true, [], ['extra', 'backend']],
  ]);
  assert.deepEqual(composeOrder(file, ['web', 'api', 'db', 'docs']), ['db', 'api', 'web', 'docs']);
  // A dependency that is not selected is skipped.
  assert.deepEqual(composeOrder(file, ['web', 'docs', 'db']), ['db', 'web', 'docs']);
  const selected = (active: string[]): string[] => file.services.filter((s) => profileSelected(s, active)).map((s) => s.name);
  assert.deepEqual(selected([]), ['web', 'db']);
  assert.deepEqual(selected(['backend']), ['web', 'api', 'db', 'docs']);
  assert.deepEqual(selected(['extra']), ['web', 'db', 'docs']);
  assert.deepEqual(selected(['*']), ['web', 'api', 'db', 'docs']);
});

test('--export compose: the text, and it reads back as the same servers', () => {
  const text = composeFromServers([
    { name: 'docs', source: './docs/dist', spa: false, bind: { host: '127.0.0.1', port: 8081 } },
    { name: 'app', source: 'dist/', spa: true, bind: undefined },
    { name: 'theme', source: 'theme:1', spa: false, bind: { host: '::1', port: 0 } },
    { name: 'on', source: '/srv/a:b', spa: false, bind: { host: '0.0.0.0', port: 80 } },
  ]);
  assert.equal(
    text,
    [
      'services:',
      '  docs:',
      '    image: "nginx:alpine"',
      '    volumes:',
      '      - "./docs/dist:/usr/share/nginx/html:ro"',
      '    ports:',
      '      - "127.0.0.1:8081:80"',
      '    labels:',
      '      dev.sitefile.site: "true"',
      '  app:',
      '    image: "nginx:alpine"',
      '    volumes:',
      '      - "./dist/:/usr/share/nginx/html:ro"',
      '    labels:',
      '      dev.sitefile.site: "true"',
      '      dev.sitefile.serve.spa: "true"',
      '  theme:',
      '    image: "theme:1"',
      '    ports:',
      '      - "[::1]::80"',
      '    labels:',
      '      dev.sitefile.site: "true"',
      '  "on":',
      '    image: "nginx:alpine"',
      '    volumes:',
      '      - type: bind',
      '        source: "/srv/a:b"',
      '        target: /usr/share/nginx/html',
      '        read_only: true',
      '    ports:',
      '      - "0.0.0.0:80:80"',
      '    labels:',
      '      dev.sitefile.site: "true"',
      '',
    ].join('\n'),
  );
  const file = parseComposeDefinition(parseYaml(text, 'c.yaml'), 'c.yaml', '/d');
  assert.deepEqual(
    file.services.map((s) => {
      const site = composeSite(file, s);
      return [s.name, s.site, site.folder ?? site.image, site.publish, site.spa];
    }),
    [
      ['docs', true, './docs/dist', '127.0.0.1:8081', false],
      ['app', true, './dist/', undefined, true],
      ['theme', true, 'theme:1', '[::1]:0', false],
      ['on', true, '/srv/a:b', '0.0.0.0:80', false],
    ],
  );
});

test('up -f compose.yaml: two site services come up; a database service is left for a container engine in one line', async () => {
  const h = await home();
  const ctx = await makeSite();
  assert.equal((await runCli(h, ['build', ctx, '-t', 'site:1', '--no-lockfile'])).code, 0);
  const two = 'services:\n  docs:\n    image: site:1\n  app:\n    volumes:\n      - ./app:/usr/share/nginx/html:ro\n    labels:\n      dev.sitefile.serve.spa: "true"\n';
  const dir = await project(two);
  let r = await runCli(h, ['ps', '-f', 'compose.yaml', '--json'], dir);
  assert.deepEqual((JSON.parse(r.stdout) as Row[]).map((x) => [x.name, x.site, x.status]), [
    ['docs', 'site:1', 'not created'],
    ['app', './app', 'not created'],
  ]);
  r = await runCli(h, ['up', '-f', 'compose.yaml'], dir);
  assert.equal(r.code, 0, r.stderr);
  // A folder with no image is served as before (issue #358), with one line saying a container engine would refuse the file.
  assert.equal(r.stderr, folderNote('app'));
  assert.match(r.stdout, new RegExp(`^Started docs \\([0-9a-f]{12}\\) serving site:1 at http://127\\.0\\.0\\.1:\\d+/\\nStarted app \\([0-9a-f]{12}\\) serving ${path.join(dir, 'app').replace(/[./]/g, '\\$&')} at http://127\\.0\\.0\\.1:\\d+/\\n$`));
  assert.match(await (await fetch(urlOf(r.stdout, 'docs'))).text(), /Home/);
  assert.equal(await (await fetch(urlOf(r.stdout, 'app'))).text(), 'app page');
  // Adding a database service: the sites stay as they are, and one line names what is left.
  await fs.writeFile(path.join(dir, 'compose.yaml'), `${two}  db:\n    image: postgres:16\n    environment:\n      POSTGRES_PASSWORD: example\n    ports: ["5432:5432", "5433:5433"]\n    volumes:\n      - dbdata:/var/lib/postgresql/data\nvolumes:\n  dbdata: {}\n`);
  r = await runCli(h, ['up', '-f', 'compose.yaml'], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, folderNote('app'));
  assert.match(r.stdout, /^docs \([0-9a-f]{12}\) is up to date at \S+\napp \([0-9a-f]{12}\) is up to date at \S+\nLeft for a container engine: db \(image postgres:16\)\n$/);
  r = await runCli(h, ['ps', '-f', 'compose.yaml', '--json'], dir);
  assert.deepEqual((JSON.parse(r.stdout) as Row[]).map((x) => [x.name, x.site, x.status, x.listed]), [
    ['docs', 'site:1', 'running', true],
    ['app', path.join(dir, 'app'), 'running', true],
    ['db', 'postgres:16', 'left for a container engine', true],
  ]);
  r = await runCli(h, ['ps', '-f', 'compose.yaml'], dir);
  assert.match(r.stdout, /\ndb +postgres:16 +- +left for a container engine +-\n$/);
  // --strict: what is left is an error, before anything is touched.
  r = await runCli(h, ['up', '-f', 'compose.yaml', '--strict'], dir);
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, 'error[E_DATA]: compose.yaml: --strict: not a site: db (image postgres:16)\n');
  // down finds the file by its default name and removes both servers.
  r = await runCli(h, ['down'], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^Removed docs \([0-9a-f]{12}\)\nRemoved app \([0-9a-f]{12}\)\n$/);
});

test('a folder service with a stock image is a valid Compose project: sitefile serves the bind mount, the database is left (issue #358)', async () => {
  const h = await home();
  const ctx = await makeSite();
  assert.equal((await runCli(h, ['build', ctx, '-t', 'site:1', '--no-lockfile'])).code, 0);
  const dir = await project(
    [
      'services:',
      '  docs:', // a folder site, as up --export compose writes one
      '    image: nginx:alpine',
      '    volumes: ["./docs:/usr/share/nginx/html:ro"]',
      '    ports: ["127.0.0.1::80"]',
      '    labels:',
      '      dev.sitefile.site: "true"',
      '  theme:', // an image site
      '    image: site:1',
      '    labels:',
      '      dev.sitefile.site: "true"',
      '  db:',
      '    image: postgres:16',
      '',
    ].join('\n'),
  );
  // Before anything runs, ps shows the folder as the source, not the image.
  let r = await runCli(h, ['ps', '--json'], dir);
  assert.deepEqual((JSON.parse(r.stdout) as Row[]).map((x) => [x.name, x.site, x.status]), [
    ['docs', './docs', 'not created'],
    ['theme', 'site:1', 'not created'],
    ['db', 'postgres:16', 'left for a container engine'],
  ]);
  r = await runCli(h, ['up'], dir);
  assert.equal(r.code, 0, r.stderr);
  // Nothing to say: the file is one a container engine accepts, and nginx:alpine is not looked up or pulled.
  assert.equal(r.stderr, '');
  assert.match(r.stdout, new RegExp(`^Started docs \\([0-9a-f]{12}\\) serving ${path.join(dir, 'docs').replace(/[./]/g, '\\$&')} at \\S+\\nStarted theme \\([0-9a-f]{12}\\) serving site:1 at \\S+\\nLeft for a container engine: db \\(image postgres:16\\)\\n$`));
  assert.equal(await (await fetch(urlOf(r.stdout, 'docs'))).text(), 'docs page');
  assert.match(await (await fetch(urlOf(r.stdout, 'theme'))).text(), /Home/);
  r = await runCli(h, ['ps', '--json'], dir);
  assert.deepEqual((JSON.parse(r.stdout) as Row[]).map((x) => [x.name, x.site, x.status]), [
    ['docs', path.join(dir, 'docs'), 'running'],
    ['theme', 'site:1', 'running'],
    ['db', 'postgres:16', 'left for a container engine'],
  ]);
  assert.equal((await runCli(h, ['down'], dir)).code, 0);
  // `docker compose config` only parses the file (nothing is pulled or created). Checked where the plugin is installed.
  const compose = (file: string): Promise<{ code: number; stderr: string } | undefined> =>
    new Promise((resolve) => {
      execFile('docker', ['compose', 'version'], (missing) => {
        if (missing) return resolve(undefined);
        execFile('docker', ['compose', '-f', file, 'config', '--quiet'], { cwd: dir }, (e, _out, stderr) => resolve({ code: e ? 1 : 0, stderr }));
      });
    });
  const accepted = await compose('compose.yaml');
  if (accepted) assert.equal(accepted.code, 0, accepted.stderr);
  // The old way to write a folder (no image) is what a container engine refuses, and what the note is about.
  await fs.writeFile(path.join(dir, 'old.yaml'), 'services:\n  docs:\n    volumes: ["./docs:/site:ro"]\n');
  const refused = await compose('old.yaml');
  if (refused) assert.match(refused.stderr, /neither an image nor a build/);
  // The export of a servers file is accepted too.
  await fs.writeFile(path.join(dir, 'sitefile.servers.yaml'), 'servers:\n  docs:\n    source: ./docs\n    publish: 127.0.0.1:0\n  theme:\n    source: site:1\n  "on":\n    source: ./app/\n    publish: 0.0.0.0:8099\n    spa: true\n');
  r = await runCli(h, ['up', '-f', 'sitefile.servers.yaml', '--export', 'compose'], dir);
  assert.equal(r.code, 0, r.stderr);
  await fs.writeFile(path.join(dir, 'exported.yaml'), r.stdout);
  const exported = await compose('exported.yaml');
  if (exported) assert.equal(exported.code, 0, exported.stderr);
});


test('a Compose file: which services are sites, labels, ports, ignored keys once by name', async () => {
  const h = await home();
  const ctx = await makeSite();
  assert.equal((await runCli(h, ['build', ctx, '-t', 'site:1', '--no-lockfile'])).code, 0);
  const dir = await project(
    [
      'name: demo',
      'x-common:',
      '  restart: always',
      'models: {}',
      'services:',
      '  docs:',
      '    restart: always',
      '    image: site:1',
      '    container_name: docs',
      '    ports: ["127.0.0.1:0:80"]',
      '    labels: ["dev.sitefile.serve.isolate=credentialless", "com.example.team=web"]',
      '  nginx:', // a folder, but the image is not a site and nothing says it is one
      '    image: nginx',
      '    volumes: ["./docs:/usr/share/nginx/html:ro"]',
      '  app:', // the same, marked
      '    image: nginx',
      '    restart: always',
      '    volumes:',
      '      - type: bind',
      '        source: ./app',
      '        target: /usr/share/nginx/html',
      '    labels:',
      '      dev.sitefile.site: "true"',
      '  off:', // a site image, marked as not one
      '    image: site:1',
      '    labels:',
      '      dev.sitefile.site: "false"',
      '  worker:',
      '    build: ./docs',
      '',
    ].join('\n'),
  );
  const r = await runCli(h, ['up'], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, 'warning: compose.yaml: ignored (no meaning for a site): models, restart, container_name\n');
  assert.match(r.stdout, /^Started docs [^\n]*\nStarted app [^\n]*\nLeft for a container engine: nginx \(image nginx\), off \(image site:1\), worker \(build \.\/docs\)\n$/);
  const res = await fetch(urlOf(r.stdout, 'docs'));
  assert.equal(res.headers.get('cross-origin-embedder-policy'), 'credentialless');
  await res.arrayBuffer();
  assert.equal(await (await fetch(urlOf(r.stdout, 'app'))).text(), 'app page');
  // A label that changes replaces the server.
  await fs.writeFile(path.join(dir, 'compose.yaml'), 'services:\n  docs:\n    image: site:1\n  app:\n    volumes: ["./app:/site"]\n');
  const again = await runCli(h, ['up'], dir);
  assert.match(again.stdout, /^Recreated docs [^\n]*\napp \([0-9a-f]{12}\) is up to date at \S+\n$/);
  assert.equal((await fetch(urlOf(again.stdout, 'docs'))).headers.get('cross-origin-embedder-policy'), null);
  assert.equal((await runCli(h, ['down'], dir)).code, 0);
});

test('a Compose file: build is built and served, depends_on orders the start, profiles select', async () => {
  const h = await home();
  const ctx = await makeSite({ 'Other.site': 'FROM scratch\nARG WHO\nCOPY ./public/style.css /who-${WHO}.css\nEXPORT /\n' });
  const dir = await project(
    [
      'services:',
      '  app:',
      '    volumes: ["./app:/site"]',
      '    depends_on: [built, docs]',
      '  built:',
      `    build: ${ctx}`,
      '    depends_on:',
      '      docs:',
      '        condition: service_started',
      '  other:',
      '    build:',
      `      context: ${ctx}`,
      '      dockerfile: Other.site',
      '      args:',
      '        WHO: me',
      '      cache_from: [x]',
      '    labels:',
      '      dev.sitefile.site: "true"',
      '    profiles: [extra]',
      '  docs:',
      '    volumes: ["./docs:/site"]',
      '',
    ].join('\n'),
  );
  let r = await runCli(h, ['up'], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, 'warning: compose.yaml: ignored (no meaning for a site): build.cache_from\n' + folderNote('app, docs'));
  assert.deepEqual([...r.stdout.matchAll(/^Started (\w+) /gm)].map((m) => m[1]), ['docs', 'built', 'app']);
  assert.match(await (await fetch(urlOf(r.stdout, 'built') + 'about/')).text(), /About/);
  // The profile adds its service; the others are left alone.
  r = await runCli(h, ['up', '--profile', 'extra'], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^docs [^\n]* is up to date[^\n]*\nbuilt [^\n]* is up to date[^\n]*\napp [^\n]* is up to date[^\n]*\nStarted other /);
  assert.equal((await fetch(urlOf(r.stdout, 'other') + 'who-me.css')).status, 200);
  r = await runCli(h, ['up'], dir, { COMPOSE_PROFILES: 'none, extra' });
  assert.match(r.stdout, /\nother \([0-9a-f]{12}\) is up to date /);
  // ps lists every service whatever its profile; down removes them all.
  r = await runCli(h, ['ps', '--json'], dir);
  assert.deepEqual((JSON.parse(r.stdout) as Row[]).map((x) => [x.name, x.status]), [
    ['app', 'running'],
    ['built', 'running'],
    ['other', 'running'],
    ['docs', 'running'],
  ]);
  r = await runCli(h, ['down'], dir);
  assert.equal([...r.stdout.matchAll(/^Removed /gm)].length, 4);
  // A dependency that does not start: its dependents are not started either.
  await fs.writeFile(path.join(dir, 'compose.yaml'), 'services:\n  app:\n    volumes: ["./app:/site"]\n    depends_on: [docs]\n  docs:\n    volumes: ["./docs:/site"]\n    labels:\n      dev.sitefile.site: "true"\n');
  await fs.rm(path.join(dir, 'docs'), { recursive: true });
  await fs.writeFile(path.join(dir, 'docs'), 'not an archive');
  r = await runCli(h, ['up'], dir);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^note: [^\n]+ no image or build for app, docs [^\n]+\nerror\[\w+\]: docs: [^\n]+\nerror\[E_SERVER\]: app: not started: it depends on docs, which did not start\n$/);
  assert.equal(r.stdout, '');
});

test('a Compose file: errors name the file and the service, and nothing starts', async () => {
  const h = await home();
  const dir = await project('');
  for (const [yaml, args, code, err] of [
    ['services:\n  docs:\n    volumes: ["./docs:/site"]\n  gone:\n    volumes: ["./gone:/site"]\n', [], 1, /^error\[E_NOT_FOUND\]: compose\.yaml: service 'gone': '.*\/gone' is not a directory or a file\n$/],
    ['services:\n  docs:\n    volumes: ["./docs:/site"]\n    ports: ["99999:80"]\n', [], 1, /^error\[E_DATA\]: compose\.yaml: service 'docs': ports: -p: port 99999 is out of range\n$/],
    ['services:\n  docs:\n    image: nosuch:1\n    labels:\n      dev.sitefile.site: "true"\n', [], 1, /^error\[E_NOT_FOUND\]: compose\.yaml: service 'docs': no such image: nosuch:1; "sitefile up" does not pull \(run "sitefile pull nosuch:1"\)\n$/],
    ['services:\n  docs:\n    build: ./docs\n    labels:\n      dev.sitefile.site: "true"\n', [], 1, /^error\[E_NOT_FOUND\]: compose\.yaml: service 'docs': no recipe found in '.*\/docs' \(tried: Sitefile\)\n$/],
    ['services:\n  docs:\n    volumes: ["./docs:/site"]\n    ports: ["80:80", "81:81"]\n', [], 1, /^error\[E_DATA\]: compose\.yaml: service 'docs': a site listens on one port, ports lists 2\n$/],
    ['services:\n  docs:\n    volumes: ["./docs:/site"]\n', ['--export', 'compose'], 2, /^error: --export compose: 'compose\.yaml' is already a Compose file\n/],
    ['services:\n  docs:\n    volumes: ["./docs:/site"]\n', ['--export', 'k8s'], 2, /^error: --export expects compose, got 'k8s'\n/],
  ] as const) {
    await fs.writeFile(path.join(dir, 'compose.yaml'), yaml);
    const r = await runCli(h, ['up', ...args], dir);
    assert.equal(r.code, code, yaml + r.stderr);
    assert.match(r.stderr, err);
    assert.equal(r.stdout, '');
  }
  assert.equal((await runCli(h, ['servers', '-a', '--json'])).stdout.trim(), '[]');
  // A file of containers only: nothing to start, one line, exit 0.
  await fs.writeFile(path.join(dir, 'compose.yaml'), 'services:\n  db:\n    image: postgres:16\n  cache:\n    image: redis:7\n');
  const r = await runCli(h, ['up'], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, 'Left for a container engine: db (image postgres:16), cache (image redis:7)\n');
});

test('the servers file wins over compose.yaml; --export compose writes one that up reads; --profile needs a Compose file', async () => {
  const h = await home();
  const dir = await project('services:\n  only:\n    volumes: ["./docs:/site"]\n');
  await fs.writeFile(path.join(dir, 'sitefile.servers.yaml'), 'servers:\n  docs:\n    source: ./docs\n    publish: 127.0.0.1:0\n  app:\n    source: ./app/\n    spa: true\n');
  let r = await runCli(h, ['ps', '--json'], dir);
  assert.deepEqual((JSON.parse(r.stdout) as Row[]).map((x) => x.name), ['docs', 'app']);
  r = await runCli(h, ['up', '--profile', 'x'], dir);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /^error: --profile needs a Compose file; 'sitefile\.servers\.yaml' is a servers file\n/);
  r = await runCli(h, ['up', '--export', 'compose'], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, 'services:\n  docs:\n    image: "nginx:alpine"\n    volumes:\n      - "./docs:/usr/share/nginx/html:ro"\n    ports:\n      - "127.0.0.1::80"\n    labels:\n      dev.sitefile.site: "true"\n  app:\n    image: "nginx:alpine"\n    volumes:\n      - "./app/:/usr/share/nginx/html:ro"\n    labels:\n      dev.sitefile.site: "true"\n      dev.sitefile.serve.spa: "true"\n');
  await fs.writeFile(path.join(dir, 'exported.yaml'), r.stdout);
  r = await runCli(h, ['up', '-f', 'exported.yaml'], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(await (await fetch(urlOf(r.stdout, 'docs'))).text(), 'docs page');
  assert.equal(await (await fetch(urlOf(r.stdout, 'app'))).text(), 'app page');
  assert.equal((await runCli(h, ['down', '-f', 'exported.yaml'], dir)).code, 0);
});

/** GET `url` as a page navigation, which the SPA fallback answers (fetch() always sends `sec-fetch-mode: cors`). */
function navigate(url: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    http
      .get(url, { headers: { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString() }));
      })
      .on('error', reject);
  });
}

/** A port nothing listens on right now. */
async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((ok) => server.close(ok));
  return port;
}

test('a Compose file with an x- block, an anchor, a merge key and ${PORT:-default} comes up; .env, --env-file and the environment (issue #359)', async () => {
  const h = await home();
  const [byDefault, fromDotenv, fromFile, fromEnv] = [await freePort(), await freePort(), await freePort(), await freePort()];
  const dir = await project(
    [
      'x-site: &site',
      '  image: nginx:alpine',
      '  labels: &labels',
      '    dev.sitefile.site: "true"',
      '    com.example.team: web',
      'services:',
      '  docs:',
      '    <<: *site',
      '    volumes: ["./docs:/usr/share/nginx/html:ro"]',
      `    ports: ["\${SF_T_PORT:-${byDefault}}:80"]`,
      '  app:',
      '    <<: *site',
      '    volumes: ["./app:/usr/share/nginx/html:ro"]',
      '    labels:',
      '      <<: *labels',
      '      dev.sitefile.serve.spa: "${SF_T_SPA:-false}"',
      '  db:',
      '    image: postgres:${SF_T_PG}',
      '    environment:',
      '      POSTGRES_PASSWORD: $$literal',
      '',
    ].join('\n'),
  );
  const unset = 'warning: compose.yaml: the variable SF_T_PG is not set: an empty string is used\n';
  // The default of ${SF_T_PORT:-…}; the anchor and merge keys give both services their image and labels.
  let r = await runCli(h, ['up'], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, unset);
  assert.match(r.stdout, new RegExp(`^Started docs \\([0-9a-f]{12}\\) serving \\S+/docs at http://127\\.0\\.0\\.1:${byDefault}/\\nStarted app [^\\n]+\\nLeft for a container engine: db \\(image postgres:\\)\\n$`));
  assert.equal(await (await fetch(urlOf(r.stdout, 'docs'))).text(), 'docs page');
  assert.equal((await navigate(urlOf(r.stdout, 'app') + 'no/such/page')).status, 404);
  // .env beside the file: the port changes, so docs is replaced; SPA turns on, so app is too.
  await fs.writeFile(path.join(dir, '.env'), `SF_T_PORT=${fromDotenv}\nSF_T_SPA="true" # as serve --spa\nSF_T_PG=16\n`);
  r = await runCli(h, ['up'], dir);
  assert.equal(r.stderr, '');
  assert.match(r.stdout, new RegExp(`^Recreated docs [^\\n]+:${fromDotenv}/\\nRecreated app [^\\n]+\\nLeft for a container engine: db \\(image postgres:16\\)\\n$`));
  assert.equal((await navigate(urlOf(r.stdout, 'app') + 'no/such/page')).text, 'app page');
  // --env-file names another file, and .env is then not read.
  await fs.writeFile(path.join(dir, 'other.env'), `SF_T_PORT=${fromFile}\nSF_T_PG=17\n`);
  r = await runCli(h, ['up', '--env-file', 'other.env'], dir);
  assert.equal(r.stderr, '');
  assert.match(r.stdout, new RegExp(`^Recreated docs [^\\n]+:${fromFile}/\\nRecreated app [^\\n]+\\nLeft for a container engine: db \\(image postgres:17\\)\\n$`));
  assert.equal((await navigate(urlOf(r.stdout, 'app') + 'no/such/page')).status, 404);
  // The environment wins over both.
  r = await runCli(h, ['up'], dir, { SF_T_PORT: String(fromEnv) });
  assert.match(r.stdout, new RegExp(`^Recreated docs [^\\n]+:${fromEnv}/\\nRecreated app `));
  r = await runCli(h, ['ps', '--json'], dir, { SF_T_PORT: String(fromEnv) });
  assert.deepEqual((JSON.parse(r.stdout) as Row[]).map((x) => [x.name, x.status]), [['docs', 'running'], ['app', 'running'], ['db', 'left for a container engine']]);
  // down reads names only: a variable that is required and missing does not keep it from stopping the servers.
  await fs.appendFile(path.join(dir, 'compose.yaml'), '  late:\n    image: ${SF_T_REQUIRED:?set SF_T_REQUIRED}\n');
  r = await runCli(h, ['up'], dir);
  assert.equal(r.code, 1);
  assert.equal(r.stderr, "error[E_DATA]: compose.yaml: services.late.image: required variable 'SF_T_REQUIRED' is missing a value: set SF_T_REQUIRED\n");
  r = await runCli(h, ['ps'], dir);
  assert.equal(r.code, 1);
  r = await runCli(h, ['down'], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^Removed docs \([0-9a-f]{12}\)\nRemoved app \([0-9a-f]{12}\)\n$/);
});

test('a Compose file: interpolation and YAML errors name the file and the place; --env-file needs a Compose file', async () => {
  const h = await home();
  const dir = await project('');
  const bomb = ['x-a: &a [1,1,1,1,1,1,1,1,1,1]', ...['b', 'c', 'd', 'e', 'f', 'g'].map((n, i) => `x-${n}: &${n} [${Array.from({ length: 10 }, () => `*${'abcdef'[i]}`).join(',')}]`), 'services:\n  docs:\n    volumes: ["./docs:/site"]\n'].join('\n');
  for (const [yaml, args, code, err] of [
    ['services:\n  docs:\n    image: "cost 5$"\n', [], 1, /^error\[E_DATA\]: compose\.yaml: services\.docs\.image: invalid interpolation in 'cost 5\$' \(write \$\$ for a literal \$\)\n$/],
    ['services:\n  docs:\n    volumes:\n      - "${SF_T_NOPE?where the site is}:/site"\n', [], 1, /^error\[E_DATA\]: compose\.yaml: services\.docs\.volumes\[0\]: required variable 'SF_T_NOPE' is missing a value: where the site is\n$/],
    ['services:\n  docs:\n    volumes: ["./docs:/site"]\n', ['--env-file', 'bad.env'], 1, /^error\[E_DATA\]: bad\.env:2: expected NAME=value\n$/],
    ['services:\n  docs:\n    <<: *nope\n', [], 1, /^error\[E_DATA\]: compose\.yaml:3:9: unknown anchor 'nope' \(/],
    ['services:\n  docs: !!map\n    image: a:1\n', [], 1, /^error\[E_DATA\]: compose\.yaml:2:9: tags are not supported\n$/],
    [bomb, [], 1, /^error\[E_DATA\]: compose\.yaml:5:\d+: aliases expand to more than 100000 nodes\n$/],
  ] as const) {
    await fs.writeFile(path.join(dir, 'compose.yaml'), yaml);
    await fs.writeFile(path.join(dir, 'bad.env'), 'A=1\nnot a variable\n');
    const r = await runCli(h, ['up', ...args], dir);
    assert.equal(r.code, code, yaml + r.stderr);
    assert.match(r.stderr, err);
    assert.equal(r.stdout, '');
  }
  // A servers file is not interpolated, and has no use for an env file.
  await fs.writeFile(path.join(dir, 'sitefile.servers.yaml'), 'servers:\n  docs:\n    source: ./docs\n    publish: "${SF_T_PORT:-0}"\n');
  let r = await runCli(h, ['up', '-f', 'sitefile.servers.yaml'], dir);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^error\[E_DATA\]: sitefile\.servers\.yaml: server 'docs': publish: /);
  r = await runCli(h, ['up', '-f', 'sitefile.servers.yaml', '--env-file', 'bad.env'], dir);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /^error: --env-file needs a Compose file; 'sitefile\.servers\.yaml' is a servers file\n/);
  assert.equal((await runCli(h, ['servers', '-a', '--json'])).stdout.trim(), '[]');
});

test('names on the command line: up starts them and what they depend on, down and ps take them too (issue #359)', async () => {
  const h = await home();
  const ctx = await makeSite();
  const dir = await project(
    [
      'services:',
      '  docs:',
      '    volumes: ["./docs:/site"]',
      '  app:',
      '    volumes: ["./app:/site"]',
      '    depends_on: [api]',
      '  api:', // not a site, but what it depends on is
      '    image: example/api:1',
      '    depends_on: [built, hidden]',
      '  built:',
      `    build: ${ctx}`,
      '  hidden:',
      '    volumes: ["./docs:/site"]',
      '    profiles: [extra]',
      '  other:',
      '    volumes: ["./docs:/site"]',
      '',
    ].join('\n'),
  );
  // app needs api, which is left, and through it built; hidden is in a profile that is not active; docs and other are not asked for.
  let r = await runCli(h, ['up', 'app'], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^Started built [^\n]+\nStarted app [^\n]+\nLeft for a container engine: api \(image example\/api:1\)\n$/);
  // A named service is started whatever its profile; several names; one that is running is left alone.
  r = await runCli(h, ['up', 'hidden', 'app', 'hidden'], dir);
  assert.match(r.stdout, /^built [^\n]+ is up to date [^\n]+\nStarted hidden [^\n]+\napp [^\n]+ is up to date [^\n]+\nLeft for a container engine: api \(image example\/api:1\)\n$/);
  // A service that is not a site: one line, nothing started (hidden is not named now, and its profile is not active);
  // an error with --strict, which looks at what was asked for only.
  r = await runCli(h, ['up', 'api'], dir);
  assert.match(r.stdout, /^built [^\n]+ is up to date [^\n]+\nLeft for a container engine: api \(image example\/api:1\)\n$/);
  r = await runCli(h, ['up', '--strict', 'app'], dir);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /error\[E_DATA\]: compose\.yaml: --strict: not a site: api \(image example\/api:1\)\n$/);
  r = await runCli(h, ['up', '--strict', 'docs'], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^Started docs [^\n]+\n$/);
  // A name that is not in the file: an error listing the ones that are, and nothing is touched.
  for (const command of ['up', 'down', 'ps']) {
    r = await runCli(h, [command, 'app', 'nope', 'web'], dir);
    assert.equal(r.code, 1, command);
    assert.match(r.stderr, /error\[E_NOT_FOUND\]: compose\.yaml: no such service: nope, web \(services: docs, app, api, built, hidden, other\)\n$/);
    assert.equal(r.stdout, '');
  }
  // ps: the rows asked for, in file order.
  r = await runCli(h, ['ps', '--json', 'other', 'api', 'app'], dir);
  assert.deepEqual((JSON.parse(r.stdout) as Row[]).map((x) => [x.name, x.status]), [['app', 'running'], ['api', 'left for a container engine'], ['other', 'not created']]);
  // down: only the servers named; the rest keep running.
  r = await runCli(h, ['down', 'app', 'other'], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^Removed app \([0-9a-f]{12}\)\n$/);
  r = await runCli(h, ['ps', '--json'], dir);
  assert.deepEqual((JSON.parse(r.stdout) as Row[]).filter((x) => x.status === 'running').map((x) => x.name), ['docs', 'built', 'hidden']);
  // A server the file started and no longer lists can still be named, by down and ps.
  await fs.writeFile(path.join(dir, 'compose.yaml'), 'services:\n  docs:\n    volumes: ["./docs:/site"]\n');
  r = await runCli(h, ['ps', '--json', 'hidden'], dir);
  assert.deepEqual((JSON.parse(r.stdout) as Row[]).map((x) => [x.name, x.listed]), [['hidden', false]]);
  r = await runCli(h, ['down', 'hidden', 'built'], dir);
  assert.match(r.stdout, /^Removed built \([0-9a-f]{12}\)\nRemoved hidden \([0-9a-f]{12}\)\n$/);
  r = await runCli(h, ['up', 'hidden'], dir);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /no such service: hidden \(services: docs\)\n$/);
  assert.equal((await runCli(h, ['down'], dir)).code, 0);
  // --export compose takes no names.
  await fs.writeFile(path.join(dir, 'sitefile.servers.yaml'), 'servers:\n  docs:\n    source: ./docs\n  app:\n    source: ./app\n');
  r = await runCli(h, ['up', '--export', 'compose', 'docs'], dir);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /^error: --export compose takes no names: unexpected arguments: docs\n/);
  // A servers file takes names too.
  r = await runCli(h, ['up', 'app'], dir);
  assert.match(r.stdout, /^Started app [^\n]+\n$/);
  r = await runCli(h, ['ps', '--json', 'app'], dir);
  assert.deepEqual((JSON.parse(r.stdout) as Row[]).map((x) => [x.name, x.status]), [['app', 'running']]);
  r = await runCli(h, ['up', 'web'], dir);
  assert.match(r.stderr, /^error\[E_NOT_FOUND\]: sitefile\.servers\.yaml: no such server: web \(servers: docs, app\)\n$/);
  r = await runCli(h, ['down', 'app'], dir);
  assert.match(r.stdout, /^Removed app \([0-9a-f]{12}\)\n$/);
});

test('include and extends: included services come up from their own folders, extends merges, paths stay inside the project (issue #359)', async () => {
  const h = await home();
  const dir = await project(
    [
      'include:',
      '  - ./docs/compose.yaml',
      '  - path: parts/api.yaml',
      '    project_directory: ./api',
      '    env_file: ./api/dev.env',
      'services:',
      '  base:',
      '    image: nginx:alpine',
      '    labels:',
      '      dev.sitefile.site: "true"',
      '      com.example.team: web',
      '    volumes: ["./app:/usr/share/nginx/html:ro"]',
      '    profiles: [never]',
      '  app:',
      '    extends: base',
      '    labels: ["dev.sitefile.serve.spa=true"]',
      '    profiles: [extra]',
      '  theme:',
      '    extends: { file: ./common/base.yaml, service: site }',
      '',
    ].join('\n'),
  );
  const write = async (rel: string, text: string): Promise<void> => {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), text);
  };
  // The included file's folder is docs/, so its ./public is docs/public; its .env is docs/.env.
  await write('docs/compose.yaml', 'services:\n  manual:\n    volumes: ["./public:/site:ro"]\n    labels:\n      com.example.tag: "${SF_T_TAG}"\n');
  await write('docs/.env', 'SF_T_TAG=from-docs-env\n');
  await write('docs/public/index.html', 'manual page');
  await write('parts/api.yaml', 'services:\n  api:\n    volumes: ["./site:/site:ro"]\n    labels:\n      com.example.tag: "${SF_T_API:?set in api/dev.env}"\n');
  await write('api/dev.env', 'SF_T_API=dev\n');
  await write('api/site/index.html', 'api page');
  await write('common/base.yaml', 'services:\n  site:\n    image: nginx:alpine\n    labels:\n      dev.sitefile.site: "true"\n    volumes: ["./public:/usr/share/nginx/html:ro"]\n');
  await write('common/public/index.html', 'common page');
  let r = await runCli(h, ['up', '--profile', 'extra'], dir);
  assert.equal(r.code, 0, r.stderr);
  // Included services first, in include order; base is in a profile that is not active; app got base's folder and image.
  assert.deepEqual([...r.stdout.matchAll(/^Started (\w+) /gm)].map((m) => m[1]), ['manual', 'api', 'app', 'theme']);
  assert.equal(await (await fetch(urlOf(r.stdout, 'manual'))).text(), 'manual page');
  assert.equal(await (await fetch(urlOf(r.stdout, 'api'))).text(), 'api page');
  assert.equal(await (await fetch(urlOf(r.stdout, 'theme'))).text(), 'common page');
  // The labels of base and app merged (a list onto a mapping): app is a site and has the SPA fallback.
  assert.equal((await navigate(urlOf(r.stdout, 'app') + 'no/such/page')).text, 'app page');
  // down reads the names of the file itself, and removes everything the file started.
  r = await runCli(h, ['down'], dir);
  assert.equal([...r.stdout.matchAll(/^Removed /gm)].length, 4);

  // Paths must stay inside the project directory, also through a symbolic link; --allow-outside lifts that.
  const outside = await tmpDir('sitefile-compose-outside-');
  await fs.mkdir(path.join(outside, 'site'));
  await fs.writeFile(path.join(outside, 'site', 'index.html'), 'outside page');
  await fs.writeFile(path.join(outside, 'compose.yaml'), 'services:\n  far:\n    volumes: ["./site:/site:ro"]\n');
  await fs.symlink(path.join(outside, 'compose.yaml'), path.join(dir, 'link.yaml'));
  const refused = (what: string, written: string): RegExp => new RegExp(`^error\\[E_PATH_ESCAPE\\]: compose\\.yaml: ${what} '${written.replace(/[.\\/]/g, '\\$&')}' is outside the project directory \\(pass --allow-outside to allow it\\)\\n$`);
  for (const [yaml, err] of [
    [`include: ["${outside}/compose.yaml"]\nservices: {}\n`, refused('include', `${outside}/compose.yaml`)],
    ['include: [../elsewhere.yaml]\nservices: {}\n', refused('include', '../elsewhere.yaml')],
    ['include: [./link.yaml]\nservices: {}\n', refused('include', './link.yaml')],
    ['include:\n  - path: ./docs/compose.yaml\n    project_directory: ..\nservices: {}\n', refused('include.project_directory', '..')],
    ['include:\n  - path: ./docs/compose.yaml\n    env_file: /etc/hosts\nservices: {}\n', refused('include.env_file', '/etc/hosts')],
    [`services:\n  a:\n    extends: { service: far, file: "${outside}/compose.yaml" }\n`, refused('extends.file', `${outside}/compose.yaml`)],
  ] as const) {
    await fs.writeFile(path.join(dir, 'compose.yaml'), yaml);
    r = await runCli(h, ['up'], dir);
    assert.equal(r.code, 1, yaml);
    assert.match(r.stderr, err);
    assert.equal(r.stdout, '');
  }
  await fs.writeFile(path.join(dir, 'compose.yaml'), `include: ["${outside}/compose.yaml"]\nservices:\n  near:\n    extends: { service: far, file: "${outside}/compose.yaml" }\n`);
  r = await runCli(h, ['up', '--allow-outside'], dir);
  assert.equal(r.code, 0, r.stderr);
  // The included service is served from its own folder, and the extended one's relative path was made absolute there.
  assert.equal(await (await fetch(urlOf(r.stdout, 'far'))).text(), 'outside page');
  assert.equal(await (await fetch(urlOf(r.stdout, 'near'))).text(), 'outside page');
  assert.equal((await runCli(h, ['down'], dir)).code, 0);
  assert.equal((await runCli(h, ['servers', '-a', '--json'])).stdout.trim(), '[]');
});

test('extends: mappings merge, sequences append, a volume with the same container path replaces, the rest is replaced', async () => {
  const dir = await project(
    [
      'services:',
      '  base:',
      '    image: base:1',
      '    build: { context: ./ctx, args: { A: "1", B: "2" } }',
      '    labels: ["one=1", "two=2"]',
      '    profiles: [a, b]',
      '    ports: ["8080:80"]',
      '    volumes: ["./base:/site:ro", "./data:/data"]',
      '    depends_on: [other]',
      '  mid:',
      '    extends: base',
      '    image: mid:1',
      '    build: { args: { B: "3", C: "4" }, target: site }',
      '    labels: { two: "II", three: "3" }',
      '    profiles: [b, c]',
      '    volumes: ["./mid:/site"]',
      '  top:',
      '    extends: { service: mid }',
      '    ports: ["8080:80", "8081:80"]',
      '    depends_on: [base]',
      '  other:',
      '    image: other:1',
      '',
    ].join('\n'),
  );
  const read = await loadProjectFile(path.join(dir, 'compose.yaml'));
  assert.ok(read.kind === 'compose');
  const raw = Object.fromEntries(read.file.services.map((s) => [s.name, s.raw]));
  assert.deepEqual(raw['mid'], {
    image: 'mid:1',
    build: { context: './ctx', args: { A: '1', B: '3', C: '4' }, target: 'site' },
    labels: { one: '1', two: 'II', three: '3' },
    profiles: ['a', 'b', 'c'],
    ports: ['8080:80'],
    volumes: ['./data:/data', './mid:/site'],
    depends_on: ['other'],
  });
  assert.deepEqual(raw['top']?.['ports'], ['8080:80', '8081:80']);
  assert.deepEqual(raw['top']?.['depends_on'], ['other', 'base']);
  assert.equal(raw['top']?.['extends'], undefined);
  assert.deepEqual(read.file.services.find((s) => s.name === 'top')?.dependsOn, ['other', 'base']);
});

test('a Compose file keeps its top-level name when it is a string (#378)', () => {
  const services = { web: { image: 'docs:1' } };
  assert.equal(parseComposeDefinition({ name: 'demo', services }, 'compose.yaml', '/p').name, 'demo');
  assert.equal(parseComposeDefinition({ name: 3, services }, 'compose.yaml', '/p').name, undefined);
  assert.equal(parseComposeDefinition({ services }, 'compose.yaml', '/p').name, undefined);
});
