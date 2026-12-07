import { CHALLENGE_HEADER, PROOF_HEADER, canonicalAddress, identityProof, isChallenge } from './identity.js';

/** Printable ASCII with no space at either end: what a header value can carry as it is (Rust `is_header_text`). */
const isHeaderText = (v: string): boolean => /^[\x20-\x7e]*$/.test(v) && !v.startsWith(' ') && !v.endsWith(' ');
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream';
import { SitefileError } from './errors.js';
import { fetchRemote } from './resources/https.js';
import { DEFAULT_FETCH_POLICY, type FetchPolicy } from './resources/types.js';
import { mimeTypeFor } from './mime-type.js';
import type { Tree } from './tree.js';
import { RELOAD_CLIENT } from './reload-client.js';
import type { BasicAuth } from './serve-auth.js';
import {
  BAD_REQUEST_PAGE,
  createSiteResponder,
  ERROR_PAGE,
  FORBIDDEN_HOST_PAGE,
  FORBIDDEN_PAGE,
  hostAllowed,
  MIME_VALUE,
  originForm,
  RELOAD_PATH,
  RELOAD_SCRIPT,
  RELOAD_SCRIPT_PATH,
  siteBaseHeaders,
  UNAUTHORIZED_PAGE,
  type SiteCoreOptions,
  type SiteCoreReply,
  type SiteHandlerOptions,
  type SiteProxy,
  type SiteRequest,
} from './site-core.js';

// The pure rules live in the site handler's implementation (`site-core.ts`); the names `server.ts` always exported
// stay available from here.
export {
  acceptsEncoding,
  acceptsGzip,
  byteRange,
  cacheControlFor,
  createSiteHandler,
  createSiteResponder,
  cspBlocksReload,
  gzipMember,
  hostAllowed,
  hostProfile,
  HOST_PROFILES,
  HTML_HANDLINGS,
  httpDate,
  injectReloadScript,
  isCompressible,
  isNavigation,
  isRebasedType,
  nearMissPage,
  nearMisses,
  normalizeBase,
  normalizeProductionUrl,
  originForm,
  parseAllowedHost,
  parseHttpDate,
  preflightHeaders,
  RELOAD_PATH,
  RELOAD_SCRIPT,
  RELOAD_SCRIPT_PATH,
  rewriteBaseUrls,
  routingFor,
  safeSegments,
  siteBaseHeaders,
  spaFallback,
  type CachePreview,
  type HostProfileName,
  type HtmlHandling,
  type NearMiss,
  type RoutingProfile,
  type SiteContent,
  type SiteCoreOptions,
  type SiteCoreReply,
  type SiteHandlerOptions,
  type SiteProxy,
  type SiteReply,
  type SiteRequest,
  type SiteTree,
} from './site-core.js';

/** `serve`'s proxying (#172): `--proxy` routes and the fetch policy every proxied request follows. */
export interface ServeProxy {
  /** `--proxy /prefix=https://host/path`: requests under `prefix` go to `target` + the rest of the path. */
  readonly routes: ReadonlyArray<{ readonly prefix: string; readonly target: string }>;
  /**
   * The policy: https only unless allowHttp, public addresses only unless allowPrivateNetwork, and a strict
   * host list (`--allow-hosts`, plus each `--proxy` route's host): a `_redirects` proxy rule to any other
   * host is refused.
   */
  readonly policy: FetchPolicy;
}

/**
 * Options of the Node server: the site handler's ({@link SiteHandlerOptions}, which decide what each
 * path answers) and the adapter's own, which need a socket or Node.
 */
export interface SiteServerOptions extends Omit<SiteCoreOptions, 'proxy' | 'injectReload' | 'operator'> {
  /** The key of identity proofs (`x-sitefile-challenge`, src/identity.ts): only a detached worker given `$SITEFILE_SERVER_KEY` has one. */
  readonly identityKey?: Uint8Array;
  /** Proxy rules (`_redirects` status 200 to a URL) and `--proxy` routes; without this every proxy rule is refused. */
  readonly proxy?: ServeProxy;
  /** One access-log line per request: `METHOD /path STATUS BYTES MSms`. */
  readonly log?: (line: string) => void;
  /**
   * `serve --watch`: answer {@link RELOAD_PATH} with an event stream and {@link RELOAD_SCRIPT_PATH}
   * with the client script, and add {@link RELOAD_SCRIPT} to HTML navigations. Never set otherwise,
   * and never written to exports.
   */
  readonly liveReload?: LiveReload;
  /**
   * DNS-rebinding guard: when set, a request whose `Host` is not `localhost`, a `*.localhost` name,
   * an IP address or a name this list allows gets `403` ({@link hostAllowed}). `*` allows every
   * host; unset: no check (the CLI always sets it).
   */
  readonly allowedHosts?: readonly string[];
  /** `--log-format`: access-log lines as text (the default, `GET /path 200 1234 1.2ms`) or one JSON object each ({@link accessLogLine}). */
  readonly logFormat?: 'text' | 'json';
  /** `--log-ip`: add the client address to access-log lines. */
  readonly logIp?: boolean;
  /** `--quiet`: no access-log lines (other log lines still go to {@link log}). */
  readonly quiet?: boolean;
  /** `--auth`, `--auth-file`: every request needs one of these credentials (`Authorization: Basic`), else `401`. */
  readonly auth?: BasicAuth;
  /** `--max-connections-per-ip`: open connections one non-loopback client may hold (0 or unset: no limit); a connection over it gets `503` with `Retry-After: 1` and is closed. */
  readonly maxConnectionsPerIp?: number;
  /** Count loopback clients against {@link maxConnectionsPerIp} too (tests only). */
  readonly limitLoopback?: boolean;
  /** `--allow-ip`, `--deny-ip` (CIDRs, {@link parseCidr}): a non-loopback client they refuse gets `403` before anything else. */
  readonly ipRules?: { readonly allow: readonly Cidr[]; readonly deny: readonly Cidr[] };
  /** Add the client address and device (from `User-Agent`) to access-log lines of non-loopback clients. */
  readonly clientInfo?: boolean;
  /** `--tls-cert`, `--tls-key`: serve HTTPS with this PEM certificate chain and private key. */
  readonly tls?: { readonly cert: string | Uint8Array; readonly key: string | Uint8Array };
  /** `--throttle`: response bandwidth (bytes per second) and latency added before each response. */
  readonly throttle?: Throttle;
}

export { RELOAD_CLIENT };

/** Heartbeat interval on the event stream. */
export const HEARTBEAT_MS = 15_000;
/** Headers of the event stream (also on HEAD): no proxy buffering (`X-Accel-Buffering`), no compression or other transforms. */
export const STREAM_HEADERS: Readonly<Record<string, string>> = {
  'content-type': 'text/event-stream',
  'cache-control': 'no-cache, no-transform',
  'x-accel-buffering': 'no',
};

