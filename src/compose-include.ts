import { promises as fs } from 'node:fs';
import path from 'node:path';
import { composeEnvironment, interpolateValue, type InterpolationState, type Lookup } from './compose-env.js';
import { SitefileError } from './errors.js';

/**
 * `include` and `extends` of a Compose file (issue #359), for the keys `sitefile up` reads.
 *
 * ```yaml
 * include:
 *   - ./docs/compose.yaml                 # its services join this file's; its paths are relative to its folder
 *   - path: ./api/compose.yaml
 *     project_directory: ./api            # what its relative paths are resolved against (default: its folder)
 *     env_file: ./api/dev.env             # its variables (default: .env in its project directory)
 * services:
 *   app:
 *     extends: base                       # or { service: base, file: ./common.yaml }
 *     ports: ["8081:80"]
 * ```
 *
 * - An included file is read as a Compose file of its own: interpolated with its own variables (the
 *   environment, then the including file's variables, then its env file), its own `include` and `extends`
 *   followed, and its services added before the including file's. A service name defined twice is an error.
 * - `extends` gives a service the keys of another one, of the same file or of `file`. Mappings merge key by
 *   key (`labels`, `build`, …; a `labels` list of `name=value` counts as a mapping), sequences append (`ports`,
 *   `profiles`, …; an entry equal to one already there is not repeated, and a `volumes` entry replaces the
 *   base's entry with the same container path), anything else is replaced by the extending service's value.
 *   Relative paths of a base from another folder (`build`, `volumes`) are made absolute.
 * - Every path (an included file, its `project_directory` and `env_file`, an `extends.file`) must be inside the
 *   project directory, the folder of the Compose file given to the command, also after symbolic links are
 *   followed; `allowOutside` (`--allow-outside`) lifts that.
 * - Includes nest at most {@link MAX_INCLUDE_DEPTH} files deep; a cycle of includes or of `extends` is an error.
 */
export const MAX_INCLUDE_DEPTH = 16;

type Raw = Record<string, unknown>;
const isMapping = (v: unknown): v is Raw => v !== null && typeof v === 'object' && !Array.isArray(v);
const isRelative = (s: string): boolean => s === '.' || s === '..' || s.startsWith('./') || s.startsWith('../');

export interface IncludeOptions {
  /** `--env-file` paths for the file given to the command. */
  readonly envFiles: readonly string[];
  /** `--allow-outside`: paths may leave the project directory. */
  readonly allowOutside: boolean;
  readonly state: InterpolationState;
  /** Read a .yaml, .yml or .json file as data (`readDefinition`). */
  readonly read: (file: string) => Promise<unknown>;
}

export interface ComposeDocument {
  /** The file's data, interpolated, without `include`, its `services` holding every service with `extends` applied. */
  readonly value: Raw;
  /** Service name → the directory its relative paths are resolved against, for services of included files. */
  readonly dirs: ReadonlyMap<string, string>;
  /** The variables of the file given to the command. */
  readonly lookup: Lookup;
}

interface Context {
  readonly options: IncludeOptions;
  /** The project directory and its real path. */
  readonly root: string;
  readonly realRoot: string;
}

function fail(label: string, detail: string): never {
  throw new SitefileError('E_DATA', `${label}: ${detail}`);
}

const within = (root: string, p: string): boolean => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** The real path of `p`, or for one that does not exist, of the nearest folder that does with the rest added. */
async function realOf(p: string): Promise<string> {
  try {
    return await fs.realpath(p);
  } catch {
    const parent = path.dirname(p);
    return parent === p ? p : path.join(await realOf(parent), path.basename(p));
  }
}

/** `written` (relative to `dir`) as an absolute path, refused when it leaves the project directory. */
async function resolveInside(ctx: Context, label: string, what: string, dir: string, written: string): Promise<string> {
  const abs = path.resolve(dir, written);
  if (ctx.options.allowOutside) return abs;
  const real = await realOf(abs);
  if (!within(ctx.root, abs) || !within(ctx.realRoot, real)) {
    throw new SitefileError('E_PATH_ESCAPE', `${label}: ${what} '${written}' is outside the project directory (pass --allow-outside to allow it)`);
  }
  return abs;
}

