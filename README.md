# sitefile

[![npm version](https://img.shields.io/npm/v/%40johnhenry%2Fsitefile.svg)](https://www.npmjs.com/package/@johnhenry/sitefile)
[![CI](https://github.com/johnhenry/sitefile/actions/workflows/ci.yml/badge.svg)](https://github.com/johnhenry/sitefile/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/%40johnhenry%2Fsitefile.svg)](LICENSE)

Full documentation: [opensource.johnhenry.me/sitefile](https://opensource.johnhenry.me/sitefile/)

Docker-inspired static artifact builder. Compose immutable filesystem trees from
local and remote sources, render templates, and export a deployable directory —
no container runtime, no shell, no runtime dependencies.

```
# examples/hello/Sitefile
ARG TITLE = "Hello"
LET GREETING = "Welcome to ${TITLE}."
COPY ./public/ /
RENDER --escape=html ./templates/index.html TO /index.html
EXPORT / AS directory
```

```bash
sitefile build examples/hello --build-arg TITLE="My site"
```

This writes `examples/hello/dist/index.html` (with the title substituted) and
`examples/hello/dist/style.css`.

## Contents

- [Install](#install)
- [Status](#status)
- [CLI](#cli)
- [Variants: `sitefile bake`](#variants-sitefile-bake)
- [Recipe file name](#recipe-file-name)
- [Watch mode](#watch-mode)
- [Profiling a build](#profiling-a-build)
- [Images and servers](#images-and-servers)
- [Several servers and Compose files](#several-servers-and-compose-files)
- [Serving without a socket: the site handler](#serving-without-a-socket-the-site-handler)
- [Building without a file system: the build core](#building-without-a-file-system-the-build-core)
- [With Docker](#with-docker)
- [Export formats](#export-formats)
- [Rust implementation](#rust-implementation)
- [Editor support](#editor-support)
- [Docs](#docs)
- [Development](#development)
- [Adding a new plugin](#adding-a-new-plugin)
- [Security model](#security-model)
- [Family](#family)
- [License](#license)

## Install

```bash
npm install -g @johnhenry/sitefile   # the `sitefile` command (TypeScript implementation)
npx @johnhenry/sitefile build .      # or without installing
```

Requires Node.js 26 or later; the npm package has no runtime dependencies.

### Prebuilt binaries

The Rust binary is faster and is the one that provides `sitefile lsp` for
editors. Each [GitHub Release](https://github.com/johnhenry/sitefile/releases)
after v0.0.5 carries `sitefile-<version>-<target>.tar.gz` for
`aarch64-apple-darwin`, `x86_64-apple-darwin`, `x86_64-unknown-linux-gnu`
and `aarch64-unknown-linux-gnu` (each holds `sitefile`, `LICENSE` and
`README.md`), recent ones also `sitefile-<version>-x86_64-pc-windows-msvc.zip`
(with `sitefile.exe`), the VS Code extension
`sitefile-vscode-<extension version>.vsix`, and `SHA256SUMS`. Download, verify, and put the binary on `PATH`:

```bash
v=0.0.6 t=aarch64-apple-darwin     # the release you want; a target from the list above
base=https://github.com/johnhenry/sitefile/releases/download/v$v
curl -fsSLO "$base/sitefile-$v-$t.tar.gz" -O "$base/SHA256SUMS"
shasum -a 256 -c --ignore-missing SHA256SUMS   # Linux: sha256sum -c --ignore-missing SHA256SUMS
tar -xzf "sitefile-$v-$t.tar.gz"
install -m 755 "sitefile-$v-$t/sitefile" ~/.local/bin/   # any directory on PATH
```

Or with the GitHub CLI: `gh release download v$v -R johnhenry/sitefile -p
'*aarch64-apple-darwin*' -p SHA256SUMS`. The macOS binaries are not signed or
notarized: if Gatekeeper blocks a downloaded one, run
`xattr -d com.apple.quarantine sitefile`. The Linux binaries link glibc
(built on Ubuntu 22.04, glibc 2.35). On Windows some things differ (detached
servers are not supported, for one): see [docs/RUST.md](docs/RUST.md#windows).

### From source

```bash
git clone https://github.com/johnhenry/sitefile && cd sitefile
cargo install --locked --path rust   # installs ~/.cargo/bin/sitefile
```

Needs a stable Rust toolchain (1.86 or later) and a C compiler (`ring` and
the vendored Brotli encoder are C).

`@johnhenry/sitefile` is a new package: it was never published to npm under any
name, and `0.0.0` is its first version.

The library API is the same engine the CLI uses (`import { … } from
"@johnhenry/sitefile"`). `src/index.ts` is all of it: the language
(`parseSitefile`, `validate`, `parseProgram`, `plan`), the build (`build`,
`buildToDirectory`, `planBuild`, `loadProgram`, `exportDirectory`, `Tree`,
`makeFile`, `BuildMemo`, `Profiler`, `extractArchive`), the recipe name list
(`setRecipeNames`, `recipeNames`, `resolveRecipe`, `DEFAULT_RECIPE_NAMES`),
network settings (`networkFromEnv`, `mergeNetwork`, `networkProblem`,
`hostMatches`, `DEFAULT_FETCH_POLICY`, `DEFAULT_ARCHIVE_LIMITS`), errors
(`SitefileError`, `isSitefileError`, `formatSpan`, `errorJson`, the `needs…`
helpers) and the [site handler](#serving-without-a-socket-the-site-handler)
(`createSiteHandler`, `createSiteResponder`), with their types. The types in
the package are the reference for signatures; the invariants behind them are in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Status

Milestones **M0** (local vertical slice), **M1** (remote inputs) and **M2**
(trees and stages: multi-stage builds, `COPY --from`, archive imports,
`.sitefileignore`; see `examples/multistage`) are implemented and tested, and so is most of what the later
milestones planned (data imports, plugins, the image store, registries, a BuildKit frontend): see
[docs/MILESTONES.md](docs/MILESTONES.md) for where each stands and [CHANGELOG.md](CHANGELOG.md) for each release.
Requires Node.js 26 or later, no runtime dependencies.

| Instruction | Supported |
| --- | --- |
| `FROM scratch\|<dir>\|<stage>\|image <ref> [AT <dir>] [AS name]` | yes; several FROMs make a multi-stage build, the last stage is exported; `image` starts from a site image's files (a theme: `examples/theme`, `examples/themed-site`), locked in `Sitefile.lock` when it comes from a registry |
| `IMPORT name FROM <dir>\|git+https://…#ref:dir AS sitefile [ARG NAME=value]…` | yes; the stages of another Sitefile, local or from Git, as `name+<stage>` in `FROM` and `--from` (like Earthly targets; `examples/shared-stages`), with its own ARGs and paths, pinned in `Sitefile.lock` |
| `ARG NAME[: type] [= value]` | yes, `string`/`number`/`boolean`, `--build-arg` |
| `LET NAME[: type] = value` | yes |
| `IMPORT name FROM <path or https URL> [AS file\|text\|json\|yaml\|csv\|markdown\|wbn\|tree] [INTEGRITY sha256:…] [SORT BY key [DESC]] [SCHEMA <file>] [DRAFTS true\|false]` | yes; `AS tree` unpacks tar, tar.gz, tar.zst, zip and Web Bundles; `AS markdown` reads posts with frontmatter (`SCHEMA` checks it against a YAML/JSON schema); `AS yaml`/`csv`/`wbn` give data for templates |
| `COPY [--overwrite] [--from=<stage>] <source> <dest>` | yes; source is a local path, `name:/path`, `<<EOF` inline content, or with `--from` an absolute path in an earlier stage |
| `RENDER [--escape=html] [--overwrite] [--from=<stage>] <template> TO <dest> [FOR item IN list [BY key] [PAGE n [FIRST <dest>]]]` | yes; template is a file or `<<EOF` inline body; `${NAME}`, `${json.path}`, `${#each}`, `${#if}`, `${x\|raw}`; `FOR` renders one page per element, `BY` one per tag, `PAGE` paginates |
| `PLUGIN name FROM ./plugins/x.mjs\|x.wasm [INTEGRITY sha256:…]` | yes; a custom renderer: a sandboxed JS module (runs only with `--allow-plugin name`) or an import-free WebAssembly module (no flag needed; see [docs/PLUGINS.md](docs/PLUGINS.md), `examples/wasm/`) |
| `TRANSFORM [--include/--exclude=<pattern>] [<source>] WITH name TO <dest> [OPTIONS k=v …] [FOR item IN list]` | yes; e.g. text → animated SVG (`examples/motion/`), responsive images (`examples/image/`); a directory source runs once per file (`TO /img/thumbs/*.png`) |
| `TOOL name` + `TRANSFORM … WITH name TO <dest> [OPTIONS …] [FOR …] ARGS …` | yes; run an external program (e.g. `ffmpeg`) you allow with `--allow-exec name`: argv only, no shell, temp files, scrubbed environment (see [docs/PLUGINS.md](docs/PLUGINS.md)) |
| `SITEMAP BASE <url> [TO <dest>]` | yes; a sitemaps.org `/sitemap.xml` of the `.html` pages so far (a sitemap index and parts above 50,000 URLs or 50 MiB) |
| `CANONICAL BASE <url> [PRETTY]` | yes; a `<link rel="canonical">` in every page that has none |
| `LANGUAGES <code>… [DEFAULT <code>]` | yes; `/en/…`, `/fr/…` folders (or frontmatter `lang` + `translationKey`) are translations: CANONICAL adds `hreflang` alternates, SITEMAP `xhtml:link` alternates (`examples/hreflang/`) |
| `FEED <import> BASE <url> LINK <path> [TO <dest>] [TITLE <text>] [FOR <var> IN <import> BY <key>]` | yes; an Atom `/feed.xml` from Markdown posts (`title` and `date` required), or one feed per tag with `FOR … BY` |
| `ROBOTS [ALLOW\|DISALLOW <path>]… [SITEMAP] [TO <dest>]`, `SECURITY_TXT CONTACT <uri>… EXPIRES <date> [ENCRYPTION <uri>]… [POLICY <uri>]…` | yes; `/robots.txt` (with the SITEMAP URLs) and an RFC 9116 `/.well-known/security.txt` (Expires required; warns when near) |
| `REDIRECT <from> <to> [STATUS 301\|302\|303\|307\|308]`, `HEADER <pattern> <Name>: <value>` | yes; `/_redirects` and `/_headers` for Netlify / Cloudflare Pages (and `sitefile serve`); a `wbn` export also bakes HEADER values into each response and exact-path REDIRECTs into 3xx responses (splats stay in `/_redirects`) |
| `CSP [POLICY <policy>] [META]` | yes; a strict Content-Security-Policy per page in `/_headers` (or a `<meta>`), with the SHA-256 of each inline script and style instead of `'unsafe-inline'` |
| `MIME <.ext> <type/subtype>` | yes; a custom Content-Type (`.usdz`, `.ts` as MPEG-TS) as a `/_headers` rule, which also types the files in a Web Bundle export |
| `CHECKLINKS [--warn] [--external]` | yes; fails (or warns) on links to files that do not exist, with file and line; `--external` requests http(s) links under the network policy |
| `FINGERPRINT [--overwrite] [--no-cache-headers] <pattern>… [MANIFEST <dest>] [INTEGRITY]` | yes; renames assets to `name.<hash>.ext` and rewrites the HTML and CSS that reference them, plus a JSON manifest, `Cache-Control` lines in `/_headers` and (INTEGRITY) SRI attributes |
| `PRECOMPRESS [--overwrite] [gzip] [br] <pattern>… [MIN <bytes>]` | yes; deterministic `.gz` and `.br` sidecars of text files for hosts that serve them in place of the file (nginx `gzip_static`, Caddy `precompressed`); `zstd` is not supported yet |
| `PRECACHE [--overwrite] <pattern>… [TO <dest>] [INTO <service-worker>]` | yes; a Workbox-style `[{url, revision}]` precache manifest (fingerprinted files get `revision: null`), or injected at `self.__WB_MANIFEST` |
| `EXPORT <path> [AS directory\|zip\|tar\|tgz\|wbn\|oci\|car\|html\|mhtml\|warc\|swbn\|wacz\|epub] [BASE <https-url>] [AT <root>] [COMPRESSION gzip\|none] [KEY <secret-id>] [FOR <host>]` | yes; `FOR netlify\|cloudflare\|vercel\|firebase\|azure\|github-pages\|s3` writes REDIRECT and HEADER as that host reads them (a rule it cannot express is an error, a warning with `--lossy`); archives are deterministic, `wbn` is an unsigned Web Bundle (needs `BASE` or `--base-url`; `COMPRESSION gzip` gzips it, default `none`), `oci` is a single-layer OCI image of the files (under `AT`, default `/srv/www`; `COMPRESSION` sets its layer, default `gzip`), `car` is an IPFS CARv1 file whose root CID matches kubo's `ipfs add -r --cid-version=1`, `html` is `index.html` with its assets inlined as `data:` URIs, `mhtml` the same page and assets as one MHTML file, `warc` a WARC/1.1 web archive of every file at `BASE` (also imported and served), `swbn` a Signed Web Bundle for an Isolated Web App, signed with the Ed25519 key in `--secret` `KEY`, `wacz` that WARC as a WACZ package for ReplayWeb.page, `epub` an EPUB 3 book of the XHTML pages |

Templates can also live in the Sitefile itself (see `examples/inline/`):

```
RENDER --escape=html <<HTML TO /index.html
<h1>${TITLE}</h1>
HTML
```

A blog from Markdown posts with frontmatter (see `examples/blog/`):

```
ARG DRAFTS: boolean = false                          # --build-arg DRAFTS=true previews drafts
IMPORT posts FROM ./posts AS markdown SORT BY date DESC SCHEMA ./post.schema.yaml DRAFTS ${DRAFTS}
RENDER --escape=html ./templates/index.html TO /page/${page.number}/index.html FOR page IN posts PAGE 10 FIRST /index.html
RENDER --escape=html ./templates/post.html TO /posts/${post.slug}/index.html FOR post IN posts
RENDER --escape=html ./templates/tag.html TO /tags/${tag.key}/index.html FOR tag IN posts BY tags
FEED posts BASE ${SITE_URL} LINK /posts/${item.slug}/index.html TITLE ${SITE_TITLE}
SITEMAP BASE ${SITE_URL}
FINGERPRINT /style.css MANIFEST /asset-manifest.json
CHECKLINKS
REDIRECT /feed /feed.xml
HEADER /*.css Cache-Control: public, max-age=3600
```

Data files are readable too (see `examples/data/`):

```
IMPORT site FROM ./site.yaml AS yaml                 # ${site.nav.0.title}
IMPORT team FROM ./team.csv AS csv SORT BY joined    # FOR person IN team
IMPORT bundle FROM ./vendor/hello.wbn AS wbn         # ${#each bundle.entries as e}
IMPORT hello FROM ./vendor/hello.wbn AS tree         # COPY hello:/ /hello/
```

Custom renderers are plugins that run in a sandboxed Node process (see `examples/motion/`):

```
PLUGIN motion FROM ./plugins/motion.mjs
TRANSFORM ./title.txt WITH motion TO /title.svg OPTIONS style=typewriter
TRANSFORM WITH motion TO /cards/${post.slug}.svg OPTIONS text=${post.title} FOR post IN posts
```

A JavaScript plugin is code from the repository you are building, so it runs only when you allow it:

```
sitefile build --allow-plugin motion     # or --allow-plugins for every PLUGIN
```

WebAssembly plugins (`PLUGIN … FROM ./x.wasm`) import nothing, can only compute, and need no flag (see `examples/wasm/`).

Images: the first-party image plugin (`plugins/image/image.wasm`, WebAssembly) decodes PNG, JPEG, GIF and WebP, resizes with a fixed Lanczos-3 filter and writes PNG, JPEG or lossless WebP, with a metadata file listing each variant's path, width, height and a ready `srcset` (see [docs/PLUGINS.md](docs/PLUGINS.md#the-image-plugin), `examples/image/`):

```
PLUGIN image FROM ./plugins/image.wasm INTEGRITY sha256:…
TRANSFORM ./photos/sky.jpg WITH image TO /img/ OPTIONS widths=400,800,1200 quality=80
```

External programs are explicit opt-ins: declare a `TOOL`, and allow it on the command line.

```
TOOL ffmpeg
TRANSFORM WITH ffmpeg TO /intro.mp4 ARGS -f lavfi -i "color=c=black:s=1280x720:d=3" -fflags +bitexact -map_metadata -1 {output}
```

```
sitefile build --allow-exec ffmpeg
```

TRANSFORM results are cached in `$SITEFILE_HOME/cache/transform` (`--no-cache` to skip; `sitefile cache info|prune`).
CI runs and teammates can share them through an OCI registry: `--cache-to <registry/name:tag>` pushes the results a
build used, `--cache-from <ref>` reuses them (see [docs/CLI.md](docs/CLI.md#registry-cache)).

## CLI

```
sitefile build [context] [-o dist] [--format directory|zip|tar|tgz|wbn|oci|car|html|mhtml|warc|swbn|wacz|epub]
               [--base-url URL] [--compression gzip|none]
               [--build-arg K=V | --build-arg K] [--build-arg-file vars.json|.yaml|.env] [--force]
               [--frozen-lockfile | --update-lock] [--strict-pins] [--allow-http] [--allow-private-network]
               [--allow-hardlinks] [--allow-exec name[=/abs/path]]... [--allow-plugin name]... [--allow-plugins]
               [--no-cache] [--cache-from registry/name:tag]... [--cache-to registry/name:tag] [--watch] [--target stage] [--profile trace.json]
sitefile validate [context] [--json] [--target stage]
sitefile inspect  [context] [--json] [--target stage]
sitefile graph    [context] [--json | --dot]   # dependency graph of imports, stages and operations
sitefile why <path> [context] [--json]         # which instructions wrote an exported file, and what overwrote it
sitefile vendor   [context] [--vendor-dir vendor/sitefile]   # download remote inputs for offline builds
sitefile outdated [context] [--json]     # compare remote imports and BASE images with their pins (read-only)
sitefile import-config netlify.toml      # a host's config (Netlify, Vercel, Firebase, Azure, wrangler, .htaccess) as _redirects/_headers
sitefile hosts [context] [--json]        # the hosts a build would contact and whether they are allowed (no fetch)
sitefile bake [targets...] [-f sitefile.bake.yaml] [--print [--json]] [-j n]   # build several variants

# images and servers (see below and docs/CLI.md)
sitefile build [context] -t name[:tag]        # also store the build as an image
sitefile build [context] -t name[:tag] --platform linux/amd64,linux/arm64   # one image index for both platforms
sitefile images | image inspect|diff|prune | tag | rmi | save
sitefile cache info | cache prune [--older-than days]   # TRANSFORM result cache
sitefile cache du                                       # cache sizes; SITEFILE_CACHE_MAX bounds them (default 1G)
sitefile serve [-d] [--name n] [-p [host:]port] [--spa] <image|./dir|site.zip|bucket:name>
sitefile bucket create|ls|rm <name> | put|get|rm <name>/<path> | snapshot <name> -t <tag> | restore <tag> <name>   # mutable named file trees
sitefile serve --watch [-p [host:]port] [--spa] [context]   # build in memory, serve, live reload
sitefile servers [-a] | server stop|rm [-f]|restart|logs [-f] <name>
sitefile up | down | ps [-f sitefile.servers.yaml] [name…]   # several servers from one file, like docker compose
sitefile up -f compose.yaml [--profile name] [--strict] [--env-file path] [service…]   # or from a Compose file: sites come up, the rest is left for a container engine
sitefile up --export compose                        # print a servers file as a Compose file
```

`--target <stage>` (like `docker build --target`) stops after a named stage and exports that stage's whole
tree, in the EXPORT format but without the EXPORT path or `_redirects`/`_headers`; an unknown name is a usage
error listing the stages. See [docs/CLI.md](docs/CLI.md#build-target---target-stage).
`sitefile graph` and `sitefile why` are described in [docs/CLI.md](docs/CLI.md#explaining-a-build-graph-and-why).

## Variants: `sitefile bake`

Like `docker buildx bake`, `sitefile bake` builds several variants of a site (locales, staging and production)
from one bake file, `sitefile.bake.yaml` (or `.yml`, `.json`), with the outputs side by side:

```yaml
groups:
  default: [site]
targets:
  site:
    matrix:                         # one target per combination: site-en-staging, site-en-production, ...
      locale: [en, fr]
      env: [staging, production]
    arg-files: ["env/${env}.env"]   # ${name} is a matrix value
    args: {LOCALE: "${locale}"}
    output: dist/${env}/${locale}
```

```bash
cd examples/bake && sitefile bake       # four builds, up to 4 at a time (-j), sharing the TRANSFORM cache
sitefile bake --print                   # the resolved targets (--json for tools), without building
```

Targets also take `context`, `file`, `target` (a stage), `format`, `tags` and `inherits`. Every target runs even
when one fails (then the exit code is 1); outputs that overlap or a tag used twice are refused before anything is
built. See [docs/CLI.md](docs/CLI.md#variants-sitefile-bake).

## Recipe file name

Without `-f`, the recipe is the first existing name of `["Sitefile"]`. `SITEFILE_RECIPE_NAMES=Stockerfile,Sitefile` changes the list for a CLI run; programs that embed the library call `setRecipeNames` (TypeScript) or `sitefile::set_recipe_names` (Rust). See [docs/CLI.md](docs/CLI.md#which-file-is-the-recipe).

## Watch mode

```bash
sitefile build --watch examples/hello     # rebuild dist/ whenever the context, Sitefile or a --build-arg-file changes
sitefile serve --watch examples/hello     # build in memory, serve on 127.0.0.1, reload open pages after each rebuild
```

Rebuilds are debounced (100 ms) and changes made during a build become one follow-up build. The output
directory, `.git`, `Sitefile.lock` and the store are not watched. A failed rebuild prints the error and keeps the
last good output (exports are swapped in atomically; `serve --watch` keeps serving the last good build). Live
reload is a small script added to HTML responses only under `serve --watch` (or `serve --reload`, which
reloads pages left open after a server restart), listening on the reserved
`/__sitefile/reload` event stream; it is never written to exports. Rebuilds are incremental: steps whose inputs
are unchanged (by content digest) are reused from the previous build, in memory, and the result is identical to a
clean build (`SITEFILE_NO_INCREMENTAL=1` turns it off). See [docs/CLI.md](docs/CLI.md#watch-mode).

## Profiling a build

```bash
sitefile build examples/blog --profile trace.json   # open in ui.perfetto.dev or chrome://tracing
```

`--profile` writes a Chrome trace of the build: parsing, each import, plugin start, stage, operation, TRANSFORM call
(with its cache hit or miss), the BASE pull and the export, so slow steps stand out. See
[docs/CLI.md](docs/CLI.md#profiling---profile).

## Images and servers

Builds can be kept in a local, Docker-like **image store**, which is a standard
[OCI image layout](https://github.com/opencontainers/image-spec/blob/main/image-layout.md)
in `$SITEFILE_HOME` (default `~/.sitefile`). An image is the site's files as one
layer; its ID is the manifest digest, and building identical output gives the same ID.

```bash
sitefile build examples/hello -t hello:1          # no -o: stored only, nothing written to the context
sitefile images                                    # REPOSITORY TAG IMAGE ID CREATED FILES SIZE
sitefile save hello:1 -o hello.oci.tar             # or .zip / .tar.gz / .wbn / a directory
sitefile serve -d --name site -p 8080 hello:1      # serve it, in the background
sitefile servers; sitefile server logs site; sitefile server stop site; sitefile server rm site
```

A **bucket** is the mutable counterpart: a named tree of files in the same store, where files are put and changed
(`sitefile bucket create site; sitefile bucket put site ./dist; sitefile serve bucket:site`). A server on a bucket
follows its changes, and `sitefile bucket snapshot site -t site:1` writes an image of its current files, the image
`build` would make from a recipe that copies them. See [docs/CLI.md](docs/CLI.md#buckets).

`serve` serves GET/HEAD only on `127.0.0.1` (never `0.0.0.0` unless you ask for it in `-p`), with ETags,
correct MIME types and no directory listings; it serves `/404.html` for missing paths, `/about` from
`/about.html`, and honours the site's `_redirects` and `_headers` (exact paths and `/*` splats). `EXPORT / AS oci` (or `build -o site.oci.tar`) writes the
same OCI image without the store; on its own it contains files only, but `EXPORT / AS oci BASE nginx:alpine
AT /usr/share/nginx/html` (or `--base`) builds a runnable image on top of a pulled base, and `sitefile push` / `pull`
move images to and from any OCI registry. An image is labelled `linux/amd64` unless `--platform` says otherwise;
`--platform linux/amd64,linux/arm64` writes one image index over a manifest per platform, with the site layer
shared, so one tag runs natively on both ([docs/CLI.md](docs/CLI.md#multi-platform-images)). `--provenance` and `--sbom` attach a SLSA provenance statement and a
CycloneDX file list to the image as OCI 1.1 referrers (deterministic, pushed with it; the image ID does not change). See
[docs/CLI.md](docs/CLI.md).

## Several servers and Compose files

`sitefile up` starts several detached servers from one file, `sitefile ps` lists them and `sitefile down` stops
them. The file is a servers file (`sitefile.servers.yaml`):

```yaml
servers:
  docs:
    source: ./docs/dist       # a directory, an archive file, an image, or bucket:<name>
    publish: 8081             # [host:]port (default: 127.0.0.1 and a free port)
  app:
    source: app:1             # an image from the local store
    spa: true
```

or a **Compose file**. sitefile reads the part of Compose that means something for a site (`image`, `build`,
`ports`, `volumes`, `labels`, `profiles`, `depends_on`, with anchors, `${VAR}` interpolation, `.env`, `include`
and `extends`), serves the services that are sites, and names the ones it leaves, so one file can describe a
project that has both sites and containers:

```yaml
# compose.yaml
services:
  docs:
    image: nginx:alpine                   # what docker compose runs; sitefile serves the folder itself
    volumes: ["./docs:/usr/share/nginx/html:ro"]
    ports: ["8081:80"]
    labels:
      dev.sitefile.site: "true"           # this service is a site
  db:
    image: postgres:16                    # not a site
```

```
$ sitefile up -f compose.yaml
Started docs (3f2a…) serving /work/docs at http://127.0.0.1:8081/
Left for a container engine: db (image postgres:16)
$ sitefile down -f compose.yaml
```

A service is a site when its `dev.sitefile.site` label says so, or when its image is a site image of the local
store, its `build` context holds a recipe, or it has only a folder under `volumes`. `up --strict` makes a
service that is not a site an error, `up --profile <name>` selects Compose profiles, and
`up --export compose` prints a servers file as a Compose file. When both files are in a directory, the servers
file is the one read without `-f`. See [docs/CLI.md](docs/CLI.md#several-servers-up-down-ps).

## Serving without a socket: the site handler

What `serve` answers for a request (clean URLs, `/404.html`, `_redirects`, `_headers`, ETags, ranges, `--spa`)
is also a function, for places where there is no port to listen on: a service worker, Deno, Bun or an edge
runtime, another HTTP server, or a test.

```ts
import { createSiteHandler } from '@johnhenry/sitefile/site-handler';   // no node: module in its graph

const bytes = new TextEncoder().encode('<h1>Hi</h1>');
const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
const digest = 'sha256:' + [...hash].map((b) => b.toString(16).padStart(2, '0')).join('');   // the ETag is made of it
const files = new Map([['/index.html', { bytes, digest }]]);
const tree = {                                                           // a SiteTree: any object with these four
  get: (path) => files.get(path),
  isFile: (path) => files.has(path),
  isDirectory: (path) => path === '/',
  entries: () => files.entries(),
};
const handler = createSiteHandler(tree, { spa: true });                  // (request: Request) => Promise<Response>
const response = await handler(new Request('https://site.test/'));
```

The handler has no listener, no authentication and no access log: `sitefile serve` adds those around it. The Rust
crate has the same function as `sitefile::server::handle_site_request`. Options, the proxy policy and what stays
outside are in [docs/CLI.md](docs/CLI.md#the-site-handler).

## Building without a file system: the build core

The build itself is a function too: `@johnhenry/sitefile/build-core` builds a recipe from files the host passes in,
with no `node:` module in its graph, so a web page or a service worker can run `sitefile build` itself. It runs the
CLI's own parser, planner and stage runner, so the output is the files `sitefile build` writes, byte for byte, and
`ociImage` packs them as the OCI image `--format oci` writes.

```ts
import { buildFromContext, ociImage } from '@johnhenry/sitefile/build-core';   // no node: module in its graph

const { output, warnings } = await buildFromContext({
  context: {
    Sitefile: 'FROM scratch\nCOPY site/ /\nREDIRECT /old /new.html\nEXPORT /\n',
    'site/index.html': '<h1>Home</h1>',
    'site/new.html': '<p>new</p>',
  },
});
```

What only a host has comes in through optional hooks: `checkExternal` (CHECKLINKS --external), `fromImage` (`FROM
image`), `brotli` (PRECOMPRESS br) and `hash` (the digests). Without one, and for IMPORT, PLUGIN, TOOL and an OCI BASE,
the build fails with `E_UNSUPPORTED`; the core never runs a plugin. The details are in
[docs/CLI.md](docs/CLI.md#building-without-a-file-system-the-build-core).

## With Docker

sitefile builds OCI images, so it fits next to Docker rather than replacing it: `EXPORT / AS oci BASE
nginx:alpine` gives an image Docker runs, a files-only image is a `COPY --from=` stage for a Dockerfile, and both
tools share registries and credentials. Since 0.0.10 there is also a BuildKit frontend, so a machine with Docker
and no sitefile builds a recipe whose first line is `# syntax=ghcr.io/johnhenry/sitefile-frontend:<version>`:

```bash
docker build -f Stockerfile -t mysite .
```

The image BuildKit writes holds the same files as the CLI's but not the same layer bytes or image ID; the
frontend's export mode gives the CLI's bytes. Pulling the frontend without a login needs its `ghcr.io` package to
be public; until it is, build the frontend image from a checkout. See
[docs/DOCKER.md](docs/DOCKER.md#6-docker-build-with-only-docker-installed-the-buildkit-frontend).

## Export formats

```bash
sitefile build examples/hello --format zip     # examples/hello/dist.zip
sitefile build examples/hello -o hello.tar.gz      # format from the extension
sitefile build examples/hello --format wbn --base-url https://example.com/
sitefile build examples/hello -o hello.wbn.gz --base-url https://example.com/   # gzip(Web Bundle)
```

Archives are reproducible: sorted entries, fixed timestamps (or `SOURCE_DATE_EPOCH`),
uid/gid 0, modes 0644/0755. See [docs/LANGUAGE.md](docs/LANGUAGE.md#export-formats).

## Rust implementation

`rust/` is a full port, maintained alongside the TypeScript version and checked
against it by `node conformance/run.mjs` (identical output on every example and
case). The Rust binary is the shipped product. TypeScript is the reference
specification and the library API, and both get every feature (see
[docs/RUST.md](docs/RUST.md#roles-decided-in-82)). It starts in ~4 ms instead of ~70 ms and is 1.3–2× faster on large
sites, with a fraction of the memory; see [docs/RUST.md](docs/RUST.md) and
[bench/README.md](bench/README.md).

```bash
(cd rust && cargo build --release) && rust/target/release/sitefile build examples/blog
```

## Editor support

Highlighting works on its own; the language features (diagnostics,
completion, hover, go to definition, references, rename, outline) come from
the Rust binary's language server, `sitefile lsp`
([docs/LSP.md](docs/LSP.md)), so put it on `PATH` (a
[prebuilt binary](#prebuilt-binaries) or `cargo install --path rust`) or
point the editor at it.

- **VS Code**: [editors/vscode/](editors/vscode/), a TextMate grammar plus a
  language client that starts `sitefile lsp` (`sitefile.server.path`). Not
  on the Marketplace; download `sitefile-vscode-<version>.vsix` from a
  [release](https://github.com/johnhenry/sitefile/releases) and
  `code --install-extension sitefile-vscode-<version>.vsix`, or build it
  (`cd editors/vscode && npm install && npm run package`).
- **Zed**: [editors/zed/](editors/zed/), tree-sitter highlighting and the
  `sitefile-lsp` language server; **zed: install dev extension** on
  `editors/zed`.
- **Neovim**: [editors/neovim/](editors/neovim/), tree-sitter queries and a
  `vim.lsp.config` snippet for `sitefile lsp`.
- **Helix**: [editors/helix/](editors/helix/), queries and a `languages.toml`
  with the grammar and the `sitefile-lsp` server.

The grammar behind Zed, Neovim and Helix is
[editors/tree-sitter-sitefile/](editors/tree-sitter-sitefile/). Without an
extension, `"files.associations": { "Sitefile": "dockerfile" }` is a usable
stopgap in VS Code.

## Docs

- [docs/CLI.md](docs/CLI.md) — every command, the image store layout, reference grammar
- [docs/LANGUAGE.md](docs/LANGUAGE.md) — syntax and the exact semantics chosen for v0.1
- [docs/RUST.md](docs/RUST.md) — the Rust port: layout, parity checks, known differences
- [docs/LSP.md](docs/LSP.md) — the language server for editors (`sitefile lsp`, Rust binary)
- [docs/PLUGINS.md](docs/PLUGINS.md) — writing renderer plugins, and the sandbox
- [docs/DOCKER.md](docs/DOCKER.md) — sitefile next to Docker: site images Docker runs, Dockerfile stages, shared registries, and `docker build` of a recipe with only Docker installed (the BuildKit frontend)
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — invariants and module layout
- [docs/design/attachments.md](docs/design/attachments.md) — design note: serve-time attachments or the gateway pattern (#341); a decision, not a feature that exists
- [frontend/README.md](frontend/README.md) — the BuildKit frontend's source
- [examples/README.md](examples/README.md) — what each example shows
- [CHANGELOG.md](CHANGELOG.md) — every release
- [docs/MILESTONES.md](docs/MILESTONES.md), [docs/TASKS.md](docs/TASKS.md)
- [AGENTS.md](AGENTS.md) — the verification loop and rules for anyone (human or agent) changing this repo

## Development

```bash
npm ci
npm test                 # compile with tsc, then run node:test suites
npm run typecheck
(cd rust && cargo build --release && cargo test --release)
npm run conformance      # both implementations on every example and case
```

From a clone, `node lib/src/cli.js` runs the TypeScript CLI after `npm run build`.
See [AGENTS.md](AGENTS.md) for the full verification loop CI runs.

### Requirements

The TypeScript side alone needs no Rust: `npm ci`, `npm run typecheck`,
`npm test` and `npm run examples` run with Node and the tools in the first
two rows.

| Need | Required? | Used by | When missing |
|------|-----------|---------|--------------|
| Node.js 26 or later, and npm | required | everything (`engines.node`; CI runs Node 26 on `ubuntu-latest`) | — |
| `mkfifo` and `ps` | required for `npm test` and `cargo test` | `test/bucket.test.ts`, `test/watch.test.ts` and `rust/tests/bucket.rs`, `rust/tests/watch.rs` make a named pipe; the leak guard and the identity tests list processes | the named-pipe tests fail with `mkfifo ENOENT`; without `ps` the leak guard finds nothing |
| `openssl` | optional for `npm test`, required for `npm run conformance` | throwaway certificates for the TLS tests (`test/helpers/tls.ts`, `rust/tests/cli.rs`) and the conformance network cases | the TLS tests skip with "openssl not found on PATH" |
| `git`, `tar`, `unzip` | optional | `test/git.test.ts` and the archive checks in `test/export-formats.test.ts` | those tests skip and say which tool is missing |
| Rust 1.86 or later (`cargo`), and a C compiler | required for `rust/` | `cargo build --release` and `cargo test --release` in `rust/` (`rust-version` in `rust/Cargo.toml`). `rust/build.rs` compiles the vendored Brotli encoder, and `ring` compiles C too. `cargo fmt` and `cargo clippy` need the `rustfmt` and `clippy` components | nothing in `rust/` builds, and `npm run conformance` cannot run: it compares the TypeScript CLI with `rust/target/release/sitefile` |
| Docker or Podman | optional | the `engine:` tests; `test/frontend.test.ts` needs Docker with buildx | those tests skip |
| `skopeo`, `crane`, `oras`, `umoci` or a running Podman | optional | the external OCI validators test in `test/oci.test.ts` | it skips |
| Go, with `dump-bundle` installed | optional | two Web Bundle cross-checks (`test/export-formats.test.ts`, `test/wbn-reader.test.ts`). `frontend/` is a Go module (`go 1.26.8`) built inside Docker | they skip |

The editor packages have their own `npm ci && npm test`
(`editors/vscode`, `editors/tree-sitter-sitefile`); `tree-sitter test`
compiles the grammar, so it needs the C compiler as well.

On NixOS the nixpkgs attributes are `coreutils procps openssl git gnutar unzip cargo rustc rustfmt clippy gcc`.

## Adding a new plugin

A plugin is a custom renderer that `TRANSFORM` calls. Write one ES module in its
own folder that exports `transform(request)` and returns the bytes of the output
file (or `{ files }` for several), declare it with `PLUGIN`, and allow it when you
build:

```js
// plugins/upper/upper.mjs
export const apiVersion = 1;
export async function transform(request) {
  return { bytes: (request.input?.text ?? '').toUpperCase() };
}
```

```
PLUGIN upper FROM ./plugins/upper/upper.mjs
TRANSFORM ./title.txt WITH upper TO /title.txt
```

```bash
sitefile build --allow-plugin upper
```

A WebAssembly plugin that imports nothing needs no flag. The request shape, the
directory form (one call per file), the ABI for `.wasm` plugins, caching and the
first-party image plugin are in [docs/PLUGINS.md](docs/PLUGINS.md); a complete
example is `examples/motion/`. Run an external program instead with `TOOL` and
`--allow-exec` (same document).

## Security model

A Sitefile can come from someone else (a Git URL, a theme image, a shared
stage), so building one is treated as running untrusted input. Templates,
imports and WebAssembly plugins are data; JavaScript plugins and external
tools are code, and run only when you name them on the command line.

**What sitefile guarantees:**

- **Local reads stay inside the build context.** No `..`, absolute paths or
  symlinks out; hard-linked files are refused (`E_HARDLINK`) unless
  `--allow-hardlinks`, since a hard link can alias a file outside the context.
  A `.sitefileignore` (gitignore-style subset) at the context root excludes files
  from directory copies; explicitly named files are never ignored.
- **Remote imports are `https:` only, to public addresses only** — checked at
  connect time and on every redirect (SSRF), size- and time-limited, never
  decompressed or executed. `--allow-http` and `--allow-private-network` are the
  only ways to widen this. An explicit proxy (`--proxy` / `$SITEFILE_PROXY`;
  `HTTP(S)_PROXY` is never read) does not widen it either: sitefile resolves and
  checks the target itself before handing it to the proxy. `--allow-hosts` and
  `--deny-hosts` narrow it further, on every hop
  ([docs/CLI.md](docs/CLI.md#network-proxy-host-rules-and-timeouts)).
- **Strict network mode is opt-in.** With `--network strict` (or
  `SITEFILE_NETWORK=strict`) a build contacts only hosts you list with
  `--allow-hosts`, none when you list none. A refused host fails with
  `E_HOST_BLOCKED` naming the flag to add, also as `needs` in the library
  error and in `--json` output, so a tool can ask before allowing it.
  `sitefile hosts` lists the hosts a build needs before any is contacted. A
  vendored build with pinned, stored images contacts nothing
  ([docs/CLI.md](docs/CLI.md#strict-network-mode)).
- **Pins are enforced.** Unpinned URLs are recorded in `Sitefile.lock` and must
  match on later builds; `--strict-pins` refuses any remote import or BASE image
  that is not pinned (`INTEGRITY`, `@sha256:` or a lockfile entry).
- **Git imports run no `git`.** `IMPORT … FROM git+https://host/repo.git#ref:path`
  speaks protocol v2 over the same HTTPS client and policy, checks every object's
  SHA-1, records the commit in `Sitefile.lock`, keeps symlinks inside the tree and
  refuses submodules ([docs/LANGUAGE.md](docs/LANGUAGE.md#git-sources-githttps)).
- **Secrets go only where they are sent.** `--secret id=token,env=API_TOKEN` with
  `IMPORT … SECRET token AS BEARER` (or `AS HEADER X-Api-Key`) sends the secret
  only to that import's own origin, and never into the output, caches,
  `Sitefile.lock`, vendor files, provenance, traces or messages. In strict mode a
  secret is sent only to a host that `--allow-secret-host <id>=<host>` names.
- **Nothing executes unless you allow it by name.** A JavaScript `PLUGIN` runs
  only with `--allow-plugin <name>`, in its own Node process under Node's
  permission model (read access to its own folder only, no writes, network,
  processes or environment) with a heap limit (`--plugin-memory`, default
  1 GiB), on a Node you can name with `--node` (checked to be at least Node 26
  and printed); a `TOOL` runs only with `--allow-exec <name>`, argv
  only, no shell, scrubbed environment. The Sitefile cannot allow itself. A
  JavaScript plugin's `INTEGRITY` pins its whole folder (everything it can
  read), a wasm plugin's its module. A WebAssembly plugin must import nothing (checked before the build starts) and
  runs with a time and memory limit, so it needs no flag
  ([docs/PLUGINS.md](docs/PLUGINS.md#trust-model---allow-plugin)).
- **`serve` answers only local names.** A request whose `Host` is not
  `localhost`, `*.localhost` or an IP address is refused (`403`), so a web page
  that DNS-rebinds its name to `127.0.0.1` cannot read a local server;
  `--allowed-host` adds names ([docs/CLI.md](docs/CLI.md#site-servers)).
- **Caches are trusted.** A TRANSFORM cache hit (local, or from
  `--cache-from <registry>`) is used as if the plugin had returned it, and the
  Rust build loads compiled wasm modules from `$SITEFILE_HOME/cache/wasm` as
  native code (kept `0700`/`0600`). Only pull caches from registries you
  trust; `--no-cache` skips them
  ([docs/PLUGINS.md](docs/PLUGINS.md#what-sitefile-trusts-as-is)). JavaScript
  plugins say whether they are deterministic with `export const cache =
  true|false`; one that says neither is cached with a warning.
- **Sharing a server with `--auth`** keeps people who lack the password out
  (basic authentication on every request, passwords stored only as PBKDF2
  verifiers). It does not hide the traffic: over plain HTTP on a LAN the
  password and the pages travel in the clear, so use it on networks you trust.
- **No silent overwrites.** Writing different content to an existing path fails
  unless `--overwrite` is given. Two output paths that differ only in case
  (`/A.html`, `/a.html`) always fail (`E_PATH_COLLISION`), and every path is
  Unicode NFC, so a build gives the same files and image IDs on macOS, Windows
  and Linux.
- **Exports are atomic.** A directory export is staged in a temporary sibling and
  swapped in; a non-empty destination outside the context is only replaced with
  `--force`. Archive exports (`zip`, `tar`, `tgz`, `wbn`) write one file via a
  temporary sibling and rename; `--out` may not be the context, its parent, root
  or home, nor a directory or symlink, and an existing file outside the context
  needs `--force`.
- **Offline builds are verified.** `sitefile vendor` stores every remote import
  (and the BASE image's blobs) under `vendor/sitefile/` by content digest; builds
  then read them from there, verified, with no network access
  ([docs/LANGUAGE.md](docs/LANGUAGE.md#vendoring-sitefile-vendor)).
- **`sitefile serve` listens on `127.0.0.1`**, GET/HEAD only, no directory
  listings, unless `-p` names another address.
- **`serve` proxies only where you allow it.** A `_redirects` proxy rule (200
  to a URL) in a site you serve reaches only hosts in `--allow-hosts`; others
  get a `502` naming the flag. `--proxy /api=url` is allowed by being written.
  Both follow the build fetch policy above and never forward cookies or
  `Authorization` ([docs/CLI.md](docs/CLI.md#site-servers)).

**What is still yours:**

- **What you allow is trusted code.** Node calls its permission model a "seat
  belt" for trusted code, not a defence against deliberately malicious code.
  `--allow-plugin`/`--allow-plugins` on a Sitefile you did not write runs its
  author's JavaScript on your machine; `--allow-exec` runs a program on your
  `PATH` with the arguments the Sitefile chose. Read them first.
- **The content of what you build.** `RENDER --escape=html` escapes template
  values; `${x|raw}` and templates without it do not. Markdown and data you
  import from elsewhere end up in your pages as written.
- **Unpinned remote content.** The lockfile catches a change; it does not tell
  you whether the first version you locked was the one you meant. Use
  `INTEGRITY`, `@sha256:` and `--strict-pins` for builds that must be
  reproducible.
- **Web Bundles are unsigned unless you sign them.** `EXPORT … AS wbn` writes an
  unsigned b2 bundle. `EXPORT … AS swbn KEY <secret-id>` writes a Signed Web
  Bundle (for an Isolated Web App) with the Ed25519 key you pass as a
  `--secret`; keeping that key is yours.
- **Which hosts an open build contacts.** The default network mode is `open`:
  a Sitefile you did not write may make the build contact any public HTTPS
  host its author chose (telling it your IP address and when you build),
  clone Git repositories and pull registry images, and send a `--secret` you
  supplied to the host its `IMPORT … SECRET` names. Use `--network strict`
  with `--allow-hosts` (and `--allow-secret-host`) for builds you did not
  write.
- **Widening flags are yours to justify.** `--allow-http`,
  `--allow-private-network`, `--allow-hardlinks`, `--force` and `serve -p
  0.0.0.0:…` each turn off one of the guarantees above for that build.

## Family

sitefile is the build orchestrator of the @johnhenry family's static tools. It
runs the pipeline (pinned imports, stages, templates, sandboxed plugins, checks,
exports); its siblings write file trees in code and serve the result. It has no
runtime dependency on either: they meet at file formats, a directory, a zip or
a `.wbn` Web Bundle.

- **[`@johnhenry/fileable`](https://github.com/johnhenry/fileable)** -- writes
  file trees in JSX (`Dir`, `File`, `Rm`), for scaffolding and codegen. A
  fileable build's output is an ordinary sitefile input. Neither package
  depends on the other.
- **[`@johnhenry/packfile`](https://github.com/johnhenry/packfile)** -- the
  family's Web Bundle reader and in-memory server. It reads what `EXPORT … AS
  wbn` writes and serves it as a `(Request) => Response` handler.
  `@johnhenry/packfile` is a devDependency here for
  `test/packfile-interop.test.ts` only.

### Working together: what works today

Checked on 2026-11-07 against the npm releases (`@johnhenry/sitefile` 0.0.0,
`@johnhenry/fileable` 0.1.1, `@johnhenry/packfile` 0.2.0) and each
repository's `main`. "Fixed on main, in the next release" means merged but
not published at that date: the npm versions named still behave as the rest of
that row says. The sitefile fixes marked that way have since been released
(#143 and #144 in 0.0.1, #141 in 0.0.4); the fileable and packfile rows have
not been checked again since.

| From | To | How | Status |
| --- | --- | --- | --- |
| fileable, loose output | sitefile | `COPY ./generated/ /` | Works |
| fileable, `encode="zip"` | sitefile | `IMPORT gen FROM ./site.zip AS tree`, then `COPY gen:/ /` | Works (same output as loose) |
| fileable, `encode="wbn"` | sitefile | `IMPORT … AS tree` | **Fixed on main, in the next release:** `AS tree` reads the gzip around the Web Bundle ([#141](https://github.com/johnhenry/sitefile/issues/141)); 0.0.3 and earlier fail with `gzip content is not a tar archive` |
| fileable tree, rendered during a build | Sitefile | a JavaScript `TRANSFORM` plugin calling fileable's in-memory `toFiles()` | An example on main, not part of the npm package: [`examples/fileable/`](examples/fileable/) ([#145](https://github.com/johnhenry/sitefile/issues/145)). fileable is vendored into the plugin folder; `cmd`, local `src=` and `env://` fail with `E_PLUGIN` |
| sitefile, `EXPORT / AS wbn BASE <url>` | packfile | `fromWebBundle(buffer, { baseURL })` from `@johnhenry/packfile/web-bundle`, then `createRouter(files)` | Works; tested here (`test/packfile-interop.test.ts`), and packfile's own tests read a bundle written by sitefile 0.0.0 |
| sitefile `.wbn` | packfile `fromArchive()` | with 0.0.0 / 0.2.0: gzip it, and export with `BASE https://packfile.invalid/` | Works with that workaround. **Fixed on main, in the next release:** `EXPORT … AS wbn COMPRESSION gzip` (or `-o site.wbn.gz`) writes the gzip ([#143](https://github.com/johnhenry/sitefile/issues/143)), and `fromArchive()` takes a `baseURL` or the origin of the bundle's primary URL, so any `BASE` reads back ([packfile#18](https://github.com/johnhenry/packfile/issues/18)) |
| sitefile `HEADER` / `REDIRECT` | packfile `createWebBundleRouter()` | -- | **Not applied in 0.0.0:** only the `/_headers` and `/_redirects` files are in the bundle. **Fixed on main, in the next release:** each response carries its HEADER values, and exact-path 301/302/303/307/308 REDIRECTs are 3xx responses with `location` ([#144](https://github.com/johnhenry/sitefile/issues/144)). Splats, `200` rewrites and `404` rules stay in `/_redirects` only |
| packfile `toArchive()` | sitefile | `IMPORT … AS tree` | **Fixed on main, in the next release** (same as fileable's `.wbn`, [#141](https://github.com/johnhenry/sitefile/issues/141)); tested here (`test/packfile-interop.test.ts`) |

Gotchas when serving a Sitefile bundle with packfile:

- **Pass `createRouter()` a path string for non-ASCII paths.** A `Request`
  for `/docs/ünï/page.html` returns 404 because the pathname isn't
  percent-decoded; the string `"/docs/ünï/page.html"` works
  ([packfile#20](https://github.com/johnhenry/packfile/issues/20)).
- **`fromWebBundle` skips the bundle's entry at the bare base URL.** sitefile
  stores the index page there as well as at `/index.html`; you get it from
  `index.html`.
- **The `baseURL` you pass to `fromWebBundle` must be the `BASE` you exported
  with.** Entries under any other origin are skipped, so the wrong base reads
  back as an empty map, without an error. packfile's `fromArchive()` on its
  main branch (next release) defaults to the origin of the primary URL, which
  sitefile writes only when the site has `/index.html`; with a `BASE` that has
  a path (`https://site.example/blog/`), the keys start with `blog/` unless you
  pass that `baseURL`.
- **HEADER and REDIRECT need `createWebBundleRouter()`** (on main, next
  release): `createWebBundleRouter(new wbn.Bundle(bytes), { baseURL })` serves
  each exchange's own status and headers. `createRouter()` serves a files map,
  so it answers with the files only.

## License

[MIT](LICENSE)