/** What the client script does besides reloading (`serve --watch` flags). */
export interface LiveReloadOptions {
  /** Unregister the page's service workers and empty its Cache Storage before each reload (default true; `--keep-service-workers` turns it off). */
  readonly resetServiceWorkers?: boolean;
  /** Swap changed stylesheets in place instead of reloading when only CSS changed (default true; `--no-css-inject` turns it off). */
  readonly cssInject?: boolean;
  /** Forward the page's `console.log`/`console.info` too, not only errors and warnings (`--console`). */
  readonly console?: boolean;
  /** Show a Rebuilding badge and a build-error overlay in the page (default true; `--no-overlay` turns it off). */
  readonly overlay?: boolean;
  /** After a rebuild that changed exactly one page, go to that page (`--navigate-to-changed`; default false). */
  readonly navigateToChanged?: boolean;
  /** `--reload`: `morph` (default) updates a page in place when only HTML changed; `full` always reloads. */
  readonly reload?: 'full' | 'morph';
  /**
   * `--sync`: pages report where they are ({@link CLIENT_PATH}, listed at {@link CLIENTS_PATH}) and
   * follow each other's navigation (`nav`), and scrolling too (`scroll`, `--sync=scroll`). Unset: off.
   */
  readonly sync?: SyncMode;
}

/** What `--sync` mirrors between open pages: navigation, or navigation and scrolling. */
export type SyncMode = 'nav' | 'scroll';

/** The script served at {@link RELOAD_SCRIPT_PATH}: {@link RELOAD_CLIENT} called with `options` (keys in a fixed order). */
export function clientScript(options: LiveReloadOptions = {}): string {
  return `${RELOAD_CLIENT}({"resetServiceWorkers":${options.resetServiceWorkers !== false},"cssInject":${options.cssInject !== false},"console":${options.console === true},"overlay":${options.overlay !== false},"navigateToChanged":${options.navigateToChanged === true},"reload":"${options.reload ?? 'morph'}"${options.sync !== undefined ? `,"sync":"${options.sync}"` : ''}});\n`;
}

/** Reserved for browser console messages (POST) while `serve --watch` runs. */
export const CONSOLE_PATH = '/__sitefile/console';
/** Largest console message body accepted (bytes). */
export const MAX_CONSOLE_BODY = 16 * 1024;
/** At most this many console messages are logged per {@link CONSOLE_WINDOW_MS}. */
export const CONSOLE_LIMIT = 50;
export const CONSOLE_WINDOW_MS = 10_000;

/** `s` with each run of control characters made one space, trimmed, and cut to `max` code points (then `...`). */
function cleanText(s: string, max: number): string {
  const t = [...s.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()];
  return t.length > max ? t.slice(0, max).join('') + '...' : t.join('');
}

/**
 * The server-log lines for one console message body (JSON `{level, message, stack, url, line, col}`),
 * or undefined when it is not one. `level` is error, warn, log or info; log and info give no lines
 * unless `all` (`--console`). The first line is `browser <level>: <message> (<url>:<line>:<col>)`;
 * up to 5 stack lines follow, indented.
 */
export function consoleLines(body: string, all: boolean): string[] | undefined {
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const level = o.level;
  if (level !== 'error' && level !== 'warn' && level !== 'log' && level !== 'info') return undefined;
  if ((level === 'log' || level === 'info') && !all) return [];
  const message = cleanText(typeof o.message === 'string' ? o.message : '', 1000);
  const num = (x: unknown): number | undefined => (typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= Number.MAX_SAFE_INTEGER ? x : undefined);
  const url = typeof o.url === 'string' ? cleanText(o.url, 300) : '';
  const line = num(o.line);
  const col = line === undefined ? undefined : num(o.col);
  const at = url === '' ? '' : ` (${url}${line === undefined ? '' : `:${line}`}${col === undefined ? '' : `:${col}`})`;
  const out = [`browser ${level}: ${message}${at}`];
  if (typeof o.stack === 'string') {
    const frames = o.stack
      .split('\n')
      .map((l) => cleanText(l, 300))
      .filter((l) => l !== '' && l !== message);
    for (const f of frames.slice(0, 5)) out.push(`    ${f}`);
  }
  return out;
}

/** A console POST comes from a page of this server: `Origin` is `http(s)://<Host>`, and `Sec-Fetch-Site` (when sent) is same-origin. */
export function isSameOriginPost(headers: Readonly<Record<string, string | string[] | undefined>>): boolean {
  const one = (k: string): string | undefined => {
    const x = headers[k];
    return Array.isArray(x) ? x.join(', ') : x;
  };
  const origin = one('origin');
  const host = one('host');
  if (origin === undefined || host === undefined || host === '') return false;
  const site = one('sec-fetch-site');
  if (site !== undefined && site.trim().toLowerCase() !== 'same-origin') return false;
  return origin === `http://${host}` || origin === `https://${host}`;
}

/** Reserved for location reports (POST) from pages while `serve --watch --sync` runs. */
export const CLIENT_PATH = '/__sitefile/client';
/** Reserved for the list of connected pages (GET, loopback only, not from a browser) while `serve --watch --sync` runs. */
export const CLIENTS_PATH = '/__sitefile/clients';
/** Largest location report accepted (bytes). */
export const MAX_CLIENT_BODY = 4096;
/** At most this many reports are accepted from one page per {@link CLIENT_WINDOW_MS} (more get `429`). */
export const CLIENT_REPORT_LIMIT = 60;
export const CLIENT_WINDOW_MS = 10_000;
/** At most this many pages are tracked (one that left is forgotten first to make room). */
export const MAX_CLIENTS = 64;

/** One location report from a page's client script (`--sync`). */
export interface ClientReport {
  /** The tab's ID: 16 lowercase hex digits, kept in its sessionStorage. */
  readonly id: string;
  /** Its path and fragment (`/docs/#intro`): path-absolute, printable ASCII, at most 2048 characters. */
  readonly url: string;
  /** Its `document.title`, cleaned ({@link cleanText}, at most 200 code points). */
  readonly title: string;
  /** The person navigated (the others follow). */
  readonly nav: boolean;
  /** `--sync=scroll`: how far across and down it is scrolled, in 1/10000ths of the scrollable size. */
  readonly scroll?: readonly [number, number];
}

const CLIENT_ID = /^[0-9a-f]{16}$/;

/** A location report body (JSON `{id, url, title?, nav?, scroll?}`), or undefined when it is not one. */
export function parseClientReport(body: string): ClientReport | undefined {
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.id !== 'string' || !CLIENT_ID.test(o.id)) return undefined;
  if (typeof o.url !== 'string' || o.url.length > 2048 || !/^\/(?!\/)[\x21-\x7e]*$/.test(o.url)) return undefined;
  if (o.title !== undefined && typeof o.title !== 'string') return undefined;
  if (o.nav !== undefined && typeof o.nav !== 'boolean') return undefined;
  let scroll: [number, number] | undefined;
  if (o.scroll !== undefined) {
    const sc = o.scroll;
    const part = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= 10000;
    if (!Array.isArray(sc) || sc.length !== 2 || !part(sc[0]) || !part(sc[1])) return undefined;
    scroll = [sc[0], sc[1]];
  }
  return { id: o.id, url: o.url, title: cleanText(typeof o.title === 'string' ? o.title : '', 200), nav: o.nav === true, ...(scroll ? { scroll } : {}) };
}

