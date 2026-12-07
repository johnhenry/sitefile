import { SERVER_KEY_ENV, SERVER_KEY_FROM_ENV, serverIdentityKey, serverKeyFor, serverKeyHex } from '../identity.js';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SitefileError } from '../errors.js';
import { findRecipeName, isDefaultRecipeNames, recipeNames, RECIPE_NAMES_ENV } from '../recipe.js';
import { collectBuildArgs } from '../build-args.js';
import { build } from '../executor.js';
import { networkOption } from './network.js';
import { DEFAULT_FETCH_POLICY } from '../resources/types.js';
import { BUILDING_EVENT, closeServer, createSiteResponder, createSiteServer, handlerOptionsOf, type SiteServerOptions, type ServeProxy, errorEvent, formatUrl, jsonLogLine, listen, logLineAsJson, networkUrls, parseCidr, parseMimeFlag, parseMimeTypes, parseThrottle, type Cidr, type Throttle, startedLogLine, type CachePreview, LiveReload, OK_EVENT, parseAllowedHost, reloadEventFor, normalizeBase, safeSegments, normalizeProductionUrl, routingFor, HOST_PROFILES, HTML_HANDLINGS, type HostProfileName, type HtmlHandling, type RoutingProfile, type SyncMode } from '../server.js';
import { attachNumber, attachRecord, attachResolved, attachSuggestions, loadAttachments, parseAttachSpec, suggestionNote, type AttachRecord, type AttachSpec, type ImageSuggestions, type LoadedAttachments } from '../attachments.js';
import { isRunning, loadDirectoryTree, loadServedTree, pidAlive, servedLastModified, ServerRegistry, SITE_RUNTIME, type ServerState, type WatchBuild, loadServedSite, checkSiteFiles, awaitReady } from '../servers.js';
import { BasicAuth, makeVerifier, parseAuthPair, parseHtpasswd, type AuthEntry } from '../serve-auth.js';
import type { Plan } from '../planner.js';
import { Store } from '../store.js';
import { Tree } from '../tree.js';
import { bucketLabel, Buckets, parseBucketSource, type BucketReadCache } from '../bucket.js';
import { followBucket } from '../bucket-follow.js';
import { transformCacheDir } from './cache.js';
import { requireArgs, str, strs, table, usage, usageError, type Command, type ParsedValues } from './common.js';
import { watchMemo } from '../memo.js';
import { pollOption, watchLoop } from './watch.js';
import { CLEAR, KEYS_HELP, KEYS_HINT, openBrowser, openUrl, qrText, readKeys, serveUrls, urlsText } from './serve-keys.js';

const WORKER = fileURLToPath(new URL('./serve-worker.js', import.meta.url));

/**
 * A worker's environment: this process's, its store and its recipe names. The identity key (src/identity.ts) is
 * never in it: with `key`, only `$SITEFILE_SERVER_KEY_FROM=stdin`, and the key goes to the worker's stdin.
 */
function workerEnv(home: string, key: Uint8Array | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, SITEFILE_HOME: home, ...(isDefaultRecipeNames(recipeNames()) ? {} : { [RECIPE_NAMES_ENV]: recipeNames().join(',') }) };
  delete env[SERVER_KEY_ENV];
  delete env[SERVER_KEY_FROM_ENV];
  if (key !== undefined) env[SERVER_KEY_FROM_ENV] = 'stdin';
  return env;
}

/** `-p` value: `port`, `host:port` or `[v6]:port`. Default bind is 127.0.0.1 with a free port. */
export function parsePublish(spec: string | undefined): { host: string; port: number } {
  if (spec === undefined) return { host: '127.0.0.1', port: 0 };
  const m = /^(?:(?:\[([0-9A-Fa-f:]+)\]|([^:[\]]+)):)?([0-9]{1,5})$/.exec(spec);
  if (!m) usage(`-p expects [host:]port, got '${spec}'`);
  const port = Number(m[3]);
  if (port > 65535) usage(`-p: port ${port} is out of range`);
  let host = m[1] ?? m[2] ?? '127.0.0.1';
  if (host === 'localhost') host = '127.0.0.1';
  if (!net.isIP(host)) usage(`-p: host must be an IP address or 'localhost', got '${host}'`);
  return { host, port };
}

const isWildcard = (h: string): boolean => h === '0.0.0.0' || h === '::';

/** `--spa`, `--spa-exclude` and `--spa-fallback` (which implies `--spa`), as server options. */
export function spaOptions(v: ParsedValues): { spa: boolean; spaExclude?: string[]; spaFallback?: string } {
  const exclude = strs(v['spa-exclude']);
  for (const g of exclude) if (!g.startsWith('/')) usage(`--spa-exclude expects a path pattern starting with '/', got '${g}'`);
  const raw = str(v['spa-fallback']);
  let fallback: string | undefined;
  if (raw !== undefined) {
    const segs = safeSegments('/' + raw.replace(/^\/+/, ''));
    if (!segs || segs.length === 0) usage(`--spa-fallback expects a file of the site such as /200.html, got '${raw}'`);
    fallback = '/' + segs.join('/');
  }
  const spa = !!v.spa || fallback !== undefined;
  if (!spa && exclude.length > 0) usage('--spa-exclude needs --spa');
  return { spa, ...(exclude.length > 0 ? { spaExclude: exclude } : {}), ...(fallback !== undefined ? { spaFallback: fallback } : {}) };
}

/** A warning when `--spa-fallback` names a file the site does not have. */
function warnSpaFallback(tree: Tree, fallback: string | undefined, warn: (m: string) => void): void {
  if (fallback !== undefined && !tree.isFile(fallback)) warn(`--spa-fallback ${fallback} is not a file of the site, so navigations to missing paths get 404`);
}

/** `--base`: the path prefix to serve under (`/repo/`), or undefined for `/`. */
export function parseBase(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  const b = normalizeBase(v);
  if (b === undefined) usage(`--base expects a path such as /repo/, got '${v}'`);
  return b === '/' ? undefined : b;
}

/** The URL a server answers at: its origin and `--base`. */
const siteUrl = (host: string, port: number, base: string | undefined, scheme: 'http' | 'https' = 'http'): string => formatUrl(host, port, scheme) + (base ?? '/').slice(1);

