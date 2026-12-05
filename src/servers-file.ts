import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { SitefileError } from './errors.js';
import type { InterpolationState } from './compose-env.js';
import { loadComposeDocument, readFailure } from './compose-include.js';
import { COMPOSE_FILES, composeNamesOnly, isComposeDefinition, parseComposeDefinition, type ComposeFile } from './compose-file.js';
import { parseYaml } from './yaml.js';
import { parseAttachSpec, type AttachSpec } from './attachments.js';

/**
 * The servers file (issue #223), for `sitefile up`, `down` and `ps`: several detached site servers
 * described in one place, like a Compose file.
 *
 * ```yaml
 * servers:
 *   docs:
 *     source: ./docs/dist     # a directory or archive file (relative to this file), or an image
 *     publish: 8081           # [host:]port, as serve -p (default 127.0.0.1, a free port)
 *     spa: true               # as serve --spa (default false)
 *     attach:                 # as serve --attach, in order (#374)
 *       - file: ./attach/gate.wasm      # relative to this file; a bare name: one the image suggests
 *         integrity: sha256:...
 *         config: "header=x-key;keys=a1"
 *         phases: [request]
 *       - ./attach/csp.wasm,phases=response   # or an --attach value
 * ```
 *
 * Each key under `servers` is the server's name (as `serve -d --name`).
 */
export const SERVERS_FILES: readonly string[] = ['sitefile.servers.yaml', 'sitefile.servers.yml', 'sitefile.servers.json'];

export interface ServerSpec {
  readonly name: string;
  /** As written: `./dir`, `../site.zip`, `/abs`, an image reference or ID, or an archive file name. */
  readonly source: string;
  /** `[host:]port` as written (a number is its decimal form); undefined: 127.0.0.1 and a free port. */
  readonly publish: string | undefined;
  readonly spa: boolean;
  /** `attach:` (#374), module paths as written (relative to the file). */
  readonly attach: readonly AttachSpec[];
}

