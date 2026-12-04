# The sitefile BuildKit frontend image (johnhenry/sitefile#343). Build it from the repository root:
#
#   docker buildx build -f frontend/Dockerfile --platform linux/amd64,linux/arm64 -t <registry>/sitefile-frontend:<version> --push .
#
# It holds two programs: the sitefile CLI (the Rust binary) and the gateway client BuildKit talks to
# (frontend/main.go). Both are compiled here, on the build machine's own architecture, for the target
# one; nothing is needed on the host but Docker.

FROM --platform=$BUILDPLATFORM golang:1.26-bookworm AS gateway
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src
COPY frontend/go.mod frontend/go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY frontend/main.go frontend/main_test.go ./
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    go vet ./... && go test ./... && \
    CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -ldflags=-s -o /sitefile-frontend .

FROM --platform=$BUILDPLATFORM rust:1-bookworm AS sitefile
ARG TARGETARCH
# The release profile's own settings by default (rust/Cargo.toml); the repository's tests lower them
# so that the image builds faster. They change how long the compiler takes, never what sitefile writes.
ARG CARGO_PROFILE_RELEASE_LTO=thin
ARG CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1
ARG CARGO_PROFILE_RELEASE_OPT_LEVEL=3
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) cpu=x86_64; deb=x86-64 ;; \
      arm64) cpu=aarch64; deb=aarch64 ;; \
      *) echo "unsupported architecture $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    rustup target add "$cpu-unknown-linux-gnu"; \
    if [ "$(uname -m)" != "$cpu" ]; then \
      apt-get update; \
      apt-get install -y --no-install-recommends "gcc-$deb-linux-gnu" "libc6-dev-$TARGETARCH-cross"; \
      rm -rf /var/lib/apt/lists/*; \
    fi; \
    echo "$cpu" > /cpu
WORKDIR /src
# rust/src/server.rs includes the live-reload client from the TypeScript sources.
COPY src/reload-client.ts src/reload-client.ts
COPY rust/ rust/
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/rust/target,sharing=locked \
    set -eu; cpu=$(cat /cpu); triple="$cpu-unknown-linux-gnu"; var=$(echo "$triple" | tr a-z- A-Z_); \
    export "CARGO_TARGET_${var}_LINKER=$cpu-linux-gnu-gcc" "CC_$(echo "$triple" | tr - _)=$cpu-linux-gnu-gcc"; \
    cd rust; cargo build --release --locked --bin sitefile --target "$triple"; \
    cp "target/$triple/release/sitefile" /sitefile

# Node is what runs a JavaScript plugin (a recipe's PLUGIN … FROM x.mjs, allowed with
# SITEFILE_FRONTEND_ALLOW_PLUGIN); nothing else in the image is used by a build.
FROM node:26-bookworm-slim
COPY --from=sitefile /sitefile /usr/local/bin/sitefile
COPY --from=gateway /sitefile-frontend /usr/local/bin/sitefile-frontend
# The frontend itself (not the build step) never needs the network.
LABEL moby.buildkit.frontend.network.none="true"
ENTRYPOINT ["/usr/local/bin/sitefile-frontend"]
