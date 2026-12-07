import { sha256Bytes, toHex } from './hash.js';

/** `sha256:<hex>` digest of bytes or a string. */
export function sha256(data: Uint8Array | string): string {
  return 'sha256:' + toHex(sha256Bytes(data));
}

export const INTEGRITY_RE = /^sha256:[0-9a-f]{64}$/;
