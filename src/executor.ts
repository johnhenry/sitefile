import { addDictionaryDeltas } from './dictionary.js';
import { writeSignedWebBundle } from './swbn.js';
import { encodeCar } from './car.js';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isSitefileError, needsPlugin, needsTool, SitefileError, type SourceSpan } from './errors.js';
import { sha256 } from './digest.js';
import { sharedHashing } from './hash.js';
import type { ExportFormat, OciCompression, Program } from './language/ast.js';
import { parseProgram } from './language/validate.js';
import { basenameVirtual, normalizeVirtual } from './paths.js';
import { importedStageRefs, plan, targetPlan, type ImageStageBase, type ImportedStageRef, type ImportSpec, type Operation, type Plan, type PluginSpec } from './planner.js';
import { checkWasmPlugin } from './plugins/wasm.js';
import { DEFAULT_PLUGIN_POLICY, PluginHost, TRANSFORM_JOBS, type PluginPolicy, type PluginRequest, type PluginResult } from './plugins/host.js';
import { cacheKey, digestFolder, pluginFolderIntegrity, TransformCache, type CacheStats, type RemoteCache } from './plugins/cache.js';
import { DEFAULT_TOOL_POLICY, resolveTool, runTool, type ResolvedTool, type ToolPolicy } from './plugins/exec.js';
import { decodeUtf8 } from './render.js';
import { dataCollection, markdownCollection, sortDocuments, type MarkdownDocument } from './resources/documents.js';
import { bytesToResource, verifyIntegrity } from './resources/convert.js';
import { fetchRemote } from './resources/https.js';
import { redactError, redactSecrets, secretHeaders, type Secrets } from './secrets.js';
import { fetchGitCommit, pinnedGitUrl, selectGitPath, type GitLocation, type GitSelection } from './resources/git.js';
import { extractArchive, osMetadataWarning, withoutOsMetadata } from './resources/archive.js';
import { writeTar } from './archive-writers.js';
import { LocalContext } from './resources/local.js';
import { Lockfile } from './resources/lockfile.js';
import { findVendorDir, Vendor } from './resources/vendor.js';
import { DEFAULT_ARCHIVE_LIMITS, DEFAULT_FETCH_POLICY, type ArchiveLimits, type FetchPolicy, type Resource } from './resources/types.js';
import { makeFile, Tree, type FileNode } from './tree.js';
import { IgnoreRules } from './resources/ignore.js';
import { lint } from './lint.js';
import { exportDirectory, exportFile, isExporterTempName } from './exporter.js';
import { sourceDateEpoch } from './archive-writers.js';
import { encodeTree, isArchiveFormat } from './export-formats.js';
import { effectiveRecipeNames, isDefaultRecipeNames, isFileSync, recipeNotFound, recipePath } from './recipe.js';
import { buildFacts, makeAttestations, type AttestRequest, type Referrer } from './attest.js';
import { imageMeta } from './oci-host.js';
import { ANN, MEDIA, buildOciImage, buildOciIndex, layoutTree, layoutTreeIndex, ociArchive, ociIndexArchive, parseConfig, parsePlatforms, type BaseImage, type OciImage } from './oci.js';
import { baseRef as parseBaseRef, readBaseBlobs, readLayerBlobs, resolveBase, resolveFromImage, type FromImage } from './base-image.js';
import type { Credentials } from './registry-auth.js';
import type { RegistryOptions } from './registry.js';
import { Store } from './store.js';
import { begin, reserve, type Profiler, type ProfileSpan } from './profile.js';
import { BuildMemo, memoKey, valueKey, type DocumentMemo, type MemoStats } from './memo.js';
import { checkSchema, compileSchema } from './schema.js';
import { parseYaml } from './yaml.js';
import { externalReason, type ExternalProbe } from './checklinks.js';
import { exportedOutput, interpolate, memoFiles, namesKey, operandNames, readSource, runStage, runStages, sourceKey, valueOf, type Files, type Produced, type RecEnv, type StageEnv, type StageRun } from './stages.js';

export { sitefileCompression, templateNames } from './stages.js';
import { sitefileCompression } from './stages.js';

export interface BuildOptions {
  /** Build context directory; local paths resolve from here. */
  readonly contextDir: string;
  /** Sitefile path. Default: the first of `recipeNames` that exists in `contextDir`. */
  readonly sitefile?: string;
  /**
   * The file names searched, in order, in `contextDir` when `sitefile` is not given (default: the
   * process-wide list, `recipeNames()`, `["Sitefile"]` unless changed). An empty list is the same as none.
   */
  readonly recipeNames?: readonly string[];
  /** How messages name the Sitefile (default: its path relative to the working directory). */
  readonly label?: string;
  /**
   * Build secrets by id (`--secret id=…,env=…|src=…`, see src/secrets.ts): sent only as the request
   * headers that `IMPORT … SECRET` clauses name, and redacted from every warning and error.
   */
  readonly secrets?: Secrets;
  readonly buildArgs?: Readonly<Record<string, string>>;
  /** `--target <stage>`: build up to this named stage and export its whole tree (planner `targetPlan`). */
  readonly target?: string;
  /** Export destination; skipped when walking the context if it lies inside it. */
  readonly outDir?: string;
  readonly fetchPolicy?: Partial<FetchPolicy>;
  /** Limits for extracting archives imported AS tree. */
  readonly archiveLimits?: Partial<ArchiveLimits>;
  /**
   * Keep OS metadata (`__MACOSX/`, `._*`, `.DS_Store`, `Thumbs.db`, `desktop.ini`, `Icon\r`) in archives
   * imported AS tree, like the CLI's `--keep-os-metadata`. Default false: they are dropped with a warning.
   */
  readonly keepOsMetadata?: boolean;
  /** Lockfile path, or false to disable. Default: `Sitefile.lock` next to the Sitefile. */
  readonly lockfile?: string | false;
  /** Fail instead of adding or changing lockfile entries. */
  readonly frozenLockfile?: boolean;
  /** Re-record unpinned URLs whose content changed. */
  readonly updateLock?: boolean;
  /**
   * Context-relative vendor directory written by `sitefile vendor` (default `vendor/sitefile`, used when
   * its manifest.json exists; a directory given here must exist). Remote IMPORTs and BASE blobs found
   * there are read from it instead of the network, verified as usual. It is never part of a directory copy.
   */
  readonly vendorDir?: string;
  /**
   * `--strict-pins`: fail (E_UNPINNED) before fetching anything when a remote IMPORT has neither
   * INTEGRITY nor a lockfile entry, or the BASE image is neither `@sha256:`-pinned nor locked.
   */
  readonly strictPins?: boolean;
  /**
   * `EXPORT … FOR <host>`: leave out, with a warning, the REDIRECT and HEADER rules the host cannot express
   * (default: they are E_EXPORT errors).
   */
  readonly lossy?: boolean;
  /** `--strict-paths`: exported paths Windows or GitHub Pages cannot hold are E_PATH_PORTABLE, not warnings. */
  readonly strictPaths?: boolean;
  /** Maximum imports resolved at once (default 4). */
  readonly concurrency?: number;
  /** Plugin process limits (per-call timeout, maximum result size). */
  readonly pluginPolicy?: Partial<PluginPolicy>;
  /**
   * `--node` / `SITEFILE_NODE`: the absolute path of the Node binary JavaScript plugins run on
   * (default: the Node running sitefile). Checked to be at least MIN_NODE before the first plugin starts.
   */
  readonly node?: string;
  /** Permit hard-linked files in the context (you assert they are safe). Default false. */
  readonly allowHardlinks?: boolean;
  /**
   * External programs TOOL may use: `name` (looked up on PATH) or `name=/absolute/path`,
   * like the CLI's `--allow-exec`. A TOOL not listed here fails the build.
   */
  readonly allowExec?: readonly string[];
  /**
   * JavaScript PLUGINs allowed to run, by declared name, like the CLI's `--allow-plugin`.
   * A JS PLUGIN not listed here (and without `allowAllPlugins`) fails the build.
   * WebAssembly plugins need no permission.
   */
  readonly allowPlugin?: readonly string[];
  /** Allow every JavaScript PLUGIN, like the CLI's `--allow-plugins`. */
  readonly allowAllPlugins?: boolean;
  /** External tool limits (per-call timeout, maximum output size). */
  readonly toolPolicy?: Partial<ToolPolicy>;
  /** Directory of the TRANSFORM result cache. Omit to disable caching (the CLI sets `$SITEFILE_HOME/cache/transform`). */
  readonly cacheDir?: string;
  /** Consulted on a local cache miss and told about every entry used (`--cache-from` / `--cache-to`). Needs `cacheDir`. */
  readonly remoteCache?: RemoteCache;
  readonly onWarning?: (message: string) => void;
  /** oci: `os/arch` of the image (and of the BASE to pull); default linux/amd64. */
  readonly platform?: string;
  /** `--base`: build the oci image on this image, overriding the Sitefile's `AS oci BASE`. */
  readonly baseImage?: string;
  /** Do not resolve a BASE (the output will not be an oci image). */
  readonly skipBase?: boolean;
  /** Registry transport/auth options for pulling the BASE. */
  readonly registry?: RegistryOptions & { readonly explicitCredentials?: Credentials };
  /** The image store used for BASE pulls (default: $SITEFILE_HOME). */
  readonly store?: Store;
  /** Informational lines (e.g. the path each allowed tool resolved to). */
  readonly onNotice?: (message: string) => void;
  /** `--profile`: record a timing trace of the build here (src/profile.ts). */
  readonly profiler?: Profiler;
  /** Other paths this command writes (e.g. the --profile file): skipped when walking the context, like `outDir`. */
  readonly alsoWrites?: readonly string[];
  /**
   * Incremental rebuilds: reuse the results of steps whose inputs did not change since an
   * earlier build with the same memo (watch mode keeps one per session; src/memo.ts).
   */
  readonly memo?: BuildMemo;
  /** Keep every intermediate tree in {@link BuildResult.steps} (for `sitefile why`). */
  readonly recordSteps?: boolean;
}

export interface BuildResult {
  readonly plan: Plan;
  /** The final stage's whole tree. */
  readonly tree: Tree;
  /** The exported subtree. */
  readonly output: Tree;
  readonly resources: ReadonlyMap<string, Resource>;
  readonly warnings: readonly string[];
  readonly lockfileWritten: boolean;
  /** The resolved BASE image (EXPORT ... AS oci BASE <image> or --base), whose blobs are in the store. */
  readonly base?: BaseImage;
  /** With two or more `--platform`s: each platform's resolved BASE (`base` is the first platform's). */
  readonly bases?: ReadonlyMap<string, BaseImage>;
  /** The `FROM image` stage bases this build read, in stage order (name and image digest). */
  readonly images?: readonly FromImageUse[];
  /** Allow-listed tools this build resolved. */
  readonly tools: readonly ResolvedTool[];
  /** What the TRANSFORMs did: processes started, calls made, cache activity. */
  readonly transformStats: TransformStats;
  /** With `memo`: how many steps were reused and how many ran. */
  readonly memoStats?: MemoStats;
  /**
   * With `recordSteps`: per stage of `plan.stages`, the tree it starts from, then the tree after each of its
   * operations (`steps[s][i + 1]` follows `operations[i]`). `tree` is the last one plus the EXPORT site files.
   */
  readonly steps?: readonly (readonly Tree[])[];
  /** `--strict-pins`: how each remote input was pinned (recorded in the provenance). */
  readonly pins?: Pins;
  /** The Sitefiles imported AS sitefile, by import name (each with its own imports, plan and, with `recordSteps`, steps). */
  readonly imported?: ReadonlyMap<string, ImportedSitefile>;
  /** What each FINGERPRINT renamed (old path, new path), by its line. */
  readonly renames?: ReadonlyMap<number, ReadonlyArray<readonly [string, string]>>;
}

/** A `FROM image` base a build used. */
export interface FromImageUse {
  /** `registry/name:tag`, or the local name as written. */
  readonly name: string;
  readonly digest: string;
  /** The FROM line. */
  readonly line: number;
  readonly local: boolean;
  /** Set for a stage of an imported Sitefile: the import's qualified name (`theme`). */
  readonly import?: string;
}

export interface TransformStats extends CacheStats {
  /** Plugin processes started (0 when every result came from the cache). */
  pluginsSpawned: number;
  /** transform() calls made to plugin processes. */
  pluginCalls: number;
  /** External tool invocations. */
  toolRuns: number;
}

interface Loaded {
  readonly program: Program;
  readonly sitefilePath: string;
  readonly label: string;
  readonly source: string;
}

/** Read, parse and validate a Sitefile. */
export async function loadProgram(options: Pick<BuildOptions, 'contextDir' | 'sitefile' | 'label' | 'recipeNames'>): Promise<Loaded> {
  let given = options.sitefile;
  if (given === undefined) {
    const names = effectiveRecipeNames(options.recipeNames);
    given = recipePath(options.contextDir, names);
    // A Git context's directory is a temporary one: name the label, not it.
    if (!isDefaultRecipeNames(names) && !isFileSync(given)) throw recipeNotFound(options.label === undefined ? options.contextDir : undefined, names);
  }
  const sitefilePath = path.resolve(given);
  let source: string;
  try {
    source = await readFile(sitefilePath, 'utf8');
  } catch (e) {
    // A Git context names its Sitefile by the label (the checkout is a temporary directory).
    throw new SitefileError('E_NOT_FOUND', `cannot read Sitefile '${options.label ?? sitefilePath}'`, undefined, { cause: e });
  }
  const label = options.label ?? (path.relative(process.cwd(), sitefilePath) || path.basename(sitefilePath));
  return { program: parseProgram(source, label), sitefilePath, label, source };
}

