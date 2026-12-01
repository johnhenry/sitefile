import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { sha256 } from '../src/digest.js';
import { isSitefileError } from '../src/errors.js';
import { ANN, buildOciImage, buildOciIndex, layoutTreeIndex, MEDIA, parseConfig, parseIndex, parseManifest, parsePlatforms } from '../src/oci.js';
import { extractArchive } from '../src/resources/archive.js';
import { loadArchiveTree } from '../src/servers.js';
import { Store } from '../src/store.js';
import { makeSite, runCli, tmpDir } from './helpers/cli.js';
import { startMockRegistry, type MockRegistry } from './helpers/mock-registry.js';
import { makeFile, Tree } from '../src/tree.js';

const dec = new TextDecoder();
const enc = new TextEncoder();
const BOTH = 'linux/amd64,linux/arm64';

function site(): Tree {
  return Tree.fromFiles([
    ['/index.html', makeFile(enc.encode('<h1>hello</h1>'), 't')],
    ['/about/index.html', makeFile(enc.encode('<h1>about</h1>'), 't')],
    ['/style.css', makeFile(enc.encode('body{margin:0}'), 't')],
  ]);
}

async function withRegistry<T>(fn: (r: MockRegistry) => Promise<T>): Promise<T> {
  const r = await startMockRegistry({});
  try {
    return await fn(r);
  } finally {
    await r.close();
  }
}

/** A multi-arch base: one tag, an index over an amd64 and an arm64 image with different layers. */
function seedMultiBase(reg: MockRegistry, tag = '1') {
  const config = { Cmd: ['nginx'], Env: ['PATH=/bin'], WorkingDir: '/srv' };
  const amd = reg.seedImage('lib/base', `${tag}-amd64`, { layers: [{ '/lib/libc.so': 'amd64 libc' }], config, arch: 'amd64' });
  const arm = reg.seedImage('lib/base', `${tag}-arm64`, { layers: [{ '/lib/libc.so': 'arm64 libc' }], config, arch: 'arm64' });
  const index = reg.seedIndex('lib/base', tag, [
    { arch: 'amd64', image: amd },
    { arch: 'arm64', image: arm },
  ]);
  return { amd, arm, index };
}

// ---------------------------------------------------------------- the platform list

test('parsePlatforms: a list is validated, deduplicated and sorted; no list is no platform', () => {
  assert.deepEqual(parsePlatforms(undefined), []);
  assert.deepEqual(parsePlatforms('linux/arm64'), ['linux/arm64']);
  assert.deepEqual(parsePlatforms('linux/arm64,linux/amd64,linux/arm64'), ['linux/amd64', 'linux/arm64']);
  assert.deepEqual(parsePlatforms('linux/arm64,windows/amd64'), ['linux/arm64', 'windows/amd64']);
  for (const bad of ['', 'linux', 'linux/amd64,', ',linux/amd64', 'linux/amd64, linux/arm64', 'Linux/AMD64', 'linux/arm/v7']) {
    assert.throws(() => parsePlatforms(bad), (e) => isSitefileError(e) && e.code === 'E_USAGE' && /platform must be os\/arch/.test(e.message), `'${bad}'`);
  }
});

test('one platform, or the same one twice, is the image it always was (same bytes, same ID)', async () => {
  const plain = buildOciImage(site());
  assert.equal(buildOciImage(site(), { platform: 'linux/amd64' }).manifestDigest, plain.manifestDigest);
  const home = await tmpDir();
  const store = await Store.open(home);
  for (const platform of [undefined, 'linux/amd64', 'linux/amd64,linux/amd64']) {
    const { id } = await store.addImage(site(), { platform });
    assert.equal(id, plain.manifestDigest, String(platform));
    assert.deepEqual((await store.details(id)).platforms, ['linux/amd64']);
  }
  assert.throws(() => buildOciIndex(site(), { platform: 'linux/amd64' }), /internal/);
});

// ---------------------------------------------------------------- the index

