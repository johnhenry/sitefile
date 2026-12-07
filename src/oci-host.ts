// The OCI parts that need the host: reading a site image's files back (gunzip and tar extraction through
// ./resources/archive.ts) and the labels read from the build context's folder and its Git checkout. The rest of the
// OCI writer (./oci.ts) imports no `node:` module, so the build core (./build-core.ts) builds images in a browser.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { sha256 } from './digest.js';
import { SitefileError } from './errors.js';
import { ANN, MEDIA, siteLayerIndices, type OciOptions, type ParsedConfig, type ParsedManifest } from './oci.js';
import { normalizeVirtual } from './paths.js';
import { extractArchive } from './resources/archive.js';
import { Tree, type FileNode } from './tree.js';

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
