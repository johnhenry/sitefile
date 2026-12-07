// Server identity proofs (src/identity.ts, rust/src/identity.rs): `x-sitefile-challenge` answered by the
// listener with a proof bound to the connection, `$SITEFILE_SERVER_KEY` given to detached workers, and site
// files that can't claim the identity headers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs, readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { identityProof, isChallenge, parseServerKey, serverKeyHex, setServerIdentityKey, serverIdentityKey } from '../src/identity.js';
import { closeServer, createSiteServer, listen } from '../src/server.js';
import { parseHeaders } from '../src/serve-rules.js';
import { Tree, makeFile } from '../src/tree.js';
import { repoRoot, runCli, tmpDir } from './helpers/cli.js';

/** The vector both implementations check. */
const VECTOR = JSON.parse(readFileSync(path.join(repoRoot, 'test', 'fixtures', 'identity-proof.json'), 'utf8')) as { key: string; serverId: string; challenge: string; serverPort: number; clientPort: number; proof: string };

/** Write `raw` on one connection and read until the server closes it; also the client's own port. */
function exchange(port: number, raw: string): Promise<{ text: string; clientPort: number }> {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1');
    const chunks: Buffer[] = [];
    let clientPort = 0;
    s.on('connect', () => {
      clientPort = s.localPort ?? 0;
      s.write(raw);
    });
    s.on('data', (c: Buffer) => chunks.push(c));
    s.on('end', () => resolve({ text: Buffer.concat(chunks).toString('latin1'), clientPort }));
    s.on('error', reject);
  });
}

test('the proof matches the shared vector; challenges and keys are checked', () => {
  const key = parseServerKey(VECTOR.key)!;
  assert.equal(serverKeyHex(key), VECTOR.key);
  assert.equal(identityProof(key, VECTOR.serverId, VECTOR.challenge, VECTOR.serverPort, VECTOR.clientPort), VECTOR.proof);
  assert.ok(isChallenge('ab'.repeat(16)) && isChallenge('0f'.repeat(64)));
  for (const bad of ['ab'.repeat(15), 'ab'.repeat(65), `${'ab'.repeat(16)}a`, 'AB'.repeat(16), 'zz'.repeat(16), undefined]) assert.ok(!isChallenge(bad), String(bad));
  assert.ok(parseServerKey('Ab'.repeat(32)));
  assert.equal(parseServerKey('ab'.repeat(31)), undefined);
  assert.equal(parseServerKey('g0'.repeat(32)), undefined);
  setServerIdentityKey(key);
  assert.deepEqual(serverIdentityKey(), key);
  setServerIdentityKey(undefined);
  assert.throws(() => setServerIdentityKey(new Uint8Array(3)), RangeError);
});

test('a challenge is answered on the connection it comes on, unlogged; without a key it is just a header', async () => {
  const site = Tree.fromFiles([['/index.html', makeFile(new TextEncoder().encode('home'), 't', 0o644)]]);
  const key = new Uint8Array(32).fill(7);
  const lines: string[] = [];
  const server = createSiteServer(site, { serverId: 'abcdef012345', identityKey: key, log: (l) => lines.push(l) });
  const { port } = await listen(server, '127.0.0.1', 0);
  const challenge = '0a'.repeat(16);
  try {
    const r = await exchange(port, `HEAD / HTTP/1.1\r\nhost: x\r\nx-sitefile-challenge: ${challenge}\r\n\r\nGET / HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n`);
    const want = identityProof(key, 'abcdef012345', challenge, port, r.clientPort);
    assert.match(r.text, /^HTTP\/1\.1 204 No Content\r\n/);
    assert.ok(r.text.toLowerCase().includes(`x-sitefile-proof: ${want}\r\n`), r.text);
    assert.match(r.text, /HTTP\/1\.1 200 OK[\s\S]*home$/);
    // A proof asked for on another connection is another connection's.
    assert.notEqual(want, identityProof(key, 'abcdef012345', challenge, port, r.clientPort + 1));
    await new Promise((res) => setTimeout(res, 50));
    assert.equal(lines.length, 1, lines.join('\n'));
    const bad = await exchange(port, 'HEAD / HTTP/1.1\r\nhost: x\r\nx-sitefile-challenge: nothex\r\nconnection: close\r\n\r\n');
    assert.match(bad.text, /^HTTP\/1\.1 200 OK/);
    assert.ok(!bad.text.toLowerCase().includes('x-sitefile-proof'));
  } finally {
    await closeServer(server);
  }
  const plain = createSiteServer(site, { serverId: 'abcdef012345' });
  const p2 = (await listen(plain, '127.0.0.1', 0)).port;
  try {
    const r = await exchange(p2, `HEAD / HTTP/1.1\r\nhost: x\r\nx-sitefile-challenge: ${challenge}\r\nconnection: close\r\n\r\n`);
    assert.match(r.text, /^HTTP\/1\.1 200 OK/);
    assert.ok(!r.text.toLowerCase().includes('x-sitefile-proof'));
  } finally {
    await closeServer(plain);
  }
});

test('_headers cannot claim to be another server or forge a proof', () => {
  const { rules, ignored } = parseHeaders('/*\n  X-Sitefile-Server: abcdef012345\n  x-sitefile-proof: 00\n  x-other: ok\n');
  assert.deepEqual(rules, [{ pattern: '/*', headers: [['x-other', 'ok']] }]);
  assert.deepEqual(ignored.map((i) => i.reason), ['the server sets this header itself', 'the server sets this header itself']);
});

test('serve -d: the worker gets $SITEFILE_SERVER_KEY from the starting process, not from its record', async () => {
  const h = await tmpDir();
  const dir = await tmpDir('sitefile-identity-');
  await fs.mkdir(path.join(dir, 'site'));
  await fs.writeFile(path.join(dir, 'site', 'index.html'), 'home');
  const hex = 'cd'.repeat(32);
  const r = await runCli(h, ['serve', '-d', '--name', 'k', path.join(dir, 'site')], repoRoot, { SITEFILE_SERVER_KEY: hex });
  assert.equal(r.code, 0, r.stderr);
  const [s] = JSON.parse((await runCli(h, ['servers', '-a', '--json'])).stdout) as Array<{ id: string; url: string }>;
  assert.ok(s);
  const port = Number(new URL(s.url).port);
  const challenge = '1b'.repeat(20);
  const a = await exchange(port, `HEAD / HTTP/1.1\r\nhost: x\r\nx-sitefile-challenge: ${challenge}\r\nconnection: close\r\n\r\n`);
  assert.ok(a.text.toLowerCase().includes(`x-sitefile-proof: ${identityProof(parseServerKey(hex)!, s.id, challenge, port, a.clientPort)}\r\n`), a.text);
  const record = await fs.readFile(path.join(h, 'servers', `${s.id}.json`), 'utf8');
  assert.ok(!record.includes(hex), 'the key is not in the record');
  assert.ok(!(await runCli(h, ['servers', '-a', '--json'])).stdout.includes(hex));
});