test('the index is an OCI image index with a manifest per platform and one shared site layer', () => {
  const idx = buildOciIndex(site(), { platform: BOTH, title: 'blog' });
  const j = JSON.parse(dec.decode(idx.indexBytes)) as {
    schemaVersion: number;
    mediaType: string;
    manifests: Array<{ mediaType: string; digest: string; size: number; platform: { os: string; architecture: string } }>;
    annotations: Record<string, string>;
  };
  // image-spec: schemaVersion 2, mediaType, manifests of descriptors with a platform (os and architecture are required)
  assert.equal(j.schemaVersion, 2);
  assert.equal(j.mediaType, 'application/vnd.oci.image.index.v1+json');
  assert.deepEqual(j.manifests.map((m) => `${m.platform.os}/${m.platform.architecture}`), ['linux/amd64', 'linux/arm64']);
  assert.equal(idx.indexDigest, sha256(idx.indexBytes));
  assert.equal(j.annotations[ANN.files], '3');
  assert.equal(j.annotations[ANN.title], 'blog');
  const [amd, arm] = idx.images.map((i) => i.image);
  for (const [k, m] of j.manifests.entries()) {
    const img = idx.images[k]!.image;
    assert.equal(m.mediaType, MEDIA.manifest);
    assert.equal(m.digest, img.manifestDigest);
    assert.equal(m.size, img.manifestBytes.byteLength);
    assert.match(m.digest, /^sha256:[0-9a-f]{64}$/);
  }
  // the manifests differ (the config names the architecture) and share the site layer blob
  assert.notEqual(amd!.manifestDigest, arm!.manifestDigest);
  assert.equal(parseConfig(amd!.configBytes).architecture, 'amd64');
  assert.equal(parseConfig(arm!.configBytes).architecture, 'arm64');
  assert.equal(amd!.layerDigest, arm!.layerDigest);
  assert.deepEqual(parseManifest(amd!.manifestBytes).layers, parseManifest(arm!.manifestBytes).layers);
  assert.deepEqual(parseConfig(amd!.configBytes).diffIds, parseConfig(arm!.configBytes).diffIds);
  // each platform's image is exactly the single-platform image of that platform
  assert.equal(amd!.manifestDigest, buildOciImage(site(), { platform: 'linux/amd64', title: 'blog' }).manifestDigest);
  assert.equal(arm!.manifestDigest, buildOciImage(site(), { platform: 'linux/arm64', title: 'blog' }).manifestDigest);
  assert.deepEqual(parseIndex(idx.indexBytes).manifests.map((m) => m.platform), ['linux/amd64', 'linux/arm64']);
});

test('the index bytes do not depend on the order the platforms were given, and are reproducible', () => {
  const a = buildOciIndex(site(), { platform: 'linux/amd64,linux/arm64' });
  const b = buildOciIndex(site(), { platform: 'linux/arm64,linux/amd64,linux/arm64' });
  assert.deepEqual(a.indexBytes, b.indexBytes);
  assert.deepEqual(buildOciIndex(site(), { platform: BOTH }).indexBytes, a.indexBytes);
  assert.notEqual(buildOciIndex(site(), { platform: 'linux/amd64,linux/riscv64' }).indexDigest, a.indexDigest);
});

test('the layout holds the index, every platform manifest and config, and each layer once', () => {
  const idx = buildOciIndex(site(), { platform: BOTH, layers: 3 });
  const tree = layoutTreeIndex(idx, 'blog:1');
  const blobs = tree.entries().filter(([p]) => p.startsWith('/blobs/'));
  assert.equal(blobs.length, 1 + 2 + 2 + 3); // index, 2 manifests, 2 configs, 3 shared site layers
  const top = JSON.parse(dec.decode(tree.get('/index.json')!.bytes)) as { manifests: Array<{ mediaType: string; digest: string; size: number; annotations: Record<string, string> }> };
  assert.equal(top.manifests.length, 1);
  assert.equal(top.manifests[0]!.mediaType, MEDIA.index);
  assert.equal(top.manifests[0]!.digest, idx.indexDigest);
  assert.equal(top.manifests[0]!.size, idx.indexBytes.byteLength);
  assert.equal(top.manifests[0]!.annotations['org.opencontainers.image.ref.name'], '1');
  for (const [p, n] of blobs) assert.equal(`sha256:${p.slice('/blobs/sha256/'.length)}`, sha256(n.bytes));
});

