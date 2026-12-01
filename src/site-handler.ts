// The site handler: what `serve` answers for a request, with no listener and no `node:` import.
//
// `createSiteHandler(tree, options)` returns a `(Request) => Promise<Response>`. It applies the serve
// rules to an immutable tree: clean URLs, `/404.html`, `_redirects` and `_headers` (never served
// themselves), ETags and `304`, single byte ranges, precompressed `.br` / `.gz` sidecars, `.dcz`
// deltas, `--compress`, `--spa`, `--base`, `--rewrite-base`, host profiles, CORS and the
// cross-origin isolation headers, and `--proxy` routes. `src/server.ts` is the Node adapter around
// it: listener, Host allow-list, IP rules, basic auth, connection limits, throttling, the access
// log and the live-reload stream. The Rust port has the same split (`rust/src/server.rs`,
// `respond`). Documented in docs/CLI.md, "serve", under "The site handler".
//
// Nothing here may import a `node:` module, directly or through another module: the module graph
// is checked by test/site-handler.test.ts, which also drives the handler with plain `Request`s.
import { isSitefileError, SitefileError } from './errors.js';
import { gzip } from './deflate.js';
import { mimeTypeFor } from './mime-type.js';
import { encodePath, originForm, safeSegments } from './request-path.js';
import { deltaFor } from './serve-dictionary.js';
import { globMatch, headersFor, isRewriteStatus, matchRedirect, matchRule, parseHeaderRules, parseRedirectRules, substituteTarget, type RedirectRequest, type ServeRedirect } from './serve-rules.js';

export { originForm, safeSegments };

/** A file of a served tree: its bytes and `sha256:<hex>` digest (what an ETag is made of). */
export interface SiteFile {
  readonly bytes: Uint8Array;
  readonly digest: string;
}

/**
 * What the handler needs of a tree: exact-path lookups on normalized virtual paths (`/a/b.html`).
 * `Tree` (src/tree.ts) satisfies it; so can a map over browser storage. Paths are NFC, case-sensitive
 * and absolute; `isDirectory('/')` is true.
 */
export interface SiteTree {
  get(path: string): SiteFile | undefined;
  isFile(path: string): boolean;
  isDirectory(path: string): boolean;
  /** Every file, only read to list near misses on a development 404 (`devNotFound`). */
  entries(): Iterable<readonly [string, SiteFile]>;
}

/** Contents read on demand ({@link SiteHandlerOptions.content}). */
export interface SiteContent {
  read(path: string): Uint8Array | undefined;
  deflated?(path: string): { readonly deflate: Uint8Array; readonly crc: number; readonly size: number } | undefined;
}

/** What a proxied request got: the status, response headers (lowercase names, values in order) and body. */
export interface SiteProxyResponse {
  readonly status?: number;
  readonly headers?: ReadonlyArray<readonly [string, readonly string[]]>;
  readonly bytes: Uint8Array;
}

/**
 * Proxying (#172). The handler decides which requests are proxied (`routes`, and `_redirects` rules with
 * status 200 to an http(s) URL); `fetch` does the request, under whatever policy the host applies, and may
 * throw (a refusal or a failed fetch becomes a `502`). The Node adapter supplies one that enforces the
 * fetch policy (https only, public addresses only, an allow-list of hosts). Without `proxy` every proxy
 * rule is a `502`.
 */
export interface SiteProxy {
  /** `--proxy /prefix=https://host/path`: requests under `prefix` go to `target` + the rest of the path. */
  readonly routes?: ReadonlyArray<{ readonly prefix: string; readonly target: string }>;
  fetch(target: string, request: { readonly method: 'GET' | 'HEAD'; readonly headers: Readonly<Record<string, string>> }): Promise<SiteProxyResponse>;
}

/** Response headers a proxy does not pass on (RFC 9110 section 7.6.1), and the length it recomputes. */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length']);
/** Request headers passed to the upstream (no cookies or credentials: they belong to this server's origin). */
const PROXY_REQUEST_HEADERS = ['accept', 'accept-language', 'if-none-match', 'if-modified-since', 'range'];

/** Options of the site handler: everything that changes what a request is answered with. */
export interface SiteHandlerOptions {
  /**
   * Single-page apps: answer a page navigation ({@link isNavigation}) for a path nothing else answers
   * with the nearest app shell ({@link spaFallback}). Never for subresources (scripts, images, `fetch()`).
   */
  readonly spa?: boolean;
  /** Proxy rules (`_redirects` status 200 to a URL) and `--proxy` routes; without this every proxy rule is refused. */
  readonly proxy?: SiteProxy;
  /** `--spa-exclude`: request paths (`*` matches any characters) that never fall back. */
  readonly spaExclude?: readonly string[];
  /** `--spa-fallback`: the one file every fallback serves, instead of the nearest `200.html` or `index.html`. */
  readonly spaFallback?: string;
  /** Sent as `x-sitefile-server` so `servers` can tell its own servers from a reused port. */
  readonly serverId?: string;
  /**
   * Add {@link RELOAD_SCRIPT} to HTML navigations (`serve --watch`). The event stream and the client script
   * themselves are endpoints of the Node adapter, not of the handler. Never set otherwise, never in exports.
   */
  readonly injectReload?: boolean;
  /**
   * When the served files last changed (Unix seconds), read per request: sent as `Last-Modified` on
   * file responses, and `If-Modified-Since` (without `If-None-Match`) gives `304`. Unset: neither.
   */
  readonly lastModified?: () => number | undefined;
  /** Problems a person should know about (without the `warning: ` prefix), e.g. a CSP that blocks live reload. */
  readonly warn?: (message: string) => void;
  /** Lines for the operator (`error: ...`), e.g. a file whose contents could not be read. */
  readonly log?: (line: string) => void;
  /**
   * `--base /repo/`: serve the site under this path prefix (a GitHub Pages project site); `/`
   * redirects to it, `/repo` gets its slash, everything else is 404. Normalized by {@link normalizeBase}.
   */
  readonly base?: string | (() => string | undefined);
  /**
   * `--rewrite-base`: the production URL ({@link normalizeProductionUrl}) that HTML, CSS and XML
   * responses have replaced by the request's origin and `--base`, so absolute self-links stay local.
   */
  readonly rewriteBase?: string | (() => string | undefined);
  /** `--host-profile` / `--html-handling`: behave like a static host ({@link hostProfile}). Absent: sitefile's own rules. */
  readonly profile?: RoutingProfile;
  /** `--random-route`: {@link base} is a secret, so `/` is a plain `404` instead of a redirect into it. */
  readonly hideBase?: boolean;
  /** A 404 with no `404.html` to answer it lists near misses ({@link nearMisses}). Development servers only. */
  readonly devNotFound?: boolean;
  /** `--country`: what `_redirects` `Country=` conditions match (there is no geolocation locally). */
  readonly country?: string;
  /** `--cors`: `Access-Control-Allow-Origin: *` on every response (`_headers` still wins) and `OPTIONS` preflights answered with `204`. */
  readonly cors?: boolean;
  /**
   * `--isolate`: cross-origin isolation (SharedArrayBuffer, wasm threads) on every response:
   * `Cross-Origin-Opener-Policy: same-origin`, this `Cross-Origin-Embedder-Policy` and
   * `Cross-Origin-Resource-Policy: same-origin`. `_headers` still wins.
   */
  readonly isolate?: 'require-corp' | 'credentialless';
  /** `--max-age`, `--immutable`, `--max-age-html`: a production `Cache-Control` preview for files ({@link cacheControlFor}). */
  readonly cache?: CachePreview;
  /** `X-Robots-Tag: noindex` on every response. */
  readonly noindex?: boolean;
  /** `--compress`: gzip compressible files of at least 1024 bytes on the fly when no precompressed variant exists. */
  readonly compress?: boolean;
  /** `--mime`, `--mime-file`: content types by lowercase extension, checked before the built-in table. */
  readonly mime?: ReadonlyMap<string, string>;
  /**
   * Where file contents come from when the tree holds only digests (a zip served in place):
   * `read` returns a file's bytes (undefined: use the node's), `deflated` a deflated file's raw
   * deflate stream, sent as `content-encoding: gzip` to clients that accept it.
   */
  readonly content?: SiteContent;
}

