// The stage runner: what every host does with a plan. It starts each stage, runs its operations (COPY, RENDER, FEED,
// SITEMAP, FINGERPRINT, CANONICAL, PRECOMPRESS, PRECACHE, CHECKLINKS, ...) and adds the site rules (REDIRECT, HEADER,
// CSP, EXPORT … FOR) to the exported directory. It imports no `node:` module: the CLI build (`./executor.ts`) and the
// build core (`./build-core.ts`, which a browser loads) both run it, so an instruction implemented here reaches every
// host. What needs the host (a folder on disk, plugins and tools, the network, an image store) comes in through
// {@link StageEnv}; an operation whose host part is missing fails with E_UNSUPPORTED.
import { SitefileError, type SourceSpan } from './errors.js';
import { FEED_ITEM, type ExportFormat, type OciCompression, type Operand } from './language/ast.js';
import { fragmentText } from './language/validate.js';
import { basenameVirtual, joinVirtual, normalizeVirtual } from './paths.js';
import type { FragmentSpec, ImageStageBase, LanguagesSpec, Operation, Plan, SourceRef, Stage } from './planner.js';
import { decodeUtf8, fileRefs, fragmentNotValue, parseRenderTemplate, renderTemplate, resolveJsonPath, walk, type TemplateContext, type TemplateNode } from './render.js';
import { makeFile, Tree, type FileNode } from './tree.js';
import { IgnoreRules } from './resources/ignore.js';
import type { FileResource, Resource, TreeResource } from './resources/resource.js';
import type { Scalar } from './values.js';
import type { BuildMemo } from './memo.js';
import { memoKey, valueKey } from './memo-key.js';
import { begin, type Profiler } from './profile.js';
import { groupBy, paginate } from './pages.js';
import { brokenLinks, reportBrokenLinks } from './checklinks.js';
import { canonical } from './canonical.js';
import { alternates, isLanguageTag, type Languages, type Translation } from './hreflang.js';
import { composeRenames, fingerprint, type Fingerprinted } from './fingerprint.js';
import { exportForHost, type HostHeader, type HostRedirect } from './export-for.js';
import { portabilityProblems } from './portable.js';
import { precache } from './precache.js';
import { precompress, type Encoders } from './precompress.js';
import { atomXml, cacheHeaderRules, headersFile, pageUrl, parseFeedDate, redirectsFile, sitemapFiles, sitemapPages, SITEMAP_LIMITS, type FeedEntry, type HeaderRule } from './site.js';
import { cspPages } from './csp.js';
import { compareUtf8 } from './utf8.js';

/**
 * What the operations of a stage read and write, in every host. The CLI (`./executor.ts`) extends it with its plugin
 * host, tools and caches; the build core (`./build-core.ts`) gives it an in-memory context and no network.
 */
export interface StageEnv {
  /** The build context: a folder on disk (`LocalContext`) or the files a host passed in (`MemoryContext`). */
  readonly local: ContextReader;
  readonly resources: ReadonlyMap<string, Resource>;
  /** Final trees of the stages finished so far, by name. */
  readonly stages: ReadonlyMap<string, Tree>;
  readonly vars: ReadonlyMap<string, Scalar>;
  /** html LETs (`LET name: html`), parsed by the planner. */
  readonly fragments: ReadonlyMap<string, FragmentSpec>;
  /** `IMPORT … AS html` templates, parsed on first use. */
  readonly partials: Map<string, readonly TemplateNode[]>;
  readonly label: string;
  readonly warn: (m: string) => void;
  readonly profiler?: Profiler;
  /** Incremental rebuilds (with `BuildOptions.memo`): the memo and the keys of what operations read. */
  readonly memo?: BuildMemo;
  /** Import name -> its key (resolveImport). */
  readonly resourceKeys: ReadonlyMap<string, string>;
  /** The Sitefile label and its ARG/LET values. */
  readonly envKey: string;
  /** Stage name -> the key of its final tree. */
  readonly stageKeys: Map<string, string>;
  /** What the stage's FINGERPRINTs so far renamed (old path -> new path): `${file "/style.css"}` after one finds the hashed file. */
  readonly renames?: ReadonlyMap<string, string>;
  /** The current element of a RENDER … FOR loop. */
  readonly loop?: { readonly name: string; readonly value: unknown };
  /** Resolve a `FROM image` stage base (registry pull or local store). Absent: the host has no image store. */
  readonly fromImage?: (base: ImageStageBase) => Promise<FromImage>;
  /** Run a TRANSFORM (plugins and tools). Absent: the host runs none. */
  readonly transform?: (op: Extract<Operation, { kind: 'TRANSFORM' }>, env: RecEnv, opId: string) => Promise<Produced>;
  /** Request an external link for CHECKLINKS --external. Absent: the host has no network. */
  readonly checkExternal?: ExternalProbe;
  /** PRECOMPRESS encoders in place of the built-in ones (a browser host's Brotli). Absent: the built-in ones. */
  readonly encoders?: Encoders;
}

/**
 * Request an external link (CHECKLINKS --external) and say why it is broken, or undefined when it is not. The
 * host supplies it: the CLI requests the URL with its network policy (src/executor.ts); a host with no network
 * gives none, and an `--external` check then fails.
 */
export type ExternalProbe = (url: string, span: SourceSpan) => Promise<string | undefined>;

/** The files of an image a stage starts from (`FROM image <ref> [AT <dir>]`). */
export interface FromImage {
  readonly tree: Tree;
  /** The platform manifest digest (the image ID). */
  readonly digest: string;
  /** `registry/name:tag` (or the local name as written), without a digest. */
  readonly name: string;
}

/** The build context as the operations read it (`./resources/local.ts` implements it over a folder). */
export interface ContextReader {
  stat(rel: string, span?: SourceSpan): Promise<'file' | 'directory'>;
  readFile(rel: string, span?: SourceSpan): Promise<FileResource>;
  /** `exclude` (COPY --exclude) skips paths relative to `rel`. */
  readTree(rel: string, origin: string, span?: SourceSpan, exclude?: IgnoreRules): Promise<TreeResource>;
}

