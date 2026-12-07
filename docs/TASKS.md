# Tasks

Checked items are implemented and covered by tests (`npm test`).

## M0 — Executable vertical slice
- [x] Logical-line scanner: continuations, comments, quoting, escapes, `${NAME}` interpolation, accurate line/column spans (`test/language.test.ts`)
- [x] Parser to a typed AST for FROM, ARG, LET, IMPORT, COPY, RENDER, EXPORT; `RUN` and future instructions rejected (`test/language.test.ts`)
- [x] Semantic validator: FROM/EXPORT placement, definitions before use, duplicate names, unknown import refs (`test/language.test.ts`)
- [x] Planner: evaluate ARG (typed, `--build-arg`) and LET, normalize paths, classify sources (`test/build.test.ts`)
- [x] Immutable `Tree` with deterministic owners and conflict policy (`--overwrite`) (`test/build.test.ts`)
- [x] Local context sandbox: traversal, absolute paths, symlink escapes, cycles, ignore list (`test/local.test.ts`, `test/build.test.ts`)
- [x] COPY file/directory and trailing-slash semantics (`test/build.test.ts`)
- [x] RENDER with `--escape=html|none`, template error positions (`test/render.test.ts`, `test/build.test.ts`)
- [x] Atomic directory export with safe replacement rules (`test/exporter.test.ts`, `test/cli.test.ts`)
- [x] CLI: `build`, `validate`, `inspect` (`test/cli.test.ts`)
- [x] Acceptance: `examples/hello` → `dist/index.html` + `dist/style.css` (`test/cli.test.ts`)

## M1 — Remote inputs
- [x] IMPORT local files and directories, `AS file|text|json|tree` (`test/build.test.ts`)
- [x] HTTPS fetcher: https-only default, credential rejection, connect-time SSRF checks, manual redirects re-checked per hop, size limit, timeout, no decompression (`test/https.test.ts`, `test/netpolicy.test.ts`)
- [x] `INTEGRITY sha256:` pins (`test/build.test.ts`)
- [x] `Sitefile.lock`: record, drift detection, `--frozen-lockfile`, `--update-lock` (`test/lockfile.test.ts`, `test/build.test.ts`)
- [x] Acceptance: pinned remote fixture copied into output (`test/build.test.ts`, served from a local test server)
- [x] Text and JSON imports readable from templates (`${name}`, `${name.a.0.b}`) — an early slice of M3

## Next

Open work is tracked as GitHub issues in `johnhenry/sitefile`:

