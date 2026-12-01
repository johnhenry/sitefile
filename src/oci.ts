import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { gzipTar, writeTar } from './archive-writers.js';
import type { Referrer } from './attest.js';
import { sha256 } from './digest.js';
import { SitefileError } from './errors.js';
import type { OciCompression } from './language/ast.js';
import { normalizeVirtual } from './paths.js';
import { parseRef } from './ref.js';
import { extractArchive } from './resources/archive.js';
import { makeFile, Tree, type FileNode } from './tree.js';

/**
 * OCI image-spec v1.1 writer and reader for Sitefile images.
 *
 * A Sitefile image has exactly one layer: a deterministic tar of the site's files placed under a
 * root directory (default /srv/www), gzip-compressed. It carries files only: it has no entrypoint
 * and is not runnable by itself (use it with `COPY --from=` in a Dockerfile). Everything that is
 * hashed (config, manifest, index) is canonical JSON, so the same tree and options always give the
 * same manifest digest.
 *
 * Layout (the on-disk image store is this layout; `save`/`EXPORT AS oci` write it standalone):
 *   oci-layout            {"imageLayoutVersion":"1.0.0"}
 *   index.json            image index; entries carry org.opencontainers.image.ref.name
 *   blobs/sha256/<hex>    manifest, config and layer blobs
 */
export const DEFAULT_OCI_ROOT = '/srv/www';
export const MEDIA = {
  manifest: 'application/vnd.oci.image.manifest.v1+json',
  config: 'application/vnd.oci.image.config.v1+json',
  layer: 'application/vnd.oci.image.layer.v1.tar+gzip',
  /** Uncompressed layer (`EXPORT ... COMPRESSION none`): the blob is the tar itself, digest = diff_id. */
  layerTar: 'application/vnd.oci.image.layer.v1.tar',
  index: 'application/vnd.oci.image.index.v1+json',
  dockerManifest: 'application/vnd.docker.distribution.manifest.v2+json',
  dockerList: 'application/vnd.docker.distribution.manifest.list.v2+json',
  dockerConfig: 'application/vnd.docker.container.image.v1+json',
  dockerLayer: 'application/vnd.docker.image.rootfs.diff.tar.gzip',
} as const;
export const ANN_BASE_NAME = 'org.opencontainers.image.base.name';
export const ANN_BASE_DIGEST = 'org.opencontainers.image.base.digest';
export const ANN = {
  refName: 'org.opencontainers.image.ref.name',
  title: 'org.opencontainers.image.title',
  source: 'org.opencontainers.image.source',
  revision: 'org.opencontainers.image.revision',
  root: 'dev.sitefile.root',
  files: 'dev.sitefile.files',
  size: 'dev.sitefile.size',
  stored: 'dev.sitefile.created',
  /** The number of site layers (`--oci-layers`, issue #214); absent means one. */
  layers: 'dev.sitefile.layers',
} as const;

/** Most site layers `--oci-layers` accepts. */
export const MAX_OCI_LAYERS = 64;
const EPOCH_ISO = '1970-01-01T00:00:00Z';

export interface OciOptions {
  /** Where the files live inside the layer. Default /srv/www. */
  readonly root?: string | undefined;
  /** `os/arch`, default linux/amd64. Metadata only: the image holds no executables. */
  readonly platform?: string | undefined;
  /** `SOURCE_DATE_EPOCH` seconds; default the fixed epoch, so digests are reproducible. */
  readonly epoch?: number | undefined;
  readonly title?: string | undefined;
  readonly source?: string | undefined;
  readonly revision?: string | undefined;
  /** Extra config labels (`--label key=value`); they override the defaults above. */
  readonly labels?: Readonly<Record<string, string>> | undefined;
  /**
   * Build on top of this image (`EXPORT ... AS oci BASE <image>`): its layers come first, its config
   * (Entrypoint, Cmd, Env, ExposedPorts, WorkingDir, ...) is kept, and the site layer is appended.
   * The base's blobs must already be in the store (see base-image.ts).
   */
  readonly base?: BaseImage | undefined;
  /**
   * The base per platform for a multi-platform build ({@link buildOciIndex}): each platform's manifest
   * builds on its own entry; a platform with no entry uses `base`.
   */
  readonly bases?: ReadonlyMap<string, BaseImage> | undefined;
  /** Site layer encoding: gzip (default, `tar+gzip`) or none (plain `tar`). Base layers are kept as they are. */
  readonly compression?: OciCompression | undefined;
  /**
   * Split the site's files over this many layers (default 1, at most {@link MAX_OCI_LAYERS}), by a hash
   * of each path, so a push after a small change uploads only the layers that changed (issue #214).
   */
  readonly layers?: number | undefined;
}

