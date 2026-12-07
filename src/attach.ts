// Serve-time attachments, ABI v1 (docs/design/attachments.md, johnhenry/sitefile#374): what crosses into and out
// of an attachment, and the chain the site handler runs. No `node:` import: the module that runs WebAssembly under
// limits (`./attach-node.ts`) implements {@link AttachmentRunner}; an embedder may bring its own.
//
// An attachment is an import-free WebAssembly module that exports `memory`, `sitefile_alloc(len) -> ptr`,
// `sitefile_attach(ptr, len) -> (resultPtr << 32) | resultLen` and optionally `sitefile_attach_api_version() -> 1`.
// It is handed one UTF-8 JSON request and returns one UTF-8 JSON result; every call is a fresh instance.

/** Linear memory an attachment may use per call, in MiB. */
export const ATTACH_MEMORY_MIB = 64;
/** Wall-clock time one call may take, in milliseconds. */
export const ATTACH_TIMEOUT_MS = 50;
/** Largest result one call may return, in bytes. */
export const ATTACH_MAX_RESULT = 1024 * 1024;
/** Largest module file, in bytes. */
export const ATTACH_MAX_MODULE = 4 * 1024 * 1024;
/**
 * Calls of one attachment that may run at once in one server. A call that finds them all running waits for one to
 * end, up to its time limit, and then fails (kind `busy`).
 */
export const ATTACH_MAX_CALLS = 4;

/** Request headers an attachment sees only when it is declared `headers=sensitive`. */
export const SENSITIVE_HEADERS: readonly string[] = ['authorization', 'cookie', 'proxy-authorization'];

/**
 * Response headers no attachment may set or remove: the host computes them (framing, the encoding of the body it
 * sends) or needs them (`x-sitefile-server` is how `servers` knows its own server).
 */
export const HOST_HEADERS: readonly string[] = [
  'connection',
  'content-encoding',
  'content-length',
  'content-range',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'x-sitefile-proof',
  'x-sitefile-server',
];

/** The limits of one attachment. */
export interface AttachmentLimits {
  readonly memoryMiB: number;
  readonly timeoutMs: number;
  readonly maxResultBytes: number;
}

/** What the operator declared for one attachment. */
export interface AttachmentDeclaration {
  /** The name it is logged and listed under. */
  readonly name: string;
  /** The text after the colon of `--attach module:config`; the module parses it, sitefile does not. */
  readonly config: string;
  /** `phases=`: which phases it is called for (default both). */
  readonly request: boolean;
  readonly response: boolean;
  /** `headers=sensitive`: it sees {@link SENSITIVE_HEADERS} too. */
  readonly sensitiveHeaders: boolean;
  /** `cookies=set`: it may set `set-cookie`. */
  readonly setCookies: boolean;
  readonly limits: AttachmentLimits;
}

/** Why a call failed. `message` is the same text in both implementations for every kind. */
export class AttachmentFailure extends Error {
  constructor(
    readonly kind: 'timeout' | 'memory' | 'result' | 'trap' | 'abi' | 'invalid' | 'error' | 'busy',
    message: string,
  ) {
    super(message);
  }
}

/**
 * Runs one call of attachment `index` (its position in the chain): `request` is the UTF-8 JSON, the answer the
 * bytes the module returned. Rejects with an {@link AttachmentFailure} (kind `timeout`, `memory`, `result`, `trap`,
 * `abi` or `busy`); anything else it rejects with is treated as a trap.
 */
export interface AttachmentRunner {
  call(index: number, request: Uint8Array): Promise<Uint8Array>;
}

/** The request as the site handler hands it to the chain. */
export interface AttachedRequest {
  readonly method: string;
  /** The request path after `--base` is removed, decoded: what `_redirects` and `_headers` match. */
  readonly path: string;
  /** The path as received (percent-encoded, with the `--base` prefix). */
  readonly rawPath: string;
  /** The query string without its `?` (`''` when there is none). */
  readonly query: string;
  /** Lower-case names, sorted by name; a repeated header is one entry, its values joined with `, `. */
  readonly headers: ReadonlyArray<readonly [string, string]>;
  /** The client's address, when the listener knows it. */
  readonly remoteAddress?: string | undefined;
}

/** A response an attachment gave with `respond`. */
export interface AttachedResponse {
  readonly status: number;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly body: Uint8Array;
}

/** Header edits of one result: `remove` first, then `set` (a name set twice has two values). */
export interface HeaderEdit {
  readonly set: ReadonlyArray<readonly [string, string]>;
  readonly remove: readonly string[];
}

