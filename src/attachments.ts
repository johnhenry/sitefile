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
  /** The module file, absolute. */
  readonly file: string;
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
}

/** The server's own path check, for a `rewrite`: the decoded path with its trailing slash, as the handler takes it. */
export function safeRewrite(p: string): { path: string } | undefined {
  const segs = safeSegments(p);
  if (!segs) return undefined;
  return { path: '/' + segs.join('/') + (p.endsWith('/') && segs.length > 0 ? '/' : '') };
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
    const declaration: AttachmentDeclaration = {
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
