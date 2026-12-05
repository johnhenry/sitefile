// The `runtime` field of a server record (johnhenry/sitefile#373): sitefile's own worker writes `site`, a record
// without the field reads as `site`, and a record of any other runtime is listed and never acted on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { ServerRegistry } from '../src/servers.js';
import { Store } from '../src/store.js';
import { makeSite, runCli, tmpDir } from './helpers/cli.js';

const FOREIGN = 'aaaaaaaaaaaa';

async function writeRecord(home: string, id: string, record: unknown): Promise<string> {
  await fs.mkdir(path.join(home, 'servers'), { recursive: true });
  const text = JSON.stringify(record, null, 2) + '\n';
  await fs.writeFile(path.join(home, 'servers', `${id}.json`), text);
  return text;
}

test('a new record says runtime "site", and a record without the field still lists, stops and is removed', { timeout: 60000 }, async () => {
  const home = await tmpDir();
  const ctx = await makeSite();
  let r = await runCli(home, ['serve', '-d', '--name', 'web', path.join(ctx, 'public')]);
  assert.equal(r.code, 0, r.stderr);
  const id = /Started web \(([0-9a-f]{12})\)/.exec(r.stdout)![1]!;
  const file = path.join(home, 'servers', `${id}.json`);
  const state = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>;
  assert.equal(state.runtime, 'site');
  assert.deepEqual(Object.keys(state).slice(0, 3), ['id', 'name', 'runtime']);
  let listed = JSON.parse((await runCli(home, ['servers', '--json'])).stdout) as Array<Record<string, unknown>>;
  assert.equal(listed[0]!.runtime, 'site');
  assert.equal(listed[0]!.status, 'running');

  // What an older sitefile wrote: the same record without the field.
  const { runtime: _dropped, ...old } = state;
  await fs.writeFile(file, JSON.stringify(old, null, 2) + '\n');
  listed = JSON.parse((await runCli(home, ['servers', '--json'])).stdout) as Array<Record<string, unknown>>;
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.runtime, 'site');
  assert.equal(listed[0]!.status, 'running');
  assert.deepEqual(Object.keys(listed[0]!).slice(0, 3), ['id', 'name', 'runtime'], 'the same place as in a new record');
  assert.match((await runCli(home, ['servers'])).stdout, /web\s+\S+\s+http:\S+\s+running/);
  r = await runCli(home, ['server', 'stop', 'web']);
  assert.equal(r.code, 0, r.stderr);
  assert.match((await runCli(home, ['servers', '-a'])).stdout, /web\s+\S+\s+-\s+exited/);
  r = await runCli(home, ['server', 'restart', 'web']);
  assert.equal(r.code, 0, r.stderr);
  r = await runCli(home, ['server', 'rm', '-f', 'web']);
  assert.equal(r.code, 0, r.stderr);
  await assert.rejects(fs.stat(file));
});

