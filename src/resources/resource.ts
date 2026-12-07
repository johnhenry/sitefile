// What a source reads as (a file, a tree or a value), with no Node types: the build core's declarations
// (`../build-core.ts`) reach these, and a browser project compiles them without @types/node.
import type { Tree } from '../tree.js';

export interface Provenance {
  /** The URI as written (after variable interpolation), or `./relative/path`. */
  readonly uri: string;
  /** Final URL after redirects, for remote resources. */
  readonly resolvedUrl?: string;
  /** `sha256:<hex>`: file bytes, tree digest, or the raw bytes a value was parsed from. */
  readonly digest: string;
  /** Git imports: the commit the content was read from (40 hex). */
  readonly gitCommit?: string;
}

export interface FileResource {
  readonly kind: 'file';
  readonly bytes: Uint8Array;
  readonly mode: number;
  /** Suggested basename when copied to a directory destination. */
  readonly basename: string;
  readonly provenance: Provenance;
}

export interface TreeResource {
  readonly kind: 'tree';
  readonly tree: Tree;
  readonly provenance: Provenance;
}

export interface ValueResource {
  readonly kind: 'value';
  /** `markdown`: one document object, or a list of them for a directory. */
  /** `html`: the text of an `IMPORT … AS html` fragment. */
  readonly format: 'text' | 'json' | 'markdown' | 'yaml' | 'csv' | 'wbn' | 'html';
  readonly value: unknown;
  readonly provenance: Provenance;
}

export type Resource = FileResource | TreeResource | ValueResource;
