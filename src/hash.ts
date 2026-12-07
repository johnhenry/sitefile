// Hashing with no `node:` import, so the build core (`./build-core.ts`) loads in a browser. Where the host has Node's
// crypto (Node, Deno, Bun: `process.getBuiltinModule`, never an import, so a bundler sees nothing to resolve), it is
// used: it is faster. Anywhere else the pure implementations below run; they give the same bytes (test/browser-safe.test.ts
// compares them with node:crypto), so a build's digests do not depend on the host.
import { nodeBuiltin } from './builtins.js';
import { SitefileError } from './errors.js';

interface NodeHash {
  update(data: Uint8Array | string): NodeHash;
  digest(): Uint8Array;
}
type CreateHash = (algorithm: string) => NodeHash;

const nodeCreateHash: CreateHash | undefined = nodeBuiltin<{ createHash: CreateHash }>('node:crypto')?.createHash;
const enc = new TextEncoder();

/**
 * A host's hash function (the build core's `hash` option): the digest of `bytes`, synchronously, 32 bytes for sha256
 * and 48 for sha384. Every digest a build computes goes through it while it is in effect.
 */
export type HostHash = (algorithm: 'sha256' | 'sha384', bytes: Uint8Array) => Uint8Array;

const LENGTHS = { sha256: 32, sha384: 48 } as const;
let hostHash: HostHash | undefined;

/**
 * Who may hash while a host's hash is in effect. A build that puts one in effect holds the lock alone ({@link
 * withHostHash}); every other build in the package (the library `build()` and the build core without a `hash`)
 * holds it shared ({@link sharedHashing}), so neither runs while the other's digests would be wrong. Shared holders
 * never wait for a queued exclusive one, so a shared build may nest another (`buildToDirectory` calls `build`); an
 * exclusive holder waits until no shared one is left.
 */
class HashLock {
  private readers = 0;
  private writer = false;
  private waiters: Array<() => void> = [];

  async run<T>(alone: boolean, fn: () => Promise<T>): Promise<T> {
    while (this.writer || (alone && this.readers > 0)) await new Promise<void>((wake) => this.waiters.push(wake));
    if (alone) this.writer = true;
    else this.readers++;
    try {
      return await fn();
    } finally {
      if (alone) this.writer = false;
      else this.readers--;
      const woken = this.waiters;
      this.waiters = [];
      for (const wake of woken) wake();
    }
  }
}

const lock = new HashLock();

/** Run an asynchronous build with the built-in hashing: it waits while a build with a host's hash runs. */
export function sharedHashing<T>(fn: () => Promise<T>): Promise<T> {
  return lock.run(false, fn);
}

/**
 * Run an asynchronous build with `hash` in effect for all of it (each await included), alone: other builds wait,
 * and the built-in hashing is back when it settles, however it settles. Undefined `hash`: {@link sharedHashing}.
 */
export function withHostHash<T>(hash: HostHash | undefined, fn: () => Promise<T>): Promise<T> {
  if (hash === undefined) return sharedHashing(fn);
  return lock.run(true, async () => {
    const prev = hostHash;
    hostHash = hash;
    try {
      return await fn();
    } finally {
      hostHash = prev;
    }
  });
}

/**
 * `fn` with `hash` in effect (undefined: the built-in hashing), synchronously, restored after however it ends. Nothing
 * else runs while it does, so it needs no lock (the build core's `ociImage`).
 */
export function withHostHashSync<T>(hash: HostHash | undefined, fn: () => T): T {
  const prev = hostHash;
  hostHash = hash;
  try {
    return fn();
  } finally {
    hostHash = prev;
  }
}

function viaHost(hash: HostHash, algorithm: 'sha256' | 'sha384', data: Uint8Array | string): Uint8Array {
  const out = hash(algorithm, typeof data === 'string' ? enc.encode(data) : data);
  if (!(out instanceof Uint8Array) || out.byteLength !== LENGTHS[algorithm]) {
    throw new SitefileError('E_TYPE', `the host's hash function returned ${out instanceof Uint8Array ? `${out.byteLength} bytes` : 'no Uint8Array'} for ${algorithm}; it must return the ${LENGTHS[algorithm]}-byte digest`);
  }
  return out;
}

