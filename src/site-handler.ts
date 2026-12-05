// The site handler's public surface (`@johnhenry/sitefile/site-handler`): what `serve` answers for a request, with no
// listener and no `node:` import. Two functions and their types, and the attachment chain a handler may be given
// (`createAttachmentChain`, `AttachmentFailure`), nothing else. The implementation (`./site-core.ts`)
// is not a package entry point: the Node adapter (`./server.ts`) and the tests import it by path, and so reach the
// hooks and helpers an embedder does not need (`log`, `warn`, `injectReload`, the reply's `note`, the page constants,
// the byte-range and rewrite helpers). Documented in docs/CLI.md, "serve", under "The site handler".
import {
  createSiteHandler as coreHandler,
  createSiteResponder as coreResponder,
  type SiteCoreOptions,
  type SiteHandlerOptions,
  type SiteReply,
  type SiteRequest,
  type SiteTree,
} from './site-core.js';

export type {
  CachePreview,
  HtmlHandling,
  RoutingProfile,
  SiteContent,
  SiteFile,
  SiteHandlerOptions,
  SiteProxy,
  SiteProxyResponse,
  SiteReply,
  SiteRequest,
  SiteTree,
} from './site-core.js';

// Serve-time attachments: the chain an embedder passes as `attachments`, and what a runner of its own implements.
export {
  AttachmentFailure,
  createAttachmentChain,
  type AttachedRequest,
  type AttachedResponse,
  type AttachmentChain,
  type AttachmentChainOptions,
  type AttachmentDeclaration,
  type AttachmentLimits,
  type AttachmentRunner,
  type HeaderEdit,
  type RequestPhase,
  type ResponsePhase,
} from './attach.js';

/** The options an embedder passes, without anything only an adapter may set (a plain-JavaScript caller cannot smuggle those in). */
function publicOptions(options: SiteHandlerOptions): SiteHandlerOptions {
  const { injectReload: _reload, warn: _warn, log: _log, operator: _operator, ...rest } = (options ?? {}) as SiteCoreOptions;
  return rest;
}

/**
 * The site handler as a `(Request) => Promise<Response>`, for Deno, Bun, edge runtimes, service workers and tests:
 * `createSiteHandler(tree, { spa: true })(new Request('https://site.test/about'))`. The tree is a {@link SiteTree}
 * (or a function returning one, read per request). Throws when `base` or `rewriteBase` cannot be normalized.
 * `GET` and `HEAD` only (and `OPTIONS` with `cors`).
 */
export function createSiteHandler(site: SiteTree | (() => SiteTree), options: SiteHandlerOptions = {}): (request: Request) => Promise<Response> {
  return coreHandler(site, publicOptions(options));
}

/**
 * The same on request parts (`{ method, target, headers }`), where `target` is exactly as received (`/a/../b` is a
 * `400`, not normalized away), for servers that have no `Request` to give.
 */
export function createSiteResponder(site: SiteTree | (() => SiteTree), options: SiteHandlerOptions = {}): (request: SiteRequest) => Promise<SiteReply> {
  const respond = coreResponder(site, publicOptions(options));
  return async (request) => {
    const { response, bytes } = await respond(request);
    return { response, bytes };
  };
}
