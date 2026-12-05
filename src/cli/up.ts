import { promises as fs } from 'node:fs';
import path from 'node:path';
import { SitefileError } from '../errors.js';
import { formatUrl } from '../server.js';
import { collectBuildArgs } from '../build-args.js';
import { COMPOSE_FOLDER_IMAGE, composeBuildContext, composeBuildNamesFile, composeClosure, composeDescribe, composeFolderOnly, composeFromServers, composeHasVolumes, composeOrder, composeSite, profileSelected, type ComposeFile, type ComposeService, type ComposeSite } from '../compose-file.js';
import { siteLayerIndices } from '../oci.js';
import { attachRecord, attachResolved } from '../attachments.js';
import { findRecipeName, isFileSync, resolveRecipe } from '../recipe.js';
import { isRunning, nameTaken, ServerRegistry, type ServerState, type WatchBuild } from '../servers.js';
import { findServersFile, loadProjectFile, type ProjectFile } from '../servers-file.js';
import { Store } from '../store.js';
import { str, strs, table, usage, type Command } from './common.js';
import { archiveSource, graceOf, isFile, parsePublish, resolveSource, restartDetached, serveDetached, stopServer, type DetachedServe } from './servers.js';

/** `^(\.\.?|~.*|\.\.?\/.*|\/.*|.*\/)$`, as serve: an argument that names a path. */
const PATH_LIKE = /^(\.\.?|~.*|\.\.?\/.*|\/.*|.*\/)$/;

/**
 * A servers-file source: a path (`./dist`, `../site.zip`, `/abs`) relative to the file's directory; otherwise
 * an image reference or ID, else an archive file by that name next to the file.
 */
async function fileSource(store: Store, dir: string, src: string): Promise<Pick<DetachedServe, 'label' | 'source'>> {
  if (src.startsWith('bucket:')) return resolveSource(store, src);
  if (PATH_LIKE.test(src)) return resolveSource(store, path.resolve(dir, src));
  try {
    return { label: src, source: { kind: 'image', imageId: await store.resolve(src) } };
  } catch (e) {
    const file = path.resolve(dir, src);
    if (e instanceof SitefileError && e.code === 'E_NOT_FOUND' && (await isFile(file))) return archiveSource(file);
    throw e;
  }
}

const sameSource = (a: ServerState['source'], b: ServerState['source']): boolean => JSON.stringify(a) === JSON.stringify(b);
const warn = (m: string): void => void process.stderr.write(`warning: ${m}\n`);

/** What `up` starts for one entry, before its name, address and project are added. */
type Serve = Omit<DetachedServe, 'name' | 'bind' | 'project'>;

/** One entry that is a site: a server of a servers file, or a site service of a Compose file. */
interface Site {
  readonly name: string;
  /** The SITE column of `ps` before the server exists: the source as written. */
  readonly shown: string;
  readonly publish: string | undefined;
  /** Compose `profiles` (none: always selected) and `depends_on`. */
  readonly profiles: readonly string[];
  readonly dependsOn: readonly string[];
  resolve(): Promise<Serve>;
}

/** A servers file or a Compose file, as up, down and ps use it. */
interface Plan {
  readonly label: string;
  /** `server` (a servers file) or `service` (a Compose file), for messages. */
  readonly what: 'server' | 'service';
  readonly compose: ComposeFile | undefined;
  /** Every entry in file order: a site, or a Compose service that is not one. */
  readonly rows: ReadonlyArray<{ readonly name: string; readonly shown: string; readonly site: boolean }>;
  readonly sites: readonly Site[];
  /** Compose services left for a container engine, as `db (image postgres:16)`. */
  readonly skipped: ReadonlyArray<{ readonly name: string; readonly shown: string }>;
  /** Compose keys that are not read, each once, in file order. */
  readonly ignored: readonly string[];
  /** Compose site services that serve a folder and name no image or build, which a container engine refuses. */
  readonly folderOnly: readonly string[];
}

/**
 * The servers file or Compose file and its real path (the `project` its servers are recorded with).
 * `interpolate` false: a Compose file's values are taken as written (`down` reads only names, which are
 * never interpolated, so a variable that is missing cannot keep it from stopping servers).
 */