/** The tab ID a page's event stream names (`/__sitefile/reload?client=<id>`, the first `client`), else undefined. */
export function streamClientId(search: string): string | undefined {
  for (const pair of search.replace(/^\?/, '').split('&')) {
    const eq = pair.indexOf('=');
    if (eq === -1 || pair.slice(0, eq) !== 'client') continue;
    const id = pair.slice(eq + 1);
    return CLIENT_ID.test(id) ? id : undefined;
  }
  return undefined;
}

/**
 * Whether a request for {@link CLIENTS_PATH} comes from the operator (Sitefile Desktop, curl), not a
 * page: a loopback client that sends no `Origin` and no `Sec-Fetch-*` header.
 */
export function isOperatorRequest(remote: string, headers: Readonly<Record<string, string | string[] | undefined>>): boolean {
  if (!isLoopbackAddress(remote)) return false;
  return headers.origin === undefined && headers['sec-fetch-site'] === undefined && headers['sec-fetch-mode'] === undefined;
}

/** One `--sync` log line: a page connected (its first report) or went to another URL. */
export interface ClientLogEntry {
  readonly ts: string;
  readonly event: 'connect' | 'navigate';
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly remote: string;
  readonly device: string;
}

/**
 * A `--sync` log line. Text: `client <event> <id> <url> <remote> <device>`. JSON (a stable contract,
 * docs/CLI.md): `{"type":"client","ts","event","id","url","title","remote","device"}`, `title` only
 * when not empty.
 */
export function clientLogLine(format: 'text' | 'json', e: ClientLogEntry): string {
  if (format === 'text') return `client ${e.event} ${e.id} ${e.url} ${e.remote} ${e.device}`;
  return `{"type":"client","ts":${JSON.stringify(e.ts)},"event":${JSON.stringify(e.event)},"id":${JSON.stringify(e.id)},"url":${JSON.stringify(e.url)}${e.title !== '' ? `,"title":${JSON.stringify(e.title)}` : ''},"remote":${JSON.stringify(e.remote)},"device":${JSON.stringify(e.device)}}`;
}

/** A page `--sync` knows about. */
interface ClientEntry {
  readonly id: string;
  remote: string;
  device: string;
  /** Empty until its first report. */
  url: string;
  title: string;
  readonly since: string;
  lastSeen: string;
  /** Its open event streams; 0: it left (kept, so it keeps its `since` if it comes back). */
  streams: number;
  window: number;
  count: number;
}

/** The event that tells every page to reload. */
export const RELOAD_EVENT = '{"type":"reload"}';
/** Sent when a rebuild starts (pages show a Rebuilding badge). */
export const BUILDING_EVENT = '{"type":"building"}';
/** Sent after a good rebuild that changed nothing (pages clear the badge and any error overlay). */
export const OK_EVENT = '{"type":"ok"}';

/** The event for a failed rebuild: `{"type":"error","code","message"[,"file","line","column"]}`. */
export function errorEvent(e: SitefileError): string {
  return JSON.stringify({
    type: 'error',
    code: e.code,
    message: e.detail,
    ...(e.span ? { file: e.span.file, line: e.span.line, column: e.span.column } : {}),
  });
}

/**
 * The URL path that serves `file`: `/dir/` for `/dir/index.html` (and `/` for `/index.html`),
 * else the file path; each segment percent-encoded like encodeURIComponent.
 */
export function pageUrlFor(file: string): string {
  const segs = file.split('/').slice(1);
  if (segs[segs.length - 1] === 'index.html') segs[segs.length - 1] = '';
  return '/' + segs.map(encodeURIComponent).join('/');
}

/**
 * The live-reload event for a new tree (undefined when no file changed): `{"type":"css","paths":[...]}`
 * when `cssInject` is on and every changed file is a stylesheet that is in both trees (added or
 * removed files always reload), else {@link RELOAD_EVENT}; with `navigate`, a reload where exactly
 * one HTML file was added or changed also names its page: `{"type":"reload","path":"/posts/a/"}`.
 * A reload where only existing HTML files changed (nothing added or removed, no other type) is
 * marked `"morph":true`: pages may update in place. Paths are sorted.
 */
export function reloadEventFor(prev: Tree, next: Tree, cssInject: boolean, navigate = false): string | undefined {
  const changed: string[] = [];
  const pages: string[] = [];
  let cssOnly = cssInject;
  let htmlOnly = true;
  for (const [p, f] of next.entries()) {
    const old = prev.get(p);
    if (old !== undefined && old.digest === f.digest && old.mode === f.mode) continue;
    changed.push(p);
    const html = mimeTypeFor(p).startsWith('text/html');
    if (html) pages.push(p);
    if (old === undefined || !html) htmlOnly = false;
    if (old === undefined || !mimeTypeFor(p).startsWith('text/css')) cssOnly = false;
  }
  for (const [p] of prev.entries()) {
    if (!next.isFile(p)) {
      changed.push(p);
      cssOnly = false;
      htmlOnly = false;
    }
  }
  if (changed.length === 0) return undefined;
  if (!cssOnly) {
    const path = navigate && pages.length === 1 ? pageUrlFor(pages[0]!) : undefined;
    if (path === undefined && !htmlOnly) return RELOAD_EVENT;
    return JSON.stringify({ type: 'reload', ...(path !== undefined ? { path } : {}), ...(htmlOnly ? { morph: true } : {}) });
  }
  return JSON.stringify({ type: 'css', paths: changed.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) });
}

/** Open live-reload streams; {@link LiveReload.send} gives every page an event ({@link LiveReload.reload}: reload). */
export class LiveReload {
  /** Open streams, with the tab ID each names (`--sync`). */
  private readonly clients = new Map<http.ServerResponse, string | undefined>();
  /** `--sync`: the pages that reported, in the order they first connected. */
  private readonly known = new Map<string, ClientEntry>();
  /** `--sync`, else undefined. */
  readonly sync: SyncMode | undefined;
  /** The client script for this session ({@link clientScript}). */
  readonly script: string;

  /** Time between heartbeat comments on an open stream (15 s; tests pass less). */
  private readonly heartbeatMs: number;

  /**
   * This server process's instance ID (16 hex digits, random). Every stream starts with it as the
   * event ID, so a page that reconnects after a restart (`server restart`, a new `serve --watch`)
   * sends the old one in `Last-Event-ID` and is told to reload.
   */
  readonly instance = randomBytes(8).toString('hex');

  constructor(options: LiveReloadOptions = {}, heartbeatMs = HEARTBEAT_MS) {
    this.script = clientScript(options);
    this.heartbeatMs = heartbeatMs;
    this.console = options.console === true;
    this.sync = options.sync;
  }