/** A resolved base image: one platform manifest, its config and layers. */
export interface BaseImage {
  /** Canonical reference as written (`docker.io/library/nginx:alpine`), without any digest. */
  readonly name: string;
  /** Digest of the platform manifest the layers come from (recorded in the image). */
  readonly manifestDigest: string;
  readonly layers: readonly Descriptor[];
  /** The base's parsed config JSON. */
  readonly config: Readonly<Record<string, unknown>>;
}

export interface Descriptor {
  readonly mediaType: string;
  readonly digest: string;
  readonly size: number;
  readonly annotations?: Readonly<Record<string, string>>;
}

export interface OciImage {
  readonly manifestBytes: Uint8Array;
  readonly manifestDigest: string;
  readonly configBytes: Uint8Array;
  readonly configDigest: string;
  readonly layerBytes: Uint8Array;
  readonly layerDigest: string;
  /** sha256 of the uncompressed tar. */
  readonly diffId: string;
  readonly root: string;
  /** Layers below the site layer (from BASE), already normalized to OCI media types. Empty otherwise. */
  readonly baseLayers: readonly Descriptor[];
  /** With `layers` > 1: the site layers after the first (`layerBytes`), by digest, in layer order. */
  readonly extraLayers?: ReadonlyMap<string, Uint8Array>;
}

/** The site layer (0-based, of `n`) a file belongs to: the first 4 bytes of SHA-256 of its path, mod n. */
export function layerOf(path: string, n: number): number {
  return n <= 1 ? 0 : createHash('sha256').update(path).digest().readUInt32BE(0) % n;
}

/** JSON with sorted keys and no whitespace. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(',')}}`;
}

const enc = new TextEncoder();

export function parsePlatform(p: string | undefined): { os: string; arch: string } {
  if (p === undefined) return { os: 'linux', arch: 'amd64' };
  const m = /^([a-z0-9][a-z0-9._-]*)\/([a-z0-9][a-z0-9._-]*)$/.exec(p);
  if (!m) throw new SitefileError('E_USAGE', `platform must be os/arch (e.g. linux/amd64), got '${p}'`);
  return { os: m[1] as string, arch: m[2] as string };
}

/**
 * `--platform` as a list: `os/arch[,os/arch...]`, each element checked like {@link parsePlatform}, duplicates
 * dropped, sorted (so the order on the command line never changes the image). Nothing given: an empty list.
 * One platform is the image it has always been; two or more make an image index ({@link buildOciIndex}).
 */
