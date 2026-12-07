/**
 * Server identity proofs: a detached server proves to a client that holds its key that it is the server with
 * its ID, on the very connection the client will use next. Rust twin: `rust/src/identity.rs` (the protocol is
 * described there). The key reaches a worker as `$SITEFILE_SERVER_KEY` (64 hex digits) from the process that
 * starts it ({@link setServerIdentityKey}, else that process's own `$SITEFILE_SERVER_KEY`); the worker takes it
 * out of its environment first thing. It is never written to the server's record or printed.
 */
import { createHmac } from 'node:crypto';

/** The environment variable that carries the key to a worker. */
export const SERVER_KEY_ENV = 'SITEFILE_SERVER_KEY';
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

/** The worker's key: `$SITEFILE_SERVER_KEY`, removed from the environment so nothing the worker runs later inherits it. */
export function takeServerKeyFromEnv(): Uint8Array | undefined {
  const raw = process.env[SERVER_KEY_ENV];
  delete process.env[SERVER_KEY_ENV];
  return raw === undefined ? undefined : parseServerKey(raw);
}

/** Whether `v` is a challenge: 32 to 128 lowercase hex digits, an even number of them. */
export function isChallenge(v: unknown): v is string {
  return typeof v === 'string' && v.length >= 32 && v.length <= 128 && v.length % 2 === 0 && /^[0-9a-f]+$/.test(v);
}

/** The proof for `challenge` on a connection from `clientPort` to `serverPort`, as lowercase hex. */
export function identityProof(key: Uint8Array, serverId: string, challenge: string, serverPort: number, clientPort: number): string {
  return createHmac('sha256', key).update(`sitefile-identity/1\n${serverId}\n${challenge}\n${serverPort}\n${clientPort}`).digest('hex');
}
