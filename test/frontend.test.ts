import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { repoRoot, runCli, tmpDir } from './helpers/cli.js';

/**
 * The BuildKit frontend (frontend/, docs/DOCKER.md section 6) against a real Docker engine with buildx.
 *
 * `before` builds the frontend image from this checkout (frontend/Dockerfile compiles the Rust binary and the Go
 * gateway client inside Docker, for this machine's architecture) and pushes it to a throwaway registry:2 container
 * that only a throwaway buildx builder can reach: nothing is published on the host, and no builder, network or
 * image that was already there is touched. `after` removes all of it. Every object is named
 * `<prefix>-frontend…`; the prefix is `sitefile-test` unless $SITEFILE_TEST_ENGINE_PREFIX says otherwise.
 *
 * The tests skip with a reason when Docker or buildx is not there, like the other `engine:` tests.
 */
function run(cmd: string, args: string[], timeout = 1_800_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 256 << 20 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr });
    });
  });
}

async function detect(): Promise<string | false> {
  if (process.env.SITEFILE_NO_ENGINE_TESTS) return 'engine tests are turned off (SITEFILE_NO_ENGINE_TESTS)';
  const d = await run('docker', ['version', '--format', '{{.Server.Version}}'], 15_000);
  if (d.code !== 0 || d.stdout.trim() === '') return 'no Docker engine reachable (docker version failed)';
  const b = await run('docker', ['buildx', 'version'], 15_000);
  if (b.code !== 0) return 'Docker has no buildx (docker buildx version failed)';
  // Podman installed as `docker` answers `docker version` and `docker buildx version` (it prints "buildah …"), but
  // its buildx is only an alias of `podman build`: it has no builders (`buildx create`, `ls`, `rm`), no
  // docker-container driver and no BuildKit frontends, which is everything these tests are about.
  const what = notDockerBuildx(b.stdout);
  if (what) return what;
  const ls = await run('docker', ['buildx', 'ls'], 15_000);
  if (ls.code !== 0) return `this docker's buildx cannot list builders (docker buildx ls failed: ${lastLine(ls.stderr)}); these tests need Docker's buildx plugin`;
  return false;
}

const lastLine = (text: string): string => text.trim().split('\n').filter(Boolean).pop() ?? '';

/** Why the output of `docker buildx version` is not Docker's buildx plugin (which prints `github.com/docker/buildx v0.x …`), or false. */
function notDockerBuildx(versionOutput: string): string | false {
  const line = versionOutput.trim().split('\n')[0] ?? '';
  if (/^buildah\b/i.test(line)) return `\`docker\` is Podman here (docker buildx version prints "${line}"): these tests need Docker's buildx plugin and BuildKit, which Podman does not provide`;
  return false;
}

const skip = await detect();
const prefix = process.env.SITEFILE_TEST_ENGINE_PREFIX || 'sitefile-test';
const network = `${prefix}-frontend-net`;
const registry = `${prefix}-frontend-registry`;
const builder = `${prefix}-frontend`;
const frontend = `${registry}:5000/sitefile-frontend:test`;
const hello = path.join(repoRoot, 'examples', 'hello');
let registryIp = '';

async function cleanup(): Promise<void> {
  await run('docker', ['buildx', 'rm', '-f', builder]);
  // -v: the registry image declares a volume, which would otherwise be left behind.
  await run('docker', ['rm', '-f', '-v', registry]);
  await run('docker', ['network', 'rm', network]);
}

before(async () => {
  if (skip) return;
  await cleanup();
  const ok = async (args: string[]): Promise<string> => {
    const r = await run('docker', args);
    assert.equal(r.code, 0, `docker ${args.join(' ')}\n${r.stderr.slice(-4000)}`);
    return r.stdout;
  };
  await ok(['network', 'create', network]);
  await ok(['run', '-d', '--name', registry, '--network', network, 'docker.io/library/registry:2']);
  registryIp = (await ok(['inspect', registry, '--format', `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`])).trim();
  const config = path.join(await tmpDir(), 'buildkitd.toml');
  await fs.writeFile(config, `[registry."${registry}:5000"]\n  http = true\n`);
  await ok(['buildx', 'create', '--name', builder, '--driver', 'docker-container', '--driver-opt', `network=${network}`, '--buildkitd-config', config, '--bootstrap']);
  // The compiler settings only make this build faster (frontend/Dockerfile); they never change what sitefile writes.
  await ok([
    'buildx', 'build', '--builder', builder, '-f', path.join(repoRoot, 'frontend', 'Dockerfile'),
    '--build-arg', 'CARGO_PROFILE_RELEASE_LTO=off', '--build-arg', 'CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16',
    '--provenance=false', '-t', frontend, '--push', repoRoot,
  ]);
}, { timeout: 3_600_000 });

