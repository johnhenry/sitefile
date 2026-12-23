# CLI reference

`sitefile <command> --help` prints the options of each command. Exit codes: `0` success, `1` an error
(`error[E_CODE]: message`), `2` a usage error.

## Building

```
sitefile build [context] [-f Sitefile] [-o out] [--format fmt] [-t name[:tag]]... [--target stage] [options]
sitefile validate [context] [--json] [--target stage] [--lint-disable rule[,rule…]]
sitefile inspect  [context] [--json] [--target stage]
sitefile graph    [context] [--json | --dot] [--target stage]
sitefile why <path> [context] [--json] [--target stage]
```

`validate --json` prints the plan: `file`, `vars`, `imports`, `stages`, `export` (the exported path), `exportAs` and,
with `--target`, `target`. `exportAs` is how the EXPORT is written: `{"format": "oci", "base":
"docker.io/library/nginx:alpine", "root": "/usr/share/nginx/html"}`, with `base` (the `BASE` clause), `root` (`AT`)
and `key` (the secret id of `AS swbn KEY`) only when the recipe gives them. The BuildKit frontend reads it
([DOCKER.md](DOCKER.md#6-docker-build-with-only-docker-installed-the-buildkit-frontend)).

`build` accepts these image-related options on top of the ones in the README:

| Option | Meaning |
| --- | --- |
| `-t, --tag name[:tag]` | also store the build as an image in the local store (repeatable). **With `-t` and no `-o`, only the store is written and nothing is created in the context; with both, both happen.** |
| `--format oci` / `-o x.oci.tar` | write an OCI image: an OCI archive for a `.tar` destination, an OCI layout directory otherwise (`dist.oci.tar` by default) |
| `--base <image>` | build the oci image on `<image>` (runnable; overrides `EXPORT ... AS oci BASE`); a bare name means Docker Hub. Pin it: `nginx:alpine@sha256:...` |
| `--insecure-registry host[:port]` | allow plain http to that registry (repeatable) |
| `--oci-root /path` | directory of the files inside the image layer (default `/srv/www`; overrides `EXPORT ... AT`) |
| `--compression gzip\|none` | overrides `EXPORT ... COMPRESSION` for the export's format. **oci**: the site layer encoding, `gzip` (default, `tar+gzip`) or `none` (plain `tar`, digest = diff_id); also the layer of `-t` images when the export is oci (or with `-t` and no `-o`). **wbn**: `gzip` wraps the whole bundle in gzip (`gzip(application/webbundle)`, what `@johnhenry/packfile`'s `fromArchive()` and `@johnhenry/fileable`'s `encode="wbn"` use), `none` (default) writes the plain bundle. Any other export format is a usage error. |
| `--oci-compression gzip\|none` | the same as `--compression`, for oci only (kept for existing scripts); giving both is a usage error |
| `-o x.wbn.gz` | selects `wbn` like `-o x.wbn` and gzips it (unless `--compression none`); with `EXPORT ... AS wbn COMPRESSION gzip` and no `-o`, the default destination is `dist.wbn.gz` |
| `--platform os/arch[,os/arch...]` | image platform (default `linux/amd64`). **A list writes one OCI image index over a manifest per platform**, with the site layer shared and, with `BASE`, each platform's own base layers; the image ID is the index digest (see [Multi-platform images](#multi-platform-images)). One platform, or a list that names one, is the image it always was. |
| `--label key=value` | add an OCI image config label (repeatable; overrides defaults such as `org.opencontainers.image.title`) |
| `--git-labels` | add `org.opencontainers.image.source`/`.revision` from the git checkout. Off by default: they change the image ID on every commit, and finding the checkout reads outside the context. Credentials in remote URLs are dropped. |
| `--provenance` | attach a [SLSA provenance](https://slsa.dev/provenance/v1) attestation to the oci image (see [Attestations](#attestations)) |
| `--sbom` | attach an SBOM attestation: a [CycloneDX](https://cyclonedx.org/) 1.6 file list (see [Attestations](#attestations)) |

`build`, `validate` and `inspect` also accept:

| Option | Meaning |
| --- | --- |
| `--allow-exec name[=/abs/path]` | allow a `TOOL name` (an external program) to run; repeatable. A bare name is looked up on `PATH` when the build starts and the resolved real path is printed (`tool ffmpeg -> /opt/homebrew/bin/ffmpeg`). A `TOOL` that is not allowed fails with `E_UNSUPPORTED` naming the flag to add. The program runs **with your privileges**: allow only what you trust. |
| `--allow-plugin name` | allow the JavaScript `PLUGIN name` to run; repeatable. A JS `PLUGIN` that is not allowed fails with `E_UNSUPPORTED` at its line, naming the flag to add, before any import is fetched or any plugin process starts. A name that matches no `PLUGIN` is a warning. WebAssembly plugins need no flag. `validate` never runs plugins; `inspect` builds in memory, so it needs the flag like `build`. |
| `--allow-plugins` | allow every JavaScript `PLUGIN` in the Sitefile. Use it only for a Sitefile you trust as much as its plugin code. |
| `--no-cache` | do not read or write the TRANSFORM result cache for this build |
| `--strict-paths` | fail with `E_PATH_PORTABLE` (listing every problem) instead of warning when an exported path cannot be written on Windows, or a file or folder starts with `_` and there is no `/.nojekyll` (GitHub Pages). See [LANGUAGE.md](LANGUAGE.md#portable-paths). |
| `--keep-os-metadata` | keep OS metadata files in archives imported `AS tree`. By default `__MACOSX/` (anywhere in the path), AppleDouble `._*` files, `.DS_Store`, Finder's `Icon\r`, and `Thumbs.db` and `desktop.ini` (any case) are dropped, with one warning per import: `IMPORT s: skipped 6 OS metadata files (...); --keep-os-metadata keeps them`. Build-context directories are not filtered (use `.sitefileignore`). |
| `--strict-pins` | fail with `E_UNPINNED`, before fetching anything, when a remote `IMPORT` has neither `INTEGRITY` nor a `Sitefile.lock` entry, or a registry `FROM image` or the `BASE` image is neither `@sha256:`-pinned nor locked. `validate --strict-pins` and `graph --strict-pins` check the same without building (they read `Sitefile.lock`); with `--provenance` the pins are recorded. Conflicts with `--update-lock`. See [LANGUAGE.md](LANGUAGE.md#remote-sources-and-the-lockfile). |
| `--lossy` | with `EXPORT … FOR <host>`, leave out (with a warning) the REDIRECT and HEADER rules the host cannot express, instead of failing with `E_EXPORT`. See [LANGUAGE.md](LANGUAGE.md#host-files-export--for-host). |
| `--cache-from <ref>` | `build` only, repeatable: also look up TRANSFORM results in this [registry cache](#registry-cache) (first match wins) |
| `--cache-to <ref>` | `build` only, once: after a successful build, push the TRANSFORM results it used to this [registry cache](#registry-cache) |
| `--plugin-timeout ms` | per-call time limit for TRANSFORM plugins and tools (default 60000) |
| `--plugin-memory MiB` | memory limit for each plugin: a JavaScript plugin's heap (`node --max-old-space-size`), a wasm plugin's linear memory (default 1024). A plugin that passes it fails with `E_PLUGIN` |
| `--node path` | the Node binary JavaScript plugins run on: an absolute path, at least Node 26 (default `$SITEFILE_NODE`, else the Node running the TypeScript CLI or `node` on `PATH` for the Rust binary; [PLUGINS.md](PLUGINS.md#which-node-runs-plugins)) |
| `--lint-disable rule[,rule…]` | `validate` only, repeatable: turn [lint rules](LANGUAGE.md#lint-rules-sitefile-validate) off for this run (`all` turns every rule off). An unknown rule id is a usage error. |
| `--secret id=<id>,env=<VAR>` / `--secret id=<id>,src=<file>` | a build secret for `IMPORT … SECRET <id> AS HEADER <Name>` / `AS BEARER`, or the signing key of `EXPORT … AS swbn KEY <id>` (repeatable; also on `vendor` and `outdated`). Sent only to that import's origin and redacted (`***`) from every message; see [LANGUAGE.md](LANGUAGE.md#build-secrets---secret-import--secret). |

`validate` also prints **lint warnings** (`warning: Sitefile:4: [render-escape] RENDER writes /index.html without
--escape=html, …`), after the planner's warnings and before the result line; they never change the exit code.
`build`, `inspect`, `graph` and `why` do not lint. See [LANGUAGE.md](LANGUAGE.md#lint-rules-sitefile-validate).

### Which file is the recipe

Without `-f`, the recipe is the first of these names that is a file in the context directory, searched in
order. The list is `Sitefile` unless `SITEFILE_RECIPE_NAMES` (comma-separated, e.g.
`SITEFILE_RECIPE_NAMES=Stockerfile,Sitefile`) or an embedding program changes it. `-f` always wins and is
never searched for. Every command that reads the recipe uses the list: `build`, `validate`, `inspect`,
`graph`, `why`, `hosts`, `vendor`, `outdated`, `bake` (a target without `file`), and `serve` and `build`
with `--watch` (a change to the recipe in use rebuilds, and no recipe name is ever ignored). `serve`
decides whether a directory is a project or a plain folder by the same list.

When none exists, the error names every file tried: `error[E_NOT_FOUND]: no recipe found in '.' (tried:
Stockerfile, Sitefile)`. With the default list the message is the one it has always been (`cannot read
Sitefile '<dir>/Sitefile'`). Names are bare file names (no `/`); invalid entries are dropped. Only the
recipe is renamed: the lockfile stays `Sitefile.lock`. `IMPORT … AS sitefile` (local, Git and nested
directories, also in `vendor` and `outdated`) reads the first existing name of the same list in the imported
directory, and so does the language server's go to definition on `name+stage`.

Code that embeds the library sets the list itself, in both implementations: TypeScript `setRecipeNames([...])`,
`recipeNames()`, `resolveRecipe(dir, names?)`, `DEFAULT_RECIPE_NAMES` and the build option `recipeNames`
(exported from `@johnhenry/sitefile`); Rust `sitefile::set_recipe_names(&[...])` and `BuildOptions::recipe_names`
(docs/RUST.md, "Embedding the crate"). The list in force is the build's own, else the one set in the process,
else `SITEFILE_RECIPE_NAMES`, else the default. `serve -d` hands a non-default list to its worker through
`SITEFILE_RECIPE_NAMES`.

### Building from a Git URL

```
sitefile build https://github.com/x/y.git#ref:dir [options]
sitefile build git+https://host/repo.git#<40-hex commit> [options]
```

A context argument with a URL scheme is a Git repository (like `docker build <git url>`): the tree at
`ref` (default the remote HEAD) and `dir` (default the root) is fetched with the Git client of
`IMPORT … FROM git+https://…` (same network policy, symlink, submodule and name rules; see
[LANGUAGE.md](LANGUAGE.md#git-sources-githttps)), written to a temporary directory, built from there
and removed afterwards. `build`, `validate`, `inspect`, `graph` and `why` accept it; stderr starts with
`context: <url> at commit <hex>`.

- The default `--out` is in the current directory (`./dist`, `./dist.zip`, …), not in the checkout.
- `-f` is a path inside the repository (relative, no `..`). Messages name the Sitefile `Sitefile`
  (or the `-f` path; with a custom recipe name list, the name found), never the temporary directory.
- The repository's `Sitefile.lock` and `vendor/sitefile` are used as in a local build, but the lockfile
  is **never written back** (there is nothing to write it to): add `--frozen-lockfile` to require every
  remote input to be locked already.
- `--watch` needs a local context (usage error). A ref is resolved on every build; name a commit for a
  reproducible one.

### Building without a file system: the build core

`@johnhenry/sitefile/build-core` is `sitefile build` as a function of files the host passes in, for places with no
folder to read and no `node:` modules: a web page, a service worker, an edge function, or a test (johnhenry/sitefile#382).
It parses the recipe with the same parser, plans it with the same planner and runs the plan with the same stage
runner (`src/stages.ts`) as the CLI build, so the files it gives are the files `sitefile build` writes, byte for byte
and mode for mode, and an instruction added to the language reaches every host at once. The entry and everything it
imports are free of `node:` modules and of packages (a test reads the module graph), and it runs with no `process`,
`Buffer` or `require` (a test builds a recipe that way and compares the result with the CLI's).

```ts
import { buildFromContext, ociImage } from '@johnhenry/sitefile/build-core';

const te = new TextEncoder();
const result = await buildFromContext({
  context: {                                   // context-relative paths; bytes, a string (UTF-8), or { bytes, mode }
    Sitefile: 'FROM scratch\nCOPY site/ /\nREDIRECT /old /new.html\nHEADER /* X-Frame-Options: DENY\nEXPORT /\n',
    'site/index.html': te.encode('<h1>Home</h1>'),
    'site/new.html': '<p>new</p>',
    'site/run.sh': { bytes: '#!/bin/sh\n', mode: 0o755 },
  },
});
result.output;     // the exported files (a Tree: get, isFile, isDirectory, entries), with _redirects and _headers
result.warnings;   // what the CLI prints as warnings
const image = ociImage(result, { title: 'site' });   // what `--format oci` writes: layout, archive(), the layer
```

- **`buildFromContext(options)`** takes `context` (a plain object, a `Map` or an iterable of `[path, file]`; a leading
  `./` or `/` is the context root; any executable bit in `mode` makes a file 0755, as on disk), and optionally
  `sitefile` (the recipe text; default: the first of `recipeNames`, `['Sitefile']`, in the context's root), `label`,
  `buildArgs`, `target`, `onWarning`, `strictPaths` and `lossy`, the library options of the same names. It returns
  `{ plan, tree, output, warnings }`. `output` is a `SiteTree`, so `createSiteHandler(result.output)`
  (`@johnhenry/sitefile/site-handler`) serves it. Failures are a `SitefileError` with the CLI's code, message and
  position.
- **The context reads like a folder**: `.git` and the rules of a `.sitefileignore` file in the context's root are skipped
  when a directory is copied, names are NFC, and two paths that are one after normalization (`café` in NFC and NFD,
  `a` and `./a`), a path that is both a file and a directory, or a path that leaves the context are refused. There are
  no symbolic links: the host resolves them when it lists the files. An empty directory cannot be listed.
- **`ociImage(result, options)`** packs `output` as an OCI image, byte for byte what `sitefile build --format oci`
  writes: `{ manifestDigest, mediaType, layout, archive(), layer }`, where `layout` is the layout directory as a tree,
  `archive()` the same as one tar (`-o image.tar`) and `layer` the site layer's blob, digest and diff ID. The options
  are the CLI's flags: `root`, `compression`, `layers`, `platform` (a list makes an image index), `epoch`
  (`SOURCE_DATE_EPOCH`), `labels`, `refName`, and `title`, which the CLI takes from the context folder's name and a
  host has to give (no title by default).
- **`planRecipe(text, { buildArgs, target, label })`** parses, validates and plans without building.
- **What only a host can do comes in through optional hooks**, the ones the CLI build gives its own stage runner, so a
  host that gives one gets the CLI's behaviour, and a build without it fails with `E_UNSUPPORTED`:
  - `checkExternal(url, span)`: `CHECKLINKS --external`. Resolve with why the link is broken (`'HTTP 404'`) or
    `undefined` when it is not. The CLI requests the URL under its network policy; without the hook, a recipe that asks
    for an external check fails.
  - `fromImage(base)`: `FROM image <ref> [AT <dir>]`. Resolve with `{ files, digest, name }`: the image's files (under
    `base.at` when it is given) as `context` takes them, its platform manifest digest and its name. Pulling and
    checking the image (lockfile, signatures, the network) is the host's work; the files are taken as they are, with
    no `.git` or `.sitefileignore` skipping.
  - `brotli(bytes)`: the encoder for `PRECOMPRESS br`. Default: Node's (quality 11, window 22) where the host has it;
    a browser has none. The `.br` sidecars are the CLI's only when the encoder writes the same bytes.
  - `hash(algorithm, bytes)`: see Hashing, below.
- **A local `IMPORT` is read from the context**, by the code the CLI build reads it with: a file (`AS file`, the
  default, `json`, `yaml`, `markdown`, `csv`, `html` or `text`), a directory (`AS tree`, the default, or a collection
  `AS markdown`, `json` or `yaml`), with `INTEGRITY`, `SCHEMA`, `DRAFTS` and `SORT BY`. An archive file `AS tree` and
  `AS wbn` fail with `E_UNSUPPORTED` when the import is read, before any stage runs.
- **What has no hook fails with `E_UNSUPPORTED`** before anything runs: a remote, Git or `AS sitefile` `IMPORT`,
  `PLUGIN` and `TOOL`, and an OCI `BASE` (`ociImage` would need the base image's layers).
  **The build core never runs a plugin or a program**, whatever hooks it is given; a host that gives a hook runs what
  the hook runs, and that code is the host's to trust and to sandbox. The rest runs as in the CLI: COPY (all its
  flags), RENDER, ARG and LET, FINGERPRINT, CANONICAL, CSP, SITEMAP, ROBOTS, SECURITY_TXT, PRECACHE, PRECOMPRESS gzip,
  CHECKLINKS of internal links, REDIRECT, HEADER, EXPORT … FOR, FEED and `RENDER … FOR`.
- **Hashing.** Digests are SHA-256 (and SHA-384 for `integrity`), as everywhere in sitefile, computed synchronously (a
  tree's file digests are part of every step). By default the core uses Node's crypto where the host has it
  (`process.getBuiltinModule`, never an import) and its own SHA-256/384 elsewhere, which a test checks against Node's,
  so the digests are the same in every host. A host can give its own: `hash: (algorithm, bytes) => digest`, with
  `algorithm` `'sha256'` (32 bytes back) or `'sha384'` (48), synchronous (an asynchronous one such as WebCrypto's
  `subtle.digest` cannot be used). It is used for every digest of the build (file and tree digests, FINGERPRINT names,
  `integrity`, CSP hashes, PRECACHE revisions) and by `ociImage` for that result (`ociImage`'s own `hash` option wins).
  The output is the CLI's only when it computes those digests. The hash in effect is one per loaded module, so a build
  with `hash` runs alone: every other build in the package waits for it (`buildFromContext` without one, the library's
  `build()`, `buildToDirectory()`, `extractArchive()` and the image attestations), and those run together otherwise,
  each with the built-in hashing. What hashes synchronously outside a build cannot wait: a `Tree` you make or call
  `digest()` on yourself, or the site handler's ETags, while a build with `hash` is in progress would use that hash,
  so do those between builds (or give `hash` in a process that does nothing else).
- The Rust crate has no such entry: it builds from a folder (see docs/RUST.md, "Known differences").

## Network: proxy, host rules and timeouts

Everything sitefile fetches goes through one client per implementation: `IMPORT` over http(s), Git
contexts and Git imports, `FROM image` and `BASE` pulls, `push`/`pull`, `vendor`, `outdated`, the
registry cache and `CHECKLINKS EXTERNAL`. These settings apply to all of it. Every one is opt-in, and
nothing is read from `HTTP_PROXY`, `HTTPS_PROXY` or `NO_PROXY`, so a variable set for other tools never
reroutes a build.

| Option | Environment | Meaning |
| --- | --- | --- |
| `--proxy <url>` | `SITEFILE_PROXY` | send requests through this HTTP proxy, `http://[user:password@]host[:port]` (port 80 by default). https targets go through a `CONNECT` tunnel, so TLS is end to end and the certificate is checked for the target's name. http targets are sent to the proxy in absolute form. Credentials go to the proxy as `Proxy-Authorization: Basic` and never appear in messages. Only `http://` proxy URLs are accepted. |
| `--no-proxy <hosts>` | `SITEFILE_NO_PROXY` | hosts reached directly instead of through the proxy (patterns below). Loopback is **not** bypassed by default; for a local registry, add `localhost,127.0.0.1`. |
| `--allow-hosts <hosts>` | `SITEFILE_ALLOW_HOSTS` | when set, only hosts that match a pattern may be contacted |
| `--deny-hosts <hosts>` | `SITEFILE_DENY_HOSTS` | hosts that are never contacted. **A deny rule beats an allow rule.** |
| `--network <mode>` | `SITEFILE_NETWORK` | `open` (the default) or `strict`: every host must match an `--allow-hosts` pattern, also when none is given (then nothing is contacted), and `IMPORT … SECRET` needs `--allow-secret-host` (see [Strict network mode](#strict-network-mode)). The flag replaces the variable, so `--network open` turns an inherited `SITEFILE_NETWORK=strict` off. |
| `--allow-secret-host <id=host>` | | in strict mode, let `IMPORT … SECRET <id>` send that secret to hosts matching the pattern (repeatable, comma-separated). Ignored in open mode. |
| `--connect-timeout <ms>` | `SITEFILE_FETCH_TIMEOUT` | time limit for opening each TCP connection (to the target, or to the proxy) |
| `--read-timeout <ms>` | `SITEFILE_FETCH_TIMEOUT` | longest wait for data on an open connection (idle time). For registries it replaces the per-request `--timeout`. |

`SITEFILE_FETCH_TIMEOUT` is `<ms>` (sets both timeouts) or `connect=<ms>,read=<ms>` (either part may be left
out). The total per-resource `--timeout` still applies on top of these. Host lists are comma- and/or
space-separated, and the flags repeat. Flags are added to the environment's lists; `--proxy` and the
timeout flags replace the environment's values (`--proxy ''` turns `SITEFILE_PROXY` off). A malformed
value is a usage error (exit 2). These flags work on `build`, `validate`, `inspect`, `graph`, `why`,
`pull`, `push`, `vendor` and `outdated`.

Host patterns use the `NO_PROXY` syntax, matched against the host as written in the URL:

| Pattern | Matches |
| --- | --- |
| `*` | every host |
| `example.com`, `.example.com`, `*.example.com` | `example.com` and every subdomain (`cdn.example.com`), but not `badexample.com` |
| `192.0.2.7`, `::1` | that IP-literal host |
| `10.0.0.0/8`, `fd00::/8` | IP-literal hosts in that network |
| any of these + `:port` | only that port (`[::1]:8080` for IPv6) |

A name pattern never matches an IP literal, and an IP pattern never matches a name, whatever it resolves
to. The private-address rule below covers names that resolve to internal addresses.

The rules are checked on **every hop**: the first URL, each redirect, a registry's token realm and a blob
download redirected to a CDN, the registry's own host included. A refused host fails with
`E_HOST_BLOCKED`, and the message names the rule:

```
error[E_HOST_BLOCKED]: Sitefile:2:1: refusing to connect to cdn.example.com: it matches deny-hosts rule 'example.com' (https://cdn.example.com/a.css)
error[E_HOST_BLOCKED]: Sitefile:2:1: refusing to connect to cdn.example.com: it matches no allow-hosts rule (https://cdn.example.com/a.css); add --allow-hosts cdn.example.com
```

A host that matches no allow rule also carries a `needs` (as a `PLUGIN` or `TOOL` that was not allowed
does): `{ kind: 'host', name: 'cdn.example.com', flag: '--allow-hosts' }` on the TypeScript
`SitefileError`, `SitefileError::needs` (`NeedsKind::Host`) in Rust, and in the `--json` error output
below, so a tool can offer "allow cdn.example.com and rebuild" without parsing the message. A deny-hosts
match has no `needs`: no flag overrides it.

### Strict network mode

`--network strict` (or `SITEFILE_NETWORK=strict`) turns the allow list into the only way to reach a host:

```bash
SITEFILE_NETWORK=strict sitefile build                         # fails at the first host, naming it
sitefile build --network strict --allow-hosts cdn.example.com  # contacts cdn.example.com (and its subdomains) only
```

- An empty allow list allows nothing; the error says `(strict network mode)` and carries the `needs` of
  the host to add. Hosts behind an imported Sitefile (`IMPORT … AS sitefile`) are only known once it has
  been fetched, so they come up one at a time, each with its own `needs`.
- Every hop is checked as in open mode: redirects, a registry's token realm and a blob CDN must each be
  allowed. Git contexts, `vendor`, `outdated`, `pull`/`push`, the registry cache and `CHECKLINKS EXTERNAL`
  follow the same rules (a refused `CHECKLINKS` URL is reported as broken, not fetched).
- **Secrets need their own rule.** An `IMPORT … SECRET <id>` is refused before anything is sent unless an
  `--allow-secret-host <id>=<pattern>` matches the import's host (the only origin its secrets are sent to):

  ```
  error[E_HOST_BLOCKED]: Sitefile:2:1: IMPORT data: refusing to send secret 'tok' to api.example.com (strict network mode); add --allow-secret-host tok=api.example.com
  ```

  with `needs` `{ kind: 'secret-host', name: 'tok=api.example.com', flag: '--allow-secret-host' }`. The
  host itself must be allowed too (that error comes first). There is no environment variable for it.
- **What counts as contact.** Strict mode checks a host only when sitefile is about to connect to it. A
  build whose remote inputs are all read from `sitefile vendor` (`vendor/sitefile` or `--vendor-dir`), and
  whose `FROM image`/`BASE` images are pinned (`@sha256:` or `Sitefile.lock`) and already in the local
  store, connects to nothing and needs no host. An https `IMPORT` that is not vendored is fetched on every
  build, pinned or not (there is no download cache), so it needs its host; so does a Git `IMPORT` that is
  not vendored at its commit. `validate` and `graph` of a local context never connect.

The default stays `open`, so existing scripts and CI are unchanged.

### Which hosts a build needs: `hosts`

```
sitefile hosts [context] [-f Sitefile] [--json] [--build-arg K=V]... [--build-arg-file f]... [--base image]
               [network flags]
```

Lists the hosts a build would contact, read from the plan only: nothing is fetched and no host is
contacted. Each host comes with what needs it and its status under the network flags given (the same
`--allow-hosts`, `--deny-hosts`, `--network` and `--allow-secret-host` as `build`):

```
HOST                  PORT  STATUS   USED BY
cdn.example.com       443   allowed  IMPORT css (Sitefile:2)
github.com            443   blocked  IMPORT theme (Sitefile:3)
registry-1.docker.io  443   blocked  BASE
github.com: needs --allow-hosts github.com
registry-1.docker.io: needs --allow-hosts registry-1.docker.io
IMPORT css (Sitefile:2): secret needs --allow-secret-host tok=cdn.example.com
IMPORT theme (Sitefile:3): an imported Sitefile; the hosts it needs are known once it is fetched
3 hosts (strict network mode): 1 allowed, 2 blocked
```

- Listed: every remote `IMPORT` (https and `git+https`, by the URL's host and port), every `FROM image`
  with a registry, and the BASE image of an oci export (or `--base`), by the registry's API host
  (`registry-1.docker.io` for Docker Hub). `FROM image` from the local store and local imports contact
  nothing and are not listed.
- Status: `allowed`; `blocked` (no allow-hosts rule matches; `needs` names the `--allow-hosts` to add);
  `denied` (a deny-hosts rule matches; no flag overrides it). In strict mode, an `IMPORT … SECRET` whose
  secret has no matching `--allow-secret-host` carries that `needs` on its use.
- Not known before fetching, so not listed: redirects, a registry's token realm and blob CDN, and the
  inputs of an imported Sitefile (`nested`). `CHECKLINKS --external` contacts the hosts of the site's
  external links and is reported on its own line. All of these still come up at build time, one at a
  time, each as an `E_HOST_BLOCKED` with `needs`.
- `--json`: `{"strict", "hosts": [{"host", "port", "status", "needs", "uses": [{"kind": "import" | "image" |
  "base", "name", "source", "span", "secrets", "nested", "needs"}]}], "checklinksExternal": [<line>…]}`.
  `needs` is `null` or `{kind, name, flag}` as in errors. The text and JSON are identical in the
  TypeScript and Rust CLIs.

### `--json` errors

With `--json`, a command that fails also prints the error on stdout (the `error[CODE]: …` line still goes
to stderr, and the exit code is unchanged). This works for `build`, `validate`, `inspect`, `graph`, `why`
and every other command that has `--json` (`outdated`, `images`, …); usage errors (exit 2) stay text only.

```json
{
  "error": {
    "code": "E_HOST_BLOCKED",
    "message": "Sitefile:2:1: refusing to connect to cdn.example.com: it matches no allow-hosts rule (strict network mode) (https://cdn.example.com/a.css); add --allow-hosts cdn.example.com",
    "span": { "file": "Sitefile", "line": 2, "column": 1 },
    "needs": { "kind": "host", "name": "cdn.example.com", "flag": "--allow-hosts" }
  }
}
```

`span` and `needs` are `null` when the error has none. `needs.kind` is `plugin`, `tool`, `host` or
`secret-host`; `[flag, name]` are the arguments to add. In `outdated --json`, an `error` row's object has
a `needs` key too when the error carries one.

Timeouts fail with `E_FETCH_TIMEOUT` and say which limit was hit (`…: connecting timed out after 500 ms
(connect timeout)`, `…: no data for 2000 ms (read timeout)`, or `… timed out after 30000 ms` for the total).
A proxy that refuses a tunnel fails with `E_FETCH` (`proxy http://proxy:3128 refused to connect to
host:443`, or `… requires authentication (HTTP 407)`); for registries, these are `E_REGISTRY`.

**Security note: a proxy never widens the policy.** The host rules are applied to the target, not to the
proxy. The private-address rule is also applied to the target: before a request is handed to the proxy,
sitefile resolves the target's name itself and refuses it (`E_SSRF_BLOCKED`) if any address is non-public,
just as a direct connection does at connect time. So a proxy cannot be used to reach `localhost`, the
cloud metadata address or an internal network unless `--allow-private-network` is given. The cost is
that the target's name must resolve on this machine. If the network can only resolve names through the
proxy, the fetch fails with `E_FETCH` (`cannot resolve … to check it against the private-network rule
before using the proxy`). One gap remains: the proxy resolves the name again on its own, and a name
whose DNS answer changes between the two lookups (DNS rebinding) is resolved by the proxy, not by
sitefile. Use `--allow-hosts` to pin builds to known hosts. The proxy itself is named by you, so it may
be on a private address. Embedders set all of this in code, never through the environment
(`FetchPolicy.network` and `RegistryOptions.network`, `NetworkSettings` in both implementations;
`networkFromEnv()` / `network_from_env()` read the variables when wanted).

## Offline builds: `vendor`

```
sitefile vendor [context] [-f Sitefile] [--vendor-dir dir] [--build-arg K=V]... [--build-arg-file f]...
                [--frozen-lockfile | --update-lock] [--allow-http] [--allow-private-network]
                [--max-download-bytes n] [--timeout ms] [--base image] [--platform os/arch]
                [--insecure-registry host[:port]]...
```

Fetches every remote `IMPORT` and the `BASE` image as a build would (same checks; `Sitefile.lock` is updated
like a build updates it) and replaces `<context>/vendor/sitefile` (or `--vendor-dir`, relative to the context)
with `blobs/sha256/<hex>` and `manifest.json`. It prints
`Vendored 3 resources and 1 image (7 blobs, 1234567 bytes) to vendor/sitefile`, then `Updated Sitefile.lock` when
the lockfile changed. `build` and `inspect` accept `--vendor-dir <dir>` to read from another vendor directory
(`validate` reads no sources and ignores it); without it they use `vendor/sitefile` when its `manifest.json` exists. See
[LANGUAGE.md](LANGUAGE.md#vendoring-sitefile-vendor) for what is stored and how builds verify it.

```bash
sitefile vendor                          # once, online
sitefile build --frozen-lockfile         # later: no network needed, no --allow-* flags
```

## Checking pins: `outdated`

```
sitefile outdated [context] [-f Sitefile] [--json] [--build-arg K=V]... [--build-arg-file f]... [--no-lockfile]
                  [--allow-http] [--allow-private-network] [--max-download-bytes n] [--timeout ms]
                  [--base image] [--insecure-registry host[:port]]...
```

Reports every remote `IMPORT`, registry `FROM image` and the `BASE` image without changing anything (see
[LANGUAGE.md](LANGUAGE.md#checking-pins-sitefile-outdated) for what each status means and what cannot be known):

```
KIND    NAME  SOURCE                               PINNED        BY         LATEST        STATUS   NEWER TAG
import  data  https://example.com/data.json        ce4883ce4883  integrity  ce4883ce4883  current  -
import  css   https://example.com/style.css        9f2b1c9f2b1c  lockfile   3f876f3f876f  changed  -
base    BASE  docker.io/library/nginx:1.25-alpine  05b54105b541  lockfile   05b54105b541  current  1.27-alpine
3 remote inputs: 1 changed, 2 current
```

Digests are shortened to 12 hex digits (`--json` has them in full); an `error` row is followed by a
`name: error[CODE]: message` line. The exit code is 0 whatever the statuses are.

### Build target: `--target <stage>`

Like `docker build --target`, `--target <stage>` builds up to a **named** stage (`FROM … AS name` or
`STAGE name`) and stops there, for debugging and partial builds. `build`, `validate`, `inspect` and
`serve --watch` accept it (with `build --watch` every rebuild uses it).

- **What runs**: the stages from the first one through the target, in source order. Later stages are not
  run. The Sitefile is still parsed, validated and planned as a whole (an error anywhere in it fails the
  build), every `IMPORT` is resolved and `Sitefile.lock` is used as for a full build, and `TOOL`/JS `PLUGIN`
  permissions (`--allow-exec`, `--allow-plugin`) are checked for the whole Sitefile.
- **What is exported**: the target stage's **whole tree**, from `/`, not the `EXPORT` path (an earlier stage
  rarely has files there). The `EXPORT` instruction's **format and options still apply** (`AS zip`,
  `AS oci` with `BASE`/`AT`/`COMPRESSION`, `wbn` `BASE`), and `--format`, `-o` extensions, `--base-url`,
  `--oci-root`, `-t` and the other export flags work as usual; the default destination is the usual one
  (`<context>/dist`, or `dist.<ext>` for the EXPORT format). The `/_redirects` and `/_headers` files that
  `REDIRECT`/`HEADER` make are **not** written: they belong to the EXPORT path of a full build.
  Naming the last stage still exports its whole tree, without the EXPORT path or site files.
- **validate**: plans up to the target and reports it: `Sitefile: OK (0 imports, 2 operations, 2 stages,
  target assets)` (operations and stages up to the target). `--json` adds `"target": "<name>"`, lists only
  those stages, and gives `"export": "/"`.
- **Errors**: a name that is not a stage is a usage error (exit 2) listing the named stages:
  `error: --target 'nope' does not name a stage (stages: theme, assets)`, or
  `error: --target 'x' does not name a stage (the Sitefile has no named stages; name one with FROM … AS <name>)`.
  An unnamed stage cannot be a target. On `serve`, `--target` needs `--watch`.
- A target stage with no files warns `--target <name>: stage '<name>' contains no files`.
- **Imported stages** (`FROM theme+assets`, `--from=theme+assets`, see
  [LANGUAGE.md](LANGUAGE.md#sitefile-imports-import--as-sitefile)): only those the stages up to the target read are
  built; every `IMPORT … AS sitefile` is still read and its imports resolved. `--target` names a stage of this
  Sitefile, never `theme+assets`.

```bash
sitefile inspect examples/multistage --target theme      # the 'theme' stage's files
sitefile build examples/multistage --target assets -o /tmp/assets
```

## Explaining a build: `graph` and `why`

```
sitefile graph [context] [--json | --dot] [build options]
sitefile why <path> [context] [--json] [build options]
```

Both take the build options (`-f`, `--build-arg`, `--build-arg-file`, `--target`, `--allow-plugin`, ...).
Their text, `--json` and `--dot` outputs are identical in the TypeScript and Rust CLIs (conformance checks them).

### `sitefile graph`

The dependency graph of the plan, like `bazel query`: what each operation reads and where its tree goes. It
plans only (like `validate`: nothing is read or fetched), so it shows what the Sitefile names, not what files a
directory holds or which variables a template uses.

- **Nodes** (`id`, `kind`, `label`, and `line` when there is a Sitefile line):
  `import:<name>` (`IMPORT posts ./posts AS markdown`), `plugin:<name>`, `tool:<name>`, `image:<ref>` (a
  `FROM image` base, labelled `image ghcr.io/me/theme:1`), `local:./<path>` (a context
  path an operation or `FROM` reads), `op:<line>` (an operation, labelled `COPY ./src /out/`,
  `RENDER ./t.html TO /index.html`, `RENDER ./t.html FOR post IN posts` (with ` BY key` and ` PAGE n` when given), `TRANSFORM motion ./title.txt`,
  `SITEMAP /sitemap.xml`, `FEED posts /feed.xml` (`FEED FOR tag IN posts BY tags` for a feed per group), `FINGERPRINT /assets/**`, `CHECKLINKS --warn`; FOR destinations are not evaluated), `stage:<name>` or
  `stage:#<n>` for an unnamed stage (the stage's final tree, labelled `FROM ./theme AS theme`),
  `stage:<import>+<stage>` for a stage of a Sitefile imported `AS sitefile` (labelled `stage assets of IMPORT theme`,
  with the IMPORT's line; the imported Sitefile is not read, so its own operations are not shown),
  `site:_redirects`/`site:_headers` (the files EXPORT writes from REDIRECT/HEADER lines) and `export`
  (`EXPORT / AS directory`, with ` (--target <name>)` under `--target`).
- **Edges** point from what is read to what reads it: `base` (a stage's starting tree, a context directory, an
  image or an earlier stage, to its first operation), `next` (an operation's tree to the next operation, the last one to its
  stage), `input` (a source, `COPY --from` stage, plugin, tool or `FOR`/`FEED` list import to the operation,
  an `AS sitefile` import to each of its stages this Sitefile names, and an `IMPORT … SCHEMA` file to its import) and
  `export` (the last stage and the site files to `export`).
- **Order**: imports, plugins, tools, images (first use), imported stages (first use), local paths (first use), then per stage its operations and the stage, then
  the site files and `export`. Edges: the schema files in import order, then in the order the stages are walked, without
  duplicates.
- **Text**: one `id  label` line per node, followed by `  <- from (kind)` for each incoming edge, and
  `N nodes, M edges`.
- `--json`: `{"file", "target"?, "nodes": [{"id", "kind", "label", "line"?}], "edges": [{"from", "to", "kind"}]}`.
- `--dot`: Graphviz (`sitefile graph --dot | dot -Tsvg > graph.svg`): `rankdir=LR`, a shape per kind (cylinder
  imports, tab images, folder paths, component plugins/tools, box operations, box3d stages, note site files, doubleoctagon
  export), dashed `input` edges and bold `base`/`export` edges. `--dot` with any other command, or with `--json`,
  is a usage error.

```
$ sitefile graph examples/multistage
local:./theme  ./theme
local:./pages/index.html  ./pages/index.html
local:./pages/about.html  ./pages/about.html
op:6  COPY ./pages/index.html /vendor/index.html
  <- local:./theme (base)
  <- local:./pages/index.html (input)
stage:theme  FROM ./theme AS theme
  <- op:6 (next)
...
export  EXPORT / AS directory
  <- stage:#3 (export)
11 nodes, 11 edges
```

### `sitefile why <path>`

Which instructions wrote an exported file, from what inputs, and what overwrote it (like `ninja -d explain`).
`why` builds in memory like `inspect` (with a frozen lockfile; nothing is exported) and uses the per-file origin
tracking of the build: it compares each path before and after every operation of every stage.

- `<path>` is a path in the export (`/index.html`; `index.html` means the same). A path that is not in the
  output is `error[E_NOT_FOUND]: '/x' is not in the build output`; a directory is
  `error[E_NOT_FOUND]: '/blog' is a directory in the build output; name a file`; `..` is `E_PATH`. A missing
  `<path>` is a usage error.
- **History**, oldest first: every write that changed the file, in the stage where it happened, and, through
  `COPY --from=<stage>` and `FROM <stage>`, the writes in earlier stages to the file it was copied from. Each
  entry has the instruction's location (`Sitefile:12`), its label (as in `graph`), the stage (`build`, or `#2`
  when unnamed), the path in that stage's tree, the action (`write`, or `overwrite` when it replaced different
  content) and the content digest after it. The last entry wrote the exported file. **Writes of identical content
  are no-ops** (the first writer stays the owner) and are not listed.
- **Inputs** of an entry: `./src/index.html` (a context file, also inside a copied directory or a `FROM ./dir`
  base), `stage build:/out/index.html`, `import theme:/style.css` (or `import data` for a whole import), `<<EOF`
  (an inline body), the template of a RENDER, `plugin <name>`/`tool <name>` and the source of a TRANSFORM,
  `list posts` for `FOR`/`FEED`, `the .html files in the tree` for SITEMAP, `<old path> (renamed)` for a file FINGERPRINT
  renamed (preceded by the history of the old path), `references to renamed files` for a file whose references it
  rewrote and `the files it renamed` for its MANIFEST, and for `/_redirects`/`/_headers`
  every REDIRECT/HEADER line (`Sitefile:19 REDIRECT`). Variables a template reads are not listed.
- **Text**: `<path>  <mode>  <size> bytes  <digest>`, then one numbered line per entry,
  `  1. Sitefile:6 COPY ./src /out/  [stage build]  wrote /out/index.html`, each followed by `       from <input>` lines.
- `--json`: `{"path", "mode", "size", "digest", "origin", "history": [{"location", "instruction", "stage", "path",
  "action", "digest", "inputs": [...]}]}`.
- With `--target`, `<path>` is a path in the target stage's tree.
- Through a stage of a Sitefile imported `AS sitefile` (`FROM theme+assets`, `COPY --from=theme+assets`), the
  history continues into that Sitefile: its entries have its locations (`theme/Sitefile:9`) and the stage as this
  Sitefile names it (`theme+assets`; `theme+inner+x` two imports deep).

```
$ sitefile why /index.html conformance/cases/why-overwrite
/index.html  644  16 bytes  sha256:979a05...
  1. conformance/cases/why-overwrite/Sitefile:6 COPY ./src /out/  [stage build]  wrote /out/index.html
       from ./src/index.html
  2. conformance/cases/why-overwrite/Sitefile:7 COPY ./override/index.html /out/index.html  [stage build]  overwrote /out/index.html
       from ./override/index.html
  3. conformance/cases/why-overwrite/Sitefile:13 COPY --from=more /out /  [stage site]  wrote /index.html
       from stage more:/out/index.html
```

## Variants: `sitefile bake`

```
sitefile bake [targets...] [-f sitefile.bake.yaml] [--print [--json]] [-j n] [--profile dir]
              [--build-arg K=V]... [--build-arg-file f]... [build flags]
```

Like `docker buildx bake`: build several variants of one or more Sitefiles (locales, staging and production) with
one command. The variants live in a **bake file**, not in the Sitefile: `-f <file>`, or else the first of
`sitefile.bake.yaml`, `sitefile.bake.yml`, `sitefile.bake.json` in the current directory. YAML files use the same
safe subset as `IMPORT ... AS yaml` ([LANGUAGE.md](LANGUAGE.md#data-files-yaml-csv-and-web-bundles-see-examplesdata));
another extension is a usage error. See `examples/bake/`.

```yaml
groups:
  default: [site]                     # what `sitefile bake` builds without names
  en: [site-en-staging, site-en-production]
targets:
  common:                             # shared settings (not in the default group, so not built alone)
    context: .
  site:
    inherits: common
    matrix:
      locale: [en, fr]
      env: [staging, production]
    arg-files: ["env/${env}.env"]
    args: {LOCALE: "${locale}"}
    output: dist/${env}/${locale}
```

- **Top level**: `targets` (a non-empty mapping) and optional `groups`. Any other key is `E_DATA`.
- **Target fields** (all optional; every path is **relative to the bake file's directory** unless absolute):

  | Field | Meaning | Default |
  | --- | --- | --- |
  | `context` | build context | the bake file's directory |
  | `file` | Sitefile (`-f`) | `<context>/Sitefile` |
  | `args` | mapping of ARG name to a string, number or boolean (`--build-arg`) | none |
  | `arg-files` | list of `.json`/`.yaml`/`.env` files (`--build-arg-file`) | none |
  | `target` | stop at this stage (`--target`) | the whole build |
  | `output` | export destination (`-o`) | `dist/<target name>`, with the format's extension (`dist/<name>.zip`) when `format` is set; `dist/<name>.wbn.gz` (`.warc.gz`) for `format: wbn` (`warc`) when the Sitefile's `EXPORT … AS wbn` (`warc`) says `COMPRESSION gzip`, as `build` names it |
  | `format` | `--format` (`directory`, `zip`, `tar`, `tgz`/`tar.gz`, `wbn`, `oci`) | from `output`'s extension, else the Sitefile's `EXPORT ... AS` |
  | `tags` | list of `name[:tag]`: also store the build as an image (`-t`; the output is still written) | none |
  | `inherits` | a target name or a list: start from those targets' fields, in order | none |
  | `matrix` | mapping of variable name to a non-empty list of values | none |

  With `format` unset and an `output` without an archive extension, a Sitefile that exports `AS zip` writes a zip
  file at `output`; set `format` (or name `output` `*.zip`) to be explicit.
- **Inheritance**: fields of the `inherits` targets are applied in order, then the target's own; `args` merge key
  by key (later wins), every other field is replaced. `matrix` and `inherits` themselves are not inherited. An
  unknown parent or a cycle (`inherits cycle: a -> b -> a`) is `E_DATA`.
- **Matrix**: a target with a `matrix` becomes one target per combination of values, the first variable varying
  slowest, named `<target>-<value>-<value>...` (characters other than letters, digits, `.`, `_`, `-` become `_`):
  `site-en-staging`, `site-en-production`, `site-fr-staging`, `site-fr-production`. In its string fields (also
  inherited ones and `args` values) `${name}` is replaced by the variable's value; any other `${...}` is `E_DATA`
  (`target 'site-en': output: '${lcoale}' is not a matrix variable (locale)`). Targets without a matrix are not
  interpolated. Two targets with one name are `E_DATA`.
- **Selection**: name targets and groups to build, in order and without duplicates. A matrix target's name selects
  all its variants; a variant's own name (`site-fr-production`) selects just it; a group selects its members (groups
  can list groups). With no names: the `default` group, or every target in file order when there is none. An
  unknown name is a usage error listing the targets and groups; a group naming an unknown target is `E_DATA`.
- **Conflicts**, checked for the selected targets before anything is built (`E_CONFLICT`): two targets writing the
  same output (`bake targets 'a' and 'b' both write 'dist/x'`), one output inside another
  (`... write overlapping outputs 'dist' and 'dist/docs'`), or one tag in two targets (`... both tag 'site:1'`).

**Running.** Each target is a separate `sitefile build` process (`build <context> -f <file> -o <output>
[--target] [--format] [--build-arg-file]... [--build-arg]... [-t]...` plus the flags below), so a crash or a
plugin in one target cannot affect another. Up to `-j, --jobs` (default 4) run at once. Targets whose builds
could write the same `Sitefile.lock` (the file next to their Sitefile) never run at the same time, unless
`--frozen-lockfile` or `--no-lockfile` is given. All builds share `$SITEFILE_HOME`: the TRANSFORM result cache (a
result computed by one target is a hit for the next one that needs it), the image store and the cache size limit,
which bake applies once at the end instead of after every build. Remote imports are fetched by each build (pin them
or `sitefile vendor` once to avoid repeated downloads); in-process sharing of import resolution is not done.

**Output.** Each target's output and errors are printed, each line prefixed with `[<target>] `, in plan order (a
target's lines appear once it and every target before it finished; standard error before standard output):

```
[site-en-staging] Exported 2 files to dist/staging/en (sha256:...)
[site-en-production] Exported 2 files to dist/production/en (sha256:...)
...
Baked 4 targets
```

**Failures.** Every target runs even when one fails. Then nothing else is printed to standard output, the last line
on standard error is `error[E_BAKE]: 1 of 4 targets failed: site-fr-staging` and the exit code is 1 (also when a
target's failure is a usage error in that build). Errors in the bake file itself stop before any build: exit 1
(`E_DATA`, `E_CONFLICT`, `E_NOT_FOUND`) or 2 (usage).

**`--print`** shows the resolved plan without building (`--json` only with `--print`), identical in the TypeScript
and Rust CLIs:

```
site-en-staging
  context   .
  file      Sitefile
  output    dist/staging/en
  arg       LOCALE=en
  arg-file  env/staging.env
  matrix    locale=en env=staging
...
4 targets from sitefile.bake.yaml
```

The lines are `context`, `file`, `target` (if set), `output`, `format` (if set), one `arg` per build arg in
definition order (inherited ones first), one `arg-file` and one `tag` each, and `matrix` for a variant.
`--json`: `{"file", "targets": [{"name", "context", "file", "args": {...}, "argFiles": [...], "target", "output",
"format", "tags": [...], "matrix": {...}}]}`, with `null` for an unset `target`, `format` or `matrix`.

**Flags.**

| Flag | Effect in bake |
| --- | --- |
| `-f, --file`, `--print`, `--json`, `-j, --jobs` | bake's own (see above) |
| `--build-arg K=V`, `--build-arg-file f` | added to every target: `--build-arg` wins over the bake file's `args` and arg files; `--build-arg-file` files (relative to the current directory) are read after the target's own `arg-files` (a target's `args` still win over them, as `--build-arg` always wins over files) |
| `--profile <dir>` | one trace per target: `<dir>/<target>.json` |
| `--allow-exec`, `--allow-plugin`, `--allow-plugins`, `--no-cache`, `--cache-from`, `--strict-pins`, `--frozen-lockfile`, `--update-lock`, `--no-lockfile`, `--vendor-dir`, `--allow-http`, `--allow-private-network`, `--allow-hardlinks`, `--keep-os-metadata`, `--max-download-bytes`, `--timeout`, `--plugin-timeout`, `--plugin-memory`, `--node`, `--insecure-registry`, `--force` | passed unchanged to every build (the same conflicts are usage errors up front) |
| `--cache-to` | refused: each target would replace the results the others pushed. Push from one `sitefile build --cache-to` |
| `-o`, `-t`, `--format`, `--target`, `--watch` and the image flags (`--base`, `--label`, `--provenance`, ...) | not accepted: set them per target in the bake file (`output`, `tags`, `format`, `target`); watch mode and image options are per build |

## Watch mode

```
sitefile build --watch [--poll] [--poll-interval ms] [--no-css-inject] [--console]
                       [--no-overlay] [--navigate-to-changed]
                       [--reload full|morph] [context | ./plain-directory] [build options]
sitefile serve --watch [-p [host:]port] [--spa] [-f Sitefile] [--target stage] [--build-arg K=V]...
                       [--build-arg-file f]... [--no-cache] [--no-lockfile] [--keep-service-workers]
                       [--poll] [--poll-interval ms] [--no-css-inject] [--console]
                       [--no-overlay] [--navigate-to-changed]
                       [--reload full|morph] [--sync[=scroll]] [context | ./plain-directory]
sitefile serve -d --watch [--name n] [-p [host:]port] [the serve --watch options above]
                       [serve options] [context | ./plain-directory]
sitefile serve [-d] --reload [full|morph] [serve options] <ref|id|./dir|file|bucket:name>
```

`build --watch` builds once, then rebuilds whenever something it reads changes, until Ctrl-C (exit 0).
`serve --watch` builds the context **in memory** (like `inspect`; no export is written), serves the result like
`serve`, and reloads open pages after each good rebuild.

**A plain directory**: `serve --watch ./dir` on a directory that has no `Sitefile`, given none of `-f`,
`--target`, `--build-arg` and `--build-arg-file`, serves the directory itself, the way `serve ./dir` does (through
the sandboxed local reader: symlinks may not leave it, hidden files other than `.well-known` are not served), and
re-reads it when something in it changes, with the same watcher, ignore rules, debounce and `--poll`. A directory
with a `Sitefile`, or any of those flags, is a build context. The messages are `Read N files (sha256:...)`,
`Change detected, re-reading` and, when the directory cannot be read (a symlink that escapes it, say),
`Read failed; serving the last good copy`. Archive files are not watched (`serve site.zip` reads the file at start;
`server restart` picks up a new copy).

**Detached** (`serve -d --watch [context | ./dir]`): the detached server does what `serve --watch` does, with the
same rule for what is a build context. A **build context** is built in memory in the worker and rebuilt on change
(johnhenry/sitefile#306); open pages reload after each good rebuild, a failed build shows the error overlay and
the last good build stays. The worker listens first (serving an empty site, so `serve -d` returns at once) and
builds next; a failed first build is served as an empty site with the error until a build succeeds. A **plain
directory** is re-read on change. Both use the same ignore rules and debounce; `--poll`/`--poll-interval` work as
below (in the Rust CLI the interval replaces its 100 ms scan). The log gets the same lines as the foreground, each
with its time stamp: `Built N files (sha256:...)`, `Change detected, rebuilding`, the `error[CODE]: ...` line and
`Build failed; keeping the last good output` (or `Read N files (sha256:...)`, `Change detected, re-reading`,
`Read failed; serving the last good copy` for a plain directory), then `serving <context> (N files) at <url>` and
`Watching <context> for changes`. Without `--base`/`--rewrite-base`, a build context's EXPORT BASE URL path and
production URL are used as in the foreground (`--no-rewrite-base` turns the latter off).

The record keeps everything `server restart` (and anything that restarts from the record) needs: `"watch": true`,
`pollMs`, `sync`, `reload` (`--reload full|morph`), the page-script flags (`noCssInject`, `console`, `noOverlay`,
`navigateToChanged`, `keepServiceWorkers`), and for a build context a `build` object with the build inputs:
`sitefile` (`-f`, absolute), `target`, `buildArgs` (`NAME=value`; a bare `--build-arg NAME` is recorded with the
value it has when the server is created), `buildArgFiles` (absolute; re-read on every build), `noCache`,
`noLockfile`, `noRewriteBase`. **The record (`$SITEFILE_HOME/servers/<id>.json`, mode 0600) and `servers --json` show
`--build-arg` values as given**: pass secrets through a `--build-arg-file` instead. Build args are checked when the
server is created (a malformed `--build-arg` or a missing `--build-arg-file` is an error then), so a usage error in a
later build only fails that build. Every other `serve -d` option applies (`--name`, `--spa`, `--base`, `--auth`,
`--stop-after`, ...). The default directory is `.`.

- **What is watched**: every file under the build context, the Sitefile (also when `-f` points outside the context)
  and each `--build-arg-file` (re-read on every build, so editing one changes the ARGs).
- **What is not**: the export destination and the exporter's temporary siblings (`.<out>.sitefile-tmp-*`,
  `.<out>.sitefile-old-*`), anything under a `.git` directory, `Sitefile.lock` (the build writes it) and the
  store (`$SITEFILE_HOME`). A build's own writes never trigger another build.
- **Debounce**: a rebuild starts once nothing has changed for 100 ms, so saving several files is one rebuild.
  Changes that arrive while a build runs are coalesced into one follow-up build.
- **Polling** (`--poll`, `--poll-interval <ms>`): file system events do not arrive for network shares (SMB, NFS),
  some Docker bind mounts and WSL paths under `/mnt`. `--poll` compares a stat snapshot of the watched paths (type,
  size, mtime, ctime and inode; symlinks not followed; ignored paths not walked) every 1000 ms instead;
  `--poll-interval <ms>` sets the interval (a whole number, 10 or more) and implies `--poll`. Both need `--watch`
  (`error: --poll needs --watch`) and work for `build --watch`, `serve --watch` and `serve -d --watch`. A change shows up at the next
  scan, so a rebuild can start up to one interval later. sitefile does not detect network file systems itself; pass
  `--poll` when saves do not trigger rebuilds.
- **Incremental rebuilds**: the watch session keeps the results of the previous builds in memory and re-runs only
  the steps whose inputs changed: an import whose files are unchanged is not parsed again (a Markdown or data
  collection re-parses only the edited documents), an operation that reads nothing that changed reuses its files,
  and `RENDER … FOR` / `TRANSFORM … FOR` (and a directory TRANSFORM, per file) re-run only the elements that changed (unless the template reads the whole
  list). A directory export writes only the files that changed and removes the ones (and the directories) that are
  gone, after checking that the output is still exactly what the previous build wrote; otherwise, and for archive
  formats, it is written in full (see [ARCHITECTURE.md](ARCHITECTURE.md#incremental-export)). Every input is still
  read and hashed on every build, so the output is byte for byte what a clean build writes, with the same warnings
  and errors (see [ARCHITECTURE.md](ARCHITECTURE.md#incremental-rebuilds)). `SITEFILE_NO_INCREMENTAL=1` turns both
  off. With `--profile`, each operation's event says whether it was reused (`memo`: `hit`, `files` or `miss`).
- **Messages**: `Change detected, rebuilding` before each rebuild, then the usual `Exported ...` line
  (`serve --watch`: `Built N files (sha256:...)`). After the first build: `Watching <context> for changes (Ctrl-C to
  stop)`.
- **Failures**: a failed rebuild prints its `error[CODE]: ...` line and `Build failed; keeping the last good
  output`, and the loop keeps watching. A failed build never touches `dist/`. A full export is atomic (written to a
  temporary sibling and swapped in); an incremental one writes the changed files to a temporary sibling first and
  then renames each into place, so every file is always its old or its new version and the output mixes the two
  builds only for the moment those renames take; `serve --watch` keeps serving the last good build. If the *first* build fails, `build --watch` keeps watching and `serve --watch` serves an empty
  site until a build succeeds. A usage error in the first build (for example a malformed `--build-arg`) exits with
  code 2. A context that is not a directory is `E_NOT_FOUND`.
- **Restrictions**: `--watch` is for `build` only among the build commands (`validate`/`inspect --watch` are usage
  errors) and cannot be combined with `-t` (one image per save would fill the store). `--name` needs `-d`, and
  `-f`, `--target`, `--build-arg`, `--build-arg-file`, `--no-cache` and
  `--no-lockfile` (and the live-reload flags such as `--keep-service-workers`) need `--watch`. For other build flags, run `build --watch` and serve its output elsewhere.

### Live reload

Only under `serve --watch` (and `serve -d --watch`), and `serve --reload` (below):

- `GET /__sitefile/reload` is reserved (it takes precedence over a file at that path) and answers with a
  `text/event-stream` that sends `retry: 1000` and `id: <instance>` (16 random hex digits, new for every server
  process), then one event per good rebuild (or re-read) that changed the
  served files: `data: {"type":"css","paths":["/a.css",...]}` when every changed file is a stylesheet
  (`text/css`) that was already there (CSS injection, below), else `data: {"type":"reload"}`. A rebuild whose
  output is identical sends `data: {"type":"ok"}`. Each rebuild (or re-read) starts with `data: {"type":"building"}`,
  and a failed one sends `data: {"type":"error","code":"E_...","message":"...","file":"/ctx/Sitefile","line":2,"column":1}`
  (`file`, `line` and `column` only when the error has a Sitefile location). A stream that opens while the last
  build is broken gets that error event right after `retry: 1000`. The stream is not written to the access log.
- **Reload after a restart**: the browser's `EventSource` sends the last `id` it saw as `Last-Event-ID` when it
  reconnects. When that is not this server's instance (the server was restarted: `server restart`, a new
  `serve --watch` on the same port, a detached server started again), the stream sends `data: {"type":"reload"}`
  right after the `id`, so pages left open reload once the new server answers. This needs the same URL: give
  `-p host:port` to a detached server that will be restarted (a server started on a free port gets a new one).
- **Reload after a restart without watching** (`serve --reload`, also `serve -d --reload`): a server of an image,
  an archive file or a directory snapshot, which never rebuilds, still injects the script and serves
  `/__sitefile/reload` (and `reload.js`), so pages left open reload once a restarted server answers (`server
  restart` after a new build of the image, a restart on a new image). Nothing else is ever sent. The same rules as
  watch mode apply (page navigations only, the CSP warning; a detached server writes it to its log). `--reload`
  takes an optional mode: `--reload full` or `--reload morph` (the default) when the next argument is one of those,
  else a bare `--reload` (`serve --reload site.zip`; write `--reload=full` or `./full` for a file named `full`).
  With `-d` it is kept in the server record (`"reload": "morph"` or `"full"`), so `server restart` keeps it. The
  other page-script flags (`--console`, `--keep-service-workers`, `--no-overlay`, ...) still need `--watch`.
- **Go to the changed page** (`--navigate-to-changed`, off by default): when a rebuild added or changed exactly one
  HTML file (other files may change too), its `reload` event names the page that serves it:
  `data: {"type":"reload","path":"/posts/hello/"}` (`/dir/index.html` becomes `/dir/`, other files keep their path;
  segments are percent-encoded). Open pages go there instead of reloading, unless they already show it. Two or more
  changed pages, or none, give a plain reload.
- **Morphing instead of reloading** (`--reload morph`, the default; `--reload full` turns it off): a `reload` event
  where only existing HTML files changed (none added or removed, nothing of another type) carries `"morph":true`.
  The client then fetches its own page again and updates the document in place: text and attributes change,
  elements are matched by position, tag and `id`, the scroll position stays, and the focused `<input>`,
  `<textarea>` or `<select>` (and every `<textarea>`'s text) is left as the person edited it. If the page's scripts
  (each `<script>`'s `src`, `type` and text) differ from the new ones, or anything fails, it reloads instead.
- **Scroll position across reloads**: before a full reload the client saves the scroll position for the path in
  `sessionStorage` and restores it once the reloaded page has loaded (not when it goes to another page).
- **Rebuilding badge and error overlay** (`--no-overlay` turns both off): on `building` the client shows a small
  "Rebuilding..." badge in the corner; on `error` it shows a dismissible overlay with the code, the message and the
  Sitefile location, noting that the page shows the last good build (and when a service worker controls the
  page). Both live in a shadow root, so the site's CSS does not reach them. The next `ok`, `css` or `reload` event
  clears them.
- **CSS injection** (`--no-css-inject` turns it off; then a CSS-only change sends `{"type":"reload"}`): on a
  `css` event the client points each same-origin `<link rel="stylesheet">` whose path is listed at the same URL with
  a fresh `__sitefile=<time>` query parameter (the old sheet stays until the new one has loaded), so the page keeps
  its scroll position and state. When no link matches (a sheet only reached through `@import`), it reloads. Any
  other event, or one it cannot parse (an older client), reloads the page.
- **Through proxies and tunnels**: the stream (and its HEAD) has `cache-control: no-cache, no-transform` and
  `x-accel-buffering: no`, so nginx-style proxies neither buffer nor compress it, and a `: ping` comment every 15 s
  keeps idle connections open. The client opens the stream at `reload` relative to the script's own URL, so a page
  reached through another public origin connects back through it; when an answer is not an event stream (a proxy
  error page), it reconnects after 1 s, doubling the wait up to 30 s.
- `GET /__sitefile/reload.js` is reserved the same way and answers with the client script
  (`text/javascript; charset=utf-8`, `cache-control: no-cache`, not access-logged). It opens the event stream at
  `reload`, relative to its own URL, and reloads the page on each event. The script is the same in both
  implementations and ends with a call carrying the session's options, e.g. `({"resetServiceWorkers":true});`.
- **Service workers**: a service worker that caches the site would answer the reload with the old build, so
  before reloading the client unregisters every service worker of the page's origin and deletes every Cache
  Storage cache (`caches`). The site's own registration code installs its worker again on the reloaded page.
  `--keep-service-workers` turns this off (for working on the service worker's update flow itself). Other storage
  (cookies, `localStorage`, IndexedDB) is never touched, and nothing is sent as `Clear-Site-Data`.
- Every `text/html` file response to a **page navigation** gets one script tag, inserted before the last `</body>`
  (ASCII case-insensitive), or appended when there is none: `<script src="/__sitefile/reload.js"></script>`.
  A navigation is a request with `Sec-Fetch-Mode: navigate`; without that header, one with `Sec-Fetch-Dest`
  `document`, `iframe` or `frame`; without either, one whose `Accept` names `text/html`. HTML fetched by a page
  script (`fetch('/partial.html')`: `Sec-Fetch-Mode: cors`, `Accept: */*`) and requests from tools like curl are
  served unchanged. `Content-Length` matches the injected body, and the ETag gets a `-live` suffix so a cached
  un-injected copy is not reused. Other files are served unchanged.
- The script is external and same-origin, so a Content-Security-Policy with `script-src 'self'` allows it. When
  the `Content-Security-Policy` that `_headers` sets on an injected page still blocks it (its `script-src-elem`,
  `script-src` or `default-src` has none of `'self'`, `*`, `http:`, `https:`, or has `'strict-dynamic'`), or blocks
  the event stream (`connect-src`, else `default-src`, likewise), `serve --watch` prints one warning per policy:
  `warning: live reload: the Content-Security-Policy that _headers sets for /index.html does not allow scripts
  from 'self' (/__sitefile/reload.js), so open pages will not reload: script-src 'nonce-x'`. Host sources are not
  matched (a policy naming only `http://127.0.0.1:8080` is warned about), and a CSP in a `<meta http-equiv>` tag
  is not checked.
- **Browser console** (`--console` adds `log` and `info`): the client forwards uncaught errors (`error` events),
  unhandled promise rejections, `console.error` and `console.warn` with
  `POST /__sitefile/console` (reserved like the other paths; any other method is `405`). The body is JSON
  `{level, message, stack, url, line, col}`, at most 16 KiB (`413`); anything else is `400`. Only a page of this
  server may post: `Origin` must be `http://<Host>` or `https://<Host>` and `Sec-Fetch-Site`, when sent,
  `same-origin` (else `403`; a tunnel that rewrites `Host` therefore drops them). The server answers `204` and
  writes, to stdout and not as access-log lines,
  `browser error: Uncaught TypeError: x is undefined (http://127.0.0.1:8080/app.js:3:5)` (runs of control
  characters become one space; the message is cut at 1000 characters, the URL at 300) followed by up to five stack
  lines indented by four spaces. At most 50 messages are logged per 10 s; the first one over prints
  `browser: more than 50 console messages in 10 s; dropping the rest`. The endpoint exists only under `--watch`,
  and it only ever writes to the log.
- **Synced browsing** (`--sync`, off by default; `serve --watch` and `serve -d --watch`): every open page
  reports where it is, and when a person navigates in one page the others follow; `--sync=scroll` mirrors
  scrolling too. The value is given only as `--sync=scroll` (a bare `--sync` mirrors navigation; anything else is
  `error: --sync takes no value or =scroll, got '<value>'`). Without `--sync` the client script reports nothing
  and the paths below are not reserved.
  - Each tab gets a random ID (16 hex digits, kept in its `sessionStorage`) and opens its event stream as
    `/__sitefile/reload?client=<id>`. Once the stream is open, and after `pushState`, `replaceState`, `popstate`
    and `hashchange`, it sends `POST /__sitefile/client` with JSON `{id, url, title, nav, scroll}`: `url` is the
    path and fragment only (never the query string, where GET forms put their contents), `title` the
    `document.title`, `nav` true when the person went to another URL (not on a reload, a reconnect, a new tab, or
    a page another tab led to), and with `--sync=scroll` `scroll`, how far across and down the page is, in
    1/10000ths of its scrollable size (reported at most every 250 ms). No form contents, keys or cookies are
    read or sent.
  - Same rules as the console endpoint: same origin only (`403`), at most 4 KiB (`413`), anything else `400`
    (`id` 16 lowercase hex digits, `url` path-absolute printable ASCII of at most 2048 characters, `scroll` two
    whole numbers 0 to 10000), other methods `405`. A page whose stream is not open gets `404`; one page may send
    60 reports per 10 s (more get `429`); at most 64 pages are tracked. Not access-logged.
  - A report with `nav` sends `{"type":"navigate","url":"/docs/#intro"}` to every other page, which goes there
    (only the fragment changes when the path is the same) unless a form field or an editable element has focus;
    a scroll report sends `{"type":"scroll","url":"/docs/","x":0,"y":5000}`, which pages showing the same path
    follow. A page never gets its own events.
  - **Connected pages**: `GET /__sitefile/clients` (also `HEAD`) answers
    `{"clients":[{"id","url","title","remote","device","since","lastSeen"}]}` (`application/json`, `no-store`;
    `device` as in the access log, `since` and `lastSeen` ISO times; `url` is empty until the first report), by
    `since`, for pages whose stream is open. Only for a loopback client that sends no `Origin` and no
    `Sec-Fetch-*` header (Sitefile Desktop, `curl`): a page, even one on this machine, gets `403`, so pages never
    learn about each other. `--auth`, the Host check and `--allow-ip` apply first, as to every path.
  - **Log lines** (not access-log lines, so `--quiet` keeps them): a page's first report and each change of URL
    write `client connect <id> <url> <remote> <device>` / `client navigate ...`, and with `--log-format json`
    `{"type":"client","ts","event","id","url","title","remote","device"}` (`event` `connect` or `navigate`;
    `title` only when not empty). Leaving is not logged: read `/__sitefile/clients` for who is connected now.
- Nothing is injected without `--watch`, and the script is never part of a build's output or an export.

Change detection differs by implementation, the behaviour above does not: the TypeScript CLI uses `fs.watch`
(recursive), the Rust CLI polls the watched paths every 100 ms (see [RUST.md](RUST.md#known-differences)); with
`--poll` both poll.

## Profiling (`--profile`)

```
sitefile build|inspect|validate|graph [context] --profile trace.json [options]
sitefile why <path> [context] --profile trace.json [options]
```

`--profile <file>` writes a timing trace of the command in the [Chrome trace event
format](https://docs.google.com/document/d/1CvAClvFfyA5R-PhYUmn5OOQtYMH4h6I0nSsKchNAySU) (JSON object form): open it
in `ui.perfetto.dev`, `chrome://tracing` or speedscope to see which steps are slow. The file is written when the
command ends, also when the build fails (so you can see how far it got); under `--watch` it is rewritten after every
build. If it cannot be written, a successful build fails with `error[E_EXPORT]: cannot write the --profile file
'<file>'` (exit 1); a failed build keeps its own error. A trace file inside the build context is never read as an
input (like the export destination), and `--watch` ignores its changes.

Every event is a complete event (`"ph": "X"`, `ts` and `dur` in microseconds from the start of the command) on
`pid` 1. The build runs on `tid` 1; import *N* (0-based, in Sitefile order) runs on `tid` *N*+2, because imports
resolve concurrently; `thread_name` metadata events name each thread. Events are listed in the order they start in
the Sitefile (imports in declaration order), so two traces of the same build differ only in `ts` and `dur`; the
TypeScript and Rust CLIs write the same events, names, categories and args (conformance checks it).

| `cat` | `name` | `args` |
| --- | --- | --- |
| `command` | `build`, `inspect`, `validate`, `graph` or `why`: the whole command | |
| `build` | `parse`: read, parse, validate and plan the Sitefile | `imports`, `stages` (with `--target`, the stages built), `target` (only with `--target`) |
| `import` | `import <name>` | `uri`, `as` (the `AS` kind, default `file`), `kind` (`file`, `tree` or `value`) |
| `plugin` | `PLUGIN <name>`: check and register a plugin | `path` |
| `stage` | `stage <name>` (`stage #N` for an unnamed stage) | `from` (`scratch`, a stage name or `./dir`), `files` (tree size at the end) |
| `operation` | `<Sitefile>:<line> <INSTRUCTION>`, e.g. `Sitefile:5 RENDER` | `line`, `files` (tree size after it); under `--watch` also `memo`: `hit` (result reused), `files` (its files reused, added to a changed tree) or `miss` (it ran) |
| `transform` | `TRANSFORM <plugin or tool> <dest>`: one plugin call or tool run (one per `FOR` element or per file of a directory source, in path order; none for what a `--watch` rebuild reuses) | `plugin`, `tool` (true for a `TOOL`), `dest`, `input` (directory sources: the file, e.g. `./photos/a.jpg`), `cache`: `hit`, `miss` or `off` (`--no-cache`, or not cacheable). Calls of a directory source may overlap in time (up to 4 at once) |
| `import` | `BASE <image>`: resolve or pull the `oci` BASE | |
| `export` | `export`: encode and write the output (`build` only) | `format` |

An event the build failed inside has `"incomplete": true` and ends when the trace is written. `<Sitefile>` is the
Sitefile's path relative to the working directory, as in error messages.

## Transform cache

TRANSFORM results (plugins and `TOOL`s) are cached in `$SITEFILE_HOME/cache/transform` (default `~/.sitefile/cache/transform`),
beside the image store but separate from it (`image prune` does not touch it). See [PLUGINS.md](PLUGINS.md#caching).

```
sitefile cache info [--json]              location, entries, blobs, size
sitefile cache prune [--older-than days]  delete every cached result, or only entries unused for N days
sitefile cache prune --plugin <name>      only the results of that PLUGIN or TOOL (with --older-than: unused for N days)
sitefile cache prune --max-size <size>    apply the size limit below now, with that size
sitefile cache du [--json]                size of every cache, the store, the servers' files and the buckets, and what may be evicted (alias: cache ls)
```

`--plugin` keeps every other plugin's entries, entries that do not name a plugin (written before entries recorded
it), and every blob another entry still uses; it conflicts with `--max-size`.

### What lives under `$SITEFILE_HOME`

| Path | What | Safe to delete? |
| --- | --- | --- |
| `cache/transform/entries/<key>.json`, `cache/transform/blobs/<hex>` | TRANSFORM results (both implementations; each entry names its PLUGIN or TOOL) | yes: a pure cache, rebuilt on the next miss. **Evicted automatically.** |
| `cache/wasm/<key>.cwasm` | compiled wasm plugins (Rust build only; [RUST.md](RUST.md#wasm-module-cache)) | yes: a pure cache, recompiled on the next miss. **Evicted automatically.** |
| `index.json`, `oci-layout`, `blobs/sha256/<hex>` of **tagged** images | the image store: your images | **no**. Never evicted automatically; `rmi` removes tags. |
| untagged images (`<none>`: a re-tagged build's old image, a BASE image pulled by digest) and blobs no image uses | the image store's garbage and pulled BASE images | yes: `image prune`, or **evicted automatically** (a BASE image is pulled again when needed). |
| `blobs/sha256/.tmp-*`, `*.tmp` | writes in progress (temp file + rename) | only when old (1 hour); a running pull or build may own them. |
| `servers/<id>.json`, `servers/<id>.log` | site server state and logs | stopped servers: `server rm`. Never evicted. |
| `buckets/<name>/`, `buckets/.meta/<name>.json` | the files of your [buckets](#buckets) and their creation times | **no**. Your data; never evicted automatically, `bucket rm` removes one. |
| `buckets/.tmp/`, `buckets/.staging/` | bucket writes in progress | only when old (1 hour); a running `bucket` command may own them. |
| `buckets/.swap/` | the journal and the displaced tree of a `--batch` swap in progress | **no**. The next `bucket` command recovers from it ([Buckets](#buckets), `--batch`). |
| `referrers/sha256/<hex>` | the [attestations](#attestations) of stored images | removed with their image by `rmi` and `image prune`. |
| `lock` | held while the store is modified (stale locks are broken) | never by hand while sitefile runs. |

Remote `IMPORT`s (https URLs) are not cached on disk: they are fetched on every build and pinned by `Sitefile.lock`
(integrity), so there is no remote resource cache to clean. BASE images are pulled into the image store (above).
For offline builds, `sitefile vendor` keeps copies **in the context** (`vendor/sitefile`), not under `$SITEFILE_HOME`.

### Cache size limit

At the end of every `build` and `inspect`, sitefile keeps the **evictable** data (TRANSFORM results, compiled wasm
modules, untagged images and unreferenced blobs) under a size limit by deleting the least recently used items first.
Tagged images, and every blob a tagged image uses, are never deleted and do not count against the limit.

- `SITEFILE_CACHE_MAX=<size>` sets the limit: bytes (`1073741824`) or a number with a binary unit, case-insensitive
  (`512K`, `500M`, `1.5G`, `2GiB`, `1T`). **Default `1G` (1 GiB). `0` turns automatic eviction off.** An invalid value
  is a warning and the default applies. `cache prune --max-size <size>` runs the same eviction on demand.
- **Recency is the file's mtime**, refreshed on every use: a TRANSFORM hit touches its entry, a wasm cache hit its
  `.cwasm` file, storing or pulling an image its manifest and reused blobs. atime is not used (it is often disabled
  with `noatime`/`relatime`), and an index file would be one more thing to keep consistent between concurrent builds.
- **Safe with concurrent builds:** every write is a temp file + rename, so a half-written file is never visible; temp
  files are only removed after 1 hour; nothing touched in the last **10 minutes** (TRANSFORM results, wasm modules)
  or **1 hour** (image store) is evicted, so a build never loses what it, or another build, just wrote or used; the
  image-store part runs under the store lock. The cache can therefore briefly exceed the limit by what was written
  within the grace period.
- **Cheap when under the limit:** one directory listing per cache, no file is read.
- **Never fails a build:** a problem (an unreadable store, a corrupt `index.json`) is a `warning: cache size limit
  not applied: ...` and the command's exit code is unchanged. When something is evicted, one line goes to stderr:
  `Evicted 3 cache items (412MB) to stay under SITEFILE_CACHE_MAX=1GiB`.

`cache du` prints one row per cache (`transform`, `wasm`, `store`, `servers`) with `ITEMS` (entries, modules, blobs,
files), `SIZE`, `EVICTABLE` and the path, a total, and the limit. `--json` gives
`{home, limit, caches: [{name, path, items, bytes, evictable}], bytes, evictable}` (sizes in bytes, `limit` 0 = none).

### Registry cache

```
sitefile build --cache-to   ghcr.io/team/site-cache:main --allow-plugins     # CI on main: share results
sitefile build --cache-from ghcr.io/team/site-cache:main --allow-plugins     # a teammate or a PR build: reuse them
sitefile build --cache-from reg.example.com/c:pr-12 --cache-from reg.example.com/c:main --cache-to reg.example.com/c:pr-12
```

`--cache-from <ref>` (repeatable) and `--cache-to <ref>` (once) share the [TRANSFORM cache](#transform-cache) through an
OCI registry, like buildx's registry cache. Keys are the local cache's keys (content addressed, see
[PLUGINS.md](PLUGINS.md#caching)), so a shared result is reused exactly when a local one would be.

- **Format**: one OCI artifact (image-spec v1.1), an `application/vnd.oci.image.manifest.v1+json` manifest with
  `artifactType: application/vnd.sitefile.cache.v1+json`, the empty config (`application/vnd.oci.empty.v1+json`, `{}`),
  and as layers first the **index** (`application/vnd.sitefile.cache.index.v1+json`), then every result blob
  (`application/vnd.sitefile.cache.blob.v1`, sorted by digest). The index is canonical JSON (sorted keys, no
  whitespace) mapping each cache key to its entry: `{"entries":{"<key>":{"files":[["<path>","<sha256 hex>",<size>]],
  "kind":"file"|"files"}},"version":1}` (`path` is `''` for a one-file result, else relative to the TRANSFORM's
  destination directory). The same entries always give the same bytes, so both implementations push identical
  manifests.
- **`--cache-from`**, before the build: fetches each manifest and its index (at most 64 MiB) and prints
  `Cache from <ref>: N entries`. A result's blobs are downloaded **only on a hit**: when the local cache misses and the
  key is in an index (the first `--cache-from` that has it). Every blob is checked against its digest and size while it
  streams to a temp file, then lands in the local cache (`cache/transform`), so the next build is local. An index entry
  must name blobs listed in the manifest with the same size and safe relative paths, or the whole index is refused.
- **`--cache-to`**, after a **successful** build (a failed build pushes nothing): pushes the entries this build used
  (local hits, registry hits and new results) as a new artifact at that tag, replacing what was there (entries the
  build did not use are not carried over; list the previous cache in `--cache-from` to reuse it). Blobs the registry
  repository already has are not uploaded again (`HEAD` first), blobs held by a `--cache-from` repository on the same
  registry are mounted, then the manifest is `PUT`. One line goes to stderr:
  `Cache to <ref>: 3 entries, 2 blobs uploaded, 0 mounted, 3 already present (sha256:...)`. A tag is required (not a
  digest); the default tag is `latest`.
- **Never fails a build**: an unreachable registry, a missing or rejected credential, a missing tag (a first CI run),
  something that is not a sitefile cache, a corrupt blob or a bad index is a warning (`warning: --cache-from <ref> not
  used: ...`, `warning: --cache-from <ref>: ...; not using it for the rest of this build`, `warning: --cache-to <ref>
  not pushed: ...`) and the TRANSFORM runs as usual. Only usage errors exit 2: a reference without a registry host,
  `--cache-to` twice or with a digest, `--cache-from`/`--cache-to` with `validate`, `inspect`, `--watch` or
  `--no-cache`.
- **Size limit**: a build downloads at most [`SITEFILE_CACHE_MAX`](#cache-size-limit) bytes of results (then
  `warning: --cache-from: not fetching more cached results: they would exceed SITEFILE_CACHE_MAX=...`), and what it
  downloads is evicted like any other TRANSFORM result.
- **Registry access** is the one `push` and `pull` use (see [Registries](#registries-push-and-pull)): https, plain http
  only for loopback and `--insecure-registry` hosts; redirects and token realms re-validated and refused on private
  addresses unless `--allow-private-network`; credentials from `$SITEFILE_REGISTRY_AUTH` or the Docker config
  (`--username`/`--password-stdin` are not build options), only when the registry asks, never printed.
- **Nothing local or secret is pushed**: keys are SHA-256 hashes, entries hold output-relative paths, digests and sizes,
  and blobs are the TRANSFORM results themselves (what the build exports anyway). No hostnames, home or context paths,
  timestamps or credentials. Results of plugins exporting `cache = false` are never cached, so never pushed.
- **Trust**: a result from `--cache-from` is used as if the plugin or tool had produced it. Pull only from a repository
  whose writers you trust (CI pushes, pull requests read).

## File manifests and `sitefile verify`

An image ID covers the whole tree. To check single files of a deployed or extracted copy, write a
manifest with the export and verify the copy against it later:

```sh
sitefile build . -o site.zip --manifest site.manifest.json
unzip site.zip -d /srv/www
sitefile verify /srv/www --manifest site.manifest.json
sitefile verify site.zip --manifest site.manifest.json --json
sitefile save mysite:1 -o out --manifest out.manifest.json
```

`--manifest <file>` (build and save) writes, next to any export format, every exported file with its
size and SHA-256, and a Merkle root over them. It is written with the export's destination rules (an
existing file outside the context needs `--force`), and it may not be inside an exported directory. It
does not depend on the format: a directory, zip or OCI export of the same build gives the same bytes.

```json
{
  "mediaType": "application/vnd.sitefile.manifest.v1+json",
  "root": "sha256:…",
  "files": [
    { "path": "/index.html", "size": 207, "digest": "sha256:…" }
  ]
}
```

`files` is in path order (UTF-16 code units, as JavaScript sorts strings). `root` is the
[RFC 6962](https://www.rfc-editor.org/rfc/rfc6962#section-2.1) Merkle Tree Hash of the leaves
`<path> 0x00 <digest>` (UTF-8, the digest written `sha256:<hex>`): a leaf hashes as
SHA-256(0x00 ‖ leaf), an inner node as SHA-256(0x01 ‖ left ‖ right), split at the largest power of two
below the count; no files hash as SHA-256 of nothing. One file can be proven against the root with the
log2(n) sibling hashes on its path, as in a Certificate Transparency inclusion proof.

`sitefile verify <dir|archive|ref|id> [--manifest <file>] [--json]` loads the target and compares it with
the manifest: a listed file that is absent is `missing`, one with another size or digest is `changed`, a
file the manifest does not list is `extra`. It prints one line per difference (`OK: N files match <root>`
when there is none) and fails with `E_INTEGRITY`, exit 1, when there is any. A directory is read like a
build context: hidden files count, `.git` is skipped, symlinks must stay inside it, and a manifest file
inside the directory is not counted as extra. An archive (zip, tar, tar.gz, tar.zst, wbn, OCI archive) is read from
its bytes with the default archive limits. An image needs no manifest: without one, verify checks every
stored blob against its digest. The manifest itself is checked first: its root must match its files.

`--json` prints `{ ok, root, files, missing: [path], changed: [{ path, expected: { size, digest },
actual: { size, digest } }], extra: [path] }`.

## Compression Dictionary Transport (experimental)

`sitefile build --experimental-dictionary <previous>` prepares a build for
[Compression Dictionary Transport](https://datatracker.ietf.org/doc/draft-ietf-httpbis-compression-dictionary/):
browsers that have the previous version of a file use it as a dictionary, and the update downloads as
a small delta. `<previous>` is the previous build: an image reference or ID, a directory or an archive
(read as `sitefile verify` reads them).

```sh
sitefile build . -o dist-v2 --experimental-dictionary dist-v1     # or: --experimental-dictionary mysite:1
```

- Every `.js`, `.mjs`, `.css`, `.json`, `.wasm` and `.html` file whose path is plain (letters, digits,
  `/ . _ ~ -`) gets `Use-As-Dictionary: match="<path>"` in `/_headers` (appended under a comment), so
  a browser keeps it as the dictionary for the next version of that URL.
- Each of those files that also exists in `<previous>` with other content gets `<path>.dcz`: the new
  file as a `dcz` delta (a Zstandard frame against the previous version, after the 40-byte `dcz` header
  with the dictionary's SHA-256). A delta is written only when it is smaller than the file and the two
  versions together fit in 8 MiB (the window browsers accept). An existing `<path>.dcz` in the output
  fails the build (`E_CONFLICT`). `build` prints `Dictionary deltas: N (.dcz)`.
- `sitefile serve` (both implementations) answers a request for `<path>` that sends
  `Accept-Encoding: dcz` (any non-zero quality) and `Available-Dictionary: :<base64 SHA-256>:` matching
  the delta's dictionary with the `.dcz` bytes, `Content-Encoding: dcz` and an ETag ending in `-dcz`;
  responses for files with a delta carry `Vary: accept-encoding, available-dictionary`. Other requests
  get the file as before.
- The encoder is sitefile's own (`src/zstd.ts`, ported as `rust/src/zstd.rs`, byte for byte): greedy
  matching against the dictionary, raw literals and the predefined FSE tables. Its frames are standard
  Zstandard (tests decode them with libzstd); the ratio is below libzstd's, but a small edit to a large
  file still gives a delta of tens of bytes. `dcb` (Brotli) deltas are not written: there is no shared Brotli encoder.
- Hosts must serve the `.dcz` themselves for this to help outside `sitefile serve`; most do not
  negotiate it yet. Fingerprinted assets (new name per version) need a `match` pattern across names,
  which this flag does not write.

## Comparing builds: `sitefile diff`

`sitefile diff <a> <b> [--json] [--exit-code]` lists what changed going from `<a>` to `<b>`. Each side is
a directory, an archive file (zip, tar, tar.gz, tar.zst, wbn, OCI archive) or an image reference or ID, read the
way `verify` reads it (hidden files count, `.git` is skipped). Files are compared by digest and mode, never
by timestamp:

```
C  /index.html  (207 B -> 210 B)
A  /new.txt  (1 B)
C  /run.sh  (10 B -> 10 B, mode 644 -> 755)
-  /_redirects: /old /new 301
+  /_redirects: /older /new 301
+  /_headers: /assets/* Cache-Control: immutable
1 added, 0 removed, 3 changed
```

`A` is added, `D` removed, `C` changed, in path order. When `/_redirects` or `/_headers` differ, the rules
added (`+`) and removed (`-`) follow: a `_redirects` rule is its line with fields joined by one space; a
`_headers` rule is `<path> <Name>: <value>`, one per header line. Blank lines and `#` comments are not
rules. The exit status is 0 whether or not the two differ; `--exit-code` makes it 1 when they do.

`--json` prints `{ added: [file], removed: [file], changed: [{ path, before: file, after: file }], rules:
{ "/_redirects": { added: [rule], removed: [rule] }, "/_headers": … } }`, where a file is
`{ path, size, digest, mode }` (`mode` is `644` or `755`) and `rules` has a key only for a file whose rules
changed. (`sitefile image diff` is the older, images-only form with bare `A|D|C <path>` lines.)

Archive exports give every file one fixed mtime (`SOURCE_DATE_EPOCH`, else 0), so after extracting a new
version `rsync` without `-c` sees unchanged sizes and times and can skip changed files, and nginx sends the
same `Last-Modified` for every version. Compare with `diff` (or `verify` against a manifest) instead, and
use `rsync -c` (checksums) to upload.

## Image store

The store lives in `$SITEFILE_HOME`, or `~/.sitefile`. Tests and scripts should always set `SITEFILE_HOME`.
It **is an [OCI image layout](https://github.com/opencontainers/image-spec/blob/main/image-layout.md)**
(image-spec v1.1):

```
$SITEFILE_HOME/
  oci-layout            {"imageLayoutVersion":"1.0.0"}
  index.json            image index; tags are entries annotated org.opencontainers.image.ref.name = "name:tag"
  blobs/sha256/<hex>    manifest, config and layer blobs (identical blobs are stored once)
  referrers/sha256/<hex>  the attestations of an image, when it has any (see Attestations)
  servers/<id>.json     site server state (see below)
  servers/<id>.log      site server log
  buckets/<name>/       the files of a bucket (see Buckets)
  cache/                the TRANSFORM result cache and compiled wasm modules (see Transform cache)
  lock                  lock file held while the store is modified
```

- An **image** is one manifest, one config and one layer (or, with `--platform a,b`, an image index over one such
  manifest per platform: see [Multi-platform images](#multi-platform-images)). The layer is a deterministic tar.gz of the site's files
  under a root directory (`/srv/www` by default). See *Export formats > oci* in [LANGUAGE.md](LANGUAGE.md#export-formats).
  The image holds **files only**: it has no entrypoint and is not runnable on its own.
- The **image ID is the manifest digest** (`sha256:<hex>`; shown as the first 12 hex digits; for a multi-platform
  image, the index digest). The same files, root, platform and labels give the same ID, so rebuilding identical output
  does not create a new image.
- An image without a tag is *dangling* (an `index.json` entry without a ref name); it shows as `<none>`. Building a
  tag again with different content leaves the old image dangling until `image prune` (or until the
  [cache size limit](#cache-size-limit) evicts it).
- `index.json` also records, per entry, `dev.sitefile.created`: when the image was first stored (bookkeeping only; it
  is not part of any digest, and is what `CREATED` shows).
- Writes are temp file + rename; modifications hold the lock file (stale locks of dead processes are broken), so
  concurrent `sitefile` calls do not corrupt the index. Every blob is digest-checked when read; a mismatch, a missing
  blob or a bad diff_id is `E_STORE`. Build-arg values are never stored.

### Reference grammar

```
[registry-host[:port]/]name[:tag][@sha256:<64 hex>]
name = component ('/' component)*      component = [a-z0-9]+([._-][a-z0-9]+)*
tag  = [A-Za-z0-9_][A-Za-z0-9_.-]{0,127}        (default: latest)
```

The first path component is a registry host when it contains `.` or `:` or is `localhost`. References are validated
everywhere (`E_USAGE` for a bad one). Locally a registry-qualified name is just a tag
(`sitefile tag blog:1 localhost:5000/blog:1`), stored as `registry/name:tag`. Docker Hub aliases (`docker.io`,
`index.docker.io`, `registry-1.docker.io`) are one registry (`docker.io`; its API host is `registry-1.docker.io`), and a
Hub name without a namespace lives in `library/`. **A name without a registry host defaults to Docker Hub only for
`pull` and `BASE`** (`nginx:alpine` is `docker.io/library/nginx:alpine`); everywhere else, and for `push`, it is a
local name. A **short image ID** (12 to 64 hex digits, optionally `sha256:`-prefixed) resolves when it is unique.

### Registries: `push` and `pull`

```
sitefile tag blog:1 localhost:5000/team/blog:1
sitefile push localhost:5000/team/blog:1
sitefile pull localhost:5000/team/blog:1          # or name@sha256:... ; nginx:alpine means Docker Hub
sitefile pull --platform linux/arm64 nginx:alpine
```

The client speaks the [OCI distribution spec](https://github.com/opencontainers/distribution-spec) v1.1: a `/v2/`
probe, then Bearer-token auth (the `WWW-Authenticate` realm/service/scope; an anonymous token first for pulls, credentials
when the registry rejects it, and straight away for pushes) or Basic auth.

- **push** HEADs every blob and uploads only the missing ones (monolithic `POST` + `PUT`); layers of a `BASE`
  image are *mounted* from the base's repository when it is on the same registry; then the manifest is `PUT` and the
  digest the registry returns is checked against ours. The pushed manifest digest equals the local image ID.
- **push** then pushes the image's [attestations](#attestations), if it has any, as OCI 1.1 *referrers*: each
  artifact manifest (with its blobs) by digest. A registry that implements the referrers API says so with an
  `OCI-Subject` header; for any other registry (Docker's `registry:2`, for one) the *referrers tag schema* is used:
  the image index at tag `sha256-<image hex>` lists them, merged with whatever it already lists. The image's own tag
  and digest are untouched.
- **pull** accepts OCI and Docker v2 manifests and indexes/manifest lists (for an index the `--platform` variant,
  default `linux/amd64`), checks every blob's sha256 and size *while streaming* into a temp file (nothing unverified is
  ever stored), and a manifest fetched by digest must hash to it. The platform manifest is stored unchanged (its digest
  is the image ID) and tagged as written; an index is always narrowed, even one `push` wrote for several platforms. Pulled third-party images are listed, pushed and used as `BASE`; only images
  built by sitefile can be `serve`d or `save`d as a site.
- **Limits**: `--max-download-bytes` per blob (default 2 GiB), 8 GiB per image, 4 MiB per manifest or token response,
  `--timeout` idle time per request (default 30 s), 30 minutes per blob transfer.
- **Transport**: https. Plain http only for loopback registries (`localhost`, `127.0.0.0/8`, `::1`) and hosts named with
  `--insecure-registry host[:port]` (repeatable; or `$SITEFILE_INSECURE_REGISTRIES`, comma separated); those try https
  first and fall back to http. The registry host itself may be a private address (you named it). Redirects (registries
  send blob downloads to a CDN) are followed manually, at most 5, each hop re-checked: a target on another origin must be
  https and have no credentials in its URL, and must resolve to public addresses (checked at connect time) unless
  `--allow-private-network`; the `Authorization` header is **never** sent to another origin. Token-endpoint realms
  obey the same rules. Compressed transfer encodings are refused.
- **Credentials**, first match wins: `--username` with `--password-stdin` (never a password on the command line);
  `$SITEFILE_REGISTRY_AUTH`, a JSON object such as `{"ghcr.io":"user:token","reg.example.com":{"username":"u","password":"p"}}`;
  then the Docker config (`$DOCKER_CONFIG/config.json`, else `~/.docker/config.json`): `credHelpers[host]`, then
  `auths[host]` (`auth` base64 `user:pass`, `username`/`password`, or an `identitytoken` exchanged at the token
  endpoint), then `credsStore`. Docker Hub is found under `docker.io`, `index.docker.io` or `https://index.docker.io/v1/`.
  **Credential helpers execute a program**: only when the Docker config names one, as `docker-credential-<name> get`
  found on `PATH` (the name must be a plain word, no shell is involved), with the server address on stdin and nothing
  secret on argv. Credentials are fetched only when a registry asks for authentication, and tokens/passwords are kept in
  memory and never printed or put in an error message.
- Errors: `E_AUTH` (credentials missing/rejected), `E_NOT_FOUND` (404), `E_INTEGRITY` (digest mismatch), `E_TOO_LARGE`,
  `E_PROTOCOL`/`E_SSRF_BLOCKED` (transport policy), `E_REGISTRY` (anything else the registry says).

### Attestations

```
sitefile build -o site.oci.tar --provenance --sbom          # in the OCI archive / layout
sitefile build -t localhost:5000/blog:1 --provenance --sbom  # kept with the stored image ...
sitefile push localhost:5000/blog:1                          # ... and pushed with it
```

`--provenance` and `--sbom` (both opt-in, like `docker buildx build --provenance/--sbom`) attach
[in-toto](https://github.com/in-toto/attestation) statements to an oci image: an `EXPORT ... AS oci` /
`--format oci` / `-o *.oci.tar` export, or an image stored with `-t` (any export format then); otherwise they are a
usage error. They are command-line flags, not Sitefile syntax: an attestation describes one build of the file, it is not
part of the site.

- **Attachment**: each statement is the single layer (`application/vnd.in-toto+json`, annotated
  `in-toto.io/predicate-type`) of an OCI 1.1 artifact manifest (`artifactType: application/vnd.in-toto+json`, the empty
  config `application/vnd.oci.empty.v1+json`) whose **`subject` is the image manifest**. The image itself is never
  changed, so **its ID is the same with or without attestations** (and the same as before this feature). An OCI
  archive or layout lists the attestation manifests in `index.json` after the image (without a name, with their
  `artifactType` and predicate annotation) and holds their blobs; `-t` keeps them in the store
  (`$SITEFILE_HOME/referrers/sha256/<image hex>`, an image index of them), `save --format oci` writes them back out,
  `push` sends them as referrers (above). A later build of the same image with `--provenance` or `--sbom` replaces
  the stored attestation of that kind; `rmi`/`image prune` remove them with the image. `pull` does not fetch them.
  This is the OCI 1.1 referrers model rather than BuildKit's attestation manifests inside an image index
  (`vnd.docker.reference.type: attestation-manifest`): wrapping the image in an index would change what the tag and
  the image ID point at, and the local store, `save`, `serve` and `pull` work on image manifests.
- **Provenance** (`predicateType: https://slsa.dev/provenance/v1`): `buildDefinition.buildType` is
  `https://github.com/johnhenry/sitefile/blob/main/docs/CLI.md#attestations`; `externalParameters` holds the
  Sitefile path (relative to the context), the `--build-arg`/`--build-arg-file` values (`args`) and the platform;
  `resolvedDependencies` lists the Sitefile with its sha256, every `IMPORT` (`import:<name>`, its URI, the digest the
  build used: for remote ones the one pinned in `Sitefile.lock`, with the final URL after redirects as
  `downloadLocation`; for local directories the tree digest `inspect` prints) and the `BASE` image with its manifest
  digest; `runDetails.builder` is `{"id": "https://github.com/johnhenry/sitefile", "version": {"sitefile": "<version>"}}`,
  where `<version>` is the package version that `sitefile --version` prints (the same for both implementations,
  whose output is byte-identical, so attestation digests change with each release).
  **Build args whose name has a `_`-separated word like `key`, `token`, `password`, `passwd`, `pword`, `secret`,
  `auth`, `apikey` or `credential(s)` (`API_TOKEN`, `DB_PASSWORD`) are never recorded**: only their names, in
  `externalParameters.redactedArgs`. Other build-arg values are recorded: do not pass secrets in build args.
- **SBOM** (`predicateType: https://cyclonedx.org/bom`): a CycloneDX 1.6 JSON document. `metadata.component` is the
  image (`version` = its digest), `components` the `BASE` image (if any) and every file of the site layer: its path in
  the image (`/srv/www/index.html`), SHA-256, and `sitefile:mode` / `sitefile:origin` properties (the instruction that
  wrote it, e.g. `Sitefile:5 RENDER`). CycloneDX rather than SPDX 2.3 because SPDX requires a creation timestamp, a
  unique document namespace and a SHA-1 for every file; CycloneDX needs none of them, so the document is a pure function
  of the build.
- **Deterministic**: canonical JSON, the subject is named `_` (the digest is what matters; retagging changes nothing),
  and there are **no timestamps unless `SOURCE_DATE_EPOCH`** is set (then `runDetails.metadata.startedOn`/`finishedOn`
  and the SBOM's `metadata.timestamp`). The same build gives byte-identical attestations.
- Attestations are not signed; sign them with your registry tooling (cosign, notation) if you need that.

To run a pushed or pulled site image, use it as `COPY --from=` source or serve it with `sitefile serve`; for a runnable
container image, build on a base with `BASE` (see [LANGUAGE.md](LANGUAGE.md#export-formats)).
The default platform of images is `linux/amd64` (reproducible, metadata only for files-only images); on an arm64 host
Docker warns about the mismatch. Use `--platform linux/arm64` to label them for arm64, or a list to cover both (next
section).

### Multi-platform images

```
sitefile build -t localhost:5000/team/blog:1 --platform linux/amd64,linux/arm64
sitefile push localhost:5000/team/blog:1
```

`--platform` takes a comma-separated list of `os/arch` (no spaces; `linux/arm/v7` style variants are not accepted).
With two or more platforms the build writes **one OCI image index** (`application/vnd.oci.image.index.v1+json`) over
**one image manifest per platform**:

- The site layer (and every `--oci-layers` layer) is built once and is the *same blob* in every manifest, so the store,
  an OCI archive and a registry hold it once. Each manifest has its own config (its `architecture`), so the manifests
  differ.
- With a `BASE`, the base is resolved for each platform: each manifest builds on that platform's base layers and records
  that platform's base manifest as `org.opencontainers.image.base.digest`. A base that exists for one platform only
  fails the build with `E_REGISTRY` (as it does for a single `--platform`). `Sitefile.lock` records the base's tag once
  (the index digest, which is platform independent).
- The index lists the platforms **sorted by `os/arch` and without repeats**, so the order they are given in never
  changes the image. Each platform's manifest is byte-for-byte the image `--platform <that platform>` builds on its own.
  The index is canonical JSON like every other hashed document: the two implementations write the same index bytes
  (checked by the conformance suite). It carries `dev.sitefile.files` / `.size` / `org.opencontainers.image.title`
  annotations.
- **The image ID of a multi-platform image is the index digest**: it is what `-t` tags, what the store keeps in
  `index.json` (with the index media type), what `push` reports and what the registry returns, so it matches the digest
  `docker buildx imagetools inspect` shows for the pushed tag.
- `images` lists it as **one row** and adds a `PLATFORMS` column (only when the store holds such an image; `--json` adds
  `platforms` to those rows only). `image inspect` prints `Platforms:` and shows the first platform's manifest, config
  and layers (the files are the same in every platform). `serve`, `save`, `image diff`, `FROM image` and the verified
  file listing read the files from the first platform.
- `save --format oci` writes the stored image as is: an OCI layout whose `index.json` names the index, with every
  platform's manifest, config and layers (the shared site layer once). `build -o x.oci.tar` writes the same bytes.
  `serve x.oci.tar` reads such an archive (and any archive whose first entry is an index).
- `push` uploads every blob that is missing (the shared layer once; with a `BASE` on the same registry, each
  platform's base layers are mounted), `PUT`s each platform manifest by digest, then the index under the tag, and checks
  the digest the registry returns against the image ID. `pull` still **narrows** an index to one platform
  (`--platform`, default `linux/amd64`) and stores that platform's manifest, as it does for any index; so a pull of a
  multi-platform tag gives a single-platform image whose ID is that platform's manifest digest, not the index digest.
- `--provenance` / `--sbom` attest the **index** (the referrer's `subject` is the index, the provenance records the
  platform list); they are pushed with it. With a `BASE`, each platform's base is recorded: a `base:<os>/<arch>`
  dependency in the provenance (the base's name and that platform's manifest digest) and a `base:<os>/<arch>`
  component in the SBOM, for every platform of the list. A single-platform build keeps its one `base` entry.
- `--platform` is checked only where an image, a `BASE` or an attestation needs it: a directory export (or any export
  that is not an image) with no `BASE` ignores the flag, as it always did, so `build -o dist/ --platform bogus` builds.

**Downgrade hazard.** The store has no format version that an older sitefile checks (`oci-layout` is written once and
never read), so nothing stops an older sitefile from opening a store that holds a multi-platform image. An older
`tag`, `rmi` or `build -t` rewrites `index.json` and lists the index image as a plain image; a newer sitefile then
refuses it with `E_STORE` (`image <id> is a multi-platform image (an image index) but index.json lists it as a
single-platform image: ...`) instead of serving it. The blobs are intact: rebuild it (`build -t <name> --platform ...`)
or pull it again, after `rmi` and `image prune` have removed the entry. Do not point two versions at one
`SITEFILE_HOME` once a multi-platform image is stored.

What a build with no `--platform`, one platform, or a list that names one platform produces is unchanged: same bytes,
same image ID. The default is still `linux/amd64`. (Writing no platform claim at all for a files-only image, or an index
over the common pair, would change image IDs, so it is not done: see the changelog's open decisions.)

### Commands

| Command | Description |
| --- | --- |
| `images [--json] [--digests] [-q]` | `REPOSITORY TAG IMAGE ID CREATED FILES SIZE`, one row per tag (plus `PLATFORMS` when a [multi-platform image](#multi-platform-images) is stored). `--digests` adds the full ID, `-q` prints short IDs only. Alias: `image ls`. |
| `image inspect <ref\|id> [--json]` | ID, tags, platform (or platforms), root, layer/config digests, labels, and the files (the layer is fully verified). |
| `tag <src> <dst>` | add or move the local tag `<dst>` to image `<src>`. |
| `rmi [-f] <ref\|id>...` | remove tags. The image leaves the index when no tag is left. An ID with several tags needs `-f`. Alias: `image rm`. |
| `image prune` | drop untagged images, delete unreferenced blobs, print the space reclaimed. |
| `save <ref\|id> -o out [--format fmt] [--base-url url] [--force]` | export an image. Formats as in `build -o`: a directory, `.zip`, `.tar`, `.tar.gz`/`.tgz`, `.wbn`, `.wbn.gz` (gzipped); **`.oci.tar` (or `--format oci` with a `.tar` destination) writes the stored image itself as an OCI archive, and `--format oci` with any other destination as an OCI layout directory** (same digests as the store, attestations included). A non-empty destination needs `--force`. |
| `image diff <a> <b>` | `A`/`D`/`C` lines for added, removed and changed paths. |

## Buckets

An image is what you ship and never changes. A **bucket** is where files are put and changed: a named, mutable tree
of files that the store owns (johnhenry/sitefile#340). It has the role a volume has in Docker and the shape of an
object-store bucket. A bucket is served by name, and `snapshot` writes an image from its current files.

```
sitefile bucket create <name>
sitefile bucket ls [<name>[/prefix]] [--json] [-q]
sitefile bucket put [--max-bytes n] <name>/<path> [<file|->]          # a file, or stdin
sitefile bucket put [--overwrite] [--batch] <name>[/prefix] <dir>     # every file of a directory
sitefile bucket get <name>/<path> [-o <file>] [--force]
sitefile bucket rm [-f] [-r] <name>[/path]
sitefile bucket snapshot <name> -t <name[:tag]>... [--include-hidden] [--max-bytes n] [--label key=value] [--oci-root path] [--platform os/arch]
sitefile bucket restore <ref|id> <name> [--overwrite] [--delete] [--batch] [--max-bytes n]
sitefile serve [--max-bytes n] bucket:<name>[/prefix]   # also in a servers file: source: bucket:docs
```

```sh
sitefile bucket create site
sitefile bucket put site ./dist                 # fill it from a directory ...
echo '<h1>hi</h1>' | sitefile bucket put site/index.html   # ... or one file at a time
sitefile serve -d --name site bucket:site       # served by name; new requests see the changes below
sitefile bucket snapshot site -t site:1         # a version: the image that serves the same bytes
sitefile bucket restore site:1 site --overwrite --delete   # check it out again
```

- **Layout.** The files are plain files under `$SITEFILE_HOME/buckets/<name>/`, so a file manager can open them. The
  bucket's metadata (when it was created) is **beside** the tree, in `buckets/.meta/<name>.json`, never inside what is
  served. `buckets/.tmp/` holds files being written and `buckets/.staging/` a `--batch` tree being built (leftovers
  older than an hour are removed by the next `create` or bulk change), and `buckets/.swap/` the journal and the displaced
  tree of a `--batch` swap in progress (never swept: see `--batch`). Nothing under `buckets/` is evicted by the
  [cache size limit](#cache-size-limit); `cache du` lists it as `buckets` (never evictable).
- **Names.** Lowercase letters, digits, `.`, `_` and `-` between them, at most 63 characters, and not a name Windows
  reserves (`con`, `nul`, `com1` ...). The grammar is lowercase on purpose: no two names differ only in case, and a name is
  never more than one path segment (`../x`, `a/b`, `bucket:x` are `E_USAGE`), so it cannot name anything outside
  `buckets/`.
- **Paths** (`<name>/<path>`) are relative to the bucket and NFC. `..` and `.` segments, a leading `/`, empty segments, a
  backslash, a NUL byte and names Windows cannot hold (`CON.txt`, a trailing dot or space, `: ? * < > | "`) are refused
  (`E_PATH_ESCAPE`, `E_PATH`, `E_PATH_PORTABLE`), as are segments over 255 bytes and paths over 1024. A path that differs only
  in case from an existing one, or puts a file where a directory is (or the reverse), is `E_PATH_COLLISION` or
  `E_CONFLICT`, as in a build tree. A prefix is a path of whole names (`docs` is `docs/...`, not `docs-old`).
- **`put`** writes the file to `buckets/.tmp/` and renames it into place, holding the store lock, so a reader sees the old
  file or the new one, never half of it. An existing file is **replaced** (`Replaced site/index.html (12 bytes)`; the same
  bytes are `Unchanged` and nothing is touched). The executable bit of a source file is kept; the mode is otherwise
  `644`. Stdin (or a file) is limited to `--max-bytes` (default 268435456): past it the put fails with `E_TOO_LARGE`, and
  neither the bucket nor `.tmp` holds anything of it. With a **directory**, every file in it is put under the prefix
  (read like a build context: `.git` skipped, links out of the directory refused); a file that would replace
  *different* content stops everything before anything is written unless `--overwrite`, and the limit applies to the
  directory as a whole.
- **`--batch`** (a directory `put`, `restore`): by default each file is written atomically on its own, so a visitor can see
  a half-applied set of changes. With `--batch` the resulting tree is built in `buckets/.staging/<name>.<token>` (a staged tree belongs to its bucket by its name; unchanged
  files are copied through the same guarded open as every read, changed ones written; empty directories are not
  carried over) and swapped in, so a reader sees all of the change or none of it. The swap is journaled so that **no
  crash point, and no power cut, loses the old tree**:
  1. every staged file and directory is fsynced (a flush that fails with a real error, EIO, ENOSPC, EMFILE, EACCES …,
     fails the swap before its first rename and leaves the bucket as it was, journal and staged tree removed; the only
     failure excused, identically in both implementations, is a **directory** that cannot be opened or flushed because the
     file system or platform has no such thing (EINVAL, ENOTSUP, EISDIR, EBADF, EPERM; Windows): there the rename is as
     durable as the file system makes it and only the recovery table protects you; on macOS the Rust port falls back from
     `F_FULLFSYNC` to `fsync` where the former is refused);
  2. the journal `buckets/.swap/<name>.json` is written to a private (`0600`) temporary file, fsynced, renamed, and `.swap` is fsynced,
     all **before** the first bucket rename (otherwise power loss could keep the rename and lose the journal);
  3. the bucket directory is renamed to `.swap/<name>.old`; the bucket's parent and `.swap` are fsynced (the rename
     changed both);
  4. the staged tree is renamed to the bucket; the parent and `.staging` are fsynced;
  5. the journal is removed, `.swap` fsynced, and `.old` removed.

  The journal is **data only**: `{"token": "<hex>"}`, a token that must match `^[a-f0-9]{16,64}$` (32 hex digits from the operating system's random source, on every platform); every path is derived
  from the bucket name and that token, so a crafted journal can name nothing outside that bucket's own staging and swap
  entries. A journal that is empty, garbage or not UTF-8 names no token and recovery goes on from the directory state.
  Windows cannot fsync a directory: there files are flushed (`FlushFileBuffers`) and NTFS journals its own metadata, but
  the order of two renames across a power cut is not guaranteed, which is why recovery does not depend on the journal.
  **Recovery** runs, under the lock, before anything else touches that bucket (every writer, and a read of a bucket whose
  directory is missing), and decides from what is on disk (J journal, D bucket directory, O `.swap/<name>.old`, S the
  staged tree the journal's token names):

  | J | D | O | S | Action |
  | --- | --- | --- | --- | --- |
  | no | no | no | . | nothing: there is no such bucket |
  | no | yes | no | . | nothing |
  | no | yes | yes | . | **keep O**: the leftover of a finished swap; only the next successful swap of this bucket, or `bucket rm`, removes it, never `create` or a sweep |
  | no | no | yes | . | **put O back as D**: power loss kept the first rename and lost the journal |
  | yes | yes | no | . | the swap never began or was rolled back: remove S and J |
  | yes | yes | yes | . | the swap finished: remove O, S and J |
  | yes | no | yes | . | the new tree was never placed: **put O back as D** (rolled back, not finished), remove S and J |
  | yes | no | no | yes | O is gone and D is not there: the complete staged tree becomes D, J is removed |
  | yes | no | no | no | nothing left to restore: remove J |

  `bucket rm` runs the other way round, so that a removed bucket cannot come back: it recovers, then removes O, J and every
  S of the bucket (`.staging/<name>.*`) and fsyncs `.swap`, failing loudly if it cannot (no removal of an O, J or S is ever
  ignored), and only then renames D away, removes its metadata and deletes the tree. A crash after the first step leaves
  D (the intact bucket) or, after the rename, nothing; never an O for the next command to put back (tested at each step).
  The warning about servers that keep their last copy is printed before the removal. From the rename on the bucket IS removed: a
  late failure (the flush of the parent, the metadata file, the final deletion) says so and names what is left where. A link
  planted at the bucket's name is itself unlinked (never what it points at), so the name is usable again.
  A leftover in `.tmp` or `.staging` that cannot be deleted is reported once and left in place (it never stops a write), and
  `bucket ls` reports a swap entry that cannot be recovered, or whose name is no bucket name, as that entry's problem.
  Staged trees are never swept while a journal names them, and the sweep first recovers every journaled bucket, so
  `create B` cannot destroy the staged tree bucket A is waiting to roll forward to.

  Recovering again changes nothing (a table-driven test sets up every row, in both implementations). The scratch sweep
  removes only `.tmp` and `.staging` leftovers older than an hour, never `.swap`. A **read** never writes when it does
  not have to: a bucket whose directory is there is served as it is, leftovers and all (a read-only store works), and
  only a missing directory is recovered, which needs the lock (it also waits for a swap in progress); if the lock cannot
  be taken the read fails with `bucket 'x' needs the recovery of an interrupted swap, which needs the store lock`. A read
  cut by a swap (the directory is another one now, or was missing during it) is repeated, bounded, whatever kind of read
  it is: it sees the old tree or the new one. Windows may refuse a rename while a file is open, so every rename of the
  swap, the rollback included, is retried for a moment (the same in both implementations).
- **`get`** writes the file to stdout, or to `-o <file>` (`--force` replaces an existing one).
- **`ls`** with no argument lists the buckets (`NAME FILES SIZE CREATED`); with `<name>[/prefix]` it lists the files
  (`MODE SIZE PATH`, paths relative to the bucket), `--json` for `[{path, mode, size}]`.
- **`rm <name>/<path>`** removes a file, or with `-r` a directory and everything in it (directories left empty go too).
  **`rm <name>`** removes the bucket, but refuses (`E_CONFLICT`) when it holds files and refuses (`E_SERVER`) when a running
  detached server serves it, unless `-f`. With `-f` the files are gone for good; the server **keeps serving its last copy**
  and logs a warning, and `server restart` fails (`no such bucket`) until the bucket exists again (a bucket created again
  under that name is picked up by a server that is still running). Foreground servers are not tracked, so they are not
  asked.
- **`snapshot`** stores an image of the files the bucket holds now and tags it (at least one `-t`). It is the image
  `build -t` makes from a Sitefile that copies the same files, with the same root (`/srv/www`, or `--oci-root`), platform
  and labels: the same image ID, in both implementations (conformance case `ok-bucket`, `examples/buckets/`). The image
  title label is the bucket's name; nothing else of the bucket (its path, its metadata, a timestamp) reaches the image, its
  config or the store. **Hidden files are left out** (a path with a segment starting with a dot, but `.well-known`: what
  `serve` hides from a bucket or a folder), and the command says how many and which. An image serves every file it holds,
  so a `.env` or `.git/` put into a bucket by mistake would become public in a snapshot. `--include-hidden` puts them in,
  with a warning naming them. The equivalent recipe is `COPY --exclude=.* --exclude=!.well-known ./files/ /` (with
  `--include-hidden`, `COPY ./files/ /`, which skips only `.git`, as every `COPY` does); `ok-bucket` and the tests build
  both and require the same ID; `ok-bucket-hidden-recipe` does it byte for byte for `a/.b/c`, `..data`, a file named
  `.well-known` in a directory, a `.well-known/` directory with a dotfile in it, and `.env`). The bucket keeps no history: a snapshot is how a version is made.
- **`restore`** writes the files of an image into a bucket (created, with a `Created bucket` line, when it does not
  exist). Every conflict is checked first: a file that would replace different content is `E_CONFLICT` unless
  `--overwrite`, and a file where a directory is (or the reverse) always is. **Every conflict is found before the first
  write**, directories included: a file where an empty directory is, or a name that differs only in case from one, is
  refused with the bucket left byte for byte as it was (the same for `put <dir>`).
  `--delete` also removes the files the image does not have, so the bucket then holds exactly the image.
- **Following changes.** `serve bucket:<name>[/prefix]` serves the bucket's current files wherever an image, folder or
  archive is accepted: `serve`, `serve -d`, and a servers file (`source: bucket:docs`; `up` is idempotent as for any
  source, and `ps` shows `bucket:docs`). `_redirects` and `_headers` at the served root, hidden files, OS metadata and
  every other serve option behave as for a folder. The prefix is re-rooted: `bucket:site/docs` serves `site/docs/` as
  `/`. The server looks at the bucket every 250 ms (size, mtime, ctime and inode of every entry) and re-reads it when it
  changed, so **a request made after a change sees it within about a quarter of a second**, whether the change was made
  by `bucket put`, a file manager or another program. A re-read that fails (a link planted in the bucket, a
  `--strict-site-files` error, the bucket removed) is logged once and the last good copy keeps being served. Open pages
  reload only with `--reload [full|morph]`; `--watch` on a bucket means the same (the other watch flags, `--poll` among
  them, are a usage error: a bucket is already followed). The server record keeps `{"kind": "bucket", "name": ..., "prefix": ...}`
  (a name, never a path), `Last-Modified` is the newest served file's mtime, and the `r` key says there is nothing to re-read.
- **What the follower cannot see.** A file rewritten in place with the same size and mtime by an outside editor is not
  detected by a running server until something else changes (bucket commands always replace by rename, which does
  change the inode).
- **Large buckets.** A served or snapshotted bucket is held in memory, as a folder is: peak memory is the files plus the
  files that changed during a reload, never two copies of the bucket. The listing is by `lstat` (cost proportional to the
  number of entries, not their size), and a reload reads only the files whose size, mtime, ctime or inode changed and
  shares the bytes of the others with the tree being served; the 250 ms poll only `lstat`s too. `put <dir>` and `restore`
  list the bucket by `lstat` and read a file only when a write names its path, and `--batch` copies unchanged files from
  disk. Files are not read on demand while serving (a whole bucket larger than memory cannot be served yet): more than
  `--max-bytes` (default 2147483648; `serve`, `bucket snapshot`, `bucket restore`) is `E_TOO_LARGE` before any file is
  read.
- **Links.** A bucket never follows a symbolic link and never reads a file with more than one hard link, whoever planted
  it in the directory: `get`, `ls`, `serve`, `snapshot` and the checks of `put`/`restore` stop with `E_PATH_ESCAPE`
  (`... is a symbolic link; a bucket never follows symbolic links`) or `E_HARDLINK`, with the sentence `bucket 'x' has a link at /planted: remove it with "sitefile bucket rm x/planted"` when
  the link was found by listing the bucket. `bucket ls` shows such a bucket with `-` for its files and size and the same
  sentence as a warning (`problem` in `--json`) and lists the others; `rm` of the link, or any `put` of a file, still
  works, so no bucket is locked out. Every directory on the way to a
  file is checked with `lstat` and a file is opened and checked again (the same file, one link), so a link swapped in
  between is refused too. The open uses `O_NOFOLLOW` and `O_NONBLOCK` (Unix), so a FIFO swapped in after the check cannot
  hang a command that holds the store lock: it is refused as not a regular file (`O_NONBLOCK` is not cleared: only a
  regular file is ever read, and it does not matter to one). Every read of a bucket file goes through this one guarded
  open, the copy of unchanged files into a staged `--batch` tree included, and reads at most the size that was listed plus
  one byte: a file that grew or shrank after the listing is refused and listed again, so `--max-bytes` cannot be
  exceeded by a file growing after its stat. The flags come from `libc` (Rust) and `fs.constants` (Node). Windows has
  neither flag and no FIFO in a directory; what protects a read there is: the file-type and link-count checks, then the
  identity of the opened handle with the path (volume serial number and file index in Rust; in Node `fstat` and `lstat`
  with `bigint`, whose `ino` is NTFS's 64-bit file index, compared with each other, with the listed size and mtime). That
  narrows a swap to the instant between the handle's check and its read; it is not the atomicity `openat` would give. `put` and `restore` write through nothing: a link in the way is refused, and a hard-linked
  file is replaced by a rename, which changes the directory entry and not the file it was linked to. `rm` removes a link
  itself, never its target. As for the exporter, the checks are path-based (no `openat`): a process that can write to
  the store can race a check and the call after it (docs/ARCHITECTURE.md, "Residual risks").

**Decisions made** (johnhenry/sitefile#340, "To decide"):

| Question | Decision | Why |
| --- | --- | --- |
| Layout: plain files or content-addressed | Plain files under `buckets/<name>/`, metadata beside in `buckets/.meta/` | A file manager, `rsync` and `git` work on it; a content-addressed layout would make every put a store transaction and hide the files. Metadata beside the tree cannot be served or snapshotted by mistake. |
| What a visitor sees while files change | Per-file atomicity by default; `--batch` (a directory `put`, `restore`) publishes a set at once with one rename | A rename of a whole tree costs a rewrite of the bucket and a window with no directory, so it is opt-in, not the default; the safe default (atomic per file, nothing half-written) holds for every writer, `put` and the file manager alike. |
| Does `serve` follow a bucket and reload pages | It always follows (a poll every 250 ms); pages reload only with `--reload` / `--watch` | A bucket exists to change, so a server that went stale would defeat it; live reload injects a script, so it stays opt-in as for a folder. Polling, not file events, keeps both implementations identical (the Rust build has no notify dependency) and works on network shares. |
| Versions | None kept; `snapshot` makes one | A history would need a retention policy and disk the user did not ask for. An image is the version, it is named, shipped and served already. |
| S3-compatible endpoint | Out of scope | It would be its own listener, authentication and signing surface; it can come as its own issue on top of `bucket put/get`. |
| `put` of one file over a different one | Replaces it, and says so | Naming the exact path is the explicit intent of `put`; requiring a flag on every update would make a mutable store unusable. Bulk writes (a directory, `restore`) need `--overwrite`, as the playbook requires. |
| `rm` of a bucket that holds files or is served | Refused without `-f`; with `-f` a running server keeps its last copy | Removal is permanent, and silently pulling files from under a server would be a surprise; the warning and the failing restart say what happened. |
| `restore` into a bucket that does not exist | Creates it, and says so | Restoring is the natural way to start a bucket from an image; the line makes a typo visible. |
| Hidden files in a snapshot | **Left out**, with a warning saying how many; `--include-hidden` opts in (and warns, naming them) | An image serves every file it holds, a bucket does not serve dotfiles: a `.env` or `.git/` put into a bucket by mistake must not become public by snapshotting. It matches `COPY --exclude=.* --exclude=!.well-known`. |
| Replacing a bucket tree atomically | Journaled two-rename swap with deterministic recovery (roll back unless the new tree was placed) | No crash point may lose the old tree; readers wait for a swap instead of seeing no bucket. |
| Big buckets | Memory-resident like a folder, reloads read only changed files, `--max-bytes` cap (2 GiB) | Honest limits over a streaming rewrite of the handler; the cap is an error, not an out-of-memory crash. |
| Names | Lowercase only, no reserved device names, one path segment | No two names differ in case on any file system; a name can never escape `buckets/`. |
| `bucket:` as a source | Always a bucket | An image named `bucket` (`bucket:1`) can still be served by its ID. |

## Language server

```
sitefile lsp [--stdio]
```

Runs the Sitefile language server (LSP 3.17, JSON-RPC over stdin/stdout) for editors: diagnostics from the real
parse/validate/plan pipeline and lint rules, quick fixes (code actions), completion, hover, go to definition, references, rename and document symbols. `--stdio`
is accepted (clients pass it) and is the only transport. It exits 0 after `shutdown` + `exit`. See [LSP.md](LSP.md).

**Rust binary only** (a tooling exception, see [RUST.md](RUST.md#tooling-exception-the-language-server)): the
TypeScript CLI prints a usage error pointing to `rust/target/release/sitefile lsp` and exits 2.

## Host config files: `import-config`

```
sitefile import-config <file> [--format netlify|vercel|firebase|azure|wrangler|htaccess]
                       [--redirects | --headers] [--json]
```

Sites often keep their redirects and headers in a host's own config file. `import-config` translates one
into the `_redirects` and `_headers` that `sitefile serve` reads (and that `REDIRECT`/`HEADER` write), so
the site behaves the same locally. The format comes from the file name (`netlify.toml`, `vercel.json`,
`firebase.json`, `staticwebapp.config.json`, `wrangler.toml`, `wrangler.json`, `.htaccess`) unless
`--format` names it.

- Output: `# _redirects` and its lines, then `# _headers` and its blocks (both files accept `#`
  comments). `--redirects` or `--headers` prints just that file's text, ready for
  `> dist/_redirects`; `--json` prints `{"format", "redirects": [<line>…], "headers": [{"pattern",
  "headers": [[name, value]…]}], "unsupported": [{"entry", "reason"}]}`.
- **Every line printed is one `serve` applies as written** (each is checked against `serve`'s own parser).
  Anything else is listed on stderr, one `warning: <file>: <entry>: <reason>` per entry, and left out
  rather than half translated. Examples: a `:name` in a target that the source does not capture,
  conditions other than language, country and cookie, `:placeholders` in header patterns, regular
  expressions, statuses other than 200, 301, 302,
  303, 307, 308, 404, 410 and 451, and settings with no `_redirects` form. The exit code is 0 either way.
- Catch-all rules (a 404 page, an SPA fallback) are written after every other rule, since the first
  matching rule wins and they would shadow the rest. Consecutive header blocks for the same pattern are
  merged.
- netlify.toml and wrangler.toml are read with a TOML subset: tables, arrays of tables, inline tables,
  arrays, strings, integers, floats and booleans. Multi-line strings and dates are an error.

| File | Translated | Listed as unsupported |
| --- | --- | --- |
| `netlify.toml` | `[[redirects]]` `from` (with `:placeholders` and a trailing `/*`), `to`, `status` (default 301; also 410 and 451), `force` (`!`), `query` (`name=value` or `name=:placeholder` fields), `conditions` `Language`, `Country`, `Cookie` (`Key=a,b`); `[[headers]]` `for` with `[headers.values]` (a list of values is joined with `, `) | `conditions` on `Role` or other keys, `headers` and `signed` (proxy options); `functions`, `edge_functions`, `plugins` |
| `vercel.json` | `redirects` (`permanent`: 308, `false`: 307, or `statusCode`), `rewrites` (200; one to a URL becomes a proxy rule), `headers`. A `source` of literal and `:name` segments (`:name` in a header source is refused), ending in `/:name*` or `/(.*)` for everything below, becomes the same path, with `/*` for that end, and `:name*`, `:name` or `$1` in the destination becomes `:splat` | `has`/`missing`, optional or repeated parameters (`:x?`, `:x+`), regular expressions, `cleanUrls`, `trailingSlash` |
| `firebase.json` | `hosting` (one site): `redirects` (`type`, default 301), `rewrites` (200; one to a URL becomes a proxy rule), `headers`. A `source`/`glob` of literal and `:name` segments, ending in `/**` or `/:name*` for everything below (`/*`, with `:name` becoming `:splat` in the destination), or `**`; header sources take literal segments and `/**` only | `regex`, other globs, `function`/`run`/`dynamicLinks` rewrites, `cleanUrls`, `trailingSlash`, `i18n`, several sites |
| `staticwebapp.config.json` | `routes` (exact or trailing `/*`) with `redirect` (`statusCode`, default 302), `rewrite` (200), `headers`; `navigationFallback` (`/* <rewrite> 200`); `responseOverrides.404` with a `rewrite` (`/* <page> 404`); `globalHeaders` (`/*`) | `allowedRoles`, `methods`, other route patterns, `navigationFallback.exclude`, other overrides, `mimeTypes` (johnhenry/sitefile#220) |
| `wrangler.toml` / `wrangler.json` | `[assets] not_found_handling = "single-page-application"` (`/* /index.html 200`); `404-page` and `none` need nothing | `html_handling` other than `auto-trailing-slash` (johnhenry/sitefile#192), `run_worker_first` |
| `.htaccess` | `Redirect [status] /path URL` (the path and everything below it: `/path` and `/path/*` → `URL/:splat`), `RedirectPermanent`, `RedirectTemp`, `RedirectMatch` for `^/path$` and `^/prefix/(.*)$` with `$1`, `ErrorDocument 404 /page`, `DirectoryIndex index.html`, `Header [always] set Name value` (as `/*`), directives inside `<IfModule>` | `gone`/410 (Apache names no page to serve, which a 410 rule in `_redirects` needs), other `RedirectMatch` patterns, other `ErrorDocument`s, `Header` other than `set`, `AddType`, `RewriteRule` and every other directive, `<Files>`, `<Directory>` and other sections |

Surge's `200.html` needs no import: `/* /200.html 200` in `_redirects` does the same. The language form
(`REDIRECT … FROM <file>`) is not implemented yet (johnhenry/sitefile#204).

## Site servers

```
sitefile serve [--name n] [-p [host:]port] [-d] [--spa] [--spa-exclude glob]... [--spa-fallback path] [--base /path/] [--rewrite-base url] [--host-profile host] [--html-handling mode] [--country cc] [--strict-site-files] [--open[=path]] [--qr] <ref|id|./dir|file|bucket:name[/prefix]>
sitefile serve --watch [-p [host:]port] [--spa] [build options] [context]   # see Watch mode
sitefile serve -d --watch [serve options] [./dir]  # a detached server that re-reads the directory; see Watch mode
sitefile servers [-a] [--json]                   # also: sitefile server ls
sitefile server stop [--time secs] <name|id>...
sitefile server rm [-f] <name|id>...
sitefile server logs [-f] [-n lines] [--json] <name|id>
sitefile server restart [--time secs] <name|id>
```

`servers` lists `NAME SITE URL STATUS ID`, where SITE is the image reference, directory, archive file or `bucket:name[/prefix]` being
served (`--json` calls it `site`).

`serve` serves an image from the store (the files under its root), or a directory (an argument starting with `./`,
`../` or `/`, or ending in `/`) read once at start through the sandboxed local reader: a symlink leaving the
directory is an error, and hidden files (`.git`, `.env`, ... except `.well-known`) are not served.

`serve bucket:<name>[/prefix]` serves a [bucket](#buckets) of the store (or a directory of it, re-rooted) and **follows it**:
a request made after the bucket changed sees the new files, within a quarter of a second. It is served like a directory
(`_redirects`, `_headers`, hidden files and OS metadata as for one), `--reload` (or `--watch`) also reloads open pages, and
a bucket is never read through a symbolic link. `bucket:` is always a bucket; an image named `bucket` is served by its ID.

`serve` also serves an **archive file**: `sitefile serve site.zip`, `./site.tar`, `site.tgz` (`.tar.gz`), `site.tar.zst` (`.tzst`),
`site.wbn`, or an OCI image archive (`site.oci.tar`, as `build -o x.oci.tar` and `save` write it). A path-like
argument (as above) that is a regular file is an archive; a bare name is an image reference first, and an archive
file only when no image has that name. The format is read from the bytes, never the extension, and the file is
read at start, so `server restart` picks up a new copy. A zip, tar or Web Bundle is extracted with the default
archive limits (10 000 entries, 500 MiB, a 100:1 compression ratio; `E_ARCHIVE_LIMIT`), refuses unsafe entries
(absolute or `..` paths, links, devices; `E_ARCHIVE_UNSAFE`), and is served like a directory: its paths as they
are in the archive (a single top-level folder is kept) and without hidden files except `.well-known`. A
directory or a zip, tar or Web Bundle is also served without OS metadata files (`__MACOSX/`, `._*`, `Thumbs.db`,
`desktop.ini`, `Icon\r`; `.DS_Store` is hidden anyway), with a warning saying how many were skipped;
`--keep-os-metadata` serves them (it is kept in the server record as `"keepOsMetadata": true` and applies on
`server restart`). So a Finder-made zip (`site/` plus `__MACOSX/`) serves as the single folder `site/`. An OCI
archive serves the first image in its `index.json` exactly as that image would be served from the store, after
every blob it reads is checked against its digest and the site layer against the same limits. A file that is
none of these is `error[E_TYPE]: <file>: not a recognized archive (expected tar, tar.gz, tar.zst, zip or web bundle)`.
An xz or bzip2 stream (`.tar.xz`, `.tar.bz2`), a 7z or a RAR archive is named instead, with
what to do: `(it is xz-compressed, e.g. .tar.xz; recompress it as .tar.gz or zip)`.
In a server record (`$SITEFILE_HOME/servers/<id>.json`) the source is `{"kind": "archive", "path": ...}`, next
to `image` (`imageId`) and `dir` (`path`).
A zip is served **in place**: its central directory and local headers are checked at start and every entry is
inflated once (one at a time) for its CRC-32 and digest, but only the index is kept; each request reads its entry
from the file again, so memory does not grow with the archive. Responses are the same as for the extracted zip,
except that a client sending `accept-encoding: gzip` gets a deflated entry as it is in the zip, wrapped as gzip
(`content-encoding: gzip`, `vary: accept-encoding`, ETag `"<digest>-gzip"`), without re-encoding. Byte ranges,
`Last-Modified` (the zip file's mtime) and `If-Modified-Since` work as for any served file; a request with a
`range` header always gets the identity representation, so ranges are byte ranges of the file. A zip changed
on disk after the server started answers `500` for the entries that changed (`server restart` re-reads it).

- Binds `127.0.0.1` and a free port unless `-p` is given. `-p 8080`, `-p 127.0.0.1:8080`, `-p [::1]:8080`.
  **`0.0.0.0` (or `::`) is bound only when you write it in `-p`** (a warning is printed). A port in use is
  `error[E_SERVER]`.
- **Network URLs.** Bound to `0.0.0.0` or `::`, `serve` (foreground, `-d`, `--watch`) and `server restart` print a
  `  Network: http://<address>:<port>/` line after the URL for each address other machines can use: the up,
  non-loopback interface addresses, IPv4 (each sorted as text) and, for `::`, then IPv6 (in brackets; link-local
  `fe80::/10` left out, it needs a zone). `servers --json` adds `networkUrls` (the same list) to a running server
  bound to all interfaces. The default bind stays `127.0.0.1`; sharing is always explicit.
- **`--cors`** adds `Access-Control-Allow-Origin: *` to every response (files, `304`, `404`, redirects, errors;
  a `_headers` value for the path wins) and answers `OPTIONS` on any path with `204`,
  `Access-Control-Allow-Methods: GET, HEAD`, the request's `Access-Control-Request-Headers` echoed as
  `Access-Control-Allow-Headers` (when it is a plain list of header names) and `Access-Control-Max-Age: 600`.
  Without it `OPTIONS` is `405` as before. Stored in the server record (`cors`).
- **`--isolate`** makes pages cross-origin isolated (`SharedArrayBuffer`, wasm threads, precise timers need it,
  and only response headers can turn it on): every response gets `Cross-Origin-Opener-Policy: same-origin`,
  `Cross-Origin-Embedder-Policy: require-corp` (`--coep credentialless` sends `credentialless`, which lets
  cross-origin resources without CORP load without credentials) and `Cross-Origin-Resource-Policy:
  same-origin`. A `_headers` value for the path wins. Stored in the server record (`isolate`, the COEP value).
- **Production cache preview.** `cache-control: no-cache` (with the ETag) is right for previews but hides caching
  bugs. `--max-age <secs>` sends `Cache-Control: public, max-age=<secs>` on file responses (`200`, `206`, `304`)
  other than HTML, `--immutable` adds `, immutable` to it (fingerprinted assets), and `--max-age-html <secs>` gives
  HTML pages `public, max-age=<secs>` too (without it they keep `no-cache`, the common production practice).
  `404` pages keep `no-cache`, and a `_headers` `Cache-Control` for the path wins. This previews the headers a
  host would send; it is not a CDN. Stored in the server record (`cache`: `maxAge`, `immutable`, `maxAgeHtml`).
- **Basic authentication (for sharing).** `--auth user:password` (repeatable; `SITEFILE_SERVE_AUTH=user:password`
  keeps it out of shell history and `ps`) and `--auth-file <htpasswd>` (`user:{SHA}…` lines as `htpasswd -s`
  writes them, or bcrypt `user:$2y$…` lines as `htpasswd -B` writes them, `$2a$` and `$2b$` too, cost 4 to 31;
  `$apr1$`, crypt, plain-text and malformed bcrypt entries are refused with `E_USAGE` naming the line) make every
  request, the live-reload endpoints included, need `Authorization: Basic`; otherwise the answer is `401` with
  `WWW-Authenticate: Basic realm="sitefile", charset="UTF-8"` (and the server-id header, so `servers` still
  detects it). Passwords are compared in constant time and never stored: the record keeps a PBKDF2-SHA256
  verifier per `--auth` user (`auth`) and the htpasswd path (`authFile`, read at every start); `servers --json`
  shows `auth: true`, never the entries. A good `Authorization` value is remembered by the running server,
  so bcrypt's cost is paid once per credential, but every wrong password costs a full bcrypt run (and holds the
  TypeScript server's event loop while it runs): for `serve`, a low cost such as `htpasswd -B -C 5` is enough. Logs never contain the `Authorization` header. On a non-loopback bind a
  warning says that basic auth over plain HTTP sends the password in the clear. `_headers` cannot set
  `www-authenticate`.
- **`--max-connections-per-ip <n>`** caps the connections one non-loopback client may hold open (default `0`, no
  limit; loopback clients are never limited). A connection over the cap gets one `503` with `Retry-After: 1` (and
  the usual access-log line), then it is closed; the count drops as connections close. Stored in the server record
  (`maxConnectionsPerIp`), so `servers --json` shows it.
- **Sharing a server** (on a LAN with `-p 0.0.0.0:<port>`, or through a tunnel). Besides `--auth`,
  `--max-connections-per-ip` and the Host allow-list:
  - `--random-route` is a secret `--base`: the site is served only under `/<24 hex>/` (printed in the URL and kept
    in the record as `base`, so `server restart` keeps the link). Unlike `--base`, `/` does not redirect to it:
    every path outside it is a plain `404`, never the site's `404.html` (`hideBase` in the record). It cannot be
    combined with `--base`.
  - `--allow-ip <cidr>` / `--deny-ip <cidr>` (repeatable; `192.168.0.0/16`, `fd00::/8` or one address) are checked
    before anything else: a client in a deny block, or outside every allow block when there are some, gets `403`.
    Loopback clients are always allowed (the `servers` probe is one). Kept in the record (`allowIp`, `denyIp`).
  - `--stop-after <n>s|m|h|d` stops the server after that long (foreground: `Stopping: --stop-after 30m
    reached`; detached: the record's `expires` time, shown by `servers --json`; a server restarted after it
    fails with `server expired at …`). Not with `--watch` in the foreground (`-d --watch` takes it).
  - On a non-loopback bind every response carries `X-Robots-Tag: noindex`.
  - Access-log lines of non-loopback clients end with the client address and a device name from `User-Agent`
    (`iPhone`, `iPad`, `Android`, `Windows`, `Mac`, `Linux` or `other`); in JSON, `remote` and `device`.
- **HTTPS.** `--tls-cert <pem> --tls-key <pem>` (or `SITEFILE_TLS_CERT` / `SITEFILE_TLS_KEY`) serve HTTPS: a phone
  on the LAN then gets a secure context (service workers, `crypto.subtle`, clipboard, camera). The printed URLs,
  `servers` and the log say `https://`. The files are read at start and the record keeps only their absolute paths
  (`tlsCert`, `tlsKey`), so `server restart` and detached servers read them again; the key is never logged or
  copied into the store. sitefile does not create or install a CA: trusting a root certificate is a system change
  for you to make, e.g. with mkcert (`mkcert -install && mkcert 192.168.1.20 localhost`, then
  `--tls-cert 192.168.1.20+1.pem --tls-key 192.168.1.20+1-key.pem`). HTTP/2 is not offered (both servers speak
  HTTP/1.1 over TLS). The Rust server uses rustls, already in its build for HTTPS imports.
- **Compression.** When the site has `<path>.br` or `<path>.gz` next to `<path>` and the request's
  `Accept-Encoding` accepts it (listed or `*` with a q-value above 0; br is preferred), that file is sent with
  `Content-Encoding`, the original's `Content-Type` and `Vary: Accept-Encoding`; the `.br`/`.gz` files stay servable
  by their own names. `--compress` also gzips compressible files (`text/*`, JSON, XML, SVG, JavaScript, wasm,
  `+json`/`+xml`) of 1 KiB or more on the fly when no variant exists, with the shared deflate encoder of both
  implementations, cached by file digest. Each encoding has its own ETag (`"<digest>-br"`, `"<digest>-gzip"`), so
  `If-None-Match` matches per encoding. Range requests and live-reload pages are served identity. `_headers` cannot
  set `content-encoding`. There is no on-the-fly brotli. Stored in the server record (`compress`).
- **`--throttle <3g|slow-3g|kbit[/ms]>`** slows every response down like a mobile network (for a phone on the
  LAN, where browser devtools throttling does not reach): it waits the latency, then sends the body in 100 ms
  slices of the bandwidth. `3g` is 1600 kbit/s and 150 ms, `slow-3g` 400 kbit/s and 400 ms (Chrome DevTools'
  presets); `400/400` gives both numbers. The start message shows it (`  Throttle: 3g (1600 kbit/s, 150 ms
  latency)`), and the record keeps it (`throttle`). The live-reload stream is not throttled.
- **Custom content types.** `--mime <ext=type>` (repeatable; `.usdz=model/vnd.usdz+zip`, `ts=video/mp2t`; a leading
  `.` is dropped, the extension is case-insensitive, the type is sent as written) and `--mime-file <mime.types>` (an
  nginx `types { type ext ...; }` or Apache `type ext ...` file; `#` comments) are checked before the built-in
  table; a `--mime` value wins over the file. The Sitefile instruction `MIME` (it writes `_headers` rules) is the
  way to ship types with a site. Stored in the server record (`mime`, extension → type).
- **Host allow-list (DNS rebinding).** A request whose `Host` names something other than `localhost`, a
  `*.localhost` name or an IP address (any IPv4 or bracketed IPv6 literal, so the bind address and, on
  `0.0.0.0`, every interface address work) gets `403` with a page naming `--allowed-host`, before anything
  else is looked at (the live-reload endpoints too). A malicious page that rebinds its own name to
  `127.0.0.1` therefore cannot read the server. `--allowed-host <name>` (repeatable, ASCII
  case-insensitive) adds a name: `example.test`, or `.example.test` for it and every subdomain (tunnels,
  `<name>.local`); `--allowed-host '*'` turns the check off. A request without `Host` (HTTP/1.0) is answered.
  The names are stored in the server record (`allowedHosts`), so `-d` and `server restart` keep them; the
  liveness probe of `servers` uses the IP address and is never refused. The library's `createSiteServer`
  checks only when `allowedHosts` is given.
- Foreground by default: prints the URL and one access-log line per request (`GET /path 200 1234 1.2ms`); Ctrl-C
  stops it. Foreground servers are not listed by `servers`; `--name` needs `-d`.
- **Access log formats.** Text (the default) is `METHOD target STATUS BYTES MSms`, the target as received with
  bytes outside printable ASCII as `%xx`, and ` <client address>` at the end with `--log-ip`. `--quiet` drops the
  request lines. `--log-format json` writes **one JSON object per line**, a stable contract (field order fixed):
  - request: `{"type":"request","ts":"2026-11-08T21:30:00.123Z","method":"GET","path":"/a","query":"x=1","status":200,"bytes":1234,"ms":1.2,"encoding":"identity","range":null}`
    plus `"remote":"127.0.0.1"` with `--log-ip`. `path` and `query` split the target at the first `?` (dropped);
    `ms` has one decimal; `range` is the `Content-Range` of a `206`/`416`, else `null`; `encoding` is the
    `Content-Encoding` sent (`identity` until compression lands).
  - `{"type":"started","ts","site","files","url"}` when the server listens (instead of the `Serving …` line),
    `{"type":"stopped","ts","signal"}` when a detached server shuts down.
  - `{"type":"client","ts","event","id","url","title","remote","device"}` for a page under `--watch --sync`
    (see Watch mode, "Synced browsing").
  - any other line: `{"type":"warning"|"error"|"message","ts","message"}` (`warning: …` and `error…` lines get those
    types).
  Under `--watch` the access log, browser console lines and the start line are JSON; build output (`Built …`,
  errors on stderr) is not part of the log and stays text. The format is stored in the server record
  (`logFormat: "json"`, `logIp`, `quiet`), so a detached server writes it to its log file. `server logs --json`
  prints any server's log as JSON, converting the text lines of servers started without it (`<time> GET … 200 …`
  becomes a request object with `range: null`).
- **In a terminal** (a foreground `serve` or `serve --watch` whose stdin is a terminal), single keys act
  at once (`Press h for keys` is printed under the URL): `o` opens the site in the browser (at the
  `--open` path, if one was given), `u` prints the URLs (`  Local:   …`, and with `-p 0.0.0.0:…` or `-p
  [::]:…` also a `  Network: …` line per interface address, the same list as the start line, with a QR
  code of the first; `https://` under `--tls-cert`), `r`
  rebuilds (`--watch`, as if a file had changed) or re-reads a served directory (an image or archive file
  is read only at start: `Nothing to re-read: …`), `c` clears the screen, `q` (or Ctrl-C, Ctrl-D) quits,
  and `h` lists the keys. Reading keys puts the terminal in raw mode for the session; it is restored on
  exit. Without a terminal nothing is read from stdin (`SITEFILE_SERVE_KEYS=1` reads keys from a pipe
  anyway, for tests and scripts).
- `--open` opens the site in the browser once it is served; `--open=/docs/` opens that path (the path is
  written with `=`, so `serve --open ./site` serves `./site`). The browser is `$BROWSER` when set, run
  with the URL as its only argument and no shell, else `open` (macOS), `rundll32
  url.dll,FileProtocolHandler` (Windows, TypeScript CLI) or `xdg-open`. A browser that fails to start is a
  warning. `--qr` prints a QR code (byte mode, error correction M, in half-block characters with a quiet
  zone) of the first network URL when bound to every interface, else of the local URL, under the URL line. Both
  are for a foreground server: with `-d` they are a usage error.
- Behaviour: `GET` and `HEAD` only (`405` with `Allow` otherwise); `/` and `/dir/` serve `index.html`; clean
  URLs: `/about` serves `/about.html` when there is no file `/about`, and `/about/` redirects (`301`, query kept) to
  `/about` when only `/about.html` answers it (after any `_redirects` rule for the path); `/about.html` and
  `/about/index.html` still answer as themselves; otherwise a directory `/dir` redirects (`301`) to `/dir/`; no directory listings; a missing path is `404` with the site's nearest `404.html` if it has one (see below; else a small
  page); `content-type` from the extension (case-insensitive) through one table shared by both implementations
  and by Web Bundle export: `tools/gen-mime.mjs` writes `src/mime-data.ts` and `rust/src/mime_data.rs` (types
  from nginx's `mime.types`, else the IANA registrations: HTML, CSS, JavaScript including `.cjs`, JSON and
  source maps, XML/XSLT, feeds, WebVTT, CSV, Markdown, YAML, TOML, fonts, images, audio, video, HLS/DASH,
  glTF, Web Bundles and common archives); text types get `; charset=utf-8`; any other extension is
  `application/octet-stream`. A few well-known files without an extension are typed by their exact path first:
  `/.well-known/apple-app-site-association` and `/apple-app-site-association`, `openid-configuration`,
  `oauth-authorization-server` and `nodeinfo` under `/.well-known/` are `application/json`, `/.well-known/webfinger`
  is `application/jrd+json`, `/.well-known/host-meta` is `application/xrd+xml` (`_headers` can still override);
  `ETag` is the file digest and `If-None-Match` gives `304`; `cache-control: no-cache`;
  **byte ranges**: file responses send `Accept-Ranges: bytes`, and a `GET` with one range (`Range: bytes=a-b`,
  `bytes=a-` or `bytes=-n`) gets `206 Partial Content` with `Content-Range: bytes a-b/size` and those bytes (an
  end past the file is clamped); a range starting at or past the end (or `bytes=-0`, or any range of an empty
  file) is `416` with `Content-Range: bytes */size`. `If-Range` must equal the ETag exactly (strong comparison;
  a date or other value gets the whole file with `200`), and `If-None-Match` is checked first. Several ranges
  (`bytes=0-1,5-6`), other units and malformed values are ignored (the whole file, `200`), as RFC 9110 allows;
  `HEAD` ignores `Range` and reports the full length. Under `serve --watch` a range applies to the page as
  sent (with the reload script). `404` pages are never ranged;
  **`Last-Modified`** on file responses (`200`, `206`, `304`): for an image, when it was first stored (as
  `images` shows it; the config's `created` is the Unix epoch unless `SOURCE_DATE_EPOCH` is set, so it is not
  used); for a directory, the newest modification time of the files under it (hidden entries but `.well-known`
  skipped); for an archive, the file's modification time; under `--watch`, the time of the build being served.
  `If-Modified-Since` (an IMF-fixdate; other date formats are ignored) gives `304` when the files are not newer,
  but only when the request has no `If-None-Match`, which wins;
  **`103 Early Hints`**: before a `200` HTML page answering a `GET` over HTTP/1.1, the link-values of its `Link`
  header (from `_headers`) with `rel=preload` or `rel=preconnect` are sent in a `103` response, as Cloudflare
  does (`Link: </app.css>; rel=preload; as=style`); the page itself keeps the whole `Link` header;
  `x-content-type-options: nosniff`. An absolute-form request target (`GET http://host/path?q`, as proxies send
  it; RFC 9112 section 3.2.2) is answered by its path and query; the authority is ignored. Paths are
  percent-decoded per segment; `..`, an encoded `/`, NUL, control
  characters and backslashes are `400`. **`--spa`** (single-page apps) answers a missing path with
  the app shell only for **page navigations**: `Sec-Fetch-Mode: navigate` when the browser sends it, else
  `Sec-Fetch-Dest` `document`/`iframe`/`frame`, else an `Accept` naming `text/html` (as Cloudflare and Vite
  decide). Subresources never fall back, whatever the path looks like, so `/users/jane.doe` is served the
  app while a missing `/assets/app.js` stays `404` instead of HTML (the "Expected a JavaScript module
  script" error). The shell is the `200.html` (Surge's name) or `index.html` of the request's directory or
  the closest parent that has one, so `/admin/users/5` gets `/admin/index.html` (a nested app) before
  `/index.html`. `--spa-exclude <glob>` (repeatable; `*` matches any characters, as in `_headers`, against
  the request path) never falls back (Azure Static Web Apps' `navigationFallback.exclude`), e.g.
  `--spa-exclude '/api/*'`. `--spa-fallback <path>` (implies `--spa`) names the one file every fallback
  serves, e.g. `--spa-fallback /app.html`; a path the site lacks is warned about at start. A fallback comes
  after files, clean URLs, directories and `_redirects` rules; the server record keeps `spaExclude` and
  `spaFallback`.
- **`--base /repo/`** serves the site under a path prefix, as a GitHub Pages project site lives at
  `https://user.github.io/repo/`: `/repo/x` answers the site's `/x`, `/` redirects (`302`, query kept) to
  `/repo/`, `/repo` gets its slash (`301`), and any other path is `404` (the built-in page). The
  server's own redirects (directories, clean URLs) and `_redirects` targets that are paths are under the
  prefix too (`/old /new` redirects `/repo/old` to `/repo/new`); `_redirects`/`_headers` patterns match the
  path inside it. A URL is accepted and its path used (`--base https://user.github.io/repo/`). With
  `--watch` and no `--base`, the path of the Sitefile's `EXPORT … BASE` URL is the default (re-read after
  each good build), so a site exported for `https://user.github.io/repo/` previews at `/repo/`. The printed
  URL, `servers` and the server record (`base`) include it.
- **`--rewrite-base <url>`** replaces the production URL (`https://example.com/blog/`: scheme, host and
  path, without the trailing slash) with the local origin and `--base` (`http://<Host>/repo`) in served
  HTML, CSS and XML (feeds, sitemaps, SVG), so absolute self-links, canonical links and sitemap entries
  stay on the preview. A match must end where a URL part ends (`https://example.com` does not rewrite
  `https://example.com.evil`, `/blog` not `/blogroll`). Only responses change, never exports or other
  types; a rewritten file gets its own `ETag` (`…-rebased`), and the `Host` header is used only when it
  is a plain host name or address with a port (otherwise nothing is rewritten). Under `serve --watch` it is
  **on by default** with the build's EXPORT BASE URL, else its first SITEMAP or FEED BASE (re-read after each
  good build); `--no-rewrite-base` turns that off. Kept in the server record as `rewriteBase`.
- **Host profiles.** `--host-profile netlify|cloudflare|vercel|github-pages|firebase` routes like that host,
  so links that work locally work (or break) the same way in production; `--html-handling
  auto|force-slash|drop-slash|none` (Cloudflare's modes) picks the canonical page URLs on its own, or replaces
  a profile's. Without either flag sitefile's own rules (above) apply.

  | `--html-handling` | `/about` (about.html) | `/about.html` | `/about/` (only about.html) | `/docs` (docs/index.html) | `/docs/index.html` |
  | --- | --- | --- | --- | --- | --- |
  | `auto` | served | → `/about` | → `/about` | → `/docs/` | → `/docs/` |
  | `force-slash` | → `/about/` | → `/about/` | served | → `/docs/` | → `/docs/` |
  | `drop-slash` | served | → `/about` | → `/about` | served | → `/docs` |
  | `none` | 404 | served | 404 | 404 | served (and `/docs/`) |

  | `--host-profile` | HTML handling | redirect status | reads `_redirects`/`_headers` | not found |
  | --- | --- | --- | --- | --- |
  | `netlify` | `auto` | 301 | yes | nearest `404.html` |
  | `cloudflare` | `auto` | 307 | yes | nearest `404.html`, else `/index.html` with 200 (an SPA) |
  | `vercel` | `none` | 308 | no (served as files) | `/404.html` |
  | `github-pages` | sitefile's, but `/about/` with only `about.html` is 404 | 301 | no (served as files) | `/404.html` |
  | `firebase` | `none` | 301 | no (served as files) | `/404.html` |

  `--html-handling` without a profile redirects with 307. These are the hosts' defaults (Vercel and Firebase
  without `cleanUrls`/`trailingSlash`); their own config files (`vercel.json`, `firebase.json`, ...) are not
  read yet. Kept in the server record as `hostProfile` and `htmlHandling`.
- **Development 404s.** A foreground or `--watch` server (not `-d`, and not one bound to `0.0.0.0`/`::`) answers
  a miss that no `404.html` covers with a page listing near misses: files whose path differs only in letter
  case from the path, `<path>.html` or `<path>/index.html` (they work on a case-insensitive disk such as
  macOS's, not on a host), and `_redirects` rules whose source matches but whose query parameters or
  conditions do not. Without near misses it is the plain page.
- **What answered** is noted at the end of the access-log line: `→ /about.html (clean URL)`,
  `→ /app/index.html (spa fallback)`, `→ /docs/404.html`, `→ /index.html (no 404.html)` (Cloudflare
  profile), and `→ <target> (_redirects:3)` for a rule. Index files and exact paths get no note.
- **`_redirects` and `_headers`** at the site root (the Netlify / Cloudflare Pages files, which `REDIRECT` and
  `HEADER` write; see LANGUAGE.md "Site files") are read once at start and never served themselves.
  - `_redirects`: one `from [name=value...] to [status[!]] [Key=values...]` per line (`#` comments), as on
    Netlify. The source is literal segments (a trailing slash on the request is ignored, so `/old/` matches
    `/old`), `:placeholders` that match one segment each (`/blog/:year/:slug /posts/:slug`; names are letters,
    digits and `_`), and an optional trailing `/*` whose remainder is `:splat`
    (`/blog/* https://blog.example/:splat`). `:name` in the target is replaced by the captured value,
    percent-encoded (`:splat` keeps its slashes); other `:words` stay as written. **Query parameters** after
    the source must all be present: `id=:id` captures the value, `q=cats` needs that exact value (`+` and
    percent-escapes are decoded on both sides); `/store id=:id /items/:id 301`. **Conditions** after the status
    must all hold: `Language=es,pt-BR` (a language of `Accept-Language` with `q` above 0, where `es` also
    matches `es-MX`), `Cookie=ab_test` (a cookie with one of these names), `Country=nz,au` (the code given with
    `--country`, since there is no geolocation locally; without the flag it never matches). Statuses `301`
    (the default), `302`, `303`, `307`, `308` redirect with `Location` (the request's query string is kept
    unless the target has one or the rule matches query parameters); `200` serves the target path's file
    instead (a rewrite, e.g. `/app/* /app/index.html 200`), or, with an `http(s)://` target, **proxies** to it
    (see Proxying below); `404`, `410` and `451` serve it with that status.
    Like Netlify, a rule applies only when no file answers the path, unless its status ends in `!` (`301!`),
    which is checked first. The first matching rule wins. The access log notes the rule that answered:
    `GET /old 301 0 0.3ms → /new (_redirects:3)` (the target, or the file a rewrite served).
  - **Every line `serve` ignores is a warning** at start (and after a rebuild that changes them under
    `--watch`), with the file, line and reason: `warning: _redirects:4: ignored: '*' is only supported as the
    last segment of the source`. Ignored are `Role=` and other conditions, `*` anywhere but the end, statuses
    other than the ones above, `404`/`410`/`451` to a URL, targets with characters outside
    printable ASCII, malformed placeholders and query parameters, and, in `_headers`, the lines listed below.
    `--strict-site-files` makes them an error (`E_VALIDATION`; under `--watch` the rebuild fails and the last
    good one keeps being served). `validate` (and the language server) warns about a `REDIRECT` or `HEADER`
    that writes such a line (lint rule `serve-ignored`, see LANGUAGE.md "Lint").
  - **Nearest 404**: a missing path is answered by the `404.html` in its own directory or the closest parent
    (`/docs/a/missing` tries `/docs/a/404.html`, `/docs/404.html`, then `/404.html`), with status 404.
  - `_headers`: a path pattern line (`*` matches any characters, `/` included), then indented `Name: value`
    lines. Every matching block applies, in file order; a header set by several blocks gets its values joined
    with `, `. They are added to file, `206`, `304`, `404` and `416` responses (not to redirects) and can replace
    `cache-control` and the other defaults; `content-length`, `etag`, `location`, `connection`,
    `keep-alive`, `transfer-encoding`, `accept-ranges`, `content-range`, `last-modified` and `www-authenticate` cannot be set. Lines with an invalid name or a control character in
    the value are ignored, as are `! Name` detach lines and patterns that are not paths.
    `keep-alive`, `transfer-encoding`, `accept-ranges`, `content-range` and `last-modified` cannot be set. Lines with an invalid name or a control character in
    the value are ignored, as are `! Name` detach lines, patterns that are not paths and header lines before
    the first pattern (each with a warning).
- **Proxying** (as Netlify and Cloudflare Pages do): a `_redirects` rule with status `200` (or `200!`) and an
  `http(s)://` target, `/api/* https://api.example.com/:splat 200`, forwards the request there and answers
  with the upstream's response. `--proxy /api=http://localhost:3000` does the same for a dev backend without
  a `_redirects` file: every request for `/api` or below goes to the URL plus the rest of its path (and its
  query string), before any file or rule (repeatable; the longest match is not chosen, the first `--proxy`
  that matches is).
  - **Off unless allowed.** A proxy rule comes from the site, which may not be yours (an image, an archive),
    and proxying makes `serve` a network client. So a `_redirects` proxy rule only reaches hosts allowed by
    `--allow-hosts` (or `$SITEFILE_ALLOW_HOSTS`): any other host is a `502` whose body names the flag to add,
    `502 Bad Gateway: error[E_HOST_BLOCKED]: refusing to connect to api.example.com: … add --allow-hosts
    api.example.com`. A `--proxy` route's host is allowed by being written; `--deny-hosts` beats both.
  - **The build fetch policy applies** (docs above, "Network"): `https:` only unless `--allow-http`, public
    addresses only unless `--allow-private-network` (so `--proxy /api=http://localhost:3000` needs both),
    every hop checked, `--connect-timeout`/`--read-timeout` and the 30 s total, responses up to 50 MiB
    (buffered), `$SITEFILE_PROXY` as the upstream proxy. A refusal, timeout or connection error is a `502`
    with `error[CODE]: …` in its body and in the access log (`GET /api/x 502 … → https://… (proxy,
    _redirects:3) error[E_FETCH_TIMEOUT]: …`).
  - Only `GET` and `HEAD` (as everywhere in `serve`). The upstream gets `Accept`, `Accept-Language`,
    `Range`, `If-None-Match` and `If-Modified-Since`, never `Cookie` or `Authorization` (they belong to this
    server's origin). Its status and headers come back as they are, except hop-by-hop headers (`Connection`,
    `Transfer-Encoding`, …) and `Content-Length` (recomputed); a redirect is passed on, not followed.
    `_headers`, live reload and the SPA fallback do not apply to proxied responses, nor do `--compress` and
    dictionary deltas (the upstream's encoding is passed on). `--auth` does apply: a proxied path needs the
    credentials like any other (`401` without them, and nothing is fetched), and they are not forwarded.
  - A server started with `-d` (or `sitefile up`) has no proxy settings, so its proxy rules all answer `502`;
    `--proxy` and the other proxy flags are a usage error with `-d`.
- `-d` detaches. A server is tracked by `$SITEFILE_HOME/servers/<id>.json` (`id`, `name`, `runtime`, `image`, `source`, `spa`,
  `country` and `strictSiteFiles` when given, requested `bind`, `host`, `port`, `pid`, `started`, `logFile`, `ready`, and `project` for servers `up` started) and `<id>.log`. `serve -d` writes the
  state, spawns a detached `node serve-worker.js <id>` with stdout/stderr on the log, and waits until the worker
  has recorded its pid and port (a failure to start is reported with the worker's error and leaves no entry).
  `servers` never trusts the file alone: **running** means the pid is alive *and* the port answers with this server's
  `x-sitefile-server: <id>` header; anything else shows as **exited**. IDs are 12 hex digits, names are unique
  (auto names look like `site-1a2b3c`). The header names a server but does not prove it: a site's `_headers`
  cannot set `x-sitefile-server` or `x-sitefile-proof` (the line is ignored with "the server sets this header
  itself"), but anything that can answer the port could send it.
- **Identity proofs.** A client that must know it is talking to one particular detached server (a program that
  proxies to it, say) gives the process that starts it a 32-byte key: `$SITEFILE_SERVER_KEY` (64 hex digits) in
  that process's environment, or `setServerIdentityKey(key)` (Rust: `sitefile::identity::set_identity_key`) in a
  program that embeds sitefile (for one store only: `ServerRegistry.identityKey`, Rust
  `ServerRegistry::with_identity_key`). Every worker it starts (`serve -d`, `server restart`, `up`) gets **its own
  key**, HMAC-SHA256(key, `sitefile-server-key/1\n<id>`) (`serverKeyFor`, Rust `identity::server_key`), so a key
  that leaks out of one server (through code it runs) proves only that server. It gets it on its **stdin** (one
  line, then end of file), with only `$SITEFILE_SERVER_KEY_FROM=stdin` in its environment: a
  process's environment stays readable by the user's other processes (`ps eww`, `/proc/<pid>/environ`) even after
  it is unset. The worker reads it before anything else runs and never writes it to its record, its log or
  `servers` output. A request to such a worker with `x-sitefile-challenge: <32 to 128 lowercase hex digits>` is
  answered by the listener itself, before IP rules, authentication or routing, and is not logged: `204` with
  `x-sitefile-server: <id>` and `x-sitefile-proof: <hex HMAC-SHA256 under the worker's key>` over
  `sitefile-identity/2\n<id>\n<challenge>\n<server ip>:<port>\n<client ip>:<port>`, the two being that
  connection's ends as the server sees them, each IP in canonical text (an IPv4-mapped IPv6 address as IPv4,
  IPv6 compressed and lowercase, no zone; `canonicalAddress`, Rust `identity::canonical_addr`). The client checks
  the proof against its own view of the connection (the address and port it dialled, its own address and port)
  and sends its real request **on the same connection** (keep-alive): a program that relays the challenge to the
  real server gets a proof for its own connection, another port or another address, which does not match. Over
  `--max-connections-per-ip` the challenge is answered and the connection closed. A worker without a key ignores
  the header. A proxied upstream's `x-sitefile-server` and `x-sitefile-proof` are dropped, and attachments can't
  set or remove either. `test/fixtures/identity-proof.json` is a test vector.
- **`runtime`** (johnhenry/sitefile#373) says what kind of worker serves a record. sitefile's own worker writes
  `"runtime": "site"` (a files-and-rules server), and a record without the field, as older versions wrote it, is
  read as `site`: nothing is migrated. `servers --json` and `ps --json` include it (`ps --json`: `null` for a row
  with no record); the tables do not change. A record that names **any other runtime** was written by another
  kind of worker that keeps its records in the same directory, and sitefile cannot drive it, so:
  - `servers` lists it, with and without `-a` (sitefile cannot tell whether it runs), after its own servers, by ID:
    STATUS is `unmanaged (runtime <name>)`, URL is `-`, and `--json` gives exactly
    `{"id", "name", "runtime", "status": "unmanaged", "site"}`. Only three fields of such a record are read: `name`
    (shown when it is a valid server name, else the ID), `runtime` (shown when it matches
    `[a-z][a-z0-9._-]{0,31}`, else `unknown`) and `image` (SITE, when it is a string without control characters).
    The ID is the file name's. No other field is read or printed.
  - `server stop`, `server restart`, `server rm` (also `-f`) and `server logs` refuse it, found by name, ID or ID
    prefix: `error[E_SERVER]: api (aaaaaaaaaaaa) is run by the runtime 'worker', which sitefile does not manage; it
    was left as it is`. Its record and log are never rewritten or deleted and its process is never signalled;
    `down` and `bucket rm` do not see it.
  - Its name is taken: `serve -d --name api` and an `up` whose file has a server `api` are refused (`a server
    named 'api' already exists, run by the runtime 'worker', which sitefile does not manage; choose another
    name`), `up` before it starts anything.
  - The servers file and a Compose file cannot name a runtime: every server they start is a `site`.
- `stop` sends `SIGTERM`, waits `--time` seconds (default 5), then `SIGKILL`; stopping an exited server is a no-op.
  `rm` refuses a running server unless `-f`. `restart` stops and starts it again with the same name and bind
  address, serving the same image ID (a directory or archive file is re-read). `logs -f` follows the log until Ctrl-C.

### The site handler

What `serve` answers for a path is a function of the tree, not of a socket, and it is exported as one
(johnhenry/sitefile#339). Use it where `node:http` is not: a service worker or a page serving an image's files
from browser storage, Deno, Bun and edge runtimes (they take a `(Request) => Response`), another HTTP server, or a
test with no socket.

```ts
import { createSiteHandler } from '@johnhenry/sitefile';
// or, where only the handler is wanted (no `node:` module in its graph at all):
// import { createSiteHandler } from '@johnhenry/sitefile/site-handler';

const handler = createSiteHandler(tree, { spa: true, cors: true }); // (request: Request) => Promise<Response>
const response = await handler(new Request('https://site.test/about'));
```

`tree` is a `SiteTree` (`Tree` is one; anything with `get(path)`, `isFile(path)`, `isDirectory(path)` and
`entries()` works: paths are absolute, NFC and case-sensitive, a file is `{ bytes, digest }`, where `digest` is
`sha256:<hex>` of the bytes: the `ETag` is made of it, so it has to change with the content and be plain ASCII, or the
answer is a `500`), or a function
returning one, read per request (what `serve --watch` does with each good rebuild). The handler
(`src/site-handler.ts`, over `src/site-core.ts`) and everything it imports are free of `node:` modules (a test fails
when one appears) and of `Buffer`, so it runs in a browser with no bundler shims.

**What is public.** `@johnhenry/sitefile/site-handler` (and the package's main export) has two functions,
`createSiteHandler(tree, options)` and `createSiteResponder(tree, options)`, and the types of what they take and give:
`SiteHandlerOptions`, `SiteTree`, `SiteFile`, `SiteContent`, `SiteProxy`, `SiteProxyResponse`, `SiteRequest`,
`SiteReply`, `CachePreview`, `RoutingProfile` and `HtmlHandling`. Nothing else: the helpers (byte ranges, rewriting,
gzip members, page texts, host profiles, near misses) and the hooks the Node server needs (`log`, `warn`,
`injectReload`, the access-log `note`) live in `src/site-core.ts`, which is not a package entry point.
`createSiteResponder` takes the request target exactly as received (`{ method, target, headers }`, where `headers` is a
`Headers` object, so `/a/../b` is still a `400`) and returns `{ response, bytes }` (`bytes` is the body length, for a log); `createSiteHandler` takes a `Request`, whose URL the platform has
already normalized.

**The options** (`SiteHandlerOptions`) are the flags' fields, and a safe default is the absence of each:

| Option | Meaning |
| --- | --- |
| `spa`, `spaExclude`, `spaFallback` | `--spa`, `--spa-exclude`, `--spa-fallback` |
| `base`, `hideBase` | `--base`, `--random-route`. The handler normalizes `base` itself (`repo`, `/repo`, `/repo/` and a URL's path are the same) and **throws** when it cannot: it never serves the whole site at `/` for a prefix it did not understand. A function is read per request and checked once at construction; a later value it cannot normalize answers `500`. |
| `rewriteBase` | `--rewrite-base`: normalized like the flag, and **throws** for anything but an http(s) URL with a host. |
| `allowedHosts` | Host names the `Host` header may carry (`localhost`, `*.localhost` and IP addresses always; others by name, `.example.com` for the name and its subdomains, `*` for all). **Unset, the `Host` header is not read at all**: the origin that `rewriteBase` writes into HTML, CSS and XML is the request URL's (scheme included). Set, the header is checked (any other host gets the `403` page the CLI gives) and is then the host written; the scheme is still the URL's. |
| `profile`, `country`, `cors`, `cache`, `compress`, `mime`, `noindex`, `devNotFound`, `serverId`, `lastModified` | `--host-profile` and `--html-handling` (a `RoutingProfile`), `--country`, `--cors`, `--max-age` and friends, `--compress`, `--mime`, `X-Robots-Tag`, near-miss 404 pages, `x-sitefile-server`, `Last-Modified`. The three whose value is sent in a header are checked when the handler is created and **throw** like `base`: an age in `cache` that is not a whole number of seconds (0 or more), a `mime` entry that is not a content type (`type/subtype`, optional parameters, printable ASCII; `mime` is a `Map`), a `serverId` that is not printable ASCII. A `lastModified` that returns something that is not a time sends no `Last-Modified`. An option of the wrong shape **throws** at creation as well, where it used to answer `500` to requests: a `lastModified` that is not a function (a `Date`, a number), an `allowedHosts` or `spaExclude` that is not a list of strings, a `spaFallback` or `country` that is not a string, a `content` without a `read` function, a `proxy` without a `fetch` function (or with `routes` or `allow` of another shape), a `profile` that is not a routing profile (`profile: 'netlify'` is refused: `hostProfile('netlify')` makes one). `null` is the same as leaving an option out. What a hook returns or throws later is its own: a hook that throws is a `500` for that request. |
| `isolate` | `--isolate`. The value is the `Cross-Origin-Embedder-Policy` to send: `'require-corp'` or `'credentialless'` (`--coep credentialless`). `true` is `'require-corp'`, which is what `--isolate` alone means on the command line; `false`, `null` and leaving it out are off. Any other value **throws** when the handler is created (`isolate expects true, false, 'require-corp' or 'credentialless', got 'bogus'`), like `base`: it is never written into the header as it is. |
| `content` | file bytes read on demand, for a zip served in place |
| `proxy` | proxy rules, below. Without it every proxy rule is a `502`. |

- **Streaming.** A file of 256 KiB or more, and any byte range of it, is a `ReadableStream` of 64 KiB views of the
  tree's own bytes: the response never holds a second copy of the file. A bounded response (a rebased or live-reload
  page, gzip on the fly) is built in memory, as before. The tree holds its bytes in memory already; a `content`
  reader that streams from disk is a later step. Under `--throttle` the server sends the stream a slice at a time.
- **Proxying.** The handler decides what is proxied (`proxy.routes`, and `_redirects` rules with status `200` to an
  http(s) URL) and applies a policy to every target before `proxy.fetch` is called, so it holds for every embedder: the
  target must be `https:`, carry no credentials, and not be loopback, link-local, private, shared, multicast,
  reserved or documentation space by its **literal host** (IPv4 in any spelling the URL parser reads, IPv6 including
  mapped and 6to4 forms) or a name that is local by its form (`localhost`, `*.localhost`, `*.local`, `*.internal`, a name
  with no dot). `proxy.allow` (host names, `.example.com` for subdomains) widens it for the hosts it names, and the host
  of each `proxy.routes` target is allowed by being written. **The handler cannot resolve names**: a public-looking
  name can resolve to a private address and an upstream can redirect, so the `fetch` you supply must refuse
  non-public resolved addresses and must not follow redirects. It is called with `redirect: 'manual'`, and a `3xx`
  answer is treated as an upstream error. It gets only `accept`, `accept-language`, `if-none-match`,
  `if-modified-since` and `range` (never `cookie`, `authorization` or `host`), and the upstream's `set-cookie` is not
  passed on. A refusal, a failed fetch, a status that is not 200-599, a `204`, `205` or `304` with a body, and a
  redirect are a `502` whose body is always `502 Bad Gateway: the request could not be proxied`: the error text of
  your `fetch` can contain credentials from a URL and is never echoed. The Node server's own `fetch` enforces the whole
  fetch policy (including DNS), so the handler's is not applied there and its refusals still name the flag to add.
- **What it is not.** It has no listener, no authentication, no IP rules, no connection limit, no throttling, no
  access log, no `103 Early Hints` and no live-reload stream or endpoints: those need a socket or Node, or are a
  policy of the process that hosts the handler. `sitefile serve` (`src/server.ts`, `createSiteServer`) is the adapter that
  adds them around the handler, and applies them first (IP rules, `Host`, authentication, then the handler); wrap the
  handler yourself in any other host (check `Authorization` before calling it).
- **Raw targets.** A `Request` URL has been normalized by the platform (`..` is resolved before the handler sees it),
  so `createSiteHandler` cannot be asked for a path outside the tree, and `%2f`, `%5c` and NUL in a segment are a `400`.

Two ways to host it. **Neither is run by a test**; they are untested sketches of how the pieces fit.

A service worker serving a site from browser storage (untested):

```js
// sw.js, bundled with the handler (`@johnhenry/sitefile/site-handler`)
import { createSiteHandler } from '@johnhenry/sitefile/site-handler';

const files = new Map(); // '/index.html' -> { bytes: Uint8Array, digest: 'sha256:...' }, filled from IndexedDB
const tree = {
  get: (path) => files.get(path),
  isFile: (path) => files.has(path),
  isDirectory: (path) => path === '/' || [...files.keys()].some((p) => p.startsWith(path + '/')),
  entries: () => files.entries(),
};
const handler = createSiteHandler(tree, { spa: true, base: '/preview/' });

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin === self.location.origin && url.pathname.startsWith('/preview/')) event.respondWith(handler(event.request));
});
```

An edge runtime, with an allow-listed upstream (untested):

```js
import { createSiteHandler } from '@johnhenry/sitefile/site-handler';
import tree from './site-tree.js'; // a SiteTree built at deploy time

const handler = createSiteHandler(tree, {
  allowedHosts: ['example.com', '.example.com'], // the Host header is checked, then used by rewriteBase
  rewriteBase: 'https://example.com',
  proxy: {
    allow: ['api.example.com'],
    // The runtime's fetch resolves names itself: use one that refuses private addresses where it can, and never follow redirects.
    fetch: async (target, { method, headers, redirect }) => {
      const r = await fetch(target, { method, headers, redirect });
      return { status: r.status, headers: [...r.headers].map(([k, v]) => [k, [v]]), bytes: new Uint8Array(await r.arrayBuffer()) };
    },
  },
});

export default { fetch: (request) => handler(request) };
```

Rust (`sitefile::server`): `handle_site_request(&tree, &options, method, url, &headers) -> Response` (and `respond_site` with the
rules parsed once) is the same function with no I/O. `handle_request` and `respond` are what the listener runs: `check_request`
(the `Host` allow-list and authentication), then the live-reload endpoints (`/__sitefile/reload` and `reload.js`, which are the
adapter's in both implementations), then `respond_site_operator` (the command-line server's flavour: a failed proxy
request's `502` body names the cause, an upstream redirect and `set-cookie` are passed on, and the `Host` header is the
origin written). `check_options` refuses a `base` or `rewrite_base` that cannot be normalized, an `isolate` that is not `require-corp` or
`credentialless` (the option is an `Option<String>` there, with no boolean form), a `server_id` that is not printable ASCII and a
`mime` entry that is not a content type (`listen` and `serve --respond-stdin` call it; a handler used without it answers `500`
and never sends the value). Its proxy policy is the `FetchPolicy` of
`ServeProxy`, which resolves names (the default allows only public https addresses and no host). `Response::body`
is a `Body`: owned bytes, or `Body::Shared`, a window `start..end` onto the tree's bytes that a whole file and a byte
range both are, so nothing is copied. The conformance runner (`conformance/servers.mjs`) sends every `serve` case's
requests to the handler alone too (`serve --respond-stdin`, a hidden flag) and requires the server's answer, in both
implementations. `--respond-stdin` has no listener, so it is refused (the same usage error in both) with `-d`, `--watch`,
`-p`, `--tls-cert`, `--tls-key`, `--auth` and `--auth-file`, and stdin must be a JSON array of request objects.

Decisions behind this split (johnhenry/sitefile#339), for anyone who wants to change one:

- The `Host` allow-list, basic authentication, IP rules and the live-reload endpoints stay outside the handler: they
  need the connection, a secret store or Node's crypto, or they are the policy of whoever hosts the handler, and a
  wrapper is three lines. Injecting the reload script into HTML stays inside (`injectReload`), because it changes the
  representation that is served (its ETag, no compression).
- A response body is a stream of views for files of 256 KiB or more, not for every file, so small responses stay
  one buffer; the cut-off and the chunk size (64 KiB) are constants in `src/site-core.ts`.
- Proxying is injected (`proxy.fetch`), so the handler never imports the network code; its policy by literal host (https only, no non-public address, an explicit allow-list) is the handler's own, because the handler is a public entry point and an embedder's `fetch` cannot be trusted to have one. The server's `fetch` has the full policy including DNS, and the handler's is then switched off (`operator`).
- `base` and `rewriteBase` are normalized and refused by the handler itself, and the `Host` header is used only with `allowedHosts`: a library default that reflects a header or serves a whole site for a bad prefix is the wrong default, even though the CLI always sets both.
- The Rust handler built for a Wasm target (so non-JS hosts can embed it) is not done: nothing in the split prevents it,
  but the crate's `Tree` and the rest of `server.rs` would need a feature gate first.

### Attachments

`serve` decides what a request gets from the files it serves (`_redirects`, `_headers`, the 404 page) and from
its flags. An **attachment** adds code to that, without a second process (johnhenry/sitefile#374; the design and
its reasons are in docs/design/attachments.md): an import-free WebAssembly module that sees each request's method,
path and headers and answers `pass`, `rewrite`, `respond` or header edits.

```sh
sitefile serve ./dist --attach ./gate.wasm@sha256:5d0c…:keys=k1,k2
sitefile serve ./dist --attach ./locale.wasm --attach ./csp.wasm,phases=response:"default-src 'self'"
```

`--attach <module>[@sha256:<digest>][,<option>=<value>]...[:<config>]`, repeatable. Attachments run in the order
given.

- `<module>` is a `.wasm` file (a path, or a name ending in `.wasm`), relative to the current directory; or a
  bare name, for an attachment the served image suggests (below).
- `@sha256:<digest>` pins the file: any other content is `error[E_INTEGRITY]` and the server does not start.
  Without it the server starts and warns, naming the digest that would pin the file.
- `:<config>` is text handed to the module with every call. sitefile does not read it. It starts at the first `:`
  after the module and its options and runs to the end, colons and commas included, so a module path that has a
  `,` or a `:` in it cannot be written on the command line.
- Options: `phases=request`, `phases=response` or `phases=request+response` (the default: both);
  `headers=sensitive` (the module also sees `authorization`, `cookie` and `proxy-authorization`, which are
  otherwise removed from what it is given); `cookies=set` (it may set `set-cookie`); `memory=<MiB>`,
  `timeout=<ms>`, `max-result=<bytes>` and `max-module=<bytes>` (its limits).
- `--attach-memory <MiB>` and `--attach-timeout <ms>` set the memory and time limits of every attachment that does
  not set its own.

Attachments are not part of an image and never change a build's output.

**Detached servers** (part 3 of johnhenry/sitefile#374). `serve -d` takes `--attach`, `--attach-memory` and
`--attach-timeout` as the foreground does:

```sh
sitefile serve -d --name docs --attach ./gate.wasm@sha256:5d0c…:header=x-key;keys=k1,k2 ./dist
```

- A module path is made absolute against the current directory when the server is created; a bare name stays a
  name and is looked up in the served image when the worker starts.
- The worker loads and checks every attachment before it listens, so a module that is refused is the error of
  `serve -d` (`error[E_SERVER]: error[E_NOT_FOUND]: attachment 'gate': '/srv/gate.wasm' does not exist`), and
  no server is left. Its warnings (no digest) and the `note:` lines for suggestions go to the server's log.
- The server record (`$SITEFILE_HOME/servers/<id>.json`, mode 0600, like the password verifiers of `--auth`)
  keeps each attachment as `{"module", "integrity", "config", "phases", "headers", "cookies", "memory",
  "timeout", "maxResult", "maxModule"}`, each key only when it is not the default, and `attachMemory` and
  `attachTimeout`. The config is kept there because `server restart` and `up` start the worker from the record
  alone. **`servers --json` lists the attachments without `config`**, which may hold keys.
- `server restart` starts the server with the same attachments, and reads the module files again (a pinned
  digest is checked again).
- In a servers file, a server takes `attach:` ([below](#several-servers-up-down-ps)).

**What a module is.** The rules of a WebAssembly build plugin (docs/PLUGINS.md), with other export names so that
neither can be used as the other:

| Export | Signature | Meaning |
| --- | --- | --- |
| `memory` | memory | its linear memory |
| `sitefile_alloc` | `(len: i32) -> i32` | reserve `len` bytes for the request, return a pointer |
| `sitefile_attach` | `(ptr: i32, len: i32) -> i64` | read the request at `ptr..ptr+len`, return `(resultPtr << 32) \| resultLen` |
| `sitefile_attach_api_version` | `() -> i32` | optional; must return `1` |

- **No imports.** A module that imports anything is refused when the server starts (`error[E_ATTACHMENT]`), so an
  attachment cannot read a file, open a socket, read the clock or draw randomness: it computes on what it is given.
- **A fresh instance per call.** Nothing is kept between requests, between the two phases of one request, or
  between attachments.
- **Limits**, lower than a plugin's because a module runs on every request: 64 MiB of linear memory per call, 50 ms
  per call, a result of at most 1 MiB, a module file of at most 4 MiB. The memory limit is per memory, so a module
  may have one memory (the exported `memory`) and at most four tables; one that declares more is refused when the
  server starts (`error[E_ATTACHMENT]: attachment 'gate': an attachment may have one memory; this module has 3`).
- **At most 4 calls of one attachment run at once** in a server. A call that finds them all running waits for one
  to end, up to its time limit, and then fails closed like any other failure
  (`error[E_ATTACHMENT]: attachment 'gate': 4 calls were already running`).
- **Fail closed.** A trap, a call that runs past its time limit, memory or a result over the limit, a result that
  is not UTF-8 JSON, an unknown or wrong field and a module's own `{"error": …}` are all the same thing: the
  request gets the plain `500` page, never the file and never what a later attachment or the site would have
  answered. The reason is logged once per attachment and kind
  (`error[E_ATTACHMENT]: attachment 'gate': timed out after 50 ms`), not once per request.

**The request.** UTF-8 JSON:

```json
{
  "phase": "request",
  "method": "GET",
  "path": "/docs/",
  "rawPath": "/repo/docs/",
  "query": "a=1",
  "headers": [["accept-language", "fr"], ["host", "localhost:8080"]],
  "client": { "address": "127.0.0.1" },
  "config": "keys=k1,k2",
  "random": "6f1c0e5a9b7d4c3e8a2f1b0c9d8e7f60",
  "now": 1767225600
}
```

- `path` is the decoded request path after `--base` is removed, with its trailing slash: what `_redirects` and
  `_headers` match. After an earlier attachment's `rewrite` it is the rewritten path. `rawPath` is the path as it
  was received.
- `headers` are lower-case names sorted by name; a header sent several times is one entry, its values joined with
  `, ` (as the site handler itself reads them). `authorization`, `cookie` and `proxy-authorization` are left out
  unless the attachment is declared `headers=sensitive`.
- `client.address` is the client's address (absent where there is no listener, as in `createSiteHandler`).
- `random` is 32 hex digits, fresh for every call, and `now` is the time in whole seconds: the two things a module
  cannot get itself, for a nonce or an expiry check.
- There is no body: `serve` answers `GET` and `HEAD` only, and a response body is not passed in this version.

In the `response` phase the same object has `"phase": "response"`, `"status"` (the status about to be sent) and
`"responseHeaders"` (the headers about to be sent, in the same form).

**The result.** One JSON object, one of:

```json
{ "pass": true }
{ "pass": true, "set": [["x-frame-options", "DENY"]], "remove": ["x-powered-by"], "before": true }
{ "rewrite": "/fr/index.html" }
{ "respond": { "status": 403, "headers": [["cache-control", "no-store"]], "text": "no\n" } }
{ "error": "config: missing key" }
```

- `pass` carries on. `set` and `remove` edit the response's headers: names are removed first, then each `set`
  pair is added (a name set twice has two values). They apply to whatever response results, over `_headers` and
  the built-in headers. With `"before": true` (request phase only) they are defaults instead: they sit under
  everything the server sets itself, `_headers` included, so those win.
- `rewrite` (request phase only) replaces the path and carries on: the new path is what the next attachment,
  `_redirects`, `_headers` and the file lookup see. It is a path as a request would spell it (percent-encoded,
  starting with `/`, no query) and is checked like one: `..`, an encoded `..` or `/`, a backslash or a control
  character is a failure, so it cannot leave the site. It is not a redirect. `set`, `remove` and `before` may go
  with it.
- `respond` answers at once with a `status` from 200 to 599, optional `headers`, and a `text` or base64 `bytes`
  body (not both; none for 204, 205 and 304). Without a `content-type`, text is `text/plain; charset=utf-8` and
  bytes are `application/octet-stream`. In the request phase, the later attachments, the rules and the file
  lookup do not run; in the response phase it replaces the response, headers and body.
- `error` fails the call, as above; the text is logged.
- Header names are tokens and are lower-cased; values are printable ASCII (so no line break can start another
  header). The server's own headers cannot be set or removed: `connection`, `content-encoding`, `content-length`,
  `content-range`, `keep-alive`, `proxy-connection`, `te`, `trailer`, `transfer-encoding`, `upgrade` and
  `x-sitefile-server`. `set-cookie` needs `cookies=set`. A field the result's kind does not take is a failure.

**Where attachments run.** Each point is a conformance case (`conformance/cases/attach-*`):

1. After the client IP rules (`--allow-ip`, `--deny-ip`), the connection limit, the `Host` check and `--auth`.
   The built-in gates run first, so an attachment can add a lock and never replace or bypass one.
2. After the `--cors` preflight, the method check (`405`) and `--base` (a request outside the base is answered
   before any attachment); before `--proxy` routes, `_redirects`, `_headers` and the file lookup. So a rewrite
   feeds the rules, and no rule can skip an attachment.
3. The request phase runs in the order given, each attachment seeing the previous one's rewrite. A `respond`
   stops it: the attachments after it do not run at all, and the ones before it still get their response phase.
4. The response phase runs in the same order on the final status and headers: after `_headers`, the 404 page
   (it sees status `404`) and every built-in header (`--cors`, `--isolate`, the cache headers), each attachment
   seeing the previous one's edits.
5. The server's own endpoints (live reload, `/__sitefile/…`) are never passed to an attachment, and neither is a
   request the server refuses before routing (`400` for a malformed path, `403`, `405`, `503`).
6. `HEAD` runs the same chain as `GET`; only the body is dropped.

**What an attachment cannot do**, on purpose: reach the network, a file, the clock or randomness beyond `now` and
`random`; keep state; read the tree or serve a file that is not in it; run without being named on the command
line; change a build's output or an image; replace `--auth` or the IP rules. For what needs any of that (single
sign-on, rate limits across processes, shipping logs), put a gateway in front of `serve`
([the gateway pattern](#the-gateway-pattern)).

**What an image may suggest.** An image can carry an attachment and say so, with labels (`build --label`); it
can never make a server run one.

```sh
sitefile build . -t docs:1 \
  --label dev.sitefile.attach.csp.file=/_attach/csp.wasm \
  --label dev.sitefile.attach.csp.digest=sha256:121c… \
  --label "dev.sitefile.attach.csp.about=A Content-Security-Policy for HTML pages"
sitefile serve docs:1
# note: this image suggests the attachment 'csp' (sha256:121c…): A Content-Security-Policy for HTML pages; it runs only with --attach csp
sitefile serve docs:1 --attach "csp:default-src 'self'"
```

- The module is an ordinary file of the image, under `/_attach/` (the recipe copies it there). **Files under
  `/_attach/` are never served**, by any server, whatever is served: a request for one is a `404`, like a request
  for `_redirects`.
- A suggestion is the labels `dev.sitefile.attach.<name>.file` (a path under `/_attach/`) and
  `dev.sitefile.attach.<name>.digest` (the module's `sha256:`), with an optional `.about` line. The name is
  lower-case letters, digits, `_` and `-`. Labels that do not have this shape suggest nothing, and nothing of
  them is printed (an image's labels are not trusted); `about` is printed as printable ASCII, 120 characters at
  most.
- `serve <image>` **never applies a suggestion.** It says so once per suggestion, as a `note:` on standard
  error, unless that attachment was named.
- `--attach <name>` (no path, no `.wasm`) applies the suggestion of that name in the served image, with the same
  options and config as a file. The file must then have the digest its label says, or the server does not start
  (`error[E_INTEGRITY]: attachment 'csp': integrity mismatch: the image's label says sha256:…, its file
  /_attach/csp.wasm is sha256:…`); `--attach csp@sha256:…` pins it to a digest of the operator's own as well.
  The module gets the same checks as a file (no imports, the ABI's exports, the size limit).
- Only an image in the local store suggests. A directory, an archive file or a bucket never does, whatever it
  holds under `/_attach/` (`--attach <name>` there is `E_NOT_FOUND` and says to write the file's path), and
  there is no flag that applies every suggestion at once.

`examples/attachments/` has two attachments with their sources (an access gate keyed on a header, and a
Content-Security-Policy for HTML responses only) and a Sitefile whose image suggests one of them.

From a program: `createSiteHandler(tree, { attachments })` takes the chain that `createAttachmentChain` builds
from declarations and a runner (`@johnhenry/sitefile/site-handler` exports both, with no `node:` import); the Rust
crate has `sitefile::attach` and `SiteServerOptions::attachments` (docs/RUST.md, "Embedding the crate").

### The gateway pattern

An attachment computes on one request. What needs more than that belongs in front of `serve`, in a reverse proxy:
signing people in against an identity provider, sessions, rate limits that hold across requests and processes,
certificates for many names, shipping logs. `serve` stays the thing that knows the site's own rules (clean URLs,
`_redirects`, `_headers`, the 404 page, `--base`), so those are written once.

```sh
sitefile serve -d --name docs -p 127.0.0.1:8080 --allowed-host docs.example.com docs:1
```

- **Bind loopback** (`-p 127.0.0.1:<port>`; it is the default host), so that the gateway is the only way in. If
  the gateway runs on another machine, bind an address only it reaches and add `--allow-ip <its address>`.
- **Name the public host** with `--allowed-host`. A gateway that passes the `Host` header on sends the public
  name, and `serve` refuses a name it was not told (`403`; this is its DNS-rebinding guard, and `localhost` and
  IP addresses are always allowed).
- **`serve` reads no `X-Forwarded-*` or `Forwarded` header.** Behind a gateway the client address it sees is the
  gateway's: that is what `--log-ip` logs, what `--allow-ip` and `--deny-ip` match, and what an attachment is
  given. Nothing a client writes into such a header changes what `serve` does. Rules per client belong in the
  gateway, which knows the client.
- **`--base /docs/`** when the gateway serves the site under a path and passes the path on unchanged.
- Attachments still run, after the gateway: a gateway cannot see `serve`'s rules, and an attachment cannot see
  the gateway's sessions. Use each for what it sees.

Caddy passes the `Host` header on by default, so this is a whole gateway with TLS:

```
docs.example.com {
	reverse_proxy 127.0.0.1:8080
}
```

and with sign-in delegated to an authentication service (`forward_auth`; the service and its path are yours):

```
docs.example.com {
	forward_auth 127.0.0.1:9091 {
		uri /api/verify
	}
	reverse_proxy 127.0.0.1:8080
}
```

nginx sends the upstream's own address as `Host` unless told otherwise, so pass the public one; a rate limit per
client is two lines there:

```
limit_req_zone $binary_remote_addr zone=docs:10m rate=10r/s;

server {
    server_name docs.example.com;
    location / {
        limit_req zone=docs burst=20;
        proxy_set_header Host $host;
        proxy_pass http://127.0.0.1:8080;
    }
}
```

These are sketches of the shape, not hardened configurations: TLS, timeouts and the authentication service are
the gateway's own subjects, in its own documentation.

### Several servers: `up`, `down`, `ps`

```
sitefile up   [-f file] [--env-file path] [--allow-outside] [--profile name] [--strict] [--export compose] [--time secs] [name…]
sitefile down [-f file] [--env-file path] [--time secs] [name…]
sitefile ps   [-f file] [--env-file path] [--allow-outside] [--json] [name…]
```

A **servers file** describes several detached servers, like a Compose file. Without `-f`, the first of
`sitefile.servers.yaml`, `sitefile.servers.yml` and `sitefile.servers.json` in the current directory is used,
and when there is none, the first of `compose.yaml`, `compose.yml`, `docker-compose.yaml` and
`docker-compose.yml` ([a Compose file](#a-compose-file)). Which of the two a file is comes from its content
(a `services` key and no `servers` key is a Compose file), not from its name.

A file that cannot be read has no content to say which it is, so the message goes by the name:
`sitefile.servers.*` is a servers file, `compose.*` and `docker-compose.*` are a Compose file, and any other name is
"servers or Compose file". A file that does not exist is `error[E_NOT_FOUND]: cannot read Compose file
'compose.yaml'`. One that exists and cannot be read is `E_UNSUPPORTED_FILE` with the reason: `cannot read Compose
file 'compose.yaml': permission denied`, or `: it is a directory, not a file`. That holds for `up`, `ps` and `down`,
with and without `-f`: without `-f`, a name that exists is the file even when it cannot be read, and a later name is
never used in its place (`no servers file: … not found` means that none of the names exists). An included or extended
file follows the same rule (`compose.yaml: include 'part.yaml' cannot be read: permission denied`).

```yaml
servers:
  docs:                       # the server's name (as serve -d --name)
    source: ./docs/dist       # what serve takes: a directory or archive file, or an image
    publish: 8081             # [host:]port, as serve -p (default: 127.0.0.1 and a free port)
  app:
    source: ./app/dist
    spa: true                 # as serve --spa (default false)
  theme:
    source: theme:1           # an image from the local store
  files:
    source: bucket:docs       # a bucket of the store (see Buckets), followed as it changes
  api:
    source: ./api/dist
    attach:                   # as serve --attach, in order (see Attachments)
      - file: ./attach/gate.wasm          # relative to this file; a bare name: one the image suggests
        integrity: sha256:5d0c…
        config: "header=x-key;keys=k1,k2"
        phases: [request]
      - ./attach/csp.wasm,phases=response # or an --attach value
```

- `servers` is the only top-level key; each server takes `source` (required), `publish` (a string, or a port
  number), `spa` and `attach`.
- `attach` is a list of attachments in the order they run ([Attachments](#attachments)). An entry is an
  `--attach` value, or a mapping with `file` (required), `integrity` (`sha256:` and 64 hex digits), `config` (a
  string) and `phases` (a list of `request` and `response`). A mapping can name any path, including one with a
  `,` or a `:`. Module paths are relative to the servers file's directory. A server is up to date only when its
  attachments are the same, config included; any change replaces it. `up --export compose` refuses a server
  with attachments (`--export compose: server 'api' has attachments, which a Compose file cannot carry`): a
  Compose file has no place for them. A Compose file cannot ask for attachments either. Unknown keys, bad names and bad values are `E_DATA` naming the file and server. Names
  follow `serve --name` (letters, digits, `_`, `.`, `-`), and a name of digits only is refused.
- A `source` written as a path (starting with `./`, `../`, `/` or `~`, or ending in `/`) is relative to the
  servers file's directory, not the current one. `bucket:<name>[/prefix]` is a [bucket](#buckets). A bare name is an image reference or ID, else an archive file
  of that name next to the servers file (`site.zip`).
- `up` resolves every entry first, so a typo or a missing directory starts nothing, then starts the servers in
  file order as `serve -d` would, recorded with the servers file's real path (`"project"` in the server record).
  It is idempotent:
  - a server that is running with the same source (the same image ID, or the same real path), `publish`,
    `spa` and `attach` is left alone: `docs (<id>) is up to date at <url>`;
  - an exited one is restarted with the same ID (`Restarted …`);
  - one whose entry changed is stopped and replaced (`Recreated …`);
  - a new one is started (`Started …`).

  A server with the same name that the file did not start (`serve -d --name docs`, or another servers file)
  is refused (`E_SERVER`) before anything starts. A server the file started but no longer lists gets a
  warning and keeps running until `down`. If one server fails to start, the others still start, and `up`
  exits 1.
- `down` stops (SIGTERM, then SIGKILL after `--time` seconds) and removes every server the file started,
  also ones it no longer lists, and prints `Removed <name> (<id>)` for each. Other servers are not touched.
- `ps` lists the file's servers in file order (`NAME SITE URL STATUS ID`): `running`, `exited`, or `not
  created`. For a server that was never started, SITE is the `source` as written. Servers the file started
  but no longer lists come after the others, with `(not in the file)` added to their status. `--json` gives
  `[{"name", "site", "url", "status", "id", "runtime", "listed"}]` (`runtime` is `"site"`, or `null` like `id`
  for a row with no record).
- **Names on the command line** (johnhenry/sitefile#359) limit a command to those entries: `up docs app` starts
  only them (in file order), `down docs` stops and removes only that server, `ps docs` lists only that row. A
  name that is not in the file is `E_NOT_FOUND` and nothing is touched:
  `error[E_NOT_FOUND]: sitefile.servers.yaml: no such server: web (servers: docs, app)`. `down` and `ps` also
  take the name of a server the file started and no longer lists. For a Compose file see below (`up` adds what
  a service depends on).
- The file is YAML as the rest of sitefile reads it ([docs/LANGUAGE.md](LANGUAGE.md), "Data files"), so anchors,
  aliases and `<<` merge keys work inside `servers`. Its values are taken as written: there is no `${VAR}`
  interpolation in a servers file (a Compose file has it).
- Not yet: watch-mode servers (`serve -d --watch` watches a directory or builds a context, but a servers file cannot ask for it), and parked folders
  (`<name>.localhost` for every subfolder, which needs host-name routing). See johnhenry/sitefile#223.

#### A Compose file

`up`, `down` and `ps` also read a Compose file: the subset of Compose that means something for a site
(johnhenry/sitefile#344). One file can describe a project that has both sites and containers; sitefile brings
up the sites and says which services it left.

```yaml
services:
  docs:
    image: docs:1                         # a site image from the local store
    ports: ["8081:80"]                    # the server's port: 127.0.0.1:8081
    labels:
      dev.sitefile.serve.spa: "true"      # as serve --spa
  app:
    build: ./app                          # a context with a Sitefile: built, served, rebuilt on change
    depends_on: [docs]                    # started after docs
  notes:
    image: nginx:alpine                   # what a container engine would run; sitefile serves the folder
    volumes: ["./notes:/usr/share/nginx/html:ro"]
    ports: ["8082:80"]
    labels:
      dev.sitefile.site: "true"
  db:
    image: postgres:16                    # not a site: left for a container engine
```

```
$ sitefile up -f compose.yaml
Started docs (3f2a…) serving docs:1 at http://127.0.0.1:8081/
Started app (9c41…) serving /work/app at http://127.0.0.1:52144/
Started notes (b07e…) serving /work/notes at http://127.0.0.1:52145/
Left for a container engine: db (image postgres:16)
```

To try it: `docs:1` has to be in the local store first (`sitefile build ./docs -t docs:1`, with a recipe in
`./docs`; without the image, `docs` has no label and is left for a container engine like `db`), `./app` holds a
recipe and `./notes` is a folder of files. `sitefile ps -f compose.yaml` shows what
`up` would do without starting anything, and `sitefile down -f compose.yaml` stops the three servers.
`docker compose -f compose.yaml config` accepts the same file.

`examples/compose/` is a small project of this shape that runs as it is (`cd examples/compose && sitefile up`): a
build context, a folder and a database service, checked by `npm run examples`.

| Compose | Meaning here |
| --- | --- |
| `services.<name>` | the server's name (as `serve -d --name`; the same rules as in a servers file) |
| `image` | the image to serve, from the local store. `up` does not pull: `sitefile pull` it first |
| `build` | a context with a recipe, as a path or `{ context, dockerfile, target, args }` (`dockerfile` is the recipe file, relative to the context; `args` are build args, a mapping or a list of `NAME=value`, a bare `NAME` or a null value taken from the environment). The server is the one `serve -d --watch <context>` starts: built in memory, rebuilt when the context changes, with live reload. Nothing is stored or tagged, and an `image` written beside `build` is not used as a tag |
| `ports` | one entry, `[host:][published:]target` or `{ published, host_ip }`. The server listens on `published` on `host`, by default `127.0.0.1` (Compose's default is every interface; write `0.0.0.0:8081:80` for that). A target alone (`"80"`, `80`) or an empty published port means a free port. The target port means nothing for a site. Ranges, `/udp` and more than one entry are `E_DATA` |
| `volumes` | one bind mount of a folder (or archive file), `./folder:/path[:ro]` or `{ type: bind, source: ./folder, target }`: the folder is what is served, relative to the Compose file, and the path inside the container means nothing. Named and anonymous volumes and more than one entry are `E_DATA` on a site |
| `labels` | a mapping or a list of `name=value`. `dev.sitefile.site`, and the serve options below; other labels are not read (a host application can read them from the same file); another name under `dev.sitefile.` is `E_DATA` |
| `profiles` | a service with profiles is started only when one is active: `up --profile <name>` (repeatable; `*` for all) or `COMPOSE_PROFILES=a,b` |
| `depends_on` | a list or a mapping of services of the file (anything else is `E_DATA`, and so is a cycle): a site starts after the sites it depends on, directly or through services that are not sites, and is not started when one of the sites it names failed to start. A dependency that is not a site, or not selected, is not started |

The source of a site is its folder under `volumes` when it has one, else its `build`, else its `image`.

**A folder service** is written with a stock static-server image beside the bind mount and the
`dev.sitefile.site` label, as `notes` is above (johnhenry/sitefile#358). Compose requires every service to have
an `image` or a `build`, so this is what makes one file work for both tools: `docker compose` runs
`nginx:alpine` with the folder mounted read-only at its web root (`/usr/share/nginx/html`, container port 80),
and `sitefile up` sees the label and the bind mount, serves the folder itself, and ignores the image: it is
never looked up, pulled or run, and `ps` shows the folder as the site (`./notes` before the server exists, its
real path after). The label is needed because `nginx:alpine` is not a site image. The two servers are not the
same server: the stock image does not read `_redirects` or `_headers`, has no `--spa` fallback, and cannot
serve an archive file, all of which sitefile does. When the folder holds a recipe, `build: ./notes` is the other
form that is valid for both, with no image to name: sitefile builds and serves the recipe's output (a container
engine would need a `Dockerfile` there to build anything).

A folder with no `image` and no `build` (`volumes: ["./notes:/site:ro"]` alone) is still a site and is served
as before. `docker compose` refuses the whole file for it (`service "notes" has neither an image nor a build
context specified`), so `up` says so once on standard error, after everything resolved, and carries on:

```
note: compose.yaml: docker compose would reject this file: no image or build for notes (add "image: nginx:alpine" beside the folder; sitefile serves the folder and never pulls the image)
```

Labels, with the prefix of the image annotations (`dev.sitefile.*`):

| Label | Values | As |
| --- | --- | --- |
| `dev.sitefile.site` | `true`, `false` | whether the service is a site (below) |
| `dev.sitefile.serve.spa` | `true`, `false` | `serve --spa` |
| `dev.sitefile.serve.isolate` | `true` or `require-corp`, `credentialless`, `false` | `serve --isolate [--coep …]` |
| `dev.sitefile.serve.reload` | `true` or `morph`, `full`, `false` | `serve --reload […]` |

- **Which services are sites.** The `dev.sitefile.site` label decides when it is there. Without it, a service
  is a site when its `image` is a site image of the local store (its manifest has the site layer the
  `dev.sitefile.*` annotations describe; nothing is pulled to find out), when its `build` context holds a
  recipe (and `build.dockerfile` names no other file), or when it has neither `image` nor `build` and lists a
  volume. So an image that is not in the store yet needs the label to count, and `image: nginx:alpine` with a
  folder mounted needs it too.
- **Everything else is left for a container engine.** `up` prints one line after the servers,
  `Left for a container engine: db (image postgres:16), worker (build ./worker)`, and exits 0; a file with no
  site at all prints only that line. Such a service is read no further than its name, labels, profiles and
  dependencies, so its ports and volumes can be anything. `up --strict` makes it an error before anything
  starts: `error[E_DATA]: compose.yaml: --strict: not a site: db (image postgres:16)`. `ps` lists these
  services too, with the status `left for a container engine`. `--strict` covers only this: keys that are
  not read (next point) stay a warning under it.
- **Keys that are not read are reported once, by name**, on standard error by `up` and `ps`:
  `warning: compose.yaml: ignored (no meaning for a site): restart, environment, build.cache_from`. That covers
  the keys of site services and unknown top-level keys. `name`, `version`, the top-level `volumes`,
  `networks`, `configs` and `secrets`, and `x-` extension fields are not reported, and neither is any key of
  a service that is not a site. The warnings go to standard error; the `Left for a container engine` line goes
  to standard output.
- Errors are `E_DATA` naming the file and the service, and nothing starts. Idempotence, `down`, `ps` and the
  project are as for a servers file; a changed label, port or build argument replaces the server. Profiles
  select for `up` only: `ps` lists every service and `down` removes every server the file started, whatever
  its profile. Labels are not copied into the server record or `ps --json`: a host application reads them
  from the Compose file.
- `sitefile up --export compose [-f sitefile.servers.yaml]` prints the servers file as a Compose file and
  starts nothing. It takes a servers file only: a file that is already a Compose file is a usage error
  (`--export compose: 'compose.yaml' is already a Compose file`). A path becomes a folder service as above: `image: "nginx:alpine"` and the folder under
  `volumes`, mounted read-only at `/usr/share/nginx/html`; anything else becomes an `image`. `publish` becomes
  one `ports` entry (for a folder its target is 80, the stock image's port; a free port is written `host::80`);
  every service carries `dev.sitefile.site: "true"`, and `spa` its label. Paths stay relative, so save the output
  next to the servers file. `up` reads the result back as the same servers, and `docker compose config` accepts
  it. A `source: bucket:<name>` is written as an `image`, which a Compose file does not serve (below).
- Not read: `env_file` (it sets a container's environment and means nothing for a site), and YAML tags
  (`!!str`, `!custom`: `E_DATA` naming the line). A bucket as a volume source is left for a follow-up.

**`include` and `extends`** (johnhenry/sitefile#359) are followed, for the keys sitefile reads:

```yaml
include:
  - ./docs/compose.yaml                   # its services join this file's
  - path: parts/api.yaml
    project_directory: ./api              # what its relative paths are resolved against (default: its folder)
    env_file: ./api/dev.env               # its variables (default: .env in its project directory)
services:
  base:
    image: nginx:alpine
    labels:
      dev.sitefile.site: "true"
    profiles: [never]
  app:
    extends: base                         # or { service: base, file: ./common.yaml }
    volumes: ["./app:/usr/share/nginx/html:ro"]
    profiles: [app]
```

- **`include`** is a list of paths, or of mappings with `path` and optionally `project_directory` and `env_file`
  (a path or a list). An included file is read as a Compose file of its own: its relative paths (`build`,
  `volumes`, its own `include` and `extends.file`) are resolved against its project directory, by default the
  folder it is in; its values are interpolated with the environment, then the including file's variables, then
  its own env file (`.env` in its project directory unless `env_file` names others). Its services come before
  the including file's, in include order, and `depends_on` may name services across files. A service name
  defined twice is `E_DATA`. Several files in one `path` (an override in Compose) are not supported, and
  neither are remote includes (Git or OCI references): `include` takes local paths. A key in an entry other
  than `path`, `project_directory` and `env_file` is `E_DATA`, so a typo is not silent.
- **`extends`** is a service name of the same file, or `{ service, file }`. The service gets the keys of the
  one it extends, then its own: mappings merge key by key (`labels`, `build` and its `args`; a `labels` list of
  `name=value` counts as a mapping), sequences append (`ports`, `profiles`, `depends_on` lists, …; an entry
  equal to one that is already there is not repeated, and a `volumes` entry replaces the base's entry with the
  same container path), and anything else is replaced. A base may extend another service. The relative paths
  of a base from a file in another folder (`build`, `volumes`) are made absolute, so they keep meaning what
  they meant there. Remember that a site has one `ports` entry and one folder: a service that extends a base
  with `ports` and writes its own gets two, which is `E_DATA` (give the base none, or the same one). A
  `depends_on` list and a `depends_on` mapping do not merge: the extending service's value replaces the
  base's. `extends` reaches the services the named file defines itself (or those of the same file), not the
  ones that file gets through its own `include`. A key in `extends` other than `service` and `file` is
  `E_DATA`.
- **Paths stay inside the project directory**, the folder of the Compose file given to the command: an included
  file, its `project_directory` and `env_file`, and an `extends.file`, also after symbolic links are followed.
  Anything else is refused before it is read:
  `error[E_PATH_ESCAPE]: compose.yaml: include '../shared/compose.yaml' is outside the project directory (pass --allow-outside to allow it)`.
  `--allow-outside` (`up`, `ps`) lifts that.
- Includes nest at most 16 files deep (`include is nested deeper than 16 files`). A file that includes itself,
  directly or through others, is `include '…' forms a cycle`, and so is a chain of `extends`
  (`extends forms a cycle: a -> b -> a`). A file that cannot be read is
  `error[E_NOT_FOUND]: compose.yaml: include './parts/nope.yaml' cannot be read`.
- In messages, an included file is named as it was written in `include`.
- `down` reads the names of the Compose file's own services and checks nothing in it: it follows no `include`
  and no `extends`, and removes every server the file started, the ones from included files as well. So a
  file whose parts are gone, or that `up` would refuse, can still be used to stop what it started.

**Anchors, aliases and merge keys** (johnhenry/sitefile#359) are read, so a file can share settings through an
`x-` block as Compose files usually do:

```yaml
x-site: &site
  image: nginx:alpine
  labels:
    dev.sitefile.site: "true"
services:
  docs:
    <<: *site                             # the keys of x-site, unless written here
    volumes: ["./docs:/usr/share/nginx/html:ro"]
    ports: ["${PORT:-8080}:80"]
  notes:
    <<: *site
    volumes: ["./notes:/usr/share/nginx/html:ro"]
```

`&name` names a value, `*name` is a copy of it, and `<<: *name` (or `<<: [*a, *b]`) adds the keys of one or more
mappings to the mapping it is in. A key written in the mapping wins, and merging is shallow: a `labels` written
in the service replaces the merged `labels`, it is not combined with it (merge inside it with another `<<`). An
alias must come after its anchor. The values that the aliases of one file stand for are limited to 100,000
nodes in total and 64 levels, so an "alias bomb" is an error and not an expansion:
`error[E_DATA]: compose.yaml:6:31: aliases expand to more than 100000 nodes`. Anchors are part of the YAML
reader, so they work the same in a servers file, in `sitefile.bake.yaml`, in frontmatter and in a recipe's
`IMPORT … AS yaml` data.

**Variables** (johnhenry/sitefile#359). The string values of a Compose file are interpolated as Compose does
it, before anything is made of them (keys are not, and neither is a servers file):

| Written | Value |
| --- | --- |
| `$VAR`, `${VAR}` | the variable; when it is not set, an empty string and a warning |
| `${VAR:-default}` | `default` when the variable is not set or is empty |
| `${VAR-default}` | `default` when the variable is not set |
| `${VAR:?message}` | `E_DATA` with `message` when the variable is not set or is empty |
| `${VAR?message}` | `E_DATA` with `message` when the variable is not set |
| `${VAR:+other}` | `other` when the variable is set and not empty, else an empty string |
| `${VAR+other}` | `other` when the variable is set, else an empty string |
| `$$` | a literal `$` |

- A name is letters, digits and `_`, not starting with a digit. `default` and `other` may hold variables
  themselves (`${A:-${B:-c}}`) and are read only when they are used. Any other `$` is an error, as in Compose:
  `error[E_DATA]: compose.yaml: services.docs.labels.com.example.price: invalid interpolation in '5$' (write $$ for a literal $)`.
  Errors name the value by its path (`services.docs.ports[0]`).
- **Where variables come from**: the environment first, then `.env` in the Compose file's directory.
  `--env-file <path>` (repeatable; a later file wins; relative to the current directory) names other files, and
  `.env` is then not read. A named file that cannot be read is `E_NOT_FOUND` (with the Rust binary; Node
  stops the TypeScript CLI first, see [RUST.md](RUST.md#known-differences)). With a servers file, `--env-file`
  is a usage error, as `--profile` is: `--env-file needs a Compose file; 'sitefile.servers.yaml' is a servers file`.
- **An env file** holds `NAME=value` lines, blank lines and `#` comments, with an optional `export ` before the
  name. A value is unquoted (trimmed; ` #` begins a comment), `'single-quoted'` (taken as written) or
  `"double-quoted"` (escapes `\n`, `\r`, `\t`, `\"`, `\\`, `\$`). Unquoted and double-quoted values are
  interpolated themselves, from the environment and then from the lines above. A name alone (`NAME`) adds
  nothing: the variable comes from the environment. A value does not continue on the next line. Errors are
  `E_DATA` naming the file and line (`.env:3: expected NAME=value`).
- **A variable that is not set and has no default** is an empty string, and `up` and `ps` say so once for each
  variable on standard error: `warning: compose.yaml: the variable TAG is not set: an empty string is used`.
- The whole file is interpolated, also the services that are not sites, as Compose does: a `${VAR:?…}` in a
  database service stops `sitefile up` as it stops `docker compose up`.
- `COMPOSE_PROFILES` is read from the environment and, when it is not there, from the env file.
- `down` reads a Compose file for its names only (a name is a key, which is never interpolated), so it looks
  up no variable and a missing one cannot keep it from stopping servers. It accepts `--env-file` so that the
  same options can be passed to `up` and `down`, and does not read it.
- `build.args` with a bare `NAME` still takes the value from the environment only, not from the env file.

**Service names on the command line** (johnhenry/sitefile#359). `sitefile up docs` starts `docs` and the
services it depends on (`depends_on`, directly or through other services, sites or not), in dependency order,
and leaves every other server as it is. A service that is named is started whatever its profile; one that is
only depended on is started when its profile is active. Naming a service that is not a site starts nothing for
it and says so in the usual line (`Left for a container engine: db (image postgres:16)`), which lists only the
services that were asked for; `--strict` looks at those only, too. `sitefile down docs` stops and removes that
server alone (not what depends on it), and `sitefile ps docs db` lists those rows. A name that is not a service
of the file is `E_NOT_FOUND` listing the services:
`error[E_NOT_FOUND]: compose.yaml: no such service: web (services: docs, app, db)`.
