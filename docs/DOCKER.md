# sitefile and Docker

sitefile fits next to Docker rather than replacing it: Docker runs things, and sitefile builds static content into the
same image format Docker uses. The two meet at OCI images and registries.

## 1. sitefile builds the site image, Docker runs it

```
# Sitefile
COPY ./public/ /
RENDER --escape=html ./index.html TO /index.html
EXPORT / AS oci BASE docker.io/library/nginx:alpine AT /usr/share/nginx/html
```

```bash
sitefile build -t ghcr.io/me/site:1.4 && sitefile push ghcr.io/me/site:1.4
docker run -p 8080:80 ghcr.io/me/site:1.4      # or Kubernetes, ECS, Fly, Cloud Run…
```

- No Docker daemon is needed to build: sitefile pulls the base image from the registry itself. CI runners need neither
  Docker-in-Docker nor root.
- The image is ordinary OCI. The engine tests (which run in CI on Linux) load a saved sitefile image into Docker and
  serve it from that nginx base.

## 2. Use it as a stage in a Dockerfile

Because the output is a normal image, Dockerfiles can consume it. For this, build a **files-only** image: without
`BASE`, the site's files sit under `/srv/www` (change it with `AT`) and the image has no entrypoint.

```
# Sitefile
COPY ./public/ /
RENDER --escape=html ./index.html TO /index.html
EXPORT / AS oci
```

```bash
sitefile build -t ghcr.io/me/site-files:1.4 && sitefile push ghcr.io/me/site-files:1.4
```

```dockerfile
FROM ghcr.io/me/site-files:1.4 AS site
FROM caddy:2
COPY --from=site /srv/www /usr/share/caddy
```

This replaces the usual "install Node, run npm build" stage. That way the final image never contains a toolchain,
`node_modules` or build scripts.

A files-only image is labelled `linux/amd64` by default (it's metadata only: the files are the same on every
platform). If you build the Dockerfile for arm64, label the image to match with `sitefile build --platform
linux/arm64`, or Docker warns about the mismatch. To cover both with one tag, pass a list:
`sitefile build --platform linux/amd64,linux/arm64` writes one image index over a manifest per platform.

## 3. What it adds that a Dockerfile can't

- **Reproducible image IDs.** The same inputs give the same digest on any machine. That comes from the shared
  deterministic compression, fixed timestamps and normalized paths. Docker builds are rarely byte-identical, so layer
  caching and "did anything change?" checks become exact.