/**
 * Why a file that could not be read could not be: `undefined` when it does not exist (`E_NOT_FOUND`), else the
 * words a message ends with (`E_UNSUPPORTED_FILE`: it is there, and is not a file that can be read). Found by
 * looking at the file again, so that both implementations say the same whatever their platform's error text.
 */
export async function readFailure(file: string): Promise<string | undefined> {
  const missing = (e: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '');
  let st;
  try {
    st = await fs.stat(file);
  } catch (e) {
    return missing(e) ? undefined : 'permission denied';
  }
  if (st.isDirectory()) return 'it is a directory, not a file';
  try {
    await (await fs.open(file, 'r')).close();
  } catch (e) {
    if (missing(e)) return undefined;
    if (['EACCES', 'EPERM'].includes((e as NodeJS.ErrnoException).code ?? '')) return 'permission denied';
  }
  return 'it exists but could not be read';
}

/**
 * The data of an included or extended file; one that cannot be read is an error naming where it was asked for:
 * `E_NOT_FOUND` when it does not exist, `E_UNSUPPORTED_FILE` with the reason when it does ({@link readFailure}).
 */
async function readFile(ctx: Context, label: string, what: string, written: string, abs: string): Promise<unknown> {
  try {
    return await ctx.options.read(abs);
  } catch (e) {
    if (e instanceof SitefileError && e.code === 'E_NOT_FOUND') throw new SitefileError('E_NOT_FOUND', `${label}: ${what} '${written}' cannot be read`, undefined, { cause: e });
    if (e instanceof SitefileError && e.code === 'E_UNSUPPORTED_FILE') {
      throw new SitefileError('E_UNSUPPORTED_FILE', `${label}: ${what} '${written}' cannot be read: ${(await readFailure(abs)) ?? 'it exists but could not be read'}`, undefined, { cause: e });
    }
    throw e;
  }
}

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** A `labels` list of `name=value` as a mapping. */
function labelsMapping(list: readonly unknown[]): Raw | undefined {
  const out = new Map<string, unknown>();
  for (const item of list) {
    if (typeof item !== 'string') return undefined;
    const eq = item.indexOf('=');
    out.set(eq === -1 ? item : item.slice(0, eq), eq === -1 ? '' : item.slice(eq + 1));
  }
  return Object.fromEntries(out);
}

/** The container path of a `volumes` entry. */
function volumeTarget(entry: unknown): string | undefined {
  if (typeof entry === 'string') return entry.split(':')[1];
  return isMapping(entry) && typeof entry['target'] === 'string' ? entry['target'] : undefined;
}

/** `own` over `base`, by the rules of `extends`. */
function mergeValue(key: string, base: unknown, own: unknown): unknown {
  if (key === 'labels') {
    if (Array.isArray(base) && isMapping(own)) base = labelsMapping(base) ?? base;
    if (isMapping(base) && Array.isArray(own)) own = labelsMapping(own) ?? own;
  }
  if (isMapping(base) && isMapping(own)) return mergeMappings(base, own);
  if (Array.isArray(base) && Array.isArray(own)) {
    let out = [...base];
    for (const item of own) {
      const target = key === 'volumes' ? volumeTarget(item) : undefined;
      if (target !== undefined) out = out.filter((b) => volumeTarget(b) !== target);
      if (!out.some((b) => sameValue(b, item))) out.push(item);
    }
    return out;
  }
  return own;
}

function mergeMappings(base: Raw, own: Raw): Raw {
  const out = new Map<string, unknown>(Object.entries(base));
  for (const [k, v] of Object.entries(own)) out.set(k, out.has(k) ? mergeValue(k, out.get(k), v) : v);
  return Object.fromEntries(out);
}

/** A service whose relative `build` and `volumes` paths, written for `dir`, are absolute. */
function absolutePaths(service: Raw, dir: string): Raw {
  const abs = (s: string): string => (isRelative(s) ? path.resolve(dir, s) : s);
  const out = new Map<string, unknown>(Object.entries(service));
  const build = service['build'];
  if (typeof build === 'string') out.set('build', abs(build));
  else if (isMapping(build)) {
    const context = build['context'];
    out.set('build', { ...build, context: typeof context === 'string' ? abs(context) : context === undefined || context === null ? dir : context });
  }
  const volumes = service['volumes'];
  if (Array.isArray(volumes)) {
    out.set(
      'volumes',
      volumes.map((v: unknown) => {
        if (typeof v === 'string') {
          const colon = v.indexOf(':');
          return colon === -1 ? v : abs(v.slice(0, colon)) + v.slice(colon);
        }
        return isMapping(v) && typeof v['source'] === 'string' ? { ...v, source: abs(v['source']) } : v;
      }),
    );
  }
  return Object.fromEntries(out);
}

