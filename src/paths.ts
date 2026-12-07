import { SitefileError, type SourceSpan } from './errors.js';
import { CASEFOLD_RUNS } from './casefold-data.js';
import { nfc } from './nfc.js';

const ASCII = /^[\x00-\x7f]*$/;

export { nfc };

function foldCodePoint(c: number): number {
  let lo = 0;
  let hi = CASEFOLD_RUNS.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [start, end, delta, step] = CASEFOLD_RUNS[mid]!;
    if (c < start) hi = mid - 1;
    else if (c > end) lo = mid + 1;
    else return (c - start) % step === 0 ? c + delta : c;
  }
  return c;
}

/**
 * Unicode simple case folding (CaseFolding.txt status C and S, one code
 * point to one code point; no full or Turkic mappings), applied code point
 * by code point. Two paths with the same fold differ only in case.
 * `rust/src/paths.rs` uses the same generated table.
 */
export function foldCase(s: string): string {
  if (ASCII.test(s)) return s.toLowerCase();
  let out = '';
  for (const ch of s) out += String.fromCodePoint(foldCodePoint(ch.codePointAt(0)!));
  return out;
}

export interface VirtualPath {
  /** Normalized absolute POSIX path inside the artifact, `/` for the root. */
  readonly path: string;
  /** The original ended with `/` (or was the root). */
  readonly trailingSlash: boolean;
}

/**
 * Normalize an artifact (virtual) path. Must be absolute; `.` and repeated
 * slashes collapse; any `..` segment is rejected outright; the result is NFC.
 */
export function normalizeVirtual(raw: string, span?: SourceSpan, what = 'path'): VirtualPath {
  raw = nfc(raw);
  if (raw.includes('\0')) throw new SitefileError('E_PATH', `${what} contains a NUL byte`, span);
  if (!raw.startsWith('/')) {
    throw new SitefileError('E_PATH', `${what} '${raw}' must be an absolute artifact path (start with '/')`, span);
  }
  const segments: string[] = [];
  for (const seg of raw.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') throw new SitefileError('E_PATH', `${what} '${raw}' must not contain '..'`, span);
    segments.push(seg);
  }
  const path = '/' + segments.join('/');
  return { path, trailingSlash: raw.endsWith('/') || path === '/' };
}

/**
 * Normalize a host path relative to the build context. Returns a relative
 * POSIX path (`''` for the context root). Rejects absolute paths and anything
 * that escapes the context with `..`. The result is NFC; LocalContext finds
 * the file whatever normalization its on-disk name uses.
 */
export function normalizeLocal(raw: string, span?: SourceSpan): { path: string; trailingSlash: boolean } {
  raw = nfc(raw);
  if (raw.includes('\0')) throw new SitefileError('E_PATH', 'path contains a NUL byte', span);
  if (raw.startsWith('/') || /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\')) {
    throw new SitefileError('E_PATH_ESCAPE', `local path '${raw}' must be relative to the build context`, span);
  }
  const norm = posixNormalize(raw === '' ? '.' : raw);
  if (norm === '..' || norm.startsWith('../')) {
    throw new SitefileError('E_PATH_ESCAPE', `local path '${raw}' escapes the build context`, span);
  }
  const path = norm === '.' || norm === './' ? '' : norm.replace(/\/+$/, '');
  return { path, trailingSlash: raw.endsWith('/') };
}

export function joinVirtual(dir: string, name: string): string {
  name = nfc(name);
  return dir === '/' ? `/${name}` : `${dir}/${name}`;
}

export function basenameVirtual(p: string): string {
  return posixBasename(p);
}

/**
 * `path.posix.normalize` without `node:path` (the build core loads in a browser): `.` segments and repeated slashes
 * go, `..` removes the segment before it (above the root of an absolute path it is dropped, at the start of a
 * relative one it stays), a trailing slash stays, and an empty result is `.` (`./` with a trailing slash) or `/`.
 * test/paths.test.ts compares it with Node's on a corpus.
 */
export function posixNormalize(p: string): string {
  if (p === '') return '.';
  const absolute = p.startsWith('/');
  const trailing = p.endsWith('/');
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
      else if (!absolute) out.push('..');
      continue;
    }
    out.push(seg);
  }
  let joined = out.join('/');
  if (joined === '' && !absolute) joined = '.';
  if (joined !== '' && trailing) joined += '/';
  return absolute ? '/' + joined : joined;
}

/** `path.posix.basename(p)` without `node:path`: the last segment, trailing slashes ignored (`''` for `/`). */
export function posixBasename(p: string): string {
  let end = p.length;
  while (end > 0 && p[end - 1] === '/') end--;
  if (end === 0) return '';
  return p.slice(p.lastIndexOf('/', end - 1) + 1, end);
}