/** Parse, validate and evaluate variables, without reading any sources. */
export async function planBuild(options: BuildOptions): Promise<Plan> {
  const { program } = await loadProgram(options);
  return planFor(program, options);
}

/** `validate`'s lint warnings (src/lint.ts) for the whole Sitefile (a `--target` does not narrow them). */
export async function lintBuild(options: BuildOptions, disabled: readonly string[] = []): Promise<string[]> {
  const { program, source } = await loadProgram(options);
  return lint(program, plan(program, options.buildArgs ?? {}), source, disabled);
}

/** The plan of a program for these options (`target` applied). */
function planFor(program: Program, options: Pick<BuildOptions, 'buildArgs' | 'target'>): Plan {
  const p = plan(program, options.buildArgs ?? {});
  return options.target === undefined ? p : targetPlan(p, options.target);
}

/** The lockfile a build would use: `Sitefile.lock` next to the Sitefile, unless disabled. */
function lockPathFor(options: Pick<BuildOptions, 'lockfile'>, sitefilePath: string): string | undefined {
  return options.lockfile === false ? undefined : (options.lockfile ?? path.join(path.dirname(sitefilePath), 'Sitefile.lock'));
}

/** `validate --strict-pins`: check the pins of `p` against the lockfile without building or fetching. */
export async function checkPlanPins(options: BuildOptions, p: Plan): Promise<void> {
  const sitefilePath = path.resolve(options.sitefile ?? recipePath(options.contextDir, options.recipeNames));
  const lockPath = lockPathFor(options, sitefilePath);
  const lock = lockPath ? await Lockfile.load(lockPath) : undefined;
  void checkPins(p, lock, options.skipBase ? undefined : (options.baseImage ?? (p.exportFormat === 'oci' ? p.exportBase : undefined)));
}

/** Run a build in memory. */
export function build(options: BuildOptions): Promise<BuildResult> {
  // With the built-in hashing: never while a build core build with a host's hash runs (src/hash.ts).
  return sharedHashing(() => buildUnlocked(options));
}

async function buildUnlocked(options: BuildOptions): Promise<BuildResult> {
  // Build secrets never appear in a warning or an error, even when a server echoes one back.
  if (options.secrets?.size) {
    const secrets = options.secrets;
    const onWarning = options.onWarning;
    const redacted: BuildOptions = { ...options, ...(onWarning ? { onWarning: (m: string) => onWarning(redactSecrets(m, secrets)) } : {}) };
    try {
      const r = await buildUnredacted(redacted);
      return { ...r, warnings: r.warnings.map((w) => redactSecrets(w, secrets)) };
    } catch (e) {
      throw redactError(e, secrets);
    }
  }
  return buildUnredacted(options);
}

async function buildUnredacted(options: BuildOptions): Promise<BuildResult> {
  const memo = options.memo;
  if (!memo) return buildOnce(options);
  memo.begin();
  let ok = false;
  try {
    const r = await buildOnce(options);
    ok = true;
    return { ...r, memoStats: { ...memo.stats } };
  } finally {
    memo.finish(ok);
  }
}

async function buildOnce(options: BuildOptions): Promise<BuildResult> {
  // Git imports AS sitefile are checked out into temporary directories, removed when the build ends.
  const tempDirs: string[] = [];
  try {
    return await buildWith(options, tempDirs);
  } finally {
    await Promise.all(tempDirs.map((d) => rm(d, { recursive: true, force: true })));
  }
}

async function buildWith(options: BuildOptions, tempDirs: string[]): Promise<BuildResult> {
  const prof = options.profiler;
  const parseSpan = begin(prof, 'parse', 'build');
  const { program, sitefilePath, label } = await loadProgram(options);
  const full = plan(program, options.buildArgs ?? {});
  const p = options.target === undefined ? full : targetPlan(full, options.target);
  parseSpan.end({ imports: p.imports.length, stages: p.stages.length, ...(p.target !== undefined ? { target: p.target } : {}) });
  const warnings: string[] = [];
  const warn = (m: string): void => {
    warnings.push(m);
    options.onWarning?.(m);
  };
  p.warnings.forEach(warn);
  warnUnusedSecrets(p, options.secrets, warn);
  const tools = await resolveTools(p, options, warn);
  const pluginAllowed = checkPlugins(p, options, warn);

  const contextReal = await realpath(options.contextDir).catch((e: unknown) => {
    throw new SitefileError('E_NOT_FOUND', `build context '${options.contextDir}' does not exist`, undefined, { cause: e });
  });
  const ignore = ['.git'];
  /** The same paths, absolute: an imported Sitefile's context inside this one skips them too. */
  const skip: string[] = [];
  if (options.outDir !== undefined) {
    const outReal = await realpathLoose(path.resolve(options.outDir));
    const rel = path.relative(contextReal, outReal);
    if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      ignore.push(rel.split(path.sep).join('/'));
      skip.push(outReal);
      // Also skip temp/old siblings an interrupted export may have left behind.
      const parent = path.dirname(outReal);
      const siblings = await readdir(parent).catch(() => [] as string[]);
      for (const name of siblings) {
        if (isExporterTempName(name, path.basename(outReal))) {
          ignore.push(path.relative(contextReal, path.join(parent, name)).split(path.sep).join('/'));
          skip.push(path.join(parent, name));
        }
      }
    }
  }
  const vendorDir = await findVendorDir(contextReal, options.vendorDir);
  if (vendorDir !== undefined) {
    ignore.push(vendorDir);
    skip.push(path.join(contextReal, ...vendorDir.split('/')));
  }
  for (const w of options.alsoWrites ?? []) {
    const real = await realpathLoose(path.resolve(w));
    const rel = path.relative(contextReal, real);
    if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      ignore.push(rel.split(path.sep).join('/'));
      skip.push(real);
    }
  }
  const local = await LocalContext.open(contextReal, { ignore, allowHardlinks: options.allowHardlinks ?? false });
  const vendor = vendorDir !== undefined ? await Vendor.open(local, vendorDir) : undefined;
  const policy: FetchPolicy = { ...DEFAULT_FETCH_POLICY, ...options.fetchPolicy };
  const archiveLimits: ArchiveLimits = { ...DEFAULT_ARCHIVE_LIMITS, ...options.archiveLimits };
  const lockPath = lockPathFor(options, sitefilePath);
  const lock = lockPath ? await Lockfile.load(lockPath) : undefined;

  // BASE: the image to build on (resolved after the files, below).
  const baseRef = options.skipBase ? undefined : (options.baseImage ?? (p.exportFormat === 'oci' ? p.exportBase : undefined));
  const pins = options.strictPins ? checkPins(p, lock, baseRef) : undefined;
  // A --target build skips later stages; their FROM image lockfile entries are kept all the same.
  for (const st of full.stages.slice(p.stages.length)) if (st.base.kind === 'image' && !st.base.local) lock?.markImageUsed(imageLockKey(st.base));

  const memo = options.memo;
  const env: ImportEnv = {
    local,
    policy,
    archiveLimits,
    keepOsMetadata: !!options.keepOsMetadata,
    lock,
    label,
    warn,
    frozen: !!options.frozenLockfile,
    update: !!options.updateLock,
    vendor,
    ...(options.secrets ? { secrets: options.secrets } : {}),
    ...(memo ? { memo } : {}),
  };
  // Imports resolve concurrently: each gets its own trace thread, reserved in Sitefile order.
  const importSpans = p.imports.map((spec, i) => {
    prof?.nameThread(i + 2, `import ${spec.name}`);
    return prof ? prof.reserve(`import ${spec.name}`, 'import', { uri: spec.uri, as: spec.as ?? 'file' }, i + 2) : undefined;
  });
  // Sitefile imports (AS sitefile) load after the others, one after the other, in Sitefile order.
  const indexed = p.imports.map((spec, i) => [spec, i] as const);
  const plainImports = indexed.filter(([s]) => s.as !== 'sitefile');
  const plainResolved = await mapLimit(plainImports, options.concurrency ?? 4, async ([spec, i]) => {
    importSpans[i]?.start();
    const r = await resolveImport(spec, env);
    importSpans[i]?.end({ kind: r.res.kind });
    return r;
  });
  // DRAFTS false drops drafts; then SCHEMA checks run in Sitefile order, on the documents in path order; then SORT BY.
  const resolved = new Map(plainImports.map(([s], j) => [s.name, { ...plainResolved[j]!, res: withoutDrafts(s, plainResolved[j]!.res) }] as const));
  for (const spec of p.imports) {
    const r = resolved.get(spec.name);
    if (r && spec.schema) await checkImportSchema(spec, r.res, local);
  }

  const images: FromImageUse[] = [];
  let imageStore: Store | undefined;
  const fromImage = async (b: ImageStageBase, unit?: string): Promise<FromImage> => {
    imageStore ??= options.store ?? (await Store.open());
    const r = await resolveFromImage(b.ref, b.at, b.local, {
      store: imageStore,
      // Only the files are read, the same for every platform: a list narrows an index to its first platform.
      platform: parsePlatforms(options.platform)[0] ?? options.platform,
      lock,
      frozen: !!options.frozenLockfile,
      update: !!options.updateLock,
      vendor,
      registry: {
        ...options.registry,
        allowPrivateNetwork: options.registry?.allowPrivateNetwork ?? policy.allowPrivateNetwork, network: options.registry?.network ?? policy.network,
      },
      warn,
      span: b.span,
      lead: `${b.lead} image`,
    });
    images.push({ name: r.name, digest: r.digest, line: b.span.line, local: b.local, ...(unit !== undefined ? { import: unit } : {}) });
    return r;
  };
  const plugins = new PluginHost({ ...DEFAULT_PLUGIN_POLICY, ...options.pluginPolicy }, warn, {
    ...(options.node !== undefined ? { node: options.node } : {}),
    ...(options.onNotice ? { onNotice: options.onNotice } : {}),
    reusesResults: options.cacheDir !== undefined || memo !== undefined,
  });
  const cache = options.cacheDir !== undefined ? new TransformCache(options.cacheDir, options.remoteCache) : undefined;
  const stats: TransformStats = { hits: 0, misses: 0, writes: 0, corrupt: 0, pluginsSpawned: 0, pluginCalls: 0, toolRuns: 0 };
  const toolPolicy = { ...DEFAULT_TOOL_POLICY, ...options.toolPolicy };

  const unitsEnv: UnitsEnv = {
    remote: env,
    archiveLimits,
    ...(memo ? { memo } : {}),
    concurrency: options.concurrency ?? 4,
    allowHardlinks: options.allowHardlinks ?? false,
    strictPins: !!options.strictPins,
    skip,
    tempDirs,
    recordSteps: !!options.recordSteps,
    pins: {},
    exec: { plugins, toolPolicy, stats, fetchPolicy: policy },
    fromImage,
    recipeNames: effectiveRecipeNames(options.recipeNames),
  };
  const root: Importer = {
    name: undefined,
    label,
    local,
    scope: rootScope(options, label),
    chain: [{ id: options.sitefile === undefined ? contextReal : await realpathLoose(sitefilePath), label }],
  };
  const fullRefs = importedStageRefs(full.stages);
  const resources = new Map<string, Resource>();
  // Incremental rebuilds: what each import is (its spec and the digest of what it read), and the build's ARG/LET values.
  const resourceKeys = new Map<string, string>();
  const units = new Map<string, Unit>();
  for (const [spec, i] of indexed) {
    const r = resolved.get(spec.name);
    if (r) {
      resources.set(spec.name, sorted(spec, r.res));
      if (memo) resourceKeys.set(spec.name, r.key);
      continue;
    }
    importSpans[i]?.start();
    const unit = await loadSitefileImport(spec, root, fullRefs, unitsEnv);
    importSpans[i]?.end({ kind: 'tree' });
    units.set(spec.name, unit);
    resources.set(spec.name, unitResource(unit));
    if (memo) resourceKeys.set(spec.name, memoKey('sitefile', label, valueKey(spec), unit.digest));
  }
  if (pins) Object.assign(pins.imports, unitsEnv.pins);
  const envKey = memo ? memoKey('env', label, valueKey([...p.vars]), valueKey([...p.fragments.values()].map((f) => [f.name, f.text]))) : '';

  const stageTrees = new Map<string, Tree>();
  const execEnv: ExecEnv = {
    local,
    resources,
    stages: stageTrees,
    vars: p.vars,
    fragments: p.fragments,
    partials: new Map(),
    label,
    warn,
    plugins,
    tools: new Map(tools.map((t) => [t.name, t])),
    toolPolicy,
    pluginDigests: new Map(),
    stats,
    ...(cache ? { cache } : {}),
    ...(prof ? { profiler: prof } : {}),
    ...(memo ? { memo } : {}),
    resourceKeys,
    envKey,
    stageKeys: new Map(),
    fromImage,
    fetchPolicy: policy,
    transform: nodeTransform,
    checkExternal: externalProbe(policy),
  };
  // FINGERPRINT renames: per operation (by line), and per stage (composed, inherited by FROM <stage>).
  const run: StageRun = { renames: new Map(), stageRenames: new Map(), ...(options.recordSteps ? { steps: [] as Tree[][] } : {}) };
  const { renames, steps } = run;
  let built: { tree: Tree; renames: ReadonlyMap<string, string> };
  try {
    for (const spec of p.plugins) {
      const s = begin(prof, `PLUGIN ${spec.name}`, 'plugin', { path: './' + spec.path });
      await registerPlugin(spec, local, plugins, pluginAllowed);
      s.end();
    }
    // The stages of imported Sitefiles this build reads (`FROM theme+assets`, `--from=theme+assets`).
    await provideImportedStages(units, importedStageRefs(p.stages), stageTrees, execEnv.stageKeys, run.stageRenames, unitsEnv);
    built = await runStages(p.stages, execEnv, stageTrees, run);
  } finally {
    plugins.close();
    stats.pluginsSpawned = plugins.stats.spawned;
    stats.pluginCalls = plugins.stats.calls;
    if (cache) Object.assign(stats, cache.stats);
  }

  const { tree, output } = exportedOutput(built.tree, p, label, built.renames, warn, { lossy: !!options.lossy, strictPaths: !!options.strictPaths });

  // BASE: the image to build on. Resolved after the files so a failing build never pulls anything; its
  // lockfile entry is saved together with the imports'.
  const baseSpan = baseRef ? begin(prof, `BASE ${baseRef}`, 'import') : undefined;
  const resolveFor = async (platform: string | undefined): Promise<BaseImage> =>
    resolveBase(baseRef!, {
      store: options.store ?? (await Store.open()),
      platform,
      lock,
      frozen: !!options.frozenLockfile,
      update: !!options.updateLock,
      vendor,
      registry: {
        ...options.registry,
        allowPrivateNetwork: options.registry?.allowPrivateNetwork ?? policy.allowPrivateNetwork, network: options.registry?.network ?? policy.network,
      },
      warn,
    });
  // Several platforms (`--platform a,b`): the BASE is resolved for each, one after the other (the tag is
  // resolved and recorded once), and each platform's manifest builds on its own.
  let base: BaseImage | undefined;
  let bases: Map<string, BaseImage> | undefined;
  if (baseRef) {
    // The flag is checked only here, where a BASE needs it (a directory export with no BASE ignores it, as it always did).
    const basePlatforms = parsePlatforms(options.platform);
    if (basePlatforms.length > 1) {
      bases = new Map();
      for (const platform of basePlatforms) bases.set(platform, await resolveFor(platform));
      base = bases.get(basePlatforms[0]!);
    } else {
      base = await resolveFor(options.platform);
    }
  }
  baseSpan?.end();

  const lockfileWritten = lock && !options.frozenLockfile ? await lock.save() : false;
  return {
    plan: p,
    tree,
    output,
    // Imported Sitefiles' own imports follow, by qualified name (`theme+data`), for the provenance.
    resources: units.size ? new Map([...resources, ...nestedResources(units)]) : resources,
    warnings,
    lockfileWritten,
    tools,
    transformStats: stats,
    ...(base ? { base } : {}),
    ...(bases ? { bases } : {}),
    ...(images.length ? { images } : {}),
    ...(steps ? { steps } : {}),
    ...(pins ? { pins } : {}),
    ...(units.size ? { imported: units } : {}),
    ...(renames.size ? { renames } : {}),
  };
}