async function open(v: Record<string, unknown>, interpolate = true): Promise<{ file: ProjectFile; project: string }> {
  const name = await findServersFile(str(v.file as string | undefined));
  const envFiles = strs(v['env-file'] as string | string[] | undefined);
  const file = await loadProjectFile(name, { envFiles, interpolate, allowOutside: v['allow-outside'] === true });
  if (file.kind === 'servers' && envFiles.length > 0) usage(`--env-file needs a Compose file; '${file.file.label}' is a servers file`);
  // One line for each variable that is not set and has no default, before anything is made of the values.
  if (file.kind === 'compose') for (const unset of file.file.unset) warn(`${file.file.label}: the variable ${unset} is not set: an empty string is used`);
  const project = await fs.realpath(name).catch((e: unknown) => {
    throw new SitefileError('E_NOT_FOUND', `cannot read ${file.kind === 'compose' ? 'Compose' : 'servers'} file '${name}'`, undefined, { cause: e });
  });
  return { file, project };
}

/**
 * The names given on the command line, checked: one that is neither in the file nor (for `down` and `ps`) a
 * server the file started is `E_NOT_FOUND` listing the known ones.
 */
function namesGiven(pos: readonly string[], label: string, what: string, known: readonly string[]): string[] {
  const unknown = pos.filter((n) => !known.includes(n));
  if (unknown.length > 0) throw new SitefileError('E_NOT_FOUND', `${label}: no such ${what}: ${unknown.join(', ')} (${what}s: ${known.join(', ')})`);
  return [...new Set(pos)];
}

/** Every name of the file, in file order. */
const namesOf = (f: ProjectFile): string[] => (f.kind === 'servers' ? f.file.servers.map((s) => s.name) : f.file.services.map((s) => s.name));

/** Whether an image reference names a site image of the local store (its manifest has a site layer). */
async function isSiteImage(store: Store, ref: string): Promise<boolean> {
  try {
    const d = await store.details(await store.resolve(ref));
    return siteLayerIndices(d.manifest, d.config).length > 0;
  } catch (e) {
    if (e instanceof SitefileError) return false;
    throw e;
  }
}

/**
 * Whether a Compose service is a site. The `dev.sitefile.site` label decides when it is there. Without it:
 * a `build` is a site when its context holds a recipe (and `build.dockerfile` names no other file), an
 * `image` when it is a site image of the local store (nothing is pulled to find out), and a service with
 * neither when it lists a volume.
 */
async function isSite(store: Store, s: ComposeService): Promise<boolean> {
  if (s.site !== undefined) return s.site;
  if (s.raw['build'] !== undefined && s.raw['build'] !== null) {
    const context = composeBuildContext(s);
    return context !== undefined && !composeBuildNamesFile(s) && findRecipeName(path.resolve(s.dir, context)) !== undefined;
  }
  if (s.image !== undefined) return isSiteImage(store, s.image);
  return composeHasVolumes(s);
}

/** What a site service serves: its folder, else its build (built in memory, rebuilt on change), else its image. */
async function composeServe(store: Store, site: ComposeSite): Promise<Serve> {
  const options = { spa: site.spa, ...(site.isolate ? { isolate: site.isolate } : {}), ...(site.reload ? { reload: site.reload } : {}) };
  if (site.folder !== undefined) return { ...(await resolveSource(store, path.resolve(site.dir, site.folder))), ...options };
  if (site.build) {
    const b = site.build;
    const dir = path.resolve(site.dir, b.context);
    if (!(await fs.stat(dir).then((st) => st.isDirectory(), () => false))) throw new SitefileError('E_NOT_FOUND', `build context '${b.context}' is not a directory`);
    const sitefile = b.recipe !== undefined ? path.resolve(dir, b.recipe) : undefined;
    if (sitefile === undefined) resolveRecipe(dir);
    else if (!isFileSync(sitefile)) throw new SitefileError('E_NOT_FOUND', `build.dockerfile '${b.recipe}' is not a file of the context`);
    try {
      await collectBuildArgs([], b.args);
    } catch (e) {
      if (e instanceof SitefileError) throw new SitefileError('E_DATA', `build.args: ${e.detail}`);
      throw e;
    }
    const build: WatchBuild = {
      ...(sitefile !== undefined ? { sitefile } : {}),
      ...(b.target !== undefined ? { target: b.target } : {}),
      ...(b.args.length > 0 ? { buildArgs: b.args.map((kv) => (kv.includes('=') ? kv : `${kv}=${process.env[kv] ?? ''}`)) } : {}),
    };
    return { label: dir, source: { kind: 'dir', path: await fs.realpath(dir) }, watch: true, build, ...options };
  }
  const image = site.image as string;
  try {
    return { label: image, source: { kind: 'image', imageId: await store.resolve(image) }, ...options };
  } catch (e) {
    if (e instanceof SitefileError && e.code === 'E_NOT_FOUND') throw new SitefileError('E_NOT_FOUND', `${e.detail}; "sitefile up" does not pull (run "sitefile pull ${image}")`);
    throw e;
  }
}

