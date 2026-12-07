# Design: serve-time attachments or the gateway pattern (#341)

Status: decision; the first version is implemented (johnhenry/sitefile#374) and documented in docs/CLI.md,
"Attachments", which is the reference where the two differ (see "As built" at the end). What follows was written with no code: This note answers the "To decide" list of johnhenry/sitefile#341 and sketches the
ABI the answer needs. Everything below is a proposal until an implementation lands with tests in both
implementations (AGENTS.md); nothing here is promised behaviour yet.

## The question

Build-time behaviour is extensible (plugins, TOOL). Serve-time behaviour is not: it comes from what the image
holds (`_redirects`, `_headers`, the 404 page) and a fixed set of flags (`--spa`, `--auth`, `--cors`,
`--isolate`, `--compress`, `--allow-ip`, `--reload`, `--throttle`, ...). The issue proposes
`sitefile serve --attach <name>[:<config>]`: an import-free WebAssembly module, `request -> response | pass`,
pinned by a digest, for four first cases:

1. an **access gate** (allow or refuse a request from its headers),
2. a **header or CSP override** (computed, not a static `_headers` line),
3. a **rewrite** (map a request path to another file),
4. a **log sink** (see each request, change nothing).

The alternative is the **gateway pattern**: leave `sitefile serve` as it is and put a reverse proxy or a small
gateway process in front of it, which already knows how to do all four.

## The two options, honestly

### What each needs from the user

| | Gateway pattern | Attachments |
| --- | --- | --- |
| Install | a second program (nginx, Caddy, a Node or Rust gateway, a CDN rule set), its config language, its upgrade path | nothing beyond sitefile; a `.wasm` file |
| Write the behaviour | in the gateway's own language: usually config, sometimes a script or plugin system | in any language that compiles to import-free Wasm (Rust, C, Zig, AssemblyScript, hand-written WAT), against a small ABI |
| Run it | two processes, two ports, two logs; sitefile must bind loopback and trust the gateway's forwarded headers | one process; `sitefile serve --attach gate.wasm` or a line in the servers file |
| Pin it | the gateway's own image or package version | `sha256:` digest of the module, checked at start |
| Share it | copy a config snippet | copy a file; the digest says whether it is the same file |
| Reproduce a bug | needs the same gateway and config | `sitefile serve` plus the module |

### What works with no second process and no Node

- Gateway: nothing of its own. The gateway is the second process. A static gateway such as nginx needs no Node,
  but it is a second program the user must have, configure and keep running, and it does not know about
  sitefile's rules (`_redirects` order, the 404 page, `--base`), so rules end up written twice.
- Attachments: everything. The Rust binary already embeds a Wasm engine for build plugins (wasmtime); the
  TypeScript CLI uses V8's WebAssembly. Neither needs Node for the Wasm itself, and the Rust CLI starts no
  other process (docs/RUST.md: it has no Node of its own, and JavaScript plugins are the only thing that needs
  one). An attachment is therefore usable in a container with just the `sitefile` binary.

### The four cases

- **Access gate.** Basic auth (`--auth`, `--auth-file`) and IP rules (`--allow-ip`, `--deny-ip`) are already
  built in, so the gate is only new for schemes sitefile does not speak (a signed token, an API key list, a
  time window). Gateway: any gateway can do this, and the good ones can speak OIDC, which a compute-only module
  cannot (no network, no clock; see "What an attachment cannot do"). Attachment: fine for stateless checks
  (HMAC of a header against a key in the config, a fixed key list); not fine for anything that needs a
  session store or an identity provider. **Verdict: attachments for simple checks, gateway for real identity.**
- **Header or CSP override.** `_headers` covers static values. A computed value (a nonce, a per-path policy
  built from a rule list) needs code. Gateway: easy. Attachment: easy, and the best fit, because it only reads
  request headers and writes response headers. **Verdict: attachments win.** Nonces need randomness, which a
  compute-only module does not have; the host can pass a fresh random value in the request (see ABI).
- **Rewrite.** `_redirects` rules with status 200 already rewrite and proxy. A code rewrite helps when the rule
  is not expressible as a pattern (a lookup table, a locale negotiation beyond `Language=`). Gateway: easy, but
  the rewritten path must still go through sitefile's own rules, which the gateway cannot see. Attachment:
  runs inside the request path, so the result is the input of `_redirects`, `_headers` and the file lookup.
  **Verdict: attachments win for anything beyond `_redirects`.**
- **Log sink.** The access log can already be JSON (`--log-format json`) and read by any collector, which is
  the right place for shipping logs. A compute-only module cannot ship them anywhere (no network, no file), it
  can only reshape the line. **Verdict: gateway or the existing log; an attachment adds nothing here.** The
  ABI below still lets an attachment see the finished request (a `response` phase hook) because redacting or
  reshaping a log line is a real, if small, use.

### Security surface

Gateway:
- Adds a network hop and a trust relationship: sitefile must trust `X-Forwarded-*` from the gateway and refuse
  direct access (bind loopback, or an allow-list), or the gate is bypassed by hitting sitefile's port.
- Two parsers of the same HTTP request can disagree (request smuggling, path normalisation differences, `//`
  and `%2f` handling). The gateway's decision and sitefile's file lookup may see different paths.
- The gateway's own attack surface and update cadence become the site's.

Attachments:
- A module that cannot import anything cannot read files, open sockets, read the clock or draw randomness. The
  same checks as build plugins apply at start (`checkWasmPlugin`). Its worst behaviours are: spin forever
  (time limit), allocate too much (memory cap), return garbage (validated, `E_ATTACHMENT`), or deny every
  request (visible at once).
- A module that wrongly allows is a real risk: an access gate that fails open. Mitigation is policy, not
  mechanism: a trap, a timeout, an invalid result or an out-of-memory fails **closed** (a 500 page, never the
  file), and the module has no way to turn that into a pass.
- It sees headers, which carry credentials (`Authorization`, `Cookie`). An attachment is code the operator
  chose and pinned, running in the same process; it cannot send anything out, but it can write a credential
  into a response header. Hence: the body is not visible by default, `Authorization` and `Cookie` are passed
  only when the config asks (see ABI), and the access log never records request headers an attachment saw.
- Supply chain: the digest pin makes a swapped module an error. An image that merely suggests an attachment
  (below) never causes one to run.

## Recommendation

**Adopt attachments, narrowly, and document the gateway pattern next to them.**

Reasons, in order of weight:

1. The proposal's own bar, "simpler for common cases and no second process and no Node", is met for the header,
   rewrite and simple-gate cases, and the machinery (an import-free module, a digest, limits, a sandboxed
   engine in both implementations) already exists and is trusted for build plugins. Attachments reuse it
   rather than add a new kind of trust.
2. The one thing a gateway genuinely does better (real identity, shipping logs, TLS termination at scale) is
   exactly what a compute-only module cannot and should not do. So the design does not try, and docs/CLI.md
   should say in the `serve` section: for OIDC, rate limiting across processes or log shipping, put a
   gateway in front; attachments are for logic that must see sitefile's own request path.
3. It costs nothing for users who do not use it: no flag, no change to any default, no change to image IDs or
   build output (attachments are serve-only and never part of an image).

The built-in `--auth` and live reload need not be rewritten as attachments. The issue suggests it; this
design says do not, at first: they are fast paths with tests, and moving them buys nothing until the ABI has
proven itself. They can become reference attachments later, kept in tests as conformance material.

If the owner prefers not to grow `serve`, the fallback is to close #341 after adding a "Gateway pattern"
section to docs/CLI.md with a Caddy and an nginx example; the doc work is the same and is a subset of this one.

## Attachment ABI v1 (sketch)

It deliberately mirrors build plugin ABI v1 (docs/PLUGINS.md, "WebAssembly plugins", `src/plugins/wasm.ts`,
`rust/src/plugins/wasm.rs`) so one host implementation, one set of checks and one mental model serve both.

### Rules reused from build plugins, unchanged

- **No imports.** Checked when the server starts; a module with any import is refused with the same wording.
- **Fresh instance per request.** No state between requests. (A gate that needs a counter does not fit: that
  is the gateway's job.) Instances are cheap to create from a compiled module; the compiled module is cached
  for the life of the server.
- **Integrity digest.** `--attach gate.wasm@sha256:<hex>` (or `integrity:` in the servers file) is the SHA-256 of
  the module file, exactly as `PLUGIN ... INTEGRITY` is for Wasm. Without a digest the server starts but
  prints a warning, as for an unpinned plugin; `--strict-pins` style refusal is a later flag.
- **Limits.** Linear memory is capped (default 64 MiB per call, `--attach-memory MiB`), a call is interrupted
  after a time limit (default 50 ms, `--attach-timeout ms`; build plugins default to far more because they run
  once, an attachment runs on every request), module size is capped (default 4 MiB), and a result is capped
  (default 1 MiB). These are lower than the plugin defaults on purpose, and all are overridable per attachment.
- **Failure.** A trap, timeout, over-limit memory or result, invalid JSON or a bad field is `E_ATTACHMENT`: the
  request gets a plain 500 page and the reason goes to the log once per kind. It **never** falls through to
  serving the file.

### Exports

| Export | Signature | Meaning |
| --- | --- | --- |
| `memory` | memory | linear memory |
| `sitefile_alloc` | `(len: i32) -> i32` | reserve `len` bytes for the request |
| `sitefile_attach` | `(ptr: i32, len: i32) -> i64` | read the request, return `(resultPtr << 32) \| resultLen` |
| `sitefile_attach_api_version` | `() -> i32` | optional; must return `1` |

Distinct export names mean a build plugin cannot be attached by mistake, and the other way round.

### How a request crosses in

UTF-8 JSON, like plugins. Headers-only first; the body is a later opt-in.

```json
{
  "phase": "request",
  "method": "GET",
  "path": "/docs/index.html",
  "query": "a=1",
  "headers": [["host", "localhost:8080"], ["accept-language", "fr"]],
  "client": { "address": "127.0.0.1" },
  "config": "<the text after the colon in --attach name:config, or the servers file value>",
  "random": "<32 hex chars, fresh per call>",
  "now": 1767225600
}
```

- `path` is the normalised request path after `--base` is removed (what `_redirects` and `_headers` match);
  `rawPath` carries the original. The same safe-segment rules as the server's own apply before an attachment
  sees it: a request the server would refuse as malformed (`..`, NUL) never reaches one.
- `headers` are lower-cased names, in order, duplicates kept. `authorization`, `cookie` and `proxy-authorization`
  are **removed** unless the attachment is declared with `--attach gate.wasm,headers=sensitive`; the operator
  decides, per attachment.
- `config` is a string the module parses itself; sitefile does not interpret it. It is part of the attachment's
  identity in the servers file and in `servers` output, and is never logged when it contains `secret`-looking
  keys (the same redaction as other config).
- `random` and `now` are supplied by the host: the module cannot read a clock or randomness itself, so a
  nonce or a time-window check needs them passed in. `now` is whole seconds. They are why a gate that checks
  an expiry can still be a compute-only module.
- **Body:** not passed. Decision: **headers-only first, body opt-in.** The body of a GET/HEAD-only server is
  nearly always empty (sitefile serves `GET` and `HEAD` only, so the request body question is moot today), and
  the response body is the interesting one. A later `body: "response"` declaration
  (`--attach x.wasm,body=response,max-body=1MiB`) would pass the response body to the `response` phase,
  subject to the result cap, and refuse (fail closed) when the body exceeds it. Reading a body costs memory
  and time on every request, and rewriting bodies (injecting a script, minifying) is a build-time job that
  belongs in the image, so the default and the first release are headers-only.

### How a response crosses out

```json
{ "pass": true }
{ "pass": true, "set": [["x-frame-options", "DENY"]], "remove": ["server"] }
{ "rewrite": "/fr/index.html" }
{ "respond": { "status": 403, "headers": [["content-type", "text/plain"]], "text": "no\n" } }
{ "error": "config: missing key" }
```

- `pass` continues with the next attachment and then the normal server. `set` and `remove` edit response
  headers, applied after `_headers` unless `"before": true` (see order).
- `rewrite` replaces the path (same safe-segment checks as a request; it cannot leave the site root) and
  continues. It does not issue a redirect: it is internal, like a `_redirects` status 200 rule to a local path.
- `respond` answers at once with a fixed status in 100..599 and a text or base64 `bytes` body, within the
  result cap. It is how a gate refuses.
- `error` is `E_ATTACHMENT`, fail closed, as above.
- Header names and values are validated like the server's own (no CR/LF, no forbidden names such as
  `content-length` and `transfer-encoding`, which the host owns). A module cannot set `set-cookie`
  unless declared `cookies=set`, so a gate cannot be turned into a session fixation tool by a bad config.
- An attachment can never read or change anything that is not in the request object, and never reaches the
  file tree. It cannot serve a file the tree does not contain.

### Phases

One export, two phases, selected by the `phase` field:

- `request` (before any lookup): may `pass`, `rewrite`, `respond`, edit headers.
- `response` (after the status, headers and length are known, before sending): the request fields plus
  `status` and the response `headers`; may only `pass` with `set` and `remove`, or `respond` to replace the
  response wholesale. This is the phase for a CSP override and for a log sink that reshapes the line.

An attachment declares which phases it wants (`phases=request,response`, default both); an unwanted phase
costs nothing.

### Where attachments run relative to the existing rules

Today's order inside `server.ts` (observed, not changed by this note): client IP rules, connection limit,
allowed `Host`, basic auth, the live-reload and console endpoints, `OPTIONS` preflight under `--cors`, method
check (`GET`/`HEAD` only), then path parsing, `--base`, `_redirects`, the file, `index` handling, the SPA
fallback or `/404.html`, and `_headers` merged into whichever response results.

Attachments slot in as follows, and each point is a conformance case when built:

1. **After** IP rules, `Host` check and basic auth. The built-in gates run first, so an attachment can only
   add restrictions after them, never replace or bypass one. (An attachment gate is an extra lock, not the
   only lock.)
2. **After** the method check and `--base` handling, **before** `_redirects`. So a rewrite feeds the rules
   (the rewritten path is matched against `_redirects` and `_headers`), and `_redirects` cannot be used to
   skip an attachment.
3. **Request phase attachments run in the order given on the command line**, each seeing the previous one's
   rewrite and header edits. A `respond` stops the chain; the later attachments and the file lookup do not
   run, but the response phase of earlier-run attachments still does.
4. **Response phase runs after** `_headers`, the 404 page and every built-in header (`--cors`, `--isolate`,
   `--coep`, `--immutable`, cache headers), on the final status and headers. So an attachment's `set` wins
   over `_headers` (it is the operator's explicit, later, code), and `remove` can drop a built-in header;
   `"before": true` makes an edit land before `_headers` instead, so `_headers` wins. The 404 page is just a
   response: its request phase ran, and its response phase sees status 404.
5. Live-reload, console and sync endpoints and `/__sitefile/*` are **not** passed to attachments: they are the
   server's own control surface.
6. Not covered: `HEAD` runs the same chain as `GET` (the body is dropped afterwards); an error page the server
   itself generates before routing (400, 403, 405, 503) is not an attachment's to rewrite.

### Seam with the `(Request) => Response` handler (#339)

Issue #339 split serve into a handler of the shape `(Request) => Response` (`createSiteHandler`, docs/CLI.md,
"The site handler"; it landed after this note was written). Attachments should wrap that handler and nothing
else:

```
attachments(handler) = (req) => {
  for a in request-phase attachments:   // may rewrite req, or answer
    ...
  res = handler(req')
  for a in response-phase attachments:  // may edit or replace res
    ...
  return res'
}
```

This note depends on no code of that change. The requirements it puts on it are small: the handler is a pure
function of the request and the current tree (no hidden I/O), request and response expose their headers as a
list, and everything listed under "order" as built in (IP rules, `Host`, auth) sits outside the wrapped part
or is explicitly ordered before it. If #339 leaves auth inside the handler, the wrapping point moves one
step out and attachments then run before auth; that would break rule 1, so rule 1 is a requirement on #339's
final shape. As it landed, #339 meets it: IP rules, the `Host` check and basic auth are the adapter's
(`src/server.ts`) and run before the handler, so the order described above is still today's, now split between
the adapter and `src/site-core.ts`.

### How an image suggests attachments

An image may carry OCI labels (`--label key=value`; docs/CLI.md). A suggestion is a label, never an action:

```
dev.sitefile.attach.<name>.digest = sha256:<module digest>
dev.sitefile.attach.<name>.file   = /_attach/<name>.wasm        # a path inside the image
dev.sitefile.attach.<name>.about  = "Adds a CSP nonce to HTML pages"
```

- The module itself is an ordinary file of the image (and is excluded from being served: names under
  `/_attach/` are hidden like `_redirects`).
- `sitefile serve <image>` **never applies** a suggestion. It prints, once, `this image suggests attachment
  'csp' (sha256:...): sitefile serve --attach csp` when stdout is a terminal or in `--verbose`, and
  `sitefile inspect`/`image inspect` list the labels as it already lists labels.
- `--attach csp` (a bare name, no path) resolves a suggestion of that name in the served image, and then
  requires the digest label to match the file, or `E_INTEGRITY`. `--attach ./gate.wasm@sha256:...` names a
  module outside the image; this is the form for anything the operator did not get from the image.
- `--attach-from-image` (a separate flag, off by default) would apply **every** suggestion at once; it is
  not part of the first version. Without it, a hostile image cannot make its server run code it brought: the
  operator names each attachment explicitly.
- Labels do not change image IDs unless the author adds them, so this is opt-in on the authoring side too.

### The servers file and `servers`

Same fields, same names, as a list per server (order is application order):

```yaml
servers:
  docs:
    source: ./dist
    attach:
      - file: ./attach/gate.wasm
        integrity: sha256:...
        config: "keys=a1,b2"
        phases: [request]
```

The server record keeps the attachment list (file, digest, phases, but **not** `config` values, which may
hold keys), so `server restart` and `up` reproduce it and `servers --json` lists what is attached. (As built,
the record keeps `config` too and `servers --json` leaves it out: see "As built" below.)

## What an attachment cannot do (on purpose)

- Reach the network, a file, the clock or randomness (only what the host hands it).
- Keep state between requests, or between attachments.
- Serve a file that is not in the tree, or read the tree.
- Run without being named by the operator, or from an image's say-so.
- Change the build output or any image ID.
- Replace the built-in gates (they run first).

## Decisions made (for the owner to overrule)

1. **Attachments, narrowly, plus a documented gateway pattern**, not "gateway only". Reason: the machinery is
   reused and trusted, the common header and rewrite cases are simpler, nothing changes by default.
2. **Headers-only first, body opt-in later.** Reason: the server is `GET`/`HEAD` only so the request body is
   moot, and a response body costs memory and time on every request.
3. **Sensitive headers (`authorization`, `cookie`, `proxy-authorization`) are hidden unless the operator
   declares them.** Reason: a safe default that costs a gate one flag.
4. **Fail closed** on any attachment failure, including the digest check at start (the server does not start).
5. **Attachments run after the built-in gates and before `_redirects`; the response phase runs after
   `_headers` and the 404 page, and wins unless `"before": true`.** Reason: extra locks only; rewrites feed
   the existing rules.
6. **Do not re-express `--auth` or live reload as attachments yet.** Reason: no gain until the ABI is proven.
7. **Image labels suggest, flags apply.** No bulk apply in the first version.
8. **Lower default limits than build plugins** (64 MiB, 50 ms, 1 MiB result, 4 MiB module), because a module
   runs on every request.
9. **Distinct export names** (`sitefile_attach`), so a plugin and an attachment cannot be confused.

## Open points left for the implementation

- The exact default time limit needs a measurement of instance creation cost under wasmtime and V8; 50 ms is a
  placeholder that both implementations must hit with the same behaviour (the timeout wording differs between
  engines for plugins already, docs/RUST.md "Known differences"; the same entry would be needed here).
- Whether `now` should be omitted unless the attachment declares it, to keep modules reproducible in tests.
- Conformance: `command: "serve"` cases (conformance/servers.mjs) already compare raw HTTP answers from both
  CLIs; each numbered rule in "Where attachments run" is one case, plus the fail-closed cases and the
  digest-mismatch refusal. Security tests: a module that tries to import, a header with CRLF, a rewrite with
  `..` or an encoded `..`, an image label whose digest does not match, and a credential header never reaching
  a module that did not declare it.

## As built (first version, #374)

Where the sketch left a detail open, or the implementation chose differently, this is what was built and why:

- **Headers are sorted and joined.** `headers` is sorted by name, and a header sent several times is one entry
  with its values joined by `, `, not "in order, duplicates kept": that is how the site handler itself receives
  them in both implementations, so nothing new is parsed for attachments.
- **The response phase names its fields `status` and `responseHeaders`**, since `headers` is already the
  request's.
- **`respond` takes a status from 200 to 599**, not from 100: a 1xx is not a final response. 204, 205 and 304
  take no body.
- **`"before": true` makes defaults.** Such edits sit under everything the server sets itself, `_headers`
  included (they are applied to the headers every response starts from). In the response phase the headers are
  final, so `before` there is a failure rather than something ignored.
- **`set`, `remove` and `before` may accompany `rewrite`** as well as `pass`; `respond` carries its own headers.
- **Unknown fields fail.** A field the result's kind does not take is `E_ATTACHMENT`, so a typo cannot turn a
  gate into a pass.
- **After a `respond` in the request phase**, the response phase runs for the attachments before the one that
  answered, not for that one or the later ones.
- **Host-owned headers** are `connection`, `content-encoding`, `content-length`, `content-range`, `keep-alive`,
  `proxy-connection`, `te`, `trailer`, `transfer-encoding`, `upgrade` and `x-sitefile-server` (the last is how
  `servers` recognises its own server). Values are printable ASCII.
- **`now` is always passed** (the open point above): a module that ignores it is as reproducible as before, and
  one that needs it does not have to be declared differently.
- **Attachments run before `--proxy` routes** as well as before `_redirects`: a proxy route is a lookup too.
- **The time limit is wall-clock, 50 ms by default**, as sketched. Measured through `serve --respond-stdin` (2000 requests,
  two calls each, on a busy development machine), a call of the test module (instantiate, parse the request,
  answer) costs about 0.7 ms in the TypeScript host and 0.3 ms in the Rust host, so 50 ms leaves two orders of
  magnitude; the limit is there for a module that loops. In the TypeScript host the clock starts when a worker thread that
  is already up takes the call, so starting a worker is never counted.
- **Per-attachment limits are options of the spec** (`memory=`, `timeout=`, `max-result=`, `max-module=`), and
  `--attach-memory` / `--attach-timeout` set the first two for every attachment.
- **The memory cap is per memory, so a module has one.** Both engines support multi-memory, and a cap per memory
  with no bound on how many a module declares is no cap: a module may have one memory and at most four tables,
  checked when it is loaded (the same text in both), and the Rust store allows no more either.
- **At most 4 calls of one attachment run at once per server** (`ATTACH_MAX_CALLS`), each holding up to its memory
  cap: the TypeScript host's worker lanes, a counter per attachment in Rust (one thread per connection, so the
  connections alone would not bound it). A call that finds them all running waits up to its time limit, then fails
  closed (`busy`). The Rust host interrupts calls with one epoch ticker thread per process, not one per call.
