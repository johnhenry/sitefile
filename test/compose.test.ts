// sitefile up / down / ps on a Compose file (issue #344).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { composeFromServers, composeOrder, composeSite, isComposeDefinition, parseComposeDefinition, profileSelected, type ComposeSite } from '../src/compose-file.js';
import { isSitefileError } from '../src/errors.js';
import { parseYaml } from '../src/yaml.js';
import { makeSite, repoRoot, runCli, tmpDir } from './helpers/cli.js';

const homes: string[] = [];
after(async () => {
  for (const h of homes) {
    const r = await runCli(h, ['servers', '-a', '--json']);
    try {
      for (const s of JSON.parse(r.stdout) as Array<{ id: string }>) await runCli(h, ['server', 'rm', '-f', s.id]);
    } catch {
      /* nothing to clean */
    }
  }
});

async function home(): Promise<string> {
  const h = await tmpDir();
  homes.push(h);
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
      'include: [other.yaml]',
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
  assert.equal(r.stderr, 'warning: compose.yaml: ignored (no meaning for a site): include, restart, container_name\n');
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