/** SHA-256 of bytes or a string (UTF-8). */
export function sha256Bytes(data: Uint8Array | string): Uint8Array {
  if (hostHash) return viaHost(hostHash, 'sha256', data);
  if (nodeCreateHash) return new Uint8Array(nodeCreateHash('sha256').update(data).digest());
  return pureSha256(typeof data === 'string' ? enc.encode(data) : data);
}

/** SHA-384 of bytes or a string (UTF-8). */
export function sha384Bytes(data: Uint8Array | string): Uint8Array {
  if (hostHash) return viaHost(hostHash, 'sha384', data);
  if (nodeCreateHash) return new Uint8Array(nodeCreateHash('sha384').update(data).digest());
  return pureSha512(typeof data === 'string' ? enc.encode(data) : data, true);
}

/** Lowercase hex of bytes. */
export function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += (b < 16 ? '0' : '') + b.toString(16);
  return out;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Standard base64 (with padding) of bytes, as Node's base64 encoding writes it. */
export function toBase64(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out += B64[n >>> 18]! + B64[(n >>> 12) & 63]! + B64[(n >>> 6) & 63]! + B64[n & 63]!;
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i]! << 16;
    out += B64[n >>> 18]! + B64[(n >>> 12) & 63]! + '==';
  } else if (rest === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out += B64[n >>> 18]! + B64[(n >>> 12) & 63]! + B64[(n >>> 6) & 63]! + '=';
  }
  return out;
}

// ---- SHA-256 (FIPS 180-4)

const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** The message with the padding of SHA-256 (`lengthBytes` 8) or SHA-512 (16): a whole number of `block`-byte blocks. */
function padded(data: Uint8Array, block: number, lengthBytes: number): Uint8Array {
  const total = Math.ceil((data.length + 1 + lengthBytes) / block) * block;
  const out = new Uint8Array(total);
  out.set(data);
  out[data.length] = 0x80;
  // The bit length, big-endian, in the last 8 bytes (the high bytes of a 16-byte field stay 0 below 2^53 bits).
  const bits = data.length * 8;
  const view = new DataView(out.buffer);
  view.setUint32(total - 8, Math.floor(bits / 2 ** 32));
  view.setUint32(total - 4, bits >>> 0);
  return out;
}

function pureSha256(data: Uint8Array): Uint8Array {
  const m = padded(data, 64, 8);
  const view = new DataView(m.buffer);
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  for (let off = 0; off < m.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15]!;
      const b = w[i - 2]!;
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0;
    }
    let a = h[0]!, b = h[1]!, c = h[2]!, d = h[3]!, e = h[4]!, f = h[5]!, g = h[6]!, hh = h[7]!;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + K256[i]! + w[i]!) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    h[0] = h[0]! + a; h[1] = h[1]! + b; h[2] = h[2]! + c; h[3] = h[3]! + d;
    h[4] = h[4]! + e; h[5] = h[5]! + f; h[6] = h[6]! + g; h[7] = h[7]! + hh;
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) ov.setUint32(i * 4, h[i]!);
  return out;
}

// ---- SHA-512 / SHA-384 (FIPS 180-4), on 32-bit halves