- **Failure messages are the same text in both implementations** (a trap is `the module trapped`, whatever the
  engine says); the two cases where the engines can differ are in docs/RUST.md, "Known differences".
- **A suggestion is said on standard error, always** (a `note:` line per suggestion that was not named), not
  only on a terminal or with a verbose flag: a server's log is where an operator looks, and a line that only a
  terminal shows cannot be tested or found later. `inspect` lists the labels as it lists any label.
- **Labels are read strictly.** A suggestion needs a name of lower-case letters, digits, `_` and `-`, a `digest`
  that is a sha256 and a `file` under `/_attach/` with no `..`, percent-encoding or query; anything else suggests
  nothing and is not printed, and `about` is printed as printable ASCII, 120 characters at most. The image is
  not trusted to label itself well.
- **`/_attach/` is hidden everywhere**, not only when an image has such labels: the rule is then one sentence,
  and a module cannot be fetched from a server that happens to serve the same tree from a directory.
- **Only an image in the local store suggests.** An OCI archive file served directly, a directory and a bucket
  do not, even with a `/_attach/` directory: their labels are either absent or not read by `serve` today.
- **`--attach <name>@sha256:…`** is accepted and checked in addition to the image's own digest label.
- **`-d`, the servers file and the server record** (part 3). The record keeps the attachment list **with** its
  `config` values, unlike the sketch above: a detached worker and `server restart` start from the record alone,
  and the record is already a private file (mode 0600) that holds password verifiers. Handing the config over at
  creation and asking for it again on every restart was the alternative; it would make `up` and `restart`
  interactive. What leaves the record is without config: `servers --json` lists `module`, `integrity`, `phases`
  and the limits, never `config`. Module paths are made absolute when the server is created (against the current
  directory, or the servers file's directory), and the worker loads the modules before it listens, so a refused
  module is the error of `serve -d` and `up`. A Compose file has no place for attachments, so `up --export
  compose` refuses a server that has them.