test('a record of another runtime is listed and never stopped, restarted or removed', { timeout: 60000 }, async () => {
  const home = await tmpDir();
  const ctx = await makeSite();
  // A live process the record claims: no command may signal it.
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    const log = path.join(home, 'servers', `${FOREIGN}.log`);
    const text = await writeRecord(home, FOREIGN, { id: FOREIGN, name: 'api', runtime: 'worker', image: './api', pid: child.pid, host: '127.0.0.1', port: 1, ready: true, logFile: log, started: '2026-01-01T00:00:00.000Z' });
    await fs.writeFile(log, 'a line of its log\n');
    const file = path.join(home, 'servers', `${FOREIGN}.json`);

    for (const args of [['servers'], ['servers', '-a'], ['server', 'ls']]) {
      const r = await runCli(home, args);
      assert.equal(r.stdout, `NAME  SITE   URL  STATUS                      ID\napi   ./api  -    unmanaged (runtime worker)  ${FOREIGN}\n`, args.join(' '));
    }
    assert.deepEqual(JSON.parse((await runCli(home, ['servers', '--json'])).stdout), [{ id: FOREIGN, name: 'api', runtime: 'worker', status: 'unmanaged', site: './api' }]);

    const refusal = `error[E_SERVER]: api (${FOREIGN}) is run by the runtime 'worker', which sitefile does not manage; it was left as it is\n`;
    for (const args of [
      ['server', 'stop', 'api'],
      ['server', 'stop', FOREIGN],
      ['server', 'stop', 'aaa'],
      ['server', 'restart', 'api'],
      ['server', 'rm', 'api'],
      ['server', 'rm', '-f', 'api'],
      ['server', 'logs', 'api'],
    ]) {
      const r = await runCli(home, args);
      assert.equal(r.code, 1, args.join(' '));
      assert.equal(r.stderr, refusal, args.join(' '));
      assert.equal(r.stdout, '');
    }
    assert.equal(await fs.readFile(file, 'utf8'), text, 'the record is byte for byte what the other runtime wrote');
    assert.equal(await fs.readFile(log, 'utf8'), 'a line of its log\n');
    assert.equal(child.exitCode, null, 'its process was not signalled');
    assert.equal(child.signalCode, null);

    // Its name is taken: sitefile starts no server under it, from the command line or a servers file.
    const taken = "a server named 'api' already exists, run by the runtime 'worker', which sitefile does not manage; choose another name";
    let r = await runCli(home, ['serve', '-d', '--name', 'api', path.join(ctx, 'public')]);
    assert.equal(r.code, 1);
    assert.equal(r.stderr, `error[E_SERVER]: ${taken}\n`);
    await fs.writeFile(path.join(ctx, 'sitefile.servers.yaml'), 'servers:\n  other:\n    source: ./public\n  api:\n    source: ./public\n');
    r = await runCli(home, ['up'], ctx);
    assert.equal(r.code, 1);
    assert.equal(r.stderr, `error[E_SERVER]: sitefile.servers.yaml: ${taken}\n`);
    assert.equal(r.stdout, '', 'nothing was started');
    r = await runCli(home, ['down'], ctx);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(await fs.readFile(file, 'utf8'), text);

    // A server of sitefile's own beside it: both are listed, and only its own is stopped and removed.
    r = await runCli(home, ['serve', '-d', '--name', 'web', path.join(ctx, 'public')]);
    assert.equal(r.code, 0, r.stderr);
    const both = JSON.parse((await runCli(home, ['servers', '--json'])).stdout) as Array<Record<string, unknown>>;
    assert.deepEqual(both.map((s) => [s.name, s.runtime, s.status]), [['web', 'site', 'running'], ['api', 'worker', 'unmanaged']]);
    r = await runCli(home, ['server', 'rm', '-f', 'web', 'api']);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, 'web\n');
    assert.equal(r.stderr, refusal);
    assert.equal(await fs.readFile(file, 'utf8'), text);
    assert.equal(child.exitCode, null);
  } finally {
    child.kill('SIGKILL');
  }
});

test('what is read of a record of another runtime is only a name, a runtime and what it serves, each checked', async () => {
  const home = await tmpDir();
  // No field sitefile's own records need; a runtime, name and image that are not what they should be.
  await writeRecord(home, 'bbbbbbbbbbbb', { runtime: 7, name: '../../etc', image: 'a\u001b[31mred', auth: [{ user: 'u', verifier: 'secret' }] });
  await writeRecord(home, 'cccccccccccc', { runtime: 'Bad Name\n', name: 'ok.name', image: 42 });
  await writeRecord(home, 'dddddddddddd', { runtime: '' });
  await writeRecord(home, 'eeeeeeeeeeee', ['runtime', 'x']);
  const reg = await ServerRegistry.open(await Store.open(home));
  assert.deepEqual(await reg.foreign(), [
    { id: 'bbbbbbbbbbbb', name: 'bbbbbbbbbbbb', runtime: 'unknown' },
    { id: 'cccccccccccc', name: 'ok.name', runtime: 'unknown' },
    { id: 'dddddddddddd', name: 'dddddddddddd', runtime: 'unknown' },
  ]);
  assert.deepEqual(await reg.all(), []);
  assert.equal(await reg.read('bbbbbbbbbbbb'), undefined);
  assert.equal(await reg.update('bbbbbbbbbbbb', { ready: false }), undefined, 'never rewritten');
  const out = (await runCli(home, ['servers', '--json'])).stdout;
  assert.doesNotMatch(out, /secret|verifier|\u001b/);
  assert.equal(JSON.parse(out).length, 3);
  await assert.rejects(reg.find('ok.name'), /is run by the runtime 'unknown'/);
  await assert.rejects(reg.find('eeeeeeeeeeee'), /no such server/);
});