  /**
   * Hold `res` open as a text/event-stream until the client goes away. The headers keep proxies
   * and tunnels from buffering or compressing it, and a comment every 15 s keeps idle
   * connections from being cut (and finds clients that went away).
   */
  attach(res: http.ServerResponse, headers: Record<string, string>, lastEventId?: string, client?: { readonly id: string; readonly remote: string; readonly device: string }): void {
    res.writeHead(200, { ...headers, ...STREAM_HEADERS });
    res.write(`retry: 1000\n\nid: ${this.instance}\n\n`);
    // A page that was connected to an earlier instance of this server (it restarted) reloads.
    if (lastEventId !== undefined && lastEventId !== '' && lastEventId !== this.instance) res.write(`data: ${RELOAD_EVENT}\n\n`);
    // A page opened while the last build is broken shows the error at once.
    if (this.failure !== undefined) res.write(`data: ${this.failure}\n\n`);
    const entry = client !== undefined && this.sync !== undefined ? this.track(client) : undefined;
    this.clients.set(res, entry?.id);
    const beat = setInterval(() => res.write(': ping\n\n'), this.heartbeatMs);
    beat.unref();
    res.on('close', () => {
      clearInterval(beat);
      this.clients.delete(res);
      if (entry !== undefined) {
        entry.streams--;
        entry.lastSeen = new Date().toISOString();
      }
    });
  }

  /** `--sync`: the entry for a page whose stream opened (undefined when {@link MAX_CLIENTS} are connected). */
  private track(client: { readonly id: string; readonly remote: string; readonly device: string }): ClientEntry | undefined {
    const now = new Date().toISOString();
    let entry = this.known.get(client.id);
    if (entry === undefined) {
      if (this.known.size >= MAX_CLIENTS) {
        const gone = [...this.known.values()].find((e) => e.streams === 0);
        if (gone === undefined) return undefined;
        this.known.delete(gone.id);
      }
      entry = { id: client.id, remote: client.remote, device: client.device, url: '', title: '', since: now, lastSeen: now, streams: 0, window: 0, count: 0 };
      this.known.set(client.id, entry);
    }
    entry.remote = client.remote;
    entry.device = client.device;
    entry.lastSeen = now;
    entry.streams++;
    return entry;
  }

  /**
   * `--sync`: take a page's location report. The status to answer: `404` when its stream is not
   * open, `429` over {@link CLIENT_REPORT_LIMIT}, else `204`; then the log line it gives (its first
   * report, or a new URL) and the events sent to the other pages (`navigate`, and `scroll` with
   * `--sync=scroll`).
   */
  report(r: ClientReport, now: number, format: 'text' | 'json'): { status: number; log?: string } {
    const entry = this.known.get(r.id);
    if (entry === undefined || entry.streams === 0 || this.sync === undefined) return { status: 404 };
    if (now - entry.window >= CLIENT_WINDOW_MS) {
      entry.window = now;
      entry.count = 0;
    }
    if (++entry.count > CLIENT_REPORT_LIMIT) return { status: 429 };
    const ts = new Date(now).toISOString();
    const event = entry.url === '' ? 'connect' : entry.url !== r.url ? 'navigate' : undefined;
    entry.url = r.url;
    entry.title = r.title;
    entry.lastSeen = ts;
    if (r.nav) this.sendExcept(JSON.stringify({ type: 'navigate', url: r.url }), r.id);
    if (r.scroll !== undefined && this.sync === 'scroll') this.sendExcept(JSON.stringify({ type: 'scroll', url: r.url, x: r.scroll[0], y: r.scroll[1] }), r.id);
    if (event === undefined) return { status: 204 };
    return { status: 204, log: clientLogLine(format, { ts, event, id: r.id, url: r.url, title: r.title, remote: entry.remote, device: entry.device }) };
  }

  /**
   * `--sync`: the connected pages as {@link CLIENTS_PATH} answers them:
   * `{"clients":[{"id","url","title","remote","device","since","lastSeen"}]}` (one line), by
   * `since`, then `id`. A page that has not reported yet has an empty `url`.
   */
  clientsJson(): string {
    const list = [...this.known.values()].filter((e) => e.streams > 0).sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const items = list.map(
      (e) =>
        `{"id":${JSON.stringify(e.id)},"url":${JSON.stringify(e.url)},"title":${JSON.stringify(e.title)},"remote":${JSON.stringify(e.remote)},"device":${JSON.stringify(e.device)},"since":${JSON.stringify(e.since)},"lastSeen":${JSON.stringify(e.lastSeen)}}`,
    );
    return `{"clients":[${items.join(',')}]}\n`;
  }

  /** Send `event` to every open page except those of tab `id`. */
  private sendExcept(event: string, id: string): void {
    for (const [c, cid] of this.clients) if (cid !== id) c.write(`data: ${event}\n\n`);
  }

  readonly console: boolean;
  private consoleWindow = 0;
  private consoleCount = 0;

  /**
   * Whether one more console message may be logged now (at most {@link CONSOLE_LIMIT} per
   * {@link CONSOLE_WINDOW_MS}); the first refused one in a window also returns a notice line.
   */
  admitConsole(now: number): { ok: boolean; notice?: string } {
    if (now - this.consoleWindow >= CONSOLE_WINDOW_MS) {
      this.consoleWindow = now;
      this.consoleCount = 0;
    }
    this.consoleCount++;
    if (this.consoleCount <= CONSOLE_LIMIT) return { ok: true };
    return this.consoleCount === CONSOLE_LIMIT + 1 ? { ok: false, notice: `browser: more than ${CONSOLE_LIMIT} console messages in 10 s; dropping the rest` } : { ok: false };
  }

  /** The last error event, until a good build: sent to streams that open meanwhile. */
  private failure: string | undefined;

  /** Send `event` (one line of JSON) to every open page. */
  send(event: string): void {
    if (event.startsWith('{"type":"error"')) this.failure = event;
    else if (event !== BUILDING_EVENT) this.failure = undefined;
    for (const c of this.clients.keys()) c.write(`data: ${event}\n\n`);
  }

  reload(): void {
    this.send(RELOAD_EVENT);
  }

  get size(): number {
    return this.clients.size;
  }
}

/** One access-log request, as {@link accessLogLine} writes it. */
export interface AccessLogEntry {
  readonly ts: string;
  readonly method: string;
  /** The request target as received (made printable: other bytes become `%xx`). */
  readonly target: string;
  readonly status: number;
  readonly bytes: number;
  readonly ms: number;
  /** `Content-Range` of a `206`/`416`, else undefined. */
  readonly range?: string;
  /** The client address (`--log-ip`, or a non-loopback client with client info), else undefined. */
  /** What answered, as the `_redirects` log note (` → /new (_redirects:3)`), else undefined. */
  readonly note?: string;
  /** The client address (`--log-ip`), else undefined. */
  readonly remote?: string;
  /** The client's device ({@link deviceOf}), for non-loopback clients with client info. */
  readonly device?: string;
}

/**
 * An access-log line. Text: `METHOD target STATUS BYTES MSms` (then ` <remote>` with `--log-ip`). JSON, a stable
 * contract (docs/CLI.md): `{"type":"request","ts","method","path","query","status","bytes","ms","encoding","range"}`
 * and `"remote"` with `--log-ip`, in that order; `path` and `query` split the target at the first `?` (the `?`
 * dropped), `ms` has one decimal, `range` is the response's `Content-Range` or null.
 */