/** How the remote inputs of a `--strict-pins` build are pinned: remote IMPORTs by name, and the BASE. */
export interface Pins {
  readonly imports: Readonly<Record<string, 'integrity' | 'lockfile' | 'commit'>>;
  readonly base?: 'digest' | 'lockfile';
  /** `FROM image` bases with a registry, by FROM line. */
  readonly images?: Readonly<Record<number, 'digest' | 'lockfile'>>;
}

/** The Sitefile.lock `images` key of a registry `FROM image` reference. */
export function imageLockKey(b: ImageStageBase): string {
  return parseBaseRef(b.ref, b.span, `${b.lead} image`).lockKey;
}

/**
 * `--strict-pins`: every remote input must be pinned, so the build is reproducible. A remote IMPORT
 * needs INTEGRITY or a `Sitefile.lock` entry; a BASE image needs `@sha256:` or a lockfile `images`
 * entry. `lock` is undefined with --no-lockfile (only the Sitefile's own pins count then). Checked in
 * source order, before anything is fetched; the first unpinned input fails with E_UNPINNED.
 */
export function checkPins(p: Plan, lock: Lockfile | undefined, baseRef: string | undefined): Pins {
  const imports: Record<string, 'integrity' | 'lockfile' | 'commit'> = {};
  for (const spec of p.imports) {
    if (spec.location.kind === 'git') {
      if (spec.location.commit !== undefined) imports[spec.name] = 'commit';
      else if (lock?.getGit(spec.location.url)) imports[spec.name] = 'lockfile';
      if (imports[spec.name]) continue;
      throw new SitefileError(
        'E_UNPINNED',
        `IMPORT ${spec.name}: '${spec.location.url}' is not pinned (--strict-pins); name a commit (#<40 hex>[:path]), or record it in Sitefile.lock with a build without --strict-pins`,
        spec.span,
      );
    }
    if (spec.location.kind !== 'remote') continue;
    if (spec.integrity) imports[spec.name] = 'integrity';
    else if (lock?.get(spec.location.url)) imports[spec.name] = 'lockfile';
    if (imports[spec.name]) continue;
    throw new SitefileError(
      'E_UNPINNED',
      `IMPORT ${spec.name}: '${spec.location.url}' is not pinned (--strict-pins); add INTEGRITY sha256:<hex>, or record it in Sitefile.lock with a build without --strict-pins`,
      spec.span,
    );
  }
  const images: Record<number, 'digest' | 'lockfile'> = {};
  for (const st of p.stages) {
    if (st.base.kind !== 'image' || st.base.local) continue;
    const { ref, lockKey } = parseBaseRef(st.base.ref, st.base.span, `${st.base.lead} image`);
    if (ref.digest !== undefined) images[st.span.line] = 'digest';
    else if (lock?.getImage(lockKey)) images[st.span.line] = 'lockfile';
    else {
      throw new SitefileError(
        'E_UNPINNED',
        `${st.base.lead} image ${st.base.ref}: '${lockKey}' is not pinned (--strict-pins); pin it with @sha256:..., or record it in Sitefile.lock with a build without --strict-pins`,
        st.base.span,
      );
    }
  }
  const withImages = Object.keys(images).length ? { imports, images } : { imports };
  if (baseRef === undefined) return withImages;
  const { ref, lockKey } = parseBaseRef(baseRef);
  if (ref.digest !== undefined) return { ...withImages, base: 'digest' };
  if (lock?.getImage(lockKey)) return { ...withImages, base: 'lockfile' };
  throw new SitefileError(
    'E_UNPINNED',
    `BASE ${baseRef}: '${lockKey}' is not pinned (--strict-pins); pin it with @sha256:..., or record it in Sitefile.lock with a build without --strict-pins`,
  );
}

export interface ExportTarget {
  /**
   * `--experimental-dictionary`: the previous build's files. The export gets `.dcz` deltas against them
   * and `Use-As-Dictionary` headers (src/dictionary.ts).
   */
  readonly dictionaryFrom?: Tree;
  /** Overrides the Sitefile's EXPORT format. */
  readonly format?: ExportFormat;
  /** Overrides the Sitefile's EXPORT ... BASE (wbn). */
  readonly baseUrl?: string;
  /** oci: root directory inside the layer (overrides EXPORT ... AT; default /srv/www). */
  readonly ociRoot?: string;
  /** oci: site layer encoding (overrides EXPORT ... COMPRESSION; default gzip). */
  readonly ociCompression?: OciCompression;
  /** oci: split the site's files over this many layers (`--oci-layers`, default 1). */
  readonly ociLayers?: number;
  /** wbn: `gzip` wraps the bundle in gzip; warc: each record is a gzip member (overrides EXPORT ... COMPRESSION; default none). */
  readonly wbnCompression?: OciCompression;
  /** Extra OCI config labels. */
  readonly imageLabels?: Readonly<Record<string, string>>;
  /** Add org.opencontainers.image.source/revision from the git checkout (opt-in). */
  readonly gitLabels?: boolean;
  /** oci: `name:tag` recorded as org.opencontainers.image.ref.name in index.json. */
  readonly ociRefName?: string;
  /** oci: attach a provenance and/or SBOM attestation (`--provenance`, `--sbom`). */
  readonly attest?: AttestRequest;
}

export interface ExportedBuild extends BuildResult {
  readonly format: ExportFormat;
  /** `--experimental-dictionary`: the paths that got a `.dcz` delta. */
  readonly dictionaryDeltas?: readonly string[];
  /** Real path written: a directory for `directory`, otherwise the archive file. */
  readonly outDir: string;
  /** Archive size in bytes (archive formats only). */
  readonly bytes?: number;
  /** `sha256:<hex>` of the archive file (archive formats only). */
  readonly fileDigest?: string;
  /** oci: the image's manifest digest (its image ID). */
  readonly manifestDigest?: string;
  /** car: the root CID (CIDv1, base32). */
  readonly rootCid?: string;
  /** swbn: the Web Bundle ID (the Isolated Web App is `isolated-app://<id>/`). */
  readonly webBundleId?: string;
  /** Watch mode: set when the directory export applied only the changes (src/exporter.ts). */
  readonly incremental?: { readonly written: number; readonly removed: number };
}

/**
 * Build, then write the exported tree to `outDir`: a directory for the
 * `directory` format, a single file for zip, tar, tgz and wbn.
 */
export function buildToDirectory(
  options: BuildOptions & ExportTarget & { readonly outDir: string; readonly force?: boolean },
): Promise<ExportedBuild> {
  // The export hashes too (the OCI image, the file digest): all of it with the built-in hashing.
  return sharedHashing(() => buildToDirectoryUnlocked(options));
}

async function buildToDirectoryUnlocked(
  options: BuildOptions & ExportTarget & { readonly outDir: string; readonly force?: boolean },
): Promise<ExportedBuild> {
  const result = await build(options);
  const format = options.format ?? result.plan.exportFormat;
  const span = begin(options.profiler, 'export', 'export', { format });
  try {
    return await exportBuild(result, format, options);
  } finally {
    span.end();
  }
}

async function exportBuild(
  built: BuildResult,
  format: ExportFormat,
  options: BuildOptions & ExportTarget & { readonly outDir: string; readonly force?: boolean },
): Promise<ExportedBuild> {
  const dictionary = options.dictionaryFrom ? addDictionaryDeltas(built.output, options.dictionaryFrom) : undefined;
  const result: BuildResult & { readonly dictionaryDeltas?: readonly string[] } = dictionary ? { ...built, output: dictionary.tree, dictionaryDeltas: dictionary.deltas } : built;
  const exportOptions = { contextDir: options.contextDir, ...(options.force ? { force: true } : {}) };
  // Watch mode: a directory export writes only what changed since the session's last one.
  const exportState = options.memo?.exportState;
  if (format !== 'directory') exportState?.clear();
  if (format === 'oci') {
    const ociOptions = {
      root: options.ociRoot ?? result.plan.exportRoot,
      compression: options.ociCompression ?? sitefileCompression(result.plan, 'oci'),
      ...(options.ociLayers !== undefined ? { layers: options.ociLayers } : {}),
      platform: options.platform,
      epoch: sourceDateEpoch(),
      base: result.base,
      ...(result.bases ? { bases: result.bases } : {}),
      ...(await imageMeta(options.contextDir, { git: !!options.gitLabels, ...(options.imageLabels ? { labels: options.imageLabels } : {}) })),
    };
    // Two or more platforms: one image index over a manifest per platform, the site layers shared.
    if (parsePlatforms(options.platform).length > 1) {
      const idx = buildOciIndex(result.output, ociOptions);
      const baseBlobs = result.base ? await readBaseBlobs(options.store ?? (await Store.open()), idx.images.map((i) => i.image.baseLayers)) : undefined;
      const first = idx.images[0]!.image;
      const referrers = options.attest ? await imageAttestations(result, { manifestDigest: idx.indexDigest, manifestBytes: idx.indexBytes, configBytes: first.configBytes, root: first.root, mediaType: MEDIA.index }, options, options.attest) : [];
      if (options.outDir.toLowerCase().endsWith('.tar')) {
        const data = ociIndexArchive(idx, options.ociRefName, sourceDateEpoch(), baseBlobs, referrers);
        const written = await exportFile(data, options.outDir, exportOptions);
        return { ...result, format, outDir: written.outFile, bytes: written.bytes, fileDigest: sha256(data), manifestDigest: idx.indexDigest };
      }
      const written = await exportDirectory(layoutTreeIndex(idx, options.ociRefName, baseBlobs, referrers), options.outDir, exportOptions);
      return { ...result, format, outDir: written.outDir, manifestDigest: idx.indexDigest };
    }
    const img = buildOciImage(result.output, ociOptions);
    // An image built on a BASE carries the base's layers: copy them in so the export is self-contained.
    const baseBlobs = result.base ? await readLayerBlobs(options.store ?? (await Store.open()), img.baseLayers) : undefined;
    const referrers = options.attest ? await imageAttestations(result, img, options, options.attest) : [];
    // A .tar destination gets an OCI archive; anything else a layout directory.
    if (options.outDir.toLowerCase().endsWith('.tar')) {
      const data = ociArchive(img, options.ociRefName, sourceDateEpoch(), baseBlobs, referrers);
      const written = await exportFile(data, options.outDir, exportOptions);
      return { ...result, format, outDir: written.outFile, bytes: written.bytes, fileDigest: sha256(data), manifestDigest: img.manifestDigest };
    }
    const written = await exportDirectory(layoutTree(img, options.ociRefName, baseBlobs, referrers), options.outDir, exportOptions);
    return { ...result, format, outDir: written.outDir, manifestDigest: img.manifestDigest };
  }
  if (!isArchiveFormat(format)) {
    const written = await exportDirectory(result.output, options.outDir, { ...exportOptions, ...(exportState ? { incremental: exportState } : {}) });
    return { ...result, format, outDir: written.outDir, ...(written.incremental ? { incremental: written.incremental } : {}) };
  }
  if (format === 'swbn') {
    const keyId = result.plan.exportFormat === 'swbn' ? result.plan.exportKey : undefined;
    if (keyId === undefined) throw new SitefileError('E_VALIDATION', "swbn export needs a signing key: build with 'EXPORT ... AS swbn KEY <secret-id>' and --secret");
    const pem = options.secrets?.get(keyId);
    if (pem === undefined) throw new SitefileError('E_SECRET', `EXPORT ... KEY ${keyId}: no --secret id=${keyId} was given`);
    const signed = writeSignedWebBundle(result.output, pem, keyId);
    const written = await exportFile(signed.bytes, options.outDir, exportOptions);
    return { ...result, format, outDir: written.outFile, bytes: written.bytes, fileDigest: sha256(signed.bytes), webBundleId: signed.id };
  }
  if (format === 'car') {
    const car = encodeCar(result.output);
    const written = await exportFile(car.bytes, options.outDir, exportOptions);
    return { ...result, format, outDir: written.outFile, bytes: written.bytes, fileDigest: sha256(car.bytes), rootCid: car.root };
  }
  const data = encodeTree(result.output, format, {
    epoch: sourceDateEpoch(),
    baseUrl: options.baseUrl ?? result.plan.exportBase,
    ...(format === 'wbn' || format === 'warc' ? { compression: options.wbnCompression ?? sitefileCompression(result.plan, format) } : {}),
  });
  const written = await exportFile(data, options.outDir, exportOptions);
  return { ...result, format, outDir: written.outFile, bytes: written.bytes, fileDigest: sha256(data) };
}