/** Read the file as a plan: for a Compose file, decide which services are sites and read those strictly. */
async function planOf(store: Store, f: ProjectFile): Promise<Plan> {
  if (f.kind === 'servers') {
    const file = f.file;
    const sites = file.servers.map((s): Site => ({ name: s.name, shown: s.source, publish: s.publish, profiles: [], dependsOn: [], resolve: async () => ({ ...(await fileSource(store, file.dir, s.source)), spa: s.spa, ...(s.attach.length > 0 ? { attach: s.attach.map((a) => attachRecord(attachResolved(a, file.dir), true)) } : {}) }) }));
    return { label: file.label, what: 'server', compose: undefined, rows: sites.map((s) => ({ name: s.name, shown: s.shown, site: true })), sites, skipped: [], ignored: [], folderOnly: [] };
  }
  const file = f.file;
  const rows: Array<{ name: string; shown: string; site: boolean }> = [];
  const sites: Site[] = [];
  const skipped: Array<{ name: string; shown: string }> = [];
  const ignored = [...file.ignored];
  const folderOnly: string[] = [];
  for (const s of file.services) {
    if (!(await isSite(store, s))) {
      rows.push({ name: s.name, shown: s.image ?? composeBuildContext(s) ?? '', site: false });
      skipped.push({ name: s.name, shown: `${s.name} (${composeDescribe(s)})` });
      continue;
    }
    const site = composeSite(file, s);
    for (const k of site.ignored) if (!ignored.includes(k)) ignored.push(k);
    if (composeFolderOnly(s, site)) folderOnly.push(s.name);
    const shown = site.folder ?? site.build?.context ?? (site.image as string);
    rows.push({ name: s.name, shown, site: true });
    sites.push({ name: s.name, shown, publish: site.publish, profiles: s.profiles, dependsOn: s.dependsOn, resolve: () => composeServe(store, site) });
  }
  return { label: file.label, what: 'service', compose: file, rows, sites, skipped, ignored, folderOnly };
}

/** The `warning:` line for Compose keys that are not read: each key once, by name. */
function warnIgnored(plan: Plan): void {
  if (plan.ignored.length > 0) warn(`${plan.label}: ignored (no meaning for a site): ${plan.ignored.join(', ')}`);
}

/**
 * The `note:` line of `up` for folder services a container engine would refuse (issue #358): one line naming
 * them and the fix. sitefile serves them all the same.
 */
function noteFolderOnly(plan: Plan): void {
  if (plan.folderOnly.length === 0) return;
  process.stderr.write(
    `note: ${plan.label}: docker compose would reject this file: no image or build for ${plan.folderOnly.join(', ')} (add "image: ${COMPOSE_FOLDER_IMAGE}" beside the folder; sitefile serves the folder and never pulls the image)\n`,
  );
}

/** `--profile` values and `COMPOSE_PROFILES` (comma-separated; from the environment, else the Compose file's env file). */
function activeProfiles(v: Record<string, unknown>, read: ProjectFile): string[] {
  const from = read.kind === 'compose' ? read.file.composeProfiles : undefined;
  const env = (from ?? process.env['COMPOSE_PROFILES'] ?? '').split(',').map((p) => p.trim()).filter((p) => p !== '');
  return [...strs(v.profile as string | string[] | undefined), ...env];
}

function sameConfig(cur: ServerState, w: DetachedServe): boolean {
  const args = (b: WatchBuild | undefined): string => (b?.buildArgs ?? []).join('\0');
  return (
    sameSource(cur.source, w.source) &&
    cur.spa === w.spa &&
    !cur.keepOsMetadata &&
    cur.bind.host === w.bind.host &&
    cur.bind.port === w.bind.port &&
    cur.isolate === w.isolate &&
    cur.reload === w.reload &&
    !!cur.watch === !!w.watch &&
    (cur.build === undefined) === (w.build === undefined) &&
    cur.build?.sitefile === w.build?.sitefile &&
    cur.build?.target === w.build?.target &&
    args(cur.build) === args(w.build) &&
    JSON.stringify(cur.attach ?? []) === JSON.stringify(w.attach ?? []) &&
    cur.attachMemory === w.attachMemory &&
    cur.attachTimeout === w.attachTimeout
  );
}

