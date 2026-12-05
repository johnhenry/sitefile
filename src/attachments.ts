// `serve --attach`: the spec an operator writes, and loading the modules it names into the chain a server runs
// (./attach.ts for what an attachment is, ./attach-node.ts for running one). Rust twin: rust/src/attach.rs
// (`parse_attach_spec`, `load_attachments`).
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  ATTACH_MAX_MODULE,
  ATTACH_MAX_RESULT,
  ATTACH_MEMORY_MIB,
  ATTACH_TIMEOUT_MS,
  createAttachmentChain,
  type AttachmentChain,
  type AttachmentDeclaration,
} from './attach.js';
import { checkAttachmentModule, NodeAttachmentRunner } from './attach-node.js';
import { sha256 } from './digest.js';
import { SitefileError } from './errors.js';
import { safeSegments } from './request-path.js';

/** One `--attach` value (or one `attach:` entry of a servers file), parsed. */
export interface AttachSpec {
  /** The module file, as written. */
  readonly module: string;
  /** `@sha256:<hex>`: the digest the file must have. */
  readonly integrity?: string;
  /** The text after the colon; handed to the module as it is. */
  readonly config: string;
  /** `phases=`: default both. */
  readonly request: boolean;
  readonly response: boolean;
  /** `headers=sensitive`. */
  readonly sensitiveHeaders: boolean;
  /** `cookies=set`. */
  readonly setCookies: boolean;
  /** `memory=<MiB>`, `timeout=<ms>`, `max-result=<bytes>`, `max-module=<bytes>` (absent: the server's default). */
  readonly memoryMiB?: number;
  readonly timeoutMs?: number;
  readonly maxResultBytes?: number;
  readonly maxModuleBytes?: number;
}

const usage = (message: string): never => {
  throw new SitefileError('E_USAGE', message);
};

const OPTIONS = 'headers=sensitive, cookies=set, phases=request|response|request+response, memory=<MiB>, timeout=<ms>, max-result=<bytes>, max-module=<bytes>';

/** A whole number from 1 to `max`, written in digits. */
export function attachNumber(flag: string, what: string, max: number, value: string): number {
  const n = /^[0-9]{1,10}$/.test(value) ? Number(value) : 0;
  if (n < 1 || n > max) usage(`${flag} expects ${what} from 1 to ${max}, got '${value}'`);
  return n;
}

/**
 * Parse `<module>[@sha256:<digest>][,<option>=<value>]...[:<config>]`. The config starts at the first `:` that is
 * not the one of `@sha256:` (or of a Windows drive, `C:\`), and is taken as it is, colons and commas included; so
 * a module path with a `,` or a `:` cannot be written here (the servers file can name any path).
 */
export function parseAttachSpec(spec: string): AttachSpec {
  const shape = (): never => usage(`--attach expects <module.wasm>[@sha256:<digest>][,option=value...][:<config>], got '${spec}'`);
  let from = /^[A-Za-z]:[\\/]/.test(spec) ? 2 : 0;
  let colon = -1;
  for (;;) {
    colon = spec.indexOf(':', from);
    if (colon === -1 || !spec.slice(0, colon).endsWith('@sha256')) break;
    from = colon + 1;
  }
  const head = colon === -1 ? spec : spec.slice(0, colon);
  const config = colon === -1 ? '' : spec.slice(colon + 1);
  const [first = '', ...options] = head.split(',');
  const at = first.lastIndexOf('@sha256:');
  const module = at === -1 ? first : first.slice(0, at);
  const integrity = at === -1 ? undefined : first.slice(at + 1);
  if (module === '') shape();
  if (integrity !== undefined && !/^sha256:[0-9a-f]{64}$/.test(integrity)) usage(`--attach ${module}: a digest is sha256: and 64 hex digits, got '${integrity}'`);
  let request = true;
  let response = true;
  let sensitiveHeaders = false;
  let setCookies = false;
  const numbers: { memoryMiB?: number; timeoutMs?: number; maxResultBytes?: number; maxModuleBytes?: number } = {};
  for (const option of options) {
    const eq = option.indexOf('=');
    const key = eq === -1 ? option : option.slice(0, eq);
    const value = eq === -1 ? '' : option.slice(eq + 1);
    const flag = `--attach ${module}: ${key}`;
    if (key === 'headers' && value === 'sensitive') sensitiveHeaders = true;
    else if (key === 'cookies' && value === 'set') setCookies = true;
    else if (key === 'phases' && ['request', 'response', 'request+response'].includes(value)) [request, response] = [value !== 'response', value !== 'request'];
    else if (key === 'memory') numbers.memoryMiB = attachNumber(flag, 'a number of MiB', 4096, value);
    else if (key === 'timeout') numbers.timeoutMs = attachNumber(flag, 'a number of milliseconds', 600000, value);
    else if (key === 'max-result') numbers.maxResultBytes = attachNumber(flag, 'a number of bytes', 67108864, value);
    else if (key === 'max-module') numbers.maxModuleBytes = attachNumber(flag, 'a number of bytes', 67108864, value);
    else usage(`--attach ${module}: unknown option '${option}' (${OPTIONS})`);
  }
  return { module, ...(integrity !== undefined ? { integrity } : {}), config, request, response, sensitiveHeaders, setCookies, ...numbers };
}