test('an image built with --oci-compression none and --oci-layers keeps both across platforms', () => {
  const idx = buildOciIndex(site(), { platform: BOTH, layers: 2, compression: 'none' });
  for (const { image } of idx.images) {
    const m = parseManifest(image.manifestBytes);
    assert.deepEqual(m.layers.map((l) => l.mediaType), [MEDIA.layerTar, MEDIA.layerTar]);
  }
});

// ---------------------------------------------------------------- the store

test('the store keeps a multi-platform image as one image whose ID is the index digest', async () => {
  const home = await tmpDir();
  const store = await Store.open(home);
  const idx = buildOciIndex(site(), { platform: BOTH });
  const { id, created } = await store.addImage(site(), { platform: BOTH });
  assert.equal(id, idx.indexDigest);
  assert.equal(created, true);
  assert.equal((await store.addImage(site(), { platform: 'linux/arm64,linux/amd64' })).created, false, 'the same image again');
  await store.tag(id, { name: 'blog', tag: '1', registry: undefined, digest: undefined });
  const list = await store.list();
  assert.equal(list.length, 1, 'one row, not one per platform');
  assert.deepEqual(list[0]!.platforms, ['linux/amd64', 'linux/arm64']);
  assert.equal(list[0]!.files, 3);
  const d = await store.details(id);
  assert.equal(d.id, id);
  assert.deepEqual(d.tags, ['blog:1']);
  assert.equal((await store.loadTree(id)).digest(), site().digest());
  assert.equal(await store.resolve('blog:1'), id);
  // index.json names the index with its media type
  const stored = JSON.parse(await fs.readFile(path.join(home, 'index.json'), 'utf8')) as { manifests: Array<{ mediaType: string; digest: string }> };
  assert.deepEqual(stored.manifests.map((m) => [m.mediaType, m.digest]), [[MEDIA.index, id]]);
  // the site layer is stored once
  const blobs = await fs.readdir(path.join(home, 'blobs', 'sha256'));
  assert.equal(blobs.length, 1 + 2 + 2 + 1);
});

test('rmi and prune remove every platform of an index image, and the size limit sees its blobs', async () => {
  const home = await tmpDir();
  const store = await Store.open(home);
  const keep = await store.addImage(site(), {});
  const { id } = await store.addImage(site(), { platform: BOTH });
  await store.tag(id, { name: 'blog', tag: '1', registry: undefined, digest: undefined });
  const view = await store.gcView();
  const onDisk = await fs.readdir(path.join(home, 'blobs', 'sha256'));
  // the single-platform image is the index's amd64 manifest: every one of its blobs is shared
  assert.equal(onDisk.length, 1 + 2 + 2 + 1);
  const mine = new Set([...view.live]);
  assert.equal(mine.size, 1 + 2 + 2 + 1, 'a tagged index image keeps its index, manifests, configs and site layer live');
  assert.ok(mine.has(id.slice(7)));
  const r = await runCli(home, ['rmi', 'blog:1']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`Deleted: ${id}`));
  const view2 = await store.gcView();
  assert.ok(view2.untagged.some((u) => u.id === keep.id));
  assert.ok(!view2.untagged.some((u) => u.id === id));
  const p = await runCli(home, ['image', 'prune']);
  assert.equal(p.code, 0, p.stderr);
  // the untagged single-platform image and the removed index image are both reclaimed
  assert.equal((await fs.readdir(path.join(home, 'blobs', 'sha256'))).length, 0, 'untagged images and their blobs go');
});