/** How the request phase ended. */
export type RequestPhase =
  | {
      readonly kind: 'continue';
      /** The path to answer: the request's, or the last `rewrite`. */
      readonly path: string;
      /** How many attachments of the chain took part (all of them). */
      readonly ran: number;
      /** `"before": true` edits: defaults under everything the handler sets itself, `_headers` included. */
      readonly before: readonly HeaderEdit[];
      /** The other edits: applied to the final response, over `_headers`. */
      readonly after: readonly HeaderEdit[];
    }
  | {
      readonly kind: 'respond';
      readonly response: AttachedResponse;
      /** How many attachments ran before the one that answered: their response phase still runs. */
      readonly ran: number;
      readonly before: readonly HeaderEdit[];
      readonly after: readonly HeaderEdit[];
    }
  /** `E_ATTACHMENT` (already logged): the request gets the plain 500 page, never the file. */
  | { readonly kind: 'failed' };

/** How the response phase ended. */
export type ResponsePhase =
  | {
      readonly kind: 'done';
      readonly status: number;
      readonly headers: ReadonlyArray<readonly [string, string]>;
      /** Set when an attachment replaced the response: the new body. */
      readonly body?: Uint8Array;
    }
  | { readonly kind: 'failed' };

/** The attachment chain as the site handler uses it. */
export interface AttachmentChain {
  /** How many attachments there are. */
  readonly length: number;
  /** The request phase, in order: each attachment sees the previous one's rewrite. */
  request(request: AttachedRequest): Promise<RequestPhase>;
  /**
   * The response phase for the first `ran` attachments, in order, on the final status and headers (lower-case
   * names): each sees the previous one's edits. `request.path` is the path that was answered. A `respond`
   * replaces the response: its headers go over `base` (the headers every response of the server carries) and the
   * body is the returned one.
   */
  response(
    request: AttachedRequest,
    ran: number,
    status: number,
    headers: ReadonlyArray<readonly [string, string]>,
    base: ReadonlyArray<readonly [string, string]>,
  ): Promise<ResponsePhase>;
}

const utf8 = new TextEncoder();

