import { SitefileError } from './errors.js';

/**
 * A Compose file as `sitefile up`, `down` and `ps` read it (issue #344): the subset of Compose that means
 * something for a site.
 *
 * ```yaml
 * services:
 *   docs:
 *     image: docs:1                       # a site image from the local store
 *     ports: ["8081:80"]                  # [host:][published:]target; the target port has no meaning here
 *     labels:
 *       dev.sitefile.serve.spa: "true"    # as serve --spa
 *   app:
 *     build: ./app                        # a context with a recipe: built, served and rebuilt on change
 *   notes:
 *     image: nginx:alpine                 # what a container engine would run; never pulled here
 *     volumes: ["./notes:/usr/share/nginx/html:ro"]   # a folder (or archive file) served as it is
 *     labels:
 *       dev.sitefile.site: "true"
 *   db:
 *     image: postgres:16                  # not a site: left for a container engine
 * ```
 *
 * This module only reads the file. Whether a service is a site can depend on the image store and on the
 * build context, so that is decided by the caller (`src/cli/up.ts`) with {@link ComposeService}; the keys
 * that describe a site are then read strictly by {@link composeSite}, and a service that is not a site is
 * never checked beyond its name, labels, profiles and dependencies.
 */
export const COMPOSE_FILES: readonly string[] = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];

/** The service labels sitefile reads. The prefix is the one of the image annotations (`dev.sitefile.*`). */
export const COMPOSE_LABELS = {
  /** `true`: a site, whatever the image store says; `false`: never a site. */
  site: 'dev.sitefile.site',
  /** `true` | `false`, as `serve --spa`. */
  spa: 'dev.sitefile.serve.spa',
  /** `true` or `require-corp`, `credentialless`, `false`, as `serve --isolate [--coep …]`. */
  isolate: 'dev.sitefile.serve.isolate',
  /** `true` or `morph`, `full`, `false`, as `serve --reload […]`. */
  reload: 'dev.sitefile.serve.reload',
} as const;

/**
 * What `up --export compose` writes beside a folder's bind mount so that the file is a valid Compose project
 * for a container engine (issue #358): a stock static file server and its web root. sitefile serves the bind
 * mount itself and never pulls or runs the image.
 */
export const COMPOSE_FOLDER_IMAGE = 'nginx:alpine';
export const COMPOSE_FOLDER_TARGET = '/usr/share/nginx/html';
/** The port the stock image listens on. */
export const COMPOSE_FOLDER_PORT = 80;

const LABEL_NAMES: readonly string[] = [COMPOSE_LABELS.site, COMPOSE_LABELS.spa, COMPOSE_LABELS.isolate, COMPOSE_LABELS.reload];
const LABEL_PREFIX = 'dev.sitefile.';

/** Top-level keys that are read (`services`), carry no behaviour (`name`, `version`) or belong to a container engine. */
const TOP_KEYS: readonly string[] = ['services', 'name', 'version', 'volumes', 'networks', 'configs', 'secrets'];
/** The keys of a service that mean something for a site. */
const SERVICE_KEYS: readonly string[] = ['image', 'build', 'ports', 'labels', 'profiles', 'depends_on', 'volumes'];
const BUILD_KEYS: readonly string[] = ['context', 'dockerfile', 'target', 'args'];

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;

export interface ComposeService {
  readonly name: string;
  /** The directory its relative paths are resolved against: the file's, or an included file's project directory. */
  readonly dir: string;
  /** The service as written. */
  readonly raw: Readonly<Record<string, unknown>>;
  /** `image` as written. */
  readonly image: string | undefined;
  /** The `dev.sitefile.site` label: true, false, or undefined when absent. */
  readonly site: boolean | undefined;
  /** Label name → value (a value that is not a string or boolean is undefined). */
  readonly labels: ReadonlyMap<string, string | undefined>;
  readonly profiles: readonly string[];
  /** Names of services of this file, in the order written. */
  readonly dependsOn: readonly string[];
}