/** The tree a stage starts from, and its key. */
export async function startStage(stage: Stage, env: StageEnv): Promise<{ tree: Tree; key: string }> {
  const base = stage.base;
  switch (base.kind) {
    case 'scratch':
      return { tree: Tree.empty, key: env.memo ? memoKey('scratch', env.envKey) : '' };
    case 'stage':
      return { tree: env.stages.get(base.name) ?? fail(base.name, stage.span), key: env.stageKeys.get(base.name) ?? '' };
    case 'local': {
      const display = base.path === '' ? './' : './' + base.path;
      if ((await env.local.stat(base.path, stage.span)) !== 'directory') {
        throw new SitefileError('E_TYPE', `FROM '${display}' is a file; FROM needs a directory`, stage.span);
      }
      const t = await env.local.readTree(base.path, `${env.label}:${stage.span.line} FROM`, stage.span);
      return { tree: t.tree, key: env.memo ? memoKey('from', env.envKey, String(stage.span.line), base.path, t.provenance.digest) : '' };
    }
    case 'image': {
      if (!env.fromImage) throw new SitefileError('E_UNSUPPORTED', `FROM ${base.ref}: this host has no image store, so a stage cannot start from an image`, stage.span);
      const img = await env.fromImage(base);
      return { tree: img.tree, key: env.memo ? memoKey('image', env.envKey, String(stage.span.line), base.ref, base.at ?? '', img.digest) : '' };
    }
  }
}

/** What a stage starts from, for the trace. */
export function stageFrom(stage: Stage): string {
  const b = stage.base;
  if (b.kind === 'image') return `image ${b.ref}${b.at !== undefined ? ` AT ${b.at}` : ''}`;
  return b.kind === 'scratch' ? 'scratch' : b.kind === 'stage' ? b.name : b.path === '' ? './' : './' + b.path;
}

function fail(name: string, span: SourceSpan): never {
  throw new SitefileError('E_UNDEFINED', `unknown stage '${name}'`, span);
}

export type Source =
  | {
      readonly kind: 'file';
      readonly bytes: Uint8Array;
      readonly mode: number;
      readonly basename: string;
      readonly label: string;
      /** Local files: the content digest (memo keys). */
      readonly digest?: string;
      /** Set for heredoc bodies: where the content sits in the Sitefile, for template error positions. */
      readonly inline?: { readonly file: string; readonly firstLine: number };
    }
  | { readonly kind: 'tree'; readonly tree: Tree; readonly label: string; readonly digest?: string };

export type Files = Array<[string, FileNode]>;

/** An operation's files, before they are added to the tree. `key`: memoized under it (undefined: not memoizable). */
export interface Produced {
  readonly files: Files;
  readonly key?: string;
  readonly hit?: boolean;
}

/** An StageEnv whose warnings are also recorded (a memoized step replays them). */
export type RecEnv = StageEnv & { readonly warnings: string[]; readonly unrecorded: (m: string) => void };

export function recording(env: StageEnv): RecEnv {
  const warnings: string[] = [];
  return {
    ...env,
    warnings,
    unrecorded: env.warn,
    warn: (m) => {
      warnings.push(m);
      env.warn(m);
    },
  };
}

/**
 * Run `compute` unless `key` is memoized. A hit replays the warnings the step printed
 * after those this run already printed before the lookup (the same code ran up to here,
 * so they are a prefix). `store` says whether the result may be reused (a plugin can opt out).
 */
export async function memoFiles(
  env: RecEnv,
  key: string | undefined,
  compute: (children: string[]) => Promise<Files>,
  store: () => boolean = () => true,
): Promise<Produced> {
  if (!env.memo || key === undefined) return { files: await compute([]) };
  const hit = env.memo.get<{ files: Files; warnings: readonly string[] }>(key);
  if (hit) {
    for (const w of hit.warnings.slice(env.warnings.length)) env.warn(w);
    return { files: hit.files, key, hit: true };
  }
  const children: string[] = [];
  const files = await compute(children);
  if (!store()) return { files };
  env.memo.set(key, { files, warnings: [...env.warnings] }, children);
  return { files, key };
}

/** What a source reference reads, for memo keys (the operation's own text covers inline bodies and paths). */
export function sourceKey(ref: SourceRef, src: Source | undefined, env: StageEnv): string {
  switch (ref.kind) {
    case 'inline':
      return 'inline';
    case 'local':
      return `local\0${src?.digest ?? ''}`;
    case 'stage':
      return `stage\0${env.stageKeys.get(ref.name) ?? ''}`;
    case 'import':
      return `import\0${env.resourceKeys.get(ref.name) ?? ''}`;
  }
}

/** Names an operand interpolates. */
export function operandNames(ops: ReadonlyArray<Operand | undefined>, out = new Set<string>()): Set<string> {
  for (const op of ops) for (const part of op?.parts ?? []) if (part.kind !== 'text') out.add(part.name);
  return out;
}

/**
 * The keys of the imports an operation may read, by name (ARG/LET values are in its opId).
 * `except`: a loop variable, which hides an import of the same name.
 */
export function namesKey(env: StageEnv, names: Iterable<string>, except?: string): string {
  const list = [...new Set(names)].filter((n) => n !== except).sort();
  return memoKey('names', ...list.flatMap((n) => [n, env.resourceKeys.get(n) ?? '']));
}

/** The html fragments a template context resolves (LETs from the plan, `AS html` imports parsed on first use). */
function templateContext(env: StageEnv): TemplateContext {
  const partial = (name: string): readonly TemplateNode[] | undefined => {
    const res = env.resources.get(name);
    if (res?.kind !== 'value' || res.format !== 'html') return undefined;
    let nodes = env.partials.get(name);
    if (!nodes) {
      nodes = parseRenderTemplate(fragmentText(res.value as string), res.provenance.uri);
      env.partials.set(name, nodes);
    }
    return nodes;
  };
  return {
    isFragment: (name) => {
      if (env.loop?.name === name) return false;
      if (env.fragments.has(name)) return true;
      const res = env.resources.get(name);
      return res?.kind === 'value' && res.format === 'html';
    },
    fragment: (name) => env.fragments.get(name)?.nodes ?? partial(name) ?? [],
  };
}

/** Whether a template has a `${file …}` (it then reads the tree at its RENDER). */
function usesFiles(nodes: readonly TemplateNode[]): boolean {
  return nodes.some((n) => n.kind === 'file' || (n.kind === 'each' && (usesFiles(n.body) || usesFiles(n.empty))) || (n.kind === 'if' && (usesFiles(n.then) || usesFiles(n.otherwise))));
}

/**
 * The names a template reads, with those of the html fragments it uses (and theirs), for memo keys,
 * and whether it or one of those fragments reads files. A fragment that does not parse adds nothing:
 * rendering fails on it anyway.
 */
function renderDeps(nodes: readonly TemplateNode[], env: StageEnv): { names: Set<string>; files: boolean } {
  const out = templateNames(nodes);
  let files = usesFiles(nodes);
  const ctx = templateContext(env);
  const seen = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const name of [...out]) {
      if (seen.has(name) || !ctx.isFragment!(name)) continue;
      seen.add(name);
      try {
        const before = out.size;
        const f = ctx.fragment!(name);
        templateNames(f, out);
        files ||= usesFiles(f);
        grew ||= out.size > before;
      } catch {
        // E_TEMPLATE in an imported partial: reported when the RENDER runs.
      }
    }
  }
  return { names: out, files };
}