export function accessLogLine(format: 'text' | 'json', e: AccessLogEntry): string {
  const target = printable(e.target);
  if (format === 'text') return `${e.method} ${target} ${e.status} ${e.bytes} ${e.ms.toFixed(1)}ms${e.note ?? ''}${e.remote !== undefined ? ` ${e.remote}` : ''}${e.device !== undefined ? ` ${e.device}` : ''}`;
  const q = target.indexOf('?');
  const path = q === -1 ? target : target.slice(0, q);
  const query = q === -1 ? '' : target.slice(q + 1);
  return (
    `{"type":"request","ts":${JSON.stringify(e.ts)},"method":${JSON.stringify(e.method)},"path":${JSON.stringify(path)},"query":${JSON.stringify(query)},` +
    `"status":${e.status},"bytes":${e.bytes},"ms":${e.ms.toFixed(1)},"encoding":"identity","range":${e.range === undefined ? 'null' : JSON.stringify(e.range)}` +
    `${e.note !== undefined ? `,"note":${JSON.stringify(e.note.replace(/^ \u2192 /, ''))}` : ''}` +
    `${e.remote !== undefined ? `,"remote":${JSON.stringify(e.remote)}` : ''}${e.device !== undefined ? `,"device":${JSON.stringify(e.device)}` : ''}}`
  );
}

/** A log line that is not a request, as a JSON object (`--log-format json`): `warning: …` and `error…` lines get their own types. */
export function jsonLogLine(ts: string, line: string): string {
  const [type, message] = line.startsWith('warning: ') ? ['warning', line.slice(9)] : line.startsWith('error') ? ['error', line] : ['message', line];
  return `{"type":${JSON.stringify(type)},"ts":${JSON.stringify(ts)},"message":${JSON.stringify(message)}}`;
}

/** `{"type":"started","ts","site","files","url"}`: a server is listening (`--log-format json`). */
export function startedLogLine(ts: string, site: string, files: number, url: string): string {
  return `{"type":"started","ts":${JSON.stringify(ts)},"site":${JSON.stringify(site)},"files":${files},"url":${JSON.stringify(url)}}`;
}

/** `{"type":"stopped","ts","signal"}`: a server shuts down (`--log-format json`). */
export function stoppedLogLine(ts: string, signal: string): string {
  return `{"type":"stopped","ts":${JSON.stringify(ts)},"signal":${JSON.stringify(signal)}}`;
}

/**
 * A detached server's log line as JSON (`server logs --json`): JSON lines as they are; a text line
 * (`<ISO time> <rest>`) as a request, started, stopped, warning, error or message object.
 */
export function logLineAsJson(line: string): string {
  if (line.startsWith('{')) return line;
  const m = /^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z) (.*)$/.exec(line);
  if (!m) return jsonLogLine('', line);
  const [, ts, rest] = m as unknown as [string, string, string];
  const r = /^([A-Z][A-Z-]*) (\S+) ([0-9]{3}) ([0-9]+) ([0-9]+\.[0-9])ms(?: (\S+))?$/.exec(rest);
  if (r) {
    return accessLogLine('json', { ts, method: r[1]!, target: r[2]!, status: Number(r[3]), bytes: Number(r[4]), ms: Number(r[5]), ...(r[6] !== undefined ? { remote: r[6] } : {}) });
  }
  const started = /^serving (.+) \(([0-9]+) files\) at (\S+)$/.exec(rest);
  if (started) return startedLogLine(ts, started[1]!, Number(started[2]), started[3]!);
  const stopped = /^received (SIG[A-Z]+), shutting down$/.exec(rest);
  if (stopped) return stoppedLogLine(ts, stopped[1]!);
  return jsonLogLine(ts, rest);
}

/** `--throttle` limits ({@link parseThrottle}). */
export interface Throttle {
  readonly bytesPerSecond: number;
  readonly latencyMs: number;
}

/** Presets: Chrome DevTools' "3G" (1.6 Mbit/s, 150 ms) and "Slow 3G" (400 kbit/s, 400 ms). */
export const THROTTLE_PRESETS: Readonly<Record<string, Throttle>> = {
  '3g': { bytesPerSecond: 200_000, latencyMs: 150 },
  'slow-3g': { bytesPerSecond: 50_000, latencyMs: 400 },
};

/** `3g`, `slow-3g` or `<kbit/s>[/<latency ms>]`, else undefined. */
export function parseThrottle(value: string): Throttle | undefined {
  const preset = THROTTLE_PRESETS[value];
  if (preset) return preset;
  const m = /^([0-9]{1,7})(?:\/([0-9]{1,5}))?$/.exec(value);
  if (!m || Number(m[1]) === 0) return undefined;
  return { bytesPerSecond: Number(m[1]) * 125, latencyMs: Number(m[2] ?? 0) };
}

/** `--mime ext=type` (a leading `.` is dropped; the extension is lowercased), else undefined. */
export function parseMimeFlag(value: string): [string, string] | undefined {
  const i = value.indexOf('=');
  if (i <= 0) return undefined;
  const ext = value.slice(0, i).replace(/^\./, '').replace(/[A-Z]/g, (c) => c.toLowerCase());
  const type = value.slice(i + 1).trim();
  return /^[a-z0-9_+-]+$/.test(ext) && MIME_VALUE.test(type) ? [ext, type] : undefined;
}

/** A `mime.types` file (nginx `types { type ext ...; }` or Apache `type ext ...` lines; `#` comments): ext → type. */
export function parseMimeTypes(text: string, origin: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [n, raw] of text.split('\n').entries()) {
    const line = raw.replace(/#.*$/, '').replace(/^[ \t]*types\b/, ' ').replace(/[{};]/g, ' ').trim();
    if (line === '') continue;
    const [type, ...exts] = line.split(/[ \t]+/);
    if (type === undefined || !MIME_VALUE.test(type)) throw new SitefileError('E_USAGE', `${origin}:${n + 1}: not a content type: ${type ?? ''}`);
    for (const e of exts) {
      const ext = e.replace(/^\./, '').replace(/[A-Z]/g, (c) => c.toLowerCase());
      if (!/^[a-z0-9_+-]+$/.test(ext)) throw new SitefileError('E_USAGE', `${origin}:${n + 1}: not an extension: ${e}`);
      out.set(ext, type);
    }
  }
  return out;
}

/** Loopback, also as an IPv4-mapped IPv6 address (`::ffff:127.0.0.1`). */
function isLoopbackAddress(ip: string): boolean {
  return ip === '::1' || /^(::ffff:)?127\./i.test(ip);
}

/** A parsed CIDR block: 4 or 16 address bytes and a prefix length. */
export interface Cidr {
  readonly bytes: readonly number[];
  readonly prefix: number;
}

/** Address bytes of an IPv4 or IPv6 literal (`::ffff:a.b.c.d` becomes IPv4), else undefined. */
export function ipBytes(text: string): number[] | undefined {
  const t = text.replace(/^::ffff:(?=[0-9]+\.)/i, '');
  if (isIpv4(t)) return t.split('.').map(Number);
  if (!/^[0-9A-Fa-f:]+$/.test(t) || !t.includes(':')) return undefined;
  const halves = t.split('::');
  if (halves.length > 2) return undefined;
  const words = (h: string): number[] | undefined => {
    if (h === '') return [];
    const out: number[] = [];
    for (const w of h.split(':')) {
      if (!/^[0-9A-Fa-f]{1,4}$/.test(w)) return undefined;
      out.push(parseInt(w, 16));
    }
    return out;
  };
  const a = words(halves[0]!);
  const b = halves.length === 2 ? words(halves[1]!) : [];
  if (a === undefined || b === undefined) return undefined;
  const fill = halves.length === 2 ? 8 - a.length - b.length : 0;
  if (fill < (halves.length === 2 ? 1 : 0) || a.length + b.length + fill !== 8) return undefined;
  return [...a, ...new Array<number>(fill).fill(0), ...b].flatMap((w) => [w >> 8, w & 0xff]);
}

