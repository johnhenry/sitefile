// Server identity proofs (src/identity.ts, rust/src/identity.rs): `x-sitefile-challenge` answered by the
// listener with a proof bound to the connection's two ends, the key given to detached workers on stdin (never
// in their environment), and site files that can't claim the identity headers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs, readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { canonicalAddress, identityProof, serverKeyFor, isChallenge, parseServerKey, serverKeyHex, setServerIdentityKey, serverIdentityKey } from '../src/identity.js';
import { closeServer, createSiteServer, listen } from '../src/server.js';
import { parseHeaders } from '../src/serve-rules.js';
import { Tree, makeFile } from '../src/tree.js';
import { repoRoot, runCli, tmpDir } from './helpers/cli.js';

/** The vector both implementations check. */
const VECTOR = JSON.parse(readFileSync(path.join(repoRoot, 'test', 'fixtures', 'identity-proof.json'), 'utf8')) as {
  key: string;
  serverId: string;
  serverKey: string;
  challenge: string;
  cases: Array<{ server: string; client: string; serverText: string; clientText: string; proof: string }>;
};

/** `1.2.3.4:5` or `[v6]:5` as canonical text. */
const canon = (a: string): string | undefined => {
  const i = a.lastIndexOf(':');
  return canonicalAddress(a.slice(0, i).replace(/^\[|\]$/g, ''), Number(a.slice(i + 1)));
};

/** Write `raw` on one connection and read until the server closes it; also the connection's two ends as the client sees them. */
function exchange(port: number, raw: string, host = '127.0.0.1'): Promise<{ text: string; server: string; client: string }> {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, host);
    const chunks: Buffer[] = [];
    let ends = { server: '', client: '' };
    s.on('connect', () => {
      ends = { server: canonicalAddress(s.remoteAddress!, s.remotePort!)!, client: canonicalAddress(s.localAddress!, s.localPort!)! };
      s.write(raw);
    });
    s.on('data', (c: Buffer) => chunks.push(c));
    s.on('end', () => resolve({ text: Buffer.concat(chunks).toString('latin1'), ...ends }));
    s.on('error', reject);
  });
}