test('prune keeps all blobs of a tagged multi-platform image', async () => {
  const home = await tmpDir();
  const store = await Store.open(home);
  const { id } = await store.addImage(site(), { platform: BOTH });
  await store.tag(id, { name: 'blog', tag: '1', registry: undefined, digest: undefined });
  const before = (await fs.readdir(path.join(home, 'blobs', 'sha256'))).sort();
  const p = await runCli(home, ['image', 'prune']);
  assert.equal(p.code, 0, p.stderr);
  assert.deepEqual((await fs.readdir(path.join(home, 'blobs', 'sha256'))).sort(), before);
  assert.equal((await store.loadTree(id)).digest(), site().digest());
});

test('a corrupt index in the store is E_STORE, not a crash', async () => {
  const home = await tmpDir();
  const store = await Store.open(home);
  const { id } = await store.addImage(site(), { platform: BOTH });
  const file = path.join(home, 'blobs', 'sha256', id.slice(7));
  // an index that lists nothing, written under the right digest of its own bytes and entry in index.json
  const empty = enc.encode('{"manifests":[],"mediaType":"application/vnd.oci.image.index.v1+json","schemaVersion":2}');
  const fakeId = sha256(empty);
  await fs.writeFile(path.join(home, 'blobs', 'sha256', fakeId.slice(7)), empty);
  const entries = JSON.parse(await fs.readFile(path.join(home, 'index.json'), 'utf8')) as { manifests: unknown[] };
  entries.manifests.push({ mediaType: MEDIA.index, digest: fakeId, size: empty.byteLength });
  await fs.writeFile(path.join(home, 'index.json'), JSON.stringify(entries));
  await assert.rejects(store.details(fakeId), (e) => isSitefileError(e) && e.code === 'E_STORE' && /corrupt/.test(e.message));
  // a platform manifest changed on disk is caught by its digest
  const child = parseIndex(await fs.readFile(file)).manifests[1]!;
  await fs.writeFile(path.join(home, 'blobs', 'sha256', child.digest.slice(7)), 'tampered');
  const arm = await store.details(id); // the first platform is intact
  assert.deepEqual(arm.platforms, ['linux/amd64', 'linux/arm64']);
  await assert.rejects(store.layoutOf(id), (e) => isSitefileError(e) && e.code === 'E_STORE' && /corrupt/.test(e.message));
});

// ---------------------------------------------------------------- the CLI

test('build --platform a,b -t stores one image; images and inspect list the platforms', async () => {
  const home = await tmpDir();
  const ctx = await makeSite();
  const b = await runCli(home, ['build', ctx, '-t', 'blog:1', '--platform', BOTH]);
  assert.equal(b.code, 0, b.stderr);
  const store = await Store.open(home);
  const id = await store.resolve('blog:1');
  assert.equal((await store.details(id)).platforms.length, 2);

  const ls = await runCli(home, ['images']);
  assert.match(ls.stdout, /PLATFORMS/);
  assert.match(ls.stdout, /linux\/amd64,linux\/arm64/);
  assert.equal(ls.stdout.trim().split('\n').length, 2, 'a header and one row');
  const lsj = JSON.parse((await runCli(home, ['images', '--json'])).stdout) as Array<{ platforms?: string[]; id: string }>;
  assert.deepEqual(lsj.map((r) => [r.id, r.platforms]), [[id, ['linux/amd64', 'linux/arm64']]]);

  const ins = await runCli(home, ['image', 'inspect', 'blog:1']);
  assert.equal(ins.code, 0, ins.stderr);
  assert.match(ins.stdout, /^ID: +sha256:/m);
  assert.match(ins.stdout, /Platforms: +linux\/amd64, linux\/arm64/);
  const insj = JSON.parse((await runCli(home, ['image', 'inspect', 'blog:1', '--json'])).stdout) as { platforms: string[]; files: unknown[] };
  assert.deepEqual(insj.platforms, ['linux/amd64', 'linux/arm64']);
  assert.equal(insj.files.length, 3);

  // an image without a list lists no PLATFORMS column and no `platforms` key
  const home2 = await tmpDir();
  assert.equal((await runCli(home2, ['build', ctx, '-t', 'blog:1'])).code, 0);
  assert.doesNotMatch((await runCli(home2, ['images'])).stdout, /PLATFORMS/);
  assert.doesNotMatch((await runCli(home2, ['images', '--json'])).stdout, /platforms/);
  assert.doesNotMatch((await runCli(home2, ['image', 'inspect', 'blog:1', '--json'])).stdout, /"platforms"/);

  // a bad list is a usage error before anything is built
  const bad = await runCli(home2, ['build', ctx, '-t', 'x:1', '--platform', 'linux/amd64,']);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /platform must be os\/arch/);
});

