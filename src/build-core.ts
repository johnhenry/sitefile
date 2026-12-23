// The build core's public surface (`@johnhenry/sitefile/build-core`): `sitefile build` on files the host supplies,
// with no `node:` import anywhere in its graph, so a browser page, a service worker or an edge function can build a
// recipe itself. It parses the recipe with the parser, plans it with the planner and runs the plan with the stage
// runner (`./stages.ts`) that the CLI build runs too: the same code, so the same output, and an instruction added
// there reaches every host. What needs what only a host has (FROM an image, CHECKLINKS --external, a Brotli encoder,
// a hash function of its own) comes in through optional hooks that are the stage runner's own (`StageEnv`), so a host
// that gives one gets the CLI's behaviour; without it, or for what has no hook (PLUGIN and TOOL, a BASE image), the
// build fails with E_UNSUPPORTED. A local IMPORT is read from the context; a remote, Git or Sitefile one, and an
// archive file AS tree and AS wbn, are E_UNSUPPORTED too. The core never runs a plugin. Documented in docs/CLI.md, "The build
// core".
import { SitefileError, isSitefileError } from './errors.js';
import { parseProgram } from './language/validate.js';
import { plan as planProgram, targetPlan, type Plan } from './planner.js';
import { exportedOutput, runStages, sitefileCompression, type ExternalProbe, type FromImage, type StageEnv, type StageRun } from './stages.js';
import type { ImageStageBase } from './planner.js';
import { contentResource } from './resources/convert-content.js';
import { checkImportSchema, readLocalImport, sorted, withoutDrafts } from './resources/local-import.js';
import type { Resource } from './resources/resource.js';
import { withHostHash, withHostHashSync, type HostHash } from './hash.js';
import { MemoryContext, type ContextFile, type ContextFiles } from './resources/memory.js';
import { Tree } from './tree.js';
import { buildOciImage, buildOciIndex, layoutTree, layoutTreeIndex, ociArchive, ociIndexArchive, parsePlatforms, MEDIA } from './oci.js';
import type { OciCompression } from './language/ast.js';

export { SitefileError, isSitefileError };
export type { ContextFile, ContextFiles, ExternalProbe, HostHash, ImageStageBase, Plan, Tree };

/** What {@link buildFromContext} takes. */
export interface BuildCoreOptions {
  /**
   * The build context: context-relative paths (`index.html`, `css/site.css`) to bytes (a `Uint8Array`, or a string
   * as UTF-8) or to `{ bytes, mode }` (any executable bit in `mode` makes the file 0755, as on disk).
   */
  readonly context: ContextFiles;
  /** The recipe text. Default: the first of `recipeNames` in the context's root. */
  readonly sitefile?: string;
  /** The names searched for the recipe when `sitefile` is not given (default `['Sitefile']`, as the CLI). */
  readonly recipeNames?: readonly string[];
  /** The recipe's name in messages and file origins (`Sitefile:3 COPY`). Default: the recipe's file name, else `Sitefile`. */
  readonly label?: string;
  /** `--build-arg` values. */
  readonly buildArgs?: Readonly<Record<string, string>>;
  /** `--target`: build up to this stage and export its whole tree. */
  readonly target?: string;
  /** Called with each warning as it is printed (they are also in the result). */
  readonly onWarning?: (message: string) => void;
  /** `--strict-paths`: a path that is not portable fails the build instead of warning. */
  readonly strictPaths?: boolean;
  /** `--lossy`: EXPORT … FOR drops what the host cannot express instead of failing. */
  readonly lossy?: boolean;
  /**
   * The host's hash function, used for every digest the build computes (file and tree digests, FINGERPRINT names,
   * CSP hashes, PRECACHE revisions, `integrity`) in place of the built-in one, and by {@link ociImage} for this
   * result. Synchronous: `(algorithm, bytes) => digest`, 32 bytes for `'sha256'`, 48 for `'sha384'`. Default: Node's
   * crypto where the host has it, else the core's own SHA-256/384, which give the same bytes. The output matches the
   * CLI's only when the function computes those digests. A build with `hash` runs alone: the package's other builds
   * (this one without `hash`, the library `build()`) wait for it (src/hash.ts).
   */
  readonly hash?: HostHash;
  /**
   * CHECKLINKS --external: request `url` and resolve with why the link is broken (`'HTTP 404'`), or `undefined` when
   * it is not; reject only for a failure of the check itself. The CLI's is a HEAD/GET under its network policy.
   * Default: none, and `--external` fails with E_UNSUPPORTED.
   */
  readonly checkExternal?: ExternalProbe;
  /**
   * `FROM image <ref> [AT <dir>]`: the image's files (under `base.at` when it is given, at the root otherwise), the
   * digest of its platform manifest (the image ID) and its name. The host pulls and checks the image; the core takes
   * the files as they are (no `.git` or `.sitefileignore` skipping). Default: none, and such a stage fails with
   * E_UNSUPPORTED.
   */
  readonly fromImage?: (base: ImageStageBase) => Promise<ImageFiles>;
  /**
   * PRECOMPRESS br: a Brotli encoder, `bytes => compressed`. Default: Node's (quality 11, window 22) where the host
   * has it, else none, and `br` fails with E_UNSUPPORTED. The `.br` sidecars match the CLI's only when the encoder
   * writes the same bytes.
   */
  readonly brotli?: (bytes: Uint8Array) => Uint8Array;
}