/**
 * The attestations (`--provenance`, `--sbom`) of an image built from `result`: in-toto statements
 * whose subject is the image manifest. They never change the image itself.
 */
export function imageAttestations(
  result: BuildResult,
  img: Pick<OciImage, 'manifestDigest' | 'manifestBytes' | 'configBytes' | 'root'> & { readonly mediaType?: string },
  options: Pick<BuildOptions, 'contextDir' | 'sitefile' | 'label' | 'buildArgs' | 'platform'>,
  request: AttestRequest,
): Promise<Referrer[]> {
  return sharedHashing(() => attestationsUnlocked(result, img, options, request));
}

async function attestationsUnlocked(
  result: BuildResult,
  img: Pick<OciImage, 'manifestDigest' | 'manifestBytes' | 'configBytes' | 'root'> & { readonly mediaType?: string },
  options: Pick<BuildOptions, 'contextDir' | 'sitefile' | 'label' | 'buildArgs' | 'platform'>,
  request: AttestRequest,
): Promise<Referrer[]> {
  if (!request.provenance && !request.sbom) return [];
  const facts = await buildFacts(result, options);
  const title = parseConfig(img.configBytes).labels[ANN.title];
  return makeAttestations({ digest: img.manifestDigest, size: img.manifestBytes.byteLength, ...(img.mediaType !== undefined ? { mediaType: img.mediaType } : {}), files: result.output, root: img.root, title }, facts, request, sourceDateEpoch());
}

// ---------------------------------------------------------------- imports

interface ImportEnv extends RemoteEnv {
  readonly local: LocalContext;
  readonly archiveLimits: ArchiveLimits;
  readonly keepOsMetadata?: boolean;
  readonly memo?: BuildMemo;
}

/**
 * Read an import. `key` identifies the result for incremental rebuilds: the import's spec
 * (with its Sitefile position) and the digest of the bytes or tree it read. With a memo,
 * conversions (parsing Markdown, data and archives) whose key is unchanged are reused.
 */