/** The services of one file's data with `extends` applied, in file order. */
async function extended(ctx: Context, label: string, dir: string, value: Raw, lookup: Lookup, files: readonly string[]): Promise<Map<string, Raw>> {
  const raw = value['services'];
  const out = new Map<string, Raw>();
  if (raw === undefined || raw === null) return out;
  if (!isMapping(raw)) fail(label, 'services must be a mapping of name: service');
  const resolve = async (name: string, chain: readonly string[]): Promise<Raw> => {
    const done = out.get(name);
    if (done) return done;
    const service = raw[name];
    // Shapes are checked by the reader; a service that is not a mapping has nothing to extend.
    if (!isMapping(service) || service['extends'] === undefined || service['extends'] === null) return service as Raw;
    const where = `service '${name}'`;
    if (chain.includes(name)) fail(label, `extends forms a cycle: ${[...chain.slice(chain.indexOf(name)), name].join(' -> ')}`);
    const e = service['extends'];
    const from = typeof e === 'string' ? { service: e } : e;
    if (!isMapping(from) || typeof from['service'] !== 'string' || from['service'] === '') fail(label, `${where}: extends must be a service name or a mapping with service (and file)`);
    for (const k of Object.keys(from)) if (k !== 'service' && k !== 'file') fail(label, `${where}: extends: unknown key '${k}' (expected service, file)`);
    const baseName = from['service'] as string;
    const file = from['file'];
    let base: Raw;
    if (file === undefined || file === null) {
      if (!Object.hasOwn(raw, baseName)) fail(label, `${where}: extends '${baseName}', which is not a service of this file`);
      base = await resolve(baseName, [...chain, name]);
    } else {
      if (typeof file !== 'string' || file === '') fail(label, `${where}: extends.file must be a path`);
      const abs = await resolveInside(ctx, label, 'extends.file', dir, file as string);
      const real = await realOf(abs);
      if (files.includes(real)) fail(label, `${where}: extends.file '${file as string}' forms a cycle`);
      if (files.length >= MAX_INCLUDE_DEPTH) fail(label, `${where}: extends.file is nested deeper than ${MAX_INCLUDE_DEPTH} files`);
      const other = interpolated(file as string, await readFile(ctx, label, 'extends.file', file as string, abs), lookup, ctx.options.state);
      const baseDir = path.dirname(abs);
      const services = await extended(ctx, file as string, baseDir, other, lookup, [...files, real]);
      const found = services.get(baseName);
      if (!found) fail(label, `${where}: extends '${baseName}', which is not a service of '${file as string}'`);
      base = baseDir === dir ? (found as Raw) : absolutePaths(found as Raw, baseDir);
    }
    if (!isMapping(base)) fail(label, `${where}: extends '${baseName}', which is not a mapping`);
    const own = Object.fromEntries(Object.entries(service).filter(([k]) => k !== 'extends'));
    return mergeMappings(base, own);
  };
  for (const name of Object.keys(raw)) out.set(name, await resolve(name, []));
  return out;
}

/** A file's data with its string values interpolated; it must be a mapping. */
function interpolated(label: string, value: unknown, lookup: Lookup, state: InterpolationState): Raw {
  if (!isMapping(value)) fail(label, 'a Compose file must be a mapping with a services key');
  return interpolateValue(value, lookup, state, (at, detail) => {
    throw new SitefileError('E_DATA', `${label}: ${at}: ${detail}`);
  }) as Raw;
}

interface Include {
  readonly path: string;
  readonly projectDirectory: string | undefined;
  readonly envFiles: readonly string[];
}