/** Top-level names a template reads (variables, #each lists, #if conditions). */
export function templateNames(nodes: readonly TemplateNode[], out = new Set<string>()): Set<string> {
  for (const n of nodes) {
    if (n.kind === 'var') out.add(n.name);
    else if (n.kind === 'file') for (const r of fileRefs(n)) out.add(r.name);
    else if (n.kind === 'each') {
      out.add(n.list.name);
      templateNames(n.body, out);
      templateNames(n.empty, out);
    } else if (n.kind === 'if') {
      out.add(n.cond.name);
      templateNames(n.then, out);
      templateNames(n.otherwise, out);
    }
  }
  return out;
}

/**
 * Run one operation: produce its files, then add them to the tree. With a memo, a step whose
 * key (the operation and everything it reads) is unchanged reuses its files, and one whose
 * input tree is also unchanged reuses the resulting tree. The key of the result chains the
 * input tree's key with the step's, like image layers.
 */
export async function executeOp(
  op: Operation,
  tree: Tree,
  prevKey: string,
  env: StageEnv,
): Promise<{ tree: Tree; key: string; memo?: 'hit' | 'files' | 'miss'; renames?: ReadonlyArray<readonly [string, string]> }> {
  const policy = 'overwrite' in op && op.overwrite ? 'overwrite' : 'error';
  const memo = env.memo;
  if (!memo) {
    if (op.kind === 'SITEMAP') return { tree: sitemap(op, tree, env), key: '' };
    if (op.kind === 'FINGERPRINT') return { ...fingerprintOp(op, tree, env), key: '' };
    if (op.kind === 'CANONICAL') return { tree: canonicalOp(op, tree, env), key: '' };
    if (op.kind === 'PRECOMPRESS') return { tree: precompressOp(op, tree, env), key: '' };
    if (op.kind === 'PRECACHE') return { tree: precacheOp(op, tree, env), key: '' };
    if (op.kind === 'CHECKLINKS') {
      await checkLinks(op, tree, env, env.warn);
      return { tree, key: '' };
    }
    return { tree: tree.withFiles((await produce(op, tree, recording(env), '', '')).files, policy, op.span), key: '' };
  }
  const opId = memoKey('op', env.envKey, valueKey(op));
  if (op.kind === 'SITEMAP' || op.kind === 'FINGERPRINT' || op.kind === 'CANONICAL' || op.kind === 'PRECOMPRESS' || op.kind === 'PRECACHE' || op.kind === 'CHECKLINKS') {
    // Reads the whole tree: only the chain key can say it is unchanged. With LANGUAGES, also the documents' lists.
    const langs = (op.kind === 'CANONICAL' || op.kind === 'SITEMAP') && op.languages ? op.languages : undefined;
    const key = langs
      ? memoKey('chain', prevKey, opId, namesKey(env, operandNames(langs.sources.map((src) => src.dest), new Set(langs.sources.map((src) => src.list)))))
      : memoKey('chain', prevKey, opId);
    if (op.kind === 'CHECKLINKS') {
      // The tree is unchanged; a hit skips the check (and its requests) and prints its warnings again.
      const hit = memo.get<{ warnings: readonly string[] }>(key);
      if (hit) {
        hit.warnings.forEach(env.warn);
        return { tree, key, memo: 'hit' };
      }
      const warnings: string[] = [];
      await checkLinks(op, tree, env, (m) => (warnings.push(m), env.warn(m)));
      memo.set(key, { warnings });
      return { tree, key, memo: 'miss' };
    }
    if (op.kind === 'FINGERPRINT') {
      const hit = memo.get<{ tree: Tree; renames: ReadonlyArray<readonly [string, string]>; warnings: readonly string[] }>(key);
      if (hit) {
        hit.warnings.forEach(env.warn);
        return { tree: hit.tree, renames: hit.renames, key, memo: 'hit' };
      }
      const warnings: string[] = [];
      const out = fingerprintOp(op, tree, { ...env, warn: (m) => (warnings.push(m), env.warn(m)) });
      memo.set(key, { ...out, warnings });
      return { ...out, key, memo: 'miss' };
    }
    if (op.kind === 'CANONICAL') {
      const hit = memo.get<{ tree: Tree; warnings: readonly string[] }>(key);
      if (hit) {
        hit.warnings.forEach(env.warn);
        return { tree: hit.tree, key, memo: 'hit' };
      }
      const warnings: string[] = [];
      const out = canonicalOp(op, tree, { ...env, warn: (m) => (warnings.push(m), env.warn(m)) });
      memo.set(key, { tree: out, warnings });
      return { tree: out, key, memo: 'miss' };
    }
    if (op.kind === 'PRECOMPRESS') {
      const hit = memo.get<{ tree: Tree; warnings: readonly string[] }>(key);
      if (hit) {
        hit.warnings.forEach(env.warn);
        return { tree: hit.tree, key, memo: 'hit' };
      }
      const warnings: string[] = [];
      const out = precompressOp(op, tree, { ...env, warn: (m) => (warnings.push(m), env.warn(m)) });
      memo.set(key, { tree: out, warnings });
      return { tree: out, key, memo: 'miss' };
    }
    if (op.kind === 'PRECACHE') {
      // The chain key covers the stage's earlier steps, so also what its FINGERPRINTs renamed.
      const hit = memo.get<{ tree: Tree; warnings: readonly string[] }>(key);
      if (hit) {
        hit.warnings.forEach(env.warn);
        return { tree: hit.tree, key, memo: 'hit' };
      }
      const warnings: string[] = [];
      const out = precacheOp(op, tree, { ...env, warn: (m) => (warnings.push(m), env.warn(m)) });
      memo.set(key, { tree: out, warnings });
      return { tree: out, key, memo: 'miss' };
    }
    const hit = memo.get<Tree>(key);
    if (hit) return { tree: hit, key, memo: 'hit' };
    const out = sitemap(op, tree, env);
    memo.set(key, out);
    return { tree: out, key, memo: 'miss' };
  }
  const p = await produce(op, tree, recording(env), opId, prevKey);
  // Not memoizable (e.g. a plugin that opted out of caching): chain on what it produced instead.
  const stepKey = p.key ?? memoKey('files', ...p.files.flatMap(([f, n]) => [f, String(n.mode), n.digest, n.origin]));
  const key = memoKey('chain', prevKey, stepKey);
  const hit = memo.get<Tree>(key);
  if (hit) return { tree: hit, key, memo: 'hit' };
  const out = tree.withFiles(p.files, policy, op.span);
  memo.set(key, out);
  return { tree: out, key, memo: p.hit ? 'files' : 'miss' };
}

