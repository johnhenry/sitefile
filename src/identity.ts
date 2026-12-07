/**
 * Server identity proofs: a detached server proves to a client that holds its key that it is the server with
 * its ID, on the very connection the client will use next. Each worker's key is derived from the starting
 * process's key and its server ID ({@link serverKeyFor}), so a key that leaks out of one worker proves only that
 * server. Rust twin: `rust/src/identity.rs` (the protocol is
 * described there). The process that starts a worker has the key from its registry, else
 * {@link setServerIdentityKey}, else its own `$SITEFILE_SERVER_KEY` (64 hex digits), and writes it to the
 * worker's stdin, setting only `$SITEFILE_SERVER_KEY_FROM=stdin` in the worker's environment: an environment
 * stays readable by the user's other processes (`ps eww`, `/proc/<pid>/environ`) even after it is unset. The
 * worker reads it first thing ({@link takeServerKey}). It is never written to the server's record or printed.
 */
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import net from 'node:net';

/** The environment variable a starting process may hold its key in (never a worker's). */
export const SERVER_KEY_ENV = 'SITEFILE_SERVER_KEY';
/** The environment variable that tells a worker where its key is: `stdin`. */
export const SERVER_KEY_FROM_ENV = 'SITEFILE_SERVER_KEY_FROM';
/** The request header that asks for a proof. */
export const CHALLENGE_HEADER = 'x-sitefile-challenge';
/** The response header that carries it. */
export const PROOF_HEADER = 'x-sitefile-proof';

let processKey: Uint8Array | undefined;

/** Give every server worker this process starts from now on this key (`undefined`: stop, unless `$SITEFILE_SERVER_KEY` is set). */
export function setServerIdentityKey(key: Uint8Array | undefined): void {
  if (key !== undefined && key.byteLength !== 32) throw new RangeError('a server identity key is 32 bytes');
  processKey = key === undefined ? undefined : Uint8Array.from(key);
}

/** The key workers started by this process get: {@link setServerIdentityKey}, else `$SITEFILE_SERVER_KEY`. */
export function serverIdentityKey(): Uint8Array | undefined {
  return processKey ?? parseServerKey(process.env[SERVER_KEY_ENV] ?? '');
}

/** 64 hex digits (either case) as a key. */
export function parseServerKey(hex: string): Uint8Array | undefined {
  const t = hex.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(t)) return undefined;
  return Uint8Array.from(Buffer.from(t, 'hex'));
}

/** A key as the 64 lowercase hex digits `$SITEFILE_SERVER_KEY` carries. */
export function serverKeyHex(key: Uint8Array): string {
  return Buffer.from(key).toString('hex');
}

/**
 * The worker's key: read from stdin (to its end) when `$SITEFILE_SERVER_KEY_FROM` is `stdin`. Both variables are
 * removed from the environment, and a key in `$SITEFILE_SERVER_KEY` itself is never taken (it would be readable
 * from outside).
 */
export function takeServerKey(): Uint8Array | undefined {
  const from = process.env[SERVER_KEY_FROM_ENV];
  delete process.env[SERVER_KEY_FROM_ENV];
  delete process.env[SERVER_KEY_ENV];
  if (from !== 'stdin') return undefined;
  try {
    return parseServerKey(readFileSync(0, 'utf8').slice(0, 256));
  } catch {
    return undefined;
  }
}

/** The key the worker of server `id` gets from a starting process's key `master`: HMAC-SHA256(`master`, `sitefile-server-key/1\n<id>`). */
export function serverKeyFor(master: Uint8Array, id: string): Uint8Array {
  return Uint8Array.from(createHmac('sha256', master).update(`sitefile-server-key/1\n${id}`).digest());
}

/**
 * An address as a proof names it: the IP in its canonical text (an IPv4-mapped IPv6 address as IPv4, IPv6
 * compressed and lowercase as RFC 5952 writes it, no zone), a colon, the port. Undefined for what is not an IP.
 */
export function canonicalAddress(ip: string, port: number): string | undefined {
  let a = ip.replace(/%.*$/, '');
  const kind = net.isIP(a);
  if (kind === 0) return undefined;
  if (kind === 6) {
    const host = new URL(`http://[${a}]/`).hostname.slice(1, -1);
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (mapped) {
      const hi = parseInt(mapped[1]!, 16);
      const lo = parseInt(mapped[2]!, 16);
      a = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    } else a = host;
  }
  return `${a}:${port}`;
}

/** Whether `v` is a challenge: 32 to 128 lowercase hex digits, an even number of them. */
export function isChallenge(v: unknown): v is string {
  return typeof v === 'string' && v.length >= 32 && v.length <= 128 && v.length % 2 === 0 && /^[0-9a-f]+$/.test(v);
}

/** The proof for `challenge` on a connection from `client` to `server` (each {@link canonicalAddress}), as lowercase hex. */
export function identityProof(key: Uint8Array, serverId: string, challenge: string, server: string, client: string): string {
  return createHmac('sha256', key).update(`sitefile-identity/2\n${serverId}\n${challenge}\n${server}\n${client}`).digest('hex');
}
