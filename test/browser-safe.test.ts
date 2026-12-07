// The browser-safe stand-ins the build core (src/build-core.ts) uses for Node: the pure hashes (src/hash.ts), the
// UTF-8 helpers (src/utf8.ts) and the POSIX path functions (src/paths.ts) give exactly what node:crypto, Buffer and
// node:path give, so a build's bytes and digests do not depend on the host (johnhenry/sitefile#382).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { pure, sha256Bytes, sha384Bytes, toBase64, toHex } from '../src/hash.js';
import { compareUtf8, utf8Length } from '../src/utf8.js';
import { posixBasename, posixNormalize } from '../src/paths.js';

const node = (alg: string, b: Uint8Array): Uint8Array => new Uint8Array(createHash(alg).update(b).digest());

test('pure SHA-256, SHA-384 and SHA-512 equal node:crypto at every length around the block boundaries, and on a large input', () => {
  const inputs: Uint8Array[] = [];
  for (let n = 0; n <= 300; n++) inputs.push(new Uint8Array(randomBytes(n)));
  inputs.push(new Uint8Array(randomBytes(1 << 20)), new TextEncoder().encode('abc'), new Uint8Array(1000).fill(0xff));
  for (const b of inputs) {
    assert.deepEqual(pure.sha256(b), node('sha256', b), `sha256 of ${b.length} bytes`);
    assert.deepEqual(pure.sha384(b), node('sha384', b), `sha384 of ${b.length} bytes`);
    assert.deepEqual(pure.sha512(b), node('sha512', b), `sha512 of ${b.length} bytes`);
  }
  // the known answers (FIPS 180-4 examples)
  assert.equal(toHex(pure.sha256(new TextEncoder().encode('abc'))), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(toHex(pure.sha384(new TextEncoder().encode('abc'))), 'cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7');
  // the exported functions (Node's crypto here) take strings as UTF-8
  assert.deepEqual(sha256Bytes('é'), node('sha256', new TextEncoder().encode('é')));
  assert.deepEqual(sha384Bytes('é'), node('sha384', new TextEncoder().encode('é')));
});

test("toBase64 is Buffer's base64, toHex its hex", () => {
  for (let n = 0; n <= 70; n++) {
    const b = new Uint8Array(randomBytes(n));
    assert.equal(toBase64(b), Buffer.from(b).toString('base64'));
    assert.equal(toHex(b), Buffer.from(b).toString('hex'));
  }
});

test('compareUtf8 orders as Buffer.compare on the UTF-8 bytes; utf8Length is Buffer.byteLength', () => {
  const alphabet = ['a', 'B', '/', '.', 'é', 'ÿ', 'ࠀ', '퟿', '', '～', '�', '😀', '𝔸', '\u{10ffff}', '', ' '];
  const strings: string[] = [];
  for (let i = 0; i < 400; i++) {
    let s = '';
    const n = i % 5;
    for (let j = 0; j < n; j++) s += alphabet[(i * 7 + j * 13) % alphabet.length];
    strings.push(s);
  }
  for (const a of strings) {
    assert.equal(utf8Length(a), Buffer.byteLength(a, 'utf8'), JSON.stringify(a));
    for (const b of strings.slice(0, 60)) assert.equal(Math.sign(compareUtf8(a, b)), Math.sign(Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))), `${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
  }
  assert.equal(utf8Length('\ud800'), Buffer.byteLength('\ud800', 'utf8'), 'a lone surrogate is U+FFFD, three bytes');
});

test('compareUtf8 orders lone surrogates as the UTF-8 encoder writes them (U+FFFD), as Buffer.compare does', () => {
  const tricky = ['', 'a', '\ud800', '\udc00', '\udbff', '\udfff', '\ufffd', '\uffff', '\ue000', '\ud7ff', '\u{10000}', '\u{10ffff}', '\ud800a', 'a\ud800', '\ud800\ud800', '\udc00\ud800', '\ud83d\ude00', '\ude00\ud83d', '\ud800\u{10000}', '\ufffd\ufffd', '\uffff\ud800', 'x\udfffy', 'x\ufffdy', 'x\uffffy'];
  for (const a of tricky) {
    for (const b of tricky) {
      const want = Math.sign(Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
      assert.equal(Math.sign(compareUtf8(a, b)), want, `${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
    }
  }
  // the reported cases
  assert.equal(compareUtf8('\uffff', '\ud800'), 1);
  assert.equal(compareUtf8('\ud800', '\ufffd'), 0);
});

test('posixNormalize and posixBasename equal node:path on a corpus', () => {
  const corpus = [
    '', '.', './', '..', '../', '/', '//', '///a', 'a', 'a/', 'a//b', 'a/./b', 'a/../b', 'a/../../b', '../a/..', 'a/b/../../..',
    '/a/../..', '/../a', './a/./', 'a/b/c/../d/', '..a/b', 'a/..b', '.a/.b/', 'café/x', 'a\\b/../c', '/./', 'a/b/./..', '...', 'a/.../b',
  ];
  for (const p of corpus) {
    assert.equal(posixNormalize(p), posix.normalize(p), `normalize ${JSON.stringify(p)}`);
    assert.equal(posixBasename(p), posix.basename(p), `basename ${JSON.stringify(p)}`);
  }
});