function includesOf(label: string, raw: unknown): Include[] {
  if (raw === undefined || raw === null) return [];
  const shape = (): never => fail(label, 'include must be a list of paths or of mappings with path (and project_directory, env_file)');
  if (!Array.isArray(raw)) return shape();
  return raw.map((entry: unknown): Include => {
    if (typeof entry === 'string' && entry !== '') return { path: entry, projectDirectory: undefined, envFiles: [] };
    if (!isMapping(entry)) return shape();
    for (const k of Object.keys(entry)) if (!['path', 'project_directory', 'env_file'].includes(k)) fail(label, `include: unknown key '${k}' (expected path, project_directory, env_file)`);
    const p = entry['path'];
    const one = Array.isArray(p) && p.length === 1 ? (p[0] as unknown) : p;
    if (Array.isArray(p) && p.length > 1) fail(label, 'include: several files in one path (an override) are not supported: list them as separate entries');
    if (typeof one !== 'string' || one === '') return shape();
    const dir = entry['project_directory'];
    if (dir !== undefined && dir !== null && (typeof dir !== 'string' || dir === '')) fail(label, 'include: project_directory must be a path');
    const env = entry['env_file'];
    const envFiles = env === undefined || env === null ? [] : Array.isArray(env) ? env : [env];
    if (envFiles.some((f) => typeof f !== 'string' || f === '')) fail(label, 'include: env_file must be a path or a list of paths');
    return { path: one, projectDirectory: typeof dir === 'string' ? dir : undefined, envFiles: envFiles as string[] };
  });
}

/** One file: its services (the included ones first) and the directory of each included one. */
async function load(ctx: Context, label: string, dir: string, value: unknown, lookup: Lookup, files: readonly string[]): Promise<{ value: Raw; services: Map<string, Raw>; dirs: Map<string, string> }> {
  const doc = interpolated(label, value, lookup, ctx.options.state);
  const services = new Map<string, Raw>();
  const dirs = new Map<string, string>();
  for (const inc of includesOf(label, doc['include'])) {
    const abs = await resolveInside(ctx, label, 'include', dir, inc.path);
    const real = await realOf(abs);
    if (files.includes(real)) fail(label, `include '${inc.path}' forms a cycle`);
    if (files.length >= MAX_INCLUDE_DEPTH) fail(label, `include is nested deeper than ${MAX_INCLUDE_DEPTH} files`);
    const childDir = inc.projectDirectory === undefined ? path.dirname(abs) : await resolveInside(ctx, label, 'include.project_directory', dir, inc.projectDirectory);
    const envFiles: string[] = [];
    for (const f of inc.envFiles) envFiles.push(await resolveInside(ctx, label, 'include.env_file', dir, f));
    // The including file's variables come before the included file's own.
    const childLookup = await composeEnvironment(childDir, `${inc.path.slice(0, inc.path.lastIndexOf('/') + 1)}.env`, envFiles, ctx.options.state, lookup);
    const child = await load(ctx, inc.path, childDir, await readFile(ctx, label, 'include', inc.path, abs), childLookup, [...files, real]);
    for (const [name, service] of child.services) {
      if (services.has(name)) fail(label, `include '${inc.path}': service '${name}' is already defined by another included file`);
      services.set(name, service);
      dirs.set(name, child.dirs.get(name) ?? childDir);
    }
  }
  for (const [name, service] of await extended(ctx, label, dir, doc, lookup, files)) {
    if (services.has(name)) fail(label, `service '${name}' is also defined by an included file`);
    services.set(name, service);
  }
  return { value: doc, services, dirs };
}

/**
 * The Compose file given to the command (`value`, read from `file` in `dir`), interpolated, with its
 * includes merged in and `extends` applied.
 */
export async function loadComposeDocument(file: string, dir: string, value: unknown, options: IncludeOptions): Promise<ComposeDocument> {
  const lookup = await composeEnvironment(dir, `${file.slice(0, file.lastIndexOf('/') + 1)}.env`, options.envFiles, options.state);
  const ctx: Context = { options, root: dir, realRoot: await realOf(dir) };
  const real = await realOf(path.resolve(file));
  const top = await load(ctx, file, dir, value, lookup, [real]);
  const out = new Map<string, unknown>(Object.entries(top.value).filter(([k]) => k !== 'include'));
  if (top.services.size > 0 || isMapping(top.value['services'])) out.set('services', Object.fromEntries(top.services));
  return { value: Object.fromEntries(out), dirs: top.dirs, lookup };
}