export interface ComposeFile {
  /** The file as given (for messages). */
  readonly label: string;
  /** The top-level `name` (the project's name), when it is a string; undefined otherwise and for a file read for its names only (#378). */
  readonly name: string | undefined;
  /** The directory relative paths are resolved against. */
  readonly dir: string;
  readonly services: readonly ComposeService[];
  /** Top-level keys that are not read, in file order (`x-*` extension fields are not listed). */
  readonly ignored: readonly string[];
  /** Variables the file uses that are not set and have no default, in the order met (`src/compose-env.ts`). */
  readonly unset: readonly string[];
  /** `COMPOSE_PROFILES` from the environment or the env file. */
  readonly composeProfiles: string | undefined;
}

/** The build of a site service: `build: ./context` or `build: { context, dockerfile, target, args }`. */
export interface ComposeBuild {
  /** As written (default `.`), relative to the file. */
  readonly context: string;
  /** `dockerfile`: the recipe file, relative to the context (absent: the context's recipe). */
  readonly recipe: string | undefined;
  readonly target: string | undefined;
  /** `NAME=value`, or a bare `NAME` (a null value: taken from the environment), as `--build-arg`. */
  readonly args: readonly string[];
}

/** What a site service asks for. */
export interface ComposeSite {
  readonly name: string;
  /** The directory `folder` and `build.context` are relative to. */
  readonly dir: string;
  readonly image: string | undefined;
  readonly build: ComposeBuild | undefined;
  /** The folder (or archive file) under `volumes`, as written, relative to the file. */
  readonly folder: string | undefined;
  /** `[host:]port` for `serve -p`; undefined: 127.0.0.1 and a free port. */
  readonly publish: string | undefined;
  readonly spa: boolean;
  readonly isolate: 'require-corp' | 'credentialless' | undefined;
  readonly reload: 'full' | 'morph' | undefined;
  /** Keys of the service that are not read, in file order (`build.<key>` for one inside `build`). */
  readonly ignored: readonly string[];
}

const isMapping = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isPath = (s: string): boolean => s === '.' || s === '..' || s.startsWith('./') || s.startsWith('../') || s.startsWith('/');
const isDigits = (s: string): boolean => /^[0-9]+$/.test(s);

function fail(label: string, detail: string): never {
  throw new SitefileError('E_DATA', `${label}: ${detail}`);
}

/** Whether a parsed file is a Compose file: a mapping with `services` and no `servers`. */
export function isComposeDefinition(value: unknown): boolean {
  return isMapping(value) && 'services' in value && !('servers' in value);
}

function labelsOf(raw: unknown): Map<string, string | undefined> | undefined {
  const out = new Map<string, string | undefined>();
  if (raw === undefined || raw === null) return out;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== 'string') return undefined;
      const eq = item.indexOf('=');
      out.set(eq === -1 ? item : item.slice(0, eq), eq === -1 ? '' : item.slice(eq + 1));
    }
    return out;
  }
  if (!isMapping(raw)) return undefined;
  for (const [k, v] of Object.entries(raw)) {
    if (v !== null && typeof v === 'object') return undefined;
    out.set(k, typeof v === 'string' ? v : typeof v === 'boolean' ? String(v) : v === null ? '' : undefined);
  }
  return out;
}

function namesOf(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'string' || x === '')) return undefined;
  return raw as string[];
}

/**
 * Check the shape of a parsed Compose file. `dirs` gives the directory of the services that came from an
 * included file (`src/compose-include.ts`).
 */