const FILE_FLAG = '-f, --file <path>   servers file or Compose file (default: sitefile.servers.yaml, .yml or .json, else compose.yaml, here)';
const OUTSIDE_FLAG = '--allow-outside     include and extends of a Compose file may name files outside its directory';
const ENV_FILE_FLAG = '--env-file <path>   variables for a Compose file, instead of .env beside it (repeatable; the environment wins)';

const up: Command = {
  name: 'up',
  summary: 'start the servers of a servers file or Compose file (detached; idempotent)',
  usage: 'up [-f file] [--env-file path] [--allow-outside] [--profile name] [--strict] [--export compose] [--time secs] [name…]',
  description:
    "Start every server of the servers file in the background, as serve -d would, named by its key. Running again\nis safe: a server that is running with the same source, address and options is left alone, an exited one is\nrestarted, and one whose entry changed is replaced. Every source is checked before anything starts. A server\nwith the same name that this file did not start is refused (remove it with \"sitefile server rm <name>\").\n\nThe file may be a Compose file (a services key): image, build, ports, labels, profiles, depends_on and volumes\nare read. A service that is not a site is left for a container engine and named in one line (an error with\n--strict). A service is a site when its dev.sitefile.site label says so; without the label, when its image is\na site image of the local store, its build context holds a recipe, or it has only a folder under volumes.\n${VAR}, ${VAR:-default} and the other Compose forms are replaced in its values, from the environment and then\nfrom .env beside the file; include and extends are followed (inside the file's directory, unless --allow-outside).\n\nWith names, only those servers are started; in a Compose file, also the services they depend on.",
  flags: [
    FILE_FLAG,
    ENV_FILE_FLAG,
    OUTSIDE_FLAG,
    '--profile <name>    also start Compose services with this profile (repeatable; * for all; also COMPOSE_PROFILES)',
    '--strict            a Compose service that is not a site is an error',
    '--export compose    print the servers file as a Compose file and start nothing',
    '--time <secs>       grace period before SIGKILL when a server is replaced (default 5)',
  ],
  options: { file: { type: 'string', short: 'f' }, 'env-file': { type: 'string', multiple: true }, 'allow-outside': { type: 'boolean' }, time: { type: 'string' }, profile: { type: 'string', multiple: true }, strict: { type: 'boolean' }, export: { type: 'string' } },
  async run(v, pos) {
    const grace = graceOf(v);
    const format = str(v.export);
    if (format !== undefined && format !== 'compose') usage(`--export expects compose, got '${format}'`);
    const { file: read, project } = await open(v);
    if (format !== undefined) {
      if (pos.length > 0) usage(`--export compose takes no names: unexpected arguments: ${pos.join(' ')}`);
      if (read.kind !== 'servers') usage(`--export compose: '${read.file.label}' is already a Compose file`);
      const servers = read.file.servers.map((s) => {
        // A Compose file has no place for them: refused rather than dropped (#374).
        if (s.attach.length > 0) usage(`--export compose: server '${s.name}' has attachments, which a Compose file cannot carry`);
        return { name: s.name, source: s.source, spa: s.spa, bind: s.publish === undefined ? undefined : parsePublishFor(read.file.label, 'server', s.name, 'publish', s.publish) };
      });
      process.stdout.write(composeFromServers(servers));
      return 0;
    }
    const profiles = activeProfiles(v, read);
    if (read.kind === 'servers' && strs(v.profile).length > 0) usage(`--profile needs a Compose file; '${read.file.label}' is a servers file`);
    const store = await Store.open();
    const file = await planOf(store, read);
    const compose = file.compose;
    const names = namesGiven(pos, file.label, file.what, file.rows.map((r) => r.name));
    // With names: those entries and, in a Compose file, what they depend on. A named service is started
    // whatever its profile; one it depends on only when its profile is active.
    const wantedNames = names.length === 0 ? undefined : compose ? composeClosure(compose, names) : new Set(names);
    const skipped = file.skipped.filter((s) => wantedNames?.has(s.name) ?? true).map((s) => s.shown);
    if (v.strict && skipped.length > 0) throw new SitefileError('E_DATA', `${file.label}: --strict: not a site: ${skipped.join(', ')}`);
    warnIgnored(file);
    const inProfile = (s: Site): boolean => !compose || names.includes(s.name) || profileSelected(compose.services.find((x) => x.name === s.name)!, profiles);
    const selected = file.sites.filter((s) => (wantedNames?.has(s.name) ?? true) && inProfile(s));
    const order = compose ? composeOrder(compose, selected.map((s) => s.name)) : selected.map((s) => s.name);
    // Resolve everything first: a typo or a missing directory starts nothing.
    const wanted: DetachedServe[] = [];
    for (const name of order) {
      const s = selected.find((x) => x.name === name)!;
      let resolved;
      try {
        resolved = await s.resolve();
      } catch (e) {
        if (e instanceof SitefileError) throw new SitefileError(e.code, `${file.label}: ${file.what} '${s.name}': ${e.detail}`, e.span, { cause: e });
        throw e;
      }
      wanted.push({ ...resolved, name: s.name, bind: parsePublishFor(file.label, file.what, s.name, compose ? 'ports' : 'publish', s.publish), project });
    }
    const reg = await ServerRegistry.open(store);
    const all = await reg.all();
    const foreign = await reg.foreign();
    for (const w of wanted) {
      const taken = foreign.find((s) => s.name === w.name);
      if (taken) throw new SitefileError('E_SERVER', `${file.label}: ${nameTaken(taken)}`);
      const other = all.find((s) => s.name === w.name && s.project !== project);
      if (other) throw new SitefileError('E_SERVER', `${file.label}: a server named '${w.name}' already exists and was not started from this file; remove it with "sitefile server rm ${w.name}"`);
    }
    // Once everything resolved, so that a run that starts nothing prints its error alone.
    noteFolderOnly(file);
    let failed = false;
    const notStarted: string[] = [];
    for (const w of wanted) {
      const needs = selected.find((s) => s.name === w.name)!.dependsOn.filter((d) => notStarted.includes(d));
      if (needs.length > 0) {
        process.stderr.write(`error[E_SERVER]: ${w.name}: not started: it depends on ${needs.join(', ')}, which did not start\n`);
        notStarted.push(w.name as string);
        failed = true;
        continue;
      }
      try {
        const cur = all.find((s) => s.name === w.name);
        if (cur && sameConfig(cur, w)) {
          if (await isRunning(cur)) {
            process.stdout.write(`${cur.name} (${cur.id}) is up to date at ${formatUrl(cur.host, cur.port)}\n`);
            continue;
          }
          const again = await restartDetached(reg, cur, grace);
          process.stdout.write(`Restarted ${again.name} (${again.id}) serving ${again.image} at ${formatUrl(again.host, again.port)}\n`);
          continue;
        }
        if (cur) {
          await stopServer(reg, cur, grace);
          await reg.remove(cur.id);
        }
        const started = await serveDetached(reg, w, warn);
        process.stdout.write(`${cur ? 'Recreated' : 'Started'} ${started.name} (${started.id}) serving ${w.label} at ${formatUrl(started.host, started.port)}\n`);
      } catch (e) {
        if (!(e instanceof SitefileError)) throw e;
        process.stderr.write(`error[${e.code}]: ${w.name}: ${e.message}\n`);
        notStarted.push(w.name as string);
        failed = true;
      }
    }
    if (skipped.length > 0) process.stdout.write(`Left for a container engine: ${skipped.join(', ')}\n`);
    for (const s of all) {
      if (s.project === project && !file.sites.some((w) => w.name === s.name)) {
        process.stderr.write(`warning: ${s.name} was started from ${file.label} but is no longer in it; "sitefile down" stops it\n`);
      }
    }
    return failed ? 1 : 0;
  },
};

