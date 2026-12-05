// Attachments of detached servers (johnhenry/sitefile#374, part 3): `serve -d --attach`, the server record (the
// config is kept in the private record, never listed), `server restart`, and the servers file's `attach:` key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { attachOfRecord, attachRecord, attachResolved, parseAttachSpec } from '../src/attachments.js';
import { isSitefileError } from '../src/errors.js';
import { parseServersDefinition } from '../src/servers-file.js';
import { repoRoot, runCli, tmpDir } from './helpers/cli.js';

const GATE = path.join(repoRoot, 'examples', 'attachments', 'gate.wasm');

async function site(): Promise<string> {
  const dir = await tmpDir('sitefile-attach-d-');
  await fs.mkdir(path.join(dir, 'site'));
  await fs.writeFile(path.join(dir, 'site', 'index.html'), '<h1>home</h1>');
  return dir;
}

interface Listed {
  name: string;
  id: string;
  url: string;
  attach?: Array<Record<string, unknown>>;
}
const listed = async (h: string): Promise<Listed[]> => JSON.parse((await runCli(h, ['servers', '-a', '--json'])).stdout) as Listed[];

test('a record entry keeps what differs from the defaults, the config only when asked, and reads back as the spec', () => {
  const spec = parseAttachSpec('./g.wasm@sha256:' + 'a'.repeat(64) + ',phases=request,headers=sensitive,cookies=set,memory=8,timeout=9,max-result=10,max-module=11:k=v');
  const rec = attachRecord(attachResolved(spec, '/srv'), true);
  assert.deepEqual(rec, { module: '/srv/g.wasm', integrity: 'sha256:' + 'a'.repeat(64), config: 'k=v', phases: 'request', headers: 'sensitive', cookies: 'set', memory: 8, timeout: 9, maxResult: 10, maxModule: 11 });
  assert.deepEqual(Object.keys(attachRecord(spec, false)), ['module', 'integrity', 'phases', 'headers', 'cookies', 'memory', 'timeout', 'maxResult', 'maxModule']);
  assert.deepEqual(attachOfRecord(rec), { ...spec, module: '/srv/g.wasm' });
  assert.deepEqual(attachRecord(parseAttachSpec('gate'), true), { module: 'gate' });
  assert.equal(attachResolved(parseAttachSpec('gate'), '/srv').module, 'gate'); // a name the image suggests
  assert.equal(attachOfRecord({ config: 'x' }), undefined);
});

test('the servers file: attach entries, as --attach values or mappings, and their errors', () => {
  const f = parseServersDefinition(
    { servers: { a: { source: './a', attach: ['./x.wasm,phases=response:c', { file: './y.wasm', integrity: 'sha256:' + 'b'.repeat(64), config: 'k=v', phases: ['request'] }] } } },
    'f.yaml',
    '/d',
  );
  assert.deepEqual(f.servers[0]?.attach, [
    { module: './x.wasm', config: 'c', request: false, response: true, sensitiveHeaders: false, setCookies: false },
    { module: './y.wasm', integrity: 'sha256:' + 'b'.repeat(64), config: 'k=v', request: true, response: false, sensitiveHeaders: false, setCookies: false },
  ]);
  for (const [attach, msg] of [
    ['x', "f.yaml: server 'a': attach must be a list"],
    [[1], "f.yaml: server 'a': attach[0] must be an --attach value or a mapping with a file"],
    [['x.wasm,bad=1'], "f.yaml: server 'a': attach[0]: --attach x.wasm: unknown option 'bad=1' (headers=sensitive, cookies=set, phases=request|response|request+response, memory=<MiB>, timeout=<ms>, max-result=<bytes>, max-module=<bytes>)"],
    [[{ file: 'x.wasm', memory: 1 }], "f.yaml: server 'a': attach[0]: unknown key 'memory' (expected file, integrity, config, phases)"],
    [[{ file: '' }], "f.yaml: server 'a': attach[0]: file must be a non-empty string"],
    [[{ file: 'x.wasm', integrity: 'abc' }], "f.yaml: server 'a': attach[0]: integrity must be sha256: and 64 hex digits"],
    [[{ file: 'x.wasm', config: 1 }], "f.yaml: server 'a': attach[0]: config must be a string"],
    [[{ file: 'x.wasm', phases: [] }], "f.yaml: server 'a': attach[0]: phases must be a list of request and response"],
    [[{ file: 'x.wasm', phases: 'request' }], "f.yaml: server 'a': attach[0]: phases must be a list of request and response"],
  ] as const) {
    assert.throws(() => parseServersDefinition({ servers: { a: { source: 'x', attach } } }, 'f.yaml', '/d'), (e: unknown) => isSitefileError(e, 'E_DATA') && e.detail === msg, msg);
  }
});