/** The path of an EXPORT BASE that is an http(s) URL (`https://user.github.io/repo/` → `/repo/`), else undefined. */
export function exportBasePath(exportBase: string | undefined): string | undefined {
  if (exportBase === undefined || !/^https?:\/\//i.test(exportBase)) return undefined;
  const b = normalizeBase(exportBase);
  return b === '/' ? undefined : b;
}

/** `--rewrite-base <url>`: the production URL, normalized; usage error when it is not an http(s) URL. */
export function parseRewriteBase(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  const u = normalizeProductionUrl(v);
  if (u === undefined) usage(`--rewrite-base expects the production URL such as https://example.com/, got '${v}'`);
  return u;
}

/** A build's production URL (`serve --watch`): its EXPORT BASE when that is an http(s) URL, else the first SITEMAP or FEED BASE. */
export function productionUrl(plan: Plan): string | undefined {
  if (plan.exportBase !== undefined && /^https?:\/\//i.test(plan.exportBase)) return normalizeProductionUrl(plan.exportBase);
  for (const st of plan.stages) for (const op of st.operations) if (op.kind === 'SITEMAP' || op.kind === 'FEED') return normalizeProductionUrl(op.base);
  return undefined;
}

/** `--host-profile` and `--html-handling`, checked: the names, or usage errors. */
export function profileOptions(v: ParsedValues): { hostProfile?: HostProfileName; htmlHandling?: HtmlHandling } {
  const p = str(v['host-profile']);
  const h = str(v['html-handling']);
  if (p !== undefined && !(HOST_PROFILES as readonly string[]).includes(p)) usage(`--host-profile expects one of ${HOST_PROFILES.join(', ')}, got '${p}'`);
  if (h !== undefined && !(HTML_HANDLINGS as readonly string[]).includes(h)) usage(`--html-handling expects one of ${HTML_HANDLINGS.join(', ')}, got '${h}'`);
  return { ...(p !== undefined ? { hostProfile: p as HostProfileName } : {}), ...(h !== undefined ? { htmlHandling: h as HtmlHandling } : {}) };
}


/** `--country`: an ISO 3166-1 alpha-2 code (any case). */
export function parseCountry(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  if (!/^[A-Za-z]{2}$/.test(v)) usage(`--country expects a two-letter country code such as nz, got '${v}'`);
  return v;
}


async function isFile(p: string): Promise<boolean> {
  return fs.stat(p).then((s) => s.isFile(), () => false);
}

/** An archive file source: labelled by its absolute path, stored by its real path. */
export async function archiveSource(arg: string): Promise<{ label: string; source: ServerState['source'] }> {
  const file = path.resolve(arg);
  return { label: file, source: { kind: 'archive', path: await fs.realpath(file).catch(() => file) } };
}

/**
 * A directory or archive file when `arg` looks like a path, else an image reference or ID, else an
 * archive file by that name (`site.zip`). Whether a file is an archive is checked when it is loaded.
 */
export async function resolveSource(store: Store, arg: string): Promise<{ label: string; source: ServerState['source'] }> {
  const bucket = parseBucketSource(arg);
  if (bucket) {
    const buckets = Buckets.open(store);
    await buckets.resolveDirectory(bucket.name, bucket.prefix === undefined ? [] : bucket.prefix.split('/'));
    return { label: bucketLabel(bucket.name, bucket.prefix), source: { kind: 'bucket', name: bucket.name, ...(bucket.prefix !== undefined ? { prefix: bucket.prefix } : {}) } };
  }
  if (/^(\.\.?|~.*|\.\.?\/.*|\/.*|.*\/)$/.test(arg)) {
    const dir = path.resolve(arg);
    if (await isFile(dir)) return archiveSource(arg);
    const st = await fs.stat(dir).catch(() => undefined);
    if (!st?.isDirectory()) throw new SitefileError('E_NOT_FOUND', `'${arg}' is not a directory or a file`);
    return { label: dir, source: { kind: 'dir', path: await fs.realpath(dir) } };
  }
  try {
    return { label: arg, source: { kind: 'image', imageId: await store.resolve(arg) } };
  } catch (e) {
    if (e instanceof SitefileError && e.code === 'E_NOT_FOUND' && (await fs.stat(arg).then((s) => s.isDirectory(), () => false))) {
      throw new SitefileError('E_NOT_FOUND', `${e.message} (to serve the directory, write ./${arg})`);
    }
    if (await isFile(arg)) return archiveSource(arg);
    throw e;
  }
}

function waitForSignal(): Promise<string> {
  return new Promise((resolve) => {
    process.once('SIGINT', () => resolve('SIGINT'));
    process.once('SIGTERM', () => resolve('SIGTERM'));
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Spawn the detached worker for `state` and wait until it listens (or fails). */
async function startDetached(reg: ServerRegistry, state: ServerState): Promise<ServerState> {
  const log = await fs.open(state.logFile, 'a', 0o600);
  const key = reg.identityKey ?? serverIdentityKey();
  const child = spawn(process.execPath, [WORKER, state.id], {
    detached: true,
    stdio: [key === undefined ? 'ignore' : 'pipe', log.fd, log.fd],
    // The recipe names of this process reach the worker, which is another process.
    env: workerEnv(reg.store.home, key),
  });
  if (key !== undefined && child.stdin) {
    // A write that fails (the worker is gone already) shows as the worker's own failure.
    child.stdin.on('error', () => {});
    child.stdin.end(`${serverKeyHex(serverKeyFor(key, state.id))}\n`);
  }
  await log.close();
  let exited = false;
  child.once('exit', () => (exited = true));
  child.once('error', () => (exited = true));
  const up = await awaitReady(
    () => reg.read(state.id),
    () => exited,
    () => child.kill('SIGKILL'),
    // A build context is ready after its first build (#354), which may take a while.
    state.watch && state.build !== undefined ? { timeoutMs: 120_000 } : {},
  );
  child.unref();
  return up;
}

const run: Command = {
  name: 'serve',
  summary: 'serve an image, directory, archive file or bucket over HTTP',
  usage: 'serve [--name n] [-p [host:]port] [-d] [--spa] <ref|id|./dir|file|bucket:name[/prefix]>  |  serve [-d] --watch [options] [context]',
  description:
    'Serve an image from the local store, a directory (paths starting with ./, ../ or /), or an archive file over HTTP:\nzip, tar, tar.gz, wbn, or an OCI archive as build -o x.oci.tar and save write it (the format is read from the\nbytes). A directory or archive is a snapshot read at start. A bucket (bucket:<name>[/prefix], see "sitefile bucket --help") is followed: a request made after its files change sees the new ones. GET and HEAD only; no directory listings.\nBinds 127.0.0.1 on a free port unless -p is given;\n0.0.0.0 is bound only when you pass it explicitly. Foreground by default (Ctrl-C stops it); -d detaches and\nrecords the server for servers, server stop, rm, logs and restart.\n\nWith --watch the argument is a build context (default .): its Sitefile is built in memory and served, rebuilt\nwhen the context, the Sitefile or a --build-arg-file changes, and open pages reload after each good rebuild\n(page loads get a small script, /__sitefile/reload.js). A failed rebuild keeps serving the last\ngood build. Nothing is written to the context except Sitefile.lock. A directory with no Sitefile (and no -f,\n--target or --build-arg*) is served as it is and re-read on change. When only stylesheets changed, pages\nswap them in place. With -d the detached server does the same (a build context or a plain directory) and keeps\nthe build and page options in its record; pages left open across server restart reload once it is back.',
  flags: [
    '--name <n>        name for the server (-d only; default site-<6 hex>)',
    '-p, --publish <[host:]port>  address to bind (default 127.0.0.1, a free port)',
    '-d, --detach      run in the background and print the server ID',
    '--cors            Access-Control-Allow-Origin: * on every response and OPTIONS preflights (204)',
    '--isolate         cross-origin isolation headers (COOP same-origin, COEP, CORP same-origin) on every response',
    '--coep <require-corp|credentialless>  the Cross-Origin-Embedder-Policy of --isolate (default require-corp)',
    '--max-age <secs>  preview production caching: Cache-Control: public, max-age=<secs> on files other than HTML',
    '--immutable       add immutable to the --max-age value (fingerprinted assets)',
    '--max-age-html <secs>        Cache-Control: public, max-age=<secs> on HTML pages too (default: they keep no-cache)',
    '--log-format <text|json>     access-log lines as text (default) or one JSON object per line (a stable format; docs/CLI.md)',
    '--log-ip          add the client address to access-log lines',
    '--quiet           no access-log lines',
    '--auth <user:password>       require HTTP basic authentication (repeatable; or SITEFILE_SERVE_AUTH); only a hash is stored',
    '--auth-file <htpasswd>       users from an htpasswd file ({SHA} or bcrypt: htpasswd -s or -B)',
    '--max-connections-per-ip <n> open connections one non-loopback client may hold (default 0: no limit; 503 over it)',
    '--random-route    serve the site only under a random secret path (printed in the URL)',
    '--allow-ip <cidr>            only answer clients in this block (repeatable; loopback is always allowed)',
    '--deny-ip <cidr>             refuse clients in this block (repeatable; checked first)',
    '--stop-after <n>[s|m|h|d]    stop the server after this long (not with --watch)',
    '--tls-cert <pem>  serve HTTPS with this certificate chain (with --tls-key; or SITEFILE_TLS_CERT)',
    '--tls-key <pem>   the private key of --tls-cert (or SITEFILE_TLS_KEY); read at start, never copied',
    '--compress        gzip text, JSON, SVG, wasm ... files (1 KiB or more) on the fly (precompressed .br/.gz are always used)',
    '--throttle <3g|slow-3g|kbit[/ms]>  limit response bandwidth and add latency (e.g. 400/400)',
    '--mime <ext=type>            serve files with this extension as this content type (repeatable; before the built-in table)',
    '--mime-file <mime.types>     content types from an nginx or Apache mime.types file (--mime wins)',
    '--allowed-host <name>        also answer requests for this Host (repeatable; .example.com: and subdomains; *: any)',
    '--proxy </prefix=url>        forward GET/HEAD under /prefix to url + the rest of the path (repeatable; its host is allowed)',
    '--allow-hosts <hosts>        hosts _redirects proxy rules (200 to a URL) may reach (repeatable; also $SITEFILE_ALLOW_HOSTS)',
    '--deny-hosts <hosts>         hosts never proxied to; beats --allow-hosts and --proxy (also $SITEFILE_DENY_HOSTS)',
    '--allow-http                 proxy to plain http:// URLs',
    '--allow-private-network      proxy to loopback/private addresses (localhost:3000 needs it)',
    '--connect-timeout <ms>       proxy connect time limit; --read-timeout <ms>: longest wait for data',
    '--read-timeout <ms>          (see --connect-timeout)',
    '--spa             answer page navigations to missing paths with the nearest 200.html or index.html',
    '--spa-exclude <glob>         paths that never fall back to the app shell (* matches anything; repeatable)',
    '--spa-fallback <path>        the file every --spa fallback serves, e.g. /app.html (implies --spa)',
    '--base <path>     serve the site under this path, e.g. /repo/ for a GitHub Pages project site (--watch: default the EXPORT BASE URL\'s path)',
    '--rewrite-base <url>         replace this production URL with the local one in served HTML, CSS and XML (--watch: on by default, from EXPORT/SITEMAP/FEED BASE)',
    '--no-rewrite-base            --watch: leave production URLs as they are',
    '--host-profile <host>        route like netlify, cloudflare, vercel, github-pages or firebase (clean URLs, site files, 404s)',
    '--html-handling <mode>       auto, force-slash, drop-slash or none: canonical page URLs (Cloudflare\'s modes)',
    '--country <code>  the country _redirects Country= conditions match (there is no geolocation locally)',
    '--strict-site-files  refuse to serve when a _redirects or _headers line would be ignored',
    '--attach <module.wasm>[@sha256:<digest>][,option=value...][:<config>]  run this attachment on every request (repeatable, in order; docs/CLI.md "Attachments")',
    '--attach-memory <MiB>        linear memory an attachment may use per call (default 64)',
    '--attach-timeout <ms>        time one call of an attachment may take (default 50)',
    '--max-bytes <n>  a bucket: most bytes it may hold in memory (default 2147483648; a larger bucket is an error)',
    '--keep-os-metadata  serve __MACOSX, ._*, Thumbs.db and desktop.ini of a directory or archive (default: skipped)',
    '--open[=<path>]   open the site (at <path>) in the browser once it is served ($BROWSER, else the system default)',
    '--qr              print a QR code of the network URL (with -p 0.0.0.0:...), else of the local URL',
    '--watch           build the context, serve it, rebuild on change and live-reload pages (also with -d)',
    '-f, --file <path>            Sitefile path (--watch; default <context>/Sitefile)',
    '--target <stage>             build up to this stage and serve its whole tree (--watch)',
    '--build-arg <NAME=value>     set an ARG (--watch; repeatable)',
    '--build-arg-file <path>      read ARGs from a .json, .yaml/.yml or .env file (--watch; repeatable)',
    '--no-cache        do not use the TRANSFORM result cache (--watch)',
    '--no-lockfile     do not read or write Sitefile.lock (--watch)',
    '--keep-service-workers       do not unregister service workers and clear caches before a reload (--watch)',
    '--poll            poll for changes (every 1000 ms) instead of file system events (--watch, -d --watch)',
    '--poll-interval <ms>         poll every <ms> milliseconds (--watch, -d --watch; implies --poll)',
    '--no-css-inject   reload the page when only stylesheets changed, instead of swapping them (--watch)',
    '--console         also forward console.log/info from pages to the log, not only errors and warnings (--watch)',
    '--no-overlay      no Rebuilding badge or build-error overlay in pages (--watch)',
    '--navigate-to-changed        after a rebuild that changed one page, open pages go to it (--watch)',
    '--reload [full|morph]        morph (default): update a page in place when only HTML changed; full: always reload (--watch); without --watch (also -d): pages left open reload after a restart',
    '--sync[=scroll]   open pages report where they are and follow each other\'s navigation (=scroll: and scrolling) (--watch, -d --watch)',
  ],
  options: {
    name: { type: 'string' },
    publish: { type: 'string', short: 'p' },
    detach: { type: 'boolean', short: 'd' },
    spa: { type: 'boolean' },
    'spa-exclude': { type: 'string', multiple: true },
    'spa-fallback': { type: 'string' },
    base: { type: 'string' },
    'host-profile': { type: 'string' },
    'html-handling': { type: 'string' },
    'rewrite-base': { type: 'string' },
    'no-rewrite-base': { type: 'boolean' },
    country: { type: 'string' },
    'strict-site-files': { type: 'boolean' },
    attach: { type: 'string', multiple: true },
    'attach-memory': { type: 'string' },
    'attach-timeout': { type: 'string' },
    'keep-os-metadata': { type: 'boolean' },
    'max-bytes': { type: 'string' },
    'allowed-host': { type: 'string', multiple: true },
    proxy: { type: 'string', multiple: true },
    'allow-hosts': { type: 'string', multiple: true },
    'deny-hosts': { type: 'string', multiple: true },
    'allow-http': { type: 'boolean' },
    'allow-private-network': { type: 'boolean' },
    'connect-timeout': { type: 'string' },
    'read-timeout': { type: 'string' },
    cors: { type: 'boolean' },
    open: { type: 'string' },
    qr: { type: 'boolean' },
    isolate: { type: 'boolean' },
    coep: { type: 'string' },
    'max-age': { type: 'string' },
    immutable: { type: 'boolean' },
    'max-age-html': { type: 'string' },
    'log-format': { type: 'string' },
    'log-ip': { type: 'boolean' },
    quiet: { type: 'boolean' },
    auth: { type: 'string', multiple: true },
    'auth-file': { type: 'string' },
    'max-connections-per-ip': { type: 'string' },
    'random-route': { type: 'boolean' },
    'allow-ip': { type: 'string', multiple: true },
    'deny-ip': { type: 'string', multiple: true },
    'stop-after': { type: 'string' },
    // Hidden (conformance): answer the requests on stdin with the site handler and exit.
    'respond-stdin': { type: 'boolean' },
    'tls-cert': { type: 'string' },
    compress: { type: 'boolean' },
    throttle: { type: 'string' },
    mime: { type: 'string', multiple: true },
    'mime-file': { type: 'string' },
    'tls-key': { type: 'string' },
    watch: { type: 'boolean' },
    file: { type: 'string', short: 'f' },
    target: { type: 'string' },
    'build-arg': { type: 'string', multiple: true },
    'build-arg-file': { type: 'string', multiple: true },
    'no-cache': { type: 'boolean' },
    'no-lockfile': { type: 'boolean' },
    'keep-service-workers': { type: 'boolean' },
    poll: { type: 'boolean' },
    'poll-interval': { type: 'string' },
    'no-css-inject': { type: 'boolean' },
    console: { type: 'boolean' },
    'no-overlay': { type: 'boolean' },
    'navigate-to-changed': { type: 'boolean' },
    reload: { type: 'string' },
    sync: { type: 'string' },
  },
  async run(v, pos) {
    if (v['respond-stdin']) refuseWithRespondStdin(v);
    // A bucket is followed on its own; `--watch` on one only adds live reload, as `--reload` does.
    if (v.watch && pos[0]?.startsWith('bucket:')) {
      for (const f of WATCH_ONLY) if (v[f] !== undefined && v[f] !== false) usage(`--${f} does not apply to a bucket: the server follows it on its own (--watch only turns on live reload, like --reload)`);
      v.watch = false;
      v.reload ??= '';
    }
    if (v.watch && !v.detach) return serveWatch(v, pos);
    // `-d --watch`: a plain directory re-read on change, or a build context built and rebuilt on change,
    // by the detached worker (with live reload).
    const watchDetached = !!v.watch;
    if (!watchDetached) for (const f of WATCH_ONLY) if (v[f] !== undefined) usage(`--${f} needs --watch`);
    if (watchDetached) requireArgs(pos, 0, 1, 'a directory');
    else requireArgs(pos, 1, 1, 'an image reference, ./directory, archive file or bucket:name');
    const pollMs = watchDetached ? pollOption(!!v.poll, str(v['poll-interval'])) : undefined;
    const sync = watchDetached ? syncOf(v) : undefined;
    // `--reload` without --watch: the live-reload script and stream, so pages reload after a restart.
    const reload = reloadOf(v);
    const bind = parsePublish(str(v.publish));
    const allowedHosts = allowedHostsOf(v);
    const isolate = isolateOf(v);
    const cache = cacheOf(v);
    const logging = loggingOf(v);
    const auth = await authOf(v, bind.host);
    const perIp = perIpOf(v);
    const sharing = sharingOf(v, bind.host);
    const tls = await tlsOf(v);
    const throttle = throttleOf(v);
    const mime = await mimeOf(v);
    const spa = spaOptions(v);
    const base = sharing.randomBase ?? parseBase(str(v.base));
    const rewriteBase = parseRewriteBase(str(v['rewrite-base']));
    const profiles = profileOptions(v);
    const profile = routingFor(profiles);
    const country = parseCountry(str(v.country));
    const strictSiteFiles = !!v['strict-site-files'];
    const name = str(v.name);
    if (name !== undefined && !v.detach) usage('--name needs -d (only detached servers are tracked)');
    const store = await Store.open();
    const resolved = watchDetached ? await watchedDirectory(pos[0] ?? '.') : await resolveSource(store, pos[0] as string);
    const label = resolved.label;
    let source = resolved.source;
    const maxBytes = str(v['max-bytes']);
    if (maxBytes !== undefined) {
      if (source.kind !== 'bucket') usage('--max-bytes is for a bucket (bucket:<name>)');
      if (!/^[0-9]{1,15}$/.test(maxBytes) || Number(maxBytes) < 1) usage(`--max-bytes expects a number of bytes (at least 1), got '${maxBytes}'`);
      source = { ...source, maxBytes: Number(maxBytes) };
    }
    const watchRecord = watchDetached ? await detachedWatchOf(v, source) : {};
    if (isWildcard(bind.host)) process.stderr.write(`warning: binding ${bind.host}: the site will be reachable from other machines\n`);

    const keepOsMetadata = !!v['keep-os-metadata'];
    const warn = (m: string): void => void process.stderr.write(`warning: ${m}\n`);
    if (!v.detach) {
      const bucketCache: BucketReadCache = new Map(); // a bucket server's files read so far (reloads read only what changed)
      const { tree, content, close } = await loadServedSite(store, source, { keepOsMetadata, warn, bucketCache });
      if (profile?.siteFiles !== false) checkSiteFiles(tree, strictSiteFiles, warn, content);
      warnSpaFallback(tree, spa.spaFallback, warn);
      let modified = await servedLastModified(store, source);
      let current = tree;
      const proxy = proxyOption(v);
      const live = reload !== undefined ? new LiveReload({ reload }) : undefined;
      // `--respond-stdin` prints its answers on standard output: an attachment's failure goes to standard error there.
      const attached = await attachmentsOf(v, warn, v['respond-stdin'] ? (l) => void process.stderr.write(`${l}\n`) : logWriter(logging), await imageSuggestions(store, source, tree));
      const siteOptions: SiteServerOptions = { ...(attached ? { attachments: attached.chain } : {}), ...(live ? { liveReload: live, warn } : {}), allowedHosts, proxy, cors: !!v.cors, ...(isolate ? { isolate } : {}), ...(cache ? { cache } : {}), ...logging, ...(auth.server ? { auth: auth.server } : {}), ...perIp, ...sharing.server, ...(tls.server ? { tls: tls.server } : {}), compress: !!v.compress, ...(throttle ? { throttle: throttle.limits } : {}), ...(mime ? { mime } : {}), lastModified: () => modified, log: logWriter(logging), ...(content ? { content } : {}), ...(country !== undefined ? { country } : {}), ...spa, ...(base !== undefined ? { base } : {}), ...(rewriteBase !== undefined ? { rewriteBase } : {}), ...(profile ? { profile } : {}), devNotFound: !isWildcard(bind.host) };
      if (v['respond-stdin']) {
        await respondStdin(() => current, siteOptions);
        attached?.close();
        close();
        return 0;
      }
      const server = createSiteServer(() => current, siteOptions);
      const addr = await listen(server, bind.host, bind.port);
      if (logging.logFormat === 'json') process.stdout.write(`${startedLogLine(new Date().toISOString(), label, tree.size, siteUrl(addr.host, addr.port, base, tls.scheme))}\n`);
      else process.stdout.write(`Serving ${label} (${tree.size} files) at ${siteUrl(addr.host, addr.port, base, tls.scheme)}  (Ctrl-C to stop)\n${networkLines(addr.host, addr.port, base, tls.scheme)}${throttleLine(throttle?.spec)}`);
      const unfollow =
        source.kind === 'bucket'
          ? followBucket(store, source, {
              reload: async () => {
                const next = await loadServedSite(store, source, { keepOsMetadata, warn, bucketCache });
                if (next.tree.digest() === current.digest()) return;
                if (profile?.siteFiles !== false) checkSiteFiles(next.tree, strictSiteFiles, warn, next.content);
                const event = live ? (reloadEventFor(current, next.tree, true, false) ?? OK_EVENT) : undefined;
                current = next.tree;
                modified = await servedLastModified(store, source);
                if (event !== undefined) live?.send(event);
                process.stdout.write(`Re-read ${label} (${current.size} files)\n`);
              },
              onError: (e) => warn(`${label}: ${e instanceof SitefileError ? `error[${e.code}]: ${e.message}` : (e as Error).message}; serving the last good copy`),
            })
          : undefined;
      const quit = await terminal(v, addr, base, tls.scheme, warn, async () => {
        if (source.kind !== 'dir') {
          process.stdout.write(`Nothing to re-read: ${label} is ${source.kind === 'image' ? 'an image' : source.kind === 'bucket' ? 'a bucket, followed on its own' : 'an archive file'}; ${source.kind === 'bucket' ? 'changes are picked up within a second' : 'start serve again to read it again'}\n`);
          return;
        }
        const next = await loadServedSite(store, source, { keepOsMetadata, warn });
        checkSiteFiles(next.tree, false, warn, next.content);
        current = next.tree;
        next.close();
        process.stdout.write(`Re-read ${label} (${current.size} files)\n`);
      });
      const stop = sharing.stopAfter;
      const timer = stop === undefined ? undefined : new Promise<string>((r) => setTimeout(() => r('stop-after'), stop.seconds * 1000).unref());
      const why = await Promise.race([waitForSignal(), quit.promise.then(() => 'quit'), ...(timer ? [timer] : [])]);
      if (why === 'stop-after') process.stdout.write(`Stopping: --stop-after ${stop!.text} reached\n`);
      quit.stop();
      unfollow?.();
      await closeServer(server);
      attached?.close();
      close();
      return 0;
    }

    if (v.open !== undefined || v.qr) usage('--open and --qr are for a server in the foreground, not -d');
    // The worker loads and checks them when it starts (#374): a refused module is the error of `serve -d`, and its
    // warnings and notes go to the server's log.
    const attach = attachOptions(v);
    const attachRecords = attach.specs.map((a) => attachRecord(attachResolved(a, process.cwd()), true));
    const reg = await ServerRegistry.open(store);
    for (const f of PROXY_FLAGS) if (v[f] !== undefined) usage(`--${f} is for a server in the foreground (or --watch), not -d`);
    const up = await serveDetached(reg, { label, source, name, bind, keepOsMetadata, allowedHosts, cors: !!v.cors, ...(isolate ? { isolate } : {}), ...(cache ? { cache } : {}), ...logging, ...auth.record, ...perIp, ...sharing.record, ...tls.record, ...(v.compress ? { compress: true } : {}), ...(throttle ? { throttle: throttle.spec } : {}), ...(mime ? { mime: Object.fromEntries(mime) } : {}), country, strictSiteFiles, ...spa, base, rewriteBase, ...profiles, ...(watchDetached ? { watch: true, pollMs, sync } : {}), ...(reload !== undefined ? { reload } : {}), ...watchRecord, ...(attachRecords.length > 0 ? { attach: attachRecords } : {}), attachMemory: attach.memoryMiB, attachTimeout: attach.timeoutMs }, warn);
    process.stdout.write(`Started ${up.name} (${up.id}) serving ${label} at ${siteUrl(up.host, up.port, up.base, up.tlsCert ? 'https' : 'http')}\n${networkLines(up.host, up.port, up.base, up.tlsCert ? 'https' : 'http')}${throttleLine(up.throttle)}`);
    return 0;
  },
};

/** `--attach`, `--attach-memory`, `--attach-timeout`, parsed: the specs as written and the two defaults. Rust twin: `attach_options`. */
export function attachOptions(v: ParsedValues): { specs: AttachSpec[]; memoryMiB: number | undefined; timeoutMs: number | undefined } {
  const memory = str(v['attach-memory']);
  const timeout = str(v['attach-timeout']);
  const memoryMiB = memory === undefined ? undefined : attachNumber('--attach-memory', 'a number of MiB', 4096, memory);
  const timeoutMs = timeout === undefined ? undefined : attachNumber('--attach-timeout', 'a number of milliseconds', 600000, timeout);
  const given = (v.attach as string[] | undefined) ?? [];
  if (given.length === 0 && (memory !== undefined || timeout !== undefined)) usage(`--attach-${memory !== undefined ? 'memory' : 'timeout'} needs --attach`);
  return { specs: given.map(parseAttachSpec), memoryMiB, timeoutMs };
}

/** A record entry as `servers --json` shows it: without `config`, which may hold keys. */
function withoutConfig(r: AttachRecord): AttachRecord {
  const { config: _config, ...shown } = r;
  return shown;
}

/**
 * `--attach`, `--attach-memory`, `--attach-timeout`: the attachments of a foreground server, loaded and checked
 * (a module that is refused stops the server from starting); undefined without `--attach`.
 */
async function attachmentsOf(v: ParsedValues, warn: (m: string) => void, log: (line: string) => void, image?: ImageSuggestions): Promise<LoadedAttachments | undefined> {
  const { specs, memoryMiB, timeoutMs } = attachOptions(v);
  return attachmentsFrom(specs, { memoryMiB, timeoutMs, warn, note: (m) => void process.stderr.write(`note: ${m}\n`), log, image });
}

/**
 * The attachments of `specs`, loaded and checked, and a `note:` for each suggestion of the image that was not asked
 * for (the foreground server and the detached worker). Rust twin: `attachments_from`.
 */
export async function attachmentsFrom(
  specs: readonly AttachSpec[],
  o: { memoryMiB: number | undefined; timeoutMs: number | undefined; warn: (m: string) => void; note: (m: string) => void; log: (line: string) => void; image: ImageSuggestions | undefined },
): Promise<LoadedAttachments | undefined> {
  const loaded = specs.length === 0 ? undefined : await loadAttachments(specs, { memoryMiB: o.memoryMiB, timeoutMs: o.timeoutMs, warn: o.warn, log: o.log, image: o.image });
  // What the image suggests and was not asked for: said, never applied.
  for (const s of o.image === undefined ? [] : attachSuggestions(o.image.labels)) {
    if (!loaded?.list.some((a) => a.suggested && a.name === s.name)) o.note(suggestionNote(s));
  }
  return loaded;
}

/** The labels and files of a served image, for the attachments it suggests; undefined for any other source. */
export async function imageSuggestions(store: Store, source: ServerState['source'], tree: Tree): Promise<ImageSuggestions | undefined> {
  if (source.kind !== 'image') return undefined;
  const { config } = await store.details(source.imageId);
  return { labels: config.labels, read: (p) => tree.get(p)?.bytes };
}

/**
 * `--respond-stdin` has no listener, so what belongs to one is a usage error, not something silently ignored (or, for `-d`,
 * a real server): detaching, watching, a bind address, TLS and authentication. The same refusal as the Rust CLI's.
 */
function refuseWithRespondStdin(v: ParsedValues): void {
  for (const [flag, shown] of [['detach', '-d'], ['watch', '--watch'], ['publish', '-p'], ['tls-cert', '--tls-cert'], ['tls-key', '--tls-key'], ['auth', '--auth'], ['auth-file', '--auth-file']] as const) {
    if (v[flag] !== undefined && v[flag] !== false) usage(`--respond-stdin answers without a listener: it takes no ${shown}`);
  }
}

/**
 * The hidden `serve --respond-stdin` (conformance, see conformance/servers.mjs): read a JSON array of requests
 * (`{ method, target, headers }`) from stdin, answer each with the site handler alone (no listener, no `Host`
 * check, no authentication) and print a JSON array of `{ status, headers: [[name, value]...], body: <base64> }`.
 * The Rust twin is `respond_stdin` in rust/src/cli/servers.rs.
 */
async function respondStdin(site: () => Tree, options: SiteServerOptions): Promise<void> {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  const bad = (): never => usage('--respond-stdin expects a JSON array of requests ({ method, target, headers }) on stdin');
  let requests: unknown;
  try {
    requests = JSON.parse(text);
  } catch {
    bad();
  }
  if (!Array.isArray(requests) || requests.some((r) => typeof r !== 'object' || r === null || Array.isArray(r))) bad();
  const respond = createSiteResponder(site, handlerOptionsOf(options));
  const answers: Array<{ status: number; headers: Array<[string, string]>; body: string }> = [];
  for (const r of requests as Array<{ method?: string; target?: string; headers?: Record<string, string> }>) {
    const { response } = await respond({ method: r.method ?? 'GET', target: r.target ?? '/', headers: new Headers(r.headers ?? {}) });
    answers.push({ status: response.status, headers: [...response.headers], body: Buffer.from(await response.arrayBuffer()).toString('base64') });
  }
  process.stdout.write(`${JSON.stringify(answers)}\n`);
}

/** What a detached server serves and how (`serve -d`, `sitefile up`). */
export interface DetachedServe {
  readonly label: string;
  readonly source: ServerState['source'];
  readonly name?: string | undefined;
  readonly bind: { readonly host: string; readonly port: number };
  readonly spa: boolean;
  /** `--spa-exclude`. */
  readonly spaExclude?: readonly string[] | undefined;
  /** `--spa-fallback`. */
  readonly spaFallback?: string | undefined;
  /** `--base` (normalized; undefined for `/`). */
  readonly base?: string | undefined;
  /** `--rewrite-base` (normalized). */
  readonly rewriteBase?: string | undefined;
  /** `--host-profile`. */
  readonly hostProfile?: HostProfileName | undefined;
  /** `--html-handling`. */
  readonly htmlHandling?: HtmlHandling | undefined;
  /** `--keep-os-metadata`. */
  readonly keepOsMetadata?: boolean | undefined;
  /** `--allowed-host` names. */
  readonly allowedHosts?: readonly string[] | undefined;
  /** `--cors`. */
  readonly cors?: boolean | undefined;
  /** `--isolate`: the COEP value. */
  readonly isolate?: 'require-corp' | 'credentialless' | undefined;
  /** `--max-age`, `--immutable`, `--max-age-html`. */
  readonly cache?: CachePreview | undefined;
  /** `--log-format json`. */
  readonly logFormat?: 'json' | undefined;
  /** `--log-ip`. */
  readonly logIp?: boolean | undefined;
  /** `--quiet`. */
  readonly quiet?: boolean | undefined;
  /** `--auth` verifiers. */
  readonly auth?: AuthEntry[] | undefined;
  /** `--auth-file`, an absolute path read at every start. */
  readonly authFile?: string | undefined;
  /** `--max-connections-per-ip` (absent: no limit). */
  readonly maxConnectionsPerIp?: number | undefined;
  /** `--random-route` prefix. */
  readonly hideBase?: boolean | undefined;
  /** `--allow-ip`, `--deny-ip` blocks as given. */
  readonly allowIp?: string[] | undefined;
  readonly denyIp?: string[] | undefined;
  /** `--stop-after`: when the server stops (ISO time). */
  readonly expires?: string | undefined;
  /** `--compress`. */
  readonly compress?: boolean | undefined;
  /** `--throttle` as given. */
  readonly throttle?: string | undefined;
  /** `--mime`, `--mime-file`: extension → content type. */
  readonly mime?: Record<string, string> | undefined;
  /** `--tls-cert`, `--tls-key`, absolute paths. */
  readonly tlsCert?: string | undefined;
  readonly tlsKey?: string | undefined;
  /** `--country`. */
  readonly country?: string | undefined;
  /** `--strict-site-files`. */
  readonly strictSiteFiles?: boolean | undefined;
  /** `-d --watch`: a directory source re-read on change, with live reload. */
  readonly watch?: boolean | undefined;
  /** `--poll`, `--poll-interval` with `-d --watch`. */
  readonly pollMs?: number | undefined;
  /** `--sync` with `-d --watch`. */
  readonly sync?: SyncMode | undefined;
  /** `--reload`: inject the live-reload script (with or without --watch) in this mode. */
  readonly reload?: 'full' | 'morph' | undefined;
  /** `-d --watch` on a build context: the build inputs. */
  readonly build?: WatchBuild | undefined;
  /** `-d --watch` page-script flags. */
  readonly noCssInject?: boolean | undefined;
  readonly console?: boolean | undefined;
  readonly noOverlay?: boolean | undefined;
  readonly navigateToChanged?: boolean | undefined;
  readonly keepServiceWorkers?: boolean | undefined;
  /** `--attach` (#374): record entries, module paths absolute ({@link attachResolved}); `--attach-memory`, `--attach-timeout`. */
  readonly attach?: readonly AttachRecord[] | undefined;
  readonly attachMemory?: number | undefined;
  readonly attachTimeout?: number | undefined;
  /** The servers file it belongs to (`sitefile up`). */
  readonly project?: string | undefined;
}

/**
 * `serve -d`: check that the source loads, allocate an ID and name, record the server, start its worker and
 * wait until it listens. On failure the record is removed.
 */
export async function serveDetached(reg: ServerRegistry, d: DetachedServe, warn?: (m: string) => void): Promise<ServerState> {
  // fail fast on a bad image, directory or archive (or an ignored site-file line with --strict-site-files);
  // a build context is built by the worker (a failed first build is served as an error page)
  if (!(d.watch && d.build !== undefined)) {
    const site = await loadServedSite(reg.store, d.source, { keepOsMetadata: !!d.keepOsMetadata, ...(warn ? { warn } : {}) });
    try {
      if (routingFor(d)?.siteFiles !== false) checkSiteFiles(site.tree, !!d.strictSiteFiles, warn ?? (() => undefined), site.content);
    } finally {
      site.close();
    }
  }
  const { id, name: finalName } = await reg.allocate(d.name);
  const state: ServerState = {
    id,
    name: finalName,
    runtime: SITE_RUNTIME,
    image: d.label,
    source: d.source,
    spa: d.spa,
    ...(d.spaExclude !== undefined && d.spaExclude.length > 0 ? { spaExclude: [...d.spaExclude] } : {}),
    ...(d.spaFallback !== undefined ? { spaFallback: d.spaFallback } : {}),
    ...(d.base !== undefined ? { base: d.base } : {}),
    ...(d.rewriteBase !== undefined ? { rewriteBase: d.rewriteBase } : {}),
    ...(d.hostProfile !== undefined ? { hostProfile: d.hostProfile } : {}),
    ...(d.htmlHandling !== undefined ? { htmlHandling: d.htmlHandling } : {}),
    ...(d.keepOsMetadata ? { keepOsMetadata: true } : {}),
    ...(d.allowedHosts !== undefined && d.allowedHosts.length > 0 ? { allowedHosts: d.allowedHosts } : {}),
    ...(d.cors ? { cors: true } : {}),
    ...(d.isolate ? { isolate: d.isolate } : {}),
    ...(d.cache ? { cache: d.cache } : {}),
    ...(d.logFormat === 'json' ? { logFormat: 'json' as const } : {}),
    ...(d.logIp ? { logIp: true } : {}),
    ...(d.quiet ? { quiet: true } : {}),
    ...(d.auth !== undefined ? { auth: d.auth } : {}),
    ...(d.authFile !== undefined ? { authFile: d.authFile } : {}),
    ...(d.maxConnectionsPerIp ? { maxConnectionsPerIp: d.maxConnectionsPerIp } : {}),
    ...(d.hideBase ? { hideBase: true } : {}),
    ...(d.allowIp !== undefined ? { allowIp: d.allowIp } : {}),
    ...(d.denyIp !== undefined ? { denyIp: d.denyIp } : {}),
    ...(d.expires !== undefined ? { expires: d.expires } : {}),
    ...(d.tlsCert !== undefined ? { tlsCert: d.tlsCert, tlsKey: d.tlsKey } : {}),
    ...(d.compress ? { compress: true } : {}),
    ...(d.throttle !== undefined ? { throttle: d.throttle } : {}),
    ...(d.mime !== undefined ? { mime: d.mime } : {}),
    ...(d.country !== undefined ? { country: d.country } : {}),
    ...(d.strictSiteFiles ? { strictSiteFiles: true } : {}),
    ...(d.watch ? { watch: true } : {}),
    ...(d.watch && d.pollMs !== undefined ? { pollMs: d.pollMs } : {}),
    ...(d.watch && d.sync !== undefined ? { sync: d.sync } : {}),
    ...(d.reload !== undefined ? { reload: d.reload } : {}),
    ...(d.watch && d.build !== undefined ? { build: d.build } : {}),
    ...(d.watch && d.noCssInject ? { noCssInject: true } : {}),
    ...(d.watch && d.console ? { console: true } : {}),
    ...(d.watch && d.noOverlay ? { noOverlay: true } : {}),
    ...(d.watch && d.navigateToChanged ? { navigateToChanged: true } : {}),
    ...(d.watch && d.keepServiceWorkers ? { keepServiceWorkers: true } : {}),
    ...(d.attach !== undefined && d.attach.length > 0 ? { attach: d.attach } : {}),
    ...(d.attachMemory !== undefined ? { attachMemory: d.attachMemory } : {}),
    ...(d.attachTimeout !== undefined ? { attachTimeout: d.attachTimeout } : {}),
    bind: d.bind,
    host: d.bind.host,
    port: d.bind.port,
    pid: 0,
    started: new Date().toISOString(),
    logFile: reg.logPath(id),
    ready: false,
    ...(d.project !== undefined ? { project: d.project } : {}),
  };
  await reg.write(state);
  try {
    return await startDetached(reg, state);
  } catch (e) {
    await reg.remove(id);
    throw e;
  }
}

/**
 * `server restart`: stop `s` if it is running, then start it again with the same ID, name, source and
 * requested bind address. On failure the record stays, marked not ready.
 */
export async function restartDetached(reg: ServerRegistry, s: ServerState, graceMs: number): Promise<ServerState> {
  await stopServer(reg, s, graceMs);
  if (!(s.watch && s.build !== undefined)) (await loadServedSite(reg.store, s.source, { keepOsMetadata: !!s.keepOsMetadata })).close();
  const fresh: ServerState = { ...s, host: s.bind.host, port: s.bind.port, pid: 0, ready: false, started: new Date().toISOString() };
  delete (fresh as { error?: string }).error;
  await reg.write(fresh);
  return startDetached(reg, fresh).catch(async (e: unknown) => {
    await reg.update(s.id, { ready: false });
    throw e;
  });
}

/**
 * After the server listens: `--qr`, `--open[=path]`, then single keys (a terminal, see serve-keys.ts).
 * `promise` resolves on `q`; `stop` stops reading keys.
 */
async function terminal(
  v: ParsedValues,
  addr: { host: string; port: number },
  base: string | undefined,
  scheme: 'http' | 'https',
  warn: (m: string) => void,
  restart: () => Promise<void>,
): Promise<{ promise: Promise<void>; stop: () => void }> {
  const urls = serveUrls(addr.host, addr.port, base, scheme);
  if (v.qr) process.stdout.write(qrText(urls.network[0] ?? urls.local));
  const open = str(v.open);
  if (open !== undefined) openBrowser(openUrl(urls.local, open), warn);
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  let busy = Promise.resolve();
  const stop = readKeys((a) => {
    busy = busy.then(async () => {
      if (a === 'quit') resolve();
      else if (a === 'help') process.stdout.write(KEYS_HELP);
      else if (a === 'clear') process.stdout.write(CLEAR);
      else if (a === 'urls') process.stdout.write(urlsText(urls));
      else if (a === 'open') openBrowser(openUrl(urls.local, open ?? '/'), warn);
      else await restart();
    });
  });
  if (stop) process.stdout.write(KEYS_HINT);
  return { promise, stop: stop ?? (() => undefined) };
}

/** The --watch flags `serve -d --watch` takes (it watches a plain directory; the rest are for builds or the page script). */
/** `serve -d --watch [dir]`: the directory (default .) as a source, absolute and real. */
async function watchedDirectory(arg: string): Promise<{ label: string; source: ServerState['source'] }> {
  const dir = path.resolve(arg);
  const st = await fs.stat(dir).catch(() => undefined);
  if (!st?.isDirectory()) throw new SitefileError('E_NOT_FOUND', `'${arg}' is not a directory`);
  return { label: dir, source: { kind: 'dir', path: await fs.realpath(dir) } };
}

/**
 * `serve -d --watch`: what the record keeps besides `watch`, `pollMs`, `sync` and `reload`: the page-script
 * flags, and for a build context (a Sitefile, or -f, --target, --build-arg*, as in the foreground) the
 * build inputs (johnhenry/sitefile#306). Build args are checked here, so a bad one is a usage error now;
 * a bare `--build-arg NAME` is recorded with the value it has now.
 */
async function detachedWatchOf(v: ParsedValues, source: ServerState['source']): Promise<Partial<DetachedServe>> {
  const dir = source.kind === 'dir' ? source.path : '.';
  const file = str(v.file);
  const target = str(v.target);
  const argFiles = strs(v['build-arg-file']).map((f) => path.resolve(f));
  const argFlags = strs(v['build-arg']);
  const buildFlags = file !== undefined || target !== undefined || argFiles.length > 0 || argFlags.length > 0;
  const page = {
    ...(v['no-css-inject'] ? { noCssInject: true } : {}),
    ...(v.console ? { console: true } : {}),
    ...(v['no-overlay'] ? { noOverlay: true } : {}),
    ...(v['navigate-to-changed'] ? { navigateToChanged: true } : {}),
    ...(v['keep-service-workers'] ? { keepServiceWorkers: true } : {}),
  };
  if (!buildFlags && findRecipeName(dir) === undefined) return page;
  if (v['no-rewrite-base'] && v['rewrite-base'] !== undefined) usage('--rewrite-base and --no-rewrite-base cannot be combined');
  await collectBuildArgs(argFiles, argFlags);
  const build: WatchBuild = {
    ...(file !== undefined ? { sitefile: path.resolve(file) } : {}),
    ...(target !== undefined ? { target } : {}),
    ...(argFlags.length > 0 ? { buildArgs: argFlags.map((kv) => (kv.includes('=') ? kv : `${kv}=${process.env[kv] ?? ''}`)) } : {}),
    ...(argFiles.length > 0 ? { buildArgFiles: argFiles } : {}),
    ...(v['no-cache'] ? { noCache: true } : {}),
    ...(v['no-lockfile'] ? { noLockfile: true } : {}),
    ...(v['no-rewrite-base'] ? { noRewriteBase: true } : {}),
  };
  return { build, ...page };
}

/** serve flags that only mean something with --watch (foreground or -d). */
const WATCH_ONLY = ['file', 'target', 'build-arg', 'build-arg-file', 'no-cache', 'no-lockfile', 'keep-service-workers', 'poll', 'poll-interval', 'no-css-inject', 'console', 'no-overlay', 'navigate-to-changed', 'no-rewrite-base', 'sync'] as const;

/**
 * `--reload [full|morph]` (a bare `--reload` arrives as `--reload=`): its mode, `morph` by default;
 * undefined without it. Without --watch it turns on the live-reload script (pages reload after a restart).
 */
function reloadOf(v: ParsedValues): 'full' | 'morph' | undefined {
  const s = str(v.reload);
  if (s === undefined) return undefined;
  if (s === '' || s === 'morph') return 'morph';
  if (s === 'full') return 'full';
  return usage(`--reload expects full or morph, got '${s}'`);
}

/** `--sync` (a bare `--sync` arrives as `--sync=`): `nav`, or `scroll` for `--sync=scroll`; undefined without it. */
function syncOf(v: ParsedValues): SyncMode | undefined {
  const s = str(v.sync);
  if (s === undefined) return undefined;
  if (s === '') return 'nav';
  if (s === 'scroll') return 'scroll';
  return usage(`--sync takes no value or =scroll, got '${s}'`);
}

/**
 * `serve --watch [context]`: build in memory, serve, rebuild on change, live reload. A directory
 * without a `Sitefile`, given none of -f, --target, --build-arg and --build-arg-file, is served
 * as it is (re-read on change) instead of built.
 */
/** serve flags for proxying (#172); a detached server has none, so its proxy rules are all refused. */
const PROXY_FLAGS = ['proxy', 'allow-hosts', 'deny-hosts', 'allow-http', 'allow-private-network', 'connect-timeout', 'read-timeout'] as const;

/** `--proxy /prefix=url`: a path prefix (no trailing slash, except `/`) and an http(s) URL. */
export function parseProxyRoute(raw: string): { prefix: string; target: string } {
  const bad = (): never => usage(`--proxy expects /prefix=http(s)://host[/path], got '${raw}'`);
  const eq = raw.indexOf('=');
  if (eq <= 0) bad();
  const prefix = raw.slice(0, eq);
  const target = raw.slice(eq + 1);
  if (!prefix.startsWith('/') || /[\s?#*:]/.test(prefix) || !/^https?:\/\/[^/?#\s]+(\/[^\s#]*)?$/i.test(target)) bad();
  return { prefix: prefix.length > 1 ? prefix.replace(/\/+$/, '') : prefix, target };
}

/**
 * The proxy settings of a foreground `serve`: `--proxy` routes, and a strict host list (`--allow-hosts`
 * and `$SITEFILE_ALLOW_HOSTS`, plus each route's host) for `_redirects` proxy rules, under the build fetch
 * policy (https only unless --allow-http, public addresses only unless --allow-private-network).
 */
function proxyOption(v: ParsedValues): ServeProxy {
  const routes = strs(v.proxy).map(parseProxyRoute);
  const network = networkOption({ 'allow-hosts': v['allow-hosts'], 'deny-hosts': v['deny-hosts'], 'connect-timeout': v['connect-timeout'], 'read-timeout': v['read-timeout'] }) ?? {};
  const routeHosts = routes.map((r) => new URL(r.target).host);
  return {
    routes,
    policy: {
      ...DEFAULT_FETCH_POLICY,
      allowHttp: !!v['allow-http'],
      allowPrivateNetwork: !!v['allow-private-network'],
      network: { ...network, strict: true, allowHosts: [...(network.allowHosts ?? []), ...routeHosts] },
    },
  };
}

/** `--allowed-host` values, validated and lowercased (the server always adds localhost names and IP addresses). */
function allowedHostsOf(v: ParsedValues): string[] {
  const out: string[] = [];
  for (const raw of strs(v['allowed-host'])) {
    const h = parseAllowedHost(raw);
    if (h === undefined) usage(`--allowed-host: invalid host name '${raw}'`);
    if (!out.includes(h)) out.push(h);
  }
  return out;
}

/** `--isolate [--coep require-corp|credentialless]`: the Cross-Origin-Embedder-Policy to send, or undefined. */
function isolateOf(v: ParsedValues): 'require-corp' | 'credentialless' | undefined {
  const coep = str(v.coep);
  if (coep !== undefined && !v.isolate) usage('--coep needs --isolate');
  if (coep !== undefined && coep !== 'require-corp' && coep !== 'credentialless') usage(`--coep must be require-corp or credentialless, not '${coep}'`);
  return v.isolate ? (coep ?? 'require-corp') : undefined;
}

/** `--max-age`, `--immutable`, `--max-age-html`, or undefined when none is given. */
function cacheOf(v: ParsedValues): CachePreview | undefined {
  const secs = (flag: string): number | undefined => {
    const raw = str(v[flag]);
    if (raw === undefined) return undefined;
    if (!/^[0-9]{1,10}$/.test(raw) || Number(raw) > 2147483647) usage(`--${flag} must be a number of seconds (0 to 2147483647), not '${raw}'`);
    return Number(raw);
  };
  const maxAge = secs('max-age');
  const maxAgeHtml = secs('max-age-html');
  if (v.immutable && maxAge === undefined) usage('--immutable needs --max-age');
  if (maxAge === undefined && maxAgeHtml === undefined) return undefined;
  return { ...(maxAge !== undefined ? { maxAge } : {}), ...(v.immutable ? { immutable: true } : {}), ...(maxAgeHtml !== undefined ? { maxAgeHtml } : {}) };
}

/** `  Network: <url>` lines for a server bound to all interfaces (none otherwise). */
function networkLines(host: string, port: number, base?: string, scheme: 'http' | 'https' = 'http'): string {
  return networkUrls(host, port, scheme)
    .map((u) => `  Network: ${u}${(base ?? '/').slice(1)}\n`)
    .join('');
}

/**
 * `--auth`, `--auth-file`, `SITEFILE_SERVE_AUTH`: the server's checker and what the record keeps (verifiers and the
 * file path, never a password). Warns when the bind is not loopback: basic auth over plain HTTP sends the password
 * in the clear.
 */
async function authOf(v: ParsedValues, bindHost: string): Promise<{ server?: BasicAuth; record: { auth?: AuthEntry[]; authFile?: string } }> {
  const pairs = [...strs(v.auth).map((a) => parseAuthPair(a, '--auth'))];
  const env = process.env.SITEFILE_SERVE_AUTH;
  if (env !== undefined && env !== '') pairs.push(parseAuthPair(env, 'SITEFILE_SERVE_AUTH'));
  const authFile = str(v['auth-file']);
  const entries: AuthEntry[] = pairs.map((p) => ({ user: p.user, verifier: makeVerifier(p.password) }));
  const fromFile = authFile === undefined ? [] : parseHtpasswd(await fs.readFile(authFile, 'utf8').catch(() => usage(`--auth-file: cannot read ${authFile}`)), authFile);
  if (entries.length === 0 && authFile === undefined) return { record: {} };
  if (!isLoopback(bindHost)) process.stderr.write(`warning: basic authentication over plain HTTP on ${bindHost}: the password crosses the network in the clear\n`);
  return {
    server: new BasicAuth([...entries, ...fromFile]),
    record: { ...(entries.length > 0 ? { auth: entries } : {}), ...(authFile !== undefined ? { authFile: path.resolve(authFile) } : {}) },
  };
}

/**
 * `--tls-cert`, `--tls-key` (or `SITEFILE_TLS_CERT`, `SITEFILE_TLS_KEY`): the PEM files, read now (the key is never logged
 * or copied; the record keeps both paths, absolute, and a detached server reads them at every start).
 */
async function tlsOf(v: ParsedValues): Promise<{ server?: { cert: Buffer; key: Buffer }; record: { tlsCert?: string; tlsKey?: string }; scheme: 'http' | 'https' }> {
  const env = (k: string): string | undefined => (process.env[k] === '' ? undefined : process.env[k]);
  const cert = str(v['tls-cert']) ?? env('SITEFILE_TLS_CERT');
  const key = str(v['tls-key']) ?? env('SITEFILE_TLS_KEY');
  if (cert === undefined && key === undefined) return { record: {}, scheme: 'http' };
  if (cert === undefined || key === undefined) usage('--tls-cert and --tls-key go together');
  const read = (f: string, flag: string): Promise<Buffer> => fs.readFile(f).catch(() => usage(`--${flag}: cannot read ${f}`));
  return {
    server: { cert: await read(cert, 'tls-cert'), key: await read(key, 'tls-key') },
    record: { tlsCert: path.resolve(cert), tlsKey: path.resolve(key) },
    scheme: 'https',
  };
}

/** `--throttle`: the spec as given and its limits. */
function throttleOf(v: ParsedValues): { spec: string; limits: Throttle } | undefined {
  const spec = str(v.throttle);
  if (spec === undefined) return undefined;
  const limits = parseThrottle(spec);
  if (limits === undefined) usage(`--throttle expects 3g, slow-3g or <kbit/s>[/<latency ms>], not '${spec}'`);
  return { spec, limits };
}

/** `--mime-file` entries, then `--mime` values (a later one replaces an earlier type for the extension), or undefined. */
async function mimeOf(v: ParsedValues): Promise<Map<string, string> | undefined> {
  const file = str(v['mime-file']);
  const flags = strs(v.mime);
  if (file === undefined && flags.length === 0) return undefined;
  const out = file === undefined ? new Map<string, string>() : parseMimeTypes(await fs.readFile(file, 'utf8').catch(() => usage(`--mime-file: cannot read ${file}`)), file);
  for (const f of flags) {
    const pair = parseMimeFlag(f);
    if (pair === undefined) usage(`--mime expects ext=type/subtype, not '${f}'`);
    out.set(pair[0], pair[1]);
  }
  return out;
}

/** The start message's `  Throttle: …` line (none without --throttle). */
function throttleLine(spec: string | undefined): string {
  const t = spec === undefined ? undefined : parseThrottle(spec);
  return t === undefined ? '' : `  Throttle: ${spec} (${t.bytesPerSecond / 125} kbit/s, ${t.latencyMs} ms latency)\n`;
}

/**
 * `--random-route`, `--allow-ip`, `--deny-ip`, `--stop-after`, and the sharing defaults: `noindex` on a non-loopback bind and
 * client info (address, device) in the access log of non-loopback clients.
 */
function sharingOf(
  v: ParsedValues,
  bindHost: string,
): {
  server: { hideBase?: true; ipRules?: { allow: Cidr[]; deny: Cidr[] }; noindex?: true; clientInfo: true };
  record: { hideBase?: true; allowIp?: string[]; denyIp?: string[]; expires?: string };
  randomBase?: string;
  stopAfter?: { seconds: number; text: string };
} {
  const cidrs = (flag: string): { text: string[]; parsed: Cidr[] } => {
    const text = strs(v[flag]);
    return {
      text,
      parsed: text.map((t) => {
        const c = parseCidr(t);
        if (c === undefined) usage(`--${flag}: invalid address or CIDR block '${t}'`);
        return c;
      }),
    };
  };
  const allow = cidrs('allow-ip');
  const deny = cidrs('deny-ip');
  if (v['random-route'] && v.base !== undefined) usage('--random-route and --base both set the path prefix; use one');
  const randomBase = v['random-route'] ? `/${randomBytes(12).toString('hex')}/` : undefined;
  const raw = str(v['stop-after']);
  let stopAfter: { seconds: number; text: string } | undefined;
  if (raw !== undefined) {
    const m = /^([0-9]{1,6})(s|m|h|d)$/.exec(raw);
    if (!m || Number(m[1]) === 0) usage(`--stop-after expects a duration like 90s, 30m, 2h or 1d, not '${raw}'`);
    stopAfter = { seconds: Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[m[2] as 's' | 'm' | 'h' | 'd'], text: raw };
  }
  const ipRules = allow.parsed.length + deny.parsed.length > 0 ? { allow: allow.parsed, deny: deny.parsed } : undefined;
  return {
    ...(randomBase ? { randomBase } : {}),
    server: { ...(randomBase ? { hideBase: true as const } : {}), ...(ipRules ? { ipRules } : {}), ...(!isLoopback(bindHost) ? { noindex: true as const } : {}), clientInfo: true },
    record: {
      ...(randomBase ? { hideBase: true as const } : {}),
      ...(allow.text.length > 0 ? { allowIp: allow.text } : {}),
      ...(deny.text.length > 0 ? { denyIp: deny.text } : {}),
      ...(stopAfter ? { expires: new Date(Date.now() + stopAfter.seconds * 1000).toISOString() } : {}),
    },
    ...(stopAfter ? { stopAfter } : {}),
  };
}

/** `--max-connections-per-ip <n>`: the option (and record field) when n > 0. */
function perIpOf(v: ParsedValues): { maxConnectionsPerIp?: number } {
  const raw = str(v['max-connections-per-ip']);
  if (raw === undefined) return {};
  if (!/^[0-9]{1,6}$/.test(raw)) usage(`--max-connections-per-ip must be a number (0 to 999999), not '${raw}'`);
  const n = Number(raw);
  return n > 0 ? { maxConnectionsPerIp: n } : {};
}

function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '::1' || /^127\./.test(host);
}

/** `--log-format`, `--log-ip`, `--quiet`: the server options (and record fields) they set, only those not at their default. */
function loggingOf(v: ParsedValues): { logFormat?: 'json'; logIp?: true; quiet?: true } {
  const format = str(v['log-format']);
  if (format !== undefined && format !== 'text' && format !== 'json') usage(`--log-format must be text or json, not '${format}'`);
  return { ...(format === 'json' ? { logFormat: 'json' as const } : {}), ...(v['log-ip'] ? { logIp: true as const } : {}), ...(v.quiet ? { quiet: true as const } : {}) };
}

/** Where a foreground server's log lines go: stdout, other lines wrapped as JSON objects under `--log-format json`. */
function logWriter(logging: { logFormat?: 'json' }): (line: string) => void {
  return (l) => void process.stdout.write(`${logging.logFormat === 'json' && !l.startsWith('{') ? jsonLogLine(new Date().toISOString(), l) : l}\n`);
}

async function serveWatch(v: ParsedValues, pos: string[]): Promise<number> {
  requireArgs(pos, 0, 1, 'a build context directory');
  if (v.name !== undefined) usage('--name needs -d (only detached servers are tracked)');
  const bind = parsePublish(str(v.publish));
  const allowedHosts = allowedHostsOf(v);
  const isolate = isolateOf(v);
  const cache = cacheOf(v);
  const logging = loggingOf(v);
  const auth = await authOf(v, bind.host);
  const perIp = perIpOf(v);
  if (v['stop-after'] !== undefined) usage('--stop-after does not apply to --watch');
  const sharing = sharingOf(v, bind.host);
  const tls = await tlsOf(v);
  const throttle = throttleOf(v);
  const mime = await mimeOf(v);
  const context = pos[0] ?? '.';
  const file = str(v.file);
  const target = str(v.target);
  const argFiles = strs(v['build-arg-file']);
  const argFlags = strs(v['build-arg']);
  const pollMs = pollOption(!!v.poll, str(v['poll-interval']));
  const buildFlags = !!file || target !== undefined || argFiles.length > 0 || argFlags.length > 0;
  const plain = !buildFlags && findRecipeName(context) === undefined;
  const cssInject = !v['no-css-inject'];
  const navigate = !!v['navigate-to-changed'];
  const reloadMode = reloadOf(v) ?? 'morph';
  const sync = syncOf(v);
  const spa = spaOptions(v);
  const baseFlag = sharing.randomBase ?? parseBase(str(v.base));
  /** `--base`, else the path of the last good build's EXPORT BASE URL. */
  let base = baseFlag;
  const rewriteFlag = parseRewriteBase(str(v['rewrite-base']));
  const noRewrite = !!v['no-rewrite-base'];
  if (noRewrite && rewriteFlag !== undefined) usage('--rewrite-base and --no-rewrite-base cannot be combined');
  /** `--rewrite-base`, else (unless --no-rewrite-base) the last good build's production URL. */
  let rewriteBase = noRewrite ? undefined : rewriteFlag;
  const profile = routingFor(profileOptions(v));
  const country = parseCountry(str(v.country));
  const strictSiteFiles = !!v['strict-site-files'];
  /** The site-file warnings last printed: a rebuild repeats them only when they change. */
  let lastSiteWarnings = '';
  const siteFiles = (tree: Tree): void => {
    if (profile?.siteFiles === false) return;
    const shown: string[] = [];
    checkSiteFiles(tree, false, (m) => shown.push(m));
    const text = shown.join('\n');
    if (text !== lastSiteWarnings) for (const m of shown) process.stderr.write(`warning: ${m}\n`);
    lastSiteWarnings = text;
    checkSiteFiles(tree, strictSiteFiles, () => undefined);
  };
  if (isWildcard(bind.host)) process.stderr.write(`warning: binding ${bind.host}: the site will be reachable from other machines\n`);

  let current: Tree = Tree.empty;
  let builtAt: number | undefined; // Last-Modified: the time of the build being served
  let started = false;
  const memo = watchMemo();
  const live = new LiveReload({ resetServiceWorkers: !v['keep-service-workers'], cssInject, console: !!v.console, overlay: !v['no-overlay'], navigateToChanged: navigate, reload: reloadMode, ...(sync ? { sync } : {}) });
  /** Serve `next` and tell open pages what changed. */
  const swap = (next: Tree): void => {
    const event = started ? (reloadEventFor(current, next, cssInject, navigate) ?? OK_EVENT) : undefined;
    current = next;
    builtAt = Math.floor(Date.now() / 1000);
    if (event !== undefined) live.send(event);
  };
  const proxy = proxyOption(v);
  const attached = await attachmentsOf(v, (m) => void process.stderr.write(`warning: ${m}\n`), logWriter(logging));
  const server = createSiteServer(() => current, { ...(attached ? { attachments: attached.chain } : {}), allowedHosts, proxy, cors: !!v.cors, ...(isolate ? { isolate } : {}), ...(cache ? { cache } : {}), ...logging, ...(auth.server ? { auth: auth.server } : {}), ...perIp, ...sharing.server, ...(tls.server ? { tls: tls.server } : {}), compress: !!v.compress, ...(throttle ? { throttle: throttle.limits } : {}), ...(mime ? { mime } : {}), liveReload: live, lastModified: () => builtAt, log: logWriter(logging), warn: (m) => process.stderr.write(`warning: ${m}\n`), ...(country !== undefined ? { country } : {}), ...spa, base: () => base, rewriteBase: () => rewriteBase, ...(profile ? { profile } : {}), devNotFound: !isWildcard(bind.host) });
  const control: { rebuild?: () => void } = {};
  let quit: { promise: Promise<void>; stop: () => void } | undefined;
  let quitNow!: () => void;
  const quitting = new Promise<void>((r) => (quitNow = r));
  try {
    return await watchLoop({
      context,
      control,
      stop: Promise.race([waitForSignal().then(() => undefined), quitting]),
      ...(pollMs !== undefined ? { pollMs } : {}),
      ...(file ? { sitefile: file } : {}),
      ...(plain ? { plain } : {}),
      argFiles,
      build: async () => {
        if (started) live.send(BUILDING_EVENT);
        try {
          if (plain) {
            const tree = await loadDirectoryTree(context);
            process.stdout.write(`Read ${tree.size} file${tree.size === 1 ? '' : 's'} (${tree.digest()})\n`);
            siteFiles(tree);
            swap(tree);
            return { code: 0 };
          }
          const r = await build({
            contextDir: context,
            ...(file ? { sitefile: file } : {}),
            ...(target !== undefined ? { target } : {}),
            buildArgs: await collectBuildArgs(argFiles, argFlags),
            ...(v['no-lockfile'] ? { lockfile: false as const } : {}),
            ...(v['no-cache'] ? {} : { cacheDir: transformCacheDir() }),
            skipBase: true,
            keepOsMetadata: !!v['keep-os-metadata'],
            ...(memo ? { memo } : {}),
            onNotice: (m) => process.stderr.write(`${m}\n`),
            onWarning: (m) => process.stderr.write(`warning: ${m}\n`),
          });
          process.stdout.write(`Built ${r.output.size} file${r.output.size === 1 ? '' : 's'} (${r.output.digest()})\n`);
          siteFiles(r.output);
          if (baseFlag === undefined) base = exportBasePath(r.plan.exportBase);
          if (!noRewrite && rewriteFlag === undefined) rewriteBase = productionUrl(r.plan);
          swap(r.output);
          return { code: 0 };
        } catch (e) {
          if (!(e instanceof SitefileError)) throw e;
          if (e.code === 'E_USAGE') return { code: usageError(e.detail) };
          process.stderr.write(`error[${e.code}]: ${e.message}\n`);
          live.send(errorEvent(e)); // pages show it (and pages opened later get it on connect)
          return { code: 1 };
        }
      },
      onStarted: async () => {
        const addr = await listen(server, bind.host, bind.port);
        started = true;
        if (logging.logFormat === 'json') process.stdout.write(`${startedLogLine(new Date().toISOString(), context, current.size, siteUrl(addr.host, addr.port, base, tls.scheme))}\n`);
        else process.stdout.write(`Serving ${context} (${current.size} files) at ${siteUrl(addr.host, addr.port, base, tls.scheme)}  (Ctrl-C to stop)\n${networkLines(addr.host, addr.port, base, tls.scheme)}${throttleLine(throttle?.spec)}`);
        quit = await terminal(v, addr, base, tls.scheme, (m) => process.stderr.write(`warning: ${m}\n`), async () => control.rebuild?.());
        void quit.promise.then(() => quitNow());
      },
    });
  } finally {
    quit?.stop();
    if (started) await closeServer(server);
    attached?.close();
  }
}

const ps: Command = {
  name: 'servers',
  summary: 'list site servers (also: server ls)',
  usage: 'servers [-a] [--json]',
  description: 'List running site servers (-a: also exited ones). A server is running only if its process is alive\nand its port answers; stale entries show as exited. A record written by another runtime is always listed,\nas unmanaged: sitefile never stops, restarts or removes it.',
  flags: ['-a, --all   include exited servers', '--json      machine-readable output'],
  options: { all: { type: 'boolean', short: 'a' }, json: { type: 'boolean' } },
  async run(v, pos) {
    requireArgs(pos, 0, 0, 'no arguments');
    const reg = await ServerRegistry.open();
    const views = await Promise.all((await reg.all()).map((s) => reg.view(s)));
    const shown = views.filter((s) => v.all || s.status === 'running');
    // Records of another runtime: sitefile cannot tell whether they run, so they are always listed, and never acted on.
    const foreign = await reg.foreign();
    if (v.json) {
      // 'site' is the image reference or directory being served.
      // A server bound to all interfaces also lists the URLs other machines use (networkUrls).
      // Credentials never leave the record: a server that needs them shows auth: true.
      // An attachment's config may hold keys: listed without it (#374).
      const out = shown.map(({ image, auth, ...rest }) => {
        const net = rest.status === 'running' ? networkUrls(rest.host, rest.port, rest.tlsCert !== undefined ? 'https' : 'http') : [];
        return { ...rest, ...(net.length > 0 ? { networkUrls: net } : {}), ...(auth !== undefined || rest.authFile !== undefined ? { auth: true } : {}), ...(rest.attach !== undefined ? { attach: rest.attach.map(withoutConfig) } : {}), site: image };
      });
      const others = foreign.map((s) => ({ id: s.id, name: s.name, runtime: s.runtime, status: 'unmanaged', ...(s.site !== undefined ? { site: s.site } : {}) }));
      process.stdout.write(JSON.stringify([...out, ...others], null, 2) + '\n');
      return 0;
    }
    process.stdout.write(
      table([
        ['NAME', 'SITE', 'URL', 'STATUS', 'ID'],
        ...shown.map((s) => [s.name, s.image, s.url || '-', s.status, s.id]),
        ...foreign.map((s) => [s.name, s.site ?? '-', '-', `unmanaged (runtime ${s.runtime})`, s.id]),
      ]),
    );
    return 0;
  },
};

/** SIGTERM, wait, then SIGKILL. Returns false if the server was not running. */
export async function stopServer(reg: ServerRegistry, s: ServerState, graceMs: number): Promise<boolean> {
  if (!(await isRunning(s))) return false;
  const gone = async (ms: number): Promise<boolean> => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (!pidAlive(s.pid)) return true;
    return !pidAlive(s.pid);
  };
  try {
    process.kill(s.pid, 'SIGTERM');
  } catch {
    return false;
  }
  if (!(await gone(graceMs))) {
    try {
      process.kill(s.pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
    if (!(await gone(2000))) throw new SitefileError('E_SERVER', `could not stop ${s.name} (pid ${s.pid})`);
  }
  await reg.update(s.id, { ready: false }).catch(() => undefined);
  return true;
}

export function graceOf(v: ParsedValues): number {
  const t = str(v.time);
  if (t === undefined) return 5000;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0) usage('--time expects a number of seconds');
  return n * 1000;
}

/** Run `fn` for each target; print each failure and keep going. */
async function eachTarget(reg: ServerRegistry, keys: string[], fn: (s: ServerState) => Promise<string>): Promise<number> {
  let failed = false;
  for (const key of keys) {
    try {
      process.stdout.write(`${await fn(await reg.find(key))}\n`);
    } catch (e) {
      if (!(e instanceof SitefileError)) throw e;
      process.stderr.write(`error[${e.code}]: ${e.message}\n`);
      failed = true;
    }
  }
  return failed ? 1 : 0;
}

const stop: Command = {
  name: 'stop',
  summary: 'stop running site servers',
  usage: 'server stop [--time secs] <name|id>...',
  description: 'Send SIGTERM, wait up to --time seconds (default 5), then SIGKILL. Stopping an exited server is a no-op.',
  flags: ['--time <secs>   grace period before SIGKILL (default 5)'],
  options: { time: { type: 'string' } },
  async run(v, pos) {
    requireArgs(pos, 1, Infinity, 'a server id or name');
    const reg = await ServerRegistry.open();
    const grace = graceOf(v);
    return eachTarget(reg, pos, async (s) => {
      await stopServer(reg, s, grace);
      return s.name;
    });
  },
};

const rm: Command = {
  name: 'rm',
  summary: 'remove site servers',
  usage: 'server rm [-f] <name|id>...',
  description: 'Delete the record and log of exited servers. Running servers are refused unless -f, which stops them first.',
  flags: ['-f, --force   stop and remove running servers'],
  options: { force: { type: 'boolean', short: 'f' } },
  async run(v, pos) {
    requireArgs(pos, 1, Infinity, 'a server id or name');
    const reg = await ServerRegistry.open();
    return eachTarget(reg, pos, async (s) => {
      if (await isRunning(s)) {
        if (!v.force) throw new SitefileError('E_SERVER', `${s.name} is running; stop it first or use -f`);
        await stopServer(reg, s, 5000);
      }
      await reg.remove(s.id);
      return s.name;
    });
  },
};

/** The last n lines of text, each newline-terminated; a trailing newline is not an extra empty line. */
export function tailLines(text: string, n: number): string {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return (n === 0 ? [] : lines.slice(-n)).map((l) => `${l}\n`).join('');
}

const logs: Command = {
  name: 'logs',
  summary: 'show a server\'s access log',
  usage: 'server logs [-f] [-n lines] [--json] <name|id>',
  description: 'Print the log of a detached server: one line per request ("METHOD /path STATUS BYTES MSms").',
  flags: ['-f, --follow    keep printing new lines until Ctrl-C', '-n, --tail <n>  only the last n lines', '--json          one JSON object per line (text lines of older servers are converted)'],
  options: { follow: { type: 'boolean', short: 'f' }, tail: { type: 'string', short: 'n' }, json: { type: 'boolean' } },
  async run(v, pos) {
    requireArgs(pos, 1, 1, 'a server id or name');
    const reg = await ServerRegistry.open();
    const s = await reg.find(pos[0] as string);
    let text = await fs.readFile(s.logFile, 'utf8').catch(() => '');
    const offset = Buffer.byteLength(text);
    const tail = str(v.tail);
    if (tail !== undefined) {
      const n = Number(tail);
      if (!Number.isSafeInteger(n) || n < 0) usage('--tail expects a non-negative integer');
      text = tailLines(text, n);
    }
    let carry = '';
    /** Write log bytes; with --json, whole lines only, each converted. */
    const emit = (chunk: string): void => {
      if (!v.json) return void process.stdout.write(chunk);
      const lines = (carry + chunk).split('\n');
      carry = lines.pop() ?? '';
      if (lines.length > 0) process.stdout.write(lines.map((l) => `${logLineAsJson(l)}\n`).join(''));
    };
    emit(text);
    if (!v.follow) {
      if (v.json && carry !== '') process.stdout.write(`${logLineAsJson(carry)}\n`);
      return 0;
    }
    let pos2 = offset;
    let done = false;
    void waitForSignal().then(() => (done = true));
    while (!done) {
      await sleep(150);
      const fh = await fs.open(s.logFile, 'r').catch(() => undefined);
      if (!fh) continue;
      try {
        const size = (await fh.stat()).size;
        if (size < pos2) pos2 = 0;
        if (size > pos2) {
          const buf = Buffer.alloc(size - pos2);
          await fh.read(buf, 0, buf.length, pos2);
          pos2 = size;
          emit(buf.toString('utf8'));
        }
      } finally {
        await fh.close();
      }
    }
    return 0;
  },
};

const restart: Command = {
  name: 'restart',
  summary: 'restart a site server',
  usage: 'server restart [--time secs] <name|id>',
  description: 'Stop the server if it is running, then start it again with the same name, image and bind address.\nImages are served by the same image ID; a directory or archive file is re-read.',
  flags: ['--time <secs>   grace period before SIGKILL (default 5)'],
  options: { time: { type: 'string' } },
  async run(v, pos) {
    requireArgs(pos, 1, 1, 'a server id or name');
    const reg = await ServerRegistry.open();
    const s = await reg.find(pos[0] as string);
    const up = await restartDetached(reg, s, graceOf(v));
    process.stdout.write(`Restarted ${up.name} (${up.id}) serving ${up.image} at ${siteUrl(up.host, up.port, up.base, up.tlsCert ? 'https' : 'http')}\n${networkLines(up.host, up.port, up.base, up.tlsCert ? 'https' : 'http')}`);
    return 0;
  },
};

export { isFile };

/** Top-level: `sitefile serve`, `sitefile servers`. */
export const serverCommands: ReadonlyMap<string, Command> = new Map([
  ['serve', run],
  ['servers', ps],
]);

/** `sitefile server <ls|stop|rm|logs|restart>`. */
export const serverSubcommands: ReadonlyMap<string, Command> = new Map([
  ['ls', ps],
  ['stop', stop],
  ['rm', rm],
  ['logs', logs],
  ['restart', restart],
]);
