# Changelog

## 0.0.11 (2026-12-25)

- **A `TOOL` that is a multicall binary runs the command it was named for** (PR #394). sitefile resolves an
  allow-listed tool to its real path and runs that file. Where `cp` is a symlink to one binary that serves many
  commands (`busybox` on Alpine, `coreutils` on NixOS), the binary was started under its own name, so `TOOL cp`
  failed with the binary's usage error (`TOOL cp: exited with code 1 … Try 'coreutils --help'`). When the name a
  tool was found under differs from the real file's, the path it was found at is now passed as `argv[0]`; the file
  that runs, and what `tool cp -> …` prints, are unchanged. That path is part of the transform cache key in this
  case only, so one binary under two names is two cache identities and every other key is what it was. Unix
  only. Both implementations; docs/PLUGINS.md.
- Tests pass on NixOS with Podman installed as `docker` (PR #394). `test/frontend.test.ts` took Podman's
  `docker buildx version` ("buildah …") for Docker's buildx and failed in `buildx create` with
  `unknown flag: --name`; it now skips with that reason unless `docker buildx` is Docker's plugin and can list
  builders. `engine: a saved archive loads by name` accepts the image ID Podman and Docker's graph-driver store
  report (the config digest) as well as the containerd store's (the manifest digest). Tests that named `/bin/cp`
  or `/bin/cat` look the tool up where the machine has it. Test-only.
- **An unused name from a build-arg file is reported with the file** (PR #391, commit 40091d8). `sitefile build`, `bake` and the other
  commands that take `--build-arg-file` warned `--build-arg A does not match any ARG and was ignored` for a
  name that came from a file (a bake target's `arg-files`), though no `--build-arg` was passed. The warning now
  reads `A in build-arg file 'env/staging.env' does not match any ARG and was ignored`. Both implementations.
- **`build`, `validate`, `inspect`, `graph` and `why --help` print that command** (its usage line and the options
  the five share) instead of the whole help. Both implementations; conformance case `help-text`.
- Docs: `docs/LANGUAGE.md` no longer names a `load` command and lists `warc` among the formats that take
  `COMPRESSION`; the README's Family table is rechecked against sitefile 0.0.10, fileable 0.2.1 and packfile
  0.2.2 (#390). The packfile interop test no longer relies on packfile's old `fromArchive` default.
- Docs, tests and conformance cases use `Recipefile` as the example of another recipe file name (#390, PR #395). No change
  in behaviour: the default list is still `["Sitefile"]`.

- **Identity proofs for detached servers, and `_headers` can't claim a server's identity** (PR #389, commits 8dbc245
  and later). A process that starts detached servers can give them a 32-byte key (`$SITEFILE_SERVER_KEY`, 64 hex
  digits, or `setServerIdentityKey` / `sitefile::identity::set_identity_key`, or per store
  `ServerRegistry.identityKey` / `ServerRegistry::with_identity_key`); each worker gets its own key derived from
  it and its server's ID (`serverKeyFor` / `identity::server_key`), on its stdin, never in its environment, and
  never records or prints it. With a key, a request carrying `x-sitefile-challenge: <hex>` is
  answered by the listener, before IP rules, authentication or routing, with `204` and `x-sitefile-proof`, an
  HMAC-SHA256 over the server's ID, the challenge and the connection's two ends, address and port
  (`sitefile-identity/2`), so a client can check that the server on the other end of this very connection is the
  one it means before it sends a request there (a relayed challenge yields a proof for the relay's connection).
  It is not access-logged. Without a key the header is ignored. `_headers` lines setting `x-sitefile-server` or
  `x-sitefile-proof` are now ignored like the other headers the server sets itself (before, a site could send
  another server's ID); a proxied upstream's are dropped, and attachments can't set `x-sitefile-proof`. Both
  implementations, with a shared test vector (`test/fixtures/identity-proof.json`) and the conformance cases
  `serve-identity-headers` and `serve-identity-challenge` (serve cases can now run a keyed `serve -d`:
  `"identityKey"`); docs/CLI.md (`-d`).

- **wasmtime 36 LTS, and WebAssembly resources bounded per call and per server** (johnhenry/sitefile#387, PR
  #388, commit 1a200e8). The Rust port moves from wasmtime 29.0.1, which has published advisories with no 29.x fix (among them
  RUSTSEC-2026-0096, a Cranelift miscompile on aarch64 that allows a sandbox escape), to 36.0.24, the newest patch of
  the 36.x LTS line; `rust-version` is now 1.86. The memory limit of a wasm plugin (`--plugin-memory`) and of an
  attachment (64 MiB) is per memory, so **a module may now have one memory and at most four tables**: one that
  declares more is refused when it is loaded, with the same message in both implementations (`PLUGIN p: a
  WebAssembly plugin may have one memory; this module has 3 (see docs/PLUGINS.md)`, `attachment 'gate': an
  attachment may have one memory; this module has 3`), and the Rust store limits allow no more either. **At most 4
  calls of one attachment run at once in a server** (`ATTACH_MAX_CALLS`; the TypeScript host had 2 worker lanes and
  no bound on waiting, the Rust host no bound at all): a call that finds them all running waits up to its time
  limit, then fails closed like any other failure (the plain 500 page, logged once as `4 calls were already
  running`, kind `busy`). The Rust host interrupts calls with one epoch ticker thread per process instead of one
  thread per call. TypeScript: `NodeAttachmentRunner` takes a third argument, `waitMs`.
- **The build core: `sitefile build` with no file system** (johnhenry/sitefile#382, PR #385, commit b7ff1f0). A new package entry,
  `@johnhenry/sitefile/build-core`, builds a recipe from files the host passes in (`buildFromContext({ context,
  sitefile?, buildArgs?, target? })`, paths to bytes and modes) and packs the output as the OCI image `--format oci`
  writes (`ociImage(result, options)`), with no `node:` module or package in its module graph: a web page or a service
  worker can run the build itself. It runs the CLI's parser, planner and stage runner, so its output is what `sitefile
  build` writes for the same files (a test builds a recipe with COPY, REDIRECT, HEADER and EXPORT where `process`,
  `Buffer` and `node:` imports do not exist, and compares the files and the OCI layout and archive with the CLI's).
  A host can give what only it has as optional hooks, the stage runner's own: `checkExternal` for `CHECKLINKS
  --external`, `fromImage` for `FROM image`, `brotli` for `PRECOMPRESS br`, and `hash`, a synchronous hash function
  used for every digest of the build and its image (commit 11096e2). Without a hook, and for IMPORT, PLUGIN, TOOL and
  an OCI BASE, the build fails with `E_UNSUPPORTED`; the core never runs a plugin. Under it: the stage loop, the operations and the site rules moved from
  `src/executor.ts` into `src/stages.ts`, which both builds run; SHA-256 and SHA-384, POSIX paths, UTF-8 order and
  the tar writer no longer need `node:crypto`, `node:path` or `Buffer` (Node's crypto is still used where it is
  there); the OCI image reader and labels from the context folder moved to `src/oci-host.ts`. CLI output is
  unchanged. TypeScript only (docs/RUST.md, "Known differences").

- **Attachments of detached servers** (johnhenry/sitefile#374, part 3, PR #384): `serve -d` takes `--attach`,
  `--attach-memory` and `--attach-timeout` (until now a usage error). Module paths are made absolute when the server
  is created; the worker loads and checks every attachment before it listens, so a refused module is the error of
  `serve -d`, and its warnings and notes go to the server's log. The server record (mode 0600) keeps the
  attachments with their config, so `server restart` and `up` start them again; **`servers --json` lists them
  without `config`**. A servers file's server takes `attach:`, a list of `--attach` values or of mappings with
  `file`, `integrity`, `config` and `phases` (paths relative to the file); `up` replaces a server whose
  attachments changed, and `up --export compose` refuses a server that has any. Rust: `DetachedServe` and
  `ServerState` gain `attach`, `attach_memory` and `attach_timeout`, with `attach::attach_record`,
  `attach_of_record` and `attach_resolved`, and `servers_file::ServerSpec::attach`. TypeScript: `attachRecord`,
  `attachOfRecord`, `attachResolved` and `AttachRecord`; `ServerState.attach`, `attachMemory` and `attachTimeout`.
- **Registry transfers for embedders: cancel, byte progress, credentials for `BASE`** (johnhenry/sitefile#379,
  PR #383). Rust: `cancel` and `on_progress` on `registry::PullOptions`, `PushOptions` and `PullImageOptions`,
  and `push_image_with` with `PushImageOptions`. A cancelled pull or push fails with `E_CANCELLED`; a pull
  registers and tags nothing, and a push does not push the manifest. `TransferProgress` gives the bytes moved
  per blob and the total of the transfer. `BuildOptions::registry_credentials` supplies credentials to
  `BASE` and `FROM <registry image>` pulls, and `BuildOptions::cancel` now stops those pulls too.
  `registry::host_key`, `key_matches` and `resolve_credentials_with_source` (with `CredentialSource`) are
  public. A push now asks the registry about every blob before its first upload, so that the total is known;
  its output is unchanged.
- **Compose up, down and ps for embedders** (johnhenry/sitefile#378, PR #381): what `sitefile up`, `down` and
  `ps` do with a servers file or a Compose file moved from the CLI into the new Rust module `compose_up`, and the
  CLI prints from it (output unchanged). `compose_file::is_site` (with `is_site_image`) is the one rule for which
  services are sites; `compose_up::project_plan` gives every entry as data (`ProjectPlan`, `PlanRow`,
  `SkippedService`, `ignored`, `folder_only`); `compose_up::up` returns one `ServiceOutcome` per site (up to date,
  restarted, started, recreated, failed, or not started because a dependency failed) and reports progress through
  `UpEvent`; `compose_up::down` and `compose_up::ps` return `DownOutcome` and `PsRow`; `compose_serve`,
  `same_config` and the other parts are public. `ComposeFile::name` (TypeScript: `ComposeFile.name`) is the
  file's top-level `name`, and `ComposeService::label` is public. docs/RUST.md, "Embedding the crate".
- **Attachments an image suggests, and example attachments** (johnhenry/sitefile#374, PR #380): an image can
  carry an attachment module under `/_attach/` and suggest it with the labels
  `dev.sitefile.attach.<name>.file`, `.digest` and `.about` (`build --label`). `serve <image>` never applies a
  suggestion: it prints a `note:` for each (`this image suggests the attachment 'csp' (sha256:…): …; it runs only
  with --attach csp`), and `--attach <name>` (no path) applies the one of that name, after checking that the
  file is the one its digest label describes (`E_INTEGRITY` and no server otherwise). Labels that do not have the
  shape of a suggestion suggest nothing and are not printed; only an image in the local store suggests.
  **Behaviour change: files under `/_attach/` are never served**, by any server and by `createSiteHandler` /
  `handle_site_request` (a `404`, as for `_redirects`); a site that published files in a directory of that name
  has to rename it.
  `examples/attachments/` has two attachments with their sources (dependency-free Rust crates) and built
  modules: `gate.wasm`, an access gate keyed on a request header (`header=<name>;keys=<key>,<key>`: a `403`
  before any rule without a key, and a `500` for every request when the config has no keys), and `csp.wasm`, a
  Content-Security-Policy for HTML responses only, whatever path served them. docs/CLI.md gains "The gateway
  pattern": what belongs in a reverse proxy in front of `serve` rather than in an attachment, how to run
  `serve` behind one (`-p 127.0.0.1:…`, `--allowed-host`, `--base`; `serve` reads no `X-Forwarded-*` header), and
  Caddy and nginx sketches. Rust: `attach::attach_suggestions`, `AttachSuggestion`, `ImageSuggestions`,
  `LoadAttachmentsOptions::image`, `LoadedAttachment::suggested`. TypeScript: `attachSuggestions`,
  `suggestionNote` and the `image` option of `loadAttachments`.
- **Serve-time attachments, first version** (johnhenry/sitefile#374, PR #377; the design is
  docs/design/attachments.md, from #341): `serve --attach <module.wasm>[@sha256:<digest>][,option=value...][:<config>]`
  runs an import-free WebAssembly module on every request the site answers, in the order the flags are given. A
  module gets the method, the path (after `--base`), the query, the headers and the client's address as JSON,
  plus `random` and `now`, and answers `pass` (with `set`, `remove` and `before` header edits), `rewrite`,
  `respond` or `error`; it runs once before `_redirects`, `_headers` and the file lookup (so a rewrite is what
  the rules match) and once on the final status and headers. The rules are a build plugin's: no imports, a
  fresh instance per call, a digest that pins the file (`E_INTEGRITY` and no server otherwise; a warning naming
  the digest when there is none), and limits (64 MiB, 50 ms, a 1 MiB result, a 4 MiB module; `memory=`,
  `timeout=`, `max-result=`, `max-module=` per attachment, `--attach-memory` and `--attach-timeout` for all).
  Every failure is the new `E_ATTACHMENT` and fails closed: a trap, a timeout, too much memory, an invalid
  result or a module's own `error` answers the plain `500` page, never the file, and is logged once per
  attachment and kind. `authorization`, `cookie` and `proxy-authorization` are withheld unless the attachment
  is declared `headers=sensitive`, `set-cookie` needs `cookies=set`, and the server's own headers
  (`content-length`, `x-sitefile-server`, ...) cannot be set or removed. The built-in gates (`--allow-ip`, the
  `Host` check, `--auth`) run first, and the server's own endpoints are never an attachment's. For a server in
  the foreground and `--watch`; `-d` and the servers file come next. docs/CLI.md, "Attachments".
  The seam this defines (docs/ARCHITECTURE.md): the **listener takes a handler**, a function from a request
  to a response, and the attachment chain is an option of the site handler. TypeScript: `createSiteHandler(tree,
  { attachments })`, with `createAttachmentChain` and its types exported from `@johnhenry/sitefile/site-handler`
  (no `node:` import) and `loadAttachments`, `parseAttachSpec` and `checkAttachmentModule` from the main entry;
  `SiteRequest` gains an optional `remoteAddress`. Rust: `server::listen_handler`, `server::site_handler`,
  `server::SiteHandler`, `server::SiteRequest`, `server::respond_site_request`, the `attach` module and
  `SiteServerOptions::attachments` (a struct literal of `SiteServerOptions` needs the new field).
- **`build --help` names every export format under `-o`** (PR #376): the `-o, --out` line listed the file
  formats without `warc`, `swbn` and `wacz`, and said nothing of `oci`, which the `--format` line below it has had
  all along. It now lists them (`warc`, with `*.warc.gz` gzipped; `swbn`; `wacz`) and says what `-o` is for `oci`
  (a `*.tar` file for an OCI archive, else an image layout directory), in both implementations. Nothing but
  the help text changes.
- **`examples/compose/`** (PR #376): a Compose file that `sitefile up` runs as it is, with the three kinds of
  service docs/CLI.md describes: `build: .` (the directory's Sitefile, built in memory and rebuilt on change), a
  folder service (`./notes`, a stock image beside a bind mount and the `dev.sitefile.site` label) and a database
  left for a container engine. `npm run examples` starts it, fetches both sites, checks the `spa` label and
  stops it again; `npm run conformance` builds its Sitefile with both implementations.
- **Server records say what kind of worker serves them** (johnhenry/sitefile#373, PR #375): a detached server's
  record (`$SITEFILE_HOME/servers/<id>.json`) has a `runtime` field, after `name`. sitefile's own worker writes
  `"site"`, and a record without the field (every record written so far) is read as `site`, so nothing is
  migrated and an old record lists, stops, restarts and is removed as before. `servers --json` includes it, and
  `ps --json` has it per row (`null` where there is no record); the tables are unchanged. A record naming any
  other runtime belongs to another kind of worker: `servers` lists it (with and without `-a`, after sitefile's
  own, STATUS `unmanaged (runtime <name>)`; `--json`: `id`, `name`, `runtime`, `status: "unmanaged"`, `site`) and
  nothing acts on it. `server stop`, `restart`, `rm` (also `-f`) and `logs` refuse it by name, ID or ID prefix
  (`error[E_SERVER]: api (aaaaaaaaaaaa) is run by the runtime 'worker', which sitefile does not manage; it was
  left as it is`), its record and log are never rewritten or deleted, its process is never signalled, and its
  name cannot be given to a new server (`serve -d --name`, `up`). Only its `name`, `runtime` and `image` are
  read, each checked before it is printed. The servers file and the Compose reader do not accept a runtime.
  Rust: `ServerState::runtime`, `servers::SITE_RUNTIME`, `ForeignServer`, `ServerRegistry::foreign` and
  `read_foreign` (a struct literal of `ServerState` needs the new field). TypeScript: the same on
  `ServerRegistry` (`foreign`, `readForeign`), which is not part of the package's public API.
- **`createSiteHandler` checks `isolate`** (johnhenry/sitefile#366, PR #372): `isolate: true` answered every request with
  `500` and `cross-origin-embedder-policy: true`, and any other string was sent as the policy, which a browser
  ignores, so the page was silently not isolated. `true` now means `'require-corp'` (what `--isolate` alone means),
  `false`, `null` and leaving it out are off, and anything else throws `E_USAGE` when the handler (or
  `createSiteServer`) is created, like `base` and `rewriteBase`: `isolate expects true, false, 'require-corp' or
  'credentialless', got 'bogus'`. The same goes for the other options whose value is sent in a header: a `cache`
  age that is not a whole number of seconds, a `mime` entry that is not a content type, a `serverId` that is not
  printable ASCII (each was a `500`, a rejected promise or a header a browser ignores); a `base` that is not a string
  is that usage error instead of a `TypeError`, and a `lastModified` that is not a time sends no `Last-Modified`
  instead of `Invalid Date`. Rust: `server::check_options` (so `listen` and `serve --respond-stdin`) refuses an
  `isolate` that is not `require-corp` or `credentialless`, a `server_id` that is not printable ASCII and a `mime`
  entry that is not a content type, and a handler used without it answers `500` and never writes the value (a
  line break in one used to start another header). The command line could not pass any of these: `--coep`,
  `--mime` and the Compose label were checked already.
  Options of the wrong shape are refused at creation too, where they answered `500` to requests: a `lastModified`
  that is not a function (`new Date(0)`, a number: `lastModified expects a function that returns Unix seconds (or
  undefined), got 12345`), an `allowedHosts` or `spaExclude` that is not a list of strings, a `spaFallback` or
  `country` that is not a string, a `content` without a `read` function, a `proxy` without a `fetch` function or
  with `routes` or `allow` of another shape (these were a `TypeError`, or every proxy rule a `502`), and a `profile`
  that is not a routing profile (a string such as `profile: 'netlify'` was accepted without complaint). `null`
  is the same as leaving an option out, for every option. TypeScript only: the Rust options are typed, so none of
  these values can be written there.
- **Error messages name `sitefile server rm`** (johnhenry/sitefile#367, PR #372): `serve -d --name` on a name that is taken
  and `up` on a name it did not start said `remove it with "sitefile rm <name>"`, a command that does not exist.
  Both now say `sitefile server rm <name>`, in both implementations. Every other command a message, a hint or the
  documentation names was run with `--help` in both; the one more that does not exist, `sitefile login` in
  docs/LANGUAGE.md, now names `$SITEFILE_REGISTRY_AUTH` and `docker login`. Conformance step cases can pin an
  error line (`expectError`), since a message both implementations get wrong in the same way compares equal.
- **`up`, `down`, `ps`: the message names the kind of file, and an unreadable file is not "not found"**
  (johnhenry/sitefile#368, PR #372). `sitefile up -f compose.yaml` on a file that is not there said `cannot read servers
  file 'compose.yaml'`; the kind now comes from the name, since a file that cannot be read has no content to say:
  `cannot read Compose file 'compose.yaml'` (`compose.*`, `docker-compose.*`), `cannot read servers file
  'sitefile.servers.yaml'` (unchanged), and `cannot read servers or Compose file 'prod.yaml'` for any other name;
  the `unknown format` usage error names the kind the same way. A file that exists and cannot be read was
  `E_NOT_FOUND` too, and without `-f` an unreadable `compose.yaml` was skipped, so `up` said `no servers file: …
  not found`. It is now `E_UNSUPPORTED_FILE` with the reason, with and without `-f`: `cannot read Compose file
  'compose.yaml': permission denied`, or `: it is a directory, not a file`. Without `-f` a name that exists is the
  file, and a later name is never used in its place. An `include` or `extends` file that exists and cannot be
  read is `E_UNSUPPORTED_FILE` as well (`compose.yaml: include 'part.yaml' cannot be read: permission denied`).
  Both implementations; the Rust reader also takes bytes that are not UTF-8 as U+FFFD, as the TypeScript one
  does, instead of failing. Conformance step cases gained `cwd`, `continue` and `chmod` for these
  (`err-project-file-missing`, `-directory`, `-denied`); `err-serve-respond-stdin` now runs all seven of its steps
  (only the first ran: a case stopped at its first failing step).
- **`npm test` and `npm run conformance` leave no server running** (johnhenry/sitefile#369, PR #372). A green `npm test`
  left ten detached `serve-worker` processes behind (from `test/bucket.test.ts`, `test/up.test.ts` and
  `test/serve-archive.test.ts`), each listening on a loopback port, one set per run. The test files had `after`
  hooks that stop their servers, but hooks run in the order they are registered, and the shared helper's hook, which
  removes the temporary directories, is registered first: the stores were gone before the servers in them were
  asked for. `test/helpers/cli.ts` now stops every server of every store a test file used before it removes
  anything, and the five hooks that ran too late are gone. `npm run conformance` left the servers of its `up` and
  `serve -d` step cases running in the same way (both implementations' workers); a step case now stops and
  removes its servers when it ends. Guard: both runs note the `serve-worker` processes of the checkout before they
  start and fail when a new one is still there at the end, naming it and stopping it
  (`test/helpers/leak-guard.ts`, loaded once per `npm test` with `--test-global-setup`; `ps`, so not on Windows).
  `cargo test` was checked and leaves none. No product code changes.
- Docs: an audit of the documentation against the code (PR #370). No behaviour changes. Corrected: docs/CLI.md
  had an unclosed code fence that hid the `outdated` and `--target` headings (their links went nowhere), and
  the `EXPORT … FOR <host>` heading in docs/LANGUAGE.md did not have the anchor its links use; the README said
  there was no Windows build and named Node 22; `up --help` (and two error messages, johnhenry/sitefile#367)
  named a command `sitefile rm` that does not exist; `serve --help` listed `--spa` twice, once with an outdated
  description; the usage line of `down` left out `--env-file`. Added: README sections for Compose files, the
  site handler and Docker, and the list of what `src/index.ts` exports; in docs/CLI.md the decisions about
  Compose files that were only in pull requests, that `createSiteHandler`'s `isolate` is not a boolean
  (johnhenry/sitefile#366) and what a file's `digest` must be; in docs/DOCKER.md that the frontend image exists
  from 0.0.10 on and needs its `ghcr.io` package to be public; in docs/RUST.md the `--env-file` difference for
  `down`, the bucket and Compose modules, and the Compose cases and fixtures. docs/MILESTONES.md and
  docs/TASKS.md say where things stand.

- **The build core reads local IMPORTs from the context** (johnhenry/sitefile#386, PR #392, commit e6d09ab): files and
  directories, with `AS file|tree|json|yaml|markdown|csv|html|text`, `INTEGRITY`, `SCHEMA`, `DRAFTS` and `SORT BY`, by
  the code the CLI build uses (`src/resources/local-import.ts`), so `RENDER … FOR` and `FEED` now have lists there.
  Remote, Git and `AS sitefile` imports, archive files `AS tree` and `AS wbn` are still `E_UNSUPPORTED`. The CLI is
  unchanged.

## 0.0.10 (2026-12-04)

- **A BuildKit frontend: `docker build` builds a recipe with only Docker installed** (part of
  johnhenry/sitefile#343, PR #362): `frontend/` is an image a build file names in a first-line
  `# syntax=<image>` comment (or a build with `--build-arg BUILDKIT_SYNTAX=<image>`); BuildKit pulls it and it runs
  the `sitefile` binary on the build context, first `validate --json` and then `build`, in steps with no network.
  The result is an image of the site's files (on the recipe's `BASE`, under its `AT`), with the CLI's
  `dev.sitefile.*` annotations and labels, or, with `--build-arg SITEFILE_FRONTEND_OUTPUT=export`, the files the
  CLI itself writes, for `--output type=local`: that OCI archive is byte for byte `sitefile build`'s, with the same
  layer digest and image ID. An image BuildKit exports has the same files in its site layer but not the same layer
  digest, because BuildKit writes the layer's tar and gzip itself. `--build-arg` is `--build-arg`, `--secret` is
  `--secret`, and the network, plain http, private addresses and JavaScript plugins are each an explicit
  `SITEFILE_FRONTEND_…` build argument, off by default: a recipe cannot grant itself anything. The image is
  `ghcr.io/johnhenry/sitefile-frontend:<version>`, pushed for `linux/amd64` and `linux/arm64` with each release
  (`.github/workflows/release-frontend.yml`), or built from a checkout (`frontend/Dockerfile`). The gateway client is a small Go program, confined to `frontend/` and built only inside Docker;
  it never reads a recipe. See [docs/DOCKER.md](docs/DOCKER.md#6-docker-build-with-only-docker-installed-the-buildkit-frontend).
- **`validate --json` reports how the EXPORT is written** (johnhenry/sitefile#343, PR #362): `exportAs` holds
  the `format`, and the `base` (`BASE`), `root` (`AT`) and `key` (the secret id of `AS swbn KEY`) when the recipe
  gives them. Both implementations.
- **Compose files: `include` and `extends`** (johnhenry/sitefile#359 step 4, PR #364). `include` takes a list
  of paths or of `{ path, project_directory, env_file }`: an included file is read as a Compose file of its own
  (its paths relative to its project directory, its values interpolated with its own env file after the
  including file's variables), and its services join the including file's. `extends` takes a service name or
  `{ service, file }` and merges as Compose does for the keys sitefile reads: mappings merge, sequences append
  (a `volumes` entry replaces the base's entry with the same container path), scalars are replaced. Every path
  must stay inside the project directory, also through symbolic links (`E_PATH_ESCAPE`), unless
  `--allow-outside` is passed (`up`, `ps`). Includes nest at most 16 files deep; a cycle of includes or of
  `extends` is `E_DATA`. `down` now reads a Compose file for the names of its own services only and checks
  nothing else in it, so a file that `up` would refuse can still stop what it started. `include` is no longer
  reported as an ignored key. Both implementations (`src/compose-include.ts`, `rust/src/compose_include.rs`);
  conformance cases `compose-include-extends` and ten `err-compose-include-*` / `err-compose-extends-*`.

- **Compose files: YAML anchors and merge keys, `${VAR}` interpolation with `.env`, and service names on the
  command line** (johnhenry/sitefile#359 steps 1 to 3, PR #361):
  - **The YAML reader reads anchors, aliases and `<<` merge keys** (`&name`, `*name`, `<<: *name`,
    `<<: [*a, *b]`), in both implementations, so they work wherever YAML is read: Compose files (the usual `x-`
    block of shared settings), servers files, `sitefile.bake.yaml`, frontmatter and `IMPORT … AS yaml`. This
    only accepts input that was refused before. An alias is a copy and must come after its anchor; a key
    written in a mapping wins over a merged one; merging is shallow. What the aliases of one file stand for is
    limited to 100,000 nodes and 64 levels, so a "billion laughs" file is
    `error[E_DATA]: …: aliases expand to more than 100000 nodes`. Tags (`!!str`, `!custom`) stay refused, now
    with `tags are not supported`; an anchor or alias on a mapping key is refused too. The messages
    `anchors, aliases and tags are not supported` and `merge keys are not supported` are gone.
  - **Interpolation in Compose files**, as Compose does it: `$VAR`, `${VAR}`, `${VAR:-default}`,
    `${VAR-default}`, `${VAR:?message}`, `${VAR?message}`, `${VAR:+other}`, `${VAR+other}` and `$$`, in every
    string value (not in keys, and not in a servers file). Variables come from the environment first, then
    from `.env` beside the Compose file; `--env-file <path>` (repeatable) names other files. A variable that is
    not set and has no default is an empty string and one `warning:` line naming it; an invalid `$` or a
    required variable that is missing is `E_DATA` naming the value's path. `COMPOSE_PROFILES` may come from the
    env file. `down` reads names only and looks up no variable.
  - **`up [name…]`, `down [name…]`, `ps [name…]`** for servers files and Compose files. `up` of a Compose
    service also starts what it depends on (a named service whatever its profile); an unknown name is
    `E_NOT_FOUND` listing the known ones. Start order now follows `depends_on` through services that are not
    sites as well.
  - Both implementations (`src/yaml.ts`, `src/compose-env.ts`, `rust/src/yaml.rs`, `rust/src/compose_env.rs`,
    `up` in each). Differential fixtures that both sides check: `rust/tests/fixtures/data/yaml-anchors.json`
    (3,000 generated documents) and `rust/tests/fixtures/compose/env.json` (1,390 strings and 988 env files);
    `yaml.json` and `frontmatter.json` regenerated. Conformance cases `compose-anchors-env`, `compose-dotenv`,
    `servers-anchors`, `yaml-anchors` and ten `err-compose-*`. One difference is listed in docs/RUST.md: with
    the Node CLI, a missing `--env-file` is refused by Node itself. `include` and `extends` are a separate
    change. Rust API: `servers_file::load_project_file` takes two more arguments and `ComposeFile` has two more
    fields.

- **A folder service in a Compose file is a valid Compose project** (johnhenry/sitefile#358, PR #360): Compose
  requires an `image` or a `build` for every service, and a folder written with a bind mount alone made
  `docker compose` refuse the whole file. `sitefile up --export compose` now writes a folder as
  `image: "nginx:alpine"` with the folder mounted read-only at `/usr/share/nginx/html`, target port 80 and the
  `dev.sitefile.site: "true"` label, and the docs show that as the way to write one (or `build: ./dir` when the
  folder holds a recipe). `sitefile up` serves the bind mount itself and never looks up, pulls or runs the image;
  `ps` shows the folder. A folder with no image is served as before, and `up` adds one line on standard error:
  `note: compose.yaml: docker compose would reject this file: no image or build for notes (add "image:
  nginx:alpine" beside the folder; …)`. The stock image does not read `_redirects` or `_headers`. Both
  implementations; conformance case `compose-folder-image` (a folder site, an image site and a database), whose
  file `docker compose config` accepts, and step cases can now compare `warning:` and `note:` lines
  (`"stderr": true`).

- **`sitefile up -f compose.yaml`: `up`, `down` and `ps` read a Compose file** (johnhenry/sitefile#344, PR #357): the
  subset of Compose that means something for a site. `services.<name>.image` is the image to serve, `build` a
  context with a recipe (the server `serve -d --watch` starts: built in memory, rebuilt on change), `ports` the
  server's port (one entry; `127.0.0.1` unless a host is written), `volumes` a folder as the source (one bind
  mount), `labels` the serve options (`dev.sitefile.serve.spa`, `dev.sitefile.serve.isolate`,
  `dev.sitefile.serve.reload`), `profiles` select (`--profile`, `COMPOSE_PROFILES`) and `depends_on` orders the
  start. A service that is not a site is skipped, not an error: `up` prints one line,
  `Left for a container engine: db (image postgres:16)`, `ps` lists it with that status, and `up --strict` makes it
  `E_DATA`. A service is a site when its `dev.sitefile.site` label says so; without the label, when its image is a
  site image of the local store (nothing is pulled to find out), its build context holds a recipe, or it has
  neither and lists a folder. Keys that are not read are reported once, by name, in one `warning:` line.
  `sitefile up --export compose` prints a servers file as a Compose file, which `up` reads back as the same
  servers. Without `-f`, `compose.yaml`, `compose.yml`, `docker-compose.yaml` and `docker-compose.yml` are tried
  after the servers file names (the "no servers file" message names them too). YAML anchors and merge keys,
  `${VAR}` interpolation, `include` and `extends` were not read by this change; the entries above add them. A
  bucket as a volume source is left for a follow-up. Both
  implementations (`src/compose-file.ts`, `rust/src/compose_file.rs`, `up` in each), with a differential fixture
  of 126 inputs (`rust/tests/fixtures/compose`) that both test suites check and conformance cases `compose-up`,
  `compose-ps` and eleven `err-compose-*`; docs/CLI.md, "A Compose file".

## 0.0.9 (2026-12-01)

- **Buckets: mutable named file trees in the store, served by name and snapshotted to images** (johnhenry/sitefile#340, PR #351, commit 6a6102a0):
  `sitefile bucket create|ls|rm <name>`, `bucket put|get|rm <name>/<path>`, `bucket ls <name>[/prefix]`,
  `bucket snapshot <name> -t <tag>` (an image of the bucket's current files: the image `build -t` makes from a recipe
  that copies them, same ID) and `bucket restore <tag> <name>`. A bucket is plain files under
  `$SITEFILE_HOME/buckets/<name>/` with its metadata beside the tree; `sitefile serve bucket:<name>[/prefix]` serves it
  (also in a servers file, as `source: bucket:docs`, and with `-d`) through the site handler, so `_redirects`,
  `_headers` and every serve option work as for a folder, and **follows changes** (a request after a put sees it within
  250 ms; `--reload`/`--watch` also reload open pages). Files are written by temp file and rename under the store lock;
  `put --batch` and `restore --batch` publish a set of changes with one rename. Bucket names are lowercase and one path
  segment; paths refuse `..`, absolute and backslash paths, NUL, non-portable names and case collisions; a bucket never
  follows a symbolic link nor reads a hard-linked file; `restore` and a directory `put` never replace different content
  without `--overwrite`; `put` from stdin is limited (`--max-bytes`, default 256 MiB); `rm` of a bucket that holds files
  or is served needs `-f`. `bucket snapshot` leaves hidden files out by default (an image serves every file it holds; `--include-hidden` opts in), a `--batch` swap is journaled (a data-only journal, fsynced before the first rename) and recovered from the directory state, journal or not, so neither a crash nor a power cut loses the old tree (and `bucket rm` removes what could bring a bucket back before the bucket, a sweep never takes a staged tree a journal names, a failed flush stops the swap before its first rename), a read never writes when the bucket is intact, every read of a file (the staged copy included) goes through one guarded no-follow, non-blocking, size-bounded open, every conflict of `restore` and `put <dir>` (empty directories included) is found before the first write, one planted link marks only its own bucket in `bucket ls`, a reload reads only the files that changed, and `--max-bytes` caps what `serve`, `snapshot` and `restore` hold in memory. an undeletable scratch leftover is warned about once and never blocks a write, `bucket ls` reports a broken swap entry as its own problem, `bucket rm` warns before removing, says "IS removed" on a late failure and unlinks a planted link, and a staged file is flushed before it is made read-only. `cache du` lists the `buckets` (never evictable). Both implementations, with conformance
  cases `ok-bucket` and `err-bucket-*`, `examples/buckets/`, and the decisions in docs/CLI.md, "Buckets". The
  conformance step cases gained `stdin`, `scrub` and `expect`.

- Fix: `serve -d --watch <context>` reported itself ready, and answered requests with 404 from an empty tree, while its first build was still running (seen once in CI as conformance `watch/detached-build` step 1: TypeScript 404, Rust 200). The detached worker now builds first and starts listening, and records `ready`, only when the first build has finished (a failed first build still counts: the server then shows the error, as before), so `serve -d` returns when the site is there. Until then nothing is bound, so a connection is refused rather than answered. The wait for a build context is up to 120 seconds instead of 15. Both implementations (`src/cli/serve-worker.ts`, `rust/src/cli/servers.rs`), each with a test that holds the first build back on a named pipe and asserts nothing is answered meanwhile (johnhenry/sitefile#354).

## 0.0.8 (2026-12-01)

- Fix: on Windows, a plugin or tool that starts Node exited with code 134 (`Assertion failed: ncrypto::CSPRNG(nullptr, 0)`) on Node 26.14.0, because the scrubbed environment had no `SystemRoot`. On Windows only, the environment of a JavaScript plugin's Node process (and its `--version` check) and of a `TOOL` now also holds `SystemRoot`, copied from the build's environment (nothing is added if it has none); on other platforms the environment is unchanged, and no other variable is passed on. Both implementations (`src/plugins/env.ts`, `rust/src/plugins/env.rs`), with unit tests that run the Windows case on any system (johnhenry/sitefile#350).

- **`IMPORT … AS sitefile` and the language server use the recipe name list** (johnhenry/sitefile#334): a
  Sitefile imported from a local directory, a Git repository or a directory nested in either is the first
  existing name of the configured list (`SITEFILE_RECIPE_NAMES`, `BuildOptions.recipeNames` / `recipe_names`,
  `setRecipeNames` / `set_recipe_names`) instead of a literal `Sitefile`, in build, `vendor`, `outdated`,
  `why` and `inspect`; messages and origins of the imported recipe use the name read. The error for a
  directory with none of them names every file tried; with the default list it is unchanged. The language
  server's go to definition on `name+stage` uses the list too. The TypeScript side of the list was already
  in place (PR #333); there is nothing left under Known differences. Both implementations, with conformance
  cases `recipe-names-import`, `recipe-names-import-inspect`, `err-recipe-names-import-missing` and
  `net-recipe-names-import-git`.

- Fix: `serve -d` reported a worker that failed at once (for example `port N on 127.0.0.1 is already in use`) as `the server process exited before it was ready`, losing the reason. The worker writes its `error` to its record and then exits; the starter read the record first and asked whether the process had exited second, so it could see the old record and the exit. It now asks about the exit first and reads the record after, in both implementations (`awaitReady` in `src/servers.ts`, `await_ready` in `rust/src/servers.rs`). Regression tests model the interleaving exactly (#331, PR #348).

- Design note, no code: docs/design/attachments.md decides serve-time attachments against the gateway pattern (johnhenry/sitefile#341) and sketches the ABI, limits, ordering with `_redirects`, `_headers` and the 404 page, and how an image suggests attachments.

- **`createSiteHandler`: what `serve` answers, as a `(Request) => Response`** (johnhenry/sitefile#339, PR #347): the rules that
  decide what a path answers (clean URLs, `404.html`, `_redirects`, `_headers`, ETags and `304`, byte ranges,
  precompressed sidecars, `.dcz` deltas, `--compress`, `--spa`, `--base`, `--rewrite-base`, host profiles, CORS,
  `--isolate`, cache previews, proxy rules) moved out of the Node listener into `src/site-core.ts` (with `src/site-handler.ts` as its public face), which import no
  `node:` module and do not use `Buffer`. `createSiteHandler(tree, options)` is exported from the package and from
  `@johnhenry/sitefile/site-handler`; `createSiteResponder` is the same on request parts, which `serve` uses. The tree
  is any `SiteTree` (`get`, `isFile`, `isDirectory`, `entries`); a large file and a byte range are a stream of views of
  the tree's bytes. `src/server.ts` keeps what needs a socket or Node: listener, `Host` allow-list, IP rules, basic
  auth, connection limits, throttling, early hints, the access log and the live-reload endpoints. Proxying goes through
  a `fetch` the host supplies (the server's enforces the fetch policy). Rust: `server::handle_site_request` /
  `respond_site` are the same function with no I/O (`handle_request` and `respond` add `check_request`: Host and auth),
  and `Response::body` is a `Body` whose whole files and ranges are windows onto the tree's bytes, not copies. Output
  over a port does not change by one byte (the serve tests and conformance are unchanged); the conformance runner now
  also answers every serve case's requests with the handler alone (`serve --respond-stdin`, a hidden flag) and requires
  the same bytes, in both implementations. The handler is a library entry point, so it does not rely on the CLI having
  checked anything: `base` and `rewriteBase` are normalized by the handler and it throws at construction for a value it
  cannot normalize (never "serve everything at `/`"); a proxy target must be https and public by its literal host
  (`proxy.allow` widens that) before the injected `fetch` is called, which gets `redirect: 'manual'` and no cookie,
  authorization or host, and a failed or refused proxy request is a `502` whose body never says why; the `Host` header is
  used, and checked, only with `allowedHosts` (otherwise the origin written by `--rewrite-base` is the request URL's).
  `@johnhenry/sitefile/site-handler` exports `createSiteHandler`, `createSiteResponder` and their types, and nothing else.
  `serve --respond-stdin` is refused with `-d`, `--watch`, `-p`, TLS and auth flags; `--throttle` streams a large file in
  slices instead of reading it whole. Over a port the bytes are unchanged. docs/CLI.md, "The site handler".

- **Multi-platform images** (johnhenry/sitefile#342): `--platform` takes a list (`--platform linux/amd64,linux/arm64`).
  With two or more platforms the build writes one OCI image index over one manifest per platform. The site layer is one
  blob shared by every manifest; with `BASE` each platform's manifest uses that platform's base layers (the base is
  resolved per platform; `Sitefile.lock` records its tag once). The index lists the platforms sorted by `os/arch`, so the
  order given never changes the image, and both implementations write the same index bytes. The image ID is the index
  digest; `-t`, `images` (one row, a `PLATFORMS` column that appears only when such an image is stored),
  `image inspect`, `save --format oci` / `build -o x.oci.tar` (the index, every manifest, the layers once), `serve`,
  `rmi`, `image prune` and the cache size limit treat it as one image, `push` sends the index (each manifest by digest,
  shared and base layers once or mounted), and `--provenance` / `--sbom` attest the index (the provenance and the SBOM
  record each platform's base, as `base:linux/amd64`, `base:linux/arm64`, ...; a single-platform build keeps its one
  `base` entry, byte for byte). `pull --platform` narrows an
  index as before. A build with no `--platform`, one platform, or a list naming one platform produces exactly the bytes
  and image ID it did. Both implementations, with conformance cases `example/blog:oci-platforms-*`, `net-oci-platforms`, `net-oci-platforms-single` and
  `err-platform-list`. docs/CLI.md, "Multi-platform images". Not done: running the result on real amd64 and arm64
  engines needs a container engine (CI's `engine:` tests); the index is checked against the image-spec structure and
  pushed to and pulled from the in-process test registry. **Open decision, not changed**: for a files-only image with no
  `--platform`, dropping the amd64 claim (or writing an index over the common pair) would change every existing image
  ID, so the default stays `linux/amd64`. `--platform` is still checked only where an image, a `BASE` or an
  attestation needs it: `sitefile build -o dist/ --platform bogus` on a directory export builds as before.
  **Downgrade hazard**: the store has no format version that an older sitefile checks (`oci-layout` is only created,
  never read), so an older sitefile that runs `tag`, `rmi` or `build -t` on a store holding a multi-platform image
  rewrites that entry as a plain image. A newer sitefile then refuses the image with an `E_STORE` that says what
  happened; rebuild it (`build -t <name> --platform ...`) or pull it again. Do not share one `SITEFILE_HOME` between
  versions.

- Fix (Windows): concurrent writers could fail with `cannot lock the store … Access is denied (os error 5)` when one created the lock file while another was deleting it. A lock file pending deletion now counts as busy, in both implementations; any other error is unchanged, and a denial that lasts past the 20 s deadline is still reported (#337).

- Tests: the Brotli parity check accepts node:zlib Brotli 1.2.1, which newer Node 26 releases bundle: it writes the same bytes as the vendored 1.2.0 (pinned digests and a 130-file corpus). The bytes are checked first, and an unverified version still fails (#335, #336).

- **Configurable default recipe file names** (johnhenry/sitefile#332, PR #333): the file read when no
  `-f` is given is the first existing name of an ordered list, `["Sitefile"]` by default, so the CLI is
  unchanged. Embedders set the list with `sitefile::set_recipe_names(&["Stockerfile", "Sitefile"])` in Rust, `setRecipeNames(["Stockerfile", "Sitefile"])` in TypeScript (one
  process-wide default, which also reaches `sitefile::cli::main` and detached `serve` workers) or
  per build with `BuildOptions::recipe_names` / `recipeNames`; a CLI user can opt in with `SITEFILE_RECIPE_NAMES`
  (comma-separated). `recipe::resolve_recipe` / `resolveRecipe` is the one resolver per implementation, used by build, validate, inspect, graph,
  why, hosts, vendor, outdated, bake, attestations, `serve` (project or plain folder) and watch mode (a
  change to the recipe in use rebuilds). When none exists the error names the files tried (`no recipe
  found in 'dir' (tried: Stockerfile, Sitefile)`); with the default list the message is unchanged.
  `Sitefile.lock` and `IMPORT … AS sitefile` keep their names. docs/CLI.md, "Which file is the recipe",
  and docs/RUST.md, "Embedding the crate". New public items only; Rust `BuildOptions` gains a field (use
  `..Default::default()`). Both implementations, with conformance cases `recipe-names` and `err-recipe-names-missing`; `IMPORT … AS sitefile` is the follow-up johnhenry/sitefile#334.

## 0.0.7 (2026-11-10)

- **Windows build of the Rust binary** (johnhenry/sitefile#318, PR #327): `rust/` now builds for
  `x86_64-pc-windows-msvc`. Unix-only code is behind `cfg(unix)`, with Windows stand-ins in the new
  `rust/src/platform.rs` (on Unix it re-exports the `std::os::unix` items, so nothing changes there):
  hard-link counts and file identity come from `GetFileInformationByHandle` (kernel32, no new crate),
  permission bits are neither applied nor read, and `serve -d` / `server restart` fail with
  `E_UNSUPPORTED`. `serve` shows no network URLs and reads keys line by line there, and the wasm
  module disk cache is off. sha2's `asm` feature is now enabled everywhere but MSVC (sha2-asm does
  not build there). CI gains a `rust-windows` job (build and the tests that can run on Windows; the
  rest are `#[cfg(unix)]`), and release-binaries.yml a `x86_64-pc-windows-msvc` zip with
  `sitefile.exe`, `LICENSE` and `README.md`, included in `SHA256SUMS`. docs/RUST.md, "Windows",
  lists every difference.

## 0.0.6 (2026-11-09)

- **`pattern` in schemas** (johnhenry/sitefile#135): a property rule can say
  `pattern: '^[a-z0-9-]+$'`; string values (and each element of a list) must match it, like JSON
  Schema's `pattern`. Patterns are a subset of JavaScript regular expressions (`u` flag: literals,
  classes, `.`, `\d \w \s`, `* + ? {n,m}`, groups, `|`, `^ $`) run by a small engine written for
  both implementations (`src/pattern.ts`, `rust/src/pattern.rs`; no new dependency), linear-time
  (a Pike VM). Invalid patterns are `E_SCHEMA` with the position and reason. Shared test vectors
  (`rust/tests/fixtures/pattern/vectors.json`), a seeded differential fixture (`fuzz.json`) and a
  check that every accepted pattern means what JavaScript's `RegExp` means. `examples/blog`'s schema
  checks tag names with one.
- **Schema checks in the language server** (johnhenry/sitefile#135): when a Sitefile is opened or
  saved, `sitefile lsp` reads every local `IMPORT … SCHEMA` (documents and schema file, as a build
  reads them, DRAFTS applied) and reports `E_SCHEMA` and friends at the IMPORT line or SCHEMA clause,
  without a build. Remote and Git imports are skipped (the server never fetches); an edit clears
  these diagnostics until the next save. docs/LSP.md describes it.

- **The version comes from `package.json`** (johnhenry/sitefile#146): `sitefile --version`, the help
  text and the builder version in build attestations said `0.1.0` in both implementations. TypeScript
  now reads `package.json`; Rust reports `rust/Cargo.toml`'s version (now `0.0.5`), and tests on both
  sides (`test/version.test.ts`, `rust/tests/version.rs`) fail when it differs from `package.json`.
  New conformance case `version`. **Attestation bytes change**: `--provenance` statements record the
  real version (`runDetails.builder.version.sitefile`, as does the SBOM's tool component), so their
  digests and OCI referrer digests differ from earlier builds, and will change with every release.
  Image IDs are unchanged.
- **Release binaries** (johnhenry/sitefile#69): a new workflow,
  `.github/workflows/release-binaries.yml`, attaches `sitefile-<version>-<target>.tar.gz` for
  macOS (arm64, x86_64) and Linux (x86_64, arm64; glibc), the VS Code extension
  `sitefile-vscode-<version>.vsix` and `SHA256SUMS` to each GitHub Release. It runs after a
  successful npm publish (or on a hand-made release, or by dispatch with a `dry_run` input) and
  publishes nothing itself; publish.yml is unchanged. No Windows build yet (the Rust port uses Unix
  file APIs). README "Install" covers npm, the prebuilt binaries with checksum verification, and
  `cargo install`; docs/RUST.md and the editor READMEs point at the binaries. The MIT `LICENSE`
  was already present and in the npm package.
- **`serve -d --watch <context>`** (johnhenry/sitefile#306): a detached server can build a Sitefile project. The
  worker runs the in-memory build loop of `serve --watch` (rebuild on change, live reload, error overlay on a
  failed build, the last good build served; a failed first build serves an empty site with the error). It listens
  before the first build, so `serve -d` returns at once. The record keeps the build inputs in a `build` object
  (`sitefile`, `target`, `buildArgs`, `buildArgFiles`, `noCache`, `noLockfile`, `noRewriteBase`) and the page-script
  flags (`noCssInject`, `console`, `noOverlay`, `navigateToChanged`, `keepServiceWorkers`; now also for plain
  directories), so `server restart` keeps them. The `-d --watch` refusals (`… has a Sitefile` and `--<flag> is for
  serve --watch in the foreground, not -d`) are gone; build args are checked when the server is created. Both
  implementations; conformance case `watch/detached-build`; the two `err-serve-detach-watch-*` step cases now cover
  the up-front build-arg and `--rewrite-base` checks.
- **`serve --reload` without `--watch`** (johnhenry/sitefile#317): servers of images, archive files and
  directory snapshots (foreground or `-d`) inject the live-reload script and serve `/__sitefile/reload`, so pages
  left open reload after a restart (`server restart`, a restart on a new image), using the per-process instance ID
  from #305. With `-d` it is kept in the server record as `"reload": "morph"|"full"` (`servers --json`), and
  `-d --watch` now accepts `--reload` too. `--reload` takes its mode only when the next argument is `full` or
  `morph`, so a bare `--reload` works before the operand; `--reload <other>` is now a bare `--reload` followed by
  an operand (write `--reload=<mode>`). Detached live-reload servers now log the CSP warning. Both
  implementations, conformance cases `reload/detached-image` and `reload/foreground`.
- **Tag index pages and per-tag feeds** (johnhenry/sitefile#135): templates can group a list with
  `${#each posts by tags as tag}…${/each}` (`tag` is `{ key, count, items }`, grouped exactly like
  `RENDER … FOR … BY`), so one page (`/tags/index.html`) lists every tag with its count; and
  `FEED tag … TO /tags/${tag.key}/feed.xml [TITLE …] FOR tag IN posts BY tags` writes one Atom feed
  per tag. Both implementations, the tree-sitter and VS Code grammars and the language server
  (hover, definitions) know both forms; `examples/blog` uses them.

## 0.0.5 (2026-11-09)

- **`PRECOMPRESS br`** (johnhenry/sitefile#203): Brotli sidecars `<file>.br`, alone or with gzip
  (`PRECOMPRESS br gzip /`), each written only when smaller. Byte-identical in both
  implementations because both run libbrotli 1.2.0 with the same settings (quality 11, window 22,
  generic mode): node:zlib in TypeScript, Google's C encoder vendored in `rust/vendor/brotli` and
  compiled by `rust/build.rs` in Rust (approved by the owner; building the Rust port now needs a C
  compiler). Checked over about 1,250 inputs (`rust/tests/fixtures/brotli/corpus.mjs`).
  `PRECOMPRESS zstd` is still `E_UNSUPPORTED`.

## 0.0.4 (2026-11-09)

- **`.tar.zst` / `.tzst` archives** (johnhenry/sitefile#221): `IMPORT … AS tree`, `serve`, `verify` and
  `diff` read Zstandard-compressed tars (detected by magic bytes, like gzip), with the same entry,
  size and ratio limits. TypeScript uses node:zlib's `zstdDecompress`; Rust uses the `ruzstd` crate
  (pure Rust, decode only; new dependency approved by the owner, rationale in rust/Cargo.toml).
  Both read what libzstd reads: several frames, skippable frames, checksums; a window over 128 MiB is
  refused. The E_TYPE message no longer calls zstd unsupported.
- **hreflang alternates: `LANGUAGES <code>… [DEFAULT <code>]`** (johnhenry/sitefile#303):
  names the site's language folders, so `/en/about.html` and `/fr/about.html` are the same page
  (pages outside the folders are the DEFAULT language's); documents with frontmatter `lang` and
  a shared `translationKey` (rendered by an earlier `RENDER … FOR`) are paired by key instead,
  for different slugs per language. CANONICAL then adds `<link rel="alternate" hreflang="…">`
  for every translation (plus `x-default` for the DEFAULT language's page), and SITEMAP adds
  `xhtml:link` alternates, also in a split sitemap. Unknown language codes and two pages of one
  language in a group are `E_VALIDATION`. Both implementations, with conformance cases, LSP
  hover and completion, grammars; example `examples/hreflang`.
- **bcrypt entries in `serve --auth-file`** (johnhenry/sitefile#278): `$2y$` (what `htpasswd -B` writes),
  `$2a$` and `$2b$` hashes at cost 4 to 31 are accepted next to `{SHA}`. Keys are the password's UTF-8 bytes
  up to a NUL, at most 72 bytes; digests are compared in constant time. TypeScript has its own
  EksBlowfish (src/bcrypt.ts, no npm dependency); Rust uses the `bcrypt` crate's raw function (new
  dependency approved by the owner, rationale in rust/Cargo.toml). Tested with OpenBSD's and
  htpasswd's vectors in both, and in the `serve-auth` conformance case.
- **Synced browsing: `serve --watch --sync[=scroll]`** (johnhenry/sitefile#309): opt-in, for
  `serve --watch` and `serve -d --watch` (the record keeps it). Each open page reports its path,
  fragment and title (and with `=scroll` its scroll position) to `POST /__sitefile/client`
  (same origin only, size- and rate-limited, no query strings, form contents, keys or cookies);
  a navigation in one page is sent to the others as `{"type":"navigate"}` (and scrolling as
  `{"type":"scroll"}`), which follow unless a form field has focus. Connected pages are listed
  at `GET /__sitefile/clients` (loopback, non-browser clients only) and logged as `client`
  lines (`{"type":"client",…}` with `--log-format json`), for Sitefile Desktop. Without
  `--sync` nothing changes. Both implementations, with conformance cases.
- **`serve -d --watch ./dir`, and pages reload after a server restart** (johnhenry/sitefile#304):
  a detached server can watch a plain directory (no Sitefile): it re-reads it on change and
  live-reloads open pages, CSS swaps included; `--poll`/`--poll-interval` apply. The record keeps
  `watch` and `pollMs`, so `server restart` watches again. Every live-reload stream now starts with
  `id: <instance>`, and a page that reconnects with another instance's `Last-Event-ID` (the server
  restarted) is told to reload. Both implementations, with conformance cases.
- **`IMPORT … AS tree` reads gzip-wrapped Web Bundles** (johnhenry/sitefile#141): after
  gunzip, a Web Bundle is unpacked like a plain `.wbn` instead of failing with `gzip
  content is not a tar archive`, so bundles written by `@johnhenry/fileable`
  (`encode="wbn"`), `@johnhenry/packfile`'s `toArchive()` and `EXPORT … AS wbn COMPRESSION
  gzip` import. Checked-in fixtures from both tools (`test/fixtures/gzip-wbn`) are read
  by both implementations and a conformance case.
- **`bake` names a gzip Web Bundle target's default output like `build`** (johnhenry/sitefile#151):
  a target with `format: wbn` (or `warc`) and no `output`, whose Sitefile exports in that format
  with `COMPRESSION gzip`, now writes `dist/<target>.wbn.gz` (`.warc.gz`) instead of
  `dist/<target>.wbn`. Both implementations, with a conformance case.

## 0.0.3 (2026-11-09)

- **`serve` keys under `--tls-cert`, and `u`'s network URLs** (johnhenry/sitefile#300): `o` and `u`
  use `https://` for an HTTPS server, and `u` lists every interface address (the start line's
  `Network:` list) instead of only the default route's. Both implementations.
- **`serve --mime ext=type` and `--mime-file mime.types`** (the CLI half of
  johnhenry/sitefile#220): custom content types before the built-in table,
  kept in the server record. Both servers.
- **`serve --throttle 3g|slow-3g|<kbit>[/<ms>]`** (johnhenry/sitefile#227):
  per-response latency and bandwidth limits, shown in the start message and kept
  in the server record. Both servers.
- **`serve` compression** (johnhenry/sitefile#167): precompressed `<path>.br`
  / `<path>.gz` variants by `Accept-Encoding` (br first), `--compress` for gzip
  on the fly (byte-identical in both servers), `Vary: Accept-Encoding`, an ETag
  per encoding; ranges stay identity.
- **`serve --tls-cert/--tls-key`** (johnhenry/sitefile#170): HTTPS with your
  certificate (mkcert works), `https://` URLs, paths kept in the server record,
  liveness probe over TLS. No CA is created. HTTP/1.1 only. Both servers (Rust
  through rustls, already in its build).
- **Sharing safety for `serve`** (johnhenry/sitefile#191): `--random-route`
  (a secret path prefix), `--allow-ip`/`--deny-ip` CIDR blocks, `--stop-after`
  (with `expires` in the record), `X-Robots-Tag: noindex` on non-loopback
  binds, and client address and device on access-log lines of non-loopback
  clients. Both servers.
- **`serve --max-connections-per-ip <n>`** (johnhenry/sitefile#178): a
  non-loopback client over the cap gets `503` with `Retry-After: 1`; kept in the
  server record. Both servers.
- **`serve --auth user:password`, `--auth-file`, `SITEFILE_SERVE_AUTH`**
  (johnhenry/sitefile#177): HTTP basic authentication on every request (401
  with `WWW-Authenticate` otherwise), constant-time checks, only PBKDF2
  verifiers in the server record, `auth: true` in `servers --json`, a warning on
  non-loopback binds. htpasswd `{SHA}` entries; bcrypt is a follow-up. Both
  servers.
- **`serve` prints network URLs on `0.0.0.0` / `::`** (johnhenry/sitefile#169):
  a `Network:` line per non-loopback interface address (IPv4 first, IPv6 in
  brackets), and `servers --json` gains `networkUrls`. Both implementations
  (Rust reads the interfaces with `getifaddrs`, no new dependency).
- **`serve --log-format json`, `--log-ip`, `--quiet`** (johnhenry/sitefile#173):
  one JSON object per log line (request, started, stopped, warning, error,
  message), a stable contract in docs/CLI.md, identical in both servers; kept in
  the server record. `server logs --json` converts text logs of older servers.
- **`serve --max-age`, `--immutable`, `--max-age-html`** (johnhenry/sitefile#175):
  preview production `Cache-Control` on files (HTML keeps `no-cache` unless
  `--max-age-html`); `_headers` still wins; kept in the server record. Both
  servers.
- **Portable paths** (johnhenry/sitefile#222): EXPORT warns about exported
  paths Windows cannot hold (reserved names such as `aux.html`, `:` and other
  forbidden characters, a trailing dot or space) and about `_` files and
  folders without `/.nojekyll` (GitHub Pages); `build --strict-paths` makes
  them one `E_PATH_PORTABLE` error. A CHECKLINKS broken link whose target
  differs from a file only in case names that file. Both implementations, with
  conformance cases.
- **MIME: custom content types** (johnhenry/sitefile#220): `MIME <.ext>
  <type/subtype>` adds a `/*.ext` `Content-Type` rule to `/_headers` (in
  source order with HEADER), which `serve`, the hosts and `EXPORT … AS wbn`
  use. Both implementations, with conformance cases. The CLI's `--mime` flag
  is not part of this change.
- **CSP: Content-Security-Policy from inline hashes** (johnhenry/sitefile#219):
  `CSP [POLICY <policy>] [META]` writes a per-page policy to `/_headers` (or a
  `<meta>` with META) that allows each page's inline scripts and styles by
  their SHA-256 instead of `'unsafe-inline'`. Both implementations, with
  conformance cases; example `examples/csp`.
- **Development 404s and what-answered log notes** (johnhenry/sitefile#201):
  a foreground or `--watch` server lists near misses on its 404 page
  (letter-case differences, `_redirects` rules that matched the path but not
  their query or conditions), and access-log lines note a clean URL, the SPA
  fallback or the 404.html that answered. Both implementations.
- **`serve --host-profile` and `--html-handling`** (johnhenry/sitefile#192):
  route like Netlify, Cloudflare Pages, Vercel, GitHub Pages or Firebase
  (canonical page URLs and their redirect status, whether `_redirects` and
  `_headers` are read, which 404 answers, Cloudflare's SPA fallback), or pick
  Cloudflare's `auto`, `force-slash`, `drop-slash` or `none` directly. Kept in
  the server record. Both implementations, with a conformance case per mode.
- **PRECACHE: a service-worker precache manifest** (johnhenry/sitefile#216):
  `PRECACHE <pattern>… [TO <dest>] [INTO <service-worker>]` writes a
  Workbox-style `[{url, revision}]` list (10 hex digits of the SHA-256;
  `null` for fingerprinted files) to `/sw-manifest.json` and/or injects it at
  `self.__WB_MANIFEST`. Both implementations, with conformance cases; example
  `examples/precache`.
- **`serve --rewrite-base <url>`** (johnhenry/sitefile#196): the production
  URL in served HTML, CSS and XML becomes the local origin (and `--base`), so
  a preview with absolute self-links stays local. On by default in
  `serve --watch` (from EXPORT, SITEMAP or FEED BASE; `--no-rewrite-base`
  turns it off); never applied to exports. Both implementations.
- **`serve -d` printed its `Started …` line twice** (a merge of
  johnhenry/sitefile#195): it is printed once, with the `--base` URL.
- **ROBOTS and SECURITY_TXT** (johnhenry/sitefile#217): `ROBOTS [ALLOW|DISALLOW
  <path>]… [SITEMAP]` writes `/robots.txt` (with a `Sitemap:` line for each
  SITEMAP of the Sitefile); `SECURITY_TXT CONTACT <uri>… EXPIRES <date>
  [ENCRYPTION <uri>]… [POLICY <uri>]…` writes an RFC 9116
  `/.well-known/security.txt`, rejects a missing Contact or Expires and warns
  when Expires is near or past. Both implementations, with conformance cases;
  example `examples/robots`.
- **`serve --isolate`** (johnhenry/sitefile#197): COOP `same-origin`, COEP
  `require-corp` (or `--coep credentialless`) and CORP `same-origin` on every
  response, for SharedArrayBuffer and wasm threads; `_headers` still wins; kept
  in the server record. Both servers.
- **`serve --cors`** (johnhenry/sitefile#171): `Access-Control-Allow-Origin: *`
  on every response (`_headers` still wins) and `OPTIONS` preflights answered
  with `204`; kept in the server record. Both servers.
- **`serve` proxies** (johnhenry/sitefile#172): a `_redirects` rule with status
  200 and an `http(s)://` target forwards the request there, as on Netlify,
  and `--proxy /api=http://localhost:3000` does the same for a dev backend.
  This is off unless allowed: a `_redirects` proxy rule only reaches hosts in
  `--allow-hosts`, and any other host gets a `502` naming the flag to add. The
  build fetch policy applies (https unless `--allow-http`, public addresses
  unless `--allow-private-network`, timeouts, every hop checked). Only GET and
  HEAD are proxied, without cookies or credentials, and redirects are passed
  on. `import-config` now also translates rewrites to URLs (Vercel,
  Firebase).

- **`serve` Host allow-list against DNS rebinding** (johnhenry/sitefile#190):
  both servers answer `403` unless `Host` is `localhost`, `*.localhost` or an
  IP address; `--allowed-host <name>` (repeatable; `.example.test` for
  subdomains, `*` for any) adds names and is kept in the server record.
- **PRECOMPRESS writes `.gz` sidecars** (johnhenry/sitefile#203):
  `PRECOMPRESS [--overwrite] [gzip] <pattern>… [MIN <bytes>]` writes
  `<file>.gz` next to matching text files of at least MIN bytes (default 1024)
  when smaller, with the shared deterministic deflate encoder, for nginx
  `gzip_static` and Caddy `precompressed`. `br` and `zstd` are rejected as not
  supported yet. Both implementations, with conformance cases; example
  `examples/precompress`.
- **`serve` in a terminal** (johnhenry/sitefile#224): single keys in a
  foreground `serve` or `serve --watch`:
  - `o` opens the browser;
  - `u` prints the local URL, plus the network URL and its QR code when
    bound to every interface;
  - `r` rebuilds, or re-reads a served directory;
  - `c` clears the screen;
  - `q` quits;
  - `h` lists the keys.

  `--open[=path]` opens the browser at start (`$BROWSER`, else the system
  default). `--qr` prints a QR code of the network URL. The QR encoder is
  shared by both implementations: they check the same golden fixtures and
  the standard's format and version bits.
- **WACZ export** (johnhenry/sitefile#206, WACZ part): `EXPORT / AS wacz BASE
  <url>` (or `-o site.wacz`) writes a deterministic WACZ 1.1.1 package that
  ReplayWeb.page opens: the site's WARC as `archive/data.warc.gz` (the same
  bytes as `AS warc COMPRESSION gzip`), a sorted CDXJ index with each record's
  offset and length, `pages/pages.jsonl` with every HTML page and its
  `<title>`, and `datapackage.json` with `datapackage-digest.json`. Both
  implementations; conformance case `ok-wacz`.
- **`serve --base /repo/`** (johnhenry/sitefile#195): serves the site under
  a path prefix (GitHub Pages project sites): `/` redirects to it, `/repo`
  gets its slash, everything else is 404, and the server's redirects and
  `_redirects` path targets stay under it. `serve --watch` defaults it to the
  path of the EXPORT BASE URL. Kept in the server record and shown in URLs.
  Both implementations.
- **`import-config` reads what serve now understands** (johnhenry/sitefile#204,
  after #193): `:placeholders` in sources and targets (Netlify, Vercel `:name`
  segments, Firebase `:name` and `:name*`), Netlify `query` and `conditions`
  (`Language`, `Country`, `Cookie`), and statuses 410 and 451 are now
  translated rather than listed as unsupported. A target `:name` that the
  source does not capture is still refused.
- **`EXPORT … AS epub`** (johnhenry/sitefile#209): an EPUB 3 book of the
  site's XHTML pages (index first), with a generated package document and
  navigation document (or the site's `/nav.xhtml`), deterministic metadata
  and `mimetype` stored first without an extra field. The zip writer takes a
  list of entries to write first that way, in both implementations. Example
  `examples/book`; conformance `example/book:epub-*`, `case/err-epub-no-page`.

- **`serve --spa` falls back by navigation** (johnhenry/sitefile#194): the
  app shell answers only page navigations (`Sec-Fetch-Mode`/`Sec-Fetch-Dest`,
  else `Accept: text/html`), never subresources, so `/users/jane.doe` works
  and a missing script stays 404. The shell is the nearest `200.html`
  (Surge) or `index.html` (nested apps such as `/admin/`); `--spa-exclude
  <glob>` skips paths and `--spa-fallback <path>` picks one file. Both
  implementations.
- **`EXPORT … FOR <host>`** (johnhenry/sitefile#205): writes the REDIRECT
  and HEADER rules (and FINGERPRINT's cache headers) as Netlify, Cloudflare
  Pages, Vercel (Build Output API v3), Firebase Hosting (`firebase.json`),
  Azure Static Web Apps (`staticwebapp.config.json`), GitHub Pages
  (`.nojekyll`, `CNAME` from `BASE`) or S3 (website configuration and
  per-object metadata) read them. A rule the host cannot express as Netlify
  applies it is `E_EXPORT` naming the rule; `build --lossy` leaves it out
  with a warning. This includes a redirect that a file in the export would
  answer first on Netlify, on hosts that apply redirects first. Both
  implementations, with a conformance case per host.

- **`_redirects`: placeholders, query matching, conditions, 410/451, nearest
  404 and warnings** (johnhenry/sitefile#193): `sitefile serve` understands
  `:placeholders` (`/blog/:year/:slug /posts/:slug`), query parameters
  (`/store id=:id /items/:id`), `Language=`, `Cookie=` and `Country=`
  conditions (`--country` sets the country), statuses 410 and 451, and a
  `404.html` in the nearest directory. Every `_redirects`/`_headers` line it
  ignores is a warning with its line and reason (`--strict-site-files` makes
  them an error), `validate` warns about REDIRECT/HEADER lines serve would
  ignore (lint rule `serve-ignored`), and the access log names the rule that
  answered (`→ /new (_redirects:3)`).
- **CANONICAL links and split sitemaps** (johnhenry/sitefile#218):
  `CANONICAL BASE <url> [PRETTY]` adds `<link rel="canonical">` before
  `</head>` of every page that has none (PRETTY drops `.html`), and SITEMAP
  writes a sitemap index with numbered parts above 50,000 URLs or 50 MiB.
  Both implementations, with conformance cases; example `examples/canonical`.
  hreflang alternates are not done yet.
- **`--oci-layers <n>`** (johnhenry/sitefile#214): split an oci image's files
  over `n` site layers (1-64, by a hash of each path) so pushing a new version
  uploads only the layers whose files changed; `dev.sitefile.layers` in the
  config marks them, and every reader (store, save, serve, push, pull,
  `FROM image`) merges them. Default unchanged (one layer, same image IDs).
  Both implementations; conformance `example/blog:oci-layers-*`,
  `case/steps-oci-layers`.
- **Identical `--help` in both CLIs**: the `--node` line now reads "default
  $SITEFILE_NODE, else the default Node, see docs/PLUGINS.md" in both. The
  default itself differs (the TypeScript CLI's own Node, `node` on `PATH` for
  the Rust binary), and that is now listed in docs/RUST.md "Known
  differences". `save --help` in the Rust binary now lists `car`, `html` and
  `mhtml` too. A `help-text` conformance case compares every command's help.
- **`serve`: `Last-Modified` and `103 Early Hints`** (johnhenry/sitefile#228):
  file responses carry `Last-Modified` (image: when it was stored; directory:
  newest file mtime; archive: its mtime; `--watch`: the build time), and
  `If-Modified-Since` without `If-None-Match` gives `304`. An HTML page whose
  `_headers` `Link` preloads or preconnects is preceded by a `103 Early Hints`
  response with those links (HTTP/1.1 `GET` only). Both servers.
- **`sitefile import-config`** (johnhenry/sitefile#204): translates
  netlify.toml, vercel.json, firebase.json, staticwebapp.config.json,
  wrangler.toml/.json (`[assets]`) and an `.htaccess` subset into the
  `_redirects` and `_headers` that `sitefile serve` understands today. Every
  rule written is checked against serve's parser. Placeholders, conditions,
  regular expressions, proxies and settings with no `_redirects` form are
  listed as unsupported, never half translated. `--json` lists both. It reads
  the TOML files with a small TOML subset shared by both implementations.
  Fixtures for every format are conformance cases.
- **`serve` answers byte ranges** (johnhenry/sitefile#166): `Accept-Ranges:
  bytes` on file responses; a single `Range` on `GET` gets `206` with
  `Content-Range`, an unsatisfiable one `416`; `If-Range` (strong ETag match)
  and `HEAD` are handled; multiple ranges are ignored (the whole file). Both
  servers; `_headers` cannot set `accept-ranges` or `content-range`.
- **`sitefile up`, `down` and `ps`** (johnhenry/sitefile#223): a servers file
  (`sitefile.servers.yaml`, `.yml` or `.json`) names several detached servers
  (`source`, `publish`, `spa`). `up` starts them all, idempotently: it leaves
  running ones alone, restarts exited ones and replaces changed ones. `down`
  stops and removes the ones it started, and `ps` lists them, including those
  not created yet. Sources are relative to the servers file. Server records
  gain an optional `project` field. Both implementations, with conformance
  cases.
- **`serve x.zip` serves in place** (#213): the zip is checked and indexed at
  start and each entry is read from the file per request, so memory stays
  flat for large zips; responses are unchanged, except that gzip clients get
  deflated entries passed through as `content-encoding: gzip` (no
  re-encoding). Library: `openZipFile`/`openZipArchive`/`loadServedSite` and
  `SiteServerOptions.content` (Rust: `open_zip_file`, `open_zip_archive`,
  `load_served_site`, `SiteServerOptions::content`). Both implementations.
- **E_TYPE names the format** (#221): an xz, zstd or bzip2 stream, a 7z or a
  RAR archive given to `IMPORT … AS tree` or `serve` is named in the error,
  with what to convert it to. (zstd decoding is not added: the Rust side has
  no zstd decoder without a new dependency; see #221.) Both implementations.
- **ZIP64 zips are read** (#185): the zip64 end record and locator and the
  0x0001 extra field (central and local) are read, so zips from Python's
  `force_zip64`, Java, Go and Node `archiver` with `forceZip64` import and
  serve; the archive limits still refuse large ones. Writing ZIP64 stays
  unsupported. Both implementations.
- **Zip local headers are cross-checked** (#184): a local header whose name,
  compression method or sizes (without a data descriptor) differ from the
  central directory, or entries whose bytes overlap, are `E_ARCHIVE_UNSAFE`,
  so sitefile never extracts different files than `unzip` or a browser would.
  Directory entries' local headers are now checked too. Both implementations.
- **Zip CRC-32 check** (#183): every extracted zip entry is checked against
  its central-directory CRC-32; a mismatch is `E_ARCHIVE` naming the entry
  (`IMPORT … AS tree`, `serve x.zip`). Both implementations.
- **Zip names without the UTF-8 flag** (#182): names without general-purpose
  bit 11 are read from the Info-ZIP Unicode Path field (0x7075) when its CRC
  matches, else as UTF-8 when valid, else as CP437 (they used to become
  U+FFFD, and two names could collide). Applies to `IMPORT … AS tree` and
  `serve x.zip`, in both implementations.
- **Zip export stores already-compressed media** (#203, writer half): png,
  jpg, webp, avif, woff2, mp4, zip, gz and similar extensions are stored
  without running deflate, so exports of media-heavy sites are faster. Zip
  bytes change only for such entries that deflate had shrunk slightly; tar.gz
  and OCI layers (image IDs) are unchanged. Both implementations, with a
  byte-for-byte conformance case (`zip-stored-media`).
- **Zip export writes the extended timestamp** (#187): every entry carries the
  0x5455 "UT" extra field (mtime only) in its local and central header, so
  `SOURCE_DATE_EPOCH` survives extraction in any time zone (unzippers read
  the DOS time as local time). **This changes zip export bytes**: every
  `-o x.zip` (and `EXPORT … AS zip`) output differs from 0.0.2's, still
  deterministic and identical across the TypeScript and Rust writers (their
  byte-for-byte fixtures are updated together). Image IDs are not affected.
- **Compression Dictionary Transport, experimental** (johnhenry/sitefile#215):
  `build --experimental-dictionary <previous>` adds `Use-As-Dictionary`
  headers for scripts, styles, JSON, wasm and HTML, and a `<path>.dcz`
  Zstandard delta against the previous build for each that changed;
  `serve` answers `Available-Dictionary` + `Accept-Encoding: dcz` with it.
  A small deterministic Zstandard encoder shared by both implementations
  (`src/zstd.ts`, `rust/src/zstd.rs`); frames decode with libzstd.
  Conformance cases `steps-dictionary`, `serve-dictionary`.
- **`EXPORT … AS swbn KEY <secret-id>`** (johnhenry/sitefile#207): a Signed
  Web Bundle for Isolated Web Apps, signed with an Ed25519 PEM key passed as
  `--secret id=<id>,src=key.pem` (never stored). The output is
  byte-identical to `wbn-sign` 0.3.1's; `build` prints the Web Bundle ID.
  The Rust port signs with `ring`'s Ed25519 (already in the build through rustls).
  `--secret` values may now contain line breaks; a value used as an HTTP
  header still may not. Conformance cases `ok-swbn`, `err-swbn-*`.
- **WARC export, import and serve** (johnhenry/sitefile#206, WARC part):
  `EXPORT / AS warc BASE <url>` writes a deterministic WARC/1.1 file (one
  `response` record per file with its `_headers`, directory indexes at their
  directory URL; `COMPRESSION gzip` or `-o x.warc.gz` gzips each record);
  `IMPORT … AS tree` and `sitefile serve` read `.warc` and `.warc.gz`. Both
  implementations; conformance cases `ok-warc`, `ok-warc-gzip`,
  `ok-warc-import`. WACZ follows once the zip writer work lands.
- **DOM-morphing reload with scroll restore** (johnhenry/sitefile#200): when a
  rebuild changed only existing HTML files, the reload event carries
  `"morph":true` and pages update in place (scroll, focus and form input
  stay), falling back to a full reload when their scripts changed. Full
  reloads keep the scroll position. `--reload full` turns morphing off.
- **`serve --watch --navigate-to-changed`** (johnhenry/sitefile#199): after a
  rebuild that changed exactly one page, the reload event carries its URL
  (`{"type":"reload","path":"/posts/hello/"}`) and open pages go there.
- **Build-error overlay and Rebuilding badge** (johnhenry/sitefile#198): the
  `serve --watch` stream sends `{"type":"building"}` when a rebuild starts,
  `{"type":"error",code,message,file,line,column}` when it fails (also to
  pages that connect while it is broken) and `{"type":"ok"}` for a good
  rebuild with identical output. Pages show a badge while rebuilding and a
  dismissible overlay (in a shadow root) on errors; `--no-overlay` turns
  both off.
- **Browser console errors in the `serve --watch` log** (johnhenry/sitefile#174):
  the live-reload client forwards uncaught errors, unhandled rejections,
  `console.error` and `console.warn` (`--console`: also `log` and `info`) to
  `POST /__sitefile/console`, and the server prints them as `browser error: ...`
  lines. Same-origin only (`Origin` must match `Host`), 16 KiB per message,
  50 messages per 10 s.
- **`serve --watch` for a plain directory, with CSS injection**
  (johnhenry/sitefile#168): `serve --watch ./dir` on a directory without a
  `Sitefile` (and without `-f`, `--target` or `--build-arg*`) serves it as it
  is and re-reads it on change. Events are now JSON:
  `{"type":"reload"}`, or `{"type":"css","paths":[...]}` when only existing
  stylesheets changed, in which case pages swap the `<link>` instead of
  reloading (`--no-css-inject` turns that off). A rebuild with identical
  output sends no event.
- **`--poll` for watch mode** (johnhenry/sitefile#225): `build --watch` and
  `serve --watch` take `--poll` (stat polling every 1000 ms instead of file
  system events, for network shares, Docker bind mounts and WSL) and
  `--poll-interval <ms>` (implies `--poll`).
- **Live reload through tunnels and proxies** (johnhenry/sitefile#226): the
  `/__sitefile/reload` stream is sent with `X-Accel-Buffering: no` and
  `Cache-Control: no-cache, no-transform`, and the TypeScript server now sends
  the same `: ping` comment every 15 s as the Rust one, so a buffering or
  idle-cutting proxy passes events through. The client finds the stream
  relative to its own URL and, when an answer is not an event stream (a proxy
  error page), reconnects with backoff (1 s doubling to 30 s).
- **Live reload gets past caching service workers** (johnhenry/sitefile#229):
  before reloading after a rebuild, the `serve --watch` client unregisters the
  page origin's service workers and empties its Cache Storage, so a site with
  a caching service worker shows the new build. `--keep-service-workers`
  turns it off.
- **`sitefile hosts`** (johnhenry/sitefile#176): lists the hosts a build would
  contact (remote IMPORTs, FROM image registries, the BASE registry) from the
  plan alone, with what needs each and its status under `--allow-hosts`,
  `--deny-hosts`, `--network strict` and `--allow-secret-host` (`--json` with
  `needs`). Nothing is fetched. Both implementations, with a conformance case.
- **`serve`: `/about/` no longer 404s when only `about.html` exists**
  (johnhenry/sitefile#188): it redirects (`301`, query kept) to the clean URL
  `/about`, in both servers. `/about.html` still answers 200; which spelling
  is canonical is johnhenry/sitefile#192.
- **`serve` accepts absolute-form request targets** (johnhenry/sitefile#189):
  `GET http://host/path?q HTTP/1.1` is answered like `GET /path?q` (the
  authority is ignored) instead of `400`, in both servers, as RFC 9112
  requires.
- **Extensionless well-known files get their type** (johnhenry/sitefile#180):
  `serve` and Web Bundle export send `/.well-known/apple-app-site-association`
  (and `/apple-app-site-association`), `openid-configuration`,
  `oauth-authorization-server` and `nodeinfo` as `application/json`,
  `webfinger` as `application/jrd+json` and `host-meta` as
  `application/xrd+xml`, instead of `application/octet-stream`. Extension
  matching is ASCII case-insensitive in both implementations.
- **`EXPORT … AS html` and `AS mhtml`** (johnhenry/sitefile#210): a single
  self-contained page. `html` inlines every asset `index.html` references
  (and what its stylesheets reference) as `data:` URIs; `mhtml` writes the
  page and the same assets as one `multipart/related` file under `BASE`
  (default `https://site.invalid/`). A missing asset fails with `E_EXPORT`;
  links, other pages and external URLs stay. Both implementations;
  conformance cases `ok-html`, `ok-mhtml`, `err-html-missing`. The reference
  scanner now records each attribute URL's element (`img src`).
- **`EXPORT … AS car`** (johnhenry/sitefile#208): an IPFS CARv1 file of the
  tree as a UnixFS DAG (raw leaves, 256 KiB chunks, balanced 174-link file
  nodes, CIDv1), the same DAG and root CID as kubo's `ipfs add -r --hidden
  --cid-version=1` (and the same bytes as its `ipfs dag export`). `-o x.car`
  selects it; `build` and `save` print the root CID. Both implementations;
  conformance cases `example/blog:car-bytes`, `case/ok-car`.
- **A fuller content-type table** (johnhenry/sitefile#179): `serve` and Web
  Bundle export type 75 extensions (WebVTT, XSLT, feeds, `.cjs`, source maps,
  fonts, more images, audio, video, HLS/DASH, glTF, archives, ...) instead of
  ~24, so files no longer arrive as `application/octet-stream` under
  `nosniff`. One generated table (`tools/gen-mime.mjs`) feeds both
  implementations. A `serve` conformance case kind (`"command": "serve"`)
  compares both servers' answers to raw HTTP requests.
- **Choose the Node that runs JavaScript plugins** (johnhenry/sitefile#159):
  `--node /abs/path`, `SITEFILE_NODE` or `BuildOptions.node` / `node` names
  the binary (relative paths are a usage error); the default stays the running
  Node (TypeScript) or `node` on PATH (Rust). Before the first plugin starts
  the binary is resolved, its `--version` must be at least 26.0.0 (Node 25
  added network permissions), and `plugins run on node <version> (<path>)` is
  printed. An older binary fails with `E_PLUGIN` at the `PLUGIN` line. `bake`
  passes `--node` through.
- **`sitefile diff`** (johnhenry/sitefile#212): files added, removed and
  changed (with sizes, digests and modes) between two images, directories or
  archives, plus the `_redirects`/`_headers` rules added and removed;
  `--json` and `--exit-code`. Conformance step case `steps-diff`.

- **OS metadata is filtered from archives** (#186): `IMPORT … AS tree` and
  `serve` of a zip, tar or Web Bundle (and `serve ./dir`) drop `__MACOSX/`,
  `._*`, `.DS_Store`, `Icon\r`, `Thumbs.db` and `desktop.ini`, with a warning
  giving the count; `--keep-os-metadata` (`keepOsMetadata`) keeps them. A
  Finder-made zip is now a single top-level folder. Changes the output (and
  image ID) of builds that imported such archives. Both implementations.
- **File manifests and `sitefile verify`** (johnhenry/sitefile#211):
  `build --manifest <file>` and `save --manifest <file>` write every exported
  file's path, size and SHA-256 with an RFC 6962 Merkle root; `sitefile verify
  <dir|archive|image> --manifest <file> [--json]` reports missing, changed and
  extra files and fails with `E_INTEGRITY`. Same bytes from both
  implementations; conformance step cases `steps-verify*`.
- **JavaScript plugins get a memory limit** (johnhenry/sitefile#157): the
  plugin process starts with `--max-old-space-size`, set by the new
  `--plugin-memory <MiB>` flag (default 1024, the same as the wasm linear
  memory cap, which the flag now sets too; `bake` passes it through). A plugin
  that passes it fails with `E_PLUGIN: … ran out of memory (more than the N MiB
  limit)` instead of V8's stack trace. Library: `PluginPolicy.maxMemoryMiB` /
  `max_memory_mib`.
- **Live reload works under a strict CSP and leaves fetch()ed HTML alone**
  (johnhenry/sitefile#181): `serve --watch` injects
  `<script src="/__sitefile/reload.js"></script>` (a same-origin script that
  `script-src 'self'` allows) instead of an inline script, and only into page
  navigations (`Sec-Fetch-Mode: navigate`, else `Sec-Fetch-Dest`, else an
  `Accept` naming `text/html`), so an HTML fragment loaded with `fetch()` is
  served unchanged. A `_headers` CSP that still blocks the script or the event
  stream gets a one-time warning. The client script has one source
  (`src/reload-client.ts`), which the Rust server compiles in. New watch-mode
  conformance cases (`conformance/watch.mjs`) compare both servers' responses
  and events.
- **FINGERPRINT writes cache headers and SRI** (johnhenry/sitefile#202):
  EXPORT adds `Cache-Control: public, max-age=31536000, immutable` for the
  fingerprinted files (a `/dir/*` rule when a directory holds only them) and
  `no-cache` for the pages to `/_headers`, unless `--no-cache-headers` or a
  HEADER sets `Cache-Control`. `FINGERPRINT … INTEGRITY` adds
  `integrity="sha384-…"` to the `<script src>` and
  `<link rel=stylesheet|modulepreload>` tags that load a renamed file. Both
  implementations, with conformance cases.
- **Network gating** (johnhenry/sitefile#176): a host refused because it
  matches no `--allow-hosts` rule now says which flag to add (`; add
  --allow-hosts <host>`) and carries `needs` (`kind: 'host'`,
  `NeedsKind::Host`), like a plugin that was not allowed. Opt-in strict mode,
  `--network strict` or `SITEFILE_NETWORK=strict`, allows only listed hosts
  (none when none are listed) and sends an `IMPORT … SECRET` only to a host
  that `--allow-secret-host <id>=<host>` names (`kind: 'secret-host'`). The
  default stays `open`. With `--json`, a failed command also prints
  `{"error": {code, message, span, needs}}` on stdout, and `outdated --json`
  error rows include `needs`. Both implementations, with conformance cases.
- **JavaScript plugins declare whether they may be cached**
  (johnhenry/sitefile#160): `export const cache = true` says a plugin is
  deterministic; `cache = false` opts out as before; any other value fails
  with `E_PLUGIN`. A JS plugin that exports neither is still cached, with one
  warning per build when results are cached or memoized. The examples' JS
  plugins export `cache = true`. docs/PLUGINS.md now says that module state
  carries over between calls and lists what is trusted as-is (`--cache-from`
  results, the local TRANSFORM cache, the Rust wasm module cache); the README
  security model links it.
- **`INTEGRITY` on a JavaScript plugin pins its folder** (johnhenry/sitefile#158):
  a JS plugin can read and import every file in its folder, so its
  `INTEGRITY` is now the folder digest (`sha256:` + the digest the TRANSFORM
  cache already uses) instead of the module file's. A changed helper, data
  file or vendored dependency fails with `E_INTEGRITY`, the error gives the
  folder's current digest, and a pinned folder may not contain symlinks.
  **Breaking:** an existing pin on a JS plugin (the module file's digest)
  fails until replaced with the digest from the error. Wasm pins are
  unchanged.

## 0.0.2 (2026-11-08)

- **Plugin console output keeps its order** (johnhenry/sitefile#164): a
  plugin's console lines are written before its result, in both the
  TypeScript and Rust runners, so they always become build warnings (a race
  dropped some). Fixed in 5689229 (#164).
- **Docs: the tool is "sitefile".** The product name is lowercase where it
  stands alone; "Sitefile" stays for the file (`Sitefile`, `Sitefile.lock`, "a
  Sitefile") and the language. The desktop app is Sitefile Desktop.

## 0.0.1 (2026-11-08)

- **`serve` serves archive files** (johnhenry/sitefile#155): `sitefile serve
  site.zip` (and `serve -d`) serves a zip, tar, tar.gz/tgz, Web Bundle or OCI
  image archive (`build -o x.oci.tar`, `save`) the way it serves a directory.
  The format comes from the bytes; a path-like argument that is a file is an
  archive, and a bare name is an archive file when no image has that name.
  Zip, tar and wbn are extracted with the default archive limits and served
  without hidden files (as a directory is); an OCI archive serves its first
  image as the store would, with every blob checked against its digest. The
  file is read again on every start and `server restart`. Server records gain
  `{"kind": "archive", "path": …}` (older records load unchanged); Rust adds
  `ServerSource::Archive`, `servers::load_archive_tree` and
  `load_archive_tree_with`, with every existing signature unchanged. A file
  that is not an archive is `E_TYPE` naming it. docs/CLI.md, "Site servers".
- **Explicit network settings: proxy, host rules, connect/read timeouts**
  (johnhenry/sitefile#156), for networks that need a proxy and for sitefile
  Desktop's Settings screen. `--proxy` / `SITEFILE_PROXY` (an `http://` proxy:
  a CONNECT tunnel for https, absolute form for http; `HTTP(S)_PROXY` is still
  never read), `--no-proxy` / `SITEFILE_NO_PROXY` (`NO_PROXY` syntax),
  `--allow-hosts` / `SITEFILE_ALLOW_HOSTS` and `--deny-hosts` /
  `SITEFILE_DENY_HOSTS` (checked on every hop, registries included; deny beats
  allow; the new code `E_HOST_BLOCKED` names the rule), and `--connect-timeout`
  / `--read-timeout` / `SITEFILE_FETCH_TIMEOUT`, on `build`, `validate`,
  `inspect`, `graph`, `why`, `pull`, `push`, `vendor` and `outdated`. A proxy
  never widens the fetch policy: the target is resolved and checked against
  the private-address rule before the proxy is asked. Embedders pass the same
  settings as `FetchPolicy.network` / `RegistryOptions.network`
  (`NetworkSettings`, additive in both implementations). docs/CLI.md,
  "Network"; `test/network.test.ts`, `rust/src/resources/network.rs`, and the
  `net-proxy*`, `net-no-proxy`, `net-allow-hosts` and `net-deny-hosts`
  conformance cases. Added in c131eb3 (#162).

- **Library API for embedders** (johnhenry/sitefile#153), found by embedding
  the crate in Sitefile Desktop. Rust: `servers::serve_detached`,
  `restart_detached`, `start_detached`, `stop_server`, `resolve_source`,
  `parse_publish` and `DetachedServe` (the CLI's `serve -d`, `server restart`
  and `server stop` now call them); `executor::store_build_as_image` with
  `ImageInfo` and `StoredImage` (what `build -t` calls);
  `BuildOptions::store_home`, so `FROM <local image>`, `BASE` and the wasm
  module cache use an embedder's store instead of `$SITEFILE_HOME`;
  `BuildOptions::cancel` with `CancelToken`, checked between imports, stages,
  operations and plugin or tool calls, failing with the new code
  `E_CANCELLED`; detached workers are reaped on a background thread, so a
  long-lived host can stop them without waiting out the grace period.
  Both implementations: TRANSFORM cache entries record their PLUGIN or TOOL
  (`"plugin"`, same bytes in both; older entries are still read, keys are
  unchanged), with `usage_by_plugin`/`usageByPlugin`,
  `prune_plugin`/`prunePlugin` and `sitefile cache prune --plugin <name>`; the
  `E_UNSUPPORTED` error of a PLUGIN or TOOL that is not allowed carries
  `needs` (kind, name, flag), with the message unchanged. CLI output is
  otherwise unchanged. docs/RUST.md, "Embedding the crate";
  `rust/tests/embed.rs`. Added in e0c555d (#154).

- **`EXPORT … AS wbn COMPRESSION gzip`** (johnhenry/sitefile#143): a Web Bundle
  export can now be gzip(`application/webbundle`), the `.wbn` archive format of
  `@johnhenry/packfile` (`toArchive`/`fromArchive`) and `@johnhenry/fileable`
  (`encode="wbn"`). `COMPRESSION` used to be `E_VALIDATION` on anything but
  `oci`; it now applies to `oci` and `wbn`, and on `wbn` defaults to `none`, so
  existing exports are byte-for-byte unchanged. The gzip layer only wraps the
  finished bundle and uses the shared deterministic encoder (`src/deflate.ts`,
  `rust/src/deflate.rs`), so both CLIs write identical bytes. On the CLI,
  `-o site.wbn.gz` selects a gzipped wbn (also for `sitefile save`), the
  default destination of such a Sitefile is `dist.wbn.gz`, and the new
  `--compression gzip|none` overrides `EXPORT … COMPRESSION` for the export's
  format (oci or wbn; any other format is a usage error); `--oci-compression`
  stays as the oci-only spelling. A Sitefile's `COMPRESSION` belongs to its own
  `AS` format: `--format wbn` on an `AS oci COMPRESSION …` Sitefile does not
  inherit it. `test/packfile-interop.test.ts` now reads a gzip export built with
  `BASE https://packfile.invalid/` through plain `fromArchive(buffer)`; new
  conformance cases compare the bytes of both implementations. Added in
  3c537de (#149).

- **Example: a fileable plugin for TRANSFORM** (`examples/fileable/`,
  johnhenry/sitefile#145). A JavaScript plugin renders a `@johnhenry/fileable`
  tree into the build with fileable's in-memory `toFiles()` and returns
  `{ files }`, so a JSX file tree needs no directory or zip on disk in
  between. fileable stays out of sitefile's dependencies: it is a
  devDependency, and `examples/fileable/vendor.mjs` copies the files its
  browser entry point loads into the plugin folder (gitignored; nothing
  generated is committed), the only folder a plugin can read. Its `cmd`
  attribute and other features that need files, processes or the environment
  fail with a clear `E_PLUGIN`. Checked by `npm run examples` and by
  conformance (both CLIs). docs/PLUGINS.md, "Example: rendering a fileable
  tree". Added in 0b5c4b3 (#147).

- **`EXPORT … AS wbn` bakes HEADER and exact REDIRECT rules into the bundle's
  responses** (johnhenry/sitefile#144, #150). Each response gets the headers of the
  `/_headers` blocks matching its URL, with `sitefile serve`'s matching
  (`serve-rules.ts`; a directory URL like `<base>docs/` matches with its
  slash and gets its own response when its headers differ). Exact-path
  `/_redirects` rules with a 3xx status become responses with that status, a
  `location` and an empty body, in `serve`'s order (a forced `301!` replaces
  the file; other rules apply only where `serve` would find nothing). Splats,
  `200` rewrites and `404` rules stay in `/_redirects`, which, like
  `/_headers`, is still in the bundle. Bundles of trees without those files
  are byte-identical to before. packfile's `createWebBundleRouter()` now
  answers with the HEADER values and redirects (`test/packfile-interop.test.ts`);
  conformance cases `ok-wbn-rules` and `ok-wbn-rules-files` compare both
  implementations' bytes. The TypeScript `headersFor` no longer drops a
  header named `__proto__` (the Rust port never did); this also
  changes the TypeScript `sitefile serve`, which now sends such a header as
  the Rust binary does. Added in 429ab24 (#150).

## 0.0.0 — first npm release (2026-11-06)

`@johnhenry/sitefile` is a new package: sitefile was never published to npm
under any name, and `0.0.0` is its first version. It joins the @johnhenry
family as its static build orchestrator, next to `@johnhenry/fileable` (file
trees in JSX) and `@johnhenry/packfile` (the Web Bundle reader and server).

- **Published as `@johnhenry/sitefile`** (was `sitefile`, `private: true`,
  `0.1.0` in `package.json` only). The tarball ships `lib/src/` (compiled by
  `prepack`, no source maps), the README, `LICENSE` and this file; it has no
  runtime dependencies. The Rust port stays at `0.1.0` in `rust/Cargo.toml`
  and is not published (johnhenry/sitefile#69).
- **MIT `LICENSE` file added.** `package.json` and `rust/Cargo.toml` already
  said MIT. See johnhenry/sitefile#69.
- **Node floor raised from 22 to 26** (`engines`, `.nvmrc`, CI), the family
  floor. The suite passed unchanged on Node 26.
- **CI on every push and pull request** (johnhenry/sitefile#67): typecheck,
  tests and the examples smoke test (`npm run examples`), the Rust
  fmt/build/test (clippy non-blocking until triaged), conformance between the
  two implementations with the release binary, the VS Code extension and
  tree-sitter grammar tests, actionlint, and the family's workflow lint.
  `publish.yml` publishes from `main` through npm trusted publishing.
- **Interop with `@johnhenry/packfile` is tested**
  (`test/packfile-interop.test.ts`, packfile as a devDependency only): packfile
  reads a Sitefile `.wbn` back into exactly the exported files and serves it,
  and its `fromArchive()` reads the same bundle once gzipped. The other
  direction, importing gzip-wrapped bundles from fileable or packfile with
  `AS tree`, is johnhenry/sitefile#141.
- **Fixed: a replaced archive destination went unnoticed on Linux.** Before
  renaming the new archive into place, `exportFile` (and the Rust
  `export_file`) checked that the existing destination was still the file
  they inspected by device and inode number only. Linux often gives a file
  created right after an unlink the same inode number, so a destination
  swapped mid-export passed the check and was replaced. The check now also
  compares size and nanosecond `ctime`. Found by the new CI's first Linux
  run; the existing test only ever passed on macOS. Fixed in 0e0a1a1 (#142).
- **Fixed: a case-only collision inside one directory had no source line.**
  Two names that differ only in case in a directory read by `COPY` (possible
  on a case-sensitive file system) failed with `E_PATH_COLLISION` but without
  the instruction's line; both implementations now report it. Its test only
  runs on case-sensitive file systems, so it had never run. Fixed in 0e0a1a1
  (#142).
- **Docs:** README badges, `## Contents`, `## Install`, `## Adding a new
  plugin`, `## Security model` (the former "Safety defaults", with what stays
  the user's responsibility), `## Family`; `examples/README.md`;
  `AGENTS.md` reshaped into the family playbook with `CLAUDE.md` as a symlink.