- [x] #1 `FROM <local tree>` and multi-stage `FROM … AS name` (M2) (`test/language.test.ts`, `test/build.test.ts`, `test/cli.test.ts`)
- [x] #2 `COPY --from=<stage>` (M2), also `RENDER --from` (`test/build.test.ts`)
- [x] #3 Remote tree imports (archives, with decompression-ratio limits) (`test/archive.test.ts`, `test/build.test.ts`)
- [x] #4 `.sitefileignore`
- [x] #5 Export check-then-swap race: parent and destination dev/ino re-validated before and after the swap (`test/exporter.test.ts`)
- [x] #6 Hard links to files outside the context
- [x] #7 TLS test fixture for `fetchRemote`
- [x] #17 Export formats: `EXPORT ... AS zip|tar|tgz|wbn [BASE url]`, `--format`, `--base-url`; deterministic archives and an unsigned Web Bundle (`test/export-formats.test.ts`)
- [x] Inline content: `COPY <<EOF` and `RENDER <<EOF … TO` heredocs (`test/inline.test.ts`, `test/cli.test.ts`, `examples/inline/`)
- [x] #16 Blog support: `IMPORT … AS markdown` with frontmatter, `SORT BY`, `RENDER … FOR`, template `${#each}` / `${#if}` / `|raw` (`test/blog.test.ts`, `test/markdown.test.ts`, `test/frontmatter.test.ts`, `examples/blog/`)
- [x] #20 Data imports: `AS yaml`, `AS csv`, `AS wbn`, Web Bundles via `AS tree`, JSON/YAML directory collections, `SORT BY` on any list (`test/data-imports.test.ts`, `test/yaml.test.ts`, `test/csv.test.ts`, `test/wbn-reader.test.ts`, `examples/data/`)
- [x] `--build-arg-file` (.json, .yaml, .env) and `--build-arg NAME` from the environment (`test/build-args.test.ts`)
- [x] #22 Custom renderers: `PLUGIN` + `TRANSFORM` in a `--permission` sandbox (`test/plugins.test.ts`, `test/motion-plugin.test.ts`, `examples/motion/`)
- [x] #30 Allow-listed exec adapter: `TOOL` + `TRANSFORM … ARGS`, `--allow-exec` (`test/exec-tool.test.ts`, incl. an ffmpeg clip when ffmpeg is installed)
- [x] #31 TRANSFORM result cache in `$SITEFILE_HOME/cache/transform`, lazy plugin start, `--no-cache`, `cache info|prune`, `export const cache = false` (`test/transform-cache.test.ts`)
- [x] #74 Bounded caches: `SITEFILE_CACHE_MAX` (default 1 GiB, `0` off) LRU-evicts TRANSFORM results, wasm modules, untagged images and unused blobs after each build (never tagged images), mtime recency with grace periods, `cache du|ls`, `cache prune --max-size` (`test/cache-limit.test.ts`, `rust/src/cache_limit.rs`)
- [x] #23 Local image store (an OCI image layout): `build -t`, `images`, `image inspect|diff|prune`, `tag`, `rmi`, `save`, reference grammar, lock file, digest verification (`test/store.test.ts`)
- [x] #24 Site servers: `serve [-d]`, `servers`, `server stop|rm|logs|restart`; `node:http` server with ETag/304, SPA fallback, traversal rejection (`test/server.test.ts`)
- [x] `EXPORT ... AS oci [AT root]`, `--oci-root`, `--platform`: reproducible single-layer OCI image, archive and layout (`test/oci.test.ts`)
- [x] #28 Registry `push` / `pull` over the OCI distribution spec: token/Basic auth, Docker config + credential helpers, digest-verified streaming pulls, blob existence checks and mounts, redirect/SSRF policy (`test/registry.test.ts`, `test/engine.test.ts`)
- [x] #29 Runnable images: `EXPORT / AS oci BASE <image>` / `--base`, base config and layers preserved, base digest in `Sitefile.lock` `images` (`test/registry.test.ts`, `test/engine.test.ts`)
- [x] OCI exports name the image the way `docker save` does (`io.containerd.image.name` + tag in `ref.name`) so `docker load` finds it by name (`test/oci.test.ts`, `test/engine.test.ts`)
- [x] #34 WebAssembly plugins: `PLUGIN x FROM ./x.wasm`, import-free ABI v1, worker + timeout, Rust example (`test/wasm-plugins.test.ts`, `examples/wasm/`)
- [x] #72 JavaScript PLUGINs need `--allow-plugin name` / `--allow-plugins` (wasm plugins need no flag) (`test/plugins.test.ts`, `rust/tests/cli.rs`, `conformance/cases/*plugin*`)
- [x] #37 Rust port (`rust/`), conformance suite (39/39 when it landed; `npm run conformance` prints today's count), comparison benchmarks (`bench/`)
- [x] #99 Link checking: `CHECKLINKS [--warn] [--external]`, file and line per broken link, clean URLs, directory indexes and REDIRECT sources count, external links only with `--external` and the network policy (`test/checklinks.test.ts`, `rust/tests/checklinks.rs`, `conformance/cases/*checklinks*`, `examples/blog/`)
- [x] #98 Asset fingerprinting: `FINGERPRINT [--overwrite] <pattern>… [MANIFEST <dest>]`, hashed names, HTML/CSS reference rewriting, `_headers`/`_redirects` follow renames, `why` shows renames (`test/fingerprint.test.ts`, `rust/src/fingerprint.rs`, `rust/tests/links.rs` + `rust/tests/fixtures/links/`, `conformance/cases/*fingerprint*`, `examples/blog/`)
- [x] #85 Build secrets: `--secret id=…,env=…|src=…` and `IMPORT … SECRET <id> AS HEADER <Name> | AS BEARER`, origin-bound, redacted from all messages (`test/secrets.test.ts`, `conformance/cases/*-secret-*`)
- [x] #91 Git sources: `IMPORT … FROM git+https://…#ref:path` and `sitefile build <git url>`; a protocol v2 client (no `git` binary), packfile and delta parsing, commits in `Sitefile.lock`, `--strict-pins`, `vendor`, `outdated` (`test/git.test.ts`, `rust/tests/repo_imports.rs`, `conformance/cases/*-git-*`)
- [x] #70 Site files: `SITEMAP`, `FEED` (Atom), `REDIRECT` / `HEADER` (`_redirects` / `_headers`); `serve` honours `/404.html`, `_redirects`, `_headers` and clean URLs (`test/site.test.ts`, `test/server.test.ts`, `rust/src/site.rs`, `conformance/cases/*site*`, `examples/blog/`)
- [x] #97 Importable stages: `IMPORT name FROM <dir>|git+https://… AS sitefile [ARG NAME=value]…`, then `FROM name+stage` / `--from=name+stage`; its own context, ARGs and namespace, nesting and cycle limits, one lockfile, `--strict-pins`, `vendor`, `outdated`, `graph`, `why`, LSP go-to-definition (`test/sitefile-import.test.ts`, `rust/tests/sitefile_imports.rs`, `conformance/cases/*sitefile-import*`, `examples/shared-stages/`)
- [x] #100 Frontmatter schemas: `IMPORT … SCHEMA <file>` (YAML/JSON; `required`, `properties` with `type` string/number/boolean/date/list, `items`, `enum`) for markdown, json, yaml and csv imports; `E_SCHEMA` names the document, key, expected and actual value (`test/schema.test.ts`, `rust/src/schema.rs`, `conformance/cases/*schema*`, `examples/blog/`)
- [x] #101 Drafts, tag pages and pagination: `IMPORT … DRAFTS true|false`, `RENDER … FOR x IN list BY key` (`{key, count, items}`), `PAGE n [FIRST <dest>]` (`{count, items, number, total, url, prev, next}`), memoized per group/page (`test/pages.test.ts`, `rust/src/pages.rs`, `conformance/cases/*pages*`, `examples/blog/`)

