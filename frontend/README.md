# The BuildKit frontend

A frontend image for `docker build`: a recipe whose first line is `# syntax=<this image>` is built by sitefile
inside BuildKit, on a machine that has Docker and nothing else (johnhenry/sitefile#343).

- `main.go`: the gateway client BuildKit starts. It never reads a recipe: it runs the `sitefile` binary of the same
  image twice (`validate --json` for the plan, then `build`) and turns the result into an image, or into the files
  the CLI writes.
- `main_test.go`: its unit tests (how build arguments become CLI flags; nothing granted by default). The image
  build runs them.
- `Dockerfile`: the image, built from the repository root. No Go or Rust toolchain is needed on the host.

The image is published as `ghcr.io/johnhenry/sitefile-frontend:<version>` (and `:latest`) with each release from
0.0.10 on, by `.github/workflows/release-frontend.yml`; to build it yourself, from the repository root:
`docker buildx build -f frontend/Dockerfile -t <registry>/sitefile-frontend:<version> --push .`

What works, what does not and how the output compares with the CLI's:
[docs/DOCKER.md](../docs/DOCKER.md#6-docker-build-with-only-docker-installed-the-buildkit-frontend). The tests
against a real Docker engine are `test/frontend.test.ts`.
