// The `serve` side of dictionary-compressed deltas (see src/dictionary.ts for how they are made).
// Pure: no `node:` import, so the site handler can use it anywhere.

/** The bytes of an RFC 8941 byte sequence (`:base64:`), or undefined. */
function sfBinary(v: string | undefined): Uint8Array | undefined {
  const m = v === undefined ? null : /^\s*:([A-Za-z0-9+/]*={0,2}):\s*$/.exec(v);
  if (!m) return undefined;
  try {
    return Uint8Array.from(atob(m[1] as string), (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
}

/** True when `Accept-Encoding` lists `dcz` with a non-zero quality. */
export function acceptsDcz(acceptEncoding: string | undefined): boolean {
  if (acceptEncoding === undefined) return false;
  return acceptEncoding.split(',').some((part) => {
    const [token, ...params] = part.split(';').map((s) => s.trim());
    if (token?.toLowerCase() !== 'dcz') return false;
    const q = params.find((p) => /^q=/i.test(p));
    return q === undefined || Number(q.slice(2)) > 0;
  });
}

/**
 * The `dcz` response for `path`: the bytes of `<path>.dcz` when the request accepts `dcz` and its
 * `Available-Dictionary` is the hash the delta was made against; otherwise undefined.
 */
export function deltaFor(
  tree: { get(path: string): { readonly bytes: Uint8Array } | undefined },
  path: string,
  availableDictionary: string | undefined,
  acceptEncoding: string | undefined,
): Uint8Array | undefined {
  if (!acceptsDcz(acceptEncoding)) return undefined;
  const hash = sfBinary(availableDictionary);
  if (!hash || hash.byteLength !== 32) return undefined;
  const sidecar = tree.get(`${path}.dcz`);
  if (!sidecar || sidecar.bytes.byteLength < 40) return undefined;
  for (let i = 0; i < 32; i++) if (sidecar.bytes[8 + i] !== hash[i]) return undefined;
  return sidecar.bytes;
}