async function resolveImport(spec: ImportSpec, env: ImportEnv): Promise<{ res: Resource; key: string }> {
  // `AS sitefile` imports are loaded by loadSitefileImport, one after the other.
  if (spec.as === 'sitefile') throw new SitefileError('E_VALIDATION', `IMPORT ${spec.name}: a Sitefile import is not a resource`, spec.span);
  const origin = `${env.label}:${spec.span.line} IMPORT ${spec.name}`;
  const id = env.memo ? valueKey(spec) : '';
  const keyOf = (raw: string): string => (env.memo ? memoKey('import', env.label, id, raw) : '');
  // A collection's documents are memoized one by one, as children of the import's entry.
  const convert = <T extends Resource>(key: string, compute: (docs?: DocumentMemo) => T): T =>
    env.memo ? env.memo.memoize(key, (children) => compute(env.memo!.documents(children))) : compute();
  const convertBytes = async (key: string, compute: () => Promise<Resource>): Promise<Resource> => {
    const hit = env.memo?.get<Resource>(key);
    if (hit) return hit;
    let r = await compute();
    // An archive AS tree: OS metadata files are dropped (keepOsMetadata keeps them).
    if (r.kind === 'tree' && !env.keepOsMetadata) {
      const { tree, skipped } = withoutOsMetadata(r.tree);
      if (skipped > 0) {
        env.warn(osMetadataWarning(`IMPORT ${spec.name}`, skipped));
        r = { ...r, tree };
      }
    }
    env.memo?.set(key, r);
    return r;
  };
  if (spec.location.kind === 'local') {
    const rel = spec.location.path;
    const kind = await env.local.stat(rel, spec.span);
    if (kind === 'directory') {
      if (spec.as === 'markdown') {
        if (spec.integrity) throw new SitefileError('E_VALIDATION', `IMPORT ${spec.name}: INTEGRITY applies to files, not directories`, spec.span);
        const tree = await env.local.readTree(rel, origin, spec.span);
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
        const tree = await env.local.readTree(rel, origin, spec.span);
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
      const tree = await env.local.readTree(rel, origin, spec.span);
      return { key: keyOf(tree.provenance.digest), res: tree };
    }
    const file = await env.local.readFile(rel, spec.span);
    if (spec.integrity) verifyIntegrity(file.bytes, spec.integrity, spec.uri, spec.span);
    const key = keyOf(`${file.provenance.digest}\0${file.mode}\0${file.basename}`);
    if (!spec.as || spec.as === 'file') return { key, res: file };
    const as = spec.as;
    return { key, res: await convertBytes(key, () => bytesToResource(file.bytes, as, { uri: spec.uri, basename: file.basename, mode: file.mode }, spec.span, env.archiveLimits)) };
  }

  if (spec.location.kind === 'git') {
    const loc = spec.location;
    const { commit, selection } = await fetchGitImport(spec, loc, env);
    const resolvedUrl = pinnedGitUrl(loc, commit);
    if (selection.kind === 'file') {
      const digest = sha256(selection.bytes);
      const key = keyOf(`${commit}\0${digest}\0${selection.mode}`);
      const as = spec.as ?? 'file';
      const res = await convertBytes(key, () =>
        bytesToResource(selection.bytes, as, { uri: spec.uri, resolvedUrl, basename: selection.basename, mode: selection.mode }, spec.span, env.archiveLimits),
      );
      return { key, res: { ...res, provenance: { ...res.provenance, gitCommit: commit } } as Resource };
    }
    const tree = Tree.fromFiles(selection.files.map(([p, f]) => [p, makeFile(f.bytes, origin, f.mode)] as const));
    const provenance = { uri: spec.uri, resolvedUrl, digest: tree.digest(), gitCommit: commit };
    const key = keyOf(`${commit}\0${provenance.digest}`);
    const base = spec.uri.replace(/\/+$/, '');
    if (spec.as === 'markdown') {
      return { key, res: convert(key, (docs) => ({ kind: 'value', format: 'markdown', value: markdownCollection(tree, base, spec.span, docs), provenance })) };
    }
    if (spec.as === 'json' || spec.as === 'yaml') {
      const format = spec.as;
      return { key, res: convert(key, (docs) => ({ kind: 'value', format, value: dataCollection(tree, format, base, spec.span, docs), provenance })) };
    }
    if (spec.as && spec.as !== 'tree') {
      throw new SitefileError('E_TYPE', `IMPORT ${spec.name}: '${spec.uri}' is a directory and cannot be imported AS ${spec.as}`, spec.span);
    }
    return { key, res: { kind: 'tree', tree, provenance } };
  }

  const url = spec.location.url;
  const as = spec.as ?? 'file';
  const { bytes, finalUrl } = await fetchRemoteImport(spec, url, env);
  const basename = path.posix.basename(new URL(finalUrl).pathname) || spec.name;
  const key = keyOf(`${sha256(bytes)}\0${finalUrl}`);
  return { key, res: await convertBytes(key, () => bytesToResource(bytes, as, { uri: url, resolvedUrl: finalUrl, basename }, spec.span, env.archiveLimits)) };
}

/** What fetching a remote IMPORT needs: the network policy and the lockfile rules (and, for builds, the vendor directory). */
export interface RemoteEnv {
  readonly policy: FetchPolicy;
  readonly lock: Lockfile | undefined;
  readonly label: string;
  readonly warn: (m: string) => void;
  readonly frozen: boolean;
  readonly update: boolean;
  /** Vendored copies (`sitefile vendor`), preferred over the network. */
  readonly vendor?: Vendor | undefined;
  /** Limits for Git trees (file count, total size; default DEFAULT_ARCHIVE_LIMITS). */
  readonly archiveLimits?: ArchiveLimits;
  /** Build secrets by id (`--secret`), sent as the headers of IMPORT … SECRET clauses. */
  readonly secrets?: Secrets | undefined;
}

/** `--secret` ids that no IMPORT … SECRET names (likely a typo). */
export function warnUnusedSecrets(p: Plan, secrets: Secrets | undefined, warn: (m: string) => void): void {
  if (!secrets) return;
  const used = new Set(p.imports.flatMap((s) => (s.secrets ?? []).map((x) => x.id)));
  if (p.exportKey !== undefined) used.add(p.exportKey);
  for (const id of [...secrets.keys()].sort()) if (!used.has(id)) warn(`--secret ${id} is not used by any IMPORT … SECRET or EXPORT … KEY`);
}

/**
 * The bytes of a remote IMPORT, checked against its INTEGRITY and the lockfile (and recorded there):
 * read from the vendor directory when it has the URL, otherwise fetched.
 */
export async function fetchRemoteImport(spec: ImportSpec, url: string, env: RemoteEnv): Promise<{ bytes: Uint8Array; finalUrl: string }> {
  const entry = env.lock?.get(url);
  if (env.frozen && !entry) {
    throw new SitefileError('E_LOCK_MISSING', `IMPORT ${spec.name}: '${url}' is not in the lockfile (--frozen-lockfile)`, spec.span);
  }
  const vendored = env.vendor?.resource(url);
  if (env.vendor && !vendored) {
    env.warn(`${env.label}:${spec.span.line}: IMPORT ${spec.name}: '${url}' is not vendored in ${env.vendor.dir}; fetching it (run 'sitefile vendor' to add it)`);
  }
  const fetchIt = (): Promise<{ bytes: Uint8Array; finalUrl: string }> => {
    const originHeaders = secretHeaders(spec, env.secrets, { url, network: env.policy.network });
    return fetchRemote(url, env.policy, spec.span, originHeaders ? { originHeaders } : {});
  };
  const { bytes, finalUrl } = vendored && env.vendor ? await env.vendor.readResource(url, vendored, spec.span) : await fetchIt();
  const digest = sha256(bytes);
  if (spec.integrity) {
    verifyIntegrity(bytes, spec.integrity, url, spec.span);
  } else if (entry && !env.update && entry.integrity !== digest) {
    throw new SitefileError(
      'E_LOCK_MISMATCH',
      `IMPORT ${spec.name}: '${url}' changed since it was locked (locked ${entry.integrity}, got ${digest}); rerun with --update-lock to accept it`,
      spec.span,
    );
  } else if (!entry) {
    env.warn(`${env.label}:${spec.span.line}: IMPORT ${spec.name} is not pinned; add INTEGRITY ${digest} for a reproducible build`);
  }
  if (env.frozen && entry && entry.integrity !== digest) {
    throw new SitefileError('E_LOCK_MISMATCH', `IMPORT ${spec.name}: '${url}' does not match the lockfile (--frozen-lockfile)`, spec.span);
  }
  env.lock?.record(url, { integrity: digest, size: bytes.byteLength, resolved: finalUrl });
  return { bytes, finalUrl };
}

/** The canonical bytes `sitefile vendor` stores for a Git selection: a file's bytes, or a tree as a deterministic tar. */
export function gitSelectionBytes(selection: GitSelection): Uint8Array {
  if (selection.kind === 'file') return selection.bytes;
  return writeTar(Tree.fromFiles(selection.files.map(([p, f]) => [p, makeFile(f.bytes, 'vendor', f.mode)] as const)), { epoch: 0 });
}

/**
 * The content of a Git IMPORT, checked against the lockfile (and recorded there). The commit is the
 * one in the URL, else the locked one (unless --update-lock), else what the ref names now. A vendored
 * copy of that commit is read instead of the network (a ref with no lockfile entry uses the vendored
 * commit, as a BASE tag uses the vendored digest).
 */
export async function fetchGitImport(spec: ImportSpec, loc: GitLocation, env: RemoteEnv): Promise<{ commit: string; selection: GitSelection }> {
  const url = loc.url;
  const entry = env.lock?.getGit(url);
  if (env.frozen && !entry) {
    throw new SitefileError('E_LOCK_MISSING', `IMPORT ${spec.name}: '${url}' is not in the lockfile (--frozen-lockfile)`, spec.span);
  }
  if (entry && loc.commit !== undefined && entry.commit !== loc.commit) {
    throw new SitefileError('E_LOCK_MISMATCH', `IMPORT ${spec.name}: '${url}' is locked to commit ${entry.commit}; rerun with --update-lock to accept ${loc.commit}`, spec.span);
  }
  let want = loc.commit ?? (entry && !env.update ? entry.commit : undefined);
  const vendored = env.vendor?.git(url);
  let selection: GitSelection | undefined;
  if (vendored && env.vendor && (want === undefined ? !env.update : vendored.commit === want)) {
    want = vendored.commit;
    selection = await env.vendor.readGit(url, vendored, loc.path.slice(loc.path.lastIndexOf('/') + 1), env.archiveLimits ?? DEFAULT_ARCHIVE_LIMITS, spec.span);
  } else {
    if (env.vendor) {
      env.warn(`${env.label}:${spec.span.line}: IMPORT ${spec.name}: '${url}' is not vendored in ${env.vendor.dir}${vendored ? ` at commit ${want ?? 'the latest'}` : ''}; fetching it (run 'sitefile vendor' to add it)`);
    }
    const limits = env.archiveLimits ?? DEFAULT_ARCHIVE_LIMITS;
    const originHeaders = secretHeaders(spec, env.secrets, { url: loc.repo, network: env.policy.network });
    const objs = await fetchGitCommit(loc.repo, loc.ref, want, { policy: env.policy, span: spec.span, ...(originHeaders ? { originHeaders } : {}) }, limits);
    want = objs.commit;
    selection = selectGitPath(objs, loc, limits, spec.span);
  }
  if (loc.commit === undefined && !entry) {
    env.warn(`${env.label}:${spec.span.line}: IMPORT ${spec.name} is not pinned; pin commit ${want} (#${want}${loc.path === '' ? '' : ':' + loc.path}) for a reproducible build`);
  }
  env.lock?.recordGit(url, { commit: want });
  return { commit: want, selection };
}

// ---------------------------------------------------------------- Sitefile imports (IMPORT … AS sitefile)

/** How deep Sitefile imports may nest (an imported Sitefile importing another counts one more level). */
export const MAX_SITEFILE_IMPORT_DEPTH = 8;

/**
 * Where a Sitefile lives, for the labels of the Sitefiles it imports: `<prefix><dir>/Sitefile`.
 * Local Sitefiles have no prefix and `dir` relative to the working directory; a Git checkout has
 * `git+https://host/repo.git#<commit>:` and the directory inside the repository.
 */
export interface LabelScope {
  readonly prefix: string;
  readonly dir: string;
}

/** The label an imported Sitefile's messages and file origins use. */
export function sitefileLabel(scope: LabelScope, name = 'Sitefile'): string {
  return scope.prefix + path.posix.join(scope.dir, name);
}

/**
 * The recipe an `IMPORT … AS sitefile` reads from a directory (#334): the first of `names` that exists
 * there, same list as the build's own (`BuildOptions.recipeNames`, `setRecipeNames`, `$SITEFILE_RECIPE_NAMES`).
 * A missing name and a directory of that name are skipped (as for the build's own recipe); a symlink escape or
 * any other failure is an error.
 */
async function readRecipeIn(local: LocalContext, names: readonly string[], span: SourceSpan): Promise<{ name: string; bytes: Uint8Array } | undefined> {
  for (const name of names) {
    try {
      if ((await local.stat(name, span)) !== 'file') continue;
      return { name, bytes: (await local.readFile(name, span)).bytes };
    } catch (e) {
      if (!(e instanceof SitefileError && e.code === 'E_NOT_FOUND')) throw e;
    }
  }
  return undefined;
}

/** The first of `names` that is a file of `tree` at directory `at` (`/` or `/dir`). */
function findRecipeInTree(tree: Tree, at: string, names: readonly string[]): { name: string; bytes: Uint8Array } | undefined {
  for (const name of names) {
    const file = at === '/' ? `/${name}` : `${at}/${name}`;
    const bytes = tree.isFile(file) ? tree.get(file)?.bytes : undefined;
    if (bytes !== undefined) return { name, bytes };
  }
  return undefined;
}

/** `IMPORT x: <dir> has no Sitefile` with the default list (its original text), else naming every name tried. */
function noRecipeInImport(spec: ImportSpec, display: string, names: readonly string[]): SitefileError {
  const what = isDefaultRecipeNames(names) ? 'has no Sitefile' : `has no recipe (tried: ${names.join(', ')})`;
  return new SitefileError('E_NOT_FOUND', `IMPORT ${spec.name}: ${display} ${what}`, spec.span);
}

/** The label scope of the build's own Sitefile. */
function rootScope(options: Pick<BuildOptions, 'contextDir' | 'sitefile'>, label: string): LabelScope {
  if (options.sitefile === undefined) return { prefix: '', dir: path.posix.dirname(label) };
  return { prefix: '', dir: path.relative(process.cwd(), path.resolve(options.contextDir)).split(path.sep).join('/') || '.' };
}

/** The ARG values an `IMPORT … AS sitefile` passes, checked against the imported Sitefile's ARGs. */
export function importedArgs(spec: ImportSpec, program: Program): Record<string, string> {
  const declared = new Map(program.instructions.flatMap((i) => (i.kind === 'ARG' ? [[i.name, i] as const] : [])));
  const args: Record<string, string> = {};
  for (const a of spec.args ?? []) {
    if (!declared.has(a.name)) throw new SitefileError('E_UNDEFINED', `IMPORT ${spec.name}: ${program.file} has no ARG ${a.name}`, a.span);
    args[a.name] = a.value;
  }
  for (const [name, ins] of declared) {
    if (ins.defaultValue === undefined && !(name in args)) {
      throw new SitefileError('E_MISSING_ARG', `IMPORT ${spec.name}: ARG ${name} of ${program.file} has no default; set it with ARG ${name}=<value>`, spec.span);
    }
  }
  return args;
}

/**
 * Parse, check and plan an imported Sitefile: no PLUGIN or TOOL, the IMPORT's ARG clauses, and the
 * stages `refs` (references from the importing Sitefile) must exist.
 */
export function planImportedSitefile(spec: ImportSpec, source: string, label: string, refs: readonly ImportedStageRef[]): { program: Program; plan: Plan } {
  const program = parseProgram(source, label);
  for (const ins of program.instructions) {
    if (ins.kind === 'PLUGIN' || ins.kind === 'TOOL') {
      throw new SitefileError('E_UNSUPPORTED', `${ins.kind} ${ins.name}: a Sitefile imported AS sitefile cannot run plugins or tools`, ins.span);
    }
  }
  const p = plan(program, importedArgs(spec, program), (n) => `IMPORT ${spec.name} ARG ${n}`);
  const names = p.stages.flatMap((s) => (s.name === undefined ? [] : [s.name]));
  for (const ref of refs) {
    if (ref.import !== spec.name || names.includes(ref.stage)) continue;
    throw new SitefileError(
      'E_UNDEFINED',
      `${ref.name}: ${label} has no stage '${ref.stage}' (${names.length ? `stages: ${names.join(', ')}` : 'it has no named stages'})`,
      ref.span,
    );
  }
  return { program, plan: p };
}

/** A Sitefile imported AS sitefile: loaded, its imports resolved; its stages are built when first needed. */
export interface ImportedSitefile {
  /** The import's name as the build's own Sitefile sees it: `theme`, or `theme+inner` for one imported by `theme`. */
  readonly name: string;
  readonly label: string;
  /** Its whole plan (every stage). */
  readonly plan: Plan;
  /**
   * What the import stands for in the provenance and memo keys: the sha256 of its Sitefile (a local
   * directory) or the digest of the checked-out tree (Git).
   */
  readonly digest: string;
  /** Whether a path of its context is a directory (`why` lists the file a directory COPY placed). */
  isDirectory(rel: string): boolean;
  /** Its imports by name (an `AS sitefile` one as its Sitefile, see {@link unitResource}). */
  readonly resources: ReadonlyMap<string, Resource>;
  /** The Sitefiles it imports, by import name. */
  readonly imported: ReadonlyMap<string, ImportedSitefile>;
  /** With `recordSteps`: like {@link BuildResult.steps}, for the stages built (a prefix of `plan.stages`). */
  readonly steps?: Tree[][];
  /** What each of its FINGERPRINTs renamed (old path, new path), by its line. */
  readonly renames: ReadonlyMap<number, ReadonlyArray<readonly [string, string]>>;
}

interface Unit extends ImportedSitefile {
  readonly local: LocalContext;
  readonly scope: LabelScope;
  readonly imported: Map<string, Unit>;
  readonly resourceKeys: Map<string, string>;
  readonly envKey: string;
  readonly stageTrees: Map<string, Tree>;
  readonly stageKeys: Map<string, string>;
  readonly steps?: Tree[][];
  readonly renames: Map<number, ReadonlyArray<readonly [string, string]>>;
  /** Each built named stage's FINGERPRINT renames, composed (inherited by `FROM <stage>`, also from the importer). */
  readonly stageRenames: Map<string, ReadonlyMap<string, string>>;
  /** What the import stands for in the provenance (with {@link ImportedSitefile.digest}). */
  readonly provenance: { readonly uri: string; readonly resolvedUrl?: string; readonly gitCommit?: string };
  readonly sitefileBytes: Uint8Array;
  /** How many of its stages are built. */
  built: number;
}

/** What every Sitefile import of one build shares. */
interface UnitsEnv {
  readonly remote: RemoteEnv;
  readonly archiveLimits: ArchiveLimits;
  readonly memo?: BuildMemo;
  readonly concurrency: number;
  readonly allowHardlinks: boolean;
  readonly strictPins: boolean;
  /** Real paths the build writes or skips (export, vendor, --profile): left out of an imported context inside the build context. */
  readonly skip: readonly string[];
  /** Temporary checkouts of Git imports, removed when the build ends. */
  readonly tempDirs: string[];
  readonly recordSteps: boolean;
  /** Every remote input's pin under --strict-pins, by qualified import name. */
  readonly pins: Record<string, 'integrity' | 'lockfile' | 'commit'>;
  readonly exec: Pick<ExecEnv, 'plugins' | 'toolPolicy' | 'stats' | 'fetchPolicy'>;
  readonly fromImage: (base: ImageStageBase, unit: string) => Promise<FromImage>;
  /** The recipe names an imported directory is searched for (the build's list). */
  readonly recipeNames: readonly string[];
}

/** Who imports a Sitefile: the build's own Sitefile or another imported one. */
interface Importer {
  readonly name: string | undefined;
  readonly label: string;
  readonly local: LocalContext;
  readonly scope: LabelScope;
  /** Identities (real context and Sitefile) of the Sitefiles importing this one, outermost first, with labels. */
  readonly chain: ReadonlyArray<{ readonly id: string; readonly label: string }>;
}

/** Write a tree to a new temporary directory (a Git import's checkout). */
async function materializeTree(tree: Tree, env: UnitsEnv): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sitefile-import-'));
  env.tempDirs.push(dir);
  try {
    for (const [p, n] of tree.entries()) {
      const dest = path.join(dir, ...p.slice(1).split('/'));
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, n.bytes, { mode: n.mode });
      await chmod(dest, n.mode);
    }
  } catch (e) {
    throw new SitefileError('E_EXPORT', `cannot write a Git checkout to a temporary directory: ${(e as Error).message}`, undefined, { cause: e });
  }
  return dir;
}

/**
 * Load an `IMPORT name FROM <dir|git+https://…> AS sitefile`: find its context (a directory of the
 * importer's context, or a Git tree written to a temporary directory), read and plan its Sitefile with the
 * IMPORT's ARGs, check the stages `refs` name, and resolve its imports exactly as a build would.
 */