export function parseComposeDefinition(value: unknown, label: string, dir: string, dirs?: ReadonlyMap<string, string>): ComposeFile {
  if (!isMapping(value)) fail(label, 'a Compose file must be a mapping with a services key');
  const raw = value['services'];
  if (!isMapping(raw) || Object.keys(raw).length === 0) fail(label, 'services must be a non-empty mapping of name: service');
  const services: ComposeService[] = [];
  for (const [name, s] of Object.entries(raw)) {
    if (!NAME_RE.test(name)) fail(label, `'${name}' is not a valid service name (letters, digits, '_', '.', '-'; at most 63)`);
    // A key of digits only would be reordered by JavaScript objects; file order is the start order.
    if (isDigits(name)) fail(label, `'${name}' is not a valid service name here: use at least one letter`);
    const where = `service '${name}'`;
    if (!isMapping(s)) fail(label, `${where} must be a mapping`);
    const image = s['image'];
    if (image !== undefined && image !== null && (typeof image !== 'string' || image === '')) fail(label, `${where}: image must be a non-empty string`);
    const labels = labelsOf(s['labels']);
    if (!labels) fail(label, `${where}: labels must be a mapping of name: value or a list of name=value`);
    const site = labels.get(COMPOSE_LABELS.site);
    if (labels.has(COMPOSE_LABELS.site) && site !== 'true' && site !== 'false') fail(label, `${where}: label ${COMPOSE_LABELS.site} must be true or false`);
    const profiles = namesOf(s['profiles']);
    if (!profiles) fail(label, `${where}: profiles must be a list of names`);
    const d = s['depends_on'];
    const dependsOn = isMapping(d) ? Object.keys(d) : namesOf(d);
    if (!dependsOn) fail(label, `${where}: depends_on must be a list of service names or a mapping of them`);
    services.push({ name, dir: dirs?.get(name) ?? dir, raw: s, image: typeof image === 'string' ? image : undefined, site: site === undefined ? undefined : site === 'true', labels, profiles, dependsOn });
  }
  for (const s of services) {
    for (const d of s.dependsOn) {
      if (!services.some((x) => x.name === d)) fail(label, `service '${s.name}': depends_on names '${d}', which is not a service of this file`);
    }
  }
  const cycle = findCycle(services);
  if (cycle) fail(label, `depends_on forms a cycle: ${cycle.join(' -> ')}`);
  const ignored = Object.keys(value).filter((k) => !TOP_KEYS.includes(k) && !k.startsWith('x-'));
  const name = typeof value['name'] === 'string' ? value['name'] : undefined;
  return { label, name, dir, services, ignored, unset: [], composeProfiles: undefined };
}

/**
 * A Compose file read for the names of its services only, with nothing checked (`down`): a file that `up`
 * would refuse, or whose included files are gone, can still be used to stop what it started.
 */
export function composeNamesOnly(value: unknown, label: string, dir: string): ComposeFile {
  const raw = isMapping(value) ? value['services'] : undefined;
  const services = Object.keys(isMapping(raw) ? raw : {}).map((name): ComposeService => ({ name, dir, raw: {}, image: undefined, site: undefined, labels: new Map(), profiles: [], dependsOn: [] }));
  return { label, name: undefined, dir, services, ignored: [], unset: [], composeProfiles: undefined };
}

/** The first dependency cycle, as `a, b, a`, searching services in file order and dependencies as written. */
function findCycle(services: readonly ComposeService[]): string[] | undefined {
  const done = new Set<string>();
  const stack: string[] = [];
  const visit = (name: string): string[] | undefined => {
    const at = stack.indexOf(name);
    if (at !== -1) return [...stack.slice(at), name];
    if (done.has(name)) return undefined;
    stack.push(name);
    for (const d of services.find((s) => s.name === name)?.dependsOn ?? []) {
      const c = visit(d);
      if (c) return c;
    }
    stack.pop();
    done.add(name);
    return undefined;
  };
  for (const s of services) {
    const c = visit(s.name);
    if (c) return c;
  }
  return undefined;
}

/** `names` and every service they depend on, directly or through other services (sites or not). */
export function composeClosure(file: ComposeFile, names: readonly string[]): Set<string> {
  const out = new Set<string>();
  const visit = (name: string): void => {
    if (out.has(name)) return;
    out.add(name);
    for (const d of file.services.find((s) => s.name === name)?.dependsOn ?? []) visit(d);
  };
  for (const n of names) visit(n);
  return out;
}

/**
 * `names` (in file order) so that every service comes after the services it depends on, directly or through
 * services that are not in `names` (which are left out). The file has no cycle ({@link parseComposeDefinition}).
 */
export function composeOrder(file: ComposeFile, names: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (name: string): void => {
    if (seen.has(name)) return;
    seen.add(name);
    for (const d of file.services.find((s) => s.name === name)?.dependsOn ?? []) visit(d);
    if (names.includes(name)) out.push(name);
  };
  for (const n of names) visit(n);
  return out;
}