test('the proof matches the shared vector; challenges and keys are checked', () => {
  const key = parseServerKey(VECTOR.key)!;
  assert.equal(serverKeyHex(key), VECTOR.key);
  assert.equal(serverKeyHex(serverKeyFor(key, VECTOR.serverId)), VECTOR.serverKey);
  for (const c of VECTOR.cases) {
    assert.equal(canon(c.server), c.serverText);
    assert.equal(canon(c.client), c.clientText);
    assert.equal(identityProof(key, VECTOR.serverId, VECTOR.challenge, c.serverText, c.clientText), c.proof, JSON.stringify(c));
  }
  assert.equal(canonicalAddress('not an ip', 1), undefined);
  assert.equal(canonicalAddress('fe80::1%en0', 2), 'fe80::1:2');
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
    const want = identityProof(key, 'abcdef012345', challenge, r.server, r.client);
    assert.match(r.text, /^HTTP\/1\.1 204 No Content\r\n/);
    assert.ok(r.text.toLowerCase().includes(`x-sitefile-proof: ${want}\r\n`), r.text);
    assert.match(r.text, /HTTP\/1\.1 200 OK[\s\S]*home$/);
    // A proof asked for on another connection is another connection's.
    const [cip, cport] = [r.client.slice(0, r.client.lastIndexOf(':')), Number(r.client.slice(r.client.lastIndexOf(':') + 1))];
    assert.notEqual(want, identityProof(key, 'abcdef012345', challenge, r.server, `${cip}:${cport + 1}`));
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

test('a relayed challenge from another address with the same ports proves nothing (version 2)', async (t) => {
  const site = Tree.fromFiles([['/index.html', makeFile(new TextEncoder().encode('home'), 't', 0o644)]]);
  const key = new Uint8Array(32).fill(9);
  const server = createSiteServer(site, { serverId: 'abcdef012345', identityKey: key });
  let port: number;
  try {
    port = (await listen(server, '::1', 0)).port;
  } catch {
    t.skip('no IPv6 loopback');
    return;
  }
  const challenge = '5c'.repeat(16);
  try {
    const r = await exchange(port, `HEAD / HTTP/1.1\r\nhost: x\r\nx-sitefile-challenge: ${challenge}\r\nconnection: close\r\n\r\n`, '::1');
    const got = /x-sitefile-proof: ([0-9a-f]+)/i.exec(r.text)?.[1];
    assert.equal(got, identityProof(key, 'abcdef012345', challenge, r.server, r.client));
    // What a client that dialled 127.0.0.1:<port> from 127.0.0.1:<the relay's port> checks.
    const relayPort = r.client.slice(r.client.lastIndexOf(':') + 1);
    assert.notEqual(got, identityProof(key, 'abcdef012345', challenge, `127.0.0.1:${port}`, `127.0.0.1:${relayPort}`));
  } finally {
    await closeServer(server);
  }
});

test('over the connection cap a challenge is answered and the connection closed, as in Rust', async () => {
  const site = Tree.fromFiles([['/index.html', makeFile(new TextEncoder().encode('home'), 't', 0o644)]]);
  const key = new Uint8Array(32).fill(3);
  const server = createSiteServer(site, { serverId: 'abcdef012345', identityKey: key, maxConnectionsPerIp: 1, limitLoopback: true });
  const { port } = await listen(server, '127.0.0.1', 0);
  const hold = net.connect(port, '127.0.0.1');
  await new Promise((res) => hold.on('connect', res));
  await new Promise((res) => setTimeout(res, 50));
  const challenge = '7e'.repeat(16);
  try {
    const r = await exchange(port, `HEAD / HTTP/1.1\r\nhost: x\r\nx-sitefile-challenge: ${challenge}\r\n\r\nGET / HTTP/1.1\r\nhost: x\r\n\r\n`);
    assert.match(r.text, /^HTTP\/1\.1 204 No Content\r\n/);
    assert.match(r.text.toLowerCase(), /\r\nconnection: close\r\n/);
    assert.ok(!r.text.includes('200 OK') && !r.text.includes('home'), r.text);
  } finally {
    hold.destroy();
    await closeServer(server);
  }
});

test('_headers cannot claim to be another server or forge a proof', () => {
  const { rules, ignored } = parseHeaders('/*\n  X-Sitefile-Server: abcdef012345\n  x-sitefile-proof: 00\n  x-other: ok\n');
  assert.deepEqual(rules, [{ pattern: '/*', headers: [['x-other', 'ok']] }]);
  assert.deepEqual(ignored.map((i) => i.reason), ['the server sets this header itself', 'the server sets this header itself']);
});

test('serve -d: the worker gets the key on stdin from the starting process, not in its environment or record', async () => {
  const h = await tmpDir();
  const dir = await tmpDir('sitefile-identity-');
  await fs.mkdir(path.join(dir, 'site'));
  await fs.writeFile(path.join(dir, 'site', 'index.html'), 'home');
  const hex = 'cd'.repeat(32);
  const r = await runCli(h, ['serve', '-d', '--name', 'k', path.join(dir, 'site')], repoRoot, { SITEFILE_SERVER_KEY: hex });
  assert.equal(r.code, 0, r.stderr);
  const [s] = JSON.parse((await runCli(h, ['servers', '-a', '--json'])).stdout) as Array<{ id: string; url: string; pid: number }>;
  assert.ok(s);
  const port = Number(new URL(s.url).port);
  const challenge = '1b'.repeat(20);
  const a = await exchange(port, `HEAD / HTTP/1.1\r\nhost: x\r\nx-sitefile-challenge: ${challenge}\r\nconnection: close\r\n\r\n`);
  assert.ok(a.text.toLowerCase().includes(`x-sitefile-proof: ${identityProof(serverKeyFor(parseServerKey(hex)!, s.id), s.id, challenge, a.server, a.client)}\r\n`), a.text);
  // Not in the worker's environment, which the user's other processes can read.
  const environ = await fs.readFile(`/proc/${s.pid}/environ`, 'latin1').catch(() => execFileSync('ps', ['eww', '-o', 'command=', '-p', String(s.pid)], { encoding: 'latin1' }));
  assert.match(environ, /SITEFILE_HOME=/);
  assert.ok(!environ.includes(hex), "the key is in the worker's environment");
  const record = await fs.readFile(path.join(h, 'servers', `${s.id}.json`), 'utf8');
  assert.ok(!record.includes(hex), 'the key is not in the record');
  assert.ok(!(await runCli(h, ['servers', '-a', '--json'])).stdout.includes(hex));
});