/** What {@link BuildCoreOptions.fromImage} resolves to. */
export interface ImageFiles {
  /** The files, as `context` takes them. */
  readonly files: ContextFiles;
  /** The image ID: the platform manifest digest (`sha256:…`). */
  readonly digest: string;
  /** `registry/name:tag` (or the local name as written), without a digest. */
  readonly name: string;
}

/** What {@link buildFromContext} returns. */
export interface BuildCoreResult {
  /** The plan the build ran (after `target`). */
  readonly plan: Plan;
  /** The final tree, with the site rules' files (`_redirects`, `_headers`) in the exported directory. */
  readonly tree: Tree;
  /** The exported files: what `sitefile build` writes to its output directory. A `SiteTree` for the site handler. */
  readonly output: Tree;
  /** The build's warnings, in the order they were printed. */
  readonly warnings: readonly string[];
}

const DEFAULT_NAMES = ['Sitefile'];

/** The hash each result was built with, for {@link ociImage}. */
const resultHash = new WeakMap<object, HostHash>();

/** A `FromImage` of the files a host's `fromImage` gave. */
async function imageTree(files: ImageFiles, base: ImageStageBase): Promise<FromImage> {
  if (files === null || typeof files !== 'object' || typeof files.digest !== 'string' || typeof files.name !== 'string') {
    throw new SitefileError('E_TYPE', `FROM image ${base.ref}: the host's fromImage must resolve to { files, digest, name }`, base.span);
  }
  const context = MemoryContext.from(files.files, { ignore: [], sitefileignore: false });
  const tree = (await context.readTree('', `image ${files.name}@${files.digest}`, base.span)).tree;
  return { tree, digest: files.digest, name: files.name };
}

/** The recipe's text and label: the given text, or the first recipe name that is a file in the context's root. */
async function recipeOf(context: MemoryContext, options: BuildCoreOptions): Promise<{ source: string; label: string }> {
  if (options.sitefile !== undefined) return { source: options.sitefile, label: options.label ?? 'Sitefile' };
  const names = options.recipeNames && options.recipeNames.length > 0 ? options.recipeNames : DEFAULT_NAMES;
  for (const name of names) {
    if ((await context.stat(name).catch(() => undefined)) !== 'file') continue;
    const file = await context.readFile(name);
    // As the CLI reads it (`readFile(path, 'utf8')`): a byte order mark is kept, bad sequences become U+FFFD.
    return { source: new TextDecoder('utf-8', { ignoreBOM: true }).decode(file.bytes), label: options.label ?? name };
  }
  throw new SitefileError('E_NOT_FOUND', `the build context has no recipe (tried: ${names.join(', ')}); pass its text as 'sitefile'`);
}

/** Refuse what this host cannot do before anything runs: the first such declaration, at its line. */
function checkSupported(p: Plan, label: string): void {
  const first = [
    ...p.imports.filter((s) => s.location.kind !== 'local' || s.as === 'sitefile').map((s) => ({ span: s.span, what: `IMPORT ${s.name}: this host resolves only local imports of files, directories and data (the CLI build does the rest)` })),
    ...p.plugins.map((s) => ({ span: s.span, what: `PLUGIN ${s.name}: this host runs no plugins (the CLI build does)` })),
    ...p.tools.map((s) => ({ span: s.span, what: `TOOL ${s.name}: this host runs no tools (the CLI build does)` })),
  ].sort((a, b) => a.span.line - b.span.line)[0];
  if (first) throw new SitefileError('E_UNSUPPORTED', `${label}:${first.span.line} ${first.what}`, first.span);
}