const K512 = [
  '428a2f98d728ae22', '7137449123ef65cd', 'b5c0fbcfec4d3b2f', 'e9b5dba58189dbbc', '3956c25bf348b538', '59f111f1b605d019', '923f82a4af194f9b', 'ab1c5ed5da6d8118',
  'd807aa98a3030242', '12835b0145706fbe', '243185be4ee4b28c', '550c7dc3d5ffb4e2', '72be5d74f27b896f', '80deb1fe3b1696b1', '9bdc06a725c71235', 'c19bf174cf692694',
  'e49b69c19ef14ad2', 'efbe4786384f25e3', '0fc19dc68b8cd5b5', '240ca1cc77ac9c65', '2de92c6f592b0275', '4a7484aa6ea6e483', '5cb0a9dcbd41fbd4', '76f988da831153b5',
  '983e5152ee66dfab', 'a831c66d2db43210', 'b00327c898fb213f', 'bf597fc7beef0ee4', 'c6e00bf33da88fc2', 'd5a79147930aa725', '06ca6351e003826f', '142929670a0e6e70',
  '27b70a8546d22ffc', '2e1b21385c26c926', '4d2c6dfc5ac42aed', '53380d139d95b3df', '650a73548baf63de', '766a0abb3c77b2a8', '81c2c92e47edaee6', '92722c851482353b',
  'a2bfe8a14cf10364', 'a81a664bbc423001', 'c24b8b70d0f89791', 'c76c51a30654be30', 'd192e819d6ef5218', 'd69906245565a910', 'f40e35855771202a', '106aa07032bbd1b8',
  '19a4c116b8d2d0c8', '1e376c085141ab53', '2748774cdf8eeb99', '34b0bcb5e19b48a8', '391c0cb3c5c95a63', '4ed8aa4ae3418acb', '5b9cca4f7763e373', '682e6ff3d6b2b8a3',
  '748f82ee5defb2fc', '78a5636f43172f60', '84c87814a1f0ab72', '8cc702081a6439ec', '90befffa23631e28', 'a4506cebde82bde9', 'bef9a3f7b2c67915', 'c67178f2e372532b',
  'ca273eceea26619c', 'd186b8c721c0c207', 'eada7dd6cde0eb1e', 'f57d4f7fee6ed178', '06f067aa72176fba', '0a637dc5a2c898a6', '113f9804bef90dae', '1b710b35131c471b',
  '28db77f523047d84', '32caab7b40c72493', '3c9ebe0a15c9bebc', '431d67c49c100d4c', '4cc5d4becb3e42b6', '597f299cfc657e2a', '5fcb6fab3ad6faec', '6c44198c4a475817',
];
const K512_HI = new Uint32Array(K512.map((k) => parseInt(k.slice(0, 8), 16)));
const K512_LO = new Uint32Array(K512.map((k) => parseInt(k.slice(8), 16)));
const IV512 = ['6a09e667f3bcc908', 'bb67ae8584caa73b', '3c6ef372fe94f82b', 'a54ff53a5f1d36f1', '510e527fade682d1', '9b05688c2b3e6c1f', '1f83d9abfb41bd6b', '5be0cd19137e2179'];
const IV384 = ['cbbb9d5dc1059ed8', '629a292a367cd507', '9159015a3070dd17', '152fecd8f70e5939', '67332667ffc00b31', '8eb44a8768581511', 'db0c2e0d64f98fa7', '47b5481dbefa4fa4'];