/** Whether a service is selected: it has no `profiles`, or one of them is active (`*` activates all). */
export function profileSelected(s: ComposeService, active: readonly string[]): boolean {
  return s.profiles.length === 0 || active.includes('*') || s.profiles.some((p) => active.includes(p));
}

/** The context of `build` as written (`.` by default), or undefined when `build` is absent or has another shape. */
export function composeBuildContext(s: ComposeService): string | undefined {
  const b = s.raw['build'];
  if (typeof b === 'string' && b !== '') return b;
  if (!isMapping(b)) return undefined;
  const c = b['context'];
  if (c === undefined || c === null) return '.';
  return typeof c === 'string' && c !== '' ? c : undefined;
}

/** Whether `build` names its own file (`build.dockerfile`). */
export function composeBuildNamesFile(s: ComposeService): boolean {
  const b = s.raw['build'];
  return isMapping(b) && b['dockerfile'] !== undefined && b['dockerfile'] !== null;
}

/** Whether a service lists anything under `volumes`. */
export function composeHasVolumes(s: ComposeService): boolean {
  const v = s.raw['volumes'];
  return Array.isArray(v) && v.length > 0;
}

/** What a service that is not a site is, for messages: `image postgres:16`, `build ./worker` or `no image`. */
export function composeDescribe(s: ComposeService): string {
  if (s.image !== undefined) return `image ${s.image}`;
  const context = composeBuildContext(s);
  return context !== undefined ? `build ${context}` : s.raw['build'] !== undefined && s.raw['build'] !== null ? 'build' : 'no image';
}

/** One entry of `ports` as `[host:]port` for `serve -p` (undefined: a free port on 127.0.0.1). */
function publishOf(label: string, where: string, entry: unknown): string | undefined {
  const shape = (): never => fail(label, `${where}: ports: expected [host:][published:]target or a mapping with published`);
  // A number is a target port alone: the host port is free to choose.
  if (typeof entry === 'number') return Number.isSafeInteger(entry) && entry >= 0 ? undefined : shape();
  if (typeof entry === 'string') {
    const bad = (): never => fail(label, `${where}: ports: expected [host:][published:]target, got '${entry}'`);
    let s = entry;
    const slash = s.indexOf('/');
    if (slash !== -1) {
      if (s.slice(slash + 1) !== 'tcp') fail(label, `${where}: ports: protocol must be tcp`);
      s = s.slice(0, slash);
    }
    let host: string | undefined;
    if (s.startsWith('[')) {
      const close = s.indexOf(']');
      if (close === -1 || s[close + 1] !== ':') bad();
      host = s.slice(0, close + 1);
      s = s.slice(close + 2);
    }
    let fields = s.split(':');
    if (host === undefined && fields.length === 3) {
      host = fields[0] as string;
      fields = fields.slice(1);
    }
    if (fields.length > 2 || host === '') bad();
    const target = fields[fields.length - 1] as string;
    const published = fields.length === 2 ? (fields[0] as string) : undefined;
    if (!isDigits(target) || (published !== undefined && published !== '' && !isDigits(published))) bad();
    if (host !== undefined && published === undefined) bad();
    const port = published === undefined || published === '' ? undefined : published;
    return host !== undefined ? `${host}:${port ?? '0'}` : port;
  }
  if (!isMapping(entry)) return shape();
  const protocol = entry['protocol'];
  if (protocol !== undefined && protocol !== null && protocol !== 'tcp') fail(label, `${where}: ports: protocol must be tcp`);
  const p = entry['published'];
  let port: string | undefined;
  if (typeof p === 'number' && Number.isSafeInteger(p) && p >= 0) port = String(p);
  else if (typeof p === 'string' && isDigits(p)) port = p;
  else if (p !== undefined && p !== null && p !== '') fail(label, `${where}: ports: published must be a port number`);
  const ip = entry['host_ip'];
  if (ip !== undefined && ip !== null && (typeof ip !== 'string' || ip === '')) fail(label, `${where}: ports: host_ip must be a string`);
  if (typeof ip !== 'string') return port;
  return `${ip.includes(':') && !ip.startsWith('[') ? `[${ip}]` : ip}:${port ?? '0'}`;
}