/** The recipe's local imports from the context, read, filtered, checked and sorted as the CLI build does. */
async function localImports(p: Plan, context: MemoryContext, label: string): Promise<Map<string, Resource>> {
  const read = new Map<string, Resource>();
  for (const spec of p.imports) {
    if (spec.location.kind !== 'local') continue; // refused by checkSupported
    const { res } = await readLocalImport(spec, spec.location.path, context, {
      origin: `${label}:${spec.span.line} IMPORT ${spec.name}`,
      keyOf: () => '',
      convert: (_key, compute) => compute(),
      convertBytes: (_key, compute) => compute(),
      toResource: async (bytes, as, info) => {
        if (as === 'tree' || as === 'wbn') {
          throw new SitefileError('E_UNSUPPORTED', `${label}:${spec.span.line} IMPORT ${spec.name}: this host reads no archives or Web Bundles (the CLI build does)`, spec.span);
        }
        return contentResource(bytes, as, info, spec.span);
      },
    });
    read.set(spec.name, withoutDrafts(spec, res));
  }
  for (const spec of p.imports) {
    const res = read.get(spec.name);
    if (res && spec.schema) await checkImportSchema(spec, res, context);
  }
  return new Map(p.imports.flatMap((spec) => (read.has(spec.name) ? [[spec.name, sorted(spec, read.get(spec.name)!)] as const] : [])));
}

/**
 * Parse, validate and plan a recipe without running it (`sitefile build --dry-run`'s plan). Throws a
 * `SitefileError` with the code and position `sitefile validate` reports.
 */
export function planRecipe(source: string, options: Pick<BuildCoreOptions, 'buildArgs' | 'target' | 'label'> = {}): Plan {
  const full = planProgram(parseProgram(source, options.label ?? 'Sitefile'), options.buildArgs ?? {});
  return options.target === undefined ? full : targetPlan(full, options.target);
}

/**
 * Build a recipe on files the host supplies: `sitefile build` without a file system. The result's `output` is what
 * `sitefile build` writes to its output directory, file for file (paths, bytes and modes); serve it with the site
 * handler (`@johnhenry/sitefile/site-handler`), or pack it as an OCI image with {@link ociImage}. Throws a
 * `SitefileError` (with `code` and `span`) as the CLI would fail.
 */
export async function buildFromContext(options: BuildCoreOptions): Promise<BuildCoreResult> {
  const hash = options.hash;
  if (hash !== undefined && typeof hash !== 'function') throw new SitefileError('E_TYPE', "the 'hash' option must be a function");
  // With a hash: in effect for the whole build (each await included), and alone (src/hash.ts: other builds wait).
  const result = await withHostHash(hash, () => build(options));
  if (hash) resultHash.set(result, hash);
  return result;
}

async function build(options: BuildCoreOptions): Promise<BuildCoreResult> {
  const context = MemoryContext.from(options.context);
  const { source, label } = await recipeOf(context, options);
  const full = planProgram(parseProgram(source, label), options.buildArgs ?? {});
  const p = options.target === undefined ? full : targetPlan(full, options.target);
  // The targeted plan: `targetPlan` keeps every IMPORT, PLUGIN and TOOL (the CLI resolves and checks them all with
  // --target too), so a declaration only later stages use is refused here as the CLI would still need it.
  checkSupported(p, label);
  const warnings: string[] = [];
  const warn = (m: string): void => {
    warnings.push(m);
    options.onWarning?.(m);
  };
  p.warnings.forEach(warn);
  const resources = await localImports(p, context, label);
  const trees = new Map<string, Tree>();
  const env: StageEnv = {
    local: context,
    resources,
    stages: trees,
    vars: p.vars,
    fragments: p.fragments,
    partials: new Map(),
    label,
    warn,
    resourceKeys: new Map(),
    envKey: '',
    stageKeys: new Map(),
    ...(options.checkExternal ? { checkExternal: options.checkExternal } : {}),
    ...(options.fromImage ? { fromImage: async (base: ImageStageBase) => imageTree(await options.fromImage!(base), base) } : {}),
    ...(options.brotli ? { encoders: { br: options.brotli } } : {}),
  };
  const run: StageRun = { renames: new Map(), stageRenames: new Map() };
  const built = await runStages(p.stages, env, trees, run);
  const { tree, output } = exportedOutput(built.tree, p, label, built.renames, warn, { lossy: !!options.lossy, strictPaths: !!options.strictPaths });
  return { plan: p, tree, output, warnings };
}

