# Example attachments

Two small serve-time attachments (docs/CLI.md, "Attachments"): import-free WebAssembly modules that
`sitefile serve --attach` runs on every request. Each is a Rust crate with no dependencies (`*-src/`, built for
`wasm32-unknown-unknown` by its `build.sh`) and the module it builds, committed beside it.

| Module | Phase | What it does |
| --- | --- | --- |
| [`gate.wasm`](./gate-src/src/lib.rs) | request | An access gate keyed on a header. Config `header=<name>;keys=<key>,<key>` (the header defaults to `x-api-key`): a request whose header is one of the keys passes, with `cache-control: private, no-store`; any other is answered `403` before `_redirects`, `_headers` and the file lookup. No keys in the config is an error, so a gate started wrongly answers `500` to everything rather than letting requests through. |
| [`csp.wasm`](./csp-src/src/lib.rs) | response | A Content-Security-Policy for HTML responses only, whatever path served them (a clean URL, the SPA fallback, the 404 page), which `_headers` cannot say. Config: the policy; `report-only;<policy>` sends `content-security-policy-report-only`. It replaces a policy `_headers` set for the same response. |

## Try them

```sh
# The gate, from a file. Pin it with the digest the warning prints.
sitefile serve examples/attachments/public --attach examples/attachments/gate.wasm:keys=k1,k2
curl -i http://127.0.0.1:8080/                      # 403
curl -i -H 'x-api-key: k2' http://127.0.0.1:8080/   # 200

# The policy, in the response phase only.
sitefile serve examples/attachments/public \
  --attach "examples/attachments/csp.wasm,phases=response:default-src 'self'; frame-ancestors 'none'"
```

## An image that suggests an attachment

The Sitefile here copies `csp.wasm` to `/_attach/csp.wasm` (files under `/_attach/` are never served), and labels
on the image say what it is:

```sh
digest=sha256:$(shasum -a 256 examples/attachments/csp.wasm | cut -d' ' -f1)
sitefile build examples/attachments -t attachments:1 \
  --label dev.sitefile.attach.csp.file=/_attach/csp.wasm \
  --label dev.sitefile.attach.csp.digest=$digest \
  --label "dev.sitefile.attach.csp.about=A Content-Security-Policy for HTML pages"

sitefile serve attachments:1
# note: this image suggests the attachment 'csp' (sha256:…): A Content-Security-Policy for HTML pages; it runs only with --attach csp
sitefile serve attachments:1 --attach "csp:default-src 'self'"
```

A suggestion is never applied by itself: the operator names it, and the module must then be the file the image's
own `digest` label describes (`error[E_INTEGRITY]` otherwise).

## The limits of this

A gate like this one checks a key it is given in its config. It has no session store, no identity provider, no
clock beyond the `now` it is handed and no network: for single sign-on, rate limiting or shipping logs, put a
gateway in front of `sitefile serve` (docs/CLI.md, "The gateway pattern").