/** A request as the handler takes it: what the serve rules read, with the target as received. */
export interface SiteRequest {
  /** `GET`, `HEAD` or `OPTIONS` (CORS) are answered; any other method gets `405`. */
  readonly method: string;
  /** The request target as received: `/path?query`, or an absolute-form `http://host/path?query`. */
  readonly target: string;
  readonly headers: Headers;
}

/** The answer to one request, with what an access log wants to know about it. */
export interface SiteReply {
  readonly response: Response;
  /** What answered, for the access log (` → /new (_redirects:3)`), when a rule did; else `''`. */
  readonly note: string;
  /** Body bytes the response carries (0 for HEAD, `304` and redirects). */
  readonly bytes: number;
}

/** Bodies of this many bytes or more are a stream of views of this size, not one buffer. */
const STREAM_FROM = 256 * 1024;
const CHUNK = 64 * 1024;

/** A response body for `bytes`: the bytes themselves, or (large) a stream of subarray views, never a copy of the whole. */
type ResponseBody = NonNullable<ConstructorParameters<typeof Response>[0]>;

function bodyOf(bytes: Uint8Array): ResponseBody {
  if (bytes.byteLength < STREAM_FROM) return bytes as unknown as ResponseBody;
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const end = Math.min(bytes.byteLength, at + CHUNK);
      controller.enqueue(bytes.subarray(at, end));
      at = end;
      if (at >= bytes.byteLength) controller.close();
    },
  });
}

const utf8 = new TextEncoder();

/** A byte string as a JavaScript string of code points 0-255 (every byte kept). */
function latin1(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.byteLength; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return s;
}