/**
 * One attachment as a server record keeps it (`attach` in `$SITEFILE_HOME/servers/<id>.json`, #374): `module` (an
 * absolute path, or the name of an attachment the image suggests), then only what differs from the defaults. The
 * record keeps `config` (it is a private file, mode 0600); `servers --json` leaves it out. Rust twin: `attach_record`.
 */
export interface AttachRecord {
  readonly module: string;
  readonly integrity?: string;
  readonly config?: string;
  readonly phases?: 'request' | 'response';
  readonly headers?: 'sensitive';
  readonly cookies?: 'set';
  readonly memory?: number;
  readonly timeout?: number;
  readonly maxResult?: number;
  readonly maxModule?: number;
}

/** A spec as its record entry; `withConfig` false leaves `config` out (what `servers --json` shows). */
export function attachRecord(spec: AttachSpec, withConfig: boolean): AttachRecord {
  return {
    module: spec.module,
    ...(spec.integrity !== undefined ? { integrity: spec.integrity } : {}),
    ...(withConfig && spec.config !== '' ? { config: spec.config } : {}),
    ...(spec.request !== spec.response ? { phases: spec.request ? ('request' as const) : ('response' as const) } : {}),
    ...(spec.sensitiveHeaders ? { headers: 'sensitive' as const } : {}),
    ...(spec.setCookies ? { cookies: 'set' as const } : {}),
    ...(spec.memoryMiB !== undefined ? { memory: spec.memoryMiB } : {}),
    ...(spec.timeoutMs !== undefined ? { timeout: spec.timeoutMs } : {}),
    ...(spec.maxResultBytes !== undefined ? { maxResult: spec.maxResultBytes } : {}),
    ...(spec.maxModuleBytes !== undefined ? { maxModule: spec.maxModuleBytes } : {}),
  };
}

/** A record entry ({@link attachRecord}) as a spec; undefined for an entry that is not one (a record written by hand). */
export function attachOfRecord(v: unknown): AttachSpec | undefined {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const m = v as Record<string, unknown>;
  const text = (k: string): string | undefined => (typeof m[k] === 'string' ? (m[k] as string) : undefined);
  const num = (k: string): number | undefined => (typeof m[k] === 'number' && Number.isSafeInteger(m[k]) && (m[k] as number) >= 0 ? (m[k] as number) : undefined);
  const module = text('module');
  if (module === undefined) return undefined;
  const phases = text('phases');
  const integrity = text('integrity');
  const numbers = { memoryMiB: num('memory'), timeoutMs: num('timeout'), maxResultBytes: num('maxResult'), maxModuleBytes: num('maxModule') };
  return {
    module,
    ...(integrity !== undefined ? { integrity } : {}),
    config: text('config') ?? '',
    request: phases !== 'response',
    response: phases !== 'request',
    sensitiveHeaders: text('headers') === 'sensitive',
    setCookies: text('cookies') === 'set',
    ...Object.fromEntries(Object.entries(numbers).filter(([, n]) => n !== undefined)),
  };
}

/** A spec whose module path is made absolute against `dir` (a name the image suggests is left as it is): what a detached server records. */
export function attachResolved(spec: AttachSpec, dir: string): AttachSpec {
  return isModulePath(spec.module) ? { ...spec, module: path.resolve(dir, spec.module) } : spec;
}

/** Whether a module spec names a file (a path, or a name ending in `.wasm`) rather than an attachment an image suggests. */
export function isModulePath(module: string): boolean {
  return /[\\/]/.test(module) || /\.wasm$/i.test(module);
}

/** The name an attachment is logged and listed under: its file name without `.wasm`. */
export function attachmentName(module: string): string {
  const base = module.split(/[\\/]/).pop() ?? module;
  return base.replace(/\.wasm$/i, '').replace(/[^A-Za-z0-9._-]/g, '_') || 'attachment';
}

