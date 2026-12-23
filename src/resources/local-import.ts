// What the CLI build (`../executor.ts`) and the build core (`../build-core.ts`) do with a local IMPORT: read it from
// the context, then DRAFTS, SCHEMA and SORT BY. No `node:` import.
import { SitefileError } from '../errors.js';
import { decodeUtf8 } from '../render.js';
import { parseYaml } from '../yaml.js';
import { checkSchema, compileSchema } from '../schema.js';
import type { ImportSpec } from '../planner.js';
import type { ContextReader } from '../stages.js';
import type { DocumentMemo } from '../memo.js';
import { dataCollection, markdownCollection, sortDocuments, type MarkdownDocument } from './documents.js';
import { verifyIntegrity, type BytesInfo, type ContentKind } from './convert-content.js';
import type { Resource } from './resource.js';

/** How the caller turns what was read into a resource, and memoizes it. */
export interface LocalImportHooks {
  /** The origin of a directory's files (`Sitefile:3 IMPORT name`). */
  readonly origin: string;
  /** The memo key of what was read; `''` without a memo. */
  keyOf(raw: string): string;
  /** A collection of documents, memoized. */
  convert<T extends Resource>(key: string, compute: (docs?: DocumentMemo) => T): T;
  /** A file's conversion, memoized. */
  convertBytes(key: string, compute: () => Promise<Resource>): Promise<Resource>;
  toResource(bytes: Uint8Array, as: ContentKind | 'tree' | 'wbn', info: BytesInfo): Promise<Resource>;
}

/** Read the local import `spec`, whose context-relative path is `rel`. */
export async function readLocalImport(spec: ImportSpec, rel: string, local: ContextReader, hooks: LocalImportHooks): Promise<{ res: Resource; key: string }> {
  const { origin, keyOf, convert, convertBytes, toResource } = hooks;
  const kind = await local.stat(rel, spec.span);
  if (kind === 'directory') {
    if (spec.as === 'markdown') {
      if (spec.integrity) throw new SitefileError('E_VALIDATION', `IMPORT ${spec.name}: INTEGRITY applies to files, not directories`, spec.span);
      const tree = await local.readTree(rel, origin, spec.span);
      const key = keyOf(tree.provenance.digest);
      return {
        key,
        res: convert(key, (docs) => {
          const value = markdownCollection(tree.tree, spec.uri.replace(/\/+$/, ''), spec.span, docs);
          return { kind: 'value', format: 'markdown', value, provenance: tree.provenance };
        }),
      };
    }
    if (spec.as === 'json' || spec.as === 'yaml') {
      if (spec.integrity) throw new SitefileError('E_VALIDATION', `IMPORT ${spec.name}: INTEGRITY applies to files, not directories`, spec.span);
      const format = spec.as;
      const tree = await local.readTree(rel, origin, spec.span);
      const key = keyOf(tree.provenance.digest);
      return {
        key,
        res: convert(key, (docs) => {
          const value = dataCollection(tree.tree, format, spec.uri.replace(/\/+$/, ''), spec.span, docs);
          return { kind: 'value', format, value, provenance: tree.provenance };
        }),
      };
    }
    if (spec.as && spec.as !== 'tree') {
      throw new SitefileError('E_TYPE', `IMPORT ${spec.name}: '${spec.uri}' is a directory and cannot be imported AS ${spec.as}`, spec.span);
    }
    if (spec.integrity) throw new SitefileError('E_VALIDATION', `IMPORT ${spec.name}: INTEGRITY applies to files, not directories`, spec.span);
    const tree = await local.readTree(rel, origin, spec.span);
    return { key: keyOf(tree.provenance.digest), res: tree };
  }
  const file = await local.readFile(rel, spec.span);
  if (spec.integrity) verifyIntegrity(file.bytes, spec.integrity, spec.uri, spec.span);
  const key = keyOf(`${file.provenance.digest}\0${file.mode}\0${file.basename}`);
  if (!spec.as || spec.as === 'file') return { key, res: file };
  const as = spec.as as ContentKind | 'tree' | 'wbn'; // never 'sitefile': those are loaded apart
  return { key, res: await convertBytes(key, () => toResource(file.bytes, as, { uri: spec.uri, basename: file.basename, mode: file.mode })) };
}

/** `IMPORT … DRAFTS false`: leave out the elements whose `draft` is `true` (or the text `true`, as in a CSV cell). */
export function withoutDrafts(spec: ImportSpec, res: Resource): Resource {
  if (spec.drafts === undefined || res.kind !== 'value') return res;
  if (!Array.isArray(res.value)) {
    throw new SitefileError('E_TYPE', `IMPORT ${spec.name}: DRAFTS needs a list (a directory of documents, a CSV file or a JSON/YAML array), not a single value`, spec.span);
  }
  if (spec.drafts) return res;
  const isDraft = (d: unknown): boolean => d !== null && typeof d === 'object' && !Array.isArray(d) && ((d as Record<string, unknown>)['draft'] === true || (d as Record<string, unknown>)['draft'] === 'true');
  return { ...res, value: res.value.filter((d) => !isDraft(d)) };
}

/** `IMPORT … SCHEMA <path>`: read and compile the schema file, then check the import's documents. */
export async function checkImportSchema(spec: ImportSpec, res: Resource, local: ContextReader): Promise<void> {
  const schema = spec.schema!;
  const what = `IMPORT ${spec.name}`;
  if (res.kind !== 'value') {
    throw new SitefileError('E_TYPE', `${what}: SCHEMA checks documents, but the import is a ${res.kind}`, spec.span);
  }
  const file = await local.readFile(schema.path, schema.span);
  const text = decodeUtf8(file.bytes, `schema '${schema.uri}'`, schema.span);
  let value: unknown;
  if (/\.json$/i.test(schema.path)) {
    try {
      value = JSON.parse(text);
    } catch (e) {
      throw new SitefileError('E_SCHEMA', `${what}: schema '${schema.uri}' is not valid JSON: ${(e as Error).message}`, schema.span, { cause: e });
    }
  } else value = parseYaml(text, schema.uri);
  checkSchema(res.value, compileSchema(value, schema.uri, what, schema.span), what, res.format === 'csv', spec.span);
}

/** Apply an import's SORT BY to a markdown collection. */
export function sorted(spec: ImportSpec, res: Resource): Resource {
  if (!spec.sort || res.kind !== 'value') return res;
  if (!Array.isArray(res.value)) {
    throw new SitefileError('E_TYPE', `IMPORT ${spec.name}: SORT BY needs a list (a directory of documents, a CSV file or a JSON/YAML array), not a single value`, spec.span);
  }
  if (!res.value.every((d) => d !== null && typeof d === 'object' && !Array.isArray(d))) {
    throw new SitefileError('E_TYPE', `IMPORT ${spec.name}: SORT BY needs a list of objects with a '${spec.sort.key}' field`, spec.span);
  }
  return { ...res, value: sortDocuments(res.value as MarkdownDocument[], spec.sort.key, spec.sort.descending) };
}