after(async () => {
  if (!skip) await cleanup();
});

/** `docker buildx build` of a recipe through the frontend: named by BUILDKIT_SYNTAX unless the recipe has a `# syntax=` line. */
function build(recipe: string, context: string, args: string[], syntaxLine = false): Promise<{ code: number; stdout: string; stderr: string }> {
  return run('docker', ['buildx', 'build', '--builder', builder, '--provenance=false', '--progress', 'plain', ...(syntaxLine ? [] : ['--build-arg', `BUILDKIT_SYNTAX=${frontend}`]), '-f', recipe, ...args, context]);
}

interface Entry {
  name: string;
  type: string;
  mode: number;
  uid: number;
  gid: number;
  size: number;
  mtime: number;
}

/** The entries of a tar (ustar headers, as both sitefile and BuildKit write them for these files). */
function tarEntries(tar: Buffer): Entry[] {
  const out: Entry[] = [];
  const field = (h: Buffer, at: number, len: number): string => h.subarray(at, at + len).toString('latin1').replace(/\0.*$/, '');
  for (let at = 0; at + 512 <= tar.length; ) {
    const h = tar.subarray(at, at + 512);
    if (h.every((b) => b === 0)) break;
    const size = parseInt(field(h, 124, 12), 8) || 0;
    out.push({
      name: (field(h, 345, 155) ? field(h, 345, 155) + '/' : '') + field(h, 0, 100),
      type: String.fromCharCode(h[156]!),
      mode: parseInt(field(h, 100, 8), 8),
      uid: parseInt(field(h, 108, 8), 8),
      gid: parseInt(field(h, 116, 8), 8),
      size,
      mtime: parseInt(field(h, 136, 12), 8),
    });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

interface Image {
  manifestDigest: string;
  annotations: Record<string, string>;
  config: { architecture: string; os: string; created: string; config: { Labels: Record<string, string>; Entrypoint?: string[] }; history: unknown[]; rootfs: { diff_ids: string[] } };
  layers: { digest: string; entries: Entry[] }[];
}

/** Every image of an OCI layout directory (one, or one per platform of an index). */
async function readLayout(dir: string): Promise<{ index?: { annotations?: Record<string, string> }; images: Image[] }> {
  const blob = (digest: string): Promise<Buffer> => fs.readFile(path.join(dir, 'blobs', 'sha256', digest.slice(7)));
  const json = async (digest: string): Promise<any> => JSON.parse((await blob(digest)).toString('utf8'));
  const top = JSON.parse(await fs.readFile(path.join(dir, 'index.json'), 'utf8'));
  let descriptors: { digest: string }[] = top.manifests;
  let index: { annotations?: Record<string, string> } | undefined;
  const first = await json(descriptors[0]!.digest);
  if (first.manifests) {
    index = first;
    descriptors = first.manifests;
  }
  const images: Image[] = [];
  for (const d of descriptors) {
    const m = await json(d.digest);
    const layers = [];
    for (const l of m.layers as { digest: string; mediaType: string }[]) {
      const raw = await blob(l.digest);
      layers.push({ digest: l.digest, entries: tarEntries(l.mediaType.endsWith('gzip') ? gunzipSync(raw) : raw) });
    }
    images.push({ manifestDigest: d.digest, annotations: m.annotations ?? {}, config: await json(m.config.digest), layers });
  }
  return { index, images };
}

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

const opts = { skip, timeout: 900_000 };

test('Podman answering as `docker` is not taken for Docker with buildx', () => {
  assert.match(String(notDockerBuildx('buildah 1.46.0\n')), /`docker` is Podman here .*"buildah 1\.46\.0".* need Docker's buildx plugin/);
  assert.equal(notDockerBuildx('github.com/docker/buildx v0.21.1 7c2359c6bf3e5a0a6a4db06e77ef77a3fd2c8d32\n'), false);
});

test('engine: docker build of examples/hello through the BuildKit frontend gives the image the CLI gives, file for file', opts, async () => {
  const home = await tmpDir();
  const out = await tmpDir();
  // The CLI's image of the same context (what `sitefile build --format oci` writes, for the same platform).
  const cli = path.join(out, 'cli');
  const c = await runCli(home, ['build', hello, '--format', 'oci', '-o', cli, '--no-lockfile', '--platform', 'linux/amd64']);
  assert.equal(c.code, 0, c.stderr);
  const want = (await readLayout(cli)).images[0]!;

  const dest = path.join(out, 'image');
  const b = await build(path.join(hello, 'Sitefile'), hello, ['--platform', 'linux/amd64', '--build-arg', 'SITEFILE_FRONTEND_NAME=hello', '--output', `type=oci,dest=${dest},tar=false`]);
  assert.equal(b.code, 0, b.stderr);
  assert.match(b.stderr, /Exported 2 files/);
  const got = (await readLayout(dest)).images[0]!;
  // The same files, modes, owners and times, in the same order, under the same root.
  assert.equal(got.layers.length, 1);
  assert.deepEqual(got.layers[0]!.entries, want.layers[0]!.entries);
  assert.deepEqual(got.layers[0]!.entries.map((e) => e.name), ['srv/', 'srv/www/', 'srv/www/index.html', 'srv/www/style.css']);
  // The same annotations and the same config, but for the layer's own digest: BuildKit writes the layer's tar
  // and its gzip itself, and they are not sitefile's bytes (docs/DOCKER.md).
  assert.deepEqual(got.annotations, want.annotations);
  assert.deepEqual(got.annotations, { 'dev.sitefile.files': '2', 'dev.sitefile.size': '310', 'org.opencontainers.image.title': 'hello' });
  assert.deepEqual({ ...got.config, rootfs: undefined }, { ...want.config, rootfs: undefined });
  assert.equal(got.config.config.Labels['dev.sitefile.root'], '/srv/www');
  assert.notEqual(got.layers[0]!.digest, want.layers[0]!.digest);

  // Built again with nothing cached, the image is the same image.
  const again = path.join(out, 'again');
  const b2 = await build(path.join(hello, 'Sitefile'), hello, ['--no-cache', '--platform', 'linux/amd64', '--build-arg', 'SITEFILE_FRONTEND_NAME=hello', '--output', `type=oci,dest=${again},tar=false`]);
  assert.equal(b2.code, 0, b2.stderr);
  assert.equal((await readLayout(again)).images[0]!.manifestDigest, got.manifestDigest);

  // SOURCE_DATE_EPOCH is the time of the files and of the image, as in the CLI.
  const epoch = '1700000000';
  const cliDated = path.join(out, 'cli-dated');
  const c2 = await runCli(home, ['build', hello, '--format', 'oci', '-o', cliDated, '--no-lockfile', '--platform', 'linux/amd64'], repoRoot, { SOURCE_DATE_EPOCH: epoch });
  assert.equal(c2.code, 0, c2.stderr);
  const wantDated = (await readLayout(cliDated)).images[0]!;
  const dated = path.join(out, 'dated');
  const b4 = await build(path.join(hello, 'Sitefile'), hello, ['--platform', 'linux/amd64', '--build-arg', 'SITEFILE_FRONTEND_NAME=hello', '--build-arg', `SOURCE_DATE_EPOCH=${epoch}`, '--output', `type=oci,dest=${dated},tar=false`]);
  assert.equal(b4.code, 0, b4.stderr);
  const gotDated = (await readLayout(dated)).images[0]!;
  assert.equal(gotDated.config.created, '2023-11-14T22:13:20Z');
  assert.ok(gotDated.layers[0]!.entries.every((e) => e.mtime === Number(epoch)));
  assert.deepEqual(gotDated.layers[0]!.entries, wantDated.layers[0]!.entries);
  assert.deepEqual({ ...gotDated.config, rootfs: undefined }, { ...wantDated.config, rootfs: undefined });

  // Two platforms: one index, the site layer shared.
  const multi = path.join(out, 'multi');
  const b3 = await build(path.join(hello, 'Sitefile'), hello, ['--no-cache', '--platform', 'linux/amd64,linux/arm64', '--output', `type=oci,dest=${multi},tar=false`]);
  assert.equal(b3.code, 0, b3.stderr);
  // The build step ran once, on the builder's own platform, not once per platform of the image.
  assert.equal(b3.stderr.match(/Exported 2 files/g)?.length, 1, b3.stderr);
  const m = await readLayout(multi);
  assert.deepEqual(m.images.map((i) => i.config.architecture).sort(), ['amd64', 'arm64']);
  assert.equal(m.images[0]!.layers[0]!.digest, m.images[1]!.layers[0]!.digest);
  assert.equal(m.index?.annotations?.['dev.sitefile.files'], '2');
});

test('engine: SITEFILE_FRONTEND_OUTPUT=export gives the bytes the CLI writes (the same layer digest and image ID)', opts, async () => {
  const home = await tmpDir();
  const out = await tmpDir();
  const cli = path.join(out, 'cli.oci.tar');
  const c = await runCli(home, ['build', hello, '--format', 'oci', '-o', cli, '--no-lockfile']);
  assert.equal(c.code, 0, c.stderr);
  const dest = path.join(out, 'export');
  const b = await build(path.join(hello, 'Sitefile'), hello, [
    '--build-arg', 'SITEFILE_FRONTEND_OUTPUT=export', '--build-arg', 'SITEFILE_FRONTEND_FORMAT=oci', '--build-arg', 'SITEFILE_FRONTEND_NAME=hello',
    '--output', `type=local,dest=${dest}`,
  ]);
  assert.equal(b.code, 0, b.stderr);
  assert.deepEqual(await fs.readdir(dest), ['site.oci.tar']);
  assert.ok((await fs.readFile(path.join(dest, 'site.oci.tar'))).equals(await fs.readFile(cli)), 'the OCI archive is byte for byte the CLI\'s');

  // --platform and --label are the CLI's.
  const cli2 = path.join(out, 'cli2.oci.tar');
  const flags = ['--platform', 'linux/arm64', '--label', 'org.example.team=web'];
  assert.equal((await runCli(home, ['build', hello, '--format', 'oci', '-o', cli2, '--no-lockfile', ...flags])).code, 0);
  const dest2 = path.join(out, 'export2');
  const b2 = await build(path.join(hello, 'Sitefile'), hello, [
    ...flags, '--build-arg', 'SITEFILE_FRONTEND_OUTPUT=export', '--build-arg', 'SITEFILE_FRONTEND_FORMAT=oci', '--build-arg', 'SITEFILE_FRONTEND_NAME=hello',
    '--output', `type=local,dest=${dest2}`,
  ]);
  assert.equal(b2.code, 0, b2.stderr);
  assert.ok((await fs.readFile(path.join(dest2, 'site.oci.tar'))).equals(await fs.readFile(cli2)));
  assert.ok(!(await fs.readFile(cli2)).equals(await fs.readFile(cli)));

  // --target is --target.
  const multistage = path.join(repoRoot, 'examples', 'multistage');
  const stage = path.join(out, 'stage');
  const t = await build(path.join(multistage, 'Sitefile'), multistage, ['--target', 'assets', '--build-arg', 'SITEFILE_FRONTEND_OUTPUT=export', '--output', `type=local,dest=${stage}`]);
  assert.equal(t.code, 0, t.stderr);
  assert.deepEqual(await fs.readdir(stage), ['static']);

  // A remote context is refused by name.
  const remote = await build(path.join(hello, 'Sitefile'), 'https://example.com/site.git', []);
  assert.notEqual(remote.code, 0);
  assert.match(remote.stderr, /the sitefile frontend builds a local directory; a remote context \(https:\/\/example\.com\/site\.git\) is not supported/);

  // The recipe's own format when none is named: a directory export is the output directory itself.
  const dir = path.join(out, 'dir');
  const d = await build(path.join(hello, 'Sitefile'), hello, ['--build-arg', 'SITEFILE_FRONTEND_OUTPUT=export', '--output', `type=local,dest=${dir}`]);
  assert.equal(d.code, 0, d.stderr);
  assert.deepEqual((await fs.readdir(dir)).sort(), ['index.html', 'style.css']);
  assert.match(await fs.readFile(path.join(dir, 'index.html'), 'utf8'), /Welcome to Hello/);
});

test('engine: a Stockerfile with a # syntax= line, a build argument and a BASE runs under Docker', opts, async () => {
  const dir = await tmpDir();
  const recipe = path.join(dir, 'Stockerfile');
  await fs.writeFile(
    recipe,
    `# syntax=${frontend}\n` +
      (await fs.readFile(path.join(hello, 'Sitefile'), 'utf8')).replace('EXPORT / AS directory', 'EXPORT / AS oci BASE docker.io/library/nginx:alpine AT /usr/share/nginx/html'),
  );
  const tag = `${prefix}/frontend-hello:1`;
  const name = `${prefix}-frontend-hello`;
  await run('docker', ['rm', '-f', name]);
  try {
    // `docker build`, as a user types it (the builder is the test's own).
    const b = await run('docker', ['build', '--builder', builder, '--provenance=false', '-f', recipe, '--build-arg', 'TITLE=Frontend', '-t', tag, '--load', hello]);
    assert.equal(b.code, 0, b.stderr);
    const labels = JSON.parse((await run('docker', ['image', 'inspect', tag, '--format', '{{json .Config.Labels}}'])).stdout);
    assert.equal(labels['dev.sitefile.root'], '/usr/share/nginx/html');
    assert.equal(labels['org.opencontainers.image.base.name'], 'docker.io/library/nginx:alpine');
    assert.match(labels['org.opencontainers.image.base.digest'], /^sha256:[0-9a-f]{64}$/);
    const port = await freePort();
    const up = await run('docker', ['run', '-d', '--name', name, '-p', `127.0.0.1:${port}:80`, tag]);
    assert.equal(up.code, 0, up.stderr);
    let body = '';
    for (let i = 0; i < 40 && !body; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/`);
        if (r.ok) body = await r.text();
      } catch {
        // not up yet
      }
      if (!body) await new Promise((r) => setTimeout(r, 500));
    }
    assert.match(body, /Welcome to Frontend/);
  } finally {
    await run('docker', ['rm', '-f', name]);
    await run('docker', ['rmi', '-f', tag]);
  }
});

test('engine: through the frontend nothing is granted unless the build asks, and a recipe cannot grant itself anything', opts, async () => {
  const out = await tmpDir();
  // A JavaScript plugin: refused, then allowed by name. The recipe's own ARG of the same name grants nothing.
  const plugin = await tmpDir();
  await fs.cp(path.join(repoRoot, 'conformance', 'cases', 'ok-plugin-allowed'), plugin, { recursive: true });
  await fs.writeFile(
    path.join(plugin, 'Sitefile'),
    'FROM scratch\nARG SITEFILE_FRONTEND_ALLOW_PLUGIN = "up"\nARG SITEFILE_FRONTEND_NETWORK = "1"\nPLUGIN up FROM ./plugins/up.mjs\nTRANSFORM ./a.txt WITH up TO /a.txt\nEXPORT /\n',
  );
  const exported = (dest: string): string[] => ['--build-arg', 'SITEFILE_FRONTEND_OUTPUT=export', '--output', `type=local,dest=${dest}`];
  const refused = await build(path.join(plugin, 'Sitefile'), plugin, exported(path.join(out, 'p0')));
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /error\[E_UNSUPPORTED\]: .*PLUGIN up runs JavaScript, which must be allowed explicitly/);
  const allowed = await build(path.join(plugin, 'Sitefile'), plugin, ['--build-arg', 'SITEFILE_FRONTEND_ALLOW_PLUGIN=up', ...exported(path.join(out, 'p1'))]);
  assert.equal(allowed.code, 0, allowed.stderr);
  assert.equal(await fs.readFile(path.join(out, 'p1', 'a.txt'), 'utf8'), (await fs.readFile(path.join(plugin, 'a.txt'), 'utf8')).toUpperCase());

  // The network: an IMPORT of the test's own registry (plain http, a private address).
  const ctx = await tmpDir();
  const url = `http://${registryIp}:5000/v2/`;
  await fs.writeFile(path.join(ctx, 'Sitefile'), `FROM scratch\nARG SITEFILE_FRONTEND_NETWORK = "1"\nIMPORT reg FROM ${url} AS json\nCOPY <<T /ok.txt\nok\nT\nEXPORT /\n`);
  const http = ['--build-arg', 'SITEFILE_FRONTEND_ALLOW_HTTP=1', '--build-arg', 'SITEFILE_FRONTEND_ALLOW_PRIVATE_NETWORK=1'];
  const on = ['--build-arg', 'SITEFILE_FRONTEND_NETWORK=1'];
  const offline = await build(path.join(ctx, 'Sitefile'), ctx, [...http, ...exported(path.join(out, 'n0'))]);
  assert.notEqual(offline.code, 0);
  assert.match(offline.stderr, /error\[E_FETCH\]: .*Network is unreachable/);
  const noHttp = await build(path.join(ctx, 'Sitefile'), ctx, [...on, ...exported(path.join(out, 'n1'))]);
  assert.notEqual(noHttp.code, 0);
  assert.match(noHttp.stderr, /error\[E_PROTOCOL\]: .*plain http requires --allow-http/);
  const noPrivate = await build(path.join(ctx, 'Sitefile'), ctx, [...on, '--build-arg', 'SITEFILE_FRONTEND_ALLOW_HTTP=1', ...exported(path.join(out, 'n2'))]);
  assert.notEqual(noPrivate.code, 0);
  assert.match(noPrivate.stderr, /error\[E_SSRF_BLOCKED\]/);
  const otherHost = await build(path.join(ctx, 'Sitefile'), ctx, [...on, ...http, '--build-arg', 'SITEFILE_FRONTEND_ALLOW_HOSTS=example.com', ...exported(path.join(out, 'n3'))]);
  assert.notEqual(otherHost.code, 0);
  assert.match(otherHost.stderr, /error\[E_HOST_BLOCKED\]/);
  const online = await build(path.join(ctx, 'Sitefile'), ctx, [...on, ...http, ...exported(path.join(out, 'n4'))]);
  assert.equal(online.code, 0, online.stderr);
  assert.equal(await fs.readFile(path.join(out, 'n4', 'ok.txt'), 'utf8'), 'ok\n');

  // An argument the frontend does not know is an error, not an ARG of the recipe.
  const unknown = await build(path.join(hello, 'Sitefile'), hello, ['--build-arg', 'SITEFILE_FRONTEND_ALLOW_EVERYTHING=1', ...exported(path.join(out, 'u'))]);
  assert.notEqual(unknown.code, 0);
  assert.match(unknown.stderr, /unknown build argument SITEFILE_FRONTEND_ALLOW_EVERYTHING/);
});

test('engine: docker build --secret reaches the recipe through the frontend, and only when it is given', opts, async () => {
  const home = await tmpDir();
  const out = await tmpDir();
  const ctx = path.join(repoRoot, 'conformance', 'cases', 'ok-swbn');
  const key = path.join(repoRoot, 'test', 'fixtures', 'swbn', 'rfc8032-test-key.pem');
  const exported = (dest: string): string[] => ['--build-arg', 'SITEFILE_FRONTEND_OUTPUT=export', '--output', `type=local,dest=${dest}`];
  const without = await build(path.join(ctx, 'Sitefile'), ctx, exported(path.join(out, 's0')));
  assert.notEqual(without.code, 0);
  assert.match(without.stderr, /error\[E_SECRET\]: EXPORT \.\.\. KEY iwa: no --secret id=iwa was given/);
  const b = await build(path.join(ctx, 'Sitefile'), ctx, ['--secret', `id=iwa,src=${key}`, ...exported(path.join(out, 's1'))]);
  assert.equal(b.code, 0, b.stderr);
  // The signed bundle is the one the CLI writes with the same key.
  const cli = path.join(out, 'cli.swbn');
  const c = await runCli(home, ['build', ctx, '--secret', `id=iwa,src=${key}`, '-o', cli, '--no-lockfile']);
  assert.equal(c.code, 0, c.stderr);
  assert.ok((await fs.readFile(path.join(out, 's1', 'site.swbn'))).equals(await fs.readFile(cli)));
  // The key is in no output of the build.
  assert.ok(!b.stderr.includes((await fs.readFile(key, 'utf8')).split('\n')[1]!));
});