test('a build with one platform or none gives the same image ID as before', async () => {
  const ctx = await makeSite();
  const ids: string[] = [];
  for (const args of [[], ['--platform', 'linux/amd64'], ['--platform', 'linux/amd64,linux/amd64']]) {
    const home = await tmpDir();
    assert.equal((await runCli(home, ['build', ctx, '-t', 'blog:1', ...args])).code, 0);
    ids.push(await (await Store.open(home)).resolve('blog:1'));
  }
  assert.equal(new Set(ids).size, 1);
  assert.notEqual(ids[0], buildOciIndex(site(), { platform: BOTH }).indexDigest);
});

test('build -o writes an OCI archive of the index; save writes the stored image as is; both serve', async () => {
  const home = await tmpDir();
  const ctx = await makeSite();
  const out = path.join(await tmpDir(), 'site.oci.tar');
  const b = await runCli(home, ['build', ctx, '-o', out, '-t', 'blog:1', '--platform', BOTH]);
  assert.equal(b.code, 0, b.stderr);
  const id = await (await Store.open(home)).resolve('blog:1');
  assert.match(b.stdout, new RegExp(`oci image ${id}`));
  const files = await extractArchive(new Uint8Array(await fs.readFile(out)), 'x');
  const top = JSON.parse(dec.decode(files.get('/index.json')!.bytes)) as { manifests: Array<{ mediaType: string; digest: string }> };
  assert.deepEqual(top.manifests.map((m) => [m.mediaType, m.digest]), [[MEDIA.index, id]]);
  const index = parseIndex(files.get(`/blobs/sha256/${id.slice(7)}`)!.bytes);
  assert.equal(index.manifests.length, 2);
  for (const m of index.manifests) {
    const mf = parseManifest(files.get(`/blobs/sha256/${m.digest.slice(7)}`)!.bytes);
    for (const d of [mf.config, ...mf.layers]) assert.equal(sha256(files.get(`/blobs/sha256/${d.digest.slice(7)}`)!.bytes), d.digest, 'self-contained');
  }
  // serve and FROM image read the first platform's manifest
  assert.equal((await loadArchiveTree(out)).get('/index.html') !== undefined, true);

  const saved = path.join(await tmpDir(), 'saved.oci.tar');
  const s = await runCli(home, ['save', 'blog:1', '-o', saved, '--format', 'oci']);
  assert.equal(s.code, 0, s.stderr);
  assert.deepEqual(new Uint8Array(await fs.readFile(saved)), new Uint8Array(await fs.readFile(out)), 'save writes the bytes build wrote');
  const dir = path.join(await tmpDir(), 'files');
  assert.equal((await runCli(home, ['save', 'blog:1', '-o', dir])).code, 0);
  assert.equal(await fs.readFile(path.join(dir, 'about', 'index.html'), 'utf8'), '<h1>About</h1>');
});