async function checkLinks(op: Extract<Operation, { kind: 'CHECKLINKS' }>, tree: Tree, env: StageEnv, warn: (m: string) => void): Promise<void> {
  const broken = await brokenLinks(tree, op, env.checkExternal);
  reportBrokenLinks(broken, op, `${env.label}:${op.span.line} CHECKLINKS`, warn);
}

function fingerprintOp(op: Extract<Operation, { kind: 'FINGERPRINT' }>, tree: Tree, env: Pick<StageEnv, 'label' | 'warn'>): Fingerprinted {
  return fingerprint(tree, op, `${env.label}:${op.span.line} FINGERPRINT`, env.warn);
}

function canonicalOp(op: Extract<Operation, { kind: 'CANONICAL' }>, tree: Tree, env: StageEnv): Tree {
  return canonical(tree, op, `${env.label}:${op.span.line} CANONICAL`, env.warn, op.languages ? languagesOf(op.languages, 'CANONICAL', op.span, env) : undefined);
}

/**
 * LANGUAGES with the translations of the documents of the stage's earlier `RENDER … FOR` lines: an element with
 * a `translationKey` (text or a number) and a `lang` (text) gives the page its destination names. A `lang` that is
 * not a language code is `E_VALIDATION`.
 */
function languagesOf(spec: LanguagesSpec, what: string, span: SourceSpan, env: StageEnv): Languages {
  const docs = new Map<string, Translation>();
  for (const src of spec.sources) {
    const items = valueOf(src.list, [], span, false, env);
    if (!Array.isArray(items)) continue;
    items.forEach((item: unknown, i: number) => {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) return;
      const doc = item as Record<string, unknown>;
      const key = doc['translationKey'];
      const lang = doc['lang'];
      if ((typeof key !== 'string' && typeof key !== 'number') || typeof lang !== 'string') return;
      if (!isLanguageTag(lang)) {
        const name = typeof doc['path'] === 'string' ? doc['path'] : `#${i + 1}`;
        throw new SitefileError('E_VALIDATION', `${what}: document '${name}' of '${src.list}' has lang '${lang}', which is not a language code (a BCP 47 tag such as en, fr or pt-BR)`, span);
      }
      const target = normalizeVirtual(interpolate(src.dest, { ...env, loop: { name: src.as, value: item } }), src.dest.span, `RENDER destination for ${src.as}`);
      if (!target.trailingSlash) docs.set(target.path, { lang, key: String(key) });
    });
  }
  return { codes: spec.codes, ...(spec.default !== undefined ? { default: spec.default } : {}), docs };
}

function precompressOp(op: Extract<Operation, { kind: 'PRECOMPRESS' }>, tree: Tree, env: Pick<StageEnv, 'label' | 'warn' | 'encoders'>): Tree {
  return precompress(tree, op, `${env.label}:${op.span.line} PRECOMPRESS`, env.warn, env.encoders);
}

function precacheOp(op: Extract<Operation, { kind: 'PRECACHE' }>, tree: Tree, env: Pick<StageEnv, 'label' | 'warn' | 'renames'>): Tree {
  return precache(tree, op, new Set(env.renames?.values() ?? []), `${env.label}:${op.span.line} PRECACHE`, env.warn);
}

function sitemap(op: Extract<Operation, { kind: 'SITEMAP' }>, tree: Tree, env: StageEnv): Tree {
  const origin = `${env.label}:${op.span.line} SITEMAP`;
  const alts = op.languages
    ? alternates(
        sitemapPages(tree).map((p) => [p, p] as const),
        languagesOf(op.languages, 'SITEMAP', op.span, env),
        'SITEMAP',
        op.span,
      )
    : undefined;
  const files = sitemapFiles(tree, op.base, op.dest, SITEMAP_LIMITS, alts).map(([p, xml]) => [p, makeFile(new TextEncoder().encode(xml), origin)] as const);
  return tree.withFiles(files, op.overwrite ? 'overwrite' : 'error', op.span);
}

/** Interpolate an operand with ARG/LET values and, inside FOR, the loop element. */
export function interpolate(op: Operand, env: StageEnv): string {
  let out = '';
  for (const part of op.parts) {
    if (part.kind === 'text') out += part.value;
    else out += String(lookup(part.name, part.path, part.span, env));
  }
  return out;
}

/**
 * REDIRECT and HEADER lines become `/_redirects` and `/_headers` at the root of the exported directory.
 * A HEADER pattern or REDIRECT target that is the URL of a file FINGERPRINT renamed in the exported stage
 * names its new URL. Unless the plan turns them off, the renamed files (and the pages) also get
 * `Cache-Control` lines in `/_headers` (after the HEADER lines; see {@link cacheHeaderRules}). A CSP adds a
 * Content-Security-Policy for every exported page: lines after those, or with META a `<meta>` in each page
 * (see {@link cspPages}).
 */