/** The folder of one `volumes` entry, as written. */
function folderOf(label: string, where: string, entry: unknown): string {
  if (typeof entry === 'string') {
    const fields = entry.split(':');
    const source = fields[0] as string;
    if (fields.length < 2 || !isPath(source)) fail(label, `${where}: volumes: '${entry}' is not a folder mount (expected ./folder:/path)`);
    return source;
  }
  const source = isMapping(entry) ? entry['source'] : undefined;
  const type = isMapping(entry) ? entry['type'] : undefined;
  if (typeof source !== 'string' || !isPath(source) || (type !== undefined && type !== null && type !== 'bind')) {
    fail(label, `${where}: volumes: a site's volume is a bind mount of a folder (type: bind, source: ./folder)`);
  }
  return source;
}

function buildOf(label: string, where: string, raw: unknown, ignored: string[]): ComposeBuild | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'string' && raw !== '') return { context: raw, recipe: undefined, target: undefined, args: [] };
  if (!isMapping(raw)) fail(label, `${where}: build must be a context path or a mapping with context`);
  for (const k of Object.keys(raw)) if (!BUILD_KEYS.includes(k) && !k.startsWith('x-')) ignored.push(`build.${k}`);
  const text = (key: string): string | undefined => {
    const v = raw[key];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'string' || v === '') fail(label, `${where}: build.${key} must be a non-empty string`);
    return v;
  };
  const args: string[] = [];
  const a = raw['args'];
  const badArgs = (): never => fail(label, `${where}: build.args must be a mapping of NAME: value or a list of NAME=value`);
  if (Array.isArray(a)) {
    for (const item of a) {
      if (typeof item !== 'string') badArgs();
      args.push(item as string);
    }
  } else if (isMapping(a)) {
    for (const [k, v] of Object.entries(a)) {
      if (v === null) args.push(k);
      else if (typeof v === 'string' || typeof v === 'boolean' || typeof v === 'number') args.push(`${k}=${String(v)}`);
      else badArgs();
    }
  } else if (a !== undefined && a !== null) badArgs();
  return { context: text('context') ?? '.', recipe: text('dockerfile'), target: text('target'), args };
}

/**
 * What a site service asks for, read strictly: a bad value is `E_DATA` naming the file and the service.
 * The source is the folder under `volumes` when there is one, else the `build`, else the `image`.
 */
export function composeSite(file: ComposeFile, s: ComposeService): ComposeSite {
  const { label } = file;
  const where = `service '${s.name}'`;
  const ignored = Object.keys(s.raw).filter((k) => !SERVICE_KEYS.includes(k) && !k.startsWith('x-'));

  const flag = (name: string): boolean => {
    if (!s.labels.has(name)) return false;
    const v = s.labels.get(name);
    if (v !== 'true' && v !== 'false') fail(label, `${where}: label ${name} must be true or false`);
    return v === 'true';
  };
  for (const k of s.labels.keys()) {
    if (k.startsWith(LABEL_PREFIX) && !LABEL_NAMES.includes(k)) fail(label, `${where}: unknown label '${k}' (expected ${LABEL_NAMES.join(', ')})`);
  }
  const spa = flag(COMPOSE_LABELS.spa);
  let isolate: ComposeSite['isolate'];
  if (s.labels.has(COMPOSE_LABELS.isolate)) {
    const v = s.labels.get(COMPOSE_LABELS.isolate);
    if (v === 'true' || v === 'require-corp') isolate = 'require-corp';
    else if (v === 'credentialless') isolate = 'credentialless';
    else if (v !== 'false') fail(label, `${where}: label ${COMPOSE_LABELS.isolate} must be true, false, require-corp or credentialless`);
  }
  let reload: ComposeSite['reload'];
  if (s.labels.has(COMPOSE_LABELS.reload)) {
    const v = s.labels.get(COMPOSE_LABELS.reload);
    if (v === 'true' || v === 'morph') reload = 'morph';
    else if (v === 'full') reload = 'full';
    else if (v !== 'false') fail(label, `${where}: label ${COMPOSE_LABELS.reload} must be true, false, full or morph`);
  }

  const ports = s.raw['ports'];
  let publish: string | undefined;
  if (ports !== undefined && ports !== null) {
    if (!Array.isArray(ports)) fail(label, `${where}: ports must be a list`);
    if (ports.length > 1) fail(label, `${where}: a site listens on one port, ports lists ${ports.length}`);
    if (ports.length === 1) publish = publishOf(label, where, ports[0]);
  }

  const volumes = s.raw['volumes'];
  let folder: string | undefined;
  if (volumes !== undefined && volumes !== null) {
    if (!Array.isArray(volumes)) fail(label, `${where}: volumes must be a list`);
    if (volumes.length > 1) fail(label, `${where}: a site is served from one folder, volumes lists ${volumes.length}`);
    if (volumes.length === 1) folder = folderOf(label, where, volumes[0]);
  }

  const build = buildOf(label, where, s.raw['build'], ignored);
  if (folder === undefined && build === undefined && s.image === undefined) fail(label, `${where}: nothing to serve: give it an image, a build or a folder under volumes`);
  return { name: s.name, dir: s.dir, image: s.image, build, folder, publish, spa, isolate, reload, ignored };
}