function parsePublishFor(label: string, what: string, name: string, key: string, publish: string | undefined): DetachedServe['bind'] {
  try {
    return parsePublish(publish);
  } catch (e) {
    if (e instanceof SitefileError) throw new SitefileError('E_DATA', `${label}: ${what} '${name}': ${key}: ${e.detail}`);
    throw e;
  }
}

/** The records this file started: its entries in file order, then any no longer in it (oldest first). */
function ofProject(all: readonly ServerState[], names: readonly string[], project: string): ServerState[] {
  const mine = all.filter((s) => s.project === project);
  const named = names.flatMap((n) => mine.filter((m) => m.name === n));
  return [...named, ...mine.filter((m) => !named.includes(m))];
}

const down: Command = {
  name: 'down',
  summary: 'stop and remove the servers a servers file or Compose file started',
  usage: 'down [-f file] [--env-file path] [--time secs] [name…]',
  description:
    'Stop (SIGTERM, then SIGKILL after --time seconds) and remove every server that "sitefile up" started from the\nservers file or Compose file, also ones no longer listed in it (and whatever their profile). Servers started\notherwise are not touched. With names, only those servers. A Compose file is read for its names only: its\nvariables are not looked up.',
  flags: [FILE_FLAG, '--env-file <path>   accepted as for up; down reads only names, so it is not read', '--time <secs>       grace period before SIGKILL (default 5)'],
  options: { file: { type: 'string', short: 'f' }, 'env-file': { type: 'string', multiple: true }, time: { type: 'string' } },
  async run(v, pos) {
    const grace = graceOf(v);
    const { file, project } = await open(v, false);
    const reg = await ServerRegistry.open();
    const mine = ofProject(await reg.all(), namesOf(file), project);
    const names = namesGiven(pos, file.file.label, file.kind === 'servers' ? 'server' : 'service', [...new Set([...namesOf(file), ...mine.map((s) => s.name)])]);
    let failed = false;
    for (const s of mine.filter((m) => names.length === 0 || names.includes(m.name))) {
      try {
        await stopServer(reg, s, grace);
        await reg.remove(s.id);
        process.stdout.write(`Removed ${s.name} (${s.id})\n`);
      } catch (e) {
        if (!(e instanceof SitefileError)) throw e;
        process.stderr.write(`error[${e.code}]: ${s.name}: ${e.message}\n`);
        failed = true;
      }
    }
    return failed ? 1 : 0;
  },
};