/** RFC 9110 `token`, lower-cased by the caller. */
const HEADER_NAME = /^[a-z0-9!#$%&'*+.^_`|~-]+$/;
/** Printable ASCII: what both implementations write as it is. */
const HEADER_VALUE = /^[\x20-\x7e]*$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function invalid(why: string): AttachmentFailure {
  return new AttachmentFailure('invalid', `the result is invalid: ${why}`);
}

function hex(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

function fromBase64(text: string): Uint8Array {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** A module's own words (an `error` result), made safe for a log line. */
function quoted(text: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[^\x20-\x7e]/gu, '?');
  return clean.length > 200 ? `${clean.slice(0, 200)}...` : clean;
}

/** The JSON one call gets. Field order is part of the ABI's documentation, not of its contract. */
export function attachRequestJson(
  d: AttachmentDeclaration,
  phase: 'request' | 'response',
  request: AttachedRequest,
  host: { readonly random: string; readonly now: number },
  response?: { readonly status: number; readonly headers: ReadonlyArray<readonly [string, string]> },
): string {
  const headers = d.sensitiveHeaders ? request.headers : request.headers.filter(([n]) => !SENSITIVE_HEADERS.includes(n));
  return JSON.stringify({
    phase,
    method: request.method,
    path: request.path,
    rawPath: request.rawPath,
    query: request.query,
    headers,
    client: request.remoteAddress !== undefined ? { address: request.remoteAddress } : {},
    config: d.config,
    random: host.random,
    now: host.now,
    ...(response !== undefined ? { status: response.status, responseHeaders: response.headers } : {}),
  });
}

/** What a result may be, after every field was checked. */
export type AttachResult =
  | { readonly kind: 'pass'; readonly edit: HeaderEdit; readonly before: boolean }
  | { readonly kind: 'rewrite'; readonly path: string; readonly edit: HeaderEdit; readonly before: boolean }
  | { readonly kind: 'respond'; readonly response: AttachedResponse };

function headerName(v: unknown, d: AttachmentDeclaration, what: string): string {
  if (typeof v !== 'string') throw invalid(`${what} must be a header name`);
  const name = v.replace(/[A-Z]/g, (c) => c.toLowerCase());
  if (!HEADER_NAME.test(name)) throw invalid(`${what} is not a header name`);
  if (HOST_HEADERS.includes(name)) throw invalid(`the header '${name}' is the server's own`);
  if (name === 'set-cookie' && !d.setCookies) throw invalid("'set-cookie' needs the attachment to be declared with cookies=set");
  return name;
}

function headerPairs(v: unknown, d: AttachmentDeclaration, what: string): Array<[string, string]> {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw invalid(`"${what}" must be a list of [name, value] pairs`);
  return v.map((pair: unknown) => {
    if (!Array.isArray(pair) || pair.length !== 2) throw invalid(`"${what}" must be a list of [name, value] pairs`);
    const name = headerName(pair[0], d, `a name in "${what}"`);
    const value: unknown = pair[1];
    if (typeof value !== 'string' || !HEADER_VALUE.test(value)) throw invalid(`the value of '${name}' must be printable ASCII`);
    return [name, value.replace(/^ +| +$/g, '')];
  });
}

/**
 * Check a path an attachment rewrote to: it starts with `/`, has no query or fragment, and is a path the server
 * itself would accept. Returns it, or undefined.
 */
export type SafePath = (path: string) => { readonly path: string } | undefined;

/**
 * Parse and check one result. Throws an {@link AttachmentFailure}: `result` (too large), `invalid` (not UTF-8
 * JSON, an unknown or wrong field) or `error` (the module's own `{"error": …}`).
 */
export function parseAttachResult(d: AttachmentDeclaration, phase: 'request' | 'response', out: Uint8Array, safePath: SafePath): AttachResult {
  if (out.byteLength > d.limits.maxResultBytes) throw new AttachmentFailure('result', `the result is larger than ${d.limits.maxResultBytes} bytes`);
  let msg: unknown;
  try {
    msg = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(out));
  } catch {
    throw new AttachmentFailure('invalid', 'the result is not UTF-8 JSON');
  }
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) throw invalid('it must be a JSON object');
  const r = msg as Record<string, unknown>;
  if ('error' in r) {
    if (typeof r.error !== 'string') throw invalid('"error" must be a string');
    throw new AttachmentFailure('error', `the module reported: ${quoted(r.error)}`);
  }
  const kinds = ['pass', 'rewrite', 'respond'].filter((k) => k in r);
  if (kinds.length !== 1) throw invalid('it must have exactly one of "pass", "rewrite", "respond" or "error"');
  const kind = kinds[0] as 'pass' | 'rewrite' | 'respond';
  const allowed = kind === 'respond' ? ['respond'] : [kind, 'set', 'remove', 'before'];
  for (const k of Object.keys(r)) if (!allowed.includes(k)) throw invalid(`"${quoted(k)}" is not a field of a "${kind}" result`);
  if (kind === 'respond') {
    const v = r.respond;
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw invalid('"respond" must be an object');
    const o = v as Record<string, unknown>;
    for (const k of Object.keys(o)) if (!['status', 'headers', 'text', 'bytes'].includes(k)) throw invalid(`"${quoted(k)}" is not a field of "respond"`);
    const status = o.status;
    if (typeof status !== 'number' || !Number.isInteger(status) || status < 200 || status > 599) throw invalid('"status" must be a whole number from 200 to 599');
    if ('text' in o && 'bytes' in o) throw invalid('"respond" takes "text" or "bytes", not both');
    let body: Uint8Array = new Uint8Array(0);
    if ('text' in o) {
      if (typeof o.text !== 'string') throw invalid('"text" must be a string');
      body = utf8.encode(o.text);
    } else if ('bytes' in o) {
      if (typeof o.bytes !== 'string' || !BASE64.test(o.bytes) || o.bytes.length % 4 !== 0) throw invalid('"bytes" must be a base64 string');
      body = fromBase64(o.bytes);
    }
    if ([204, 205, 304].includes(status) && body.byteLength > 0) throw invalid(`a ${status} response has no body`);
    const headers = headerPairs(o.headers, d, 'headers');
    if (!headers.some(([n]) => n === 'content-type') && body.byteLength > 0) headers.unshift(['content-type', 'bytes' in o ? 'application/octet-stream' : 'text/plain; charset=utf-8']);
    return { kind: 'respond', response: { status, headers, body } };
  }
  if ('before' in r && typeof r.before !== 'boolean') throw invalid('"before" must be true or false');
  const before = r.before === true;
  if (before && phase === 'response') throw invalid('"before" has no meaning in the response phase');
  if (r.remove !== undefined && !Array.isArray(r.remove)) throw invalid('"remove" must be a list of header names');
  const edit: HeaderEdit = {
    set: headerPairs(r.set, d, 'set'),
    remove: ((r.remove as unknown[] | undefined) ?? []).map((n) => headerName(n, d, 'a name in "remove"')),
  };
  if (kind === 'pass') {
    if (r.pass !== true) throw invalid('"pass" must be true');
    return { kind: 'pass', edit, before };
  }
  if (phase === 'response') throw invalid('"rewrite" is for the request phase');
  if (typeof r.rewrite !== 'string') throw invalid('"rewrite" must be a path');
  const to = r.rewrite.startsWith('/') && !/[?#]/.test(r.rewrite) ? safePath(r.rewrite) : undefined;
  if (to === undefined) throw invalid('"rewrite" must be a path inside the site, starting with "/"');
  return { kind: 'rewrite', path: to.path, edit, before };
}

/** Apply header edits to a list of lower-case headers, in order. */
export function applyHeaderEdits(headers: ReadonlyArray<readonly [string, string]>, edits: readonly HeaderEdit[]): Array<[string, string]> {
  let out: Array<[string, string]> = headers.map(([n, v]) => [n, v]);
  for (const e of edits) {
    const gone = new Set([...e.remove, ...e.set.map(([n]) => n)]);
    if (gone.size > 0) out = out.filter(([n]) => !gone.has(n));
    for (const [n, v] of e.set) out.push([n, v]);
  }
  return out;
}

const noEdit = (e: HeaderEdit): boolean => e.set.length === 0 && e.remove.length === 0;

/** What the host passes besides the request; replaced in tests. */
export interface AttachHostValues {
  /** 32 hex characters, fresh per call. */
  random(): string;
  /** Unix seconds. */
  now(): number;
}

const HOST_VALUES: AttachHostValues = {
  random: () => hex(crypto.getRandomValues(new Uint8Array(16))),
  now: () => Math.floor(Date.now() / 1000),
};

export interface AttachmentChainOptions {
  /** Told `error[E_ATTACHMENT]: …` once per attachment and kind of failure. */
  readonly log?: ((line: string) => void) | undefined;
  /** The server's own path check ({@link SafePath}). */
  readonly safePath: SafePath;
  readonly host?: AttachHostValues;
}

/**
 * The chain over `declarations` (application order) and a runner. Every failure is logged once per attachment
 * and kind and ends the phase as `failed`: nothing of a failed call is used.
 */
export function createAttachmentChain(declarations: readonly AttachmentDeclaration[], runner: AttachmentRunner, options: AttachmentChainOptions): AttachmentChain {
  const host = options.host ?? HOST_VALUES;
  const logged = new Set<string>();
  const fail = (d: AttachmentDeclaration, e: unknown): { kind: 'failed' } => {
    const f = e instanceof AttachmentFailure ? e : new AttachmentFailure('trap', 'the module trapped');
    const key = `${d.name}\0${f.kind}`;
    if (!logged.has(key)) {
      logged.add(key);
      options.log?.(`error[E_ATTACHMENT]: attachment '${d.name}': ${f.message}`);
    }
    return { kind: 'failed' };
  };
  const call = async (i: number, phase: 'request' | 'response', request: AttachedRequest, response?: { status: number; headers: ReadonlyArray<readonly [string, string]> }): Promise<AttachResult> => {
    const d = declarations[i] as AttachmentDeclaration;
    const json = attachRequestJson(d, phase, request, { random: host.random(), now: host.now() }, response);
    return parseAttachResult(d, phase, await runner.call(i, utf8.encode(json)), options.safePath);
  };
  return {
    length: declarations.length,
    async request(request) {
      let path = request.path;
      const before: HeaderEdit[] = [];
      const after: HeaderEdit[] = [];
      for (let i = 0; i < declarations.length; i++) {
        const d = declarations[i] as AttachmentDeclaration;
        if (!d.request) continue;
        let r: AttachResult;
        try {
          r = await call(i, 'request', { ...request, path });
        } catch (e) {
          return fail(d, e);
        }
        if (r.kind === 'respond') return { kind: 'respond', response: r.response, ran: i, before, after };
        if (!noEdit(r.edit)) (r.before ? before : after).push(r.edit);
        if (r.kind === 'rewrite') path = r.path;
      }
      return { kind: 'continue', path, ran: declarations.length, before, after };
    },
    async response(request, ran, status, headers, base) {
      let now: { status: number; headers: Array<[string, string]>; body?: Uint8Array } = { status, headers: headers.map(([n, v]) => [n, v]) };
      for (let i = 0; i < Math.min(ran, declarations.length); i++) {
        const d = declarations[i] as AttachmentDeclaration;
        if (!d.response) continue;
        let r: AttachResult;
        try {
          r = await call(i, 'response', request, { status: now.status, headers: now.headers });
        } catch (e) {
          return fail(d, e);
        }
        if (r.kind === 'respond') now = { status: r.response.status, headers: applyHeaderEdits(base, [{ set: r.response.headers, remove: [] }]), body: r.response.body };
        else if (r.kind === 'pass') now = { ...now, headers: applyHeaderEdits(now.headers, [r.edit]) };
      }
      return { kind: 'done', ...now };
    },
  };
}