export function withSiteRules(tree: Tree, p: Plan, label: string, renames: ReadonlyMap<string, string>, warn: (m: string) => void, lossy: boolean): { tree: Tree; output?: Tree } {
  const url = new Map<string, string>();
  for (const [from, to] of renames) {
    const a = urlBelow(p.exportPath, from);
    const b = urlBelow(p.exportPath, to);
    if (a !== undefined && b !== undefined) url.set(a, b);
  }
  const redirects = p.redirects.map((r) => ({ ...r, to: url.get(r.to) ?? r.to }));
  const headers: HeaderRule[] = p.headers.map((h) => ({ ...h, pattern: url.get(h.pattern) ?? h.pattern }));
  let headerRules: ReadonlyArray<{ overwrite: boolean; span: SourceSpan }> = p.headers;
  let headerKind: string = p.headers[0]?.instruction ?? 'HEADER';
  const headersPath = joinVirtual(p.exportPath, '_headers');
  if (p.cacheHeaders && url.size > 0) {
    const files = tree.subtree(p.exportPath).entries().map(([f]) => f);
    const present = new Set(files);
    const auto = cacheHeaderRules(files, new Set([...url.values()].filter((u) => present.has(u))));
    if (auto.length > 0 && p.headers.length === 0 && tree.isFile(headersPath)) {
      warn(`${label}:${p.cacheHeaders.span.line} FINGERPRINT: ${headersPath} already exists (not written by HEADER), so no Cache-Control lines were added for the fingerprinted files; add them to that file, or use HEADER`);
    } else if (auto.length > 0) {
      headers.push(...auto);
      if (p.headers.length === 0) {
        headerRules = [{ overwrite: false, span: p.cacheHeaders.span }];
        headerKind = 'FINGERPRINT';
      }
    }
  }
  const autoTo = headers.length;
  if (p.csp) {
    const origin = `${label}:${p.csp.span.line} CSP`;
    const r = cspPages(tree, p.exportPath, p.csp.policy, p.csp.meta, origin);
    if (r.headless.length > 0) warn(`${origin}: ${r.headless.length === 1 ? '1 page has' : `${r.headless.length} pages have`} no <head>, so no policy was added: ${r.headless.join(', ')}`);
    if (r.pages.length > 0) tree = tree.withFiles(r.pages, 'overwrite', p.csp.span);
    if (r.rules.length > 0 && headers.length === 0 && tree.isFile(headersPath)) {
      warn(`${origin}: ${headersPath} already exists (not written by HEADER), so no Content-Security-Policy lines were added; add them to that file, use HEADER, or CSP … META`);
    } else if (r.rules.length > 0) {
      if (headers.length === 0) {
        headerRules = [{ overwrite: false, span: p.csp.span }];
        headerKind = 'CSP';
      }
      headers.push(...r.rules);
    }
  }
  // EXPORT … FOR <host> (not netlify, whose files these are; not with --target, which exports the raw tree).
  const host = p.target === undefined ? p.exportFor : undefined;
  if (host && host.host !== 'netlify') {
    // headers: the HEADER lines (p.headers, in order), FINGERPRINT's cache headers, then CSP's.
    const autoFrom = p.headers.length;
    const hostRedirects: HostRedirect[] = redirects.map((r) => ({ from: r.from, to: r.to, status: r.status, span: r.span }));
    const autoSpan = p.cacheHeaders?.span ?? host.span;
    const hostHeaders: HostHeader[] = headers.map((h, i) => ({ pattern: h.pattern, name: h.name, value: h.value, span: i < autoFrom ? (p.headers[i] as { span: SourceSpan }).span : i < autoTo ? autoSpan : (p.csp?.span ?? host.span), auto: i >= autoFrom && i < autoTo }));
    const r = exportForHost(host.host, tree.subtree(p.exportPath), hostRedirects, hostHeaders, { label, lossy, warn, base: p.exportBase, span: host.span });
    if (host.host !== 'cloudflare') return { tree, output: r.output };
    // Cloudflare: the same files, without the rules it refused.
    redirects.splice(0, redirects.length, ...redirects.filter((_, i) => r.redirects.includes(hostRedirects[i] as HostRedirect)));
    const keep = headers.filter((_, i) => r.headers.includes(hostHeaders[i] as HostHeader));
    headers.splice(0, headers.length, ...keep);
  }
  const files: Array<{ name: string; text: string; rules: ReadonlyArray<{ overwrite: boolean; span: SourceSpan }>; kind: string }> = [
    { name: '_redirects', text: redirectsFile(redirects), rules: redirects, kind: 'REDIRECT' },
    { name: '_headers', text: headersFile(headers), rules: headerRules, kind: headerKind },
  ];
  for (const f of files) {
    const first = f.rules[0];
    if (!first) continue;
    const policy = f.rules.some((r) => r.overwrite) ? 'overwrite' : 'error';
    const node = makeFile(new TextEncoder().encode(f.text), `${label}:${first.span.line} ${f.kind}`);
    tree = tree.withFiles([[joinVirtual(p.exportPath, f.name), node]], policy, first.span);
  }
  return { tree };
}

/** The URL path of a tree path below the exported directory, or undefined outside it. */
function urlBelow(dir: string, path: string): string | undefined {
  if (dir === '/') return path;
  return path.startsWith(dir + '/') ? path.slice(dir.length) : undefined;
}

function feedFiles(op: Extract<Operation, { kind: 'FEED' }>, env: StageEnv): Files {
  const origin = `${env.label}:${op.span.line} FEED`;
  const list = valueOf(op.list, [], op.span, false, env);
  if (!Array.isArray(list)) {
    throw new SitefileError('E_TYPE', `FEED ${op.list}: '${op.list}' is not a list (import a directory AS markdown)`, op.span);
  }
  const xmlFile = (title: string, dest: string, items: readonly unknown[]): Files[number] => {
    const xml = atomXml({ title, siteUrl: op.base + '/', selfUrl: pageUrl(op.base, dest), entries: feedEntries(op, items, env) });
    return [dest, makeFile(new TextEncoder().encode(xml), origin)];
  };
  if (!op.each) {
    if (list.length === 0) env.warn(`${origin}: '${op.list}' is empty, so the feed has no entries`);
    return [xmlFile(op.title, op.dest, list)];
  }
  // FEED tag … FOR tag IN list BY key: one feed per group, its TO and TITLE evaluated with the group.
  const { as, by, dest, title } = op.each;
  const groups = groupBy(list, by, `FEED ${as} FOR ${as} IN ${op.list} BY ${by}`, op.span);
  if (groups.length === 0) env.warn(`${origin}: FOR ${as} IN ${op.list} BY ${by} writes no feeds: no element has '${by}'`);
  return groups.map((g) => {
    const groupEnv: StageEnv = { ...env, loop: { name: as, value: g } };
    const raw = interpolate(dest, groupEnv);
    const target = normalizeVirtual(raw, dest.span, `FEED destination for ${as}`);
    if (target.trailingSlash) throw new SitefileError('E_PATH', `FEED destination '${raw}' must be a file path, not a directory`, dest.span);
    return xmlFile(title ? interpolate(title, groupEnv) : op.base, target.path, g['items'] as unknown[]);
  });
}

/** The Atom entries of a FEED's elements, in list order. */
function feedEntries(op: Extract<Operation, { kind: 'FEED' }>, list: readonly unknown[], env: StageEnv): FeedEntry[] {
  const entries: FeedEntry[] = [];
  list.forEach((item: unknown, i: number) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new SitefileError('E_TYPE', `FEED ${op.list}: element ${i + 1} is not a document (an object with title and date)`, op.span);
    }
    const doc = item as Record<string, unknown>;
    const name = typeof doc['path'] === 'string' ? doc['path'] : `#${i + 1}`;
    const text = (key: string): string | undefined => {
      const v = doc[key];
      if (v === undefined || v === null) return undefined;
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
      throw new SitefileError('E_TYPE', `FEED ${op.list}: '${key}' of document '${name}' is not text`, op.span);
    };
    const required = (key: string): string => {
      const v = text(key);
      if (v === undefined) throw new SitefileError('E_VALIDATION', `FEED ${op.list}: document '${name}' has no '${key}' (add it to its frontmatter)`, op.span);
      return v;
    };
    const title = required('title');
    const rawDate = required('date');
    const date = parseFeedDate(rawDate);
    if (!date) {
      throw new SitefileError('E_VALIDATION', `FEED ${op.list}: document '${name}' has date '${rawDate}'; expected YYYY-MM-DD or an RFC 3339 date-time`, op.span);
    }
    const raw = interpolate(op.link, { ...env, loop: { name: FEED_ITEM, value: item } });
    const link = normalizeVirtual(raw, op.link.span, 'FEED LINK');
    const author = text('author');
    const summary = text('excerpt');
    const content = text('content');
    entries.push({
      title,
      url: pageUrl(op.base, link.path === '/' || !link.trailingSlash ? link.path : link.path + '/'),
      date,
      ...(author !== undefined && author !== '' ? { author } : {}),
      ...(summary !== undefined && summary !== '' ? { summary } : {}),
      ...(content !== undefined ? { content } : {}),
    });
  });
  return entries;
}