const ps: Command = {
  name: 'ps',
  summary: 'list the servers of a servers file or Compose file',
  usage: 'ps [-f file] [--env-file path] [--allow-outside] [--json] [name…]',
  description:
    'List the servers of the servers file in file order: running, exited, or not created (never started by "sitefile up"),\nthen servers it started that are no longer listed in it. For a Compose file, a service that is not a site is listed\nas left for a container engine. With names, only those rows.',
  flags: [FILE_FLAG, ENV_FILE_FLAG, OUTSIDE_FLAG, '--json              machine-readable output'],
  options: { file: { type: 'string', short: 'f' }, 'env-file': { type: 'string', multiple: true }, 'allow-outside': { type: 'boolean' }, json: { type: 'boolean' } },
  async run(v, pos) {
    const { file: read, project } = await open(v);
    const store = await Store.open();
    const file = await planOf(store, read);
    warnIgnored(file);
    const reg = await ServerRegistry.open(store);
    const all = await reg.all();
    const unlisted = ofProject(all, namesOf(read), project).filter((r) => !file.rows.some((s) => s.name === r.name));
    const names = namesGiven(pos, file.label, file.what, [...new Set([...file.rows.map((r) => r.name), ...unlisted.map((r) => r.name)])]);
    const shown = (name: string): boolean => names.length === 0 || names.includes(name);
    const rows: Array<{ name: string; site: string; url: string; status: string; id: string | null; runtime: string | null; listed: boolean }> = [];
    for (const s of file.rows.filter((r) => shown(r.name))) {
      const rec = all.find((x) => x.name === s.name && x.project === project);
      if (!rec) {
        rows.push({ name: s.name, site: s.shown, url: '', status: s.site ? 'not created' : 'left for a container engine', id: null, runtime: null, listed: true });
        continue;
      }
      const view = await reg.view(rec);
      rows.push({ name: s.name, site: rec.image, url: view.url, status: view.status, id: rec.id, runtime: rec.runtime, listed: true });
    }
    for (const rec of unlisted.filter((r) => shown(r.name))) {
      const view = await reg.view(rec);
      rows.push({ name: rec.name, site: rec.image, url: view.url, status: view.status, id: rec.id, runtime: rec.runtime, listed: false });
    }
    if (v.json) {
      process.stdout.write(JSON.stringify(rows, null, 2) + '\n');
      return 0;
    }
    process.stdout.write(
      table([
        ['NAME', 'SITE', 'URL', 'STATUS', 'ID'],
        ...rows.map((r) => [r.name, r.site || '-', r.url || '-', r.listed ? r.status : `${r.status} (not in the file)`, r.id ?? '-']),
      ]),
    );
    return 0;
  },
};

export const upCommands: ReadonlyMap<string, Command> = new Map([
  ['up', up],
  ['down', down],
  ['ps', ps],
]);