async function loadSitefileImport(spec: ImportSpec, importer: Importer, refs: readonly ImportedStageRef[], env: UnitsEnv): Promise<Unit> {
  const qualified = importer.name === undefined ? spec.name : `${importer.name}+${spec.name}`;
  const origin = `${importer.label}:${spec.span.line} IMPORT ${spec.name}`;
  let hostDir: string;
  let scope: LabelScope;
  let id: string;
  let display: string;
  let provenance: { uri: string; resolvedUrl?: string; gitCommit?: string };
  let gitTree: Tree | undefined;
  if (spec.location.kind === 'git') {
    const loc = spec.location;
    const { commit, selection } = await fetchGitImport(spec, loc, { ...env.remote, label: importer.label });
    display = `'${loc.url}'`;
    if (selection.kind === 'file') {
      throw new SitefileError('E_TYPE', `IMPORT ${spec.name}: ${display} is a file; AS sitefile needs the directory that holds the Sitefile`, spec.span);
    }
    gitTree = Tree.fromFiles(selection.files.map(([p, f]) => [p, makeFile(f.bytes, origin, f.mode)] as const));
    scope = { prefix: `git+${loc.repo}#${commit}:`, dir: loc.path };
    id = `${scope.prefix}${loc.path}`;
    provenance = { uri: spec.uri, resolvedUrl: pinnedGitUrl(loc, commit), gitCommit: commit };
    hostDir = await materializeTree(gitTree, env);
  } else if (spec.location.kind === 'local') {
    const rel = spec.location.path;
    display = rel === '' ? `'./'` : `'./${rel}'`;
    if ((await importer.local.stat(rel, spec.span)) !== 'directory') {
      throw new SitefileError('E_TYPE', `IMPORT ${spec.name}: ${display} is a file; AS sitefile needs the directory that holds the Sitefile`, spec.span);
    }
    hostDir = await importer.local.realPath(rel, spec.span);
    scope = { prefix: importer.scope.prefix, dir: path.posix.join(importer.scope.dir, rel) };
    id = hostDir;
    provenance = { uri: spec.uri };
  } else {
    throw new SitefileError('E_PROTOCOL', `IMPORT ${spec.name}: AS sitefile reads a context directory or a git+https:// repository, not a URL`, spec.span);
  }
  // Its context: the directory, sandboxed (its own .sitefileignore applies; what the build writes is skipped).
  const ignore = ['.git'];
  for (const s of env.skip) {
    const rel = path.relative(hostDir, s);
    if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) ignore.push(rel.split(path.sep).join('/'));
  }
  const local = await LocalContext.open(hostDir, { ignore, allowHardlinks: env.allowHardlinks });
  const found = await readRecipeIn(local, env.recipeNames, spec.span);
  if (found === undefined) throw noRecipeInImport(spec, display, env.recipeNames);
  const sitefileBytes = found.bytes;
  const label = sitefileLabel(scope, found.name);
  const seen = importer.chain.findIndex((c) => c.id === id);
  if (seen !== -1) {
    const cycle = [...importer.chain.slice(seen).map((c) => c.label), label];
    throw new SitefileError('E_VALIDATION', `IMPORT ${spec.name}: Sitefile import cycle: ${cycle.join(' -> ')}`, spec.span);
  }
  if (importer.chain.length > MAX_SITEFILE_IMPORT_DEPTH) {
    throw new SitefileError('E_VALIDATION', `IMPORT ${spec.name}: Sitefile imports nest more than ${MAX_SITEFILE_IMPORT_DEPTH} levels deep`, spec.span);
  }
  const { plan: p } = planImportedSitefile(spec, new TextDecoder().decode(sitefileBytes), label, refs);
  p.warnings.forEach(env.remote.warn);
  const lock = env.remote.lock;
  if (env.strictPins) {
    const pins = checkPins(p, lock, undefined);
    for (const [n, how] of Object.entries(pins.imports)) env.pins[`${qualified}+${n}`] = how;
  }
  // Its FROM image lockfile entries are kept even when its stages are not built.
  for (const st of p.stages) if (st.base.kind === 'image' && !st.base.local) lock?.markImageUsed(imageLockKey(st.base));

  // Its imports, as a build of it would resolve them (every one, as for a --target build).
  const ienv: ImportEnv = { ...env.remote, label, local, archiveLimits: env.archiveLimits, ...(env.memo ? { memo: env.memo } : {}) };
  const plain = p.imports.filter((s) => s.as !== 'sitefile');
  const resolved = await mapLimit(plain, env.concurrency, (s) => resolveImport(s, ienv));
  const byName = new Map(plain.map((s, i) => [s.name, { ...resolved[i]!, res: withoutDrafts(s, resolved[i]!.res) }] as const));
  // SCHEMA files are read from the imported Sitefile's own context.
  for (const s of plain) {
    const r = byName.get(s.name);
    if (r && s.schema) await checkImportSchema(s, r.res, local);
  }
  const resources = new Map<string, Resource>();
  const resourceKeys = new Map<string, string>();
  const imported = new Map<string, Unit>();
  const nestedRefs = importedStageRefs(p.stages);
  const self: Importer = { name: qualified, label, local, scope, chain: [...importer.chain, { id, label }] };
  for (const s of p.imports) {
    const r = byName.get(s.name);
    if (r) {
      resources.set(s.name, sorted(s, r.res));
      resourceKeys.set(s.name, r.key);
      continue;
    }
    const unit = await loadSitefileImport(s, self, nestedRefs, env);
    imported.set(s.name, unit);
    resources.set(s.name, unitResource(unit));
    resourceKeys.set(s.name, env.memo ? memoKey('sitefile', label, valueKey(s), unit.digest) : '');
  }
  const unit: Unit = {
    name: qualified,
    label,
    plan: p,
    digest: gitTree ? gitTree.digest() : sha256(sitefileBytes),
    isDirectory: gitTree ? (rel) => rel === '' || gitTree.isDirectory('/' + rel) : (rel) => isHostDirectory(path.join(hostDir, ...rel.split('/'))),
    sitefileBytes,
    resources,
    imported,
    local,
    scope,
    resourceKeys,
    envKey: env.memo ? memoKey('env', label, valueKey([...p.vars]), valueKey([...p.fragments.values()].map((f) => [f.name, f.text]))) : '',
    stageTrees: new Map(),
    stageKeys: new Map(),
    renames: new Map(),
    stageRenames: new Map(),
    ...(env.recordSteps ? { steps: [] } : {}),
    built: 0,
    provenance,
  };
  return unit;
}

/** The resource an `AS sitefile` import stands for (provenance): its Sitefile, with the unit's digest. */
function unitResource(unit: Unit): Resource {
  return { kind: 'file', bytes: unit.sitefileBytes, mode: 0o644, basename: path.posix.basename(unit.label), provenance: { ...unit.provenance, digest: unit.digest } };
}

function isHostDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Where an imported Sitefile is read from by `vendor` and `outdated`, which never build it: a directory of
 * a local context, or a directory of a Git tree held in memory.
 */
export type SitefileSource = { readonly names: readonly string[] } & (
  | { readonly kind: 'local'; readonly local: LocalContext; readonly scope: LabelScope; readonly label: string; readonly chain: ReadonlyArray<{ readonly id: string; readonly label: string }> }
  | { readonly kind: 'tree'; readonly tree: Tree; readonly dir: string; readonly scope: LabelScope; readonly label: string; readonly chain: ReadonlyArray<{ readonly id: string; readonly label: string }> }
);

/** The source of the build's own Sitefile, for {@link readImportedSitefile}. */
export async function rootSitefileSource(options: BuildOptions, label: string, sitefilePath: string): Promise<SitefileSource> {
  const contextReal = await realpath(options.contextDir).catch((e: unknown) => {
    throw new SitefileError('E_NOT_FOUND', `build context '${options.contextDir}' does not exist`, undefined, { cause: e });
  });
  const local = await LocalContext.open(contextReal, { ignore: ['.git'], allowHardlinks: options.allowHardlinks ?? false });
  const id = options.sitefile === undefined ? contextReal : await realpathLoose(sitefilePath);
  return { kind: 'local', names: effectiveRecipeNames(options.recipeNames), local, scope: rootScope(options, label), label, chain: [{ id, label }] };
}

/**
 * Read and plan the Sitefile an `IMPORT … AS sitefile` of `from` names, without building it (for `vendor`
 * and `outdated`): the same location, cycle, depth and ARG rules as a build. A Git one is fetched with
 * `fetchGit` (the commit a build would use). Returns its plan and the source its own imports read from.
 */
export async function readImportedSitefile(
  spec: ImportSpec,
  from: SitefileSource,
  refs: readonly ImportedStageRef[],
  fetchGit: (spec: ImportSpec, loc: GitLocation) => Promise<{ commit: string; selection: GitSelection }>,
): Promise<{ plan: Plan; source: SitefileSource }> {
  let scope: LabelScope;
  let id: string;
  let display: string;
  let found: { name: string; bytes: Uint8Array } | undefined;
  let make: (label: string, chain: SitefileSource['chain']) => SitefileSource;
  if (spec.location.kind === 'git') {
    const loc = spec.location;
    const { commit, selection } = await fetchGit(spec, loc);
    display = `'${loc.url}'`;
    if (selection.kind === 'file') {
      throw new SitefileError('E_TYPE', `IMPORT ${spec.name}: ${display} is a file; AS sitefile needs the directory that holds the Sitefile`, spec.span);
    }
    const tree = Tree.fromFiles(selection.files.map(([p, f]) => [p, makeFile(f.bytes, 'git', f.mode)] as const));
    scope = { prefix: `git+${loc.repo}#${commit}:`, dir: loc.path };
    id = `${scope.prefix}${loc.path}`;
    found = findRecipeInTree(tree, '/', from.names);
    make = (label, chain) => ({ kind: 'tree', names: from.names, tree, dir: '', scope, label, chain });
  } else if (spec.location.kind === 'local') {
    const rel = spec.location.path;
    display = rel === '' ? `'./'` : `'./${rel}'`;
    scope = { prefix: from.scope.prefix, dir: path.posix.join(from.scope.dir, rel) };
    if (from.kind === 'local') {
      if ((await from.local.stat(rel, spec.span)) !== 'directory') {
        throw new SitefileError('E_TYPE', `IMPORT ${spec.name}: ${display} is a file; AS sitefile needs the directory that holds the Sitefile`, spec.span);
      }
      const real = await from.local.realPath(rel, spec.span);
      id = real;
      const local = await LocalContext.open(real, { ignore: ['.git'] });
      found = await readRecipeIn(local, from.names, spec.span);
      make = (label, chain) => ({ kind: 'local', names: from.names, local, scope, label, chain });
    } else {
      const dir = path.posix.join(from.dir, rel).replace(/^\.$/, '');
      const at = dir === '' ? '/' : '/' + dir;
      if (from.tree.isFile(at)) {
        throw new SitefileError('E_TYPE', `IMPORT ${spec.name}: ${display} is a file; AS sitefile needs the directory that holds the Sitefile`, spec.span);
      }
      if (!from.tree.isDirectory(at)) throw new SitefileError('E_NOT_FOUND', `'${display.slice(1, -1)}' does not exist in the build context`, spec.span);
      id = `${from.scope.prefix}${scope.dir}`;
      found = findRecipeInTree(from.tree, at, from.names);
      const tree = from.tree;
      make = (label, chain) => ({ kind: 'tree', names: from.names, tree, dir, scope, label, chain });
    }
  } else {
    throw new SitefileError('E_PROTOCOL', `IMPORT ${spec.name}: AS sitefile reads a context directory or a git+https:// repository, not a URL`, spec.span);
  }
  if (found === undefined) throw noRecipeInImport(spec, display, from.names);
  const bytes = found.bytes;
  const label = sitefileLabel(scope, found.name);
  const seen = from.chain.findIndex((c) => c.id === id);
  if (seen !== -1) {
    throw new SitefileError('E_VALIDATION', `IMPORT ${spec.name}: Sitefile import cycle: ${[...from.chain.slice(seen).map((c) => c.label), label].join(' -> ')}`, spec.span);
  }
  if (from.chain.length > MAX_SITEFILE_IMPORT_DEPTH) {
    throw new SitefileError('E_VALIDATION', `IMPORT ${spec.name}: Sitefile imports nest more than ${MAX_SITEFILE_IMPORT_DEPTH} levels deep`, spec.span);
  }
  const { plan: p } = planImportedSitefile(spec, new TextDecoder().decode(bytes), label, refs);
  return { plan: p, source: make(label, [...from.chain, { id, label }]) };
}

/** The resources of the Sitefiles a build imports, by qualified name (`theme+data`), depth first in IMPORT order. */
function nestedResources(units: ReadonlyMap<string, Unit>, out: Array<[string, Resource]> = []): Array<[string, Resource]> {
  for (const unit of units.values()) {
    for (const [name, res] of unit.resources) out.push([`${unit.name}+${name}`, res]);
    nestedResources(unit.imported, out);
  }
  return out;
}

/**
 * Make the imported stages `refs` names available in `stages`/`keys` as `<import>+<stage>`: each imported
 * Sitefile builds its stages up to the last one referenced (like a --target build).
 */
async function provideImportedStages(
  units: ReadonlyMap<string, Unit>,
  refs: readonly ImportedStageRef[],
  stages: Map<string, Tree>,
  keys: Map<string, string>,
  renames: Map<string, ReadonlyMap<string, string>>,
  env: UnitsEnv,
): Promise<void> {
  for (const [name, unit] of units) {
    const wanted = refs.filter((r) => r.import === name);
    if (!wanted.length) continue;
    const upto = Math.max(...wanted.map((r) => unit.plan.stages.findIndex((s) => s.name === r.stage)));
    await buildUnitStages(unit, upto, env);
    for (const st of unit.plan.stages.slice(0, unit.built)) {
      if (st.name === undefined) continue;
      stages.set(`${name}+${st.name}`, unit.stageTrees.get(st.name)!);
      keys.set(`${name}+${st.name}`, unit.stageKeys.get(st.name) ?? '');
      renames.set(`${name}+${st.name}`, unit.stageRenames.get(st.name) ?? new Map());
    }
  }
}

/** Build an imported Sitefile's stages up to index `upto` (those already built are kept). */
async function buildUnitStages(unit: Unit, upto: number, env: UnitsEnv): Promise<void> {
  if (upto < unit.built) return;
  await provideImportedStages(unit.imported, importedStageRefs(unit.plan.stages.slice(0, upto + 1)), unit.stageTrees, unit.stageKeys, unit.stageRenames, env);
  const execEnv: ExecEnv = {
    local: unit.local,
    resources: unit.resources,
    stages: unit.stageTrees,
    vars: unit.plan.vars,
    fragments: unit.plan.fragments,
    partials: new Map(),
    label: unit.label,
    warn: env.remote.warn,
    ...env.exec,
    tools: new Map(),
    pluginDigests: new Map(),
    ...(env.memo ? { memo: env.memo } : {}),
    resourceKeys: unit.resourceKeys,
    envKey: unit.envKey,
    stageKeys: unit.stageKeys,
    fromImage: (b) => env.fromImage(b, unit.name),
    transform: nodeTransform,
    checkExternal: externalProbe(env.exec.fetchPolicy),
  };
  for (let i = unit.built; i <= upto; i++) {
    const stage = unit.plan.stages[i]!;
    const inherited: ReadonlyMap<string, string> = stage.base.kind === 'stage' ? (unit.stageRenames.get(stage.base.name) ?? new Map()) : new Map();
    const record: Tree[] | undefined = unit.steps ? [] : undefined;
    const r = await runStage(stage, execEnv, inherited, { ...(record ? { record } : {}), onRenames: (line, rn) => unit.renames.set(line, rn) });
    if (record) unit.steps!.push(record);
    if (stage.name !== undefined) {
      unit.stageRenames.set(stage.name, r.renames);
      unit.stageTrees.set(stage.name, r.tree);
      unit.stageKeys.set(stage.name, r.key);
    }
    unit.built = i + 1;
  }
}

// ---------------------------------------------------------------- operations