/**
 * The files an operation (other than SITEMAP, FINGERPRINT and CHECKLINKS) adds; `opId` is its memo identity
 * ('' without a memo), `treeKey` the key of the input tree (a RENDER with `${file …}` reads it).
 */
async function produce(op: Exclude<Operation, { kind: 'SITEMAP' | 'FINGERPRINT' | 'CANONICAL' | 'PRECOMPRESS' | 'PRECACHE' | 'CHECKLINKS' }>, tree: Tree, env: RecEnv, opId: string, treeKey: string): Promise<Produced> {
  if (op.kind === 'TRANSFORM') {
    if (!env.transform) throw new SitefileError('E_UNSUPPORTED', `TRANSFORM ${op.plugin}: this host runs no plugins or tools`, op.span);
    return env.transform(op, env, opId);
  }
  // A feed reads its list and what its LINK names.
  if (op.kind === 'FEED') {
    const key = env.memo ? memoKey('feed', opId, namesKey(env, operandNames([op.link, op.each?.dest, op.each?.title], new Set([op.list])), op.each?.as)) : undefined;
    return memoFiles(env, key, async () => feedFiles(op, env));
  }
  const origin = `${env.label}:${op.span.line} ${op.kind}`;
  // The planner wrote the text; it reads nothing.
  if (op.kind === 'ROBOTS' || op.kind === 'SECURITY_TXT') {
    return memoFiles(env, env.memo ? memoKey('text', opId) : undefined, async () => [[op.dest, makeFile(new TextEncoder().encode(op.text), origin)]]);
  }

  if (op.kind === 'COPY') {
    const exclude = op.exclude ? IgnoreRules.fromPatterns(op.exclude) : undefined;
    const src = await readSource(op.source, origin, env, exclude);
    // --parents: the source's own path (inside the context, import or stage) is kept under the destination.
    const kept = op.parents ? sourcePath(op.source) : '';
    if (src.kind === 'file') {
      if (exclude) {
        throw new SitefileError('E_TYPE', `--exclude filters a directory, but '${src.label}' is a file`, op.source.span);
      }
      const intoDir = op.parents || op.destIsDir || tree.isDirectory(op.dest);
      const key = env.memo ? memoKey('copy', opId, sourceKey(op.source, src, env), String(intoDir)) : undefined;
      return memoFiles(env, key, async () => {
        if (intoDir && src.inline) {
          throw new SitefileError('E_PATH', `'${op.dest}' is a directory; an inline ${src.label} body needs a file destination`, op.span);
        }
        const dest = intoDir ? joinVirtual(op.dest, kept || src.basename) : op.dest;
        return [[dest, makeFile(src.bytes, origin, op.chmod ?? src.mode)]];
      });
    }
    const key = env.memo ? memoKey('copy', opId, sourceKey(op.source, src, env), 'tree') : undefined;
    return memoFiles(env, key, async () => {
      if (src.tree.size === 0) env.warn(exclude ? `${origin}: --exclude leaves no files of '${src.label}' to copy` : `${origin}: '${src.label}' contains no files`);
      return src.tree.mountedAt(kept ? joinVirtual(op.dest, kept) : op.dest).map(([p, n]): [string, FileNode] => [p, { ...n, mode: op.chmod ?? n.mode, origin }]);
    });
  }

  const src = await readSource(op.template, origin, env);
  if (src.kind !== 'file') {
    throw new SitefileError('E_TYPE', `RENDER template '${src.label}' is a directory, not a file`, op.template.span);
  }
  const text = decodeUtf8(src.bytes, `template '${src.label}'`, op.template.span);
  const parts = src.inline
    ? parseRenderTemplate(text, src.inline.file, src.inline.firstLine)
    : parseRenderTemplate(text, src.label);
  // A template with `${file …}` (itself or in a fragment) reads the tree, so the input tree is part of its key.
  const deps = env.memo ? renderDeps(parts, env) : undefined;
  const templateKey = env.memo ? memoKey('template', sourceKey(op.template, src, env), deps!.files ? treeKey : '') : '';
  // What the template names, the FOR list and the destination's variables (ARG/LET values are in opId).
  const key = env.memo
    ? memoKey('render', opId, templateKey, namesKey(env, op.each ? operandNames([op.each.dest], new Set(deps!.names).add(op.each.list)) : deps!.names))
    : undefined;
  const fileCtx = { tree: { get: (p: string) => tree.get(p)?.bytes, isDirectory: (p: string) => tree.isDirectory(p), renamed: (p: string) => env.renames?.get(p) }, inlineSvg: op.inlineSvg ?? false };
  return memoFiles(env, key, async (children) => {
    if (!op.each) {
      const out = renderTemplate(parts, (name, p, span) => lookup(name, p, span, env), op.escape, (name, p, span, loose) => valueOf(name, p, span, loose, env), { ...templateContext(env), ...fileCtx });
      return [[op.dest, makeFile(new TextEncoder().encode(out), origin)]];
    }

    // RENDER … FOR item IN list: one file per element, the destination interpolated per element.
    const { as, list, dest } = op.each;
    const items = valueOf(list, [], op.span, false, env);
    if (!Array.isArray(items)) {
      throw new SitefileError('E_TYPE', `FOR ${as} IN ${list}: '${list}' is not a list (import a directory AS markdown, or a JSON array)`, op.span);
    }
    // BY / PAGE: the loop runs over groups or pages instead of the elements.
    const what = `FOR ${as} IN ${list}${op.each.by !== undefined ? ` BY ${op.each.by}` : ''}`;
    const groups = op.each.by !== undefined ? groupBy(items, op.each.by, what, op.span) : undefined;
    if (items.length === 0 && !(op.each.page && !groups)) env.warn(`${origin}: FOR ${as} IN ${list} renders nothing: '${list}' is empty`);
    else if (groups?.length === 0) env.warn(`${origin}: ${what} renders nothing: no element has '${op.each.by}'`);
    const destOf = (item: unknown, op_: Operand): string => {
      let raw = '';
      for (const part of op_.parts) {
        if (part.kind === 'text') raw += part.value;
        else raw += String(part.name === as ? resolveJsonPath(item, part.path, as, part.span) : lookup(part.name, part.path, part.span, env));
      }
      const target = normalizeVirtual(raw, op_.span, `RENDER destination for ${as}`);
      if (target.trailingSlash) {
        throw new SitefileError('E_PATH', `RENDER destination '${raw}' must be a file path, not a directory`, op_.span);
      }
      return target.path;
    };
    // Each element with its destination. Pages get `url`, `prev` and `next` once every page's destination is known.
    const elements: Array<{ item: unknown; path: string }> = [];
    if (op.each.page) {
      const { size, first } = op.each.page;
      const runs = groups ? groups.map((g) => ({ key: g['key'] as string, items: g['items'] as unknown[] })) : [{ items }];
      for (const pages of paginate(runs, size)) {
        const paths = pages.map((pg) => destOf(pg, pg['number'] === 1 && first ? first : dest));
        const urls = paths.map((p) => pageUrl('', p));
        pages.forEach((pg, i) => {
          elements.push({ item: { ...pg, url: urls[i]!, prev: urls[i - 1] ?? '', next: urls[i + 1] ?? '' }, path: paths[i]! });
        });
      }
    } else {
      for (const item of groups ?? items) elements.push({ item, path: destOf(item, dest) });
    }
    // Incremental rebuilds: an element's page depends on the template, the element and the imports the
    // template names (other than the loop variable), so editing one document re-renders one page.
    const memo = env.memo;
    const refsKey = memo ? namesKey(env, deps!.names, as) : '';
    const files: Files = [];
    for (const { item, path: targetPath } of elements) {
      const itemEnv: StageEnv = { ...env, loop: { name: as, value: item } };
      const target = { path: targetPath };
      const page = (): FileNode => {
        const out = renderTemplate(parts, (name, p, span) => lookup(name, p, span, itemEnv), op.escape, (name, p, span, loose) => valueOf(name, p, span, loose, itemEnv), { ...templateContext(itemEnv), ...fileCtx });
        return makeFile(new TextEncoder().encode(out), origin);
      };
      files.push([target.path, memo ? memo.memoize(memoKey('item', opId, templateKey, refsKey, valueKey(item)), page, children) : page()]);
    }
    return files;
  });
}