test('serve -d --attach: the worker runs the attachment; the private record keeps its config, servers --json does not; restart keeps it', async () => {
  const h = await tmpDir();
  const dir = await site();
  const r = await runCli(h, ['serve', '-d', '--name', 'g', '--attach', 'examples/attachments/gate.wasm,timeout=20000:header=X-Key;keys=k1,k2', path.join(dir, 'site')]);
  assert.equal(r.code, 0, r.stderr);
  let [s] = await listed(h);
  assert.ok(s);
  assert.deepEqual(s.attach, [{ module: GATE, timeout: 20000 }]);
  assert.equal((await fetch(s.url)).status, 403);
  assert.equal(await (await fetch(s.url, { headers: { 'x-key': 'k2' } })).text(), '<h1>home</h1>');
  const record = path.join(h, 'servers', `${s.id}.json`);
  assert.deepEqual((JSON.parse(await fs.readFile(record, 'utf8')) as { attach: unknown }).attach, [{ module: GATE, config: 'header=X-Key;keys=k1,k2', timeout: 20000 }]);
  if (process.platform !== 'win32') assert.equal((await fs.stat(record)).mode & 0o777, 0o600);
  // The warning about the missing digest goes to the server's log.
  assert.match((await runCli(h, ['server', 'logs', 'g'])).stdout, /warning: attachment 'gate' has no digest/);
  assert.equal((await runCli(h, ['server', 'restart', 'g'])).code, 0);
  [s] = await listed(h);
  assert.ok(s);
  assert.equal((await fetch(s.url)).status, 403);
  assert.equal((await fetch(s.url, { headers: { 'x-key': 'k1' } })).status, 200);
});

test('serve -d --attach: a module that is refused is the error of serve -d, and no server is left', async () => {
  const h = await tmpDir();
  const dir = await site();
  const r = await runCli(h, ['serve', '-d', '--attach', path.join(dir, 'missing.wasm'), path.join(dir, 'site')]);
  assert.equal(r.code, 1);
  assert.equal(r.stderr, `error[E_SERVER]: error[E_NOT_FOUND]: attachment 'missing': '${path.join(dir, 'missing.wasm')}' does not exist\n`);
  assert.deepEqual(await listed(h), []);
  const m = await runCli(h, ['serve', '-d', '--attach-memory', '8', path.join(dir, 'site')]);
  assert.deepEqual([m.code, m.stderr.split('\n')[0]], [2, 'error: --attach-memory needs --attach']);
});

test('up: attach paths are relative to the file; a changed attachment replaces the server; --export compose refuses them', async () => {
  const h = await tmpDir();
  const dir = await site();
  await fs.copyFile(GATE, path.join(dir, 'gate.wasm'));
  const yaml = (keys: string): string => `servers:\n  web:\n    source: ./site\n    attach:\n      - file: ./gate.wasm\n        config: "header=x-key;keys=${keys}"\n`;
  await fs.writeFile(path.join(dir, 'sitefile.servers.yaml'), yaml('a1'));
  let r = await runCli(h, ['up'], dir);
  assert.equal(r.code, 0, r.stderr);
  let [s] = await listed(h);
  assert.ok(s);
  assert.deepEqual(s.attach, [{ module: path.join(dir, 'gate.wasm') }]);
  assert.equal((await fetch(s.url)).status, 403);
  assert.equal((await fetch(s.url, { headers: { 'x-key': 'a1' } })).status, 200);
  r = await runCli(h, ['up'], dir);
  assert.match(r.stdout, /^web \([0-9a-f]{12}\) is up to date at /);
  await fs.writeFile(path.join(dir, 'sitefile.servers.yaml'), yaml('b2'));
  r = await runCli(h, ['up'], dir);
  assert.match(r.stdout, /^Recreated web /);
  [s] = await listed(h);
  assert.ok(s);
  assert.equal((await fetch(s.url, { headers: { 'x-key': 'a1' } })).status, 403);
  assert.equal((await fetch(s.url, { headers: { 'x-key': 'b2' } })).status, 200);
  r = await runCli(h, ['up', '--export', 'compose'], dir);
  assert.deepEqual([r.code, r.stderr.split('\n')[0]], [2, "error: --export compose: server 'web' has attachments, which a Compose file cannot carry"]);
  assert.equal((await runCli(h, ['down'], dir)).code, 0);
});
