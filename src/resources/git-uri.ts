// Git URLs as a Sitefile writes them (`git+https://host/repo.git#ref:path`): parsed and checked with no `node:`
// import, so the planner (and the build core, `../build-core.ts`) can read them; fetching is `./git.ts`.
import { SitefileError, type SourceSpan } from '../errors.js';
import { nfc } from '../paths.js';
import { redactUrl } from './redact-url.js';

export const GIT_COMMIT_RE = /^[0-9a-f]{40}$/;

/** A parsed `git+https://…#ref:path` location. */
export interface GitLocation {
  /** The URI as written (after interpolation): the lockfile and vendor key. */
  readonly url: string;
  /** The repository URL (`https://host/repo.git`), without `git+` and the fragment. */
  readonly repo: string;
  /** The ref as written: a branch, a tag, `refs/…`, a 40-hex commit, or '' for the remote HEAD. */
  readonly ref: string;
  /** The path inside the repository ('' for its root), `/`-separated, no `.` or `..`. */
  readonly path: string;
  /** The commit, when `ref` is a full 40-hex commit id (a pin). */
  readonly commit?: string;
}

/** True for URIs with a `git+` scheme (`git+https:`, `git+http:`, `git+ssh:`, …). */
export function isGitUri(uri: string): boolean {
  return /^git\+[A-Za-z][A-Za-z0-9+.-]*:/i.test(uri);
}

function badRef(ref: string, span?: SourceSpan): SitefileError {
  return new SitefileError('E_VALIDATION', `invalid Git ref '${ref}' (see git check-ref-format)`, span);
}

/** Git's ref name rules (git check-ref-format), applied to the ref in a Git URL. */
export function checkRefName(ref: string, span?: SourceSpan): void {
  if (ref === '') return;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(ref) || ref.includes('..') || ref.includes('@{') || ref === '@') throw badRef(ref, span);
  if (ref.startsWith('/') || ref.endsWith('/') || ref.endsWith('.') || ref.startsWith('-') || ref.includes('//')) throw badRef(ref, span);
  for (const part of ref.split('/')) if (part.startsWith('.') || part.endsWith('.lock')) throw badRef(ref, span);
}

/**
 * Parse `git+https://host/repo[.git][#ref[:path]]` (`git+http:` too; plain http still needs
 * --allow-http when fetched). `scheme` errors are E_PROTOCOL, a bad ref E_VALIDATION, a path with
 * `..` E_PATH_ESCAPE.
 */
export function parseGitUri(uri: string, span?: SourceSpan): GitLocation {
  // Schemes are case-insensitive: GIT+HTTPS:// is git+https://.
  const m = /^git\+([A-Za-z][A-Za-z0-9+.-]*):/i.exec(uri);
  const scheme = m ? m[1]!.toLowerCase() : '';
  if (scheme !== 'https' && scheme !== 'http') {
    throw new SitefileError('E_PROTOCOL', `unsupported Git transport 'git+${scheme}:' (supported: git+https)`, span);
  }
  const hash = uri.indexOf('#');
  const repo = (hash === -1 ? uri : uri.slice(0, hash)).slice('git+'.length);
  const fragment = hash === -1 ? '' : uri.slice(hash + 1);
  let u: URL;
  try {
    u = new URL(repo);
  } catch (e) {
    throw new SitefileError('E_PROTOCOL', `invalid Git URL '${redactUrl(repo)}'`, span, { cause: e });
  }
  if (u.username !== '' || u.password !== '') {
    throw new SitefileError('E_PROTOCOL', `URL ${redactUrl(repo)} contains credentials; credentials in URLs are not allowed`, span);
  }
  if (u.search !== '') throw new SitefileError('E_PROTOCOL', `Git URL ${redactUrl(repo)} must not have a query string`, span);
  const colon = fragment.indexOf(':');
  const ref = colon === -1 ? fragment : fragment.slice(0, colon);
  const rawPath = colon === -1 ? '' : fragment.slice(colon + 1);
  checkRefName(ref, span);
  const path = gitPath(rawPath, span);
  const base = { url: uri, repo, ref, path };
  return GIT_COMMIT_RE.test(ref) ? { ...base, commit: ref } : base;
}

/** The path inside a repository: segments without `.`, empty segments or backslashes; `..` is E_PATH_ESCAPE. */
function gitPath(raw: string, span?: SourceSpan): string {
  const segs: string[] = [];
  for (const seg of raw.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') throw new SitefileError('E_PATH_ESCAPE', `path '${raw}' in a Git URL must not contain '..'`, span);
    if (seg.includes('\\') || seg.includes('\0')) throw new SitefileError('E_PATH', `invalid path '${raw}' in a Git URL`, span);
    segs.push(nfc(seg));
  }
  return segs.join('/');
}

/** The URL of a location with the ref replaced by the commit it resolved to (provenance). */
export function pinnedGitUrl(loc: GitLocation, commit: string): string {
  return `git+${loc.repo}#${commit}${loc.path === '' ? '' : ':' + loc.path}`;
}