/** The path `--parents` keeps: context-relative for a local source, inside the import or stage otherwise ('' for a root). */
function sourcePath(ref: SourceRef): string {
  if (ref.kind === 'local') return ref.path;
  if (ref.kind === 'inline') return '';
  return ref.path.replace(/^\/+/, '');
}

/** A directory source without the files `exclude` (COPY --exclude) matches, relative to its root. */
function excluding(tree: Tree, exclude: IgnoreRules | undefined): Tree {
  if (!exclude) return tree;
  return Tree.fromFiles(tree.entries().filter(([p]) => !exclude.excludes(p.slice(1))));
}

export async function readSource(ref: SourceRef, origin: string, env: StageEnv, exclude?: IgnoreRules): Promise<Source> {
  if (ref.kind === 'inline') {
    const bytes = new TextEncoder().encode(ref.text);
    const inline = { file: env.label, firstLine: ref.bodyLine };
    return { kind: 'file', bytes, mode: 0o644, basename: '', label: `<<${ref.delimiter}`, inline };
  }
  if (ref.kind === 'local') {
    const label = './' + ref.path;
    if ((await env.local.stat(ref.path, ref.span)) === 'directory') {
      const t = await env.local.readTree(ref.path, origin, ref.span, exclude);
      return { kind: 'tree', tree: t.tree, label, digest: t.provenance.digest };
    }
    const f = await env.local.readFile(ref.path, ref.span);
    return { kind: 'file', bytes: f.bytes, mode: f.mode, basename: f.basename, label, digest: `${f.provenance.digest}\0${f.mode}\0${f.basename}` };
  }

  if (ref.kind === 'stage') {
    const tree = env.stages.get(ref.name) ?? fail(ref.name, ref.span);
    const label = `--from=${ref.name} ${ref.path}`;
    const node = tree.get(ref.path);
    if (node) return { kind: 'file', bytes: node.bytes, mode: node.mode, basename: basenameVirtual(ref.path), label };
    if (tree.isDirectory(ref.path)) return { kind: 'tree', tree: excluding(tree.subtree(ref.path), exclude), label };
    throw new SitefileError('E_NOT_FOUND', `'${ref.path}' does not exist in stage '${ref.name}'`, ref.span);
  }

  const label = ref.path === '/' ? `${ref.name}:` : `${ref.name}:${ref.path}`;
  const res = env.resources.get(ref.name);
  if (!res) throw new SitefileError('E_UNDEFINED', `unknown import '${ref.name}'`, ref.span);
  switch (res.kind) {
    case 'value':
      throw new SitefileError(
        'E_TYPE',
        `import '${ref.name}' is a ${res.format} value: RENDER templates can read it, but it cannot be copied (import it AS file to copy it)`,
        ref.span,
      );
    case 'file':
      if (ref.path !== '/') throw new SitefileError('E_PATH', `import '${ref.name}' is a single file; use '${ref.name}:'`, ref.span);
      return { kind: 'file', bytes: res.bytes, mode: res.mode, basename: res.basename, label };
    case 'tree': {
      const node = res.tree.get(ref.path);
      if (node) return { kind: 'file', bytes: node.bytes, mode: node.mode, basename: basenameVirtual(ref.path), label };
      if (res.tree.isDirectory(ref.path)) return { kind: 'tree', tree: excluding(res.tree.subtree(ref.path), exclude), label };
      throw new SitefileError('E_NOT_FOUND', `'${ref.path}' does not exist in import '${ref.name}'`, ref.span);
    }
  }
}

export function lookup(name: string, p: readonly string[], span: SourceSpan, env: StageEnv): Scalar {
  if (env.loop && env.loop.name === name) return resolveJsonPath(env.loop.value, p, name, span);
  const v = env.vars.get(name);
  if (v !== undefined) {
    if (p.length) throw new SitefileError('E_TYPE', `'${name}' is an ARG/LET value; dotted access only works on JSON imports`, span);
    return v;
  }
  const res = env.resources.get(name);
  if (!res) throw new SitefileError('E_UNDEFINED', `'${name}' is not an ARG, LET or IMPORT`, span);
  if (res.kind !== 'value') {
    throw new SitefileError('E_TYPE', `import '${name}' is a ${res.kind}; templates can only read value imports (text, json, yaml, csv, markdown, wbn)`, span);
  }
  if (res.format === 'html') throw fragmentNotValue(name, span);
  if (res.format !== 'text') return resolveJsonPath(res.value, p, name, span);
  if (p.length) throw new SitefileError('E_TYPE', `import '${name}' is text; dotted access only works on structured imports (json, yaml, csv, markdown, wbn)`, span);
  return res.value as string;
}