- **Pinned inputs.** `INTEGRITY` hashes and `Sitefile.lock` pin every remote input. `--strict-pins` refuses any remote
  input or `BASE` image that isn't pinned, before anything is fetched, and `sitefile vendor` stores every remote input
  (and the base image's blobs) in the repository for offline builds
  ([LANGUAGE.md](LANGUAGE.md#vendoring-sitefile-vendor)).
- **No arbitrary commands.** There's no `RUN`, external programs need `--allow-exec`, and JavaScript plugins need
  `--allow-plugin`. A Sitefile is far safer to build from an untrusted pull request than a Dockerfile is.
- **A fast dev loop.** `sitefile serve --watch` rebuilds in memory and reloads open pages. You don't rebuild and
  restart a container on every edit.

## 4. Shared infrastructure

- **Same registries and credentials.** sitefile reads your Docker config (`$DOCKER_CONFIG/config.json` or
  `~/.docker/config.json`, including `credsStore` and `credHelpers`), so `docker login` covers both.
- **Same cache and supply-chain tools:**
  - `--cache-from` / `--cache-to` store cached `TRANSFORM` results in the registry, so CI runs and teammates reuse them
    ([CLI.md](CLI.md#registry-cache)).
  - `--provenance` and `--sbom` attach a SLSA v1 provenance statement and a CycloneDX 1.6 SBOM to the image. They're
    in-toto statements attached as OCI 1.1 referrers (artifacts whose `subject` is the image), which referrer-aware
    tools such as `oras discover` list. This is not BuildKit's layout, which stores its attestations inside the image
    index.
  - sitefile doesn't sign anything. Sign the image and its attestations with cosign or notation, as you would any other
    image.
- **Platforms.** An image is built for one platform by default (`--platform`, default `linux/amd64`). A list
  (`--platform linux/amd64,linux/arm64`) writes one image index with a manifest per platform: the site layer is the
  same blob in all of them, so a registry stores it once, and with a `BASE` each manifest uses that platform's base
  layers. One `push` sends the index (see [CLI.md](CLI.md#multi-platform-images)). Which engines then run it natively is
  the engine's call on the index; the index structure is checked here, not an engine's behaviour.

## 5. Where Docker stays the right tool

- Anything that runs at request time: APIs, server-side rendering, databases.
- Build steps that need arbitrary tools. sitefile deliberately refuses `RUN`.

A common split: the app is a Docker image, and the static assets are a Sitefile image. You serve them through an nginx
sidecar, or export them as a folder (`EXPORT / AS directory`) and upload that to a CDN. Docker Compose can run both
side by side in development, and one Compose file can describe both: `sitefile up -f compose.yaml` serves the
services that are sites and names the ones it leaves for a container engine, while `docker compose` runs the same
file ([CLI.md](CLI.md#a-compose-file)).

## 6. docker build, with only Docker installed (the BuildKit frontend)

Docker's builder lets a build file name the program that reads it, in a first-line `# syntax=<image>` comment.
`frontend/` in this repository is such a program for recipes: BuildKit pulls the frontend image and hands it the
build, so a machine that has Docker and nothing else builds a Sitefile.

`<frontend image>` below is `ghcr.io/johnhenry/sitefile-frontend:<version>` (or `:latest`), published for
`linux/amd64` and `linux/arm64` with each release, or an image you build yourself
([How the image is built](#how-the-image-is-built)). The first published version is 0.0.10: earlier releases
have no frontend image. `<version>` is a sitefile version, and a published version tag is never replaced;
`:latest` moves with each release, so name a version in a `# syntax=` line you want to stay the same. Pulling
needs no login only while the package is public: `ghcr.io` creates a package as private at its first push, and
its visibility is set by hand in the package's settings. If `docker build` cannot pull the frontend (typically
`denied` or `unauthorized` from `ghcr.io`), the package is not public yet; build the image yourself, as below.

```
# syntax=<frontend image>
FROM scratch
COPY . /
EXPORT / AS oci
```

```bash
docker build -f Stockerfile -t mysite .
docker buildx build -f Stockerfile -t ghcr.io/me/site:1.4 --platform linux/amd64,linux/arm64 --push .
```

`COPY . /` copies the whole context, the recipe file included (the image then holds `/srv/www/Stockerfile`):
fine for a first try, but a real site copies its own folder (`COPY ./public/ /`).

A recipe needs no `# syntax=` line when the build names the frontend:
`docker build --build-arg BUILDKIT_SYNTAX=<frontend image> -f Sitefile -t mysite .` builds any recipe unchanged
(`examples/hello`, for one).

### What the frontend does

Two steps, both the `sitefile` binary from the frontend image, each in a container with no network (the second
gets one only when the build asks, below). They run on the builder's own platform whatever platform the image is
for:

1. `sitefile validate --json`: the plan. The frontend reads the EXPORT's format, `BASE` and `AT`, and the secret ids
   the recipe names.
2. `sitefile build` on the build context. BuildKit sees this as one step and caches it as one: when nothing in the
   context, the recipe or the build arguments changed, it does not run. When it does run, sitefile's own cache (a
   BuildKit cache mount, shared by the builds of one builder) does the incremental work.

The result is an image: the site's files under `AT` (`/srv/www` without one), on the `BASE` image when the recipe
names one and on nothing otherwise. BuildKit pulls the `BASE` (its registry credentials, mirrors and cache), once
per requested platform. A recipe that exports something other than an image (`EXPORT / AS directory`, say) still
gives an image of its files, as `sitefile build -t` does.

### What matches the CLI, and what cannot

For the same context, compared with `sitefile build --format oci`:

| | Through the frontend (`docker build -t`) |
| --- | --- |
| The files of the site layer: names, bytes, modes, owner, times, order | the same |
| Manifest annotations `dev.sitefile.files`, `dev.sitefile.size` | the same, in the manifest BuildKit writes (its `image`, `registry` and `oci` outputs). Whether an image loaded into Docker (`docker build -t`, `--load`) still has them depends on Docker's image store: the containerd one keeps annotations |
| Config labels: `dev.sitefile.root`, the base's own labels, `org.opencontainers.image.base.name` | the same |
| `org.opencontainers.image.base.digest` | the digest BuildKit resolved the `BASE` reference to (the image index of a multi-platform base); the CLI records that platform's manifest |
| `org.opencontainers.image.title` (label and annotation) | the CLI uses the context directory's name, which BuildKit does not tell a frontend: absent unless the build gives it with `--build-arg SITEFILE_FRONTEND_NAME=<name>` |
| Config `created` and `history`, the base's entrypoint and environment | the same |
| **The site layer's digest, and so the image ID** | **different.** BuildKit writes every layer of an image it exports itself: its tar headers carry device-number fields that sitefile's leave empty, and its gzip is not sitefile's. The files in the layer are the same; its bytes are not |
| The same build twice | the same image ID both times (with the same BuildKit version): every time in the layer and the config is `SOURCE_DATE_EPOCH`, else 0 |
| Platform | the builder's own unless `--platform` names one (the CLI's default is `linux/amd64`) |

**To get the CLI's bytes**, ask for them instead of an image: with `SITEFILE_FRONTEND_OUTPUT=export` the result is
what the CLI itself writes, as files for `--output type=local`.

```bash
docker buildx build -f Stockerfile --build-arg SITEFILE_FRONTEND_OUTPUT=export \
  --build-arg SITEFILE_FRONTEND_NAME="$(basename "$PWD")" --output type=local,dest=out .
docker load -i out/site.oci.tar      # the same layer digest and the same image ID as `sitefile build`
```

`out/site.oci.tar` is byte for byte the archive `sitefile build -o site.oci.tar` writes for that context
(`test/frontend.test.ts` compares them). This is also how the other formats are built: the recipe's own `EXPORT`
format, or the one `SITEFILE_FRONTEND_FORMAT` names (the CLI's `--format`). A directory export is the output
directory itself; every other format is one file, `site.<extension>` (`site.zip`, `site.tar`, `site.tar.gz`,
`site.wbn`, `site.swbn`, `site.oci.tar`, `site.car`, `site.html`, `site.mhtml`, `site.warc`, `site.wacz`,
`site.epub`). In an export, `--platform` and `--label` are the CLI's flags of the same name, and a `BASE` is pulled
by sitefile, which then needs the network (below). Without `SITEFILE_FRONTEND_NAME` the image title of an export
is `site`, so the archive is the CLI's byte for byte only when the name is given. The tests run the `directory`,
`oci` and `swbn` exports; the other formats take the same path with another file name and have not been run
through the frontend.

### Build arguments

`--build-arg NAME=value` is the recipe's `ARG NAME`, as with `sitefile build --build-arg`. `--target` is `--target`.
`SOURCE_DATE_EPOCH` is the timestamp. Docker's own arguments (`BUILDKIT_*`, proxy settings) are not passed on.

Arguments that start with `SITEFILE_FRONTEND_` are for the frontend, and are how a build grants what the CLI grants
with a flag. **Nothing is granted by default, and a recipe cannot grant itself anything**: these come from the
`docker build` command line only, an `ARG` of the same name in a recipe changes nothing, and a name the frontend
does not know is an error.

| Build argument | Meaning |
| --- | --- |
| `SITEFILE_FRONTEND_NETWORK=1` | give the build step a network. Without it the step has none, and a remote `IMPORT` or `FROM image` fails |
| `SITEFILE_FRONTEND_ALLOW_HOSTS=<patterns>` | `--allow-hosts` |
| `SITEFILE_FRONTEND_ALLOW_HTTP=1` | `--allow-http` |
| `SITEFILE_FRONTEND_ALLOW_PRIVATE_NETWORK=1` | `--allow-private-network` |
| `SITEFILE_FRONTEND_ALLOW_PLUGIN=<name>[,<name>…]` | `--allow-plugin` for each name: let these JavaScript plugins run (on the Node in the frontend image, in the same `--permission` sandbox as anywhere). WebAssembly plugins need no argument, as in the CLI |
| `SITEFILE_FRONTEND_OUTPUT=image\|export` | `image` (the default), or the files the CLI writes (above) |
| `SITEFILE_FRONTEND_FORMAT=<format>` | with `OUTPUT=export`: the CLI's `--format` |
| `SITEFILE_FRONTEND_NAME=<name>` | the context directory's name: the image title |

**Secrets.** `docker build --secret id=<id>,src=<file>` (or `env=`) is `sitefile build --secret id=<id>,…`: a secret
reaches the build step only when the recipe names its id (`IMPORT … SECRET <id>`, `EXPORT … AS swbn KEY <id>`) and
the build was given it. It is a file mounted for that one step, never in the image, the cache key or the plan
step. A secret the recipe needs and the build lacks is sitefile's own error (`E_SECRET`).

### What does not work

- **A default recipe name.** Docker looks for `Dockerfile`; name the recipe with `-f` (`-f Sitefile`,
  `-f Stockerfile`). Its `Sitefile.lock` is looked for next to it, as in the CLI.
- **A new lockfile is not kept.** The step reads `Sitefile.lock`; one it would write or update is thrown away with
  the step. Lock on a machine with the CLI, or pin with `INTEGRITY` and `@sha256:`. In an image build the `BASE` is
  resolved by BuildKit, which does not read the lockfile: pin it with `@sha256:`.
- **A changed remote input does not rebuild.** BuildKit caches the step on the context, the recipe and the
  arguments; `docker build --no-cache` runs it again.
- **`TOOL` and `--allow-exec`.** There is no build argument for them: the frontend image holds no programs to run.
- **Other CLI flags** (`--strict-pins`, `--oci-layers`, `--provenance`, `--sbom`, `--cache-from`, …) have no build
  argument. BuildKit's own `--provenance` and `--sbom` attestations are BuildKit's, not sitefile's.
- **A remote build context** (a Git URL) is refused with a message, and BuildKit refuses `docker build --call` and
  `--check` for it.
- **`.dockerignore` is not read.** The whole context directory is sent to BuildKit, and sitefile then reads it as
  it always does.
- **Podman and other builders that are not BuildKit** do not run frontends.

### How the image is built

`frontend/Dockerfile` builds it from a checkout, with nothing on the host but Docker: one stage compiles the Rust
binary (cross-compiled for the other architecture, never emulated), one compiles `frontend/main.go` (the gateway
client BuildKit talks to, about 650 lines of Go) and runs its unit tests, and the result is those two programs on
`node:26-bookworm-slim` (Node is there so that JavaScript plugins can run when a build allows them). The base
images are named by tag (`rust:1-bookworm`, `golang:1.26-bookworm`, `node:26-bookworm-slim`), not pinned by digest.

```bash
docker buildx build -f frontend/Dockerfile --platform linux/amd64,linux/arm64 -t <registry>/sitefile-frontend:<version> --push .
```

`.github/workflows/release-frontend.yml` runs that command for each release, after the npm publish (it pushes
`:<version>` and `:latest`, and skips a version the registry already has), and then builds `examples/hello`
through the image it pushed. `test/frontend.test.ts` does it for one platform against a throwaway local registry and builder, and runs
`docker build` through the result; it runs with `npm test` when Docker with buildx is there.
