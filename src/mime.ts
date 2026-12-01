// Content types by path. Its own module (no `node:` imports, no `Buffer`) so the site handler
// (src/site-handler.ts) can run outside Node.
import { MIME_TYPES, WELL_KNOWN_TYPES } from './mime-data.js';

/** Content types by extension and well-known path (tools/gen-mime.mjs; the same tables as rust/src/mime_data.rs). */
const MIME: ReadonlyMap<string, string> = new Map(MIME_TYPES);
const WELL_KNOWN: ReadonlyMap<string, string> = new Map(WELL_KNOWN_TYPES);

/**
 * The content type `serve` and Web Bundle export give a tree path: a well-known extensionless path
 * (`/.well-known/apple-app-site-association`, ...) by its exact name, else by the extension, ASCII
 * case-insensitively (`application/octet-stream` when unknown).
 */
export function mimeTypeFor(path: string): string {
  const known = WELL_KNOWN.get(path);
  if (known !== undefined) return known;
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  const ext = dot < 0 ? '' : base.slice(dot + 1).replace(/[A-Z]/g, (c) => c.toLowerCase());
  return MIME.get(ext) ?? 'application/octet-stream';
}
