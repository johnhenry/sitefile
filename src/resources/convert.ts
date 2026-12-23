import type { SourceSpan } from '../errors.js';
import { sha256 } from '../digest.js';
import { extractArchive } from './archive.js';
import { looksLikeWarc, readWarc } from '../warc.js';
import { bundleValue } from './bundle-data.js';
import { readWebBundle } from './wbn-reader.js';
import { contentResource, provenanceOf, type BytesInfo, type ContentKind } from './convert-content.js';
import { DEFAULT_ARCHIVE_LIMITS, type ArchiveLimits, type Resource } from './types.js';

export { verifyIntegrity, type BytesInfo } from './convert-content.js';

/** Turn fetched or read bytes into a resource of the requested kind. */
export async function bytesToResource(
  bytes: Uint8Array,
  kind: ContentKind | 'tree' | 'wbn',
  info: BytesInfo,
  span?: SourceSpan,
  archiveLimits: ArchiveLimits = DEFAULT_ARCHIVE_LIMITS,
): Promise<Resource> {
  if (kind !== 'tree' && kind !== 'wbn') return contentResource(bytes, kind, info, span);
  // The provenance digest is that of the archive bytes, which is what pins and the lockfile cover.
  const provenance = provenanceOf(info, sha256(bytes));
  if (kind === 'wbn') {
    return { kind: 'value', format: 'wbn', value: bundleValue(readWebBundle(bytes, info.uri, archiveLimits, span)), provenance };
  }
  const tree = looksLikeWarc(bytes) ? readWarc(bytes, info.uri, archiveLimits, span) : await extractArchive(bytes, info.uri, archiveLimits, span);
  return { kind: 'tree', tree, provenance };
}