/**
 * Whether a site service is one a container engine would refuse: it serves a folder and names neither an
 * `image` nor a `build` (`docker compose` rejects the whole file for that; issue #358).
 */
export function composeFolderOnly(s: ComposeService, site: ComposeSite): boolean {
  return site.folder !== undefined && site.image === undefined && (s.raw['build'] === undefined || s.raw['build'] === null);
}

/** A YAML key or scalar: plain when that is unambiguous, else double-quoted. */
function yamlName(s: string): string {
  return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(s) && !/^(true|false|null|yes|no|on|off|y|n)$/i.test(s) ? s : JSON.stringify(s);
}

/** One server of a servers file, with its `publish` already read (`parsePublish`). */
export interface ExportedServer {
  readonly name: string;
  readonly source: string;
  readonly spa: boolean;
  readonly bind: { readonly host: string; readonly port: number } | undefined;
}

/**
 * The servers of a servers file as a Compose file (`sitefile up --export compose`): a path is a folder under
 * `volumes`, mounted read-only at the web root of a stock static file server named as the `image`
 * ({@link COMPOSE_FOLDER_IMAGE}; a container engine needs one, sitefile serves the folder itself and never
 * pulls it); anything else is an `image`. `publish` becomes one `ports` entry (the target is the stock
 * image's port for a folder, the published port otherwise); every service carries `dev.sitefile.site`.
 */
export function composeFromServers(servers: readonly ExportedServer[]): string {
  const lines = ['services:'];
  for (const s of servers) {
    lines.push(`  ${yamlName(s.name)}:`);
    const folder = /^(\.\.?|~.*|\.\.?\/.*|\/.*|.*\/)$/.test(s.source);
    if (folder) {
      // `dist/` and `~x` are relative to the file, as `./dist/` and `./~x` are.
      const source = isPath(s.source) ? s.source : `./${s.source}`;
      lines.push(`    image: ${JSON.stringify(COMPOSE_FOLDER_IMAGE)}`);
      if (source.includes(':')) lines.push('    volumes:', '      - type: bind', `        source: ${JSON.stringify(source)}`, `        target: ${COMPOSE_FOLDER_TARGET}`, '        read_only: true');
      else lines.push('    volumes:', `      - ${JSON.stringify(`${source}:${COMPOSE_FOLDER_TARGET}:ro`)}`);
    } else lines.push(`    image: ${JSON.stringify(s.source)}`);
    if (s.bind !== undefined) {
      const host = s.bind.host.includes(':') ? `[${s.bind.host}]` : s.bind.host;
      const target = folder ? COMPOSE_FOLDER_PORT : s.bind.port;
      lines.push('    ports:', `      - ${JSON.stringify(s.bind.port === 0 ? `${host}::${COMPOSE_FOLDER_PORT}` : `${host}:${s.bind.port}:${target}`)}`);
    }
    lines.push('    labels:', `      ${COMPOSE_LABELS.site}: "true"`);
    if (s.spa) lines.push(`      ${COMPOSE_LABELS.spa}: "true"`);
  }
  return lines.join('\n') + '\n';
}