/** One attachment of a running server: what `servers --json` and the server record say about it (never its config). */
export interface LoadedAttachment {
  readonly name: string;
  /** The module file, absolute; for an attachment the served image suggests, its path inside the image (`/_attach/x.wasm`). */
  readonly file: string;
  /** It came from the served image, by name. */
  readonly suggested?: true;
  readonly digest: string;
  readonly pinned: boolean;
  readonly declaration: AttachmentDeclaration;
}

export interface LoadedAttachments {
  readonly chain: AttachmentChain;
  readonly list: readonly LoadedAttachment[];
  /** Stop the workers. */
  close(): void;
}

export interface LoadAttachmentsOptions {
  /** `--attach-memory`, `--attach-timeout`: the defaults of attachments that do not set their own. */
  readonly memoryMiB?: number | undefined;
  readonly timeoutMs?: number | undefined;
  /** Where relative module paths start (default: the current directory). */
  readonly cwd?: string;
  readonly warn?: (message: string) => void;
  /** `error[E_ATTACHMENT]: …` lines, once per attachment and kind of failure. */
  readonly log?: (line: string) => void;
  /** The served image, when the source is one: what `--attach <name>` (no path) is looked up in. */
  readonly image?: ImageSuggestions | undefined;
}

/** What an image says about attachments: its labels, and its files. */
export interface ImageSuggestions {
  readonly labels: Readonly<Record<string, string>>;
  /** The bytes of a file of the image, or undefined. */
  readonly read: (path: string) => Uint8Array | undefined;
}

/** An attachment an image suggests with `dev.sitefile.attach.<name>.*` labels. A suggestion is never applied by itself. */
export interface AttachSuggestion {
  readonly name: string;
  /** `dev.sitefile.attach.<name>.digest`: `sha256:<hex>` of the module. */
  readonly digest: string;
  /** `dev.sitefile.attach.<name>.file`: a path under `/_attach/` inside the image. */
  readonly file: string;
  /** `dev.sitefile.attach.<name>.about`, made printable (at most 120 characters). */
  readonly about?: string;
}

const SUGGESTION_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const LABEL_PREFIX = 'dev.sitefile.attach.';

/**
 * The attachments `labels` suggest, by name. A suggestion needs a name of lower-case letters, digits, `_` and `-`,
 * a `digest` that is a sha256 and a `file` under `/_attach/`; anything else is not one (an image's labels are not
 * trusted to be well formed, and nothing of a malformed one is printed).
 */