function fromLatin1(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

/** A gzip member around a raw deflate stream: fixed header (no name, mtime 0, OS unknown), CRC-32 and size. */
export function gzipMember(deflate: Uint8Array, crc: number, size: number): Uint8Array {
  const out = new Uint8Array(10 + deflate.byteLength + 8);
  out.set([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff]);
  out.set(deflate, 10);
  const view = new DataView(out.buffer);
  view.setUint32(10 + deflate.byteLength, crc >>> 0, true);
  view.setUint32(10 + deflate.byteLength + 4, size % 2 ** 32, true);
  return out;
}

/** `html` with {@link RELOAD_SCRIPT} inserted before the last `</body` (ASCII case-insensitive), else appended. */
export function injectReloadScript(html: Uint8Array): Uint8Array {
  const at = latin1(html).toLowerCase().lastIndexOf('</body');
  const script = utf8.encode(RELOAD_SCRIPT);
  return at === -1 ? concat(html, script) : concat(html.subarray(0, at), script, html.subarray(at));
}

/**
 * `body` with every `from` (a production URL) replaced by `to` (the local origin and base), where
 * the next byte cannot continue a host or path segment (a letter, digit, `.`, `-`, `_`, `~`, `:` or `%`),
 * so `https://example.com` does not match `https://example.com.evil` and `/blog` not `/blogroll`.
 */
export function rewriteBaseUrls(body: Uint8Array, from: string, to: string): Uint8Array {
  const text = latin1(body);
  let out = '';
  let i = 0;
  for (;;) {
    const at = text.indexOf(from, i);
    if (at === -1) break;
    const next = text[at + from.length];
    out += text.slice(i, at) + (next !== undefined && /[A-Za-z0-9._~:%-]/.test(next) ? from : to);
    i = at + from.length;
  }
  if (i === 0) return body;
  return fromLatin1(out + text.slice(i));
}

/** Order two strings by their UTF-8 bytes (what `sort` over files does in the Rust port). */
const utf8Order = (a: string, b: string): number => {
  const x = utf8.encode(a);
  const y = utf8.encode(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return (x[i] as number) - (y[i] as number);
  return x.length - y.length;
};

/** Whether an `accept-encoding` header accepts gzip (`gzip` or `x-gzip` with a non-zero q). */
export function acceptsGzip(header: string | undefined): boolean {
  if (header === undefined) return false;
  return header.split(',').some((part) => {
    const [name, ...params] = part.trim().split(';');
    if (name?.trim().toLowerCase() !== 'gzip' && name?.trim().toLowerCase() !== 'x-gzip') return false;
    const q = params.map((x) => x.trim()).find((x) => x.toLowerCase().startsWith('q='));
    return q === undefined || Number(q.slice(2)) > 0;
  });
}

/** Reserved for the live-reload event stream while `serve --watch` runs. */
export const RELOAD_PATH = '/__sitefile/reload';

/** Reserved for the live-reload client script ({@link RELOAD_CLIENT}) while `serve --watch` runs. */
export const RELOAD_SCRIPT_PATH = '/__sitefile/reload.js';

/** Added to navigated HTML (before the last `</body>`, else at the end) under `serve --watch`. */
export const RELOAD_SCRIPT = `<script src="${RELOAD_SCRIPT_PATH}"></script>`;

/**
 * Whether a request is a page navigation, which gets the reload script: `Sec-Fetch-Mode: navigate`
 * when the browser sends it, else `Sec-Fetch-Dest` document/iframe/frame, else an `Accept` naming
 * `text/html`. A `fetch()` of an HTML fragment is none of these and is served unchanged.
 */
export function isNavigation(headers: Readonly<Record<string, string | string[] | undefined>>): boolean {
  const one = (k: string): string | undefined => {
    const v = headers[k];
    return Array.isArray(v) ? v.join(', ') : v;
  };
  const mode = one('sec-fetch-mode');
  if (mode !== undefined) return mode.trim().toLowerCase() === 'navigate';
  const dest = one('sec-fetch-dest');
  if (dest !== undefined) return ['document', 'iframe', 'frame'].includes(dest.trim().toLowerCase());
  return (one('accept') ?? '').toLowerCase().includes('text/html');
}

/**
 * The directive of a `Content-Security-Policy` value that blocks live reload: `script-src` when
 * a same-origin script cannot run, `connect-src` when the event stream cannot connect, else
 * undefined. A comma separates policies, and each one is enforced. Only `'self'`, `*`, `http:` and
 * `https:` count as allowing the server's own origin (host sources are not matched), and
 * `'strict-dynamic'` makes `'self'` ignored for scripts.
 */
export function cspBlocksReload(value: string): 'script-src' | 'connect-src' | undefined {
  for (const policy of value.split(',')) {
    const directives = new Map<string, string[]>();
    for (const d of policy.split(';')) {
      const [name, ...sources] = d.trim().split(/[\t\n\f\r ]+/).filter((t) => t !== '');
      if (name !== undefined && !directives.has(name.toLowerCase())) directives.set(name.toLowerCase(), sources.map((t) => t.toLowerCase()));
    }
    const effective = (names: string[]): string[] | undefined => names.map((n) => directives.get(n)).find((v) => v !== undefined);
    const allows = (sources: string[] | undefined, script: boolean): boolean =>
      sources === undefined ||
      (!(script && sources.includes("'strict-dynamic'")) && sources.some((t) => t === "'self'" || t === '*' || t === 'http:' || t === 'https:'));
    if (!allows(effective(['script-src-elem', 'script-src', 'default-src']), true)) return 'script-src';
    if (!allows(effective(['connect-src', 'default-src']), false)) return 'connect-src';
  }
  return undefined;
}

export const NOT_FOUND_PAGE = '<!doctype html><meta charset="utf-8"><title>404 Not Found</title><h1>404 Not Found</h1>\n';

export const BAD_REQUEST_PAGE = '<!doctype html><meta charset="utf-8"><title>400 Bad Request</title><h1>400 Bad Request</h1>\n';

export const FORBIDDEN_PAGE = '<!doctype html><meta charset="utf-8"><title>403 Forbidden</title><h1>403 Forbidden</h1>\n';

export const UNAUTHORIZED_PAGE = '<!doctype html><meta charset="utf-8"><title>401 Unauthorized</title><h1>401 Unauthorized</h1>\n';

export const FORBIDDEN_HOST_PAGE =
  '<!doctype html><meta charset="utf-8"><title>403 Forbidden</title><h1>403 Forbidden</h1><p>This server answers requests for localhost and IP addresses only. To allow another host name, restart it with <code>--allowed-host &lt;name&gt;</code>.</p>\n';

export const ERROR_PAGE = '<!doctype html><meta charset="utf-8"><title>500 Internal Server Error</title><h1>500 Internal Server Error</h1>\n';

export const METHOD_PAGE = '<!doctype html><meta charset="utf-8"><title>405 Method Not Allowed</title><h1>405 Method Not Allowed</h1>\n';

/**
 * Whether an `Accept-Encoding` value accepts `coding`: listed (or `*`) with a q-value above 0, ASCII
 * case-insensitive; an explicit entry wins over `*`.
 */
export function acceptsEncoding(header: string | undefined, coding: string): boolean {
  if (header === undefined) return false;
  let star: boolean | undefined;
  for (const part of header.split(',')) {
    const [name, ...params] = part.split(';').map((x) => x.trim());
    const n = (name ?? '').replace(/[A-Z]/g, (c) => c.toLowerCase());
    let q = 1;
    for (const p of params) {
      const m = /^[qQ][ \t]*=[ \t]*([0-9.]+)$/.exec(p);
      if (m) q = Number(m[1]);
    }
    const ok = Number.isFinite(q) && q > 0;
    if (n === coding) return ok;
    if (n === '*') star = ok;
  }
  return star ?? false;
}

/** Media types worth compressing: `text/*`, JSON, XML, SVG, JavaScript, wasm and `+json`/`+xml` types. */
export function isCompressible(type: string): boolean {
  const t = (type.split(';')[0] ?? '').trim();
  return t.startsWith('text/') || t.endsWith('+json') || t.endsWith('+xml') || ['application/json', 'application/xml', 'application/javascript', 'application/wasm', 'image/svg+xml'].includes(t);
}

/** Production cache headers to preview instead of `no-cache` (`serve --max-age`). */
export interface CachePreview {
  /** Seconds for files other than HTML: `public, max-age=N`. */
  readonly maxAge?: number;
  /** Adds `immutable` to the non-HTML value (needs {@link maxAge}). */
  readonly immutable?: boolean;
  /** Seconds for HTML pages (absent: they keep `no-cache`, the common production practice). */
  readonly maxAgeHtml?: number;
}

/** The `Cache-Control` a file of media `type` gets under `cache`, or undefined to keep `no-cache`. */
export function cacheControlFor(type: string, cache: CachePreview | undefined): string | undefined {
  if (cache === undefined) return undefined;
  if (type.startsWith('text/html')) return cache.maxAgeHtml === undefined ? undefined : `public, max-age=${cache.maxAgeHtml}`;
  if (cache.maxAge === undefined) return undefined;
  return `public, max-age=${cache.maxAge}${cache.immutable ? ', immutable' : ''}`;
}

/**
 * The origin form of a request target: an absolute-form target (`http://host/path?q`, RFC 9112
 * section 3.2.2, sent by proxies and some clients) loses its scheme and authority (`/path?q`, or
 * `/` for an empty path); any other target is returned as it is. The authority is not checked.
 */
/** `Access-Control-Request-Headers` echoed in a preflight answer, when it is a plain list of header names. */
export function preflightHeaders(value: string | undefined): string | undefined {
  const v = value?.trim();
  return v !== undefined && v !== '' && /^[A-Za-z0-9 \t,!#$%&'*+\-.^_`|~]+$/.test(v) ? v : undefined;
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** An IMF-fixdate (`Sun, 06 Nov 1994 08:49:37 GMT`, RFC 9110 section 5.6.7) for Unix seconds. */
export function httpDate(secs: number): string {
  return new Date(secs * 1000).toUTCString();
}

/** Unix seconds of an IMF-fixdate, or undefined for anything else (the obsolete formats too). */
export function parseHttpDate(value: string): number | undefined {
  const m = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), ([0-9]{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([0-9]{4}) ([0-9]{2}):([0-9]{2}):([0-9]{2}) GMT$/.exec(value.trim());
  if (!m) return undefined;
  const [day, month, year, h, min, sec] = [Number(m[2]), MONTHS.indexOf(m[3]!), Number(m[4]), Number(m[5]), Number(m[6]), Number(m[7])];
  if (day < 1 || h > 23 || min > 59 || sec > 59) return undefined;
  const ms = Date.UTC(year, month, day, h, min, sec);
  const d = new Date(ms);
  if (d.getUTCDate() !== day || DAYS[d.getUTCDay()] !== m[1]) return undefined;
  return ms / 1000;
}

/** A `bytes=` value's number: digits only; more than 15 digits counts as larger than any file. */
function rangeNumber(s: string): number | undefined {
  if (!/^[0-9]+$/.test(s)) return undefined;
  return s.length > 15 ? Number.POSITIVE_INFINITY : Number(s);
}

/**
 * The byte range a `Range` header asks of a body of `size` bytes: `[start, end]` (inclusive),
 * `'unsatisfiable'` (416), or undefined when the header is absent, malformed, not in bytes, or
 * asks for several ranges (those are ignored: the whole body is sent, as RFC 9110 allows).
 */
export function byteRange(header: string | undefined, size: number): [number, number] | 'unsatisfiable' | undefined {
  if (header === undefined) return undefined;
  const v = header.trim();
  if (v.slice(0, 6).toLowerCase() !== 'bytes=') return undefined;
  const spec = v.slice(6).trim();
  if (spec.includes(',')) return undefined;
  const dash = spec.indexOf('-');
  if (dash === -1) return undefined;
  const first = spec.slice(0, dash).trim();
  const last = spec.slice(dash + 1).trim();
  if (first === '') {
    const n = rangeNumber(last);
    if (n === undefined) return undefined;
    if (n === 0 || size === 0) return 'unsatisfiable';
    return [Math.max(0, size - n), size - 1];
  }
  const start = rangeNumber(first);
  if (start === undefined) return undefined;
  const end = last === '' ? Number.POSITIVE_INFINITY : rangeNumber(last);
  if (end === undefined || end < start) return undefined;
  if (start >= size) return 'unsatisfiable';
  return [start, Math.min(end, size - 1)];
}

function etagMatches(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  if (header.trim() === '*') return true;
  return header.split(',').some((t) => t.trim().replace(/^W\//, '') === etag);
}

/**
 * The app shell a `--spa` navigation to a missing path gets: `fallback` when given (`--spa-fallback`),
 * else the `200.html` (Surge) or `index.html` of the request's directory or the closest parent that
 * has one, so `/admin/users/5` gets `/admin/index.html` before `/index.html`. Undefined when none exists.
 */
export function spaFallback(segs: readonly string[], trailingSlash: boolean, isFile: (p: string) => boolean, fallback?: string): string | undefined {
  if (fallback !== undefined) return isFile(fallback) ? fallback : undefined;
  const dirs = trailingSlash ? segs : segs.slice(0, -1);
  for (let n = dirs.length; n >= 0; n--) {
    const dir = `/${dirs.slice(0, n).map((d) => d + '/').join('')}`;
    for (const name of ['200.html', 'index.html']) if (isFile(dir + name)) return dir + name;
  }
  return undefined;
}

/** `--html-handling` (Cloudflare's names): `auto`, `force-slash`, `drop-slash` or `none`. */
export type HtmlHandling = 'auto' | 'force-slash' | 'drop-slash' | 'none';

export const HTML_HANDLINGS: readonly HtmlHandling[] = ['auto', 'force-slash', 'drop-slash', 'none'];

export const HOST_PROFILES = ['netlify', 'cloudflare', 'vercel', 'github-pages', 'firebase'] as const;

export type HostProfileName = (typeof HOST_PROFILES)[number];

/** How a server routes like a static host (`--host-profile`, `--html-handling`). */
export interface RoutingProfile {
  /** Canonical page URLs; undefined keeps sitefile's own rules (clean URLs plus both spellings). */
  readonly htmlHandling?: HtmlHandling;
  /** The status of a canonicalizing redirect. */
  readonly redirectStatus: number;
  /** Whether `/_redirects` and `/_headers` are read (and hidden). */
  readonly siteFiles: boolean;
  /** Which 404.html answers a miss: the nearest, only the root one, or (no 404.html) `/index.html` with 200. */
  readonly notFound: 'nearest' | 'root' | 'index';
  /** Sitefile's own rules only: `/about/` with only `about.html` redirects to `/about`, or is 404. */
  readonly slashHtml: 'redirect' | 'not-found';
}

/**
 * The routing of a host profile, with `--html-handling` replacing its HTML handling (the profile
 * undefined: sitefile's rules, a 307 for the canonical redirects as on Cloudflare).
 *
 * | profile | HTML handling | redirect | `_redirects`/`_headers` | 404 |
 * | netlify | auto | 301 | yes | nearest 404.html |
 * | cloudflare | auto | 307 | yes | nearest 404.html, else /index.html (200) |
 * | vercel | none | 308 | no | /404.html |
 * | github-pages | sitefile's, `/about/` 404 | 301 | no | /404.html |
 * | firebase | none | 301 | no | /404.html |
 */
export function hostProfile(name: HostProfileName | undefined, htmlHandling?: HtmlHandling): RoutingProfile {
  const base: RoutingProfile =
    name === 'netlify'
      ? { htmlHandling: 'auto', redirectStatus: 301, siteFiles: true, notFound: 'nearest', slashHtml: 'redirect' }
      : name === 'cloudflare'
        ? { htmlHandling: 'auto', redirectStatus: 307, siteFiles: true, notFound: 'index', slashHtml: 'redirect' }
        : name === 'vercel'
          ? { htmlHandling: 'none', redirectStatus: 308, siteFiles: false, notFound: 'root', slashHtml: 'redirect' }
          : name === 'github-pages'
            ? { redirectStatus: 301, siteFiles: false, notFound: 'root', slashHtml: 'not-found' }
            : name === 'firebase'
              ? { htmlHandling: 'none', redirectStatus: 301, siteFiles: false, notFound: 'root', slashHtml: 'redirect' }
              : { redirectStatus: 307, siteFiles: true, notFound: 'nearest', slashHtml: 'redirect' };
  return htmlHandling === undefined ? base : { ...base, htmlHandling };
}

/** The server's routing profile for the flags (undefined: sitefile's own rules). */
export function routingFor(o: { hostProfile?: HostProfileName | undefined; htmlHandling?: HtmlHandling | undefined }): RoutingProfile | undefined {
  return o.hostProfile === undefined && o.htmlHandling === undefined ? undefined : hostProfile(o.hostProfile, o.htmlHandling);
}

/** A near miss for a 404: a file (`path`) or a `_redirects` rule (`line`), and why. */
export interface NearMiss {
  readonly path?: string;
  readonly line?: number;
  readonly why: string;
}

/**
 * What a missing path almost matched (at most 20): files whose path differs only in ASCII letter case
 * from the path, `<path>.html` or `<path>/index.html` (which work on a case-insensitive disk but not on a
 * host), sorted by path; then `_redirects` rules whose source matches but whose query parameters or
 * conditions do not, in file order.
 */
export function nearMisses(tree: SiteTree, isFile: (p: string) => boolean, vpath: string, redirects: readonly ServeRedirect[], req: RedirectRequest): NearMiss[] {
  const lower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const wanted = new Set([vpath, `${vpath === '/' ? '' : vpath}.html`, `${vpath === '/' ? '' : vpath}/index.html`].map(lower));
  const out: NearMiss[] = [];
  const files = [...tree.entries()]
    .map(([p]) => p)
    .filter((p) => isFile(p) && wanted.has(lower(p)))
    .sort(utf8Order);
  for (const p of files) out.push({ path: p, why: 'the letter case differs (a case-insensitive disk finds it, a host does not)' });
  for (const r of redirects) {
    if (matchRedirect(r, vpath) !== undefined && matchRule(r, vpath, req) === undefined) {
      out.push({ line: r.line, why: `matches the path but not its ${r.query.length > 0 ? 'query parameters' : 'conditions'}${r.query.length > 0 && r.conditions.length > 0 ? ' or conditions' : ''}` });
    }
  }
  return out.slice(0, 20);
}

const escapeHtml = (s: string): string => s.replace(/[&<>"]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'));

/** The development 404 page listing near misses. */
export function nearMissPage(vpath: string, misses: readonly NearMiss[], mount = ''): string {
  let out = `<!doctype html><meta charset="utf-8"><title>404 Not Found</title><h1>404 Not Found</h1>\n<p>Nothing is served at <code>${escapeHtml(vpath)}</code>. Near misses:</p>\n<ul>\n`;
  for (const m of misses) {
    const what = m.path !== undefined ? `<a href="${escapeHtml(mount + encodePath(m.path))}">${escapeHtml(m.path)}</a>` : `<code>_redirects:${m.line}</code>`;
    out += `<li>${what}: ${escapeHtml(m.why)}</li>\n`;
  }
  return out + '</ul>\n';
}

/** A `Host` header safe to write into a page: a name, IPv4 or bracketed IPv6 address, and a port. */
const SAFE_HOST = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::[0-9]{1,5})?$/;

/** Types `--rewrite-base` rewrites: HTML, CSS and any XML (feeds, sitemaps, SVG). */
export function isRebasedType(type: string): boolean {
  return type.startsWith('text/html') || type.startsWith('text/css') || type.split(';', 1)[0]!.includes('xml');
}

/**
 * A production URL for `--rewrite-base`: `scheme://host[/path]` without a trailing slash, query or
 * fragment (`https://example.com/blog/` → `https://example.com/blog`), or undefined when it is not an
 * http(s) URL with a host.
 */
export function normalizeProductionUrl(raw: string): string | undefined {
  const m = /^(https?:\/\/[^/?#\s]+)(\/[^?#\s]*)?$/i.exec(raw.replace(/[?#].*$/, ''));
  if (!m) return undefined;
  return m[1]! + (m[2] ?? '').replace(/\/+$/, '');
}

/**
 * A `--base` value as `/a/b/` (segments percent-encoded like encodeURIComponent, NFC), `/` for none, or undefined when it is not a
 * safe absolute path. The path of a URL (`https://user.github.io/repo/`) is taken as well.
 */
export function normalizeBase(raw: string): string | undefined {
  const m = /^https?:\/\/[^/?#]*(\/[^?#]*)?/i.exec(raw);
  const p = m ? (m[1] ?? '/') : raw;
  const segs = safeSegments(p.startsWith('/') ? p : '/' + p);
  if (!segs) return undefined;
  return segs.length === 0 ? '/' : `/${segs.map(encodeURIComponent).join('/')}/`;
}


/** The headers every response of a handler with these options carries (before the response's own). */
export function siteBaseHeaders(options: Pick<SiteHandlerOptions, 'serverId' | 'cors' | 'noindex' | 'isolate'> = {}): Record<string, string> {
  const base: Record<string, string> = { 'x-content-type-options': 'nosniff', 'cache-control': 'no-cache' };
  if (options.serverId) base['x-sitefile-server'] = options.serverId;
  if (options.cors) base['access-control-allow-origin'] = '*';
  if (options.noindex) base['x-robots-tag'] = 'noindex';
  if (options.isolate !== undefined) {
    base['cross-origin-opener-policy'] = 'same-origin';
    base['cross-origin-embedder-policy'] = options.isolate;
    base['cross-origin-resource-policy'] = 'same-origin';
  }
  return base;
}

type HeaderValues = Record<string, string | number | readonly string[]>;

/**
 * The site handler for an immutable tree: a function from a request (method, target, headers) to a
 * {@link SiteReply}. GET and HEAD only (and `OPTIONS` with `cors`); nothing outside the tree is ever
 * reachable because lookups are exact map keys built from validated segments. Honours `/404.html`,
 * `/_redirects` and `/_headers` (which it never serves), answers `/about` with `/about.html` when
 * there is no such file or directory, and redirects `/about/` to `/about` when only `/about.html`
 * answers it. `site` may be a function: it is read per request (`serve --watch` swaps in each good rebuild).
 *
 * This is the low-level form the Node adapter uses, because it takes the request target exactly as
 * received (a `Request` URL is already normalized by the platform, so `/a/../b` never reaches a handler).
 * Use {@link createSiteHandler} anywhere a `Request` is what you have.
 */
export function createSiteResponder(site: SiteTree | (() => SiteTree), options: SiteHandlerOptions = {}): (request: SiteRequest) => Promise<SiteReply> {
  const current = typeof site === 'function' ? site : (): SiteTree => site;
  const base = siteBaseHeaders(options);
  // `_redirects` / `_headers` are parsed once per tree (a watched server gets a new tree per rebuild).
  let rulesTree: SiteTree | undefined;
  let rules: { redirects: ReturnType<typeof parseRedirectRules>; headers: ReturnType<typeof parseHeaderRules> } = { redirects: [], headers: [] };
  const rulesFor = (t: SiteTree): typeof rules => {
    if (t !== rulesTree) {
      const text = (p: string): string => {
        const f = t.get(p);
        return f ? new TextDecoder().decode(options.content?.read(p) ?? f.bytes) : '';
      };
      rules = { redirects: parseRedirectRules(text('/_redirects')), headers: parseHeaderRules(text('/_headers')) };
      rulesTree = t;
    }
    return rules;
  };

  // One warning per policy text: a site usually sends the same CSP on every page.
  const warnedCsp = new Set<string>();
  const warnCsp = (served: string, policy: string | undefined): void => {
    if (policy === undefined || options.warn === undefined || warnedCsp.has(policy)) return;
    const blocked = cspBlocksReload(policy);
    if (blocked === undefined) return;
    warnedCsp.add(policy);
    const what = blocked === 'script-src' ? `scripts from 'self' (${RELOAD_SCRIPT_PATH})` : `connections to 'self' (${RELOAD_PATH})`;
    options.warn(`live reload: the Content-Security-Policy that _headers sets for ${served} does not allow ${what}, so open pages will not reload: ${policy}`);
  };

  /** --compress: gzip output by file digest (at most 256 files), so a file is compressed once. */
  const gzipCache = new Map<string, Uint8Array>();
  const gzipped = (digest: string, bytes: Uint8Array): Uint8Array => {
    let out = gzipCache.get(digest);
    if (out === undefined) {
      if (gzipCache.size >= 256) gzipCache.clear();
      out = gzip(bytes);
      gzipCache.set(digest, out);
    }
    return out;
  };

  const respond = async (req: SiteRequest): Promise<SiteReply> => {
    const method = req.method;
    const target = req.target;
    const url = originForm(target);
    const h = (name: string): string | undefined => req.headers.get(name) ?? undefined;
    /** What answered, for the access log (` → /new (_redirects:3)`), when a rule did. */
    let note = '';
    const finish = (status: number, headers: HeaderValues, body: Uint8Array | string | undefined): SiteReply => {
      const buf = body === undefined ? undefined : typeof body === 'string' ? utf8.encode(body) : body;
      const send = buf !== undefined && method !== 'HEAD' && status !== 304 && buf.byteLength > 0 ? buf : undefined;
      const out = new Headers();
      for (const [k, v] of Object.entries({ ...base, ...headers })) {
        if (typeof v === 'string' || typeof v === 'number') out.set(k, String(v));
        else for (const x of v) out.append(k, x);
      }
      return { response: new Response(send === undefined ? null : bodyOf(send), { status, headers: out }), note, bytes: send?.byteLength ?? 0 };
    };
    const page = (status: number, html: string, extra: Record<string, string> = {}): SiteReply => {
      const bytes = utf8.encode(html);
      return finish(status, { 'content-type': 'text/html; charset=utf-8', 'content-length': bytes.byteLength, ...extra }, bytes);
    };

    if (options.cors && method === 'OPTIONS') {
      // A CORS preflight: any path, nothing is looked up.
      const allowHeaders = preflightHeaders(h('access-control-request-headers'));
      return finish(
        204,
        { 'access-control-allow-methods': 'GET, HEAD', ...(allowHeaders !== undefined ? { 'access-control-allow-headers': allowHeaders } : {}), 'access-control-max-age': '600' },
        undefined,
      );
    }
    if (method !== 'GET' && method !== 'HEAD') return page(405, METHOD_PAGE, { allow: options.cors ? 'GET, HEAD, OPTIONS' : 'GET, HEAD' });
    const tree = current();
    const profile = options.profile;
    const siteFiles = profile?.siteFiles !== false;
    const { redirects, headers: headerRules } = siteFiles ? rulesFor(tree) : { redirects: [], headers: [] };
    const isFile = (p: string): boolean => tree.isFile(p) && !(siteFiles && (p === '/_redirects' || p === '/_headers'));

    const q = url.indexOf('?');
    const hash = url.indexOf('#');
    const end = Math.min(q === -1 ? url.length : q, hash === -1 ? url.length : hash);
    const rawPath = url.slice(0, end);
    const search = q === -1 ? '' : url.slice(q, hash === -1 || hash < q ? undefined : hash);
    const allSegs = safeSegments(rawPath);
    if (!allSegs) return page(400, BAD_REQUEST_PAGE);
    const trailingSlash = rawPath.endsWith('/');
    // `--base`: the site lives under `mount`; requests outside it are 404 (or redirected into it).
    const baseNow = typeof options.base === 'function' ? options.base() : options.base;
    const baseSegs = baseNow === undefined ? [] : (safeSegments(baseNow) ?? []);
    /** The `--base` prefix of generated `Location`s (`''` without one), percent-encoded. */
    const mount = baseSegs.length === 0 ? '' : '/' + baseSegs.map(encodeURIComponent).join('/');
    let segs = allSegs;
    if (baseSegs.length > 0) {
      const inside = baseSegs.every((b, i) => allSegs[i] === b);
      if (inside && allSegs.length === baseSegs.length && !trailingSlash) return finish(301, { location: `${mount}/${search}`, 'content-length': 0 }, undefined);
      if (!inside && allSegs.length === 0 && !options.hideBase) return finish(302, { location: `${mount}/${search}`, 'content-length': 0 }, undefined);
      if (!inside) return page(404, NOT_FOUND_PAGE);
      segs = allSegs.slice(baseSegs.length);
    }
    const vpath = '/' + segs.join('/');
    // `_headers` patterns match the request path (with its trailing slash).
    const custom = headersFor(headerRules, vpath + (trailingSlash && segs.length > 0 ? '/' : ''));
    const navigation = (): boolean => isNavigation({ 'sec-fetch-mode': h('sec-fetch-mode'), 'sec-fetch-dest': h('sec-fetch-dest'), accept: h('accept') });

    const sendFile = (status: number, served: string): SiteReply => {
      const file = tree.get(served)!;
      const ext = served.slice(served.lastIndexOf('/') + 1).split('.').slice(1).pop()?.replace(/[A-Z]/g, (c) => c.toLowerCase());
      const type = (ext !== undefined ? options.mime?.get(ext) : undefined) ?? mimeTypeFor(served);
      const live = !!options.injectReload && type.startsWith('text/html') && navigation();
      if (live) warnCsp(served, custom['content-security-policy']);
      const prodNow = typeof options.rewriteBase === 'function' ? options.rewriteBase() : options.rewriteBase;
      const host = h('host');
      const rebase = prodNow !== undefined && isRebasedType(type) && host !== undefined && SAFE_HOST.test(host) ? { from: prodNow, to: `http://${host}${mount}` } : undefined;
      const ae = h('accept-encoding');
      const rangeHeader = h('range');
      // A `.dcz` sidecar (build --experimental-dictionary): sent when the request offers its dictionary.
      const delta = live || rebase ? undefined : deltaFor(tree, served, h('available-dictionary'), ae);
      const dictionaryVary = tree.isFile(`${served}.dcz`);
      // A deflated zip entry goes to a gzip client as is, wrapped in a gzip header and trailer (not for a
      // range request: ranges are served from the identity body).
      const deflated = !live && !delta && !rebase && rangeHeader === undefined && acceptsGzip(ae) ? options.content?.deflated?.(served) : undefined;
      let body: Uint8Array;
      try {
        body = deflated ? gzipMember(deflated.deflate, deflated.crc, deflated.size) : (options.content?.read(served) ?? file.bytes);
      } catch (e) {
        options.log?.(`error: ${e instanceof SitefileError ? e.message : String(e)}`);
        return page(500, ERROR_PAGE);
      }
      if (rebase) body = rewriteBaseUrls(body, rebase.from, rebase.to);
      if (live) body = injectReloadScript(body);
      // Otherwise: a precompressed `<path>.br` / `<path>.gz` the client accepts (br first), else gzip on the fly
      // under --compress. Range requests, live pages, rebased pages and deltas are never compressed here.
      const plain = !deflated && !delta && !rebase && status === 200;
      const hasBr = plain && isFile(`${served}.br`);
      const hasGz = plain && isFile(`${served}.gz`);
      const onTheFly = plain && !!options.compress && isCompressible(type) && body.byteLength >= 1024;
      const negotiated = !live && (hasBr || hasGz || onTheFly);
      let coding: 'br' | 'gzip' | undefined;
      if (negotiated && rangeHeader === undefined) {
        if (hasBr && acceptsEncoding(ae, 'br')) [coding, body] = ['br', tree.get(`${served}.br`)!.bytes];
        else if (hasGz && acceptsEncoding(ae, 'gzip')) [coding, body] = ['gzip', tree.get(`${served}.gz`)!.bytes];
        else if (onTheFly && acceptsEncoding(ae, 'gzip')) [coding, body] = ['gzip', gzipped(file.digest, body)];
      }
      const varyOn = dictionaryVary ? 'accept-encoding, available-dictionary' : 'accept-encoding';
      const vary: Record<string, string> = deflated || negotiated || dictionaryVary ? { vary: varyOn } : {};
      const encoding: Record<string, string> = deflated ? { 'content-encoding': 'gzip', ...vary } : coding ? { 'content-encoding': coding, ...vary } : vary;
      if (status !== 200) return finish(status, { 'content-type': type, 'content-length': body.byteLength, ...encoding, ...custom }, body);
      const preview = cacheControlFor(type, options.cache);
      const cc: Record<string, string> = preview === undefined ? {} : { 'cache-control': preview };
      // An injected page, a rebased page, a compressed response and a delta are other representations of the
      // file: they get their own ETags.
      const etag = `"${file.digest.replace(/^sha256:/, '')}${rebase ? '-rebased' : ''}${live ? '-live' : ''}${deflated ? '-gzip' : coding ? `-${coding}` : ''}${delta ? '-dcz' : ''}"`;
      const modified = options.lastModified?.();
      const lm: Record<string, string> = modified === undefined ? {} : { 'last-modified': httpDate(modified) };
      const ifNoneMatch = h('if-none-match');
      if (etagMatches(ifNoneMatch, etag)) return finish(304, { ...encoding, ...cc, ...custom, etag, ...lm }, undefined);
      // If-Modified-Since only counts without If-None-Match (RFC 9110 section 13.2.2).
      const ims = ifNoneMatch === undefined ? h('if-modified-since') : undefined;
      const since = ims === undefined ? undefined : parseHttpDate(ims);
      if (modified !== undefined && since !== undefined && modified <= since) return finish(304, { ...encoding, ...cc, ...custom, etag, ...lm }, undefined);
      // The delta is sent whole (no byte ranges of an encoded body).
      if (delta) return finish(200, { 'content-type': type, 'content-length': delta.byteLength, ...cc, ...custom, ...vary, 'content-encoding': 'dcz', etag, ...lm }, delta);
      // A single byte range of a GET (`If-Range` must name this ETag); anything else gets the whole file.
      const ifRange = h('if-range');
      const range = method === 'GET' && (ifRange === undefined || ifRange.trim() === etag) ? byteRange(rangeHeader, body.byteLength) : undefined;
      if (range === 'unsatisfiable') {
        return finish(416, { ...custom, ...vary, 'accept-ranges': 'bytes', 'content-range': `bytes */${body.byteLength}`, 'content-length': 0 }, undefined);
      }
      if (range !== undefined) {
        const [start, end] = range;
        const part = body.subarray(start, end + 1);
        return finish(
          206,
          { 'content-type': type, 'content-length': part.byteLength, ...cc, ...encoding, ...custom, etag, ...lm, 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${body.byteLength}` },
          part,
        );
      }
      return finish(200, { 'content-type': type, 'content-length': body.byteLength, ...encoding, ...cc, ...custom, etag, ...lm, 'accept-ranges': 'bytes' }, body);
    };
    /** The file for a path: exact, `<path>.html` (clean URLs), or `<dir>/index.html` with a trailing slash. */
    const resolve = (p: string, slash: boolean): string | undefined => {
      if (isFile(p) && !(slash && p !== '/')) return p;
      if (!slash && p !== '/' && isFile(`${p}.html`)) return `${p}.html`;
      if (slash && tree.isDirectory(p)) {
        const index = p === '/' ? '/index.html' : `${p}/index.html`;
        if (isFile(index)) return index;
      }
      return undefined;
    };
    const ruleRequest = { search, acceptLanguage: h('accept-language'), cookie: h('cookie'), country: options.country };
    /** Answer from `target` (an http(s) URL) under the proxy policy; a refusal or a failed fetch is a 502. */
    const proxyTo = async (target: string, from: string): Promise<SiteReply> => {
      note = ` → ${redactUrl(target)} (proxy, ${from})`;
      const headers: Record<string, string> = {};
      for (const k of PROXY_REQUEST_HEADERS) {
        const v = h(k);
        if (v !== undefined) headers[k] = v;
      }
      try {
        if (options.proxy === undefined) throw new Error('this handler has no proxy');
        const r = await options.proxy.fetch(target, { method: method === 'HEAD' ? 'HEAD' : 'GET', headers });
        const out: Record<string, string | string[]> = {};
        for (const [n, vs] of r.headers ?? []) if (!HOP_BY_HOP.has(n)) out[n] = vs.length === 1 ? (vs[0] as string) : [...vs];
        const upstreamLength = r.headers?.find(([n]) => n === 'content-length')?.[1][0];
        out['content-length'] = method === 'HEAD' && upstreamLength !== undefined ? upstreamLength : String(r.bytes.byteLength);
        return finish(r.status ?? 502, out, r.bytes);
      } catch (e: unknown) {
        const why = isSitefileError(e) ? `error[${e.code}]: ${e.detail}` : `error: ${String(e)}`;
        note += ` ${why}`;
        const text = utf8.encode(`502 Bad Gateway: ${why}\n`);
        return finish(502, { 'content-type': 'text/plain; charset=utf-8', 'content-length': text.byteLength }, text);
      }
    };
    // `--proxy` routes come first: they are what this server is asked to front.
    for (const route of options.proxy?.routes ?? []) {
      const inside = route.prefix === '/' || vpath === route.prefix || vpath.startsWith(`${route.prefix}/`);
      if (!inside) continue;
      const rest = (route.prefix === '/' ? vpath : vpath.slice(route.prefix.length)) + (trailingSlash && segs.length > 0 ? '/' : '');
      const encoded = rest.split('/').map((p) => encodeURIComponent(p)).join('/');
      return proxyTo(route.target.replace(/\/$/, '') + encoded + search, `--proxy ${route.prefix}`);
    }
    /** Apply the first matching `_redirects` rule (forced ones, or the others); undefined when none applies. */
    const redirect = async (forced: boolean): Promise<SiteReply | undefined> => {
      for (const r of redirects) {
        if (r.force !== forced) continue;
        const caps = matchRule(r, vpath, ruleRequest);
        if (caps === undefined) continue;
        const target = substituteTarget(r.to, caps);
        if (!isRewriteStatus(r.status)) {
          // A rule that matches query parameters passes on only what its target names.
          const mounted = target.startsWith('/') ? mount + target : target;
          const location = mounted.includes('?') || r.query.length > 0 ? mounted : mounted + search;
          note = ` → ${location} (_redirects:${r.line})`;
          return finish(r.status, { location, 'content-length': 0 }, undefined);
        }
        if (r.status === 200 && /^https?:\/\//i.test(target)) {
          // A proxy rule (#172): the request's query string goes along unless the target has one.
          return proxyTo(target.includes('?') || r.query.length > 0 ? target : target + search, `_redirects:${r.line}`);
        }
        // 200 (rewrite), 404, 410 and 451: serve the target path's file with that status.
        const tq = target.indexOf('?');
        const tpath = tq === -1 ? target : target.slice(0, tq);
        const tsegs = safeSegments(tpath);
        const served = tsegs ? resolve('/' + tsegs.join('/'), tpath.endsWith('/')) : undefined;
        if (served === undefined) continue;
        note = ` → ${encodePath(served)} (_redirects:${r.line})`;
        return sendFile(r.status, served);
      }
      return undefined;
    };

    const forcedReply = await redirect(true);
    if (forcedReply) return forcedReply;
    const handling = profile?.htmlHandling;
    let served: string | undefined;
    if (handling !== undefined) {
      // `--html-handling` (Cloudflare's modes): one canonical spelling per page, the others redirect to it.
      const go = (to: readonly string[], slash: boolean): SiteReply => {
        const path = to.length === 0 ? '/' : '/' + to.map(encodeURIComponent).join('/') + (slash ? '/' : '');
        return finish(profile!.redirectStatus, { location: mount + path + search, 'content-length': 0 }, undefined);
      };
      const last = segs[segs.length - 1];
      const index = vpath === '/' ? '/index.html' : `${vpath}/index.html`;
      const hasIndex = isFile(index);
      const hasHtml = segs.length > 0 && isFile(`${vpath}.html`);
      if (!trailingSlash && last !== undefined && last.endsWith('.html') && isFile(vpath) && handling !== 'none') {
        // `/x.html` and `/x/index.html` are spelled out: send them to the clean form.
        const dir = segs.slice(0, -1);
        if (last === 'index.html') return go(dir, dir.length > 0 && handling !== 'drop-slash');
        return go([...dir, last.slice(0, -'.html'.length)], handling === 'force-slash');
      }
      if (!trailingSlash && isFile(vpath)) served = vpath;
      else if (handling === 'none') served = trailingSlash && hasIndex ? index : undefined;
      else if (segs.length === 0) served = hasIndex ? index : undefined;
      else if (handling === 'auto') {
        if (hasIndex) {
          if (!trailingSlash) return go(segs, true);
          served = index;
        } else if (hasHtml) {
          if (trailingSlash) return go(segs, false);
          served = `${vpath}.html`;
        }
      } else if (hasIndex || hasHtml) {
        const slash = handling === 'force-slash';
        if (trailingSlash !== slash) return go(segs, slash);
        served = slash ? (hasIndex ? index : `${vpath}.html`) : hasHtml ? `${vpath}.html` : index;
      }
    } else served = resolve(vpath, trailingSlash);
    if (handling === undefined && served === undefined && !trailingSlash && tree.isDirectory(vpath)) {
      const location = mount + '/' + segs.map(encodeURIComponent).join('/') + '/' + search;
      return finish(301, { location, 'content-length': 0 }, undefined);
    }
    if (served === undefined) {
      const reply = await redirect(false);
      if (reply) return reply;
    }
    // `/about/` when only `/about.html` answers: redirect to the clean URL `/about` (relative links in the
    // page then resolve as they do at `/about`). `_redirects` rules for the path come first.
    if (handling === undefined && profile?.slashHtml !== 'not-found' && served === undefined && trailingSlash && segs.length > 0 && isFile(`${vpath}.html`)) {
      const location = mount + '/' + segs.map(encodeURIComponent).join('/') + search;
      return finish(301, { location, 'content-length': 0 }, undefined);
    }
    if (served === undefined && options.spa && navigation() && !(options.spaExclude ?? []).some((g) => globMatch(g, vpath + (trailingSlash && segs.length > 0 ? '/' : '')))) {
      served = spaFallback(segs, trailingSlash, isFile, options.spaFallback);
      if (served !== undefined) note = ` → ${encodePath(served)} (spa fallback)`;
    }
    if (served !== undefined && note === '' && served === `${vpath}.html`) note = ` → ${encodePath(served)} (clean URL)`;
    if (served !== undefined) return sendFile(200, served);
    // The nearest 404.html: in the request's directory, then each parent up to the root (only the
    // root one for a profile whose host does not look further).
    const dirs = trailingSlash ? segs : segs.slice(0, -1);
    for (let n = profile?.notFound === 'root' ? 0 : dirs.length; n >= 0; n--) {
      const notFound = `/${dirs.slice(0, n).map((d) => d + '/').join('')}404.html`;
      if (isFile(notFound)) {
        note = ` → ${encodePath(notFound)}`;
        return sendFile(404, notFound);
      }
    }
    // Cloudflare Pages: a site without a 404.html is taken for a single-page app.
    if (profile?.notFound === 'index' && isFile('/index.html')) {
      note = ' → /index.html (no 404.html)';
      return sendFile(200, '/index.html');
    }
    const misses = options.devNotFound ? nearMisses(tree, isFile, vpath, redirects, ruleRequest) : [];
    return page(404, misses.length === 0 ? NOT_FOUND_PAGE : nearMissPage(vpath, misses, mount), custom);
  };

  return async (req) => {
    try {
      return await respond(req);
    } catch (e) {
      // A header value the platform refuses, or a bug: one 500, never a crash.
      options.log?.(`error: ${e instanceof SitefileError ? e.message : String(e)}`);
      const bytes = utf8.encode(ERROR_PAGE);
      const headers = new Headers({ ...base, 'content-type': 'text/html; charset=utf-8', 'content-length': String(bytes.byteLength) });
      return { response: new Response(req.method === 'HEAD' ? null : bytes as unknown as ResponseBody, { status: 500, headers }), note: '', bytes: req.method === 'HEAD' ? 0 : bytes.byteLength };
    }
  };
}

/**
 * The site handler as a `(Request) => Promise<Response>`, for Deno, Bun, edge runtimes, service workers
 * and tests: `createSiteHandler(tree, { spa: true })(new Request('https://site.test/about'))`. The tree is
 * a {@link SiteTree} (or a function returning one, read per request). The response body of a large file
 * or a range is a stream of views of the tree's bytes, never a copy of the whole.
 *
 * The request URL's path is the target. The platform has already normalized it (`..` segments are
 * resolved, `\` becomes `/`), so path traversal cannot get past a `Request`; a raw target that would be
 * refused (`400`) can only reach {@link createSiteResponder}. `Host` is taken from the URL when the
 * request carries no such header (only `--rewrite-base` reads it).
 */
export function createSiteHandler(site: SiteTree | (() => SiteTree), options: SiteHandlerOptions = {}): (request: Request) => Promise<Response> {
  const respond = createSiteResponder(site, options);
  return async (request) => {
    const u = new URL(request.url);
    const headers = new Headers(request.headers);
    if (!headers.has('host')) headers.set('host', u.host);
    return (await respond({ method: request.method, target: u.pathname + u.search, headers })).response;
  };
}

/** A URL rendered without any userinfo, safe for logs and error messages. */
function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    u.username = '';
    u.password = '';
    return u.href;
  } catch {
    return '<invalid url>';
  }
}