test('a hostile OCI archive whose index lists a missing or wrong platform manifest is refused', async () => {
  const idx = buildOciIndex(site(), { platform: BOTH });
  const dir = await tmpDir();
  // missing: leave the first platform's manifest out of the layout
  const full = layoutTreeIndex(idx);
  const missing = Tree.fromFiles(full.entries().filter(([p]) => p !== `/blobs/sha256/${idx.images[0]!.image.manifestDigest.slice(7)}`).map(([p, n]) => [p, n] as const));
  const f1 = path.join(dir, 'missing.tar');
  await fs.writeFile(f1, (await import('../src/archive-writers.js')).writeTar(missing, { epoch: 0 }));
  await assert.rejects(loadArchiveTree(f1), (e) => isSitefileError(e) && e.code === 'E_ARCHIVE' && /no blob/.test(e.message));
  // wrong bytes under the right name
  const swapped = Tree.fromFiles(full.entries().map(([p, n]) => [p, p === `/blobs/sha256/${idx.images[0]!.image.manifestDigest.slice(7)}` ? makeFile(enc.encode('{}'), 'x') : n] as const));
  const f2 = path.join(dir, 'swapped.tar');
  await fs.writeFile(f2, (await import('../src/archive-writers.js')).writeTar(swapped, { epoch: 0 }));
  await assert.rejects(loadArchiveTree(f2), (e) => isSitefileError(e) && e.code === 'E_ARCHIVE' && /does not match its digest/.test(e.message));
  // an index that lists no platform
  const empty = enc.encode('{"manifests":[],"mediaType":"application/vnd.oci.image.index.v1+json","schemaVersion":2}');
  const emptyId = sha256(empty);
  const lone = Tree.fromFiles([
    ['/oci-layout', makeFile(enc.encode('{"imageLayoutVersion":"1.0.0"}'), 'x')],
    ['/index.json', makeFile(enc.encode(JSON.stringify({ schemaVersion: 2, manifests: [{ mediaType: MEDIA.index, digest: emptyId, size: empty.byteLength }] })), 'x')],
    [`/blobs/sha256/${emptyId.slice(7)}`, makeFile(empty, 'x')],
  ]);
  const f3 = path.join(dir, 'empty.tar');
  await fs.writeFile(f3, (await import('../src/archive-writers.js')).writeTar(lone, { epoch: 0 }));
  await assert.rejects(loadArchiveTree(f3), (e) => isSitefileError(e) && e.code === 'E_ARCHIVE' && /lists no platform/.test(e.message));
});

// ---------------------------------------------------------------- BASE per platform

test('BASE: each platform builds on that platform\'s base layers; the site layer is shared', async () => {
  await withRegistry(async (reg) => {
    const base = seedMultiBase(reg);
    const home = await tmpDir();
    const ctx = await makeSite({}, `FROM scratch\nCOPY ./public/ /\nEXPORT / AS oci BASE "${reg.host}/lib/base:1" AT /srv/www\n`);
    const b = await runCli(home, ['build', ctx, '-t', 'web:1', '--platform', BOTH]);
    assert.equal(b.code, 0, b.stderr);
    const store = await Store.open(home);
    const id = await store.resolve('web:1');
    const idx = parseIndex(await store.readBlob(id));
    assert.deepEqual(idx.manifests.map((m) => m.platform), ['linux/amd64', 'linux/arm64']);
    const [amd, arm] = await Promise.all(idx.manifests.map(async (m) => parseManifest(await store.readBlob(m.digest, m.size))));
    assert.equal(amd!.layers.length, 2);
    assert.equal(arm!.layers.length, 2);
    assert.equal(amd!.layers[0]!.digest, base.amd.layerDigests[0], 'the amd64 manifest uses the amd64 base layer');
    assert.equal(arm!.layers[0]!.digest, base.arm.layerDigests[0], 'the arm64 manifest uses the arm64 base layer');
    assert.equal(amd!.layers[1]!.digest, arm!.layers[1]!.digest, 'one site layer blob');
    assert.equal(amd!.annotations['org.opencontainers.image.base.digest'], base.amd.manifestDigest);
    assert.equal(arm!.annotations['org.opencontainers.image.base.digest'], base.arm.manifestDigest);
    assert.equal(parseConfig(await store.readBlob(amd!.config.digest)).architecture, 'amd64');
    assert.equal(parseConfig(await store.readBlob(arm!.config.digest)).architecture, 'arm64');
    assert.equal((await store.loadTree(id)).get('/index.html') !== undefined, true);
    // the lockfile pins the base's index (one entry, platform independent)
    const lock = await fs.readFile(path.join(ctx, 'Sitefile.lock'), 'utf8');
    assert.ok(lock.includes(base.index.digest), 'Sitefile.lock records the base index digest');

    // an archive carries both platforms' base layers
    const out = path.join(await tmpDir(), 'web.oci.tar');
    assert.equal((await runCli(home, ['build', ctx, '-o', out, '--platform', BOTH, '--frozen-lockfile'])).code, 0);
    const files = await extractArchive(new Uint8Array(await fs.readFile(out)), 'x');
    for (const d of [...base.amd.layerDigests, ...base.arm.layerDigests]) assert.ok(files.get(`/blobs/sha256/${d.slice(7)}`), `base layer ${d} is in the archive`);
  });
});