/** `a.b.c.d/n`, `x::y/n` or a bare address (a /32 or /128), else undefined. */
export function parseCidr(text: string): Cidr | undefined {
  const [addr, len, extra] = text.trim().split('/');
  if (extra !== undefined || addr === undefined) return undefined;
  const bytes = ipBytes(addr);
  if (bytes === undefined) return undefined;
  const max = bytes.length * 8;
  if (len !== undefined && !/^[0-9]{1,3}$/.test(len)) return undefined;
  const prefix = len === undefined ? max : Number(len);
  return prefix <= max ? { bytes, prefix } : undefined;
}

function cidrContains(c: Cidr, ip: readonly number[]): boolean {
  if (c.bytes.length !== ip.length) return false;
  for (let bit = 0; bit < c.prefix; bit++) {
    const mask = 0x80 >> bit % 8;
    if ((c.bytes[bit >> 3]! & mask) !== (ip[bit >> 3]! & mask)) return false;
  }
  return true;
}

/** Whether `--allow-ip`/`--deny-ip` let a client in: loopback always; else not denied, and allowed when an allow list is given. */
export function ipAllowed(rules: SiteServerOptions['ipRules'], remote: string): boolean {
  if (rules === undefined || isLoopbackAddress(remote)) return true;
  const ip = ipBytes(remote);
  if (ip === undefined) return false;
  if (rules.deny.some((c) => cidrContains(c, ip))) return false;
  return rules.allow.length === 0 || rules.allow.some((c) => cidrContains(c, ip));
}

/** A short device name from a `User-Agent` (`iPhone`, `iPad`, `Android`, `Windows`, `Mac`, `Linux`), or `other`. */
export function deviceOf(userAgent: string | undefined): string {
  const ua = userAgent ?? '';
  for (const [needle, name] of [['iPhone', 'iPhone'], ['iPad', 'iPad'], ['Android', 'Android'], ['Windows', 'Windows'], ['Macintosh', 'Mac'], ['Linux', 'Linux']] as const) {
    if (ua.includes(needle)) return name;
  }
  return 'other';
}

/** Whether `s` is a dotted-decimal IPv4 address. */
function isIpv4(s: string): boolean {
  const parts = s.split('.');
  return parts.length === 4 && parts.every((p) => /^[0-9]{1,3}$/.test(p) && Number(p) <= 255);
}

/** A request header as one string (repeated headers joined with `, `). */
function header(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v.join(', ') : v;
}