export function attachSuggestions(labels: Readonly<Record<string, string>>): AttachSuggestion[] {
  const names = new Set<string>();
  for (const key of Object.keys(labels)) {
    if (!key.startsWith(LABEL_PREFIX)) continue;
    const rest = key.slice(LABEL_PREFIX.length);
    const dot = rest.lastIndexOf('.');
    if (dot > 0 && SUGGESTION_NAME.test(rest.slice(0, dot))) names.add(rest.slice(0, dot));
  }
  const out: AttachSuggestion[] = [];
  for (const name of [...names].sort()) {
    const digest = labels[`${LABEL_PREFIX}${name}.digest`];
    const file = labels[`${LABEL_PREFIX}${name}.file`];
    if (digest === undefined || file === undefined || !/^sha256:[0-9a-f]{64}$/.test(digest)) continue;
    const segs = file.startsWith('/_attach/') && !/[?#%]/.test(file) ? safeSegments(file) : undefined;
    if (!segs || segs.length < 2 || segs[0] !== '_attach') continue;
    const about = labels[`${LABEL_PREFIX}${name}.about`];
    const shown = about === undefined ? undefined : about.replace(/[^\x20-\x7e]/gu, '?').slice(0, 120);
    out.push({ name, digest, file: '/' + segs.join('/'), ...(shown !== undefined && shown !== '' ? { about: shown } : {}) });
  }
  return out;
}

/** The line `serve` prints for a suggestion it does not apply. */
export function suggestionNote(s: AttachSuggestion): string {
  return `this image suggests the attachment '${s.name}' (${s.digest})${s.about !== undefined ? `: ${s.about}` : ''}; it runs only with --attach ${s.name}`;
}

/** The server's own path check, for a `rewrite`: the decoded path with its trailing slash, as the handler takes it. */
export function safeRewrite(p: string): { path: string } | undefined {
  const segs = safeSegments(p);
  if (!segs) return undefined;
  return { path: '/' + segs.join('/') + (p.endsWith('/') && segs.length > 0 ? '/' : '') };
}

function declare(name: string, spec: AttachSpec, options: LoadAttachmentsOptions): AttachmentDeclaration {
  return {
    name,
    config: spec.config,
    request: spec.request,
    response: spec.response,
    sensitiveHeaders: spec.sensitiveHeaders,
    setCookies: spec.setCookies,
    limits: {
      memoryMiB: spec.memoryMiB ?? options.memoryMiB ?? ATTACH_MEMORY_MIB,
      timeoutMs: spec.timeoutMs ?? options.timeoutMs ?? ATTACH_TIMEOUT_MS,
      maxResultBytes: spec.maxResultBytes ?? ATTACH_MAX_RESULT,
    },
  };
}

/**
 * Read, check and compile the modules of `specs` (application order) and return the chain a server runs. Fails
 * closed: a module that is missing, too large, not WebAssembly, importing anything, without the ABI's exports or
 * not the pinned digest throws, and no server starts. A module without a digest is a warning that names it.
 */
export async function loadAttachments(specs: readonly AttachSpec[], options: LoadAttachmentsOptions = {}): Promise<LoadedAttachments> {
  const list: LoadedAttachment[] = [];
  const modules: Array<{ bytes: Uint8Array; limits: AttachmentDeclaration['limits'] }> = [];
  for (const spec of specs) {
    if (!isModulePath(spec.module)) {
      // A bare name: an attachment the served image suggests. Its labels pin it; the operator still names it.
      const name = spec.module;
      const suggested = options.image === undefined ? [] : attachSuggestions(options.image.labels);
      const s = suggested.find((x) => x.name === name);
      if (s === undefined) {
        const others = suggested.length > 0 ? ` (it suggests: ${suggested.map((x) => x.name).join(', ')})` : '';
        throw new SitefileError(
          'E_NOT_FOUND',
          options.image === undefined
            ? `attachment '${attachmentName(name)}': '${name}' is not a module file, and only an image suggests attachments by name; to attach a file, write its path (./${name}.wasm)`
            : `attachment '${attachmentName(name)}': the image suggests no attachment '${name}'${others}; to attach a file, write its path (./${name}.wasm)`,
        );
      }
      const bytes = options.image?.read(s.file);
      if (bytes === undefined) throw new SitefileError('E_ATTACHMENT', `attachment '${name}': the image's label names ${s.file}, which is not a file of the image`);
      const max = spec.maxModuleBytes ?? ATTACH_MAX_MODULE;
      if (sha256(bytes) !== s.digest) throw new SitefileError('E_INTEGRITY', `attachment '${name}': integrity mismatch: the image's label says ${s.digest}, its file ${s.file} is ${sha256(bytes)}`);
      const digest = checkAttachmentModule(name, bytes, spec.integrity, max);
      const declaration = declare(name, spec, options);
      list.push({ name, file: s.file, suggested: true, digest, pinned: true, declaration });
      modules.push({ bytes, limits: declaration.limits });
      continue;
    }
    const name = attachmentName(spec.module);
    const file = path.resolve(options.cwd ?? process.cwd(), spec.module);
    const max = spec.maxModuleBytes ?? ATTACH_MAX_MODULE;
    const st = await fs.stat(file).catch(() => undefined);
    if (st === undefined) throw new SitefileError('E_NOT_FOUND', `attachment '${name}': '${spec.module}' does not exist`);
    if (!st.isFile()) throw new SitefileError('E_ATTACHMENT', `attachment '${name}': '${spec.module}' is not a file`);
    if (st.size > max) throw new SitefileError('E_ATTACHMENT', `attachment '${name}': the module is ${st.size} bytes, more than the ${max} allowed`);
    const bytes = new Uint8Array(await fs.readFile(file));
    const digest = checkAttachmentModule(name, bytes, spec.integrity, max);
    if (spec.integrity === undefined) options.warn?.(`attachment '${name}' has no digest, so ${spec.module} is trusted as it is (pin it as ${spec.module}@${digest})`);
    const declaration = declare(name, spec, options);
    list.push({ name, file, digest, pinned: spec.integrity !== undefined, declaration });
    modules.push({ bytes, limits: declaration.limits });
  }
  const runner = new NodeAttachmentRunner(modules);
  try {
    await runner.warm();
  } catch (e) {
    runner.close();
    throw e instanceof SitefileError ? e : new SitefileError('E_ATTACHMENT', 'an attachment module could not be started');
  }
  const chain = createAttachmentChain(
    list.map((a) => a.declaration),
    runner,
    { safePath: safeRewrite, ...(options.log ? { log: options.log } : {}) },
  );
  return { chain, list, close: () => runner.close() };
}