test('BASE of one platform only: another platform in the list is refused', async () => {
  await withRegistry(async (reg) => {
    reg.seedImage('lib/base', '1', { layers: [{ '/a': 'a' }], arch: 'amd64' });
    const home = await tmpDir();
    const ctx = await makeSite({}, `FROM scratch\nCOPY ./public/ /\nEXPORT / AS oci BASE "${reg.host}/lib/base:1" AT /srv/www\n`);
    const b = await runCli(home, ['build', ctx, '-t', 'web:1', '--platform', BOTH, '--no-lockfile']);
    assert.equal(b.code, 1);
    assert.match(b.stderr, /E_REGISTRY/);
    assert.match(b.stderr, /linux\/amd64, not linux\/arm64/);
    assert.deepEqual((await (await Store.open(home)).list()).filter((i) => i.files > 0), [], 'no site image is stored');
  });
});

// ---------------------------------------------------------------- push and pull

test('push sends the index, each platform manifest and the shared layer once; pull --platform narrows', async () => {
  await withRegistry(async (reg) => {
    const home = await tmpDir();
    const ctx = await makeSite();
    const remote = `${reg.host}/team/blog:1`;
    assert.equal((await runCli(home, ['build', ctx, '-t', remote, '--platform', BOTH])).code, 0);
    const store = await Store.open(home);
    const id = await store.resolve(remote);
    const idx = parseIndex(await store.readBlob(id));
    const push = await runCli(home, ['push', remote]);
    assert.equal(push.code, 0, push.stderr);
    assert.match(push.stdout, new RegExp(`digest: ${id}`));

    // the tag holds the index bytes; each platform manifest is there by digest
    assert.equal(sha256(reg.manifests.get('team/blog:1')!), id, 'the tag resolves to the index, whose digest is the image ID');
    assert.equal(JSON.parse(reg.manifests.get('team/blog:1')!.toString('utf8')).mediaType, MEDIA.index);
    for (const m of idx.manifests) assert.ok(reg.manifests.get(`team/blog@${m.digest}`), `${m.platform} manifest is in the registry`);
    // blobs: the shared layer once, and a config for each platform
    assert.equal(reg.blobs.size, 3);
    assert.equal(reg.requests.filter((r) => r.method === 'PUT' && /\/manifests\//.test(r.url)).length, 3);

    // pushing again sends only the manifests again
    const before = reg.requests.filter((r) => r.method === 'POST').length;
    assert.equal((await runCli(home, ['push', remote])).code, 0);
    assert.equal(reg.requests.filter((r) => r.method === 'POST').length, before, 'no blob is uploaded twice');

    // pull gets the default platform; --platform picks the other. Both read the same files.
    const home2 = await tmpDir();
    assert.equal((await runCli(home2, ['pull', remote])).code, 0);
    const s2 = await Store.open(home2);
    const amd = await s2.resolve(remote);
    assert.equal(amd, idx.manifests[0]!.digest, 'the amd64 manifest is the image');
    assert.deepEqual((await s2.details(amd)).platforms, ['linux/amd64']);
    assert.equal((await runCli(home2, ['pull', '--platform', 'linux/arm64', remote])).code, 0);
    assert.equal(await s2.resolve(remote), idx.manifests[1]!.digest);
    assert.equal((await s2.loadTree(idx.manifests[1]!.digest)).digest(), (await s2.loadTree(amd)).digest());
    const none = await runCli(home2, ['pull', '--platform', 'linux/riscv64', remote]);
    assert.equal(none.code, 1);
    assert.match(none.stderr, /no linux\/riscv64 variant \(available: linux\/amd64, linux\/arm64\)/);

    // by the index digest, a pull still narrows
    const home3 = await tmpDir();
    assert.equal((await runCli(home3, ['pull', `${reg.host}/team/blog@${id}`, '--platform', 'linux/arm64'])).code, 0);
    assert.ok(await (await Store.open(home3)).hasImage(idx.manifests[1]!.digest));
  });
});

test('push with BASE on the same registry mounts each platform\'s base layers', async () => {
  await withRegistry(async (reg) => {
    const base = seedMultiBase(reg);
    const home = await tmpDir();
    const ctx = await makeSite({}, `FROM scratch\nCOPY ./public/ /\nEXPORT / AS oci BASE "${reg.host}/lib/base:1" AT /srv/www\n`);
    const remote = `${reg.host}/team/web:1`;
    assert.equal((await runCli(home, ['build', ctx, '-t', remote, '--platform', BOTH])).code, 0);
    const push = await runCli(home, ['push', remote]);
    assert.equal(push.code, 0, push.stderr);
    for (const d of [...base.amd.layerDigests, ...base.arm.layerDigests]) assert.match(push.stdout + push.stderr, new RegExp(`${d.slice(7, 19)}: mounted from lib/base`));
    const home2 = await tmpDir();
    assert.equal((await runCli(home2, ['pull', '--platform', 'linux/arm64', remote])).code, 0);
    const s2 = await Store.open(home2);
    const armId = await s2.resolve(remote);
    assert.equal((await s2.details(armId)).manifest.layers[0]!.digest, base.arm.layerDigests[0]);
  });
});

// ---------------------------------------------------------------- attestations

test('--provenance and --sbom on a multi-platform image attach to the index, and are pushed with it', async () => {
  await withRegistry(async (reg) => {
    const home = await tmpDir();
    const ctx = await makeSite();
    const remote = `${reg.host}/team/blog:1`;
    const b = await runCli(home, ['build', ctx, '-t', remote, '--platform', BOTH, '--provenance', '--sbom']);
    assert.equal(b.code, 0, b.stderr);
    const store = await Store.open(home);
    const id = await store.resolve(remote);
    const refs = await store.referrers(id);
    assert.equal(refs.length, 2);
    for (const r of refs) {
      const m = JSON.parse(dec.decode(r.blobs.find(([d]) => d === r.descriptor.digest)![1])) as { subject: { mediaType: string; digest: string; size: number } };
      assert.deepEqual(m.subject, { mediaType: MEDIA.index, digest: id, size: (await store.readBlob(id)).byteLength });
    }
    const statements = refs.map((r) => dec.decode(r.blobs[2]![1])).join('');
    assert.match(statements, /linux\/amd64,linux\/arm64/, 'the provenance records the platforms');
    const push = await runCli(home, ['push', remote]);
    assert.equal(push.code, 0, push.stderr);
    assert.match(push.stdout, /attestations: 2|2 attestations/);
  });
});

test('save --format oci round-trips the attestations of an index image', async () => {
  const home = await tmpDir();
  const ctx = await makeSite();
  assert.equal((await runCli(home, ['build', ctx, '-t', 'blog:1', '--platform', BOTH, '--sbom'])).code, 0);
  const out = path.join(await tmpDir(), 'blog.oci.tar');
  assert.equal((await runCli(home, ['save', 'blog:1', '-o', out, '--format', 'oci'])).code, 0);
  const files = await extractArchive(new Uint8Array(await fs.readFile(out)), 'x');
  const top = JSON.parse(dec.decode(files.get('/index.json')!.bytes)) as { manifests: Array<{ mediaType: string; artifactType?: string }> };
  assert.equal(top.manifests.length, 2);
  assert.equal(top.manifests[0]!.mediaType, MEDIA.index);
  assert.equal(top.manifests[1]!.artifactType, 'application/vnd.in-toto+json');
});
