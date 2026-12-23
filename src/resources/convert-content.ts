// The converters from bytes to a resource that need no `node:` module, so the build core (`../build-core.ts`) runs
// them as the CLI does. `AS tree` on an archive file and `AS wbn` are not here: their readers need `node:zlib` or
// `Buffer` (`./convert.ts`).
import { SitefileError, type SourceSpan } from '../errors.js';
import { sha256 } from '../digest.js';
import { markdownDocument } from './documents.js';
import { parseYaml } from '../yaml.js';
import { parseCsvRecords } from '../csv.js';
import type { Provenance, Resource } from './resource.js';

export interface BytesInfo {
  readonly uri: string;
  readonly resolvedUrl?: string;
  readonly basename: string;
  readonly mode?: number;
}

function decodeUtf8(bytes: Uint8Array, uri: string, span?: SourceSpan): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (e) {
    throw new SitefileError('E_ENCODING', `${uri} is not valid UTF-8`, span, { cause: e });
  }
}

export type ContentKind = 'file' | 'text' | 'json' | 'markdown' | 'yaml' | 'csv' | 'html';

export function provenanceOf(info: BytesInfo, digest: string): Provenance {
  return info.resolvedUrl === undefined ? { uri: info.uri, digest } : { uri: info.uri, resolvedUrl: info.resolvedUrl, digest };
}

/** `bytesToResource` of `./convert.ts` for every kind but `tree` and `wbn`. */
export function contentResource(
  bytes: Uint8Array,
  kind: ContentKind,
  info: BytesInfo,
  span?: SourceSpan,
): Resource {
  const provenance = provenanceOf(info, sha256(bytes));
  if (kind === 'markdown') {
    return { kind: 'value', format: 'markdown', value: markdownDocument(bytes, '/' + info.basename, info.uri, span), provenance };
  }
  if (kind === 'file') {
    const mode = (info.mode ?? 0o644) & 0o111 ? 0o755 : 0o644;
    return { kind: 'file', bytes, mode, basename: info.basename, provenance };
  }
  const text = decodeUtf8(bytes, info.uri, span);
  if (kind === 'text') return { kind: 'value', format: 'text', value: text, provenance };
  // A file-based html fragment: its template is parsed where a RENDER uses it.
  if (kind === 'html') return { kind: 'value', format: 'html', value: text, provenance };
  if (kind === 'yaml') return { kind: 'value', format: 'yaml', value: parseYaml(text, info.uri), provenance };
  if (kind === 'csv') return { kind: 'value', format: 'csv', value: parseCsvRecords(text, info.uri), provenance };
  let value: unknown;
  try {
    // TextDecoder already strips a leading BOM.
    value = JSON.parse(text);
  } catch (e) {
    throw new SitefileError('E_TYPE', `${info.uri} is not valid JSON: ${(e as Error).message}`, span, { cause: e });
  }
  return { kind: 'value', format: 'json', value, provenance };
}

/** Throw E_INTEGRITY unless sha256(bytes) equals `expected` (`sha256:<hex>`). */
export function verifyIntegrity(bytes: Uint8Array, expected: string, uri: string, span?: SourceSpan): void {
  const actual = sha256(bytes);
  if (actual !== expected.toLowerCase()) {
    throw new SitefileError(
      'E_INTEGRITY',
      `integrity mismatch for ${uri}: expected ${expected}, got ${actual}`,
      span,
    );
  }
}
