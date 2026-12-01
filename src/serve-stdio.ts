// `serve --stdio` (#339): the site handler with no listener. One JSON request per line on standard
// input, one JSON response per line on standard output (docs/CLI.md, "serve --stdio").
// Ported as `stdio_answer` in rust/src/server.rs.
import { answerResponse, createSiteHandler, createSiteResponder, originForm, siteRequest, type SiteHandlerOptions, type SiteRequest, type SiteResponder, type SiteTree } from './site-handler.js';

/** What a line that is not a request is answered with. */
export const STDIO_BAD_REQUEST = '{"error":"not a request"}';

/**
 * A request line: a JSON object `{"method"?, "target", "headers"?}`. `method` (default `GET`) is
 * printable ASCII without spaces; `target` is a non-empty string, sent as a request line would
 * carry it; `headers` maps names (lowercased here) to string values. Undefined for anything else.
 */
export function parseStdioRequest(line: string): SiteRequest | undefined {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const method = o.method ?? 'GET';
  if (typeof method !== 'string' || !/^[\x21-\x7e]+$/.test(method)) return undefined;
  if (typeof o.target !== 'string' || o.target === '') return undefined;
  const raw = o.headers ?? {};
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const headers: Record<string, string> = {};
  for (const [k, value] of Object.entries(raw)) {
    if (typeof value !== 'string') return undefined;
    headers[k.replace(/[A-Z]/g, (c) => c.toLowerCase())] = value;
  }
  return { method, target: o.target, headers };
}

/**
 * The request as a `Request`, when one can say exactly the same thing: the URL parser must not have
 * rewritten the target (`/a/../b`, a backslash, a fragment) and every header must have survived as
 * written. Otherwise undefined, and the request is answered from its parts, as the listener does.
 */
export function stdioFetchRequest(req: SiteRequest): Request | undefined {
  const headers = req.headers as Record<string, string>;
  try {
    const url = /^https?:\/\//i.test(req.target) ? req.target : `http://${headers.host ?? ''}${req.target}`;
    const request = new Request(url, { method: req.method, headers });
    const back = siteRequest(request);
    const names = Object.keys(headers);
    const same = back.method === req.method && back.target === originForm(req.target) && Object.keys(back.headers).length === names.length && names.every((n) => back.headers[n] === headers[n]);
    return same ? request : undefined;
  } catch {
    return undefined;
  }
}

/** A `Response` as a response line: `{"status","headers":[[name,value],...],"body":"<base64>"}`, headers as `Headers` lists them (sorted by name). */
export async function stdioResponseLine(response: Response): Promise<string> {
  const body = Buffer.from(await response.arrayBuffer()).toString('base64');
  return `{"status":${response.status},"headers":${JSON.stringify([...response.headers])},"body":"${body}"}`;
}

/** Answers request lines for one site. */
export class StdioSite {
  private readonly handle: (request: Request) => Promise<Response>;
  private readonly responder: SiteResponder;

  constructor(site: SiteTree | (() => SiteTree), options: SiteHandlerOptions = {}) {
    this.handle = createSiteHandler(site, options);
    this.responder = createSiteResponder(site, options);
  }

  /** The response line for a request line. */
  async answer(line: string): Promise<string> {
    const req = parseStdioRequest(line);
    if (req === undefined) return STDIO_BAD_REQUEST;
    const request = stdioFetchRequest(req);
    const response = request !== undefined ? await this.handle(request) : answerResponse(this.responder.gate(req) ?? (await this.responder.respond(req)));
    return stdioResponseLine(response);
  }
}