export interface ServersFile {
  /** The file as given (for messages). */
  readonly label: string;
  /** The directory relative sources are resolved against. */
  readonly dir: string;
  readonly servers: readonly ServerSpec[];
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const SERVER_KEYS = ['source', 'publish', 'spa', 'attach'] as const;
const ATTACH_KEYS = ['file', 'integrity', 'config', 'phases'] as const;

const isMapping = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function fail(label: string, detail: string): never {
  throw new SitefileError('E_DATA', `${label}: ${detail}`);
}

/** One `attach:` entry: an `--attach` value, or a mapping with a `file` (and `integrity`, `config`, `phases`), which can name any path. */
function attachEntry(label: string, at: string, v: unknown): AttachSpec {
  if (typeof v === 'string') {
    try {
      return parseAttachSpec(v);
    } catch (e) {
      if (e instanceof SitefileError) fail(label, `${at}: ${e.detail}`);
      throw e;
    }
  }
  if (!isMapping(v)) fail(label, `${at} must be an --attach value or a mapping with a file`);
  for (const key of Object.keys(v)) {
    if (!(ATTACH_KEYS as readonly string[]).includes(key)) fail(label, `${at}: unknown key '${key}' (expected ${ATTACH_KEYS.join(', ')})`);
  }
  const file = v['file'];
  if (typeof file !== 'string' || file === '') fail(label, `${at}: file must be a non-empty string`);
  const integrity = v['integrity'];
  if (integrity !== undefined && integrity !== null && !(typeof integrity === 'string' && /^sha256:[0-9a-f]{64}$/.test(integrity))) fail(label, `${at}: integrity must be sha256: and 64 hex digits`);
  const config = v['config'];
  if (config !== undefined && config !== null && typeof config !== 'string') fail(label, `${at}: config must be a string`);
  const phases = v['phases'];
  let request = true;
  let response = true;
  if (phases !== undefined && phases !== null) {
    if (!Array.isArray(phases) || phases.length === 0 || !phases.every((p) => p === 'request' || p === 'response')) fail(label, `${at}: phases must be a list of request and response`);
    request = phases.includes('request');
    response = phases.includes('response');
  }
  return {
    module: file,
    ...(typeof integrity === 'string' ? { integrity } : {}),
    config: typeof config === 'string' ? config : '',
    request,
    response,
    sensitiveHeaders: false,
    setCookies: false,
  };
}

/**
 * What to call a file that could not be read (johnhenry/sitefile#368). Which of the two it is comes from its
 * content, which there is none of, so the name decides: `sitefile.servers.*` is a servers file, `compose.*` and
 * `docker-compose.*` are a Compose file, and any other name could be either.
 */
export function projectFileKind(file: string): string {
  const base = path.basename(file).toLowerCase();
  if (base.startsWith('sitefile.servers.')) return 'servers file';
  if (base.startsWith('compose.') || base.startsWith('docker-compose.')) return 'Compose file';
  return 'servers or Compose file';
}

/**
 * `file` when given, else the first of {@link SERVERS_FILES} in the current directory, else the first of the
 * Compose file names (`compose.yaml`, `compose.yml`, `docker-compose.yaml`, `docker-compose.yml`; issue #344).
 * A name that exists is the file even when it cannot be read (no permission, a directory): reading it says so,
 * and a later name is never used in its place.
 */
export async function findServersFile(file: string | undefined): Promise<string> {
  if (file !== undefined) return file;
  for (const name of [...SERVERS_FILES, ...COMPOSE_FILES]) {
    const there = await lstat(name).then(() => true, (e: NodeJS.ErrnoException) => e.code !== 'ENOENT' && e.code !== 'ENOTDIR');
    if (there) return name;
  }
  throw new SitefileError('E_NOT_FOUND', `no servers file: ${SERVERS_FILES.join(', ')} (or ${COMPOSE_FILES.join(', ')}) not found in the current directory (or pass -f)`);
}

/** Check the shape of a parsed servers file. */
export function parseServersDefinition(value: unknown, label: string, dir: string): ServersFile {
  if (!isMapping(value)) fail(label, 'a servers file must be a mapping with a servers key');
  for (const key of Object.keys(value)) if (key !== 'servers') fail(label, `unknown key '${key}' (expected servers)`);
  const raw = value['servers'];
  if (!isMapping(raw) || Object.keys(raw).length === 0) fail(label, 'servers must be a non-empty mapping of name: server');
  const servers: ServerSpec[] = [];
  for (const [name, s] of Object.entries(raw)) {
    if (!NAME_RE.test(name)) fail(label, `'${name}' is not a valid server name (letters, digits, '_', '.', '-'; at most 63)`);
    // A key of digits only would be reordered by JavaScript objects; file order is the start order.
    if (/^[0-9]+$/.test(name)) fail(label, `'${name}' is not a valid server name here: use at least one letter`);
    const where = `server '${name}'`;
    if (!isMapping(s)) fail(label, `${where} must be a mapping with a source`);
    for (const key of Object.keys(s)) {
      if (!(SERVER_KEYS as readonly string[]).includes(key)) fail(label, `${where}: unknown key '${key}' (expected ${SERVER_KEYS.join(', ')})`);
    }
    const source = s['source'];
    if (typeof source !== 'string' || source === '') fail(label, `${where}: source must be a non-empty string`);
    const publish = s['publish'];
    if (publish !== undefined && publish !== null && typeof publish !== 'string' && !(typeof publish === 'number' && Number.isSafeInteger(publish) && publish >= 0)) {
      fail(label, `${where}: publish must be [host:]port (a string or a port number)`);
    }
    const spa = s['spa'];
    if (spa !== undefined && spa !== null && typeof spa !== 'boolean') fail(label, `${where}: spa must be true or false`);
    const rawAttach = s['attach'];
    if (rawAttach !== undefined && rawAttach !== null && !Array.isArray(rawAttach)) fail(label, `${where}: attach must be a list`);
    const attach = (Array.isArray(rawAttach) ? (rawAttach as unknown[]) : []).map((entry, i) => attachEntry(label, `${where}: attach[${i}]`, entry));
    servers.push({ name, source, publish: publish === undefined || publish === null ? undefined : String(publish), spa: spa === true, attach });
  }
  return { label, dir, servers };
}

/**
 * Read a servers file or a Compose file (.yaml, .yml or .json) as data. A file that cannot be read is named by
 * what its name says it is ({@link projectFileKind}): `E_NOT_FOUND` when it does not exist, `E_UNSUPPORTED_FILE`
 * with the reason when it does (a directory, no permission).
 */
export async function readDefinition(file: string): Promise<unknown> {
  const base = path.basename(file).toLowerCase();
  const json = base.endsWith('.json');
  const kind = projectFileKind(file);
  if (!json && !base.endsWith('.yaml') && !base.endsWith('.yml')) {
    throw new SitefileError('E_USAGE', `${kind} '${file}': unknown format (use a .yaml, .yml or .json file)`);
  }
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (e) {
    const why = await readFailure(file);
    if (why === undefined) throw new SitefileError('E_NOT_FOUND', `cannot read ${kind} '${file}'`, undefined, { cause: e });
    throw new SitefileError('E_UNSUPPORTED_FILE', `cannot read ${kind} '${file}': ${why}`, undefined, { cause: e });
  }
  if (!json) return parseYaml(text, file);
  try {
    return JSON.parse(text.replace(/^\uFEFF/, '')) as unknown;
  } catch (e) {
    throw new SitefileError('E_DATA', `${file} is not valid JSON: ${(e as Error).message}`, undefined, { cause: e });
  }
}

/** Read and check a servers file (.yaml, .yml or .json). */
export async function loadServersFile(file: string): Promise<ServersFile> {
  return parseServersDefinition(await readDefinition(file), file, path.dirname(path.resolve(file)));
}

/** A servers file, or a Compose file (a mapping with `services` and no `servers`; issue #344). */
export type ProjectFile = { readonly kind: 'servers'; readonly file: ServersFile } | { readonly kind: 'compose'; readonly file: ComposeFile };

export interface ProjectOptions {
  /** `--env-file` paths, for a Compose file's variables (none: `.env` beside the file). */
  readonly envFiles?: readonly string[];
  /**
   * false: a Compose file is read for the names of its own services only, and nothing in it is checked,
   * interpolated or followed (`down`). Default true.
   */
  readonly interpolate?: boolean;
  /** `--allow-outside`: `include` and `extends.file` may name files outside the Compose file's directory. */
  readonly allowOutside?: boolean;
}

/**
 * Read and check a servers file or a Compose file; which one it is comes from its content, not its name.
 * A Compose file's string values are interpolated (`${VAR}`, issue #359; `src/compose-env.ts`): an invalid
 * `$` or a required variable that is missing is `E_DATA` naming the file and the value's path. Its `include`
 * and `extends` are followed (`src/compose-include.ts`). A servers file's values are taken as written.
 */
export async function loadProjectFile(file: string, options: ProjectOptions = {}): Promise<ProjectFile> {
  const value = await readDefinition(file);
  const dir = path.dirname(path.resolve(file));
  if (!isComposeDefinition(value)) return { kind: 'servers', file: parseServersDefinition(value, file, dir) };
  if (options.interpolate === false) return { kind: 'compose', file: composeNamesOnly(value, file, dir) };
  const state: InterpolationState = { unset: [] };
  const doc = await loadComposeDocument(file, dir, value, { envFiles: options.envFiles ?? [], allowOutside: options.allowOutside ?? false, state, read: readDefinition });
  return { kind: 'compose', file: { ...parseComposeDefinition(doc.value, file, dir, doc.dirs), unset: state.unset, composeProfiles: doc.lookup('COMPOSE_PROFILES') } };
}