/** Any value (lists, documents, scalars) for template blocks and FOR. `loose`: missing → undefined. */
export function valueOf(name: string, p: readonly string[], span: SourceSpan, loose: boolean, env: StageEnv): unknown {
  if (env.loop && env.loop.name === name) return walk(env.loop.value, p, name, span, loose);
  const v = env.vars.get(name);
  if (v !== undefined) return walk(v, p, name, span, loose);
  const res = env.resources.get(name);
  if (!res) {
    if (loose) return undefined;
    throw new SitefileError('E_UNDEFINED', `'${name}' is not an ARG, LET or IMPORT`, span);
  }
  if (res.kind !== 'value') {
    throw new SitefileError('E_TYPE', `import '${name}' is a ${res.kind}; templates can only read value imports (text, json, yaml, csv, markdown, wbn)`, span);
  }
  return walk(res.value, p, name, span, loose);
}

// ---------------------------------------------------------------- helpers

// ---------------------------------------------------------------- stages

/** Where a run of stages records what it did (the CLI's provenance, `--record-steps` and trace). */
export interface StageRun {
  /** FINGERPRINT renames by Sitefile line. */
  readonly renames: Map<number, ReadonlyArray<readonly [string, string]>>;
  /** Each named stage's renames (composed), inherited by `FROM <stage>`. Imported stages are preset by the caller. */
  readonly stageRenames: Map<string, ReadonlyMap<string, string>>;
  /** With `--record-steps`: per stage, the tree before each operation and after the last. */
  readonly steps?: Tree[][];
}

/**
 * Run one stage: start it (scratch, a stage, a context folder or an image), then its operations in order. `inherited`
 * is what FINGERPRINT renamed in the stage it starts from. Returns the final tree, its memo key and the renames.
 */
export async function runStage(
  stage: Stage,
  env: StageEnv,
  inherited: ReadonlyMap<string, string>,
  options: { readonly record?: Tree[]; readonly onRenames?: (line: number, renames: ReadonlyArray<readonly [string, string]>) => void; readonly profiler?: Profiler } = {},
): Promise<{ tree: Tree; key: string; renames: ReadonlyMap<string, string> }> {
  const start = await startStage(stage, env);
  let tree = start.tree;
  let key = start.key;
  let current = inherited;
  options.record?.push(tree);
  for (const op of stage.operations) {
    const o = begin(options.profiler, `${env.label}:${op.span.line} ${op.kind}`, 'operation', { line: op.span.line });
    const r = await executeOp(op, tree, key, current.size ? { ...env, renames: current } : env);
    tree = r.tree;
    key = r.key;
    if (r.renames) {
      options.onRenames?.(op.span.line, r.renames);
      current = composeRenames(current, r.renames);
    }
    options.record?.push(tree);
    o.end({ files: tree.size, ...(r.memo ? { memo: r.memo } : {}) });
  }
  return { tree, key, renames: current };
}

/**
 * Run a plan's stages in order. A named stage's tree, key and renames are kept (in `trees`, which must be
 * `env.stages`, in `env.stageKeys` and in `run.stageRenames`) for the stages after it. Returns the last stage's tree
 * and what FINGERPRINT renamed in it.
 */
export async function runStages(
  stages: readonly Stage[],
  env: StageEnv,
  trees: Map<string, Tree>,
  run: StageRun,
): Promise<{ tree: Tree; renames: ReadonlyMap<string, string> }> {
  const prof = env.profiler;
  let tree = Tree.empty;
  let renames: ReadonlyMap<string, string> = new Map();
  for (const [i, stage] of stages.entries()) {
    const s = begin(prof, `stage ${stage.name ?? '#' + (i + 1)}`, 'stage', { from: stageFrom(stage) });
    const inherited = stage.base.kind === 'stage' ? (run.stageRenames.get(stage.base.name) ?? new Map<string, string>()) : new Map<string, string>();
    const record: Tree[] | undefined = run.steps ? [] : undefined;
    if (record) run.steps!.push(record);
    const r = await runStage(stage, env, inherited, {
      ...(record ? { record } : {}),
      onRenames: (line, rn) => run.renames.set(line, rn),
      ...(prof ? { profiler: prof } : {}),
    });
    tree = r.tree;
    renames = r.renames;
    if (stage.name !== undefined) {
      run.stageRenames.set(stage.name, renames);
      trees.set(stage.name, tree);
      env.stageKeys.set(stage.name, r.key);
    }
    s.end({ files: tree.size });
  }
  return { tree, renames };
}

/**
 * The exported files of a built tree: EXPORT's directory with the site rules added (`_redirects` and `_headers` from
 * REDIRECT, HEADER, FINGERPRINT's cache headers and CSP; or a host's own files with EXPORT … FOR). `tree` is the
 * whole tree with those files; `output` what is exported. Warns about paths that are not portable (or fails, with
 * `strictPaths`) and about an empty export.
 */
export function exportedOutput(
  built: Tree,
  p: Plan,
  label: string,
  renames: ReadonlyMap<string, string>,
  warn: (m: string) => void,
  options: { readonly lossy?: boolean; readonly strictPaths?: boolean } = {},
): { tree: Tree; output: Tree } {
  if (built.isFile(p.exportPath)) {
    throw new SitefileError('E_EXPORT', `EXPORT path '${p.exportPath}' is a file; export a directory`);
  }
  const site = withSiteRules(built, p, label, renames, warn, !!options.lossy);
  const tree = site.tree;
  const output = site.output ?? tree.subtree(p.exportPath);
  const portability = portabilityProblems(output.entries().map(([f]) => f).sort(compareUtf8));
  if (portability.length > 0 && options.strictPaths) {
    throw new SitefileError('E_PATH_PORTABLE', `EXPORT ${p.exportPath}: ${portability.length === 1 ? 'a path is' : `${portability.length} paths are`} not portable (--strict-paths):${portability.map((m) => `\n  ${m}`).join('')}`);
  }
  for (const m of portability) warn(`EXPORT ${p.exportPath}: ${m}`);
  if (output.size === 0) warn(p.target === undefined ? `EXPORT ${p.exportPath} contains no files` : `--target ${p.target}: stage '${p.target}' contains no files`);
  return { tree, output };
}

/**
 * The Sitefile's `EXPORT ... COMPRESSION` for an export in `format`: it belongs to the EXPORT's own format,
 * so a `--format` override to another format does not inherit it (undefined: that format's default).
 */
export function sitefileCompression(plan: Pick<Plan, 'exportFormat' | 'exportCompression'>, format: ExportFormat): OciCompression | undefined {
  return plan.exportFormat === format ? plan.exportCompression : undefined;
}