## After #101

From here on, finished work is recorded release by release in [CHANGELOG.md](../CHANGELOG.md), each entry with
its issue and pull request; this list is not kept complete. The most recent additions, with their tests:

- [x] #339 The site handler: `createSiteHandler` / `createSiteResponder` (`@johnhenry/sitefile/site-handler`), Rust `server::handle_site_request` / `respond_site` (`test/site-handler.test.ts`, `test/site-handler-library.test.ts`, `test/site-adapter.test.ts`, every `conformance/cases/serve-*` case through the handler alone)
- [x] #342 Multi-platform images: `--platform` with a list writes one image index over a shared site layer (`test/oci-platforms.test.ts`, `conformance/cases/net-oci-platforms*`, `err-platform-list`)
- [x] #340 Buckets: `bucket create|ls|rm|put|get|snapshot|restore`, `serve bucket:<name>`, a servers file's `source: bucket:<name>` (`test/bucket.test.ts`, `rust/tests/bucket.rs`, `conformance/cases/ok-bucket*`, `err-bucket-*`, `examples/buckets/`)
- [x] #382 The build core: `buildFromContext` / `ociImage` (`@johnhenry/sitefile/build-core`) over the stage runner the CLI build runs (`src/stages.ts`); TypeScript only (`test/build-core.test.ts`, `test/browser-safe.test.ts`)
- [x] #341 Design note on serve-time attachments (`docs/design/attachments.md`): a decision, no code
- [x] #344, #358, #359 Compose files for `up`, `down` and `ps`: site recognition and the `dev.sitefile.*` labels, `--strict`, `--profile`, `--export compose`, folder services with a stock image, YAML anchors and merge keys, `${VAR}` interpolation with `.env` and `--env-file`, names on the command line, `include` and `extends` (`test/compose.test.ts`, `test/compose-env.test.ts`, `test/yaml.test.ts`, `rust/tests/fixtures/compose/`, `conformance/cases/compose-*`, `err-compose-*`)
- [x] #343 (open until the image is public) A BuildKit frontend: `docker build` of a recipe with only Docker installed, `exportAs` in `validate --json`, the image published by `.github/workflows/release-frontend.yml` from 0.0.10 on (`test/frontend.test.ts`, `frontend/main_test.go`, `conformance/cases/validate-export-as*`)