/** One link-value as Node's `writeEarlyHints` accepts it: `<uri>` and `; param[=value]` pairs. */
const LINK_VALUE = /^(?:<[^>\r\n]*>)(?:\s*;\s*[^;"\s]+(?:=(")?[^;"\s]*\1)?)*$/;

/**
 * The link-values of a `Link` header that become `103 Early Hints`: split at commas outside `<…>`
 * and quotes, kept when well formed and `rel=preload` or `rel=preconnect` (ASCII case-insensitive).
 */
export function earlyHints(link: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let angle = false;
  let quote = false;
  for (const c of link) {
    if (c === '<' && !quote) angle = true;
    else if (c === '>' && !quote) angle = false;
    else if (c === '"' && !angle) quote = !quote;
    if (c === ',' && !angle && !quote) {
      parts.push(cur);
      cur = '';
    } else cur += c;
  }
  parts.push(cur);
  return parts
    .map((p) => p.trim())
    .filter((p) => {
      if (!LINK_VALUE.test(p)) return false;
      const v = p.replace(/[A-Z]/g, (c) => c.toLowerCase()).replace(/[ \t]/g, '');
      return ['rel=preload', 'rel="preload"', 'rel=preconnect', 'rel="preconnect"'].some((t) => v.includes(t));
    });
}

function printable(s: string): string {
  return s.replace(/[^\x21-\x7e]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`).slice(0, 512);
}

/**
 * The site handler's options for a server's: the same rules, with proxying done by `fetchRemote` under
 * the server's fetch policy (https only, public addresses only, an allow-list of hosts; every proxy rule
 * is refused without `proxy`) and the reload script injected when there is a live-reload client.
 */
export function handlerOptionsOf(options: SiteServerOptions): SiteCoreOptions {
  const policy = options.proxy?.policy ?? { ...DEFAULT_FETCH_POLICY, network: { strict: true } };
  const proxy: SiteProxy = {
    routes: options.proxy?.routes ?? [],
    fetch: async (target, request) => {
      const r = await fetchRemote(target, policy, undefined, { method: request.method, raw: true, headers: { ...request.headers } });
      return { ...(r.status !== undefined ? { status: r.status } : {}), ...(r.headers !== undefined ? { headers: r.headers } : {}), bytes: r.bytes };
    },
  };
  // `operator`: the fetch above enforces the policy, so the handler's own is not applied (and its 502 bodies, which name the
  // flag to add, are kept). `allowedHosts` is what the adapter has already checked: the handler reads the `Host` header.
  return { ...options, proxy, injectReload: options.liveReload !== undefined, operator: true, allowedHosts: options.allowedHosts ?? ['*'] };
}

/**
 * The Node adapter for the site handler ({@link createSiteResponder}): an HTTP (or HTTPS) server for an
 * immutable Tree. {@link createHandlerServer} with the site handler (and, inside it, the attachment chain of
 * `options.attachments`).
 */
export function createSiteServer(site: Tree | (() => Tree), options: SiteServerOptions = {}): http.Server {
  return createHandlerServer(createSiteResponder(site, handlerOptionsOf(options)), options);
}

/** What a listener hands on: the request as the site handler takes it, answered with a reply and its log note. */
export type SiteResponder = (request: SiteRequest) => Promise<SiteCoreReply>;

/**
 * The listener, for any handler: an HTTP (or HTTPS) server that answers with `respond`. It owns what needs a
 * socket or Node, in this order, before the handler is asked: the IP rules, the connection cap, the `Host`
 * allow-list, basic authentication and the live-reload endpoints (event stream, client script, console and
 * client reports); and around it throttling, `103 Early Hints` and the access log. Everything that decides what
 * a path answers is the handler's. Of `options` it reads only what is its own (`ipRules`, `maxConnectionsPerIp`,
 * `allowedHosts`, `auth`, `liveReload`, `throttle`, `tls`, the logging options) and the options behind the
 * headers of its own answers (`serverId`, `cors`, `noindex`, `isolate`).
 */
export function createHandlerServer(respond: SiteResponder, options: SiteServerOptions = {}): http.Server {
  const base = siteBaseHeaders(options);
  /** Connections over --max-connections-per-ip: they get one 503. */
  const busy = new WeakSet<object>();
  const handler = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    // An identity proof (src/identity.ts): answered here, before IP rules, authentication or routing, and never
    // logged. The proof is bound to this connection's two ends. Over the connection cap it is answered and the
    // connection closed, as the Rust listener does.
    const challenge = req.headers[CHALLENGE_HEADER];
    const serverEnd = canonicalAddress(req.socket.localAddress ?? '', req.socket.localPort ?? 0);
    const clientEnd = canonicalAddress(req.socket.remoteAddress ?? '', req.socket.remotePort ?? 0);
    if (options.identityKey !== undefined && isChallenge(challenge) && serverEnd !== undefined && clientEnd !== undefined) {
      const id = options.serverId ?? '';
      const h: Record<string, string> = { 'cache-control': 'no-store' };
      if (id !== '' && isHeaderText(id)) h['x-sitefile-server'] = id;
      h[PROOF_HEADER] = identityProof(options.identityKey, id, challenge, serverEnd, clientEnd);
      if (busy.has(req.socket)) h.connection = 'close';
      res.writeHead(204, h);
      res.end();
      return;
    }
    const started = process.hrtime.bigint();
    const method = req.method ?? 'GET';
    /** A non-loopback client of a server with client info: its address and device go into the access log. */
    const shared = !!options.clientInfo && !isLoopbackAddress(req.socket.remoteAddress ?? '');
    const target = req.url ?? '/';
    const url = originForm(target);
    /**
     * Write a response: `headers` are final (the base headers included). A body is bytes or a stream;
     * `bytes` and `note` are what the access log reports; `quiet` keeps the line out of it.
     */
    const send = (status: number, headers: Record<string, string | string[]>, body: Uint8Array | ReadableStream<Uint8Array> | null, bytes: number, note: string, quiet: boolean): void => {
      // 103 Early Hints before an HTML page whose `Link` (from `_headers`) preloads or preconnects.
      const link = headers.link;
      const html = String(headers['content-type'] ?? '').startsWith('text/html');
      if (status === 200 && method === 'GET' && html && typeof link === 'string' && (req.httpVersionMajor > 1 || req.httpVersionMinor >= 1)) {
        const hints = earlyHints(link);
        if (hints.length > 0) res.writeEarlyHints({ link: hints });
      }
      const t = options.throttle;
      if (t === undefined) {
        res.writeHead(status, headers);
        if (body === null) res.end();
        else if (body instanceof Uint8Array) res.end(body);
        else pipeline(Readable.fromWeb(body as import('node:stream/web').ReadableStream<Uint8Array>), res, () => undefined);
      } else {
        // --throttle: wait the latency, then send the body in 100 ms slices of the bandwidth.
        const slice = Math.max(1, Math.floor(t.bytesPerSecond / 10));
        setTimeout(() => {
          void (async () => {
            res.writeHead(status, headers);
            if (body === null) return void res.end();
            // The body is taken a slice at a time (views of the handler's chunks): a large file is never copied whole.
            const reader = body instanceof Uint8Array ? undefined : body.getReader();
            let held: Uint8Array = body instanceof Uint8Array ? body : new Uint8Array(0);
            /** Read until a chunk is held (or the body is over: nothing held). */
            const fill = async (): Promise<void> => {
              while (held.byteLength === 0 && reader !== undefined) {
                const next = await reader.read();
                if (next.done) return;
                held = next.value;
              }
            };
            const take = async (): Promise<Uint8Array[]> => {
              const parts: Uint8Array[] = [];
              let have = 0;
              while (have < slice) {
                await fill();
                if (held.byteLength === 0) break;
                const part = held.subarray(0, slice - have);
                held = held.subarray(part.byteLength);
                parts.push(part);
                have += part.byteLength;
              }
              return parts;
            };
            const next = async (): Promise<void> => {
              if (res.destroyed) return void reader?.cancel().catch(() => undefined);
              const parts = await take();
              if (parts.length === 0) return void res.end();
              for (const part of parts) res.write(part);
              await fill();
              if (held.byteLength === 0) res.end();
              else setTimeout(() => void next(), 100);
            };
            await next();
          })();
        }, t.latencyMs);
      }
      const ms = Number((process.hrtime.bigint() - started) / 1000n) / 1000;
      if (quiet) return;
      // `servers` probes carry the server's own id; they would only clutter the access log.
      if (options.serverId !== undefined && req.headers['x-sitefile-probe'] === options.serverId) return;
      if (options.quiet) return;
      const range = headers['content-range'];
      options.log?.(
        accessLogLine(options.logFormat ?? 'text', {
          ts: new Date().toISOString(),
          method,
          target,
          status,
          bytes,
          ms,
          ...(range !== undefined ? { range: String(range) } : {}),
          ...(options.logIp || shared ? { remote: req.socket.remoteAddress ?? '' } : {}),
          ...(shared ? { device: deviceOf(req.headers['user-agent']) } : {}),
          ...(note !== '' ? { note } : {}),
          ...(options.logIp ? { remote: req.socket.remoteAddress ?? '' } : {}),
        }),
      );
    };
    /** An answer of the adapter itself (a refusal, a live-reload endpoint). */
    const finish = (status: number, headers: Record<string, string | number | string[]>, body: Uint8Array | string | undefined, quiet = false): void => {
      const buf = body === undefined ? undefined : typeof body === 'string' ? Buffer.from(body) : body;
      const out: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries({ ...base, ...headers })) out[k] = typeof v === 'number' ? String(v) : v;
      const bytes = buf !== undefined && method !== 'HEAD' && status !== 304 ? buf : undefined;
      send(status, out, bytes ?? null, bytes?.byteLength ?? 0, '', quiet);
    };
    const page = (status: number, html: string, extra: Record<string, string> = {}): void =>
      finish(status, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(html), ...extra }, html);

    if (!ipAllowed(options.ipRules, req.socket.remoteAddress ?? '')) return page(403, FORBIDDEN_PAGE);
    if (busy.has(req.socket)) return finish(503, { 'retry-after': '1', 'content-length': 0, connection: 'close' }, undefined);
    // DNS rebinding: a page on another name must not read this server (before anything else).
    const hostHeader = req.headers.host;
    if (!hostAllowed(options.allowedHosts, hostHeader)) return page(403, FORBIDDEN_HOST_PAGE);
    // Basic authentication covers everything, the live-reload endpoints too.
    if (options.auth !== undefined && !options.auth.allows(req.headers.authorization)) {
      return page(401, UNAUTHORIZED_PAGE, { 'www-authenticate': 'Basic realm="sitefile", charset="UTF-8"' });
    }

    const live = options.liveReload;
    if (live && url.split(/[?#]/, 1)[0] === CONSOLE_PATH) {
      // Browser console messages (the client script sends them; not access-logged).
      if (method !== 'POST') return finish(405, { allow: 'POST', 'content-length': 0 }, undefined, true);
      if (!isSameOriginPost(req.headers)) return finish(403, { 'content-length': 0 }, undefined, true);
      const chunks: Buffer[] = [];
      let size = 0;
      let tooBig = false;
      req.on('data', (c: Buffer) => {
        size += c.byteLength;
        if (size > MAX_CONSOLE_BODY) tooBig = true;
        else chunks.push(c);
      });
      req.on('end', () => {
        if (tooBig) return finish(413, { 'content-length': 0, connection: 'close' }, undefined, true);
        const lines = consoleLines(Buffer.concat(chunks).toString('utf8'), live.console);
        if (lines === undefined) return finish(400, { 'content-length': 0 }, undefined, true);
        if (lines.length > 0) {
          const admitted = live.admitConsole(Date.now());
          if (admitted.notice !== undefined) options.log?.(admitted.notice);
          if (admitted.ok) for (const l of lines) options.log?.(l);
        }
        finish(204, {}, undefined, true);
      });
      return;
    }
    if (live?.sync !== undefined && url.split(/[?#]/, 1)[0] === CLIENT_PATH) {
      // --sync: a page's location report (the client script sends it; not access-logged).
      if (method !== 'POST') return finish(405, { allow: 'POST', 'content-length': 0 }, undefined, true);
      if (!isSameOriginPost(req.headers)) return finish(403, { 'content-length': 0 }, undefined, true);
      const chunks: Buffer[] = [];
      let size = 0;
      let tooBig = false;
      req.on('data', (c: Buffer) => {
        size += c.byteLength;
        if (size > MAX_CLIENT_BODY) tooBig = true;
        else chunks.push(c);
      });
      req.on('end', () => {
        if (tooBig) return finish(413, { 'content-length': 0, connection: 'close' }, undefined, true);
        const r = parseClientReport(Buffer.concat(chunks).toString('utf8'));
        if (r === undefined) return finish(400, { 'content-length': 0 }, undefined, true);
        const done = live.report(r, Date.now(), options.logFormat ?? 'text');
        if (done.log !== undefined) options.log?.(done.log);
        finish(done.status, done.status === 204 ? {} : { 'content-length': 0 }, undefined, true);
      });
      return;
    }
    if (live?.sync !== undefined && url.split(/[?#]/, 1)[0] === CLIENTS_PATH) {
      // --sync: the connected pages, for Sitefile Desktop and other local tools (not access-logged).
      if (method !== 'GET' && method !== 'HEAD') return finish(405, { allow: 'GET, HEAD', 'content-length': 0 }, undefined, true);
      if (!isOperatorRequest(req.socket.remoteAddress ?? '', req.headers)) return finish(403, { 'content-length': 0 }, undefined, true);
      const json = live.clientsJson();
      return finish(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(json) }, json, true);
    }
    if (method === 'GET' || method === 'HEAD') {
      const q = url.indexOf('?');
      const hash = url.indexOf('#');
      const end = Math.min(q === -1 ? url.length : q, hash === -1 ? url.length : hash);
      const rawPath = url.slice(0, end);
      if (live && rawPath === RELOAD_PATH) {
        if (method === 'HEAD') return finish(200, { ...STREAM_HEADERS }, undefined);
        const id = live.sync !== undefined ? streamClientId(url.slice(rawPath.length).split('#', 1)[0]!) : undefined;
        const client = id !== undefined ? { id, remote: req.socket.remoteAddress ?? '', device: deviceOf(req.headers['user-agent']) } : undefined;
        live.attach(res, base, header(req.headers['last-event-id']), client); // not access-logged: one long request per open page
        return;
      }
      if (live && rawPath === RELOAD_SCRIPT_PATH) {
        // not access-logged either: every page load fetches it
        const js = live.script;
        return finish(200, { 'content-type': 'text/javascript; charset=utf-8', 'content-length': Buffer.byteLength(js) }, js, true);
      }
    }
    const headers = new Headers();
    try {
      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    } catch {
      return page(400, BAD_REQUEST_PAGE);
    }
    void respond({ method, target, headers, remoteAddress: req.socket.remoteAddress }).then(
      (reply) => {
        const r = reply.response;
        const out: Record<string, string | string[]> = {};
        for (const [k, v] of r.headers) out[k] = k in out ? [...[out[k]!].flat(), v] : v;
        send(r.status, out, r.body, reply.bytes, reply.note, false);
      },
      () => {
        if (!res.headersSent) page(500, ERROR_PAGE);
        else res.destroy();
      },
    );
  };

  // HTTPS when a certificate is given (same handler; an https.Server has the http.Server API).
  const server = options.tls
    ? (https.createServer({ cert: Buffer.from(options.tls.cert), key: Buffer.from(options.tls.key) }, handler) as unknown as http.Server)
    : http.createServer(handler);
  const limit = options.maxConnectionsPerIp ?? 0;
  if (limit > 0) {
    const perIp = new Map<string, number>();
    server.on('connection', (socket) => {
      const ip = socket.remoteAddress ?? '';
      if (!options.limitLoopback && isLoopbackAddress(ip)) return;
      const n = (perIp.get(ip) ?? 0) + 1;
      perIp.set(ip, n);
      if (n > limit) busy.add(socket);
      socket.once('close', () => {
        const left = (perIp.get(ip) ?? 1) - 1;
        if (left === 0) perIp.delete(ip);
        else perIp.set(ip, left);
      });
    });
  }
  server.on('clientError', (_err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
    else socket.destroy();
  });
  return server;
}

/** Listen on host:port (port 0 = any free port); EADDRINUSE and friends become E_SERVER. */
export function listen(server: http.Server, host: string, port: number): Promise<{ host: string; port: number }> {
  return new Promise((resolve, reject) => {
    const onError = (e: NodeJS.ErrnoException): void => {
      const why =
        e.code === 'EADDRINUSE'
          ? `port ${port} on ${host} is already in use`
          : e.code === 'EACCES'
            ? `permission denied binding ${host}:${port}`
            : `cannot listen on ${host}:${port}: ${e.message}`;
      reject(new SitefileError('E_SERVER', why, undefined, { cause: e }));
    };
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve({ host, port: (server.address() as AddressInfo).port });
    });
  });
}

export function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

/**
 * The addresses other machines can reach a server bound to all interfaces at: the up, non-loopback
 * interface addresses, IPv4 for `0.0.0.0`, IPv4 then IPv6 for `::` (IPv6 link-local `fe80::/10`
 * left out: it needs a zone), each family sorted as text, without duplicates. Empty for any other bind.
 */
export function networkAddresses(bindHost: string): string[] {
  if (bindHost !== '0.0.0.0' && bindHost !== '::') return [];
  const v4 = new Set<string>();
  const v6 = new Set<string>();
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.internal) continue;
      if (a.family === 'IPv4') v4.add(a.address);
      else if (bindHost === '::' && !/^fe[89ab]/i.test(a.address)) v6.add(a.address.toLowerCase());
    }
  }
  const sorted = (xs: Set<string>): string[] => [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return [...sorted(v4), ...sorted(v6)];
}

/** {@link networkAddresses} as URLs. */
export function networkUrls(bindHost: string, port: number, scheme: 'http' | 'https' = 'http'): string[] {
  return networkAddresses(bindHost).map((a) => formatUrl(a, port, scheme));
}

export function formatUrl(host: string, port: number, scheme: 'http' | 'https' = 'http'): string {
  const shown = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  return `${scheme}://${shown.includes(':') ? `[${shown}]` : shown}:${port}/`;
}