export function parsePlatforms(p: string | undefined): string[] {
  if (p === undefined) return [];
  const list = p.split(',').map((x) => {
    const { os, arch } = parsePlatform(x);
    return `${os}/${arch}`;
  });
  return [...new Set(list)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Validate an in-image root path (absolute, no `..`); returns the normalized form. */
export function normalizeOciRoot(raw: string | undefined): string {
  return normalizeVirtual(raw ?? DEFAULT_OCI_ROOT, undefined, 'OCI root').path;
}

function isoOf(epoch: number | undefined): string {
  return epoch === undefined ? EPOCH_ISO : new Date(epoch * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The site's layers (see {@link buildSiteLayers}): the same bytes whatever the platform. */
interface SiteLayers {
  readonly root: string;
  readonly uncompressed: boolean;
  readonly n: number;
  readonly layers: ReadonlyArray<{ readonly bytes: Uint8Array; readonly diffId: string; readonly digest: string }>;
}

function buildSiteLayers(tree: Tree, options: OciOptions): SiteLayers {
  const root = normalizeOciRoot(options.root);
  const segs = root === '/' ? [] : root.slice(1).split('/');
  const dirs = segs.map((_, i) => segs.slice(0, i + 1).join('/'));
  const uncompressed = options.compression === 'none';
  const n = options.layers ?? 1;
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_OCI_LAYERS) throw new SitefileError('E_USAGE', `--oci-layers expects an integer from 1 to ${MAX_OCI_LAYERS}`);
  // Every layer carries the root's parent directories; with one layer this is the image it always was.
  const parts: Array<Array<[string, FileNode]>> = Array.from({ length: n }, () => []);
  for (const [p, f] of tree.entries()) parts[layerOf(p, n)]!.push([p, f]);
  const layers = parts.map((files) => {
    const tar = writeTar(Tree.fromFiles(Tree.fromFiles(files).mountedAt(root)), { epoch: options.epoch ?? 0, dirs });
    const bytes = uncompressed ? tar : gzipTar(tar);
    const diffId = sha256(tar);
    return { bytes, diffId, digest: uncompressed ? diffId : sha256(bytes) };
  });
  return { root, uncompressed, n, layers };
}

/** Build the single-layer image for `tree` (the site's files, rooted at `/`). */
export function buildOciImage(tree: Tree, options: OciOptions = {}, prebuilt?: SiteLayers): OciImage {
  if (!prebuilt) normalizeOciRoot(options.root); // errors come in the order they always did: root, platform, layers
  // A list that names one platform (twice, say) is that platform; two or more are an index (buildOciIndex).
  const platforms = parsePlatforms(options.platform);
  if (platforms.length > 1) throw new SitefileError('E_USAGE', 'internal: buildOciImage builds one platform; use buildOciIndex');
  const { os, arch } = parsePlatform(platforms[0]);
  const { root, uncompressed, n, layers: site } = prebuilt ?? buildSiteLayers(tree, options);
  const { bytes: layerBytes, diffId, digest: layerDigest } = site[0]!;
  const size = tree.entries().reduce((n, [, f]) => n + f.bytes.byteLength, 0);

  const base = options.base;
  const baseCfg = base?.config ?? {};
  const baseInner = (isRecord(baseCfg.config) ? baseCfg.config : {}) as Record<string, unknown>;
  const labels: Record<string, string> = {};
  if (isRecord(baseInner.Labels)) for (const [k, v] of Object.entries(baseInner.Labels)) if (typeof v === 'string') labels[k] = v;
  labels[ANN.root] = root;
  if (n > 1) labels[ANN.layers] = String(n);
  if (options.title) labels[ANN.title] = options.title;
  if (options.source) labels[ANN.source] = options.source;
  if (options.revision) labels[ANN.revision] = options.revision;
  if (base) {
    labels[ANN_BASE_NAME] = base.name;
    labels[ANN_BASE_DIGEST] = base.manifestDigest;
  }
  for (const [k, v] of Object.entries(options.labels ?? {})) labels[k] = v;
  // created: SOURCE_DATE_EPOCH when set; else the base's own timestamp (deterministic given the base
  // digest) or the fixed epoch when there is no base.
  const baseCreated = typeof baseCfg.created === 'string' ? baseCfg.created : undefined;
  const created = options.epoch === undefined && baseCreated !== undefined ? baseCreated : isoOf(options.epoch);
  const baseRootfs = isRecord(baseCfg.rootfs) ? baseCfg.rootfs : {};
  const baseDiffIds = Array.isArray(baseRootfs.diff_ids) ? (baseRootfs.diff_ids as unknown[]) : [];
  const baseHistory = Array.isArray(baseCfg.history) ? (baseCfg.history as unknown[]) : [];
  const baseLayers = (base?.layers ?? []).map(normalizeLayer);
  if (base && baseDiffIds.length !== baseLayers.length) throw new SitefileError('E_STORE', `base image ${base.name}: config diff_ids do not match its layers`);
  const configBytes = enc.encode(
    canonicalJson({
      ...baseCfg,
      architecture: base && typeof baseCfg.architecture === 'string' ? baseCfg.architecture : arch,
      os: base && typeof baseCfg.os === 'string' ? baseCfg.os : os,
      created,
      config: { ...baseInner, Labels: labels },
      rootfs: { type: 'layers', diff_ids: [...baseDiffIds, ...site.map((l) => l.diffId)] },
      history: [...baseHistory, { created: isoOf(options.epoch), created_by: 'sitefile', comment: 'static site files', author: 'sitefile' }],
    }),
  );
  const configDigest = sha256(configBytes);
  const annotations: Record<string, string> = { [ANN.files]: String(tree.size), [ANN.size]: String(size) };
  if (options.title) annotations[ANN.title] = options.title;
  if (base) {
    annotations[ANN_BASE_NAME] = base.name;
    annotations[ANN_BASE_DIGEST] = base.manifestDigest;
  }
  const manifestBytes = enc.encode(
    canonicalJson({
      schemaVersion: 2,
      mediaType: MEDIA.manifest,
      config: { mediaType: MEDIA.config, digest: configDigest, size: configBytes.byteLength },
      layers: [...baseLayers, ...site.map((l) => ({ mediaType: uncompressed ? MEDIA.layerTar : MEDIA.layer, digest: l.digest, size: l.bytes.byteLength }))],
      annotations,
    }),
  );
  const extraLayers = n > 1 ? new Map(site.slice(1).map((l) => [l.digest, l.bytes] as const)) : undefined;
  return { manifestBytes, manifestDigest: sha256(manifestBytes), configBytes, configDigest, layerBytes, layerDigest, diffId, root, baseLayers, ...(extraLayers ? { extraLayers } : {}) };
}

/** A multi-platform image: one image index over one manifest per platform. */
export interface OciIndexImage {
  readonly indexBytes: Uint8Array;
  /** The image ID of a multi-platform image. */
  readonly indexDigest: string;
  /** One image per platform, in index order (sorted by `os/arch`). */
  readonly images: ReadonlyArray<{ readonly platform: string; readonly image: OciImage }>;
}

/**
 * Build the image for every platform in `options.platform` (`os/arch,os/arch...`, two or more): the site layers
 * are built once and shared by every manifest, each manifest builds on that platform's base
 * (`options.bases`, else `options.base`), and one image index lists them sorted by `os/arch`. The index is
 * canonical JSON like every other hashed document, so the bytes are the same in both implementations.
 */
export function buildOciIndex(tree: Tree, options: OciOptions = {}): OciIndexImage {
  const platforms = parsePlatforms(options.platform);
  if (platforms.length < 2) throw new SitefileError('E_USAGE', 'internal: buildOciIndex needs two or more platforms');
  normalizeOciRoot(options.root);
  const site = buildSiteLayers(tree, options);
  const images = platforms.map((platform) => ({ platform, image: buildOciImage(tree, { ...options, platform, base: options.bases?.get(platform) ?? options.base }, site) }));
  const size = tree.entries().reduce((n, [, f]) => n + f.bytes.byteLength, 0);
  const annotations: Record<string, string> = { [ANN.files]: String(tree.size), [ANN.size]: String(size) };
  if (options.title) annotations[ANN.title] = options.title;
  const indexBytes = enc.encode(
    canonicalJson({
      schemaVersion: 2,
      mediaType: MEDIA.index,
      manifests: images.map(({ platform, image }) => {
        const { os, arch } = parsePlatform(platform);
        return { mediaType: MEDIA.manifest, digest: image.manifestDigest, size: image.manifestBytes.byteLength, platform: { architecture: arch, os } };
      }),
      annotations,
    }),
  );
  return { indexBytes, indexDigest: sha256(indexBytes), images };
}

export interface ParsedIndex {
  /** The platform manifests, in index order. */
  readonly manifests: ReadonlyArray<{ readonly digest: string; readonly size: number; readonly platform: string }>;
  readonly annotations: Readonly<Record<string, string>>;
}

/** Read an image index (OCI) or manifest list (Docker): each child's digest, size and `os/arch[/variant]`. */
export function parseIndex(bytes: Uint8Array): ParsedIndex {
  const j = JSON.parse(Buffer.from(bytes).toString('utf8')) as Record<string, unknown>;
  if (j.schemaVersion !== 2 || (j.mediaType !== undefined && j.mediaType !== MEDIA.index && j.mediaType !== MEDIA.dockerList) || !Array.isArray(j.manifests)) throw new Error('not an image index');
  const manifests = (j.manifests as Array<Record<string, unknown>>).map((m) => {
    if (typeof m?.digest !== 'string' || !SHA.test(m.digest) || typeof m.size !== 'number' || !Number.isSafeInteger(m.size) || m.size < 0) throw new Error('bad index entry');
    const p = (m.platform ?? {}) as Record<string, unknown>;
    const platform = `${String(p.os ?? '')}/${String(p.architecture ?? '')}${typeof p.variant === 'string' && p.variant !== '' ? `/${p.variant}` : ''}`;
    return { digest: m.digest, size: m.size, platform };
  });
  const annotations: Record<string, string> = {};
  for (const [k, v] of Object.entries((j.annotations ?? {}) as Record<string, unknown>)) if (typeof v === 'string') annotations[k] = v;
  return { manifests, annotations };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Docker layer media types become their OCI equivalents (same bytes, same digest). */
function normalizeLayer(d: Descriptor): Descriptor {
  const mediaType = d.mediaType === MEDIA.dockerLayer ? MEDIA.layer : d.mediaType;
  return { mediaType, digest: d.digest, size: d.size };
}

export interface IndexEntry {
  /** The entry's media type: absent means an image manifest; an image index (multi-platform image) is {@link MEDIA.index}. */
  readonly mediaType?: string | undefined;
  readonly digest: string;
  readonly size: number;
  readonly refName?: string | undefined;
  /** When the image was first stored locally (store bookkeeping; not part of any digest). */
  readonly stored?: string | undefined;
  /** Extra annotations written verbatim (exports only). */
  readonly extra?: Readonly<Record<string, string>> | undefined;
  /** OCI 1.1 artifactType (attestation entries of exports only). */
  readonly artifactType?: string | undefined;
}

export const ANN_CONTAINERD_NAME = 'io.containerd.image.name';

/**
 * Index annotations for an exported image named `refName` (`blog:1`, `localhost:5000/blog:1`), in the
 * convention `docker save` uses so Docker's containerd store finds the image by name after `docker load`:
 * `io.containerd.image.name` is the full normalized reference and `org.opencontainers.image.ref.name` the tag.
 * Single-component names live in docker.io/library/, other names without a registry host in docker.io/.
 */
export function exportNameAnnotations(refName: string): Record<string, string> {
  const r = parseRef(refName);
  const tag = r.tag ?? 'latest';
  const full = r.registry !== undefined ? r.name : r.name.includes('/') ? r.name : `library/${r.name}`;
  const host = r.registry ?? 'docker.io';
  return { [ANN_CONTAINERD_NAME]: `${host}/${full}:${tag}`, [ANN.refName]: tag };
}

export function encodeIndex(entries: readonly IndexEntry[]): Uint8Array {
  const manifests = entries.map((e) => {
    const annotations: Record<string, string> = {};
    if (e.refName) annotations[ANN.refName] = e.refName;
    if (e.stored) annotations[ANN.stored] = e.stored;
    Object.assign(annotations, e.extra);
    return { mediaType: e.mediaType ?? MEDIA.manifest, digest: e.digest, size: e.size, artifactType: e.artifactType, ...(Object.keys(annotations).length ? { annotations } : {}) };
  });
  return enc.encode(canonicalJson({ schemaVersion: 2, mediaType: MEDIA.index, manifests }));
}

export const OCI_LAYOUT_BYTES = enc.encode('{"imageLayoutVersion":"1.0.0"}');

const SHA = /^sha256:[0-9a-f]{64}$/;

export function decodeIndex(bytes: Uint8Array): IndexEntry[] {
  const j = JSON.parse(Buffer.from(bytes).toString('utf8')) as { schemaVersion?: unknown; manifests?: unknown };
  if (j.schemaVersion !== 2 || !Array.isArray(j.manifests)) throw new Error('not an OCI image index');
  return (j.manifests as Array<Record<string, unknown>>).map((m) => {
    if (typeof m.digest !== 'string' || !SHA.test(m.digest) || typeof m.size !== 'number') throw new Error('bad index entry');
    const a = (m.annotations ?? {}) as Record<string, unknown>;
    const ref = a[ANN.refName];
    const stored = a[ANN.stored];
    return { ...(m.mediaType === MEDIA.index ? { mediaType: MEDIA.index } : {}), digest: m.digest, size: m.size, refName: typeof ref === 'string' ? ref : undefined, stored: typeof stored === 'string' ? stored : undefined };
  });
}

export function blobPathOf(digest: string): string {
  if (!SHA.test(digest)) throw new SitefileError('E_STORE', `invalid digest '${digest}'`);
  return `/blobs/sha256/${digest.slice(7)}`;
}

/**
 * A standalone OCI image layout holding one image, as a Tree (write it as a directory or tar it).
 * `referrers` (attestations, `build --provenance/--sbom`) are listed in index.json after the image,
 * without a name, and their blobs are included.
 */
export function layoutTree(
  img: Pick<OciImage, 'manifestBytes' | 'manifestDigest' | 'configBytes' | 'configDigest' | 'layerBytes' | 'layerDigest' | 'extraLayers'>,
  refName?: string,
  /** Blobs of the layers below the site layer (digest -> bytes), for images built on a BASE. */
  baseBlobs: ReadonlyMap<string, Uint8Array> = new Map(),
  referrers: readonly Referrer[] = [],
): Tree {
  const blobs = new Map<string, Uint8Array>([[img.manifestDigest, img.manifestBytes], [img.configDigest, img.configBytes], [img.layerDigest, img.layerBytes], ...(img.extraLayers ?? []), ...baseBlobs]);
  return layoutFromBlobs(img.manifestDigest, img.manifestBytes.byteLength, undefined, blobs, refName, referrers);
}

/**
 * The layout of a multi-platform image: index.json names the image index, and the blobs hold the index,
 * every platform's manifest and config, and every layer (the site layers once). `baseBlobs` are the layers
 * below the site layers, of every platform.
 */
export function layoutTreeIndex(
  img: Pick<OciIndexImage, 'indexBytes' | 'indexDigest' | 'images'>,
  refName?: string,
  baseBlobs: ReadonlyMap<string, Uint8Array> = new Map(),
  referrers: readonly Referrer[] = [],
): Tree {
  const blobs = new Map<string, Uint8Array>([[img.indexDigest, img.indexBytes]]);
  for (const { image: i } of img.images) {
    for (const [d, b] of [[i.manifestDigest, i.manifestBytes], [i.configDigest, i.configBytes], [i.layerDigest, i.layerBytes], ...(i.extraLayers ?? [])] as const) blobs.set(d, b);
  }
  for (const [d, b] of baseBlobs) blobs.set(d, b);
  return layoutFromBlobs(img.indexDigest, img.indexBytes.byteLength, MEDIA.index, blobs, refName, referrers);
}

/** index.json naming the root (image or index), `oci-layout`, and the blobs. */
export function layoutFromBlobs(rootDigest: string, rootSize: number, rootType: string | undefined, blobs: ReadonlyMap<string, Uint8Array>, refName: string | undefined, referrers: readonly Referrer[]): Tree {
  const entries: IndexEntry[] = [
    { ...(rootType ? { mediaType: rootType } : {}), digest: rootDigest, size: rootSize, ...(refName ? { extra: exportNameAnnotations(refName) } : {}) },
    ...referrers.map((r) => ({ digest: r.descriptor.digest, size: r.descriptor.size, artifactType: r.descriptor.artifactType, extra: r.descriptor.annotations })),
  ];
  const all = new Map(blobs);
  for (const r of referrers) for (const [d, b] of r.blobs) all.set(d, b);
  const files: Array<[string, FileNode]> = [
    ['/oci-layout', makeFile(OCI_LAYOUT_BYTES, 'oci')],
    ['/index.json', makeFile(encodeIndex(entries), 'oci')],
    ...[...all].map(([d, b]) => [blobPathOf(d), makeFile(b, 'oci')] as [string, FileNode]),
  ];
  return Tree.fromFiles(files);
}

/** Deterministic tar of {@link layoutTree}: an "OCI archive" (`.oci.tar`). */
export function ociArchive(
  img: Parameters<typeof layoutTree>[0],
  refName: string | undefined,
  epoch: number | undefined,
  baseBlobs?: ReadonlyMap<string, Uint8Array>,
  referrers: readonly Referrer[] = [],
): Uint8Array {
  return writeTar(layoutTree(img, refName, baseBlobs, referrers), { epoch: epoch ?? 0 });
}

/** Deterministic tar of {@link layoutTreeIndex}. */
export function ociIndexArchive(
  img: Parameters<typeof layoutTreeIndex>[0],
  refName: string | undefined,
  epoch: number | undefined,
  baseBlobs?: ReadonlyMap<string, Uint8Array>,
  referrers: readonly Referrer[] = [],
): Uint8Array {
  return writeTar(layoutTreeIndex(img, refName, baseBlobs, referrers), { epoch: epoch ?? 0 });
}

export interface ParsedManifest {
  readonly config: Descriptor;
  readonly layers: readonly Descriptor[];
  readonly annotations: Readonly<Record<string, string>>;
}

function desc(d: unknown, what: string): Descriptor {
  const o = d as Record<string, unknown>;
  if (typeof o?.mediaType !== 'string' || typeof o.digest !== 'string' || !SHA.test(o.digest) || typeof o.size !== 'number' || !Number.isSafeInteger(o.size) || o.size < 0) {
    throw new Error(`bad ${what} descriptor`);
  }
  return { mediaType: o.mediaType, digest: o.digest, size: o.size };
}

export function parseManifest(bytes: Uint8Array): ParsedManifest {
  const m = JSON.parse(Buffer.from(bytes).toString('utf8')) as Record<string, unknown>;
  // OCI manifests may omit mediaType; Docker v2 manifests (pulled images) are read as-is.
  if (m.schemaVersion !== 2 || (m.mediaType !== undefined && m.mediaType !== MEDIA.manifest && m.mediaType !== MEDIA.dockerManifest) || !Array.isArray(m.layers)) {
    throw new Error('not an image manifest (OCI or Docker v2)');
  }
  const annotations: Record<string, string> = {};
  for (const [k, v] of Object.entries((m.annotations ?? {}) as Record<string, unknown>)) if (typeof v === 'string') annotations[k] = v;
  return { config: desc(m.config, 'config'), layers: m.layers.map((l) => desc(l, 'layer')), annotations };
}

export interface ParsedConfig {
  readonly os: string;
  readonly architecture: string;
  readonly created: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly diffIds: readonly string[];
}

export function parseConfig(bytes: Uint8Array): ParsedConfig {
  const c = JSON.parse(Buffer.from(bytes).toString('utf8')) as {
    os?: unknown;
    architecture?: unknown;
    created?: unknown;
    config?: { Labels?: Record<string, unknown> };
    rootfs?: { type?: unknown; diff_ids?: unknown };
  };
  const ids = c.rootfs?.diff_ids;
  if (c.rootfs?.type !== 'layers' || !Array.isArray(ids) || !ids.every((d) => typeof d === 'string' && SHA.test(d))) throw new Error('bad rootfs');
  const labels: Record<string, string> = {};
  for (const [k, v] of Object.entries(c.config?.Labels ?? {})) if (typeof v === 'string') labels[k] = v;
  return { os: String(c.os ?? ''), architecture: String(c.architecture ?? ''), created: String(c.created ?? ''), labels, diffIds: ids as string[] };
}

/**
 * Index of the layer holding the site's files: the only layer, or the last one of an image that
 * carries the `dev.sitefile.root` label (built with BASE). -1 when the image is not a Sitefile image.
 */
export function siteLayerIndex(m: ParsedManifest, cfg: ParsedConfig): number {
  return siteLayerIndices(m, cfg)[0] ?? -1;
}

/**
 * Indices of every layer holding site files: the last `dev.sitefile.layers` layers (`--oci-layers`),
 * else the one {@link siteLayerIndex} names; empty when the image is not a Sitefile image.
 */
export function siteLayerIndices(m: ParsedManifest, cfg: ParsedConfig): number[] {
  const raw = cfg.labels[ANN.layers];
  if (raw !== undefined && cfg.labels[ANN.root] !== undefined) {
    const n = /^[1-9][0-9]{0,1}$/.test(raw) ? Number(raw) : 0;
    if (n < 1 || n > MAX_OCI_LAYERS || n > m.layers.length) return [];
    return Array.from({ length: n }, (_, i) => m.layers.length - n + i);
  }
  if (m.layers.length === 1) return [0];
  return m.layers.length > 1 && cfg.labels[ANN.root] !== undefined ? [m.layers.length - 1] : [];
}

/**
 * Decode a site image's files, verifying the layer digest and diff_id.
 * `layerBytes` are the compressed blob bytes. Returns the tree under the image's root (its
 * `dev.sitefile.root` label, else `/`), or under `rootOverride` (`FROM image … AT <dir>`).
 */
export async function extractImageFiles(
  m: ParsedManifest,
  cfg: ParsedConfig,
  layerBytes: Uint8Array | readonly Uint8Array[],
  origin: string,
  rootOverride?: string,
): Promise<Tree> {
  const blobs = layerBytes instanceof Uint8Array ? [layerBytes] : layerBytes;
  const indices = siteLayerIndices(m, cfg);
  if (indices.length === 0 || indices.length !== blobs.length || indices.some((i) => m.layers[i]?.mediaType !== MEDIA.layer && m.layers[i]?.mediaType !== MEDIA.layerTar)) {
    throw new SitefileError('E_STORE', `${origin}: not a Sitefile image (only single-layer tar or tar+gzip images, or images built with BASE, hold site files)`);
  }
  const root = rootOverride ?? cfg.labels[ANN.root] ?? '/';
  let files: Array<readonly [string, FileNode]> = [];
  for (const [k, idx] of indices.entries()) {
    const layer = m.layers[idx]!;
    const bytes = blobs[k]!;
    if (sha256(bytes) !== layer.digest || bytes.byteLength !== layer.size) {
      throw new SitefileError('E_STORE', `${origin}: layer blob does not match its digest`);
    }
    let tar: Uint8Array = bytes;
    if (layer.mediaType === MEDIA.layer) {
      try {
        tar = new Uint8Array(gunzipSync(bytes));
      } catch (e) {
        throw new SitefileError('E_STORE', `${origin}: layer is not valid gzip`, undefined, { cause: e });
      }
    }
    if (sha256(tar) !== cfg.diffIds[idx]) throw new SitefileError('E_STORE', `${origin}: layer content does not match the config diff_id`);
    const all = await extractArchive(tar, origin, { maxEntries: 1_000_000, maxTotalBytes: 8 * 2 ** 30, maxRatio: Number.MAX_SAFE_INTEGER });
    files = files.concat(all.subtree(normalizeVirtual(root).path).entries());
  }
  // Site layers hold disjoint paths; were one repeated, the upper layer wins, as in a container.
  return Tree.empty.withFiles(files, 'overwrite');
}

/**
 * Label values for an image built from `contextDir`: the title (directory name),
 * extra `--label`s, and, only with `--git-labels`, source/revision from a git
 * checkout. Git labels are opt-in because they make the image ID change with
 * every commit even when the files don't, and because finding the checkout
 * reads outside the build context.
 */
export async function imageMeta(
  contextDir: string,
  opts: { readonly git?: boolean; readonly labels?: Readonly<Record<string, string>> } = {},
): Promise<Pick<OciOptions, 'title' | 'source' | 'revision' | 'labels'>> {
  const info = opts.git ? await gitInfo(contextDir) : {};
  return { title: path.basename(path.resolve(contextDir)), ...info, ...(opts.labels ? { labels: opts.labels } : {}) };
}

const LABEL_KEY = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,254}$/;

/** Parse `--label key=value` flags. */
export function parseLabels(flags: readonly string[]): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const f of flags) {
    const eq = f.indexOf('=');
    const key = eq === -1 ? f : f.slice(0, eq);
    if (eq === -1 || !LABEL_KEY.test(key)) {
      throw new SitefileError('E_USAGE', `--label expects key=value with a key like org.example.team, got '${f}'`);
    }
    out[key] = f.slice(eq + 1);
  }
  return out;
}

/** Best-effort `org.opencontainers.image.{source,revision}` from a git checkout (never runs git; credentials in URLs are dropped). */
export async function gitInfo(contextDir: string): Promise<{ source?: string; revision?: string }> {
  const out: { source?: string; revision?: string } = {};
  let dir = path.resolve(contextDir);
  let gitDir: string | undefined;
  for (let i = 0; i < 8; i++) {
    const g = path.join(dir, '.git');
    if (await readFile(path.join(g, 'HEAD'), 'utf8').then(() => true, () => false)) {
      gitDir = g;
      break;
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  if (!gitDir) return out;
  try {
    const head = (await readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim();
    let rev = head;
    const m = /^ref: (refs\/[\w./-]+)$/.exec(head);
    if (m) {
      rev = await readFile(path.join(gitDir, m[1] as string), 'utf8').then(
        (t) => t.trim(),
        async () => {
          const packed = await readFile(path.join(gitDir as string, 'packed-refs'), 'utf8').catch(() => '');
          return packed.split('\n').find((l) => l.endsWith(` ${m[1]}`))?.split(' ')[0] ?? '';
        },
      );
    }
    if (/^[0-9a-f]{40,64}$/.test(rev)) out.revision = rev;
  } catch {
    /* unknown */
  }
  try {
    const cfg = await readFile(path.join(gitDir, 'config'), 'utf8');
    const url = /\[remote "origin"\][^[]*?\burl\s*=\s*(\S+)/.exec(cfg)?.[1];
    if (url) {
      const u = /^[a-z+]+:\/\//.test(url) ? new URL(url) : undefined;
      if (u) {
        u.username = '';
        u.password = '';
        u.search = '';
        u.hash = '';
        out.source = u.toString();
      } else if (/^[\w.-]+@[\w.-]+:[\w./-]+$/.test(url)) {
        out.source = url; // scp-style: user@host:path (no secret)
      }
    }
  } catch {
    /* unknown */
  }
  return out;
}
