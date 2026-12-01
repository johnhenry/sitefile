# The sitefile BuildKit frontend image (johnhenry/sitefile#343). Build it from the repository root:
#
#   docker buildx build -f frontend/Dockerfile -t <registry>/sitefile:<version> .
#
# It holds two programs: the sitefile CLI (the Rust binary) and the gateway client BuildKit talks to.

FROM --platform=$BUILDPLATFORM golang:1.26-bookworm AS gateway
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src
COPY frontend/go.mod frontend/go.sum ./
RUN go mod download
COPY frontend/main.go ./
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -ldflags=-s -o /sitefile-frontend .

FROM rust:1-bookworm AS sitefile
WORKDIR /src
# rust/src/server.rs includes the live-reload client from the TypeScript sources.
COPY src/reload-client.ts src/reload-client.ts
COPY rust/ rust/
RUN cd rust && cargo build --release --locked

FROM debian:bookworm-slim
COPY --from=sitefile /src/rust/target/release/sitefile /usr/local/bin/sitefile
COPY --from=gateway /sitefile-frontend /usr/local/bin/sitefile-frontend
ENTRYPOINT ["/usr/local/bin/sitefile-frontend"]