function pureSha512(data: Uint8Array, is384: boolean): Uint8Array {
  const m = padded(data, 128, 16);
  const view = new DataView(m.buffer);
  const iv = is384 ? IV384 : IV512;
  const hh = new Uint32Array(iv.map((k) => parseInt(k.slice(0, 8), 16)));
  const hl = new Uint32Array(iv.map((k) => parseInt(k.slice(8), 16)));
  const wh = new Uint32Array(80);
  const wl = new Uint32Array(80);
  // 64-bit rotate right of (hi, lo) by n (0 < n < 32): the high and the low half.
  const rh = (h: number, l: number, n: number): number => (h >>> n) | (l << (32 - n));
  const rl = (h: number, l: number, n: number): number => (l >>> n) | (h << (32 - n));
  for (let off = 0; off < m.length; off += 128) {
    for (let i = 0; i < 16; i++) {
      wh[i] = view.getUint32(off + i * 8);
      wl[i] = view.getUint32(off + i * 8 + 4);
    }
    for (let i = 16; i < 80; i++) {
      // s0 = rotr1 ^ rotr8 ^ shr7, s1 = rotr19 ^ rotr61 ^ shr6
      const ah = wh[i - 15]!, al = wl[i - 15]!;
      const s0h = rh(ah, al, 1) ^ rh(ah, al, 8) ^ (ah >>> 7);
      const s0l = rl(ah, al, 1) ^ rl(ah, al, 8) ^ ((al >>> 7) | (ah << 25));
      const bh = wh[i - 2]!, bl = wl[i - 2]!;
      const s1h = rh(bh, bl, 19) ^ rl(bh, bl, 29) ^ (bh >>> 6);
      const s1l = rl(bh, bl, 19) ^ rh(bh, bl, 29) ^ ((bl >>> 6) | (bh << 26));
      const lo = (wl[i - 16]! >>> 0) + (s0l >>> 0) + (wl[i - 7]! >>> 0) + (s1l >>> 0);
      wl[i] = lo;
      wh[i] = wh[i - 16]! + s0h + wh[i - 7]! + s1h + Math.floor(lo / 2 ** 32);
    }
    let ah = hh[0]!, al = hl[0]!, bh = hh[1]!, bl = hl[1]!, ch = hh[2]!, cl = hl[2]!, dh = hh[3]!, dl = hl[3]!;
    let eh = hh[4]!, el = hl[4]!, fh = hh[5]!, fl = hl[5]!, gh = hh[6]!, gl = hl[6]!, xh = hh[7]!, xl = hl[7]!;
    for (let i = 0; i < 80; i++) {
      // S1 = rotr14 ^ rotr18 ^ rotr41, S0 = rotr28 ^ rotr34 ^ rotr39 (rotr by n >= 32 swaps the halves)
      const S1h = rh(eh, el, 14) ^ rh(eh, el, 18) ^ rl(eh, el, 9);
      const S1l = rl(eh, el, 14) ^ rl(eh, el, 18) ^ rh(eh, el, 9);
      const chh = (eh & fh) ^ (~eh & gh);
      const chl = (el & fl) ^ (~el & gl);
      const t1l = (xl >>> 0) + (S1l >>> 0) + (chl >>> 0) + K512_LO[i]! + wl[i]!;
      const t1h = (xh + S1h + chh + K512_HI[i]! + wh[i]! + Math.floor(t1l / 2 ** 32)) >>> 0;
      const S0h = rh(ah, al, 28) ^ rl(ah, al, 2) ^ rl(ah, al, 7);
      const S0l = rl(ah, al, 28) ^ rh(ah, al, 2) ^ rh(ah, al, 7);
      const mjh = (ah & bh) ^ (ah & ch) ^ (bh & ch);
      const mjl = (al & bl) ^ (al & cl) ^ (bl & cl);
      const t2l = (S0l >>> 0) + (mjl >>> 0);
      const t2h = (S0h + mjh + Math.floor(t2l / 2 ** 32)) >>> 0;
      xh = gh; xl = gl;
      gh = fh; gl = fl;
      fh = eh; fl = el;
      const el2 = (dl >>> 0) + (t1l >>> 0);
      eh = (dh + t1h + Math.floor(el2 / 2 ** 32)) >>> 0;
      el = el2 >>> 0;
      dh = ch; dl = cl;
      ch = bh; cl = bl;
      bh = ah; bl = al;
      const al2 = (t1l >>> 0) + (t2l >>> 0);
      ah = (t1h + t2h + Math.floor(al2 / 2 ** 32)) >>> 0;
      al = al2 >>> 0;
    }
    const add = (i: number, h: number, l: number): void => {
      const lo = hl[i]! + (l >>> 0);
      hl[i] = lo;
      hh[i] = hh[i]! + h + Math.floor(lo / 2 ** 32);
    };
    add(0, ah, al); add(1, bh, bl); add(2, ch, cl); add(3, dh, dl);
    add(4, eh, el); add(5, fh, fl); add(6, gh, gl); add(7, xh, xl);
  }
  const words = is384 ? 6 : 8;
  const out = new Uint8Array(words * 8);
  const ov = new DataView(out.buffer);
  for (let i = 0; i < words; i++) {
    ov.setUint32(i * 8, hh[i]!);
    ov.setUint32(i * 8 + 4, hl[i]!);
  }
  return out;
}

/** The pure implementations, for the test that compares them with Node's crypto. Not a package entry point. */
export const pure = { sha256: pureSha256, sha384: (data: Uint8Array): Uint8Array => pureSha512(data, true), sha512: (data: Uint8Array): Uint8Array => pureSha512(data, false) };