/** What {@link ociImage} takes: the `sitefile build --format oci` flags. */
export interface OciImageOptions {
  /** `--oci-root`: where the files live in the image. Default: the recipe's `EXPORT … ROOT`, else `/srv/www`. */
  readonly root?: string;
  /** `--oci-compression`. Default: the recipe's `EXPORT … AS oci COMPRESSION`, else gzip. */
  readonly compression?: OciCompression;
  /** `--oci-layers`: split the files over this many layers (default 1). */
  readonly layers?: number;
  /** `--platform` (`os/arch`, or a comma-separated list for an image index). Default `linux/amd64`. */
  readonly platform?: string;
  /** `SOURCE_DATE_EPOCH` seconds for the timestamps. Default: the fixed epoch, as the CLI without it. */
  readonly epoch?: number;
  /** The image title label. The CLI writes the context folder's name; a host has none, so the default is no title. */
  readonly title?: string;
  /** `--label key=value` labels. */
  readonly labels?: Readonly<Record<string, string>>;
  /** `--oci-ref-name`: the `org.opencontainers.image.ref.name` of the layout's index entry. */
  readonly refName?: string;
  /** The hash function for the image's digests. Default: the one the result was built with (`hash`), else the built-in one. */
  readonly hash?: HostHash;
}

/** An OCI image of a build's output, as `sitefile build --format oci` writes it. */
export interface OciImageResult {
  /** The image ID: the manifest digest (the index digest for several platforms). */
  readonly manifestDigest: string;
  readonly mediaType: string;
  /** The OCI layout (`oci-layout`, `index.json`, `blobs/sha256/…`): the directory `--format oci` writes. */
  readonly layout: Tree;
  /** The layout as one tar (`-o image.tar`). */
  archive(): Uint8Array;
  /** The site layer's blob (the first one with `layers`), its digest and the digest of its tar. */
  readonly layer: { readonly bytes: Uint8Array; readonly digest: string; readonly diffId: string; readonly mediaType: string };
}

/**
 * Pack a build's output as an OCI image, byte for byte what `sitefile build --format oci` writes for the same files and
 * options. An image built on a BASE needs that image's layers, which this host cannot pull: E_UNSUPPORTED.
 */
export function ociImage(result: Pick<BuildCoreResult, 'plan' | 'output'>, options: OciImageOptions = {}): OciImageResult {
  const hash = options.hash ?? resultHash.get(result);
  // Synchronous, so nothing else runs while it is in effect (archive() sets it again: it hashes nothing, but may later).
  return withHostHashSync(hash, () => packImage(result, options, hash));
}

function packImage(result: Pick<BuildCoreResult, 'plan' | 'output'>, options: OciImageOptions, hash: HostHash | undefined): OciImageResult {
  const p = result.plan;
  if (p.exportFormat === 'oci' && p.exportBase !== undefined) {
    throw new SitefileError('E_UNSUPPORTED', `EXPORT … AS oci BASE ${p.exportBase}: this host cannot pull a base image (the CLI build can)`);
  }
  const compression = options.compression ?? sitefileCompression(p, 'oci');
  const oci = {
    root: options.root ?? p.exportRoot,
    compression,
    ...(options.layers !== undefined ? { layers: options.layers } : {}),
    platform: options.platform,
    epoch: options.epoch,
    ...(options.title !== undefined ? { title: options.title } : {}),
    ...(options.labels ? { labels: options.labels } : {}),
  };
  const layerType = compression === 'none' ? MEDIA.layerTar : MEDIA.layer;
  if (parsePlatforms(options.platform).length > 1) {
    const idx = buildOciIndex(result.output, oci);
    const first = idx.images[0]!.image;
    return {
      manifestDigest: idx.indexDigest,
      mediaType: MEDIA.index,
      layout: layoutTreeIndex(idx, options.refName),
      archive: () => withHostHashSync(hash, () => ociIndexArchive(idx, options.refName, options.epoch)),
      layer: { bytes: first.layerBytes, digest: first.layerDigest, diffId: first.diffId, mediaType: layerType },
    };
  }
  const img = buildOciImage(result.output, oci);
  return {
    manifestDigest: img.manifestDigest,
    mediaType: MEDIA.manifest,
    layout: layoutTree(img, options.refName),
    archive: () => withHostHashSync(hash, () => ociArchive(img, options.refName, options.epoch)),
    layer: { bytes: img.layerBytes, digest: img.layerDigest, diffId: img.diffId, mediaType: layerType },
  };
}
