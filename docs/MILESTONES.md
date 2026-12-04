# Milestones

The plan as first written, with where each milestone stands. Finished work is recorded in
[TASKS.md](TASKS.md) and, release by release, in [CHANGELOG.md](../CHANGELOG.md).

## M0 — Executable vertical slice
CLI, parser, local tree composer, ARG/LET, COPY, RENDER, EXPORT, fixture tests. Acceptance: hello example generates index.html and style.css.

Status: done.

## M1 — Remote inputs
IMPORT named local/HTTPS file resources; size limits, integrity pins, source policies, basic lockfile. Acceptance: pinned remote fixture copied into output.

Status: done.

## M2 — Trees and stages
FROM local tree, multi-stage FROM/AS, COPY --from or namespace syntax, deterministic conflict rules, symlink safety.

Status: done.

## M3 — Structured content
JSON/YAML data imports, renderer adapter, escaping rules, template partials and layouts.

Status: done, except layouts as a feature of their own: data imports (JSON, YAML, CSV, Markdown, Web Bundles),
`RENDER --escape=html` and HTML fragments imported as partials (`IMPORT … AS html`) exist; a page layout is
written as a template that includes fragments.

## M4 — Incremental reproducibility
Content-addressed store, graph scheduling, lockfile enforcement, provenance, inspect/explain.

Status: done. The image store is content-addressed, `Sitefile.lock` is enforced (`--frozen-lockfile`,
`--strict-pins`), `--provenance` and `--sbom` attest an image, and `inspect`, `graph` and `why` explain a build.
Incremental rebuilds are in memory, in watch mode (docs/ARCHITECTURE.md, "Incremental rebuilds").

## M5 — Extensibility
Plugin SDK, Git/IPFS/FTP/OCI resolvers, transforms, generate, sandboxed executable adapters.

Status: partly done. JavaScript and WebAssembly plugins (`PLUGIN`, `TRANSFORM`; docs/PLUGINS.md), external
programs (`TOOL`, `--allow-exec`), Git sources (`git+https://`) and site images as inputs (`FROM image`) exist.
There is no IPFS or FTP resolver (an IPFS CAR file is an export format only).

## M6 — Distribution
OCI import/export, BuildKit adapter.

Status: done. `EXPORT … AS oci`, the image store, `push` and `pull`, multi-platform images, and since 0.0.10 a
BuildKit frontend (`frontend/`, docs/DOCKER.md section 6).