/** Check a plugin file (sandbox, own folder, integrity) and start its process. */
async function registerPlugin(spec: PluginSpec, local: LocalContext, host: PluginHost, allowed: (spec: PluginSpec) => void): Promise<void> {
  const { real, bytes } = await local.realFile(spec.path, spec.span);
  if (real.endsWith('.wasm')) {
    // A wasm plugin has no imports, so it reads nothing: no own-folder rule needed, and INTEGRITY pins the module.
    if (spec.integrity) verifyIntegrity(bytes, spec.integrity, `./${spec.path}`, spec.span);
    checkWasmPlugin(spec.name, bytes, spec.span);
    host.register(spec.name, real, spec.span, bytes);
    return;
  }
  // It runs as JavaScript (also a '.wasm' path that is a symlink to a JS file), so it needs the opt-in.
  allowed(spec);
  // A JS plugin may read its whole folder, so that folder must not be the context itself.
  if (path.dirname(real) === local.root) {
    throw new SitefileError(
      'E_VALIDATION',
      `PLUGIN ${spec.name}: put the plugin in its own folder (e.g. ./plugins/${path.basename(real)}); a plugin can read every file next to it`,
      spec.span,
    );
  }
  // It can read and import everything in its folder, so INTEGRITY pins the whole folder (#158).
  if (spec.integrity) {
    const dir = path.dirname(real);
    const shown = `./${path.relative(local.root, dir).split(path.sep).join('/')}/`;
    const r = await pluginFolderIntegrity(dir);
    if ('problem' in r) throw new SitefileError('E_INTEGRITY', `PLUGIN ${spec.name}: INTEGRITY pins the plugin's folder ${shown}, which ${r.problem}`, spec.span);
    if (r.digest !== spec.integrity.toLowerCase()) {
      throw new SitefileError('E_INTEGRITY', `integrity mismatch for ${shown} (PLUGIN ${spec.name}'s folder: INTEGRITY covers every file in it): expected ${spec.integrity}, got ${r.digest}`, spec.span);
    }
  }
  host.register(spec.name, real, spec.span);
}

/**
 * Check every JavaScript PLUGIN against `--allow-plugin` / `--allow-plugins` before
 * anything is read or started. A wasm plugin (a module that imports nothing) runs
 * without permission. Returns the check, which registerPlugin repeats on the real path.
 */
function checkPlugins(p: Plan, options: BuildOptions, warn: (m: string) => void): (spec: PluginSpec) => void {
  const names = new Set<string>();
  for (const name of options.allowPlugin ?? []) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new SitefileError('E_USAGE', `--allow-plugin expects a PLUGIN name (an identifier), got '${name}'`);
    names.add(name);
  }
  const all = options.allowAllPlugins ?? false;
  const allowed = (spec: PluginSpec): void => {
    if (all || names.has(spec.name)) return;
    throw new SitefileError(
      'E_UNSUPPORTED',
      `PLUGIN ${spec.name} runs JavaScript, which must be allowed explicitly: add --allow-plugin ${spec.name} (or --allow-plugins to allow every PLUGIN); WebAssembly plugins need no flag`,
      spec.span,
      { needs: needsPlugin(spec.name) },
    );
  };
  for (const spec of p.plugins) if (!spec.path.endsWith('.wasm')) allowed(spec);
  for (const name of names) if (!p.plugins.some((s) => s.name === name)) warn(`--allow-plugin ${name} does not match any PLUGIN and was ignored`);
  return allowed;
}

/** Match each declared TOOL to a `--allow-exec` entry and resolve it to a real path. */
async function resolveTools(p: Plan, options: BuildOptions, warn: (m: string) => void): Promise<ResolvedTool[]> {
  const allowed = new Map<string, string | undefined>();
  for (const spec of options.allowExec ?? []) {
    const eq = spec.indexOf('=');
    const name = eq < 0 ? spec : spec.slice(0, eq);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || (eq >= 0 && eq === spec.length - 1)) {
      throw new SitefileError('E_USAGE', `--allow-exec expects NAME or NAME=/absolute/path (NAME is an identifier), got '${spec}'`);
    }
    allowed.set(name, eq < 0 ? undefined : spec.slice(eq + 1));
  }
  const out: ResolvedTool[] = [];
  for (const t of p.tools) {
    if (!allowed.has(t.name)) {
      throw new SitefileError(
        'E_UNSUPPORTED',
        `TOOL ${t.name} runs an external program, which must be allowed explicitly: add --allow-exec ${t.name} (or --allow-exec ${t.name}=/absolute/path)`,
        t.span,
        { needs: needsTool(t.name) },
      );
    }
    const tool = await resolveTool(t.name, allowed.get(t.name), process.env['PATH'], t.span);
    options.onNotice?.(`tool ${t.name} -> ${tool.path}`);
    out.push(tool);
  }
  for (const name of allowed.keys()) if (!p.tools.some((t) => t.name === name)) warn(`--allow-exec ${name} does not match any TOOL and was ignored`);
  return out;
}

// ---------------------------------------------------------------- operations (the stage runner is ./stages.ts)

/** The stage runner's environment with what the CLI adds: plugins and tools, their caches, the network policy. */
interface ExecEnv extends StageEnv {
  readonly local: LocalContext;
  readonly plugins: PluginHost;
  readonly tools: ReadonlyMap<string, ResolvedTool>;
  readonly toolPolicy: ToolPolicy;
  readonly cache?: TransformCache;
  /** Digest of each plugin's folder (cache key); undefined when the folder was too large to hash. */
  readonly pluginDigests: Map<string, string | undefined>;
  readonly stats: TransformStats;
  /** The network policy (CHECKLINKS --external). */
  readonly fetchPolicy: FetchPolicy;
  readonly fromImage: (base: ImageStageBase) => Promise<FromImage>;
}

type ExecRecEnv = ExecEnv & RecEnv;

/**
 * TRANSFORM for the stage runner. Every environment it is handed is a copy of an {@link ExecEnv} (a RENDER loop
 * element, the renames so far, recorded warnings), so the CLI's fields are there.
 */
const nodeTransform: NonNullable<StageEnv['transform']> = (op, env, opId) => produceTransform(op, env as ExecRecEnv, opId);

/** CHECKLINKS --external: request the URL (no body) with the build's network policy. */
function externalProbe(policy: FetchPolicy): ExternalProbe {
  return (url, span) =>
    fetchRemote(url, { ...policy, maxBytes: 0 }, span).then(
      () => undefined,
      (e: unknown) => {
        if (!isSitefileError(e)) throw e;
        return externalReason(e, url, policy);
      },
    );
}

async function produceTransform(op: Extract<Operation, { kind: 'TRANSFORM' }>, env: ExecRecEnv, opId: string): Promise<Produced> {
  const origin = `${env.label}:${op.span.line} TRANSFORM`;
  let items: unknown[] = [undefined];
  if (op.each) {
    const list = valueOf(op.each.list, [], op.span, false, env);
    if (!Array.isArray(list)) {
      throw new SitefileError('E_TYPE', `FOR ${op.each.as} IN ${op.each.list}: '${op.each.list}' is not a list`, op.span);
    }
    if (list.length === 0) env.warn(`${origin}: FOR ${op.each.as} IN ${op.each.list} produces nothing: the list is empty`);
    items = list;
  }

  // The source is the same for every element; read it once.
  let input: PluginRequest['input'];
  let data: unknown;
  let srcKey = '';
  // A directory source: the plugin runs once per file (--include/--exclude pick them).
  let dir: { readonly tree: Tree; readonly label: string } | undefined;
  const filtered = op.include !== undefined || op.exclude !== undefined;
  if (op.source) {
    const ref = op.source;
    const res = ref.kind === 'import' ? env.resources.get(ref.name) : undefined;
    if (ref.kind === 'import' && res?.kind === 'value') {
      if (ref.path !== '/') throw new SitefileError('E_PATH', `import '${ref.name}' is a value; use '${ref.name}:'`, ref.span);
      if (filtered) throw new SitefileError('E_TYPE', `--include and --exclude filter a directory, but '${ref.name}:' is a value import`, ref.span);
      data = res.value;
    } else {
      const src = await readSource(op.source, origin, env, op.exclude ? IgnoreRules.fromPatterns(op.exclude) : undefined);
      if (src.kind !== 'file') {
        if (op.each) {
          throw new SitefileError('E_TYPE', `TRANSFORM source '${src.label}' is a directory, which runs the plugin once per file and cannot be combined with FOR`, op.source.span);
        }
        dir = { tree: including(src.tree, op.include), label: src.label };
      } else {
        if (filtered) throw new SitefileError('E_TYPE', `--include and --exclude filter a directory, but '${src.label}' is a file`, op.source.span);
        input = { path: src.label, name: src.basename || src.label, bytes: src.bytes, ...textOf(src.bytes) };
      }
      if (env.memo) srcKey = sourceKey(ref, src, env);
    }
  }

  const tool = env.tools.get(op.plugin);
  if (tool && !input && !dir && op.source) {
    throw new SitefileError('E_TYPE', `TRANSFORM … WITH ${op.plugin}: a TOOL needs a file source, not a value import`, op.source.span);
  }
  const inputDigest = input ? sha256(input.bytes) : undefined;
  let pluginDigest: string | undefined;
  if ((env.cache || env.memo) && !tool) {
    if (!env.pluginDigests.has(op.plugin)) {
      // A wasm plugin is just its module; a JS plugin can read its whole folder.
      const wasm = env.plugins.wasmBytes(op.plugin);
      const dir = env.plugins.folderOf(op.plugin);
      const digest = wasm ? sha256(wasm) : dir ? await digestFolder(dir) : undefined;
      env.pluginDigests.set(op.plugin, digest);
      if (digest === undefined && env.cache) env.warn(`${origin}: PLUGIN ${op.plugin}'s folder is too large to hash; its results are not cached`);
    }
    pluginDigest = env.pluginDigests.get(op.plugin);
  }

  // Incremental rebuilds: the same code (plugin digest, or tool binary), source, data, list and interpolated names.
  const code = tool ? `tool\0${tool.path}\0${tool.size}\0${tool.mtimeMs}` : pluginDigest !== undefined ? `plugin\0${pluginDigest}` : undefined;
  const memo = env.memo && code !== undefined ? env.memo : undefined;
  const operandRefs = operandNames([op.dest, ...op.options.map((o) => o.value), ...(op.args ?? [])], new Set(data !== undefined && op.source?.kind === 'import' ? [op.source.name] : []));
  const key = memo ? memoKey('transform', opId, srcKey, code!, namesKey(env, op.each ? new Set([...operandRefs, op.each.list]) : operandRefs)) : undefined;
  const storable = (): boolean => tool !== undefined || env.plugins.cacheable(op.plugin);
  if (dir) {
    const files = { tree: dir.tree, label: dir.label, fileBase: memo ? memoKey('transform-file', opId, code!, namesKey(env, operandRefs)) : undefined };
    return memoFiles(env, key, (children) => transformFiles(op, env, files, { tool, pluginDigest, memo, children }), storable);
  }
  // One FOR element's files: the same request gives the same result (the list itself is not read).
  const itemBase = memo && op.each ? memoKey('transform-item', opId, srcKey, code!, namesKey(env, operandRefs, op.each.as)) : undefined;
  return memoFiles(
    env,
    key,
    async (children) => {
      const files: Files = [];
      for (const item of items) {
        const itemKey = itemBase !== undefined ? memoKey(itemBase, valueKey(item)) : undefined;
        const reused = itemKey !== undefined ? memo!.get<Files>(itemKey, children) : undefined;
        if (reused) {
          files.push(...reused);
          continue;
        }
        const itemFiles: Files = [];
        const itemEnv: ExecEnv = op.each ? { ...env, loop: { name: op.each.as, value: item } } : env;
        const rawDest = interpolate(op.dest, itemEnv);
        if (starName(rawDest) !== undefined) {
          throw new SitefileError('E_TYPE', `TRANSFORM destination '${rawDest}': a '*' name stands for each file of a directory source, and this TRANSFORM's source is not a directory`, op.dest.span);
        }
        const dest = normalizeVirtual(rawDest, op.dest.span, 'TRANSFORM destination');
        const options: Record<string, string> = Object.create(null) as Record<string, string>;
        for (const o of op.options) options[o.key] = interpolate(o.value, itemEnv);
        const request: PluginRequest = {
          apiVersion: 1,
          dest: dest.path,
          options,
          ...(input ? { input } : {}),
          ...(data !== undefined ? { data } : {}),
          ...(op.each ? { item } : {}),
        };
        let args: string[] | undefined;
        if (tool) {
          if (dest.trailingSlash) throw new SitefileError('E_PLUGIN', `TOOL ${op.plugin} writes one file, but '${rawDest}' is a directory destination`, op.dest.span);
          args = (op.args ?? []).map((a) => interpolate(a, itemEnv));
        }
        // Everything the result can depend on: the code (plugin folder digest, or tool binary + argv) and the request.
        const cacheable = env.cache !== undefined && (tool !== undefined || pluginDigest !== undefined);
        const cached = cacheable
          ? cacheKey({
              code: tool ? { tool: { path: tool.path, size: tool.size, mtimeMs: tool.mtimeMs }, args } : { plugin: pluginDigest },
              request: {
                dest: dest.path,
                options,
                input: input && { path: input.path, name: input.name, digest: inputDigest },
                data,
                item,
              },
            })
          : undefined;
        const call = begin(env.profiler, `TRANSFORM ${op.plugin} ${dest.path}`, 'transform', { plugin: op.plugin, tool: tool !== undefined, dest: dest.path });
        let result: PluginResult | undefined = cached ? await env.cache!.get(cached, op.plugin) : undefined;
        const cacheState = !cached ? 'off' : result ? 'hit' : 'miss';
        if (!result) {
          if (tool) {
            env.stats.toolRuns++;
            result = await runTool(
              tool,
              { args: args!, dest: dest.path, options, ...(input ? { input: { name: input.name, bytes: input.bytes } } : {}) },
              env.toolPolicy,
              // The tool's stderr, like a TRANSFORM cache hit, is not replayed by a memo hit.
              (l) => env.unrecorded(l),
              op.span,
            );
          } else {
            result = await env.plugins.call(op.plugin, request, op.span);
          }
          if (cached && (tool || env.plugins.cacheable(op.plugin))) await env.cache!.put(cached, result, op.plugin);
        }
        call.end({ cache: cacheState });
        if (result.kind === 'file') {
          if (dest.trailingSlash) {
            throw new SitefileError('E_PLUGIN', `PLUGIN ${op.plugin} returned one file, but '${rawDest}' is a directory destination`, op.dest.span);
          }
          itemFiles.push([dest.path, makeFile(result.bytes, origin)]);
        } else {
          // { files }: placed under the destination directory.
          for (const [rel, bytes] of result.files) {
            const p = normalizeVirtual(`${dest.path === '/' ? '' : dest.path}/${rel}`, op.dest.span, `file '${rel}' returned by PLUGIN ${op.plugin}`).path;
            if (rel.includes('..') || rel.startsWith('/')) {
              throw new SitefileError('E_PLUGIN', `PLUGIN ${op.plugin} returned an unsafe path '${rel}'`, op.span);
            }
            itemFiles.push([p, makeFile(bytes, origin)]);
          }
        }
        if (itemKey !== undefined && storable()) memo!.set(itemKey, itemFiles);
        files.push(...itemFiles);
      }
      return files;
    },
    // A plugin that answered `cache: false` is not reused either.
    storable,
  );
}

