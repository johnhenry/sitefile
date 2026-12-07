// The build core's public surface (`@johnhenry/sitefile/build-core`): `sitefile build` on files the host supplies,
// with no `node:` import anywhere in its graph, so a browser page, a service worker or an edge function can build a
// recipe itself. It parses the recipe with the parser, plans it with the planner and runs the plan with the stage
// runner (`./stages.ts`) that the CLI build runs too: the same code, so the same output, and an instruction added
// there reaches every host. What needs a host this one does not have (IMPORT, PLUGIN and TOOL, FROM an image, a
// BASE image, CHECKLINKS --external, PRECOMPRESS br) fails with E_UNSUPPORTED. Documented in docs/CLI.md, "The build
// core".
import { SitefileError, isSitefileError } from './errors.js';
import { parseProgram } from './language/validate.js';
import { plan as planProgram, targetPlan, type Plan } from './planner.js';
import { exportedOutput, runStages, sitefileCompression, type StageEnv, type StageRun } from './stages.js';
import { MemoryContext, type ContextFile, type ContextFiles } from './resources/memory.js';
import { Tree } from './tree.js';
import { buildOciImage, buildOciIndex, layoutTree, layoutTreeIndex, ociArchive, ociIndexArchive, parsePlatforms, MEDIA } from './oci.js';
import type { OciCompression } from './language/ast.js';

export { SitefileError, isSitefileError };
export type { ContextFile, ContextFiles, Plan, Tree };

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
    ...p.imports.map((s) => ({ span: s.span, what: `IMPORT ${s.name}: this host resolves no imports (the CLI build does)` })),
    ...p.plugins.map((s) => ({ span: s.span, what: `PLUGIN ${s.name}: this host runs no plugins (the CLI build does)` })),
    ...p.tools.map((s) => ({ span: s.span, what: `TOOL ${s.name}: this host runs no tools (the CLI build does)` })),
  ].sort((a, b) => a.span.line - b.span.line)[0];
  if (first) throw new SitefileError('E_UNSUPPORTED', `${label}:${first.span.line} ${first.what}`, first.span);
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
  const context = MemoryContext.from(options.context);
  const { source, label } = await recipeOf(context, options);
  const full = planProgram(parseProgram(source, label), options.buildArgs ?? {});
  const p = options.target === undefined ? full : targetPlan(full, options.target);
  checkSupported(full, label);
  const warnings: string[] = [];
  const warn = (m: string): void => {
    warnings.push(m);
    options.onWarning?.(m);
  };
  p.warnings.forEach(warn);
  const trees = new Map<string, Tree>();
  const env: StageEnv = {
    local: context,
    resources: new Map(),
    stages: trees,
    vars: p.vars,
    fragments: p.fragments,
    partials: new Map(),
    label,
    warn,
    resourceKeys: new Map(),
    envKey: '',
    stageKeys: new Map(),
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
      archive: () => ociIndexArchive(idx, options.refName, options.epoch),
      layer: { bytes: first.layerBytes, digest: first.layerDigest, diffId: first.diffId, mediaType: layerType },
    };
  }
  const img = buildOciImage(result.output, oci);
  return {
    manifestDigest: img.manifestDigest,
    mediaType: MEDIA.manifest,
    layout: layoutTree(img, options.refName),
    archive: () => ociArchive(img, options.refName, options.epoch),
    layer: { bytes: img.layerBytes, digest: img.layerDigest, diffId: img.diffId, mediaType: layerType },
  };
}