/** Decoded UTF-8 text for a plugin input, when the bytes are valid UTF-8. */
function textOf(bytes: Uint8Array): { text?: string } {
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return {};
  }
}

/** A directory source with only the files an `--include` pattern matches (relative to its root). */
function including(tree: Tree, include: readonly string[] | undefined): Tree {
  if (!include) return tree;
  const rules = IgnoreRules.fromPatterns(include);
  return Tree.fromFiles(tree.entries().filter(([p]) => rules.excludes(p.slice(1))));
}

/**
 * The last segment of a TRANSFORM destination when it names each file of a directory source:
 * `*` (the file's own name) or `*.ext` (its name with the extension replaced). Undefined otherwise.
 */
export function starName(dest: string): string | undefined {
  const last = dest.slice(dest.lastIndexOf('/') + 1);
  return last === '*' || /^\*\.[^*]+$/.test(last) ? last : undefined;
}

/**
 * Where one file of a directory TRANSFORM goes: `rel` is its path inside the source directory.
 * `TO /out/*` keeps its relative path, `TO /out/*.ext` replaces its extension, and any other
 * destination is the directory `<dest>/<relative dir>/` (the plugin names the files).
 */
export function fileDest(dest: string, rel: string): string {
  const base = dest.slice(0, dest.lastIndexOf('/') + 1);
  const star = starName(dest);
  const cut = rel.lastIndexOf('/');
  const relDir = rel.slice(0, cut + 1);
  const name = rel.slice(cut + 1);
  if (star === '*') return base + rel;
  if (star !== undefined) {
    const dot = name.lastIndexOf('.');
    return base + relDir + (dot > 0 ? name.slice(0, dot) : name) + star.slice(1);
  }
  return (dest.endsWith('/') ? dest : dest + '/') + relDir;
}

type Settled<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };

/**
 * Run `fn(0..n)` at most `limit` at a time, starting them in index order. After a failure no
 * later index starts, so the lowest failing index is always among the results (and every index
 * below it has run): callers report that one, whatever order the calls finished in.
 */
export async function runBounded<T>(n: number, limit: number, fn: (i: number) => Promise<T>): Promise<Array<Settled<T> | undefined>> {
  const out = new Array<Settled<T> | undefined>(n).fill(undefined);
  let next = 0;
  let failedAt = Infinity;
  const lane = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= n || i > failedAt) return;
      try {
        out[i] = { ok: true, value: await fn(i) };
      } catch (error) {
        out[i] = { ok: false, error };
        failedAt = Math.min(failedAt, i);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), n) }, lane));
  return out;
}

/** A failure for one file of a directory TRANSFORM: the same error, naming the file. */
function namingFile(e: unknown, file: string): unknown {
  return e instanceof SitefileError ? new SitefileError(e.code, `${file}: ${e.detail}`, e.span) : e;
}

/**
 * TRANSFORM over a directory: one plugin (or tool) call per file, in path order. Each call gets
 * its own `input` and destination (see `fileDest`), is cached and memoized per file, and calls
 * run up to TRANSFORM_JOBS at a time (a JavaScript plugin, one process, takes one at a time).
 * Files, tool output, profile events and errors come in path order whatever order calls finish in.
 */
async function transformFiles(
  op: Extract<Operation, { kind: 'TRANSFORM' }>,
  env: ExecRecEnv,
  dir: { readonly tree: Tree; readonly label: string; readonly fileBase?: string },
  ctx: { readonly tool?: ResolvedTool; readonly pluginDigest?: string; readonly memo?: BuildMemo; readonly children: string[] },
): Promise<Files> {
  const { tool, pluginDigest, memo, children } = ctx;
  const line = `${env.label}:${op.span.line} TRANSFORM`;
  const entries = dir.tree.entries();
  if (entries.length === 0) {
    env.warn(
      op.include || op.exclude
        ? `${line}: --include/--exclude leave no files of '${dir.label}' to transform`
        : `${line}: '${dir.label}' contains no files`,
    );
  }
  const rawDest = interpolate(op.dest, env);
  normalizeVirtual(rawDest, op.dest.span, 'TRANSFORM destination');
  const dirDest = rawDest.endsWith('/') ? rawDest : rawDest + '/';
  if (tool && starName(rawDest) === undefined) {
    throw new SitefileError(
      'E_PLUGIN',
      `TOOL ${op.plugin} writes one file per input, but '${rawDest}' is a directory destination: use '${dirDest}*' to keep each file's name, or '${dirDest}*.ext' to change its extension`,
      op.dest.span,
    );
  }
  const options: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const o of op.options) options[o.key] = interpolate(o.value, env);
  const args = tool ? (op.args ?? []).map((a) => interpolate(a, env)) : undefined;
  const store = (): boolean => tool !== undefined || env.plugins.cacheable(op.plugin);

  interface Job {
    readonly index: number;
    readonly label: string;
    readonly origin: string;
    readonly rawDest: string;
    readonly dest: { readonly path: string; readonly trailingSlash: boolean };
    readonly input: NonNullable<PluginRequest['input']>;
    readonly cached?: string;
    readonly memoKey?: string;
    readonly span: ProfileSpan;
    readonly logs: string[];
    result?: PluginResult;
    error?: { readonly error: unknown };
    cache: 'off' | 'hit' | 'miss';
  }
  const done: Array<Files | undefined> = [];
  const jobs: Job[] = [];
  for (const [index, [p, node]] of entries.entries()) {
    const rel = p.slice(1);
    const label = (dir.label.endsWith('/') ? dir.label : dir.label + '/') + rel;
    const fileKey = dir.fileBase !== undefined ? memoKey(dir.fileBase, rel, node.digest) : undefined;
    const reused = fileKey !== undefined ? memo!.get<Files>(fileKey, children) : undefined;
    if (reused) {
      done[index] = reused;
      continue;
    }
    const perFile = fileDest(rawDest, rel);
    const dest = normalizeVirtual(perFile, op.dest.span, 'TRANSFORM destination');
    const input = { path: label, name: basenameVirtual(p), bytes: node.bytes, ...textOf(node.bytes) };
    const cached =
      env.cache !== undefined && (tool !== undefined || pluginDigest !== undefined)
        ? cacheKey({
            code: tool ? { tool: { path: tool.path, size: tool.size, mtimeMs: tool.mtimeMs }, args } : { plugin: pluginDigest },
            request: { dest: dest.path, options, input: { path: input.path, name: input.name, digest: sha256(input.bytes) }, data: undefined, item: undefined },
          })
        : undefined;
    const span = reserve(env.profiler, `TRANSFORM ${op.plugin} ${dest.path}`, 'transform', { plugin: op.plugin, tool: tool !== undefined, dest: dest.path, input: label });
    const job: Job = {
      index,
      label,
      origin: `${line} ${label}`,
      rawDest: perFile,
      dest,
      input,
      ...(cached !== undefined ? { cached } : {}),
      ...(fileKey !== undefined ? { memoKey: fileKey } : {}),
      span,
      logs: [],
      cache: cached !== undefined ? 'miss' : 'off',
    };
    if (cached !== undefined) {
      const hit = await env.cache!.get(cached, op.plugin);
      if (hit) {
        span.start();
        span.end({ cache: 'hit' });
        job.result = hit;
        job.cache = 'hit';
      }
    }
    jobs.push(job);
  }

  // The misses, a few at a time (a JavaScript plugin's one process takes one call at a time).
  const misses = jobs.filter((j) => !j.result);
  const limit = tool || env.plugins.isWasm(op.plugin) ? TRANSFORM_JOBS : 1;
  const settled = await runBounded(misses.length, limit, async (i) => {
    const job = misses[i]!;
    job.span.start();
    let result: PluginResult;
    if (tool) {
      env.stats.toolRuns++;
      const call = { args: args!, dest: job.dest.path, options, input: { name: job.input.name, bytes: job.input.bytes } };
      result = await runTool(tool, call, env.toolPolicy, (l) => job.logs.push(l), op.span);
    } else {
      result = await env.plugins.call(op.plugin, { apiVersion: 1, dest: job.dest.path, options, input: job.input }, op.span);
    }
    job.span.end({ cache: job.cache });
    return result;
  });
  misses.forEach((job, i) => {
    const r = settled[i];
    if (r?.ok) job.result = r.value;
    else if (r) job.error = { error: r.error };
  });

  // In path order: tool output, the first failure, cache writes and the files.
  for (const job of jobs) {
    // The tool's stderr, like a TRANSFORM cache hit, is not replayed by a memo hit.
    for (const l of job.logs) env.unrecorded(l);
    if (job.error) throw namingFile(job.error.error, job.label);
    const result = job.result!;
    if (job.cache === 'miss' && store()) await env.cache!.put(job.cached!, result, op.plugin);
    const files: Files = [];
    if (result.kind === 'file') {
      if (job.dest.trailingSlash) {
        throw new SitefileError(
          'E_PLUGIN',
          `${job.label}: PLUGIN ${op.plugin} returned one file, but '${job.rawDest}' is a directory destination (use '${dirDest}*' or '${dirDest}*.ext' for one file per input)`,
          op.dest.span,
        );
      }
      files.push([job.dest.path, makeFile(result.bytes, job.origin)]);
    } else {
      for (const [rel, bytes] of result.files) {
        const p = normalizeVirtual(`${job.dest.path === '/' ? '' : job.dest.path}/${rel}`, op.dest.span, `file '${rel}' returned by PLUGIN ${op.plugin}`).path;
        if (rel.includes('..') || rel.startsWith('/')) {
          throw new SitefileError('E_PLUGIN', `${job.label}: PLUGIN ${op.plugin} returned an unsafe path '${rel}'`, op.span);
        }
        files.push([p, makeFile(bytes, job.origin)]);
      }
    }
    if (job.memoKey !== undefined && store()) memo!.set(job.memoKey, files);
    done[job.index] = files;
  }

  // Two inputs may write the same path only with the same content.
  const out: Files = [];
  const owner = new Map<string, FileNode>();
  for (const files of done) {
    for (const [p, node] of files ?? []) {
      const prior = owner.get(p);
      if (prior) {
        if (prior.digest === node.digest) continue;
        throw new SitefileError(
          'E_CONFLICT',
          `'${p}' is written for two inputs with different content (${prior.origin} and ${node.origin}); rename one, or leave one out with --include/--exclude`,
          op.span,
        );
      }
      owner.set(p, node);
      out.push([p, node]);
    }
  }
  return out;
}

/** `IMPORT … DRAFTS false`: leave out the elements whose `draft` is `true` (or the text `true`, as in a CSV cell). */
function withoutDrafts(spec: ImportSpec, res: Resource): Resource {
  if (spec.drafts === undefined || res.kind !== 'value') return res;
  if (!Array.isArray(res.value)) {
    throw new SitefileError('E_TYPE', `IMPORT ${spec.name}: DRAFTS needs a list (a directory of documents, a CSV file or a JSON/YAML array), not a single value`, spec.span);
  }
  if (spec.drafts) return res;
  const isDraft = (d: unknown): boolean => d !== null && typeof d === 'object' && !Array.isArray(d) && ((d as Record<string, unknown>)['draft'] === true || (d as Record<string, unknown>)['draft'] === 'true');
  return { ...res, value: res.value.filter((d) => !isDraft(d)) };
}

/** `IMPORT … SCHEMA <path>`: read and compile the schema file, then check the import's documents. */
async function checkImportSchema(spec: ImportSpec, res: Resource, local: LocalContext): Promise<void> {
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
function sorted(spec: ImportSpec, res: Resource): Resource {
  if (!spec.sort || res.kind !== 'value') return res;
  if (!Array.isArray(res.value)) {
    throw new SitefileError('E_TYPE', `IMPORT ${spec.name}: SORT BY needs a list (a directory of documents, a CSV file or a JSON/YAML array), not a single value`, spec.span);
  }
  if (!res.value.every((d) => d !== null && typeof d === 'object' && !Array.isArray(d))) {
    throw new SitefileError('E_TYPE', `IMPORT ${spec.name}: SORT BY needs a list of objects with a '${spec.sort.key}' field`, spec.span);
  }
  return { ...res, value: sortDocuments(res.value as MarkdownDocument[], spec.sort.key, spec.sort.descending) };
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

/** realpath of the nearest existing ancestor, with the missing tail re-joined. */
async function realpathLoose(p: string): Promise<string> {
  const tail: string[] = [];
  let cur = p;
  for (;;) {
    try {
      return path.join(await realpath(cur), ...tail.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}
